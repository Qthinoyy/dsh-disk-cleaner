// policy.js — 磁盘清理插件的安全策略（纯 Node ESM，只依赖 node 内置模块）
//
// 契约位置：CONTRACT.md 第 3 节（安全模型 S1-S9）与第 6 节（本文件接口）。
// 本文件不读写任何业务状态，只做「这个路径能不能清」的单一判定；
// 判定顺序与错误码严格按契约，任何放宽都会破坏「绝不误删」前提。
import fs from 'node:fs';
import path from 'node:path';

const DAY_MS = 86400000;

// S7：单文件 ≥ 8 GiB 需要 allowHuge === true
const MAX_SINGLE_FILE_BYTES = 8 * 1024 ** 3;

// S2：版本库元数据目录永不清理
const VCS_DIRS = new Set(['.git', '.svn', '.hg']);

// S9：系统关键文件名永不清理（大小写不敏感）
const SYSTEM_FILE_NAMES = new Set([
  'pagefile.sys', 'swapfile.sys', 'hiberfil.sys',
  'bootmgr', 'bootmgr.efi', 'ntldr', 'ntdetect.com',
  '$mft', '$mftmirr', '$logfile', '$volume', '$attrdef', '$bitmap',
  '$boot', '$badclus', '$secure', '$upcase', '$extend',
]);

// S2：用户个人目录（自动清理永不进入；手动隔离默认也拒绝）
const USER_PROFILE_DIRS = ['Documents', 'Desktop', 'Pictures', 'Videos', 'Music'];

// S2：%SystemRoot% 下永不清理的子目录
const SYSTEM_ROOT_SUBDIRS = ['System32', 'SysWOW64', 'WinSxS', 'Boot', 'Fonts'];

// S2：ProgramData 下允许作为白名单类别根的子路径（wer-reports 与新增应用数据类别使用）。
// 只有白名单类别列出的子路径例外，其余 ProgramData 一律受保护。
const PROGRAM_DATA_ALLOWED = [
  ['Microsoft', 'Windows', 'WER'],
  ['NVIDIA Corporation', 'NVIDIA App', 'UpdateFramework', 'ota-artifacts'],
  ['Intel', 'IGSDS', 'PrebuiltShaderBinaries'],
  ['SP_FT_Logs'],
  ['SP_FT_V6_Logs'],
  ['USOShared', 'Logs'],
];

// 用户文档目录里唯一允许的类别例外：微信 4.x 的缓存/附件目录（仍会挡掉数据库与登录目录）。
const WECHAT_FILES_CATEGORIES = new Set(['wechat-chat-files']);
const WECHAT_BLOCKED_SEGMENTS = new Set(['db_storage', 'all_users', 'backup']);

