// engine.js — 磁盘清理插件的扫描引擎（纯 Node ESM，只依赖 node 内置模块与 ./policy.js）
//
// 契约位置：CONTRACT.md 第 5 节（接口）与第 6 节（policy）。所有目录都来自 env，
// 因此测试可以注入临时 fixture 作为 TEMP / LOCALAPPDATA / APPDATA / USERPROFILE /
// PROGRAMDATA / SystemRoot / DSH_HOME，不依赖真实系统目录。
//
// 设计要点：
// - 迭代 DFS（显式栈），不用递归，深度上限 24；
// - 跳过 symlink / junction（reparse point），不跟随、不删除；
// - readdir/stat 的 EPREM/EACCES 等错误记录后继续，绝不让整批扫描抛出；
// - 每个候选文件都过 policy.assessFile；被拒计入 denied，前 10 条进 protected.samples；
// - onProgress 至少每 120ms 节流一次；signal.aborted 时抛 code='cancelled' 的 Error。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable, promises as streamPromises } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { localizeCategory, localizeReason, localizeText, resolveLanguage } from './i18n.js';

import {
  allowedExtensionsFor,
  assessFile,
  isForbiddenFileName,
  isPathInside,
  isReparsePoint,
  normalizePath,
  sanitizeRoots,
} from './policy.js';

const execFileP = promisify(execFile);

const DEFAULT_MAX_DEPTH = 24;
const DEFAULT_INFO_BUDGET_MS = 6000;
const DEFAULT_MAX_FILES_PER_CATEGORY = 200000;
const DEFAULT_BIG_FILE_MIN_BYTES = 200 * 1024 * 1024;
const DEFAULT_BIG_FILE_LIMIT = 200;
const DEFAULT_DUPLICATE_MIN_BYTES = 1024 * 1024;
const DEFAULT_DUPLICATE_GROUPS = 200;
const DEFAULT_DUPLICATE_MAX_FILES = 200000;
const DUPLICATE_HEAD_BYTES = 64 * 1024;
const PROGRESS_INTERVAL_MS = 120;
const MAX_DENIED_SAMPLES = 100;
const MAX_ERRORS_PER_CATEGORY = 80;
const MAX_ITEMS_PER_CATEGORY = 200;

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function toPositive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function errCode(err) {
  return (err && (err.code || err.message)) || 'unknown';
}

function resolvePath(value) {
  const text = value === undefined || value === null ? '' : String(value).trim();
  if (!text) return '';
  try {
    return path.resolve(text);
  } catch {
    return '';
  }
}