function wechatDocumentsException(categoryId, absPath, env) {
  if (!WECHAT_FILES_CATEGORIES.has(categoryId)) return false;
  if (!env || !env.USERPROFILE) return false;
  const base = path.join(env.USERPROFILE, 'Documents', 'xwechat_files');
  if (!isPathInside(base, absPath)) return false;
  const segments = segmentsOf(absPath.slice(base.length));
  for (const segment of segments) {
    if (WECHAT_BLOCKED_SEGMENTS.has(String(segment).toLowerCase())) return false;
  }
  const baseName = path.basename(absPath).toLowerCase();
  if (baseName.endsWith('.db') || baseName.endsWith('.db-wal') || baseName.endsWith('.db-shm')) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 基础小工具
// ---------------------------------------------------------------------------

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function isDriveAbsolute(text) {
  return typeof text === 'string' && /^[a-zA-Z]:[\\/]/.test(text);
}

function hasDotDot(text) {
  return typeof text === 'string' && /(^|[\\/])\.\.([\\/]|$)/.test(text);
}

function expandPercentVars(text, env) {
  return String(text).replace(/%([^%]+)%/g, (whole, name) => {
    const wanted = String(name).toLowerCase();
    for (const key of Object.keys(env || {})) {
      if (key.toLowerCase() === wanted) {
        const value = env[key];
        return value === undefined || value === null ? whole : String(value);
      }
    }
    return whole;
  });
}

function segmentsOf(absPath) {
  const p = path.win32.parse(absPath);
  return String(absPath).slice(p.root.length).split(/[\\/]+/).filter(Boolean);
}

// ---------------------------------------------------------------------------
// 第 6 节导出：路径工具
// ---------------------------------------------------------------------------

/** path.resolve 后去掉尾部多余分隔符（卷根 `C:\` 保留）。 */
export function normalizePath(p) {
  if (typeof p !== 'string') return '';
  const text = p.trim();
  if (!text || text.includes('\0')) return '';
  let out;
  try {
    out = path.resolve(text);
  } catch {
    return '';
  }
  const root = path.parse(out).root;
  if (root && out.length > root.length) out = out.replace(/[\\/]+$/, '');
  return out;
}

/** 大小写不敏感、按路径段判断 child 是否在 parent 内（含相等）。 */
export function isPathInside(parent, child) {
  const pa = normalizePath(parent).toLowerCase();
  const pb = normalizePath(child).toLowerCase();
  if (!pa || !pb) return false;
  if (pa === pb) return true;
  const prefix = /[\\/]$/.test(pa) ? pa : `${pa}\\`;
  return pb.startsWith(prefix);
}

function samePath(a, b) {
  const na = normalizePath(a).toLowerCase();
  const nb = normalizePath(b).toLowerCase();
  return !!na && na === nb;
}

/** 距离 now 的天数；mtime 非法时返回 0（等同于“刚创建”，会被年龄阈值拒绝）。 */
export function ageDays(mtimeMs, now = Date.now()) {
  const t = Number(mtimeMs);
  if (!Number.isFinite(t)) return 0;
  return (Number(now) - t) / DAY_MS;
}

/** lstat / readdir 的 stat 是否重解析点（symlink / Windows junction）。 */
export function isReparsePoint(stat) {
  if (!stat) return false;
  if (typeof stat.isSymbolicLink === 'function' && stat.isSymbolicLink()) return true;
  // 某些文件系统过滤驱动会把重解析点报告成非常规类型，保守跳过。
  if (typeof stat.isFile === 'function' && !stat.isFile()
    && typeof stat.isDirectory === 'function' && !stat.isDirectory()
    && !(typeof stat.isFIFO === 'function' && stat.isFIFO())
    && !(typeof stat.isSocket === 'function' && stat.isSocket())) {
    return true;
  }
  return false;
}

/** 类别允许的扩展名白名单；null 表示不限制。 */
export function allowedExtensionsFor(category) {
  const id = category && typeof category === 'object' ? category.id : category;
  if (id === 'downloads-installers') {
    return ['.exe', '.msi', '.msix', '.zip', '.7z', '.rar', '.iso', '.dmg', '.pkg'];
  }
  return null;
}

/**
 * 类别显式禁止的文件类型（默认只给应用数据类别的数据库/虚拟磁盘用）。
 * 防止「清缓存」误删聊天数据库、索引库、镜像盘。
 */
export function isForbiddenFileName(category, absPath) {
  const list = category && Array.isArray(category.forbidExtensions) ? category.forbidExtensions : [];
  if (list.length === 0) return false;
  const base = path.basename(String(absPath || '')).toLowerCase();
  for (const raw of list) {
    const suffix = String(raw || '').toLowerCase();
    if (!suffix) continue;
    if (base.endsWith(suffix)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 第 6 节导出：保护清单
// ---------------------------------------------------------------------------

function protectedHit(code, label) {
  return { protected: true, code, reason: label };
}

function collectProgramFilesRoots(env) {
  const list = [];
  const push = (value) => {
    if (typeof value === 'string' && value.trim()) {
      const resolved = normalizePath(value);
      if (resolved) list.push(resolved);
    }
  };
  push(env.ProgramFiles);
  push(env['ProgramFiles(x86)']);
  push(env.ProgramW6432);
  push(env.ProgramFilesX86);
  const drive = (env.SystemDrive && String(env.SystemDrive).replace(/[\\/]+$/, '')) || 'C:';
  push(path.join(drive, 'Program Files'));
  push(path.join(drive, 'Program Files (x86)'));
  return list;
}

/**
 * 判断 absPath 是否落进保护清单。
 * opts.manual === true 表示用户已显式确认的手动隔离：此时
 * config.allowUserFileDeletion === true 才允许进入用户文档类目录。
 */
export function isProtectedPath(absPath, env = {}, config = {}, opts = {}) {
  const abs = normalizePath(absPath);
  if (!abs) return protectedHit('bad-path', '空路径或非法路径');
  const manual = opts && opts.manual === true;
  const userDeletionAllowed = config && config.allowUserFileDeletion === true;
  const categoryId = opts && typeof opts.categoryId === 'string' ? opts.categoryId : '';

  // S2：任何卷根本身
  const root = path.parse(abs).root;
  if (root && normalizePath(root) === abs) return protectedHit('volume-root', '卷根目录');

  // S2：%DSH_HOME%（会话、技能、profile、附件）
  if (env.DSH_HOME && isPathInside(env.DSH_HOME, abs)) {
    return protectedHit('dsh-home', 'DSH 主目录（会话/技能/配置/附件）');
  }

  // S2：%USERPROFILE% 根本身
  if (env.USERPROFILE && samePath(env.USERPROFILE, abs)) {
    return protectedHit('user-profile', '用户主目录本身');
  }

  // S2：用户文档/桌面/图片/视频/音乐（自动清理永不进入）
  if (env.USERPROFILE && !(manual && userDeletionAllowed)) {
    for (const name of USER_PROFILE_DIRS) {
      if (isPathInside(path.join(env.USERPROFILE, name), abs)) {
        if (name === 'Documents' && wechatDocumentsException(categoryId, abs, env)) continue;
        return protectedHit('user-profile-dir', `用户 ${name} 目录`);
      }
    }
  }

  // S2：%SystemRoot% 关键子目录
  if (env.SystemRoot) {
    for (const sub of SYSTEM_ROOT_SUBDIRS) {
      if (isPathInside(path.join(env.SystemRoot, sub), abs)) {
        return protectedHit('system-root', `系统目录 ${sub}`);
      }
    }
  }

  // S2：Program Files / Program Files (x86)
  for (const pf of collectProgramFilesRoots(env)) {
    if (isPathInside(pf, abs)) return protectedHit('program-files', '程序安装目录');
  }

  // S2：%PROGRAMDATA%（白名单类别列出的子路径例外）
  if (env.PROGRAMDATA && isPathInside(env.PROGRAMDATA, abs)) {
    const allowed = PROGRAM_DATA_ALLOWED.some((segs) => isPathInside(path.join(env.PROGRAMDATA, ...segs), abs));
    if (!allowed) return protectedHit('program-data', 'ProgramData 系统数据目录');
  }

  const segs = segmentsOf(abs);

  // S2：回收站 / 系统卷信息
  for (const seg of segs) {
    const lower = seg.toLowerCase();
    if (lower === '$recycle.bin') return protectedHit('recycle-bin', '回收站目录');
    if (lower === 'system volume information') return protectedHit('system-volume-info', '系统卷信息目录');
  }

  // S2：任何 .git / .svn / .hg 目录（含 .git 文件形式的 worktree 标记）
  for (const seg of segs) {
    if (VCS_DIRS.has(seg.toLowerCase())) return protectedHit('vcs-metadata', `版本库元数据目录 ${seg}`);
  }

  // S9：系统关键文件名
  const base = path.basename(abs).toLowerCase();
  if (SYSTEM_FILE_NAMES.has(base)) return protectedHit('system-file', `系统关键文件 ${base}`);

  // 用户自定义保护路径（支持 %VAR%）
  const extra = Array.isArray(config && config.protectedPaths) ? config.protectedPaths : [];
  for (const raw of extra) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const expanded = expandPercentVars(raw, env);
    if (expanded.includes('%')) continue;
    let resolved = '';
    try {
      resolved = path.resolve(expanded);
    } catch {
      continue;
    }
    if (resolved && isPathInside(resolved, abs)) {
      return protectedHit('config-protected', `自定义保护路径 ${resolved}`);
    }
  }

  return { protected: false, code: '', reason: '' };
}

// ---------------------------------------------------------------------------
// 第 6 节导出：文件判定（顺序不可调整）
// ---------------------------------------------------------------------------

function reject(code, reason) {
  return { ok: false, code, reason };
}

/** 类别 roots 归一化列表（可能为空）。 */
function rootsOf(category) {
  if (!category || !Array.isArray(category.roots)) return [];
  const out = [];
  for (const raw of category.roots) {
    const norm = normalizePath(raw);
    if (norm) out.push(norm);
  }
  return out;
}

/**
 * 单个候选文件的完整安全判定。
 * 判定顺序（第一个命中即返回）：非绝对路径 → 非 Windows 盘符路径/含 .. 或空 →
 * 保护清单 → 不在类别 roots 内 → 重解析点 → 目录 → 年龄不足 → 文件过大。
 * opts.manual === true 用于宿主在用户显式 confirm 之后的手动隔离：
 * 跳过类别归属与年龄阈值（保护清单仍生效，除非 allowUserFileDeletion）。
 */
export async function assessFile(absPath, category, opts = {}) {
  const { env = {}, config = {}, minAgeDays = 0, now = Date.now(), manual = false } = opts || {};

  // 1) 必须是绝对路径
  if (typeof absPath !== 'string' || !absPath.trim()) return reject('relative-path', '路径为空');
  if (!path.isAbsolute(absPath)) return reject('relative-path', `不是绝对路径：${absPath}`);

  // 2) 必须是 Windows 盘符路径，且不得含 .. 段
  if (!isDriveAbsolute(absPath) || hasDotDot(absPath) || absPath.includes('\0')) {
    return reject('bad-path', `不是合法的 Windows 盘符路径：${absPath}`);
  }

  const abs = normalizePath(absPath);
  if (!abs) return reject('bad-path', `路径无法归一化：${absPath}`);

  // 3) 保护清单
  const prot = isProtectedPath(abs, env, config, { manual, categoryId: category && category.id });
  if (prot.protected) return reject('protected', `受保护路径：${prot.reason}`);

  // 4) 必须落在类别 roots 内；manual=true 是用户逐路径显式确认的手动隔离，
  //    不再要求路径属于某个自动清理类别的根目录。
  if (!manual) {
    const roots = rootsOf(category);
    if (roots.length === 0) return reject('outside-category', `类别「${category && category.id}」没有可扫描的根目录`);
    if (!roots.some((root) => isPathInside(root, abs))) {
      return reject('outside-category', `不在类别「${category && category.id}」的根目录内`);
    }
  }

  // 5) 类别显式禁止的文件类型（数据库 / 镜像 / 备份）
  if (isForbiddenFileName(category, abs)) {
    return reject('forbidden-file-type', '该类别的清理范围不包含数据库/镜像/备份文件');
  }

  // 6) 重解析点（symlink / junction）不跟随、不处理
  let stat;
  try {
    stat = await fs.promises.lstat(abs);
  } catch (err) {
    return reject('stat-failed', `无法读取文件信息：${(err && (err.code || err.message)) || 'unknown'}`);
  }
  if (isReparsePoint(stat)) return reject('reparse-point', '重解析点（符号链接/联接）不处理');

  // 6) 类别只能清文件，目录一律拒绝
  if (stat.isDirectory()) return reject('directory', '目录不在清理范围');
  if (typeof stat.isFile === 'function' && !stat.isFile()) {
    return reject('bad-path', '不是普通文件（设备或特殊文件）');
  }

  // 7) 年龄阈值：max(类别下限, 请求阈值, 全局阈值)，只允许调大。
  //    手动模式由宿主以 confirm 承担确认责任，不再套自动清理的年龄阈值。
  if (!manual) {
    const age = ageDays(stat.mtimeMs, now);
    const required = Math.max(num(category && category.minAgeDays), num(minAgeDays), num(config && config.minAgeDays));
    if (age < required) {
      return reject('too-young', `文件年龄 ${age.toFixed(1)} 天，未达到 ${required} 天`);
    }
  }

  // 8) 单个超大文件需要 allowHuge
  if (num(stat.size) >= MAX_SINGLE_FILE_BYTES && (!config || config.allowHuge !== true)) {
    return reject('too-large', '单个文件超过 8 GiB，需要 allowHuge 才能处理');
  }

  return { ok: true, size: num(stat.size), mtime: num(stat.mtimeMs) };
}

// ---------------------------------------------------------------------------
// 第 6 节导出：根目录校验
// ---------------------------------------------------------------------------

/**
 * 校验一个“类别根目录”是否可安全用于清理。
 * category 目前只用于语义说明与未来白名单扩展；保护判定本身与类别无关。
 */
export async function assertSafeRoot(absRoot, category, opts = {}) {
  const { env = {}, config = {} } = opts || {};
  if (typeof absRoot !== 'string' || !absRoot.trim()) return { ok: false, reason: '根目录为空' };
  const expanded = expandPercentVars(absRoot, env);
  if (expanded.includes('%')) return { ok: false, reason: '根目录包含无法解析的环境变量' };
  if (!path.isAbsolute(expanded)) return { ok: false, reason: '根目录必须是绝对路径' };
  if (!isDriveAbsolute(expanded) || hasDotDot(expanded)) {
    return { ok: false, reason: '根目录不是合法的 Windows 盘符路径' };
  }
  const abs = normalizePath(expanded);
  if (!abs) return { ok: false, reason: '根目录无法归一化' };

  const prot = isProtectedPath(abs, env, config);
  if (prot.protected) return { ok: false, reason: `根目录受保护：${prot.reason}` };

  // 若给出类别且类别声明了 roots，则根目录必须与类别范围自洽
  if (category && Array.isArray(category.roots) && category.roots.length > 0) {
    const inside = category.roots.some((root) => isPathInside(root, abs));
    if (!inside) return { ok: false, reason: '根目录不在该类别范围内' };
  }

  let stat;
  try {
    stat = await fs.promises.lstat(abs);
  } catch (err) {
    return { ok: false, reason: `根目录不存在或不可读：${(err && (err.code || err.message)) || 'unknown'}` };
  }
  if (isReparsePoint(stat)) return { ok: false, reason: '根目录是重解析点，不跟随' };
  if (!stat.isDirectory()) return { ok: false, reason: '根目录不是目录' };
  return { ok: true };
}

const CRITICAL_ROOT_SUBDIRS = ['$Recycle.Bin', 'System Volume Information'];

function criticalRootReason(abs, env = {}) {
  const root = path.parse(abs).root;
  if (root && normalizePath(root) === abs) return '卷根目录';
  const envRoots = [
    env.SystemRoot, env.PROGRAMDATA, env.DSH_HOME,
    env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.ProgramFilesX86,
  ];
  const drive = (env.SystemDrive && String(env.SystemDrive).replace(/[\\/]+$/, '')) || 'C:';
  envRoots.push(path.join(drive, 'Windows'), path.join(drive, 'Program Files'),
    path.join(drive, 'Program Files (x86)'), path.join(drive, 'ProgramData'));
  for (const candidate of envRoots) {
    if (typeof candidate === 'string' && candidate.trim() && isPathInside(candidate, abs)) {
      return `系统关键目录 ${normalizePath(candidate)}`;
    }
  }
  for (const seg of segmentsOf(abs)) {
    const lower = seg.toLowerCase();
    if (CRITICAL_ROOT_SUBDIRS.some((x) => x.toLowerCase() === lower)) return `系统目录 ${seg}`;
    if (VCS_DIRS.has(lower)) return `版本库元数据目录 ${seg}`;
  }
  return '';
}

/**
 * 大文件 / 重复文件扫描用的根目录清洗：只保留「已存在的绝对目录」，
 * 拒绝系统关键目录、卷根、重解析点。只读分析用，因此不套用户目录保护。
 */
export function sanitizeRoots(rawRoots, env = {}, config = {}) {
  const list = Array.isArray(rawRoots) ? rawRoots : (typeof rawRoots === 'string' ? [rawRoots] : []);
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const text = raw.trim();
    if (!text) continue;
    const expanded = expandPercentVars(text, env);
    if (expanded.includes('%')) continue;
    if (!path.isAbsolute(expanded) || !isDriveAbsolute(expanded) || hasDotDot(expanded) || expanded.includes('\0')) continue;
    const abs = normalizePath(expanded);
    if (!abs) continue;
    if (criticalRootReason(abs, env)) continue;
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (isReparsePoint(stat)) continue;
    if (!stat.isDirectory()) continue;
    const key = abs.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}