function lstatSyncSafe(target) {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

function dirExistsSync(target) {
  const stat = lstatSyncSafe(target);
  return !!stat && stat.isDirectory() && !isReparsePoint(stat);
}

function cancelledError() {
  const err = new Error('cancelled');
  err.code = 'cancelled';
  return err;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw cancelledError();
}

function createProgress(onProgress) {
  let lastAt = 0;
  return (payload) => {
    if (typeof onProgress !== 'function') return;
    const now = Date.now();
    const force = payload && payload.force === true;
    if (!force && now - lastAt < PROGRESS_INTERVAL_MS) return;
    lastAt = now;
    try {
      onProgress({
        phase: (payload && payload.phase) || 'walk',
        done: num(payload && payload.done),
        total: num(payload && payload.total),
        bytes: num(payload && payload.bytes),
        current: (payload && payload.current) || '',
        categoryId: (payload && payload.categoryId) || '',
      });
    } catch {
      /* 进度回调由宿主提供，回调抛错不能打断扫描 */
    }
  };
}

function pushItem(items, item) {
  items.push(item);
  // 只保留最大的 200 条，避免超大目录把内存吃光
  if (items.length >= 1000) {
    items.sort((a, b) => b.bytes - a.bytes);
    items.length = MAX_ITEMS_PER_CATEGORY;
  }
}

function driveOf(filePath) {
  const root = path.win32.parse(filePath).root;
  return root ? root.replace(/[\\/]+$/, '') : '';
}

// ---------------------------------------------------------------------------
// 环境变量解析
// ---------------------------------------------------------------------------

function pickEnv(raw, names) {
  for (const name of names) {
    const value = raw[name];
    if (value !== undefined && value !== null && String(value).length > 0) return String(value);
  }
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  for (const key of Object.keys(raw)) {
    if (!wanted.has(key.toLowerCase())) continue;
    const value = raw[key];
    if (value !== undefined && value !== null && String(value).length > 0) return String(value);
  }
  return undefined;
}

/**
 * 展开 %VAR%。大小写不敏感；找不到的变量保留原样（后续会被判定为不可用模板）。
 */
function expandEnvVars(template, env) {
  return String(template).replace(/%([^%]+)%/g, (whole, name) => {
    const found = pickEnv(env || {}, [String(name)]);
    return found === undefined ? whole : found;
  });
}

/**
 * 返回全部 path.resolve 过的环境路径。overrides 会覆盖 process.env 中同名键，
 * 测试可借此注入假的 TEMP / TMP / LOCALAPPDATA / APPDATA / USERPROFILE /
 * PROGRAMDATA / SystemRoot / DSH_HOME。
 */
export function resolveEnv(overrides = {}) {
  const raw = {
    ...(process.env || {}),
    ...(overrides && typeof overrides === 'object' ? overrides : {}),
  };
  const pick = (...names) => pickEnv(raw, names);

  const USERPROFILE = resolvePath(pick('USERPROFILE') || os.homedir());
  const SystemRoot = resolvePath(pick('SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR') || 'C:\\Windows');
  const systemDrive = String(pick('SystemDrive') || path.parse(SystemRoot).root || 'C:\\').replace(/[\\/]+$/, '');
  const TEMP = resolvePath(pick('TEMP') || os.tmpdir());
  const TMP = resolvePath(pick('TMP') || TEMP);
  const LOCALAPPDATA = resolvePath(pick('LOCALAPPDATA') || path.join(USERPROFILE, 'AppData', 'Local'));
  const APPDATA = resolvePath(pick('APPDATA') || path.join(USERPROFILE, 'AppData', 'Roaming'));
  const PROGRAMDATA = resolvePath(pick('PROGRAMDATA', 'ProgramData') || path.join(systemDrive, 'ProgramData'));
  const DSH_HOME = resolvePath(pick('DSH_HOME') || path.join(USERPROFILE, '.dsh'));
  const ProgramFiles = resolvePath(pick('ProgramFiles', 'PROGRAMFILES') || path.join(systemDrive, 'Program Files'));
  const ProgramFilesX86 = resolvePath(pick('ProgramFiles(x86)', 'PROGRAMFILES(X86)') || path.join(systemDrive, 'Program Files (x86)'));
  const ProgramW6432 = resolvePath(pick('ProgramW6432', 'PROGRAMW6432') || ProgramFiles);
  const OneDriveRaw = pick('OneDrive', 'ONEDRIVE');

  return {
    TEMP,
    TMP,
    LOCALAPPDATA,
    APPDATA,
    USERPROFILE,
    PROGRAMDATA,
    SystemRoot,
    SystemDrive: systemDrive,
    DSH_HOME,
    ProgramFiles,
    'ProgramFiles(x86)': ProgramFilesX86,
    ProgramW6432,
    OneDrive: OneDriveRaw ? resolvePath(OneDriveRaw) : '',
  };
}

// ---------------------------------------------------------------------------
// 通配符展开（%VAR% 由 env 展开；逐段 * / ?，只匹配目录；末段带扩展名时只匹配文件）
// ---------------------------------------------------------------------------

function wildcardRegExp(pattern) {
  let body = '';
  for (const ch of String(pattern)) {
    if (ch === '*') body += '[^\\\\/]*';
    else if (ch === '?') body += '[^\\\\/]';
    else body += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${body}$`, 'i');
}

function braceExpand(pattern) {
  const match = /\{([^{}]+)\}/.exec(pattern);
  if (!match) return [pattern];
  const head = pattern.slice(0, match.index);
  const tail = pattern.slice(match.index + match[0].length);
  const out = [];
  for (const part of match[1].split(',')) out.push(...braceExpand(head + part.trim() + tail));
  return out;
}

function existsAsEntry(absPath) {
  const stat = lstatSyncSafe(absPath);
  return !!stat && !isReparsePoint(stat) && (stat.isFile() || stat.isDirectory());
}

function pushUniqueRoot(list, absPath) {
  const norm = normalizePath(absPath);
  // 类别根只保留真实存在的文件/目录：通配与 brace 展开出的空位、
  // 以及本机不存在的缓存目录（如未装 NVIDIA）不应该出现在扫描计划里。
  if (!norm || !existsAsEntry(norm)) return;
  const key = norm.toLowerCase();
  if (list.some((item) => normalizePath(item).toLowerCase() === key)) return;
  list.push(norm);
}

/**
 * 把一个绝对路径模板展开成实际存在的路径列表。
 * 非通配段原样保留（即使目录暂时不存在，也作为类别根展示）；
 * 通配段必须命中真实条目，因此不会凭空造出目录。
 */
function expandWildcardPath(absPattern) {
  const parsed = path.win32.parse(absPattern);
  const root = parsed.root || '';
  const rest = absPattern.slice(root.length).split(/[\\/]+/).filter(Boolean);
  if (rest.length === 0) return normalizePath(absPattern) ? [normalizePath(absPattern)] : [];

  let bases = [root];
  for (let i = 0; i < rest.length; i += 1) {
    const segment = rest[i];
    const last = i === rest.length - 1;
    const hasWildcard = /[*?]/.test(segment);
    const next = [];
    if (!hasWildcard) {
      for (const base of bases) next.push(path.win32.join(base, segment));
    } else {
      const matcher = wildcardRegExp(segment);
      const filesOnly = last && segment.includes('.');
      for (const base of bases) {
        let entries;
        try {
          entries = fs.readdirSync(base, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const dirent of entries) {
          if (!matcher.test(dirent.name)) continue;
          if (dirent.isSymbolicLink()) continue;
          if (filesOnly ? !dirent.isFile() : !dirent.isDirectory()) continue;
          next.push(path.win32.join(base, dirent.name));
        }
      }
    }
    bases = next;
    if (bases.length === 0) return [];
  }
  return bases.map(normalizePath).filter(Boolean);
}

function rootsFromTemplates(templates, env) {
  const roots = [];
  for (const template of templates) {
    if (typeof template !== 'string' || !template.trim()) continue;
    const expanded = expandEnvVars(template, env);
    if (expanded.includes('%')) continue; // 变量未解析，模板不可用
    for (const pattern of braceExpand(expanded)) {
      let absPattern;
      try {
        absPattern = path.resolve(pattern);
      } catch {
        continue;
      }
      for (const match of expandWildcardPath(absPattern)) pushUniqueRoot(roots, match);
    }
  }
  return roots;
}

// ---------------------------------------------------------------------------
// 类别清单（CONTRACT.md 第 5 节表格，id 不得改）
// ---------------------------------------------------------------------------

const BROWSER_CACHE_SUBDIRS = '{Cache,Code Cache,GPUCache,ShaderCache,GrShaderCache,DawnCache,DawnGraphiteCache,DawnWebGPUCache}';

function browserCacheTemplate(appRoot) {
  return `${appRoot}\\User Data\\*\\${BROWSER_CACHE_SUBDIRS}`;
}

const CPU_GPU_CACHE_TEMPLATES = [
  '%LOCALAPPDATA%\\D3DSCache',
  '%LOCALAPPDATA%\\NVIDIA\\DXCache',
  '%LOCALAPPDATA%\\NVIDIA\\GLCache',
  '%LOCALAPPDATA%\\AMD\\DxCache',
  '%LOCALAPPDATA%\\AMD\\DxcCache',
  '%LOCALAPPDATA%\\AMD\\VkCache',
  '%LOCALAPPDATA%\\Intel\\ShaderCache',
];

const CATEGORY_DEFS = [
  {
    id: 'user-temp',
    title: '用户临时文件',
    group: 'temp',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: false,
    reason: '用户临时目录里的过期文件、安装残留与程序解压中间产物。',
    detail: '删除不会影响已安装程序；正在被占用的文件会被跳过，系统与程序会按需重建临时目录。',
    rootTemplates: ['%TEMP%'],
    templatesFn: (env) => {
      const templates = ['%TEMP%'];
      const temp = normalizePath(env.TEMP).toLowerCase();
      const tmp = normalizePath(env.TMP).toLowerCase();
      if (tmp && tmp !== temp && dirExistsSync(env.TMP)) templates.push('%TMP%');
      return templates;
    },
    excludeDirs: ['dsh-spill-*'],
  },
  {
    id: 'dsh-spill',
    title: '会话临时转储',
    group: 'temp',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: 'DSH 会话临时转储目录，用于中转大块工具输出。',
    detail: '删除后正在运行的会话可能丢失临时输出；已结束会话的转储可安全清理。',
    rootTemplates: ['%TEMP%\\dsh-spill-*'],
  },
  {
    id: 'windows-temp',
    title: '系统临时文件',
    group: 'temp',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: true,
    reason: 'Windows 系统临时目录（%SystemRoot%\\Temp）里的过期文件。',
    detail: '清理需要管理员权限；正在使用的文件会被跳过，系统会自行重建。',
    rootTemplates: ['%SystemRoot%\\Temp'],
  },
  {
    id: 'crash-dumps',
    title: '崩溃转储',
    group: 'temp',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: false,
    reason: '程序崩溃后留下的转储文件，通常体积较大且只在排查问题时有用。',
    detail: '删除后无法再分析对应程序的崩溃现场；已安装程序运行不受影响。',
    rootTemplates: ['%LOCALAPPDATA%\\CrashDumps'],
  },
  {
    id: 'wer-reports',
    title: 'Windows 错误报告',
    group: 'temp',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: true,
    reason: 'Windows 错误报告（WER）队列与归档缓存。',
    detail: '删除后不影响系统运行，只是丢失历史错误报告；ProgramData 部分的清理需要管理员权限。',
    rootTemplates: [
      '%LOCALAPPDATA%\\Microsoft\\Windows\\WER',
      '%PROGRAMDATA%\\Microsoft\\Windows\\WER',
    ],
  },
  {
    id: 'thumbnails',
    title: '缩略图与图标缓存',
    group: 'system',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: false,
    reason: '资源管理器缩略图与图标缓存数据库。',
    detail: '删除后首次打开文件夹会重新生成缩略图，可能短暂变慢；不会丢失原图。',
    rootTemplates: [
      '%LOCALAPPDATA%\\Microsoft\\Windows\\Explorer\\thumbcache_*.db',
      '%LOCALAPPDATA%\\Microsoft\\Windows\\Explorer\\iconcache_*.db',
    ],
  },
  {
    id: 'edge-cache',
    title: 'Edge 浏览器缓存',
    group: 'browser',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: 'Microsoft Edge 各配置文件的网页缓存、着色器缓存与代码缓存。',
    detail: '删除后网页首次加载会略慢；登录状态、书签与历史保存在别的文件里，不受影响。',
    rootTemplates: [browserCacheTemplate('%LOCALAPPDATA%\\Microsoft\\Edge')],
  },
  {
    id: 'chrome-cache',
    title: 'Chrome 浏览器缓存',
    group: 'browser',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: 'Google Chrome 各配置文件的网页缓存、着色器缓存与代码缓存。',
    detail: '删除后网页首次加载会略慢；登录状态、书签与历史不受影响。',
    rootTemplates: [browserCacheTemplate('%LOCALAPPDATA%\\Google\\Chrome')],
  },
  {
    id: 'firefox-cache',
    title: 'Firefox 浏览器缓存',
    group: 'browser',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: 'Firefox 各配置文件的 cache2 网页缓存。',
    detail: '删除后网页首次加载会略慢；登录状态与书签不受影响。',
    rootTemplates: ['%LOCALAPPDATA%\\Mozilla\\Firefox\\Profiles\\*\\cache2'],
  },
  {
    id: 'gpu-cache',
    title: '显卡着色器缓存',
    group: 'gpu',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: false,
    reason: 'NVIDIA / AMD / Intel 与 Direct3D 编译后的着色器缓存。',
    detail: '删除后游戏与图形程序首次运行需要重新编译着色器，可能卡顿一次，之后恢复。',
    rootTemplates: CPU_GPU_CACHE_TEMPLATES,
  },
  {
    id: 'npm-cache',
    title: 'npm 缓存',
    group: 'dev',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 30,
    requiresAdmin: false,
    reason: 'npm 的内容寻址缓存（_cacache）。',
    detail: '删除后再次安装依赖需要重新下载；不会删除 node_modules 或全局包。',
    rootTemplates: ['%LOCALAPPDATA%\\npm-cache\\_cacache'],
  },
  {
    id: 'pip-cache',
    title: 'pip 缓存',
    group: 'dev',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 30,
    requiresAdmin: false,
    reason: 'pip 下载的 wheel / sdist 缓存。',
    detail: '删除后重新安装 Python 包需要重新下载；已安装的包不受影响。',
    rootTemplates: ['%LOCALAPPDATA%\\pip\\Cache'],
  },
  {
    id: 'yarn-cache',
    title: 'Yarn 缓存',
    group: 'dev',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 30,
    requiresAdmin: false,
    reason: 'Yarn 的包缓存。',
    detail: '删除后重新安装依赖需要重新下载；已安装的依赖不受影响。',
    rootTemplates: ['%LOCALAPPDATA%\\Yarn\\Cache'],
  },
  {
    id: 'pnpm-store',
    title: 'pnpm 内容仓库',
    group: 'dev',
    risk: 'review',
    action: 'clean',
    minAgeDays: 60,
    requiresAdmin: false,
    reason: 'pnpm 的全局内容寻址仓库，体积常达数 GB。',
    detail: '删除后所有 pnpm 项目需要重新拉取依赖；如果仍在用 pnpm，建议保留或先确认。',
    rootTemplates: ['%LOCALAPPDATA%\\pnpm\\store'],
  },
  {
    id: 'vscode-cache',
    title: 'VS Code 缓存',
    group: 'dev',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: false,
    reason: 'VS Code 的缓存、GPU 缓存、日志与崩溃转储。',
    detail: '删除后首次启动会略慢；设置、扩展与工作区记录保存在其它目录，不受影响。',
    rootTemplates: ['%APPDATA%\\Code\\{Cache,CachedData,CachedExtensionVSIXs,GPUCache,logs,Crashpad}'],
  },
  {
    id: 'cursor-cache',
    title: 'Cursor 缓存',
    group: 'dev',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: false,
    reason: 'Cursor 编辑器的缓存、GPU 缓存、日志与崩溃转储。',
    detail: '删除后首次启动会略慢；设置与扩展保存在其它目录，不受影响。',
    rootTemplates: ['%APPDATA%\\Cursor\\{Cache,CachedData,CachedExtensionVSIXs,GPUCache,logs,Crashpad}'],
  },
  {
    id: 'windows-logs',
    title: 'Windows 日志',
    group: 'system',
    risk: 'review',
    action: 'clean',
    minAgeDays: 14,
    requiresAdmin: true,
    reason: 'Windows 系统日志目录（%SystemRoot%\\Logs）的历史日志。',
    detail: '删除后丢失排障用历史日志；当前日志与系统运行不受影响，需要管理员权限。',
    rootTemplates: ['%SystemRoot%\\Logs'],
  },
  {
    id: 'update-download',
    title: '更新下载缓存',
    group: 'system',
    risk: 'review',
    action: 'clean',
    minAgeDays: 14,
    requiresAdmin: true,
    reason: 'Windows 更新已下载并安装完成的安装包缓存。',
    detail: '删除后不影响已安装更新；若系统需要回滚更新会重新下载。需要管理员权限。',
    rootTemplates: ['%SystemRoot%\\SoftwareDistribution\\Download'],
  },
  {
    id: 'prefetch',
    title: '预读文件',
    group: 'system',
    risk: 'review',
    action: 'clean',
    minAgeDays: 30,
    requiresAdmin: true,
    reason: 'Windows 预读（Prefetch）文件，用于加速常用程序启动。',
    detail: '删除后常用程序首次启动可能略慢，系统会重新生成；需要管理员权限。',
    rootTemplates: ['%SystemRoot%\\Prefetch'],
  },
  {
    id: 'minidumps',
    title: '内核小转储',
    group: 'system',
    risk: 'review',
    action: 'clean',
    minAgeDays: 30,
    requiresAdmin: true,
    reason: '系统蓝屏时生成的内核小转储文件。',
    detail: '删除后无法再分析历史蓝屏；系统运行不受影响，需要管理员权限。',
    rootTemplates: ['%SystemRoot%\\Minidump'],
  },
  {
    id: 'downloads-installers',
    title: '下载目录里的旧安装包',
    group: 'app',
    risk: 'review',
    action: 'clean',
    minAgeDays: 30,
    requiresAdmin: false,
    reason: '下载目录中放置超过 30 天的安装包与压缩包。',
    detail: '安装包通常已用完；删除后如需重装要重新下载。只匹配 .exe/.msi/.msix/.zip/.7z/.rar/.iso/.dmg/.pkg。',
    rootTemplates: ['%USERPROFILE%\\Downloads'],
    extensionFilter: true,
  },
  {
    id: 'recyclebin',
    title: '回收站',
    group: 'info',
    risk: 'info',
    action: 'info',
    minAgeDays: 0,
    requiresAdmin: true,
    reason: '各磁盘回收站占用的空间（含已删除文件与残留）。',
    detail: '这里只统计大小，绝不自动清理；请通过资源管理器清空回收站。',
    rootTemplates: ['<盘符>:\\$Recycle.Bin'],
    rootsFn: () => listDriveRoots('$Recycle.Bin'),
  },
  {
    id: 'windows-old',
    title: '旧系统备份',
    group: 'info',
    risk: 'info',
    action: 'info',
    minAgeDays: 0,
    requiresAdmin: true,
    reason: '升级 Windows 后保留的 Windows.old 旧系统备份。',
    detail: '只统计大小，绝不自动清理；如需删除请在「设置 → 系统 → 存储」中操作。',
    rootTemplates: ['%SystemDrive%\\Windows.old'],
  },
  {
    id: 'hiberfil',
    title: '休眠文件',
    group: 'info',
    risk: 'info',
    action: 'info',
    minAgeDays: 0,
    requiresAdmin: true,
    reason: '系统休眠文件 hiberfil.sys，大小通常等于内存容量。',
    detail: '只统计大小；禁用休眠（powercfg /h off）由用户自行决定，插件不会删除。',
    rootTemplates: ['%SystemDrive%\\hiberfil.sys'],
  },
  {
    id: 'pagefile',
    title: '虚拟内存文件',
    group: 'info',
    risk: 'info',
    action: 'info',
    minAgeDays: 0,
    requiresAdmin: true,
    reason: '系统页面文件与交换文件（pagefile.sys / swapfile.sys）。',
    detail: '只统计大小；这是运行中的系统文件，永远不会被清理。',
    rootTemplates: ['%SystemDrive%\\pagefile.sys', '%SystemDrive%\\swapfile.sys'],
  },
  {
    id: 'wechat-files',
    title: '微信文件目录',
    group: 'app',
    risk: 'info',
    action: 'info',
    minAgeDays: 0,
    requiresAdmin: false,
    reason: '微信接收的文件与聊天缓存（可能包含重要资料）。',
    detail: '只统计大小，绝不自动清理；请在微信内自行管理聊天文件。',
    rootTemplates: ['%USERPROFILE%\\Documents\\WeChat Files', '%APPDATA%\\Tencent\\WeChat'],
  },
  {
    id: 'qq-files',
    title: 'QQ 文件目录',
    group: 'app',
    risk: 'info',
    action: 'info',
    minAgeDays: 0,
    requiresAdmin: false,
    reason: 'QQ 接收的文件目录（可能包含重要资料）。',
    detail: '只统计大小，绝不自动清理；请在 QQ 内自行管理文件。',
    rootTemplates: ['%USERPROFILE%\\Documents\\Tencent Files'],
  },
  {
    id: 'dingtalk-cache',
    title: '钉钉缓存',
    group: 'app',
    risk: 'info',
    action: 'info',
    minAgeDays: 0,
    requiresAdmin: false,
    reason: '钉钉客户端的缓存与聊天附件目录。',
    detail: '只统计大小，绝不自动清理；请在钉钉客户端内清理缓存。',
    rootTemplates: ['%APPDATA%\\DingTalk'],
  },

  // ===========================================================================
  // 应用缓存与日志（新增）：只清缓存/日志，默认不勾选（需确认）
  // ===========================================================================
  {
    id: 'wechat-log',
    title: '微信 4.x 日志',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: false,
    reason: '微信 4.x 每天生成的 .xlog 运行日志。',
    detail: '日志用于排障，删除不影响聊天记录；正在运行的微信可能占用当前日志，会被跳过。',
    rootTemplates: ['%APPDATA%\\Tencent\\xwechat\\log'],
  },
  {
    id: 'wechat-chat-files',
    title: '微信聊天文件与缓存',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: false,
    reason: '微信 4.x 账号目录下的 cache/temp/msg（收到的图片、文件、视频等附件）。',
    detail: '只清缓存与消息附件，绝不碰 db_storage（聊天数据库）与 all_users（登录）；删除后历史聊天里的图片/文件会打不开。',
    rootTemplates: [
      '%USERPROFILE%\\Documents\\xwechat_files\\*\\cache',
      '%USERPROFILE%\\Documents\\xwechat_files\\*\\temp',
      '%USERPROFILE%\\Documents\\xwechat_files\\*\\msg',
    ],
    forbidExtensions: ['.db', '.db-wal', '.db-shm', '.sqlite', '.sqlite3'],
  },
  {
    id: 'dingtalk-logs',
    title: '钉钉日志与崩溃转储',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: '钉钉 gaea/Main 日志、holmes 日志与本地崩溃转储。',
    detail: '日志可安全清理；正在运行的钉钉会锁住当前文件，被占用的会跳过。',
    rootTemplates: [
      '%APPDATA%\\DingTalk\\log',
      '%APPDATA%\\DingTalk\\holmeslogs',
      '%LOCALAPPDATA%\\DingTalk\\dumps',
    ],
  },
  {
    id: 'dingtalk-cef-cache',
    title: '钉钉浏览器内核缓存',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: '钉钉/钉钉直播使用的 CEF 缓存（Service Worker、Cache、Code Cache、GPUCache）。',
    detail: '纯缓存，可按需重建；不碰聊天数据库与本地存储。退出钉钉后清理最干净。',
    rootTemplates: [
      '%LOCALAPPDATA%\\DingTalk_133\\Default\\Service Worker',
      '%LOCALAPPDATA%\\DingTalk_133\\Default\\Cache',
      '%LOCALAPPDATA%\\DingTalk_133\\Default\\Code Cache',
      '%APPDATA%\\dinglive\\cef_cache_133',
      '%APPDATA%\\dinglive\\logs',
    ],
    forbidExtensions: ['.db', '.db-wal', '.db-shm', '.sqlite', '.sqlite3'],
  },
  {
    id: 'dingtalk-upgrade-cache',
    title: '钉钉升级包缓存',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: false,
    reason: '钉钉文档同步组件下载的升级包与旧版本文件。',
    detail: '删除后需要时会重新下载；不会影响已安装能力。',
    rootTemplates: ['%APPDATA%\\DingTalk\\DingpanSyncUpgrade'],
  },
  {
    id: 'cloudmusic-cache',
    title: '网易云音乐缓存与日志',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: '网易云音乐的 Cache/Temp 与运行日志（不含 Library 资料库数据库）。',
    detail: '缓存会按需重新生成；资料库与下载管理数据不在清理范围。',
    rootTemplates: [
      '%LOCALAPPDATA%\\NetEase\\CloudMusic\\Cache',
      '%LOCALAPPDATA%\\NetEase\\CloudMusic\\Temp',
      '%LOCALAPPDATA%\\NetEase\\CloudMusic\\cloudmusic.elog',
    ],
  },
  {
    id: 'traecn-cache',
    title: 'Trae CN 缓存与日志',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: 'Trae CN 的 logs / CachedData / Cache。',
    detail: '只清缓存与日志，不动 User 配置、工作区与会话数据。',
    rootTemplates: [
      '%APPDATA%\\Trae CN\\logs',
      '%APPDATA%\\Trae CN\\CachedData',
      '%APPDATA%\\Trae CN\\Cache',
    ],
  },
  {
    id: 'trae-cache',
    title: 'Trae 缓存与日志',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: 'Trae 的 logs / CachedData / Cache / GPUCache。',
    detail: '只清缓存与日志，不动 User 配置与会话数据。',
    rootTemplates: [
      '%APPDATA%\\Trae\\logs',
      '%APPDATA%\\Trae\\CachedData',
      '%APPDATA%\\Trae\\Cache',
      '%APPDATA%\\Trae\\GPUCache',
    ],
  },
  {
    id: 'qoder-app-cache',
    title: 'Qoder 缓存与日志',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: 'Qoder 桌面端的 Cache / logs / Code Cache / GPUCache。',
    detail: '只清缓存与日志；不动 User 配置与工作区。',
    rootTemplates: [
      '%APPDATA%\\com.qodercn.app.stable\\Cache',
      '%APPDATA%\\com.qodercn.app.stable\\logs',
      '%APPDATA%\\com.qodercn.app.stable\\Code Cache',
      '%APPDATA%\\com.qodercn.app.stable\\GPUCache',
    ],
  },
  {
    id: 'codebuddy-cache',
    title: 'CodeBuddy 缓存与崩溃报告',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: 'CodeBuddy 的 CrashReport / logs / CachedData / Cache。',
    detail: '崩溃报告与日志仅用于排障，可清；不动扩展与用户配置。',
    rootTemplates: [
      '%APPDATA%\\CodeBuddy CN\\CrashReport',
      '%APPDATA%\\CodeBuddy CN\\logs',
      '%APPDATA%\\CodeBuddy CN\\CachedData',
      '%APPDATA%\\CodeBuddy CN\\Cache',
    ],
  },
  {
    id: 'codearts-cache',
    title: 'CodeArts Agent 缓存',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: 'CodeArts Agent 的 Crashpad / CachedData / Cache。',
    detail: '只清缓存与崩溃转储；不动 WebStorage/User 数据。',
    rootTemplates: [
      '%APPDATA%\\codearts-agent\\Crashpad',
      '%APPDATA%\\codearts-agent\\CachedData',
      '%APPDATA%\\codearts-agent\\Cache',
    ],
  },
  {
    id: 'jetbrains-cache',
    title: 'JetBrains IDE 缓存与索引',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 5,
    requiresAdmin: false,
    reason: 'PyCharm 等 JetBrains IDE 的 caches / index / log / jcef_cache。',
    detail: '关闭 IDE 后清理最干净；下次打开会重建索引（首次会慢一些）。不动插件与配置。',
    rootTemplates: [
      '%LOCALAPPDATA%\\JetBrains\\*\\caches',
      '%LOCALAPPDATA%\\JetBrains\\*\\index',
      '%LOCALAPPDATA%\\JetBrains\\*\\log',
      '%LOCALAPPDATA%\\JetBrains\\*\\jcef_cache',
    ],
  },
  {
    id: 'oconnect-cache',
    title: 'OPPO 互联缓存与日志',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: false,
    reason: 'O+Connect 的 Cache / GPUCache 与 devicespace 临时文件（不含设备数据 pantaconnect）。',
    detail: '只清缓存与 temp；不碰设备连接数据与设备空间内容。',
    rootTemplates: [
      '%APPDATA%\\O+Connect\\Cache',
      '%APPDATA%\\O+Connect\\GPUCache',
      '%APPDATA%\\O+Connect\\devicespace\\temp',
      '%APPDATA%\\O+Connect\\devicespace\\odmf_log',
      '%APPDATA%\\O+Connect\\devicespace\\PcCastLog',
    ],
  },
  {
    id: 'flash-tool-logs',
    title: '刷机工具日志与转储',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: true,
    reason: 'Smart Phone Flash Tool 的 SP_FT_Logs / SP_FT_V6_Logs 转储。',
    detail: '仅排障用；删除需要管理员权限。',
    rootTemplates: ['%PROGRAMDATA%\\SP_FT_Logs', '%PROGRAMDATA%\\SP_FT_V6_Logs'],
  },
  {
    id: 'windows-update-logs',
    title: 'Windows 更新协调器日志',
    group: 'appcache',
    risk: 'review',
    action: 'clean',
    minAgeDays: 3,
    requiresAdmin: true,
    reason: 'USOShared\\Logs 下的更新协调器 .etl 日志。',
    detail: '系统更新服务运行时会锁住文件，被占用的会跳过；需要管理员权限。',
    rootTemplates: ['%PROGRAMDATA%\\USOShared\\Logs'],
  },

  // ===========================================================================
  // 旧版本 / 更新包（新增）：确认后回收，默认不勾选
  // ===========================================================================
  {
    id: 'vscode-old-versions',
    title: 'VS Code 旧版本目录',
    group: 'legacy',
    risk: 'review',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: false,
    reason: 'VS Code 更新后在 Programs\\Microsoft VS Code 留下的旧版本目录。',
    detail: '保留 updating_version 指向的版本与最新版本目录，只清其余旧版本；删除后当前版本启动不受影响，但失去回滚能力。',
    rootsFn: (env) => legacyVersionDirs(env, 'Microsoft VS Code', /^[0-9a-f]{6,40}$/i),
  },
  {
    id: 'qoder-old-versions',
    title: 'Qoder 旧版本目录',
    group: 'legacy',
    risk: 'review',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: false,
    reason: 'Qoder 更新缓存在 .qoder-versions 下的旧版本目录。',
    detail: '只保留语义版本最高的一个，其余旧版本删除；当前版本不受影响。',
    rootsFn: (env) => qoderOldVersionDirs(env),
  },
  {
    id: 'githubdesktop-old-versions',
    title: 'GitHub Desktop 旧版本',
    group: 'legacy',
    risk: 'review',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: false,
    reason: 'GitHubDesktop 目录下的 app-x.y.z 旧版本。',
    detail: '只保留版本号最高的一个，旧版本目录删除不影响当前客户端。',
    rootsFn: (env) => githubDesktopOldDirs(env),
  },
  {
    id: 'xmind-update-packages',
    title: 'Xmind 旧安装包',
    group: 'legacy',
    risk: 'review',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: false,
    reason: 'Xmind Electron 更新器下载的旧安装包 exe。',
    detail: '更新器下载缓存，删除后需要时会重新下载。',
    rootTemplates: ['%APPDATA%\\Xmind\\Electron v3\\vana\\auto-updater\\Xmind-for-Windows-*.exe'],
  },
  {
    id: 'greencore-update-package',
    title: 'GreenCore 更新包',
    group: 'legacy',
    risk: 'review',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: false,
    reason: 'GreenCore7z 版本目录里的 chrome.7z 更新包。',
    detail: '已解压后的更新包，删除后会按需重新下载；不动 greencore.dll。',
    rootTemplates: ['%APPDATA%\\GreenCore7z\\*\\chrome.7z'],
  },
  {
    id: 'app-updater-installers',
    title: '应用更新器安装包',
    group: 'legacy',
    risk: 'review',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: false,
    reason: '桌面应用更新器下载的 installer.exe（GenieBuddy、Qoder 等）。',
    detail: '已下载的更新安装包，删除后下次更新会重新下载。',
    rootTemplates: [
      '%LOCALAPPDATA%\\@genieworkbuddy-desktop-updater\\installer.exe',
      '%LOCALAPPDATA%\\qoder-cn-updater\\installer.exe',
      '%LOCALAPPDATA%\\@deepseek-ai\\dsh-desktop-updater\\installer.exe',
    ],
  },
  {
    id: 'nvidia-ota-packages',
    title: 'NVIDIA 驱动 OTA 包',
    group: 'legacy',
    risk: 'review',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: true,
    reason: 'NVIDIA App UpdateFramework 下载的驱动 OTA 包。',
    detail: '驱动已安装后该包仅用于回滚/重装；删除可释放空间，但失去一键回滚。需要管理员权限。',
    rootTemplates: ['%PROGRAMDATA%\\NVIDIA Corporation\\NVIDIA App\\UpdateFramework\\ota-artifacts'],
  },
  {
    id: 'intel-shader-cache',
    title: 'Intel 预编译着色器',
    group: 'legacy',
    risk: 'review',
    action: 'clean',
    minAgeDays: 1,
    requiresAdmin: true,
    reason: 'Intel IGSDS 的 PrebuiltShaderBinaries 着色器预编译缓存。',
    detail: '会按需重建；可能被显卡驱动服务占用，被占用的文件会跳过。需要管理员权限。',
    rootTemplates: ['%PROGRAMDATA%\\Intel\\IGSDS\\PrebuiltShaderBinaries'],
  },

  // ===========================================================================
  // 应用数据大件（新增）：仅显式勾选才清理
  // ===========================================================================
  {
    id: 'idm-temp-downloads',
    title: 'IDM 暂存下载数据',
    group: 'appdata',
    risk: 'review',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: false,
    reason: 'IDM 的 DwnlData 暂存数据（未完成/浏览器接管下载的中间文件）。',
    detail: '如果 IDM 里还有未完成的下载，删掉后需要重新下载；确认队列为空后再清。',
    rootTemplates: ['%APPDATA%\\IDM\\DwnlData\\*'],
  },
  {
    id: 'wps-addons-cache',
    title: 'WPS 组件库缓存',
    group: 'appdata',
    risk: 'review',
    action: 'clean',
    minAgeDays: 30,
    requiresAdmin: false,
    reason: 'WPS 下载的在线组件与组件数据（addons\\pool、addons\\data）。',
    detail: '删除后部分在线功能会在使用时重新下载；若功能异常可用 WPS 修复/重装恢复。',
    rootTemplates: ['%APPDATA%\\kingsoft\\wps\\addons\\pool', '%APPDATA%\\kingsoft\\wps\\addons\\data'],
  },
  {
    id: 'trae-solo-vm',
    title: 'TRAE SOLO Agent 沙箱数据',
    group: 'appdata',
    risk: 'review',
    action: 'clean',
    minAgeDays: 7,
    requiresAdmin: false,
    reason: 'TRAE SOLO 的 ModularData\\ai-agent\\vm 沙箱数据。',
    detail: '历史 Agent 沙箱/运行环境会丢失，下次使用时重建；不影响已安装程序与账号配置。',
    rootTemplates: ['%APPDATA%\\TRAE SOLO CN\\ModularData\\ai-agent\\vm'],
  },
];

// ---------------------------------------------------------------------------
// 动态旧版本目录（只保留当前/最新版本）
// ---------------------------------------------------------------------------

function compareVersionText(a, b) {
  const pa = String(a).split(/[^0-9]+/).filter(Boolean).map((v) => Number(v) || 0);
  const pb = String(b).split(/[^0-9]+/).filter(Boolean).map((v) => Number(v) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x - y;
  }
  return 0;
}

function subdirNames(base) {
  try {
    return fs.readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function dirModifiedTime(dir) {
  try {
    return fs.statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
}

/** 通用：从 base 里挑出「旧」的版本目录，keep 集合之外的目录返回。 */
function oldVersionDirs(base, matcher, keepNames) {
  const keep = new Set(keepNames.map((name) => String(name).toLowerCase()));
  const out = [];
  for (const name of subdirNames(base)) {
    if (!matcher.test(name)) continue;
    if (keep.has(name.toLowerCase())) continue;
    out.push(path.join(base, name));
  }
  return out;
}

function legacyVersionDirs(env, productDirName, matcher) {
  const base = path.join(env.LOCALAPPDATA || '', 'Programs', productDirName);
  const keep = [];
  try {
    const updating = fs.readFileSync(path.join(base, 'updating_version'), 'utf8').trim();
    if (updating) keep.push(updating);
  } catch {
    /* 没有 updating_version 文件就用最新 mtime 兜底 */
  }
  const candidates = subdirNames(base).filter((name) => matcher.test(name));
  let newest = null;
  for (const name of candidates) {
    if (newest === null || dirModifiedTime(path.join(base, name)) > dirModifiedTime(path.join(base, newest))) newest = name;
  }
  if (newest) keep.push(newest);
  return oldVersionDirs(base, matcher, keep);
}

function qoderOldVersionDirs(env) {
  const base = path.join(env.LOCALAPPDATA || '', 'Programs', 'Qoder CN', '.qoder-versions');
  const names = subdirNames(base).filter((name) => /^\d+\.\d+\.\d+$/.test(name));
  if (names.length === 0) return [];
  let newest = names[0];
  for (const name of names) if (compareVersionText(name, newest) > 0) newest = name;
  return oldVersionDirs(base, /^\d+\.\d+\.\d+$/, [newest]);
}

function githubDesktopOldDirs(env) {
  const base = path.join(env.LOCALAPPDATA || '', 'GitHubDesktop');
  const names = subdirNames(base).filter((name) => /^app-\d+\.\d+\.\d+$/.test(name));
  if (names.length === 0) return [];
  let newest = names[0];
  for (const name of names) {
    if (compareVersionText(name.replace(/^app-/, ''), newest.replace(/^app-/, '')) > 0) newest = name;
  }
  return oldVersionDirs(base, /^app-\d+\.\d+\.\d+$/, [newest]);
}

// ---------------------------------------------------------------------------
// 通用「应用数据」发现：按名字规则自动给任意已安装应用生成三档类别
//   1) 缓存/日志（appcache）  2) 旧版本/更新包（legacy）  3) 大件数据（appdata）
// 这里的规则只看目录名，不读应用内部格式；全部 review、默认不勾，且会被显式类别去重。
// ---------------------------------------------------------------------------

const AUTO_CACHE_TOKENS = new Set([
  'cache', 'caches', 'cacheddata', 'gpucache', 'shadercache', 'log', 'logs', 'temp', 'tmp',
  'crash', 'crashpad', 'crashreport', 'crashreports', 'dump', 'dumps',
]);

const AUTO_LEGACY_VERSION_RE = /^(\d+(?:\.\d+){1,3}(?:[._-].*)?|[0-9a-f]{7,40}|app-\d+\.\d+\.\d+|v\d+\.\d+(?:\.\d+)?)$/i;
const AUTO_UPDATER_DIR_RE = /(?:^|[\s._-])(?:updater|updates?|installer|setup)(?:$|[\s._-])/i;
const AUTO_BIGDATA_TOKENS = new Set(['dwnl', 'dwnldata', 'download', 'downloads', 'addon', 'addons', 'sandbox', 'vm', 'vms']);
const AUTO_BIGDATA_SKIP_RE = /^(installer|installers|package cache|packages|backup|backups|updates?|setup)$/i;

function nameTokens(name) {
  return String(name || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function isAutoCacheName(name) {
  const lower = String(name || '').toLowerCase();
  if (/service\s*worker/i.test(lower)) return true;
  for (const token of nameTokens(lower)) {
    if (AUTO_CACHE_TOKENS.has(token)) return true;
  }
  // 尾巴是 logs（holmeslogs / updaterlogs），但排除 catalog / dialog 这类误伤
  if (/logs?$/i.test(lower) && !/catalog|dialog|backlog/i.test(lower)) return true;
  return false;
}

function isAutoLegacyVersionName(name) {
  return AUTO_LEGACY_VERSION_RE.test(String(name || ''));
}

function isAutoBigDataName(name) {
  for (const token of nameTokens(name)) {
    if (AUTO_BIGDATA_TOKENS.has(token)) return true;
  }
  return /dwnl/i.test(String(name || ''));
}

function listTopDirs(base) {
  try {
    return fs.readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function listSubdirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function listFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.isSymbolicLink())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function shortHash(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 8);
}

function slugify(name) {
  const slug = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'app';
}

function overlapsExplicit(roots, explicitRoots) {
  for (const root of roots) {
    for (const existing of explicitRoots) {
      if (isPathInside(existing, root) || isPathInside(root, existing)) return true;
    }
  }
  return false;
}

function keepNewestOrHighest(dirs, base) {
  let best = dirs[0];
  let bestVersion = null;
  for (const dir of dirs) {
    const version = dir.match(/^\d+(?:\.\d+){1,3}$/);
    if (version && compareVersionText(dir, bestVersion || '0') > 0) {
      best = dir;
      bestVersion = dir;
    }
  }
  if (bestVersion) return best;
  for (const dir of dirs) {
    if (dirModifiedTime(path.join(base, dir)) > dirModifiedTime(path.join(base, best))) best = dir;
  }
  return best;
}

function autoCategory({ group, app, roots, labelSuffix, minAgeDays, forbidExtensions, reason, detail, requiresAdmin = false }) {
  const sortedRoots = [...new Set(roots.map((root) => normalizePath(root)).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  if (sortedRoots.length === 0) return null;
  const slug = `${slugify(app)}-${shortHash(sortedRoots.join('|'))}`;
  return {
    id: `auto-${group}-${slug}`,
    title: `${app} ${labelSuffix}`,
    group,
    risk: 'review',
    action: 'clean',
    selectedByDefault: false,
    minAgeDays,
    requiresAdmin,
    reason,
    detail,
    roots: sortedRoots,
    rootTemplates: [],
    forbidExtensions: Array.isArray(forbidExtensions) ? forbidExtensions.slice() : [],
    dynamic: true,
    scan: null,
  };
}

export function discoverAutoCategories(env, existing) {
  const explicitRoots = [];
  for (const category of existing) {
    for (const root of Array.isArray(category.roots) ? category.roots : []) {
      const norm = normalizePath(root);
      if (norm) explicitRoots.push(norm);
    }
  }
  const auto = [];
  const bases = [
    env.LOCALAPPDATA,
    env.APPDATA,
    env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'LocalLow') : '',
  ].filter(Boolean);
  const skipAppNames = new Set(['programs', 'packages', 'temp', 'tmp', 'microsoft', 'windows', 'nvidia', 'intel', 'google']);
  const dbForbid = ['.db', '.db-wal', '.db-shm', '.sqlite', '.sqlite3', '.ldb'];

  // 1) 缓存/日志：AppData 下任意应用的已知缓存目录名
  for (const base of bases) {
    for (const appName of listTopDirs(base)) {
      const appDir = path.join(base, appName);
      if (skipAppNames.has(appName.toLowerCase())) continue;
      const roots = [];
      for (const sub of listSubdirs(appDir)) {
        if (!isAutoCacheName(sub)) continue;
        const target = path.join(appDir, sub);
        if (overlapsExplicit([target], explicitRoots)) continue;
        roots.push(target);
      }
      if (roots.length === 0) continue;
      const category = autoCategory({
        group: 'appcache',
        app: appName,
        roots,
        labelSuffix: '缓存与日志',
        minAgeDays: 3,
        forbidExtensions: dbForbid,
        reason: `自动发现的「${appName}」缓存/日志目录。`,
        detail: '按目录名（cache/log/temp/crash 等）自动发现，删除后应用会按需重建；数据库文件会被强制跳过。',
      });
      if (category) auto.push(category);
    }
  }

  // 2) 旧版本/更新包
  const programsBase = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs') : '';
  if (programsBase) {
    for (const appName of listTopDirs(programsBase)) {
      const appDir = path.join(programsBase, appName);
      const versions = listSubdirs(appDir).filter(isAutoLegacyVersionName);
      if (versions.length < 2) continue;
      const keep = keepNewestOrHighest(versions, appDir);
      const roots = versions.filter((name) => name !== keep).map((name) => path.join(appDir, name));
      const filtered = roots.filter((root) => !overlapsExplicit([root], explicitRoots));
      if (filtered.length === 0) continue;
      const category = autoCategory({
        group: 'legacy',
        app: appName,
        roots: filtered,
        labelSuffix: '旧版本目录',
        minAgeDays: 1,
        reason: `自动发现「${appName}」保留了多个版本目录，可清理旧版本。`,
        detail: `保留最新/最高版本「${keep}」，只清其余旧版本目录；删除后当前版本仍可用，但会失去回滚能力。`,
      });
      if (category) auto.push(category);
    }
  }
  for (const base of [env.LOCALAPPDATA, env.APPDATA].filter(Boolean)) {
    for (const appName of listTopDirs(base)) {
      const appDir = path.join(base, appName);
      if (AUTO_UPDATER_DIR_RE.test(appName) || AUTO_UPDATER_DIR_RE.test(`x ${appName}`)) {
        const files = listFiles(appDir).filter((name) => /\.(exe|msi|msix|zip|7z|rar|iso)$/i.test(name));
        const roots = files.map((name) => path.join(appDir, name)).filter((root) => !overlapsExplicit([root], explicitRoots));
        if (roots.length > 0) {
          const category = autoCategory({
            group: 'legacy',
            app: appName,
            roots,
            labelSuffix: '更新/安装包',
            minAgeDays: 1,
            reason: `自动发现「${appName}」目录里下载好的更新/安装包。`,
            detail: '已下载的安装包，删除后需要时会重新下载。',
          });
          if (category) auto.push(category);
        }
      }
      for (const sub of listSubdirs(appDir)) {
        if (!/^auto-?updater$|^updates?$/i.test(sub)) continue;
        const updaterDir = path.join(appDir, sub);
        const files = listFiles(updaterDir).filter((name) => /\.(exe|msi|msix|zip|7z|rar|iso)$/i.test(name));
        const roots = files.map((name) => path.join(updaterDir, name)).filter((root) => !overlapsExplicit([root], explicitRoots));
        if (roots.length === 0) continue;
        const category = autoCategory({
          group: 'legacy',
          app: appName,
          roots,
          labelSuffix: '更新包缓存',
          minAgeDays: 1,
          reason: `自动发现「${appName}」更新目录里的安装包。`,
          detail: '更新器下载的安装包，会按需重新下载。',
        });
        if (category) auto.push(category);
      }
    }
  }

  // 3) 大件应用数据（名字像 dwnl/download/addons/vm/sandbox/backup 的目录）
  const bigDataForbid = [...dbForbid, '.vhd', '.vhdx', '.vmdk', '.img', '.wim'];
  for (const base of bases) {
    for (const appName of listTopDirs(base)) {
      const appDir = path.join(base, appName);
      const roots = [];
      for (const sub of listSubdirs(appDir)) {
        if (!isAutoBigDataName(sub)) continue;
        // 明确跳过用户备份与安装器缓存（删了可能损坏卸载/丢失备份）
        if (AUTO_BIGDATA_SKIP_RE.test(sub) || /installer|package cache|\\backup/i.test(sub)) continue;
        const target = path.join(appDir, sub);
        // 只接受名字明确是大件数据、且不在缓存/旧版本里的目录
        if (overlapsExplicit([target], explicitRoots)) continue;
        roots.push(target);
      }
      if (roots.length === 0) continue;
      const category = autoCategory({
        group: 'appdata',
        app: appName,
        roots,
        labelSuffix: '应用数据（需确认）',
        minAgeDays: 30,
        forbidExtensions: bigDataForbid,
        reason: `自动发现的「${appName}」大件数据目录（download/addons/vm/sandbox/backup 等）。`,
        detail: '可能是下载缓存、组件包或沙箱数据；确认后移入隔离区仍可整批撤销，数据库与镜像文件会被跳过。',
      });
      if (category) auto.push(category);
    }
  }

  return auto;
}

const CATEGORY_BY_ID = new Map(CATEGORY_DEFS.map((def) => [def.id, def]));

function listDriveRoots(childName) {
  const out = [];
  for (const letter of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    const driveRoot = `${letter}:\\`;
    let stat;
    try {
      stat = fs.lstatSync(driveRoot);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const candidate = path.join(driveRoot.replace(/[\\/]+$/, ''), childName);
    if (dirExistsSync(candidate)) pushUniqueRoot(out, candidate);
  }
  return out;
}

function templatesFor(def, env) {
  if (typeof def.templatesFn === 'function') {
    const list = def.templatesFn(env);
    if (Array.isArray(list) && list.length > 0) return list.slice();
  }
  return Array.isArray(def.rootTemplates) ? def.rootTemplates.slice() : [];
}

function rootsFor(def, env) {
  if (typeof def.rootsFn === 'function') {
    const roots = [];
    for (const raw of def.rootsFn(env) || []) pushUniqueRoot(roots, raw);
    return roots;
  }
  return rootsFromTemplates(templatesFor(def, env), env);
}

/** 静态类别元数据（含 rootTemplates 与展开后的 roots，不扫描）。 */
export function listCategories(env, config = {}) {
  const resolved = resolveEnv(env || {});
  const lang = resolveLanguage(config);
  const categories = [];
  for (const def of CATEGORY_DEFS) {
    const rootTemplates = templatesFor(def, resolved);
    categories.push(localizeCategory({
      id: def.id,
      title: def.title,
      group: def.group,
      risk: def.risk,
      action: def.action,
      selectedByDefault: def.risk === 'safe' && def.action === 'clean',
      minAgeDays: num(def.minAgeDays),
      requiresAdmin: def.requiresAdmin === true,
      reason: def.reason,
      detail: def.detail,
      roots: rootsFor(def, resolved),
      rootTemplates,
      forbidExtensions: Array.isArray(def.forbidExtensions) ? def.forbidExtensions.slice() : [],
      dynamic: typeof def.rootsFn === 'function',
      scan: null,
    }, lang));
  }

  // 用户通过 config.extraCachePaths 追加的自定义缓存目录：默认不勾选（risk=review），
  // 只收纳真实存在、非重解析点、非系统关键目录的绝对路径；清理前仍逐文件过 policy。
  const extraRoots = sanitizeRoots(
    Array.isArray(config.extraCachePaths) ? config.extraCachePaths : [],
    resolved,
    config,
  );
  if (extraRoots.length > 0) {
    const minAge = num(config.minAgeDays) > 0 ? num(config.minAgeDays) : 7;
    categories.push(localizeCategory({
      id: 'extra-cache',
      title: '自定义缓存目录',
      group: 'dev',
      risk: 'review',
      action: 'clean',
      selectedByDefault: false,
      minAgeDays: minAge,
      requiresAdmin: false,
      reason: '配置 extraCachePaths 追加的缓存目录；只有你显式勾选才会清理。',
      detail: '这些目录不在内置白名单里，因此不做默认勾选；执行前仍会逐文件复核保护路径、年龄与占用状态。',
      roots: extraRoots,
      rootTemplates: [],
      scan: null,
    }, lang));
  }

  // 自动发现的应用数据类别（三档功能的通用版）：缓存/日志、旧版本/更新包、大件应用数据。
  // 全部 review、默认不勾，且与上面的显式类别按 roots 去重。
  if (!config || config.discoverApps !== false) {
    try {
      for (const auto of discoverAutoCategories(resolved, categories)) categories.push(localizeCategory(auto, lang));
    } catch (error) {
      /* 自动发现失败不能影响内置类别；排障时可用环境变量打开告警 */
      if (process.env.DSH_DISK_CLEANER_DEBUG) console.error('[dsh-disk-cleaner] discover failed:', error);
    }
  }
  return categories;
}

// ---------------------------------------------------------------------------
// 类别扫描
// ---------------------------------------------------------------------------

async function scanOneCategory(meta, ctx) {
  const def = CATEGORY_BY_ID.get(meta.id) || {};
  const sizeOnly = meta.action === 'info' || meta.risk === 'info';
  const scan = {
    bytes: 0,
    files: 0,
    skipped: 0,
    denied: 0,
    truncated: false,
    sizeOnly,
    items: [],
    notes: [],
    errors: [],
  };
  const hasInfoBudget = Number.isFinite(ctx.infoBudgetMs) && ctx.infoBudgetMs >= 0;
  const deadline = sizeOnly && hasInfoBudget ? Date.now() + ctx.infoBudgetMs : Infinity;
  const maxFiles = ctx.maxFilesPerCategory > 0 ? ctx.maxFilesPerCategory : DEFAULT_MAX_FILES_PER_CATEGORY;
  const extList = allowedExtensionsFor(meta);
  const excludeMatchers = Array.isArray(def.excludeDirs)
    ? def.excludeDirs.map((pattern) => wildcardRegExp(pattern))
    : [];
  const effectiveMinAge = Math.max(num(meta.minAgeDays), num(ctx.minAgeDays), num(ctx.config && ctx.config.minAgeDays));
  let budgetExceeded = false;
  // 只有清理执行阶段重新扫描时才需要完整候选清单（UI 展示用 items 只保留前 200 条）
  const candidates = ctx.collectCandidates ? [] : null;

  const note = (text) => {
    if (!scan.notes.includes(text)) scan.notes.push(text);
  };
  const pushError = (target, err) => {
    if (scan.errors.length < MAX_ERRORS_PER_CATEGORY) scan.errors.push({ path: target, reason: errCode(err) });
  };
  const progress = (current, force = false) => {
    ctx.progress({
      phase: 'walk',
      done: scan.files,
      total: 0,
      bytes: scan.bytes,
      current,
      categoryId: meta.id,
      force,
    });
  };

  const handleCandidate = async (filePath) => {
    // 类别显式禁止的数据库/镜像文件：不统计、不清理（例如微信聊天库）。
    if (isForbiddenFileName(meta, filePath)) {
      scan.skipped += 1;
      return;
    }
    if (sizeOnly) {
      let stat;
      try {
        stat = await fs.promises.lstat(filePath);
      } catch (err) {
        pushError(filePath, err);
        return;
      }
      if (isReparsePoint(stat)) {
        scan.skipped += 1;
        return;
      }
      if (!stat.isFile()) {
        scan.skipped += 1;
        return;
      }
      scan.bytes += num(stat.size);
      scan.files += 1;
      return;
    }
    const verdict = await assessFile(filePath, meta, {
      env: ctx.env,
      config: ctx.config,
      minAgeDays: effectiveMinAge,
    });
    if (verdict.ok) {
      scan.bytes += verdict.size;
      scan.files += 1;
      pushItem(scan.items, { path: filePath, bytes: verdict.size, mtime: verdict.mtime });
      if (candidates) candidates.push({ path: filePath, bytes: verdict.size, mtime: verdict.mtime });
      return;
    }
    scan.denied += 1;
    if (ctx.samples.length < 10) ctx.samples.push({ path: filePath, reason: verdict.reason });
    if (verdict.code === 'stat-failed') pushError(filePath, { code: 'STAT_FAILED' });
  };

  const reachedCap = () => {
    if (scan.files < maxFiles) return false;
    scan.truncated = true;
    note('文件数量达到扫描上限，结果为部分统计');
    return true;
  };

  for (const root of meta.roots) {
    if (budgetExceeded) break;
    if (reachedCap()) break;
    throwIfAborted(ctx.signal);

    let rootStat;
    try {
      rootStat = await fs.promises.lstat(root);
    } catch (err) {
      pushError(root, err);
      continue;
    }
    if (isReparsePoint(rootStat)) {
      scan.skipped += 1;
      continue;
    }
    if (rootStat.isFile()) {
      if (extList && !extList.includes(path.extname(root).toLowerCase())) continue;
      await handleCandidate(root);
      progress(root, true);
      continue;
    }
    if (!rootStat.isDirectory()) {
      scan.skipped += 1;
      continue;
    }

    const stack = [{ dir: root, depth: 0 }];
    while (stack.length > 0) {
      if (reachedCap()) break;
      if (deadline !== Infinity && Date.now() >= deadline) {
        budgetExceeded = true;
        break;
      }
      throwIfAborted(ctx.signal);

      const frame = stack.pop();
      let entries;
      try {
        entries = await fs.promises.readdir(frame.dir, { withFileTypes: true });
      } catch (err) {
        pushError(frame.dir, err);
        continue;
      }
      for (const dirent of entries) {
        const full = path.join(frame.dir, dirent.name);
        if (dirent.isSymbolicLink()) {
          scan.skipped += 1;
          continue;
        }
        if (dirent.isDirectory()) {
          if (excludeMatchers.some((matcher) => matcher.test(dirent.name))) continue;
          if (frame.depth + 1 > ctx.maxDepth) {
            scan.truncated = true;
            note('目录层级超过上限，更深层未计入');
            continue;
          }
          stack.push({ dir: full, depth: frame.depth + 1 });
          continue;
        }
        if (!dirent.isFile()) continue;
        if (extList && !extList.includes(path.extname(full).toLowerCase())) continue;
        await handleCandidate(full);
        if (reachedCap()) break;
        progress(full);
      }
    }
  }

  if (budgetExceeded) {
    scan.truncated = true;
    note('扫描超时，数值为部分统计');
  }
  scan.items.sort((a, b) => b.bytes - a.bytes);
  if (scan.items.length > MAX_ITEMS_PER_CATEGORY) scan.items = scan.items.slice(0, MAX_ITEMS_PER_CATEGORY);
  if (candidates) scan.candidates = candidates;
  progress('', true);
  return scan;
}

/**
 * 扫描选定类别。
 * 返回 { categories（含 scan）, totals, warnings, protected }；不生成 scanId/planToken（由宿主负责）。
 * signal.aborted 时抛 code='cancelled' 的 Error。
 */
export async function scanCategories(options = {}) {
  const startedAt = Date.now();
  const env = resolveEnv(options.env || {});
  const config = options.config && typeof options.config === 'object' ? options.config : {};
  const lang = resolveLanguage(config);
  const signal = options.signal;
  const progress = createProgress(options.onProgress);
  const infoBudgetMs = options.infoBudgetMs === undefined ? DEFAULT_INFO_BUDGET_MS : num(options.infoBudgetMs);
  const maxDepth = options.maxDepth === undefined ? DEFAULT_MAX_DEPTH : Math.max(1, Math.floor(num(options.maxDepth)));
  const maxFilesPerCategory = options.maxFilesPerCategory === undefined
    ? DEFAULT_MAX_FILES_PER_CATEGORY
    : Math.max(1, Math.floor(num(options.maxFilesPerCategory)));

  throwIfAborted(signal);

  const all = listCategories(env, config);
  const wanted = Array.isArray(options.categoryIds) && options.categoryIds.length > 0
    ? new Set(options.categoryIds.map((id) => String(id)))
    : null;
  const chosen = wanted ? all.filter((meta) => wanted.has(meta.id)) : all;

  const samples = [];
  let deniedTotal = 0;
  const results = [];
  for (const meta of chosen) {
    throwIfAborted(signal);
    progress({ phase: 'walk', done: 0, total: 0, bytes: 0, current: '', categoryId: meta.id, force: true });
    const scan = await scanOneCategory(meta, {
      env,
      config,
      signal,
      progress,
      samples,
      infoBudgetMs,
      maxDepth,
      maxFilesPerCategory,
      minAgeDays: num(options.minAgeDays),
      collectCandidates: options.collectCandidates === true,
    });
    deniedTotal += scan.denied;
    results.push({ ...meta, scan });
    progress({
      phase: 'walk',
      done: scan.files,
      total: scan.files,
      bytes: scan.bytes,
      current: '',
      categoryId: meta.id,
      force: true,
    });
  }

  const totals = { bytes: 0, files: 0, safeBytes: 0, reviewBytes: 0, infoBytes: 0, byGroup: {} };
  for (const category of results) {
    const scan = category.scan;
    totals.bytes += scan.bytes;
    totals.files += scan.files;
    if (category.risk === 'safe') totals.safeBytes += scan.bytes;
    else if (category.risk === 'review') totals.reviewBytes += scan.bytes;
    else totals.infoBytes += scan.bytes;
    totals.byGroup[category.group] = num(totals.byGroup[category.group]) + scan.bytes;
  }

  const warnings = [];
  for (const category of results) {
    const scan = category.scan;
    if (scan.notes.length > 0) {
      warnings.push({
        code: 'partial-scan',
        text: localizeText(`${category.title}：${scan.notes.join('；')}`, lang),
        level: 'warn',
      });
    }
    if (scan.errors.length > 0) {
      warnings.push({
        code: 'scan-errors',
        text: lang === 'en'
          ? `${category.title}: ${scan.errors.length} directories or files could not be read (permissions or in use); skipped`
          : `${category.title}：${scan.errors.length} 处目录或文件无法读取（权限或占用），已跳过`,
        level: 'info',
      });
    }
  }

  progress({
    phase: 'done',
    done: totals.files,
    total: totals.files,
    bytes: totals.bytes,
    current: '',
    categoryId: '',
    force: true,
  });

  return {
    categories: results,
    totals,
    warnings,
    protected: {
      count: deniedTotal,
      samples: samples.slice(0, 10).map((sample) => ({ ...sample, reason: localizeReason(sample.reason, lang) })),
    },
    startedAt,
    finishedAt: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// 大文件扫描
// ---------------------------------------------------------------------------

const BIG_FILE_KIND_BY_EXT = new Map();
function registerKinds(kind, extensions) {
  for (const ext of extensions) BIG_FILE_KIND_BY_EXT.set(ext, kind);
}

registerKinds('installer', ['.exe', '.msi', '.msix', '.msu', '.appx', '.appxbundle', '.dmg', '.pkg', '.deb', '.rpm']);
registerKinds('video', ['.mp4', '.mkv', '.avi', '.mov', '.wmv', '.flv', '.f4v', '.webm', '.m4v', '.mpg', '.mpeg', '.ts', '.m2ts', '.3gp', '.ogv']);
registerKinds('archive', ['.zip', '.7z', '.rar', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.cab', '.iso', '.arj', '.lzh', '.lz4']);
registerKinds('image', ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp', '.tif', '.tiff', '.heic', '.heif', '.psd', '.raw', '.cr2', '.nef', '.arw', '.dng', '.svg', '.ico']);
registerKinds('document', ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.txt', '.md', '.rtf', '.odt', '.ods', '.odp', '.csv', '.epub', '.mobi', '.azw3']);
registerKinds('backup', ['.bak', '.backup', '.old', '.orig', '.save', '.gho', '.vhd', '.vhdx', '.vmdk', '.vmx', '.ovf', '.tbz', '.tbk']);
registerKinds('database', ['.mdb', '.accdb', '.sqlite', '.sqlite3', '.db', '.sql', '.dbf', '.mdf', '.ldf', '.ndf', '.parquet']);
registerKinds('cache', ['.cache', '.tmp', '.temp', '.chk', '.part', '.partial', '.crdownload', '.download']);

function classifyBigFile(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  const known = BIG_FILE_KIND_BY_EXT.get(ext);
  if (known) return known;
  const lower = fileName.toLowerCase();
  if (lower.includes('cache')) return 'cache';
  if (/\.bak$|\.backup$|^backup/.test(lower)) return 'backup';
  return 'other';
}

function makeBigFileRecord(fullPath, stat) {
  const name = path.basename(fullPath);
  return {
    path: fullPath,
    bytes: num(stat.size),
    mtime: num(stat.mtimeMs),
    ext: path.extname(name).toLowerCase(),
    kind: classifyBigFile(name),
    drive: driveOf(fullPath),
  };
}

/**
 * 大文件扫描（只读）。按 bytes 降序取 limit 条；结果含 denied 样本，不含 id。
 */
export async function scanBigFiles(options = {}) {
  const startedAt = Date.now();
  const env = resolveEnv(options.env || {});
  const signal = options.signal;
  const progress = createProgress(options.onProgress);
  const minBytes = toPositive(options.minBytes, DEFAULT_BIG_FILE_MIN_BYTES);
  const limit = Math.max(1, Math.floor(toPositive(options.limit, DEFAULT_BIG_FILE_LIMIT)));
  const rawRoots = Array.isArray(options.roots) && options.roots.length > 0
    ? options.roots
    : defaultBigFileRoots(env);
  const roots = sanitizeRoots(rawRoots, env, {});

  const denied = [];
  const pushDenied = (target, reason) => {
    if (denied.length >= MAX_DENIED_SAMPLES) return;
    const norm = typeof target === 'string' ? target : String(target);
    if (denied.some((item) => item.path === norm)) return;
    denied.push({ path: norm, reason: reason || 'unknown' });
  };
  for (const raw of Array.isArray(rawRoots) ? rawRoots : []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    if (sanitizeRoots([raw], env, {}).length === 0) {
      pushDenied(raw.trim(), '根目录不可用（不存在、非目录、受保护或为重解析点）');
    }
  }

  const files = [];
  let scannedFiles = 0;
  let foundBytes = 0;

  for (const root of roots) {
    throwIfAborted(signal);
    const stack = [root];
    while (stack.length > 0) {
      throwIfAborted(signal);
      const dir = stack.pop();
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (err) {
        pushDenied(dir, errCode(err));
        continue;
      }
      for (const dirent of entries) {
        const full = path.join(dir, dirent.name);
        if (dirent.isSymbolicLink()) continue;
        if (dirent.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!dirent.isFile()) continue;
        let stat;
        try {
          stat = await fs.promises.lstat(full);
        } catch (err) {
          pushDenied(full, errCode(err));
          continue;
        }
        if (isReparsePoint(stat)) continue;
        scannedFiles += 1;
        if (num(stat.size) >= minBytes) {
          files.push(makeBigFileRecord(full, stat));
          foundBytes += num(stat.size);
        }
      }
      progress({
        phase: 'walk',
        done: scannedFiles,
        total: 0,
        bytes: foundBytes,
        current: dir,
      });
    }
  }

  files.sort((a, b) => b.bytes - a.bytes);
  const truncated = files.length > limit;
  const kept = truncated ? files.slice(0, limit) : files;
  const totalBytes = kept.reduce((sum, item) => sum + item.bytes, 0);
  const finishedAt = Date.now();
  progress({ phase: 'done', done: kept.length, total: kept.length, bytes: totalBytes, current: '', force: true });

  return {
    startedAt,
    finishedAt,
    durationMs: finishedAt - startedAt,
    roots,
    minBytes,
    files: kept,
    totalBytes,
    truncated,
    denied,
  };
}

// ---------------------------------------------------------------------------
// 重复文件侦探
// ---------------------------------------------------------------------------

async function hashFileHead(filePath) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(DUPLICATE_HEAD_BYTES);
    let read = 0;
    while (read < buffer.length) {
      const result = await handle.read(buffer, read, buffer.length - read, read);
      if (!result.bytesRead) break;
      read += result.bytesRead;
    }
    return crypto.createHash('sha1').update(buffer.subarray(0, read)).digest('hex');
  } finally {
    await handle.close().catch(() => {});
  }
}

async function hashFileFull(filePath, signal) {
  const hash = crypto.createHash('sha1');
  const sink = new Writable({
    write(chunk, _encoding, callback) {
      hash.update(chunk);
      callback();
    },
  });
  const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
  try {
    await streamPromises.pipeline(stream, sink, signal ? { signal } : {});
    return hash.digest('hex');
  } catch (err) {
    if (signal && signal.aborted) throw cancelledError();
    throw err;
  }
}

/**
 * 重复文件检测（只读）：
 * 1) 按 size 分组，< minBytes 跳过；只有同 size 数量 ≥ 2 的组才进入下一步；
 * 2) 对候选算「前 64KiB sha1」再分组（≤64KiB 的文件首哈希即全哈希）；
 * 3) 对剩余候选流式计算全文件 sha1；
 * 4) wastedBytes = size * (files.length - 1)，按浪费字节降序。
 * 结果不含 id。
 */
export async function findDuplicates(options = {}) {
  const startedAt = Date.now();
  const env = resolveEnv(options.env || {});
  const signal = options.signal;
  const progress = createProgress(options.onProgress);
  const minBytes = toPositive(options.minBytes, DEFAULT_DUPLICATE_MIN_BYTES);
  const groupLimit = Math.max(1, Math.floor(toPositive(options.limit, DEFAULT_DUPLICATE_GROUPS)));
  const maxFiles = Math.max(1, Math.floor(toPositive(options.maxFiles, DEFAULT_DUPLICATE_MAX_FILES)));
  const rawRoots = Array.isArray(options.roots) && options.roots.length > 0
    ? options.roots
    : defaultBigFileRoots(env);
  const roots = sanitizeRoots(rawRoots, env, {});

  const denied = [];
  const pushDenied = (target, reason) => {
    if (denied.length >= MAX_DENIED_SAMPLES) return;
    const text = typeof target === 'string' ? target : String(target);
    if (denied.some((item) => item.path === text)) return;
    denied.push({ path: text, reason: reason || 'unknown' });
  };

  const collected = [];
  let collectedBytes = 0;
  let truncated = false;

  for (const root of roots) {
    throwIfAborted(signal);
    const stack = [root];
    while (stack.length > 0) {
      if (collected.length >= maxFiles) {
        truncated = true;
        break;
      }
      throwIfAborted(signal);
      const dir = stack.pop();
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch (err) {
        pushDenied(dir, errCode(err));
        continue;
      }
      for (const dirent of entries) {
        const full = path.join(dir, dirent.name);
        if (dirent.isSymbolicLink()) continue;
        if (dirent.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!dirent.isFile()) continue;
        let stat;
        try {
          stat = await fs.promises.lstat(full);
        } catch (err) {
          pushDenied(full, errCode(err));
          continue;
        }
        if (isReparsePoint(stat)) continue;
        if (num(stat.size) < minBytes) continue;
        const size = num(stat.size);
        collected.push({ path: full, bytes: size, mtime: num(stat.mtimeMs) });
        collectedBytes += size;
        if (collected.length >= maxFiles) {
          truncated = true;
          break;
        }
      }
      progress({
        phase: 'walk',
        done: collected.length,
        total: 0,
        bytes: collectedBytes,
        current: dir,
      });
    }
    if (truncated) break;
  }

  // 1) 按 size 分组
  const bySize = new Map();
  for (const file of collected) {
    const list = bySize.get(file.bytes) || [];
    list.push(file);
    bySize.set(file.bytes, list);
  }
  const sizeGroups = [...bySize.entries()].filter(([, list]) => list.length >= 2);

  // 2) 前 64KiB sha1 分组
  const totalToHash = sizeGroups.reduce((sum, [, list]) => sum + list.length, 0);
  let hashed = 0;
  const byHead = new Map();
  for (const [size, list] of sizeGroups) {
    for (const file of list) {
      throwIfAborted(signal);
      let head;
      try {
        head = size <= DUPLICATE_HEAD_BYTES ? await hashFileFull(file.path, signal) : await hashFileHead(file.path);
      } catch (err) {
        if (err && err.code === 'cancelled') throw err;
        pushDenied(file.path, errCode(err));
        continue;
      }
      hashed += 1;
      const key = `${size}:${head}`;
      const bucket = byHead.get(key) || [];
      bucket.push({ ...file, head, headIsFull: size <= DUPLICATE_HEAD_BYTES });
      byHead.set(key, bucket);
      progress({ phase: 'hash', done: hashed, total: totalToHash, bytes: 0, current: file.path });
    }
  }
  const headGroups = [...byHead.values()].filter((list) => list.length >= 2);

  // 3) 全文件 sha1 分组
  const byFull = new Map();
  let fullHashed = 0;
  const totalFull = headGroups.reduce((sum, list) => sum + list.filter((f) => !f.headIsFull).length, 0);
  for (const list of headGroups) {
    for (const file of list) {
      throwIfAborted(signal);
      let full;
      if (file.headIsFull) {
        full = file.head;
      } else {
        try {
          full = await hashFileFull(file.path, signal);
        } catch (err) {
          if (err && err.code === 'cancelled') throw err;
          pushDenied(file.path, errCode(err));
          continue;
        }
        fullHashed += 1;
        progress({ phase: 'hash', done: fullHashed, total: totalFull, bytes: 0, current: file.path });
      }
      const key = `${file.bytes}:${full}`;
      const bucket = byFull.get(key) || [];
      bucket.push({ ...file, full });
      byFull.set(key, bucket);
    }
  }

  // 4) 汇总组
  const groups = [];
  for (const [key, list] of byFull.entries()) {
    if (list.length < 2) continue;
    const size = list[0].bytes;
    groups.push({
      hash: key.slice(key.indexOf(':') + 1),
      size,
      wastedBytes: size * (list.length - 1),
      files: list.map((file) => ({ path: file.path, bytes: file.bytes, mtime: file.mtime })),
    });
  }
  groups.sort((a, b) => b.wastedBytes - a.wastedBytes);
  if (groups.length > groupLimit) {
    groups.length = groupLimit;
    truncated = true;
  }
  const totalWastedBytes = groups.reduce((sum, group) => sum + group.wastedBytes, 0);
  const durationMs = Date.now() - startedAt;
  progress({ phase: 'done', done: groups.length, total: groups.length, bytes: totalWastedBytes, current: '', force: true });

  return {
    roots,
    minBytes,
    scannedFiles: collected.length,
    groups,
    totalWastedBytes,
    durationMs,
    truncated,
    denied,
  };
}

// ---------------------------------------------------------------------------
// 空间地图
// ---------------------------------------------------------------------------

/**
 * 对给定根做深度 maxDepth（默认 2）聚合，按顶层目录/文件累计字节。
 * budgetMs 超时返回 partial:true；结果不含 id。
 */
export async function spaceMap(options = {}) {
  const startedAt = Date.now();
  const env = resolveEnv(options.env || {});
  const signal = options.signal;
  const progress = createProgress(options.onProgress);
  const maxDepth = Math.max(1, Math.floor(toPositive(options.maxDepth, 2)));
  const budgetMs = options.budgetMs === undefined ? 6000 : Math.max(0, num(options.budgetMs));
  const requested = options.root && String(options.root).trim() ? String(options.root) : env.USERPROFILE;
  const normalizedRoot = normalizePath(requested);
  const roots = normalizedRoot ? sanitizeRoots([normalizedRoot], env, {}) : [];
  if (roots.length === 0) {
    return {
      root: normalizedRoot || String(requested || ''),
      entries: [],
      totalBytes: 0,
      durationMs: Date.now() - startedAt,
      partial: true,
    };
  }
  const root = roots[0];
  const deadline = Date.now() + budgetMs;
  const entries = [];
  let partial = false;

  let children;
  try {
    children = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return { root, entries: [], totalBytes: 0, durationMs: Date.now() - startedAt, partial: true };
  }

  for (const dirent of children) {
    throwIfAborted(signal);
    if (Date.now() >= deadline) {
      partial = true;
      break;
    }
    const full = path.join(root, dirent.name);
    if (dirent.isSymbolicLink()) continue;

    if (dirent.isFile()) {
      let stat;
      try {
        stat = await fs.promises.lstat(full);
      } catch {
        continue;
      }
      if (isReparsePoint(stat)) continue;
      const size = num(stat.size);
      entries.push({ name: dirent.name, path: full, bytes: size, files: 1, depth: 1 });
      progress({ phase: 'walk', done: entries.length, total: 0, bytes: size, current: full });
      continue;
    }
    if (!dirent.isDirectory()) continue;

    let bytes = 0;
    let fileCount = 0;
    const stack = [{ dir: full, depth: 1 }];
    while (stack.length > 0) {
      if (Date.now() >= deadline) {
        partial = true;
        break;
      }
      throwIfAborted(signal);
      const frame = stack.pop();
      if (frame.depth + 1 > maxDepth) continue;
      let subEntries;
      try {
        subEntries = await fs.promises.readdir(frame.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of subEntries) {
        const childPath = path.join(frame.dir, child.name);
        if (child.isSymbolicLink()) continue;
        if (child.isDirectory()) {
          if (frame.depth + 1 < maxDepth) stack.push({ dir: childPath, depth: frame.depth + 1 });
          continue;
        }
        if (!child.isFile()) continue;
        let stat;
        try {
          stat = await fs.promises.lstat(childPath);
        } catch {
          continue;
        }
        if (isReparsePoint(stat)) continue;
        bytes += num(stat.size);
        fileCount += 1;
        progress({ phase: 'walk', done: fileCount, total: 0, bytes, current: childPath });
      }
    }
    entries.push({ name: dirent.name, path: full, bytes, files: fileCount, depth: 1 });
    if (partial) break;
  }

  entries.sort((a, b) => b.bytes - a.bytes);
  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const durationMs = Date.now() - startedAt;
  progress({ phase: 'done', done: entries.length, total: entries.length, bytes: totalBytes, current: '', force: true });
  return { root, entries, totalBytes, durationMs, partial };
}

// ---------------------------------------------------------------------------
// 卷信息
// ---------------------------------------------------------------------------

const VOLUME_LABEL_TTL_MS = 5 * 60 * 1000;
let volumeLabelCache = { at: 0, labels: {} };

async function readVolumeLabels() {
  const now = Date.now();
  if (now - volumeLabelCache.at < VOLUME_LABEL_TTL_MS) return volumeLabelCache.labels;
  const labels = {};
  // 标签只是展示用：取不到就空字符串，绝不让 listVolumes 失败。
  // 测试进程里跳过外部进程调用，避免拖慢测试。
  if (process.platform === 'win32' && !process.env.NODE_TEST_CONTEXT) {
    try {
      // 卷标可能包含中文：先把控制台输出编码切到 UTF-8，否则 5.1 会按 ANSI(936) 输出成乱码。
      const command = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-CimInstance -ClassName Win32_LogicalDisk | Select-Object DeviceID,VolumeName | ConvertTo-Json -Compress';
      const { stdout } = await execFileP(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', command],
        { timeout: 1500, windowsHide: true, maxBuffer: 1024 * 1024 },
      );
      const text = String(stdout || '').trim();
      const parsed = text ? JSON.parse(text) : [];
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      for (const row of rows) {
        if (!row || !row.DeviceID) continue;
        if (!row.VolumeName) continue;
        labels[String(row.DeviceID).toUpperCase()] = String(row.VolumeName);
      }
    } catch {
      /* 忽略：标签为空字符串 */
    }
  }
  volumeLabelCache = { at: now, labels };
  return labels;
}

/** 枚举 A: - Z: 的卷（statfs）；非 Windows 优雅返回 []。 */
export async function listVolumes() {
  if (process.platform !== 'win32') return [];
  const labels = await readVolumeLabels();
  const tasks = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(async (letter) => {
    const mount = `${letter}:`;
    let stat;
    try {
      stat = await fs.promises.statfs(`${mount}\\`);
    } catch {
      return null;
    }
    const bsize = num(stat.bsize);
    const blocks = num(stat.blocks);
    const available = num(stat.bavail !== undefined ? stat.bavail : stat.bfree);
    const totalBytes = bsize * blocks;
    if (!(totalBytes > 0)) return null;
    const freeBytes = Math.min(totalBytes, bsize * available);
    const usedBytes = totalBytes - freeBytes;
    const usedPct = Math.round((usedBytes / totalBytes) * 1000) / 10;
    return { mount, label: labels[mount] || '', totalBytes, freeBytes, usedPct };
  });
  const volumes = (await Promise.all(tasks)).filter(Boolean);
  volumes.sort((a, b) => a.mount.localeCompare(b.mount));
  return volumes;
}

// ---------------------------------------------------------------------------
// 大文件默认根目录
// ---------------------------------------------------------------------------

/** 常见用户目录（Downloads/Documents/Desktop/Videos/Pictures/OneDrive），只返回存在的目录。 */
export function defaultBigFileRoots(env) {
  const resolved = resolveEnv(env || {});
  const out = [];
  const seen = new Set();
  const add = (candidate) => {
    const abs = normalizePath(candidate);
    if (!abs) return;
    const key = abs.toLowerCase();
    if (seen.has(key)) return;
    if (!dirExistsSync(abs)) return;
    seen.add(key);
    out.push(abs);
  };
  const userProfile = resolved.USERPROFILE;
  if (userProfile) {
    for (const name of ['Downloads', 'Documents', 'Desktop', 'Videos', 'Pictures']) {
      add(path.join(userProfile, name));
    }
    if (resolved.OneDrive) add(resolved.OneDrive);
    add(path.join(userProfile, 'OneDrive'));
    try {
      for (const dirent of fs.readdirSync(userProfile, { withFileTypes: true })) {
        if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
        if (!/^OneDrive( - .+)?$/i.test(dirent.name)) continue;
        add(path.join(userProfile, dirent.name));
      }
    } catch {
      /* 用户目录不可读时忽略 */
    }
  }
  return out;
}