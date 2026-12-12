/**
 * @ouyangqiusheng/dsh-disk-cleaner — Host half.
 *
 * 磁盘清理插件：只清「已知缓存/临时/日志」白名单目录里、够老、未被占用、非重解析点
 * 的文件。默认把文件移入可撤销的隔离区，可选系统回收站或永久删除。
 *
 * 本文件负责：
 *   1. 两段式流程：scan 生成计划（planToken） → clean 重新扫描 + 逐文件复核 + 执行
 *   2. 内存任务调度（同一时刻一个 job）、进度节流、取消、Agent 工具同步等待
 *   3. 隔离区/回收站/永久删除三种执行模式，以及撤销与清空
 *   4. Connection 路由 + Agent 工具 + 看板状态（卷、健康分、历史、隔离区、进程检测）
 *
 * 安全底线（详见 CONTRACT.md 第 3/8 节）：
 *   - 清理请求必须带 planToken + confirm:true，且执行前重新扫描、逐文件过 policy
 *   - 绝不按旧计划里的路径直接删除；delete 模式需配置与请求双闸门 + safe 类别
 *   - 启动只 ensureDirs/读配置/读历史，绝不自动清理
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import fs from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import * as engine from './engine.js'
import * as policy from './policy.js'
import * as store from './store.js'

// 自带的极小 TypeDSL：只生成普通 JSON Schema，不依赖运行时包。
// DSH 的 Loader 只把 Config 用于 volatile 比较与展示，缺 typebox 也不影响激活。
const Type = {
  Optional(schema) {
    return Object.assign({}, schema, { '~optional': true })
  },
  Object(properties, options = {}) {
    const out = { type: 'object', properties: {}, ...options }
    const required = []
    for (const [key, value] of Object.entries(properties ?? {})) {
      const copy = Object.assign({}, value)
      const optional = copy['~optional'] === true
      delete copy['~optional']
      out.properties[key] = copy
      if (!optional) required.push(key)
    }
    if (required.length > 0 && out.required === undefined) out.required = required
    return out
  },
  Number(options = {}) {
    return { type: 'number', ...options }
  },
  Boolean(options = {}) {
    return { type: 'boolean', ...options }
  },
  String(options = {}) {
    return { type: 'string', ...options }
  },
  Array(items, options = {}) {
    return { type: 'array', items, ...options }
  },
  Literal(value) {
    return { const: value }
  },
  Union(parts, options = {}) {
    return { type: 'string', enum: parts.map((part) => part.const), ...options }
  },
}

const VERSION = '1.0.0'
const ROUTE = 'disk-cleaner'
const PLAN_TTL_MS = 30 * 60 * 1000
const HUGE_BYTES = 8 * 1024 * 1024 * 1024
const MAX_DEPTH = 24
const MAX_MANUAL_PATHS = 200

const ROUTES = {
  state: `/api/${ROUTE}.state`,
  health: `/api/${ROUTE}.health`,
  history: `/api/${ROUTE}.history`,
  scan: `/api/${ROUTE}.scan`,
  clean: `/api/${ROUTE}.clean`,
  cancel: `/api/${ROUTE}.cancel`,
  undo: `/api/${ROUTE}.undo`,
  purge: `/api/${ROUTE}.purge`,
  quarantinePaths: `/api/${ROUTE}.quarantine-paths`,
  bigfiles: `/api/${ROUTE}.bigfiles`,
  duplicates: `/api/${ROUTE}.duplicates`,
  spacemap: `/api/${ROUTE}.spacemap`,
  reveal: `/api/${ROUTE}.reveal`,
  config: `/api/${ROUTE}.config`,
}

const DEFAULTS = {
  minAgeDays: 7,
  mode: 'quarantine',
  quarantineRetentionDays: 14,
  disabledCategories: [],
  protectedPaths: [],
  extraCachePaths: [],
  allowPermanentDelete: false,
  allowUserFileDeletion: false,
  allowHuge: false,
  bigFileMinMB: 200,
  maxBatchFiles: 50000,
  maxBatchBytes: 21474836480,
  discoverApps: true,
}

const ConfigSchema = Type.Object({
  minAgeDays: Type.Optional(Type.Number({ minimum: 1, maximum: 365, description: '最小年龄（天）：mtime 距今不足这么多天的文件不清理。' })),
  mode: Type.Optional(Type.Union([Type.Literal('quarantine'), Type.Literal('recycle'), Type.Literal('delete')], { description: '默认清理模式：隔离区 / 回收站 / 永久删除。' })),
  quarantineRetentionDays: Type.Optional(Type.Number({ minimum: 1, maximum: 365, description: '隔离区保留天数（用于提醒，不会自动删除）。' })),
  disabledCategories: Type.Optional(Type.Array(Type.String(), { description: '禁用的类别 id（扫不到、也清不了）。' })),
  protectedPaths: Type.Optional(Type.Array(Type.String(), { description: '额外保护路径：这些路径下的文件永不清理。' })),
  extraCachePaths: Type.Optional(Type.Array(Type.String(), { description: '额外缓存目录（作为额外扫描目标）。' })),
  allowPermanentDelete: Type.Optional(Type.Boolean({ description: '是否允许「永久删除」模式（还要请求里 allowPermanent:true）。' })),
  allowUserFileDeletion: Type.Optional(Type.Boolean({ description: '是否允许手动隔离用户文档目录里的文件（默认拒绝）。' })),
  allowHuge: Type.Optional(Type.Boolean({ description: '是否允许处理单文件 ≥ 8 GiB（默认跳过并在结果里标 truncated）。' })),
  discoverApps: Type.Optional(Type.Boolean({ description: '是否按目录名自动发现任意应用的缓存/旧版本/大件数据（默认 true；发现的类别均为需确认、默认不勾）。' })),
  bigFileMinMB: Type.Optional(Type.Number({ minimum: 1, maximum: 102400, description: '大文件分析默认的最小 MB。' })),
  maxBatchFiles: Type.Optional(Type.Number({ minimum: 1, maximum: 500000, description: '单批最多处理多少个文件。' })),
  maxBatchBytes: Type.Optional(Type.Number({ minimum: 1048576, maximum: 1099511627776, description: '单批最多处理多少字节。' })),
}, { additionalProperties: false })

// Cordis 用 Standard Schema 校验 Config；这里给普通 JSON Schema 挂一个极小的
// `~standard.validate`，既让 Loader 能激活，也能做类型/范围校正。
export const Config = Object.defineProperty(ConfigSchema, '~standard', {
  value: {
    version: 1,
    vendor: 'dsh-disk-cleaner',
    validate(value) {
      if (value === undefined || value === null) return { value: {} }
      if (typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'config must be an object', path: [] }] }
      }
      const out = {}
      for (const [key, raw] of Object.entries(value)) {
        const spec = ConfigSchema.properties[key]
        if (!spec) continue
        const issue = (message) => ({ issues: [{ message, path: [key] }] })
        if (spec.type === 'number') {
          const number = Number(raw)
          if (!Number.isFinite(number)) return issue(`${key} must be a number`)
          out[key] = clamp(number, spec.minimum ?? -Infinity, spec.maximum ?? Infinity)
        } else if (spec.type === 'boolean') {
          out[key] = raw === true || raw === 'true'
        } else if (spec.type === 'string') {
          if (spec.enum && !spec.enum.includes(raw)) return issue(`${key} must be one of ${spec.enum.join(', ')}`)
          out[key] = String(raw)
        } else if (spec.type === 'array') {
          if (!Array.isArray(raw)) return issue(`${key} must be an array`)
          out[key] = raw.filter((item) => typeof item === 'string').map((item) => item.trim()).filter(Boolean)
        }
      }
      return { value: out }
    },
  },
})

export const inject = ['connection', 'tools']

// =====================================================================
// 模块级小工具
// =====================================================================

function isWindows() {
  return process.platform === 'win32'
}

function log(message) {
  try {
    console.warn(`[dsh-disk-cleaner] ${message}`)
  } catch {
    /* 日志不能反过来拖垮插件 */
  }
}

function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, n))
}

function round1(value) {
  return Math.round(Number(value) * 10) / 10
}

function hex(bytes = 4) {
  return createHash('sha256')
    .update(`${Date.now()}-${Math.random()}-${process.pid}`)
    .digest('hex')
    .slice(0, Math.max(2, bytes * 2))
}

function sleep(ms) {
  // 故意不 unref：工具在等任务时，这个定时器就是「还有事没做完」的证据，
  // 不让宿主进程在等结果时误以为事件循环已空。
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function fmtBytes(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  let value = n
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  if (index === 0) return `${Math.round(value)} B`
  return `${value >= 100 ? Math.round(value) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[index]}`
}

function fmtDateTime(ms) {
  const date = new Date(Number(ms))
  if (!Number.isFinite(date.getTime())) return '-'
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function fmtAge(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return '未知'
  const minutes = Math.round(n / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} 小时前`
  return `${Math.round(hours / 24)} 天前`
}

function comparePath(p) {
  return path.resolve(String(p ?? '')).replace(/[\\/]+$/, '').toLowerCase()
}

function isInsidePath(parent, child) {
  const root = comparePath(parent)
  const target = comparePath(child)
  return target === root || target.startsWith(`${root}${path.sep}`)
}

const FORBIDDEN_NAMES = new Set([
  'pagefile.sys',
  'swapfile.sys',
  'hiberfil.sys',
  'bootmgr',
  'bootmgr.efi',
  'ntldr',
  '$mft',
  '$logfile',
  '$bitmap',
  '$boot',
])

function isForbiddenName(filePath) {
  return FORBIDDEN_NAMES.has(path.basename(filePath).toLowerCase())
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function errorResponse(error, code = 'internal') {
  const message = String(error?.message ?? error)
  return jsonResponse(500, { ok: false, error: code, message })
}

function badRequest(error, message) {
  return jsonResponse(400, { ok: false, error, message })
}

function unsupportedResponse() {
  return badRequest('unsupported', '磁盘清理仅支持 Windows（win32）。')
}

async function readJson(request) {
  try {
    const text = await request.text()
    if (!text || text.trim().length === 0) return {}
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function readQuery(request) {
  const out = {}
  try {
    const url = new URL(String(request?.url ?? ''), 'http://localhost')
    for (const [key, value] of url.searchParams) out[key] = value
  } catch {
    /* URL 坏掉就当作没有 query */
  }
  return out
}

function normalizeProgress(progress) {
  return {
    phase: typeof progress?.phase === 'string' ? progress.phase : 'walk',
    done: Math.max(0, Number(progress?.done) || 0),
    total: Math.max(0, Number(progress?.total) || 0),
    bytes: Math.max(0, Number(progress?.bytes) || 0),
    current: typeof progress?.current === 'string' ? progress.current : '',
    categoryId: typeof progress?.categoryId === 'string' ? progress.categoryId : '',
  }
}

function makePlanToken(scanId, categories, totals) {
  const parts = (Array.isArray(categories) ? categories : []).map(
    (category) => `${category.id}:${Number(category.scan?.bytes) || 0}:${Number(category.scan?.files) || 0}`,
  )
  const canonical = [VERSION, scanId, ...parts, Number(totals?.bytes) || 0, Number(totals?.files) || 0].join('|')
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function powershellPath() {
  const root = process.env.SystemRoot || 'C:\\Windows'
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

/** 一次启动 powershell 批量处理回收站请求（stdout 逐行 JSON）。 */
function runPowerShell(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: '', timedOut: false, spawnError: String(error?.message ?? error) })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        child.kill()
      } catch {
        /* 杀不掉也要收尾 */
      }
      resolve({ code: -1, stdout, stderr, timedOut: true, spawnError: null })
    }, timeoutMs)
    const finish = (code, spawnError = null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut: false, spawnError })
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4000)
    })
    child.on('error', (error) => finish(-1, String(error?.message ?? error)))
    child.on('exit', (code) => finish(Number.isFinite(code) ? code : -1))
  })
}

function parseRecycleOutput(stdout) {
  const out = new Map()
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const index = Number(parsed?.i)
    if (!Number.isInteger(index) || index < 0) continue
    out.set(index, {
      ok: parsed.ok === true,
      reason: typeof parsed.reason === 'string' ? parsed.reason : '',
    })
  }
  return out
}

// 回收站脚本：路径列表由 Host 写成 JSON 数组，这里按索引输出逐条结果，
// 避免路径里的中文/引号参与 stdout 的行协议。
const RECYCLE_SCRIPT = String.raw`param([string]$ListFile)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DskRecycle {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct Op {
    public IntPtr hwnd;
    public uint wFunc;
    [MarshalAs(UnmanagedType.LPWStr)] public string pFrom;
    [MarshalAs(UnmanagedType.LPWStr)] public string pTo;
    public ushort fFlags;
    public int fAnyOperationsAborted;
    public IntPtr hNameMappings;
    [MarshalAs(UnmanagedType.LPWStr)] public string lpszProgressTitle;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern int SHFileOperation(ref Op op);
  // FO_DELETE=3；ALLOWUNDO(0x40)|NOCONFIRMATION(0x10)|SILENT(0x04)|NOERRORUI(0x400)
  public static int Delete(string path) {
    Op op = new Op();
    op.wFunc = 3;
    op.pFrom = path + "\0";
    op.fFlags = (ushort)(0x40 | 0x10 | 0x04 | 0x400);
    return SHFileOperation(ref op);
  }
}
'@
$raw = Get-Content -LiteralPath $ListFile -Raw -Encoding UTF8
$items = @($raw | ConvertFrom-Json)
for ($i = 0; $i -lt $items.Count; $i++) {
  $p = [string]$items[$i]
  try {
    if (-not ([System.IO.Directory]::Exists($p) -or [System.IO.File]::Exists($p))) {
      throw 'not-found'
    }
    # 静默调用 shell 回收站：无确认框、无错误弹窗，失败返回 Win32 错误码。
    $code = [DskRecycle]::Delete($p)
    if ($code -ne 0) { throw ('shfileop-' + $code) }
    Write-Output ('{"i":' + $i + ',"ok":true}')
  } catch {
    $msg = ([string]$_.Exception.Message) -replace '[\r\n\t]+', ' '
    if ($msg.Length -gt 300) { $msg = $msg.Substring(0, 300) }
    $obj = New-Object System.Collections.Specialized.OrderedDictionary
    $obj.Add('i', $i)
    $obj.Add('ok', $false)
    $obj.Add('reason', $msg)
    Write-Output (ConvertTo-Json -InputObject $obj -Compress)
  }
}
`

const HOLDER_SCRIPT = String.raw`param([string]$ListFile)
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class DskHolder {
  [StructLayout(LayoutKind.Sequential)]
  public struct UniqueProcess { public int dwProcessId; public System.Runtime.InteropServices.ComTypes.FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct ProcessInfo {
    public UniqueProcess Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint h, int flags, string key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint h);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint h, uint nFiles, string[] files, uint nApps, IntPtr apps, uint nServices, string[] services);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint h, out uint needed, ref uint count, [In, Out] ProcessInfo[] infos, out uint reasons);
  public static string Who(string path) {
    uint session = 0;
    string key = Guid.NewGuid().ToString();
    if (RmStartSession(out session, 0, key) != 0) return "";
    try {
      if (RmRegisterResources(session, 1, new[] { path }, 0, IntPtr.Zero, 0, null) != 0) return "";
      uint needed = 0, count = 0, reasons = 0;
      RmGetList(session, out needed, ref count, null, out reasons);
      if (needed == 0) return "";
      var arr = new ProcessInfo[needed];
      count = needed;
      RmGetList(session, out needed, ref count, arr, out reasons);
      var names = new List<string>();
      for (int i = 0; i < count; i++) {
        string name = arr[i].strAppName;
        if (string.IsNullOrEmpty(name)) name = arr[i].strServiceShortName;
        if (!string.IsNullOrEmpty(name) && !names.Contains(name)) names.Add(name);
      }
      return string.Join(", ", names.ToArray());
    } finally { RmEndSession(session); }
  }
}
'@
$raw = Get-Content -LiteralPath $ListFile -Raw -Encoding UTF8
$items = @($raw | ConvertFrom-Json)
foreach ($p in $items) {
  $who = ''
  try { $who = [DskHolder]::Who([string]$p) } catch { $who = '' }
  $obj = New-Object System.Collections.Specialized.OrderedDictionary
  $obj.Add('path', [string]$p)
  $obj.Add('holder', $who)
  Write-Output (ConvertTo-Json -InputObject $obj -Compress)
}
`

const GROUP_LABEL = {
  temp: '临时文件',
  browser: '浏览器缓存',
  gpu: '显卡缓存',
  system: '系统文件',
  dev: '开发工具',
  app: '应用数据',
  large: '大文件',
  info: '仅展示',
}

const RISK_LABEL = {
  safe: '安全',
  review: '需复核',
  info: '仅展示',
}

// =====================================================================
// 插件入口
// =====================================================================

export function apply(ctx, config) {
  const statePaths = store.paths()
  const statePath = statePaths.stateFile

  const cfg = { ...DEFAULTS }
  const runtime = {
    booted: false,
    bootPromise: null,
    env: null,
    job: null,
    cancel: null,
    lastScan: null,
    history: [],
    bigfiles: null,
    duplicates: null,
    spacemap: null,
    recycleProbe: null,
    apps: { edge: false, chrome: false, explorer: false, code: false },
    appsAt: 0,
    appsProbe: null,
    disposed: false,
  }

  let categoriesCache = { at: 0, list: [] }
  let volumesCache = { at: 0, list: [], promise: null }
  let quarantineCache = { at: 0, value: null }

  // -------------------------------------------------------------------
  // 配置
  // -------------------------------------------------------------------

  function coerceConfigValue(key, value) {
    if (key === 'mode') {
      return value === 'recycle' || value === 'delete' || value === 'quarantine' ? value : 'quarantine'
    }
    const template = DEFAULTS[key]
    if (Array.isArray(template)) {
      if (!Array.isArray(value)) return [...template]
      const out = []
      const seen = new Set()
      for (const item of value) {
        if (typeof item !== 'string') continue
        const text = item.trim()
        if (!text || seen.has(text)) continue
        seen.add(text)
        out.push(text)
      }
      return out
    }
    if (typeof template === 'boolean') return value === true || value === 'true'
    if (typeof template === 'number') {
      const number = Number(value)
      return Number.isFinite(number) ? number : template
    }
    return typeof value === 'string' ? value : template
  }

  function constrainConfig() {
    cfg.minAgeDays = clamp(Math.round(cfg.minAgeDays), 1, 365)
    cfg.quarantineRetentionDays = clamp(Math.round(cfg.quarantineRetentionDays), 1, 365)
    cfg.bigFileMinMB = clamp(Math.round(cfg.bigFileMinMB), 1, 102400)
    cfg.maxBatchFiles = clamp(Math.round(cfg.maxBatchFiles), 1, 500000)
    cfg.maxBatchBytes = clamp(Math.round(cfg.maxBatchBytes), 1048576, 1099511627776)
    cfg.mode = cfg.mode === 'recycle' || cfg.mode === 'delete' ? cfg.mode : 'quarantine'
    cfg.allowPermanentDelete = cfg.allowPermanentDelete === true
    cfg.allowUserFileDeletion = cfg.allowUserFileDeletion === true
    cfg.allowHuge = cfg.allowHuge === true
    cfg.disabledCategories = Array.isArray(cfg.disabledCategories) ? cfg.disabledCategories : []
    cfg.protectedPaths = Array.isArray(cfg.protectedPaths) ? cfg.protectedPaths : []
    cfg.extraCachePaths = Array.isArray(cfg.extraCachePaths) ? cfg.extraCachePaths : []
  }

  function assignConfig(source) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return
    for (const key of Object.keys(DEFAULTS)) {
      if (source[key] === undefined || source[key] === null) continue
      cfg[key] = coerceConfigValue(key, source[key])
    }
    constrainConfig()
  }

  function publicConfig() {
    return {
      minAgeDays: cfg.minAgeDays,
      mode: cfg.mode,
      quarantineRetentionDays: cfg.quarantineRetentionDays,
      disabledCategories: [...cfg.disabledCategories],
      protectedPaths: [...cfg.protectedPaths],
      extraCachePaths: [...cfg.extraCachePaths],
      allowPermanentDelete: cfg.allowPermanentDelete,
      allowUserFileDeletion: cfg.allowUserFileDeletion,
      allowHuge: cfg.allowHuge,
      bigFileMinMB: cfg.bigFileMinMB,
      maxBatchFiles: cfg.maxBatchFiles,
      maxBatchBytes: cfg.maxBatchBytes,
      discoverApps: cfg.discoverApps !== false,
    }
  }

  function invalidateCaches() {
    categoriesCache = { at: 0, list: [] }
    volumesCache = { at: 0, list: [], promise: null }
    quarantineCache = { at: 0, value: null }
    runtime.env = null
  }

  // -------------------------------------------------------------------
  // 启动（只读：目录 / 配置 / 历史；绝不自动清理）
  // -------------------------------------------------------------------

  runtime.bootPromise = (async () => {
    try {
      await store.ensureDirs()
    } catch (error) {
      log(`初始化状态目录失败：${String(error?.message ?? error)}`)
    }
    assignConfig(DEFAULTS)
    assignConfig(config)
    try {
      const stored = await store.readConfig({})
      assignConfig(stored)
    } catch (error) {
      log(`读取配置失败，使用默认值：${String(error?.message ?? error)}`)
    }
    try {
      const saved = JSON.parse(readFileSync(statePath, 'utf8'))
      const scan = saved?.lastScan
      if (scan && typeof scan === 'object' && Number.isFinite(Number(scan.finishedAt))) {
        const age = Date.now() - Number(scan.finishedAt)
        if (age >= 0 && age < 24 * 3600 * 1000) {
          runtime.lastScan = scan
          runtime.lastScan.fromDisk = true
        }
      }
    } catch {
      /* 没有上次扫描摘要很正常 */
    }
    try {
      runtime.history = await store.readJournal({ limit: 60 })
    } catch (error) {
      log(`读取历史失败：${String(error?.message ?? error)}`)
    }
    runtime.booted = true
  })().catch((error) => {
    runtime.booted = true
    log(`启动流程异常：${String(error?.message ?? error)}`)
  })

  function ensureBoot() {
    return runtime.bootPromise
  }

  // -------------------------------------------------------------------
  // 查询与缓存
  // -------------------------------------------------------------------

  function getEnv() {
    if (runtime.env) return runtime.env
    let env = {}
    try {
      env = engine.resolveEnv({}) ?? {}
    } catch (error) {
      log(`解析环境变量失败：${String(error?.message ?? error)}`)
      env = {}
    }
    runtime.env = env && typeof env === 'object' ? env : {}
    return runtime.env
  }

  function getCategories(force = false) {
    const now = Date.now()
    if (!force && categoriesCache.list.length > 0 && now - categoriesCache.at < 60000) return categoriesCache.list
    let list = []
    try {
      list = engine.listCategories(getEnv(), cfg)
    } catch (error) {
      log(`列出类别失败：${String(error?.message ?? error)}`)
      list = []
    }
    if (!Array.isArray(list)) list = []
    list = list.filter((category) => category && typeof category.id === 'string')
    if (list.length > 0) categoriesCache = { at: now, list }
    return list
  }

  function normalizeVolume(volume) {
    const totalBytes = Number(volume?.totalBytes) || 0
    const freeBytes = Number(volume?.freeBytes) || 0
    const usedPct = Number.isFinite(Number(volume?.usedPct))
      ? round1(Number(volume.usedPct))
      : totalBytes > 0
        ? round1(((totalBytes - freeBytes) / totalBytes) * 100)
        : 0
    return {
      mount: typeof volume?.mount === 'string' ? volume.mount : '',
      label: typeof volume?.label === 'string' ? volume.label : '',
      totalBytes,
      freeBytes,
      usedPct,
    }
  }

  async function getVolumes() {
    const now = Date.now()
    if (volumesCache.list.length > 0 && now - volumesCache.at < 10000) return volumesCache.list
    if (volumesCache.promise) return volumesCache.promise
    volumesCache.promise = (async () => {
      let list = []
      try {
        const reply = await engine.listVolumes()
        if (Array.isArray(reply)) list = reply
      } catch (error) {
        log(`读取卷信息失败：${String(error?.message ?? error)}`)
      }
      list = list.filter((volume) => volume && typeof volume === 'object').map(normalizeVolume)
      volumesCache = { at: Date.now(), list, promise: null }
      return list
    })()
    return volumesCache.promise
  }

  function execText(exe, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      let child
      try {
        child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        reject(error)
        return
      }
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          /* 忽略 */
        }
        finish(new Error(`${exe} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      child.stdout.setEncoding('utf8')
      child.stderr.setEncoding('utf8')
      child.stdout.on('data', (chunk) => {
        stdout += chunk
      })
      child.stderr.on('data', (chunk) => {
        stderr = (stderr + chunk).slice(-2000)
      })
      child.on('error', (error) => finish(error))
      child.on('exit', (code) => {
        if (code === 0) finish(null, stdout)
        else finish(new Error(`${exe} 退出码 ${code}${stderr ? `：${stderr.slice(-200)}` : ''}`))
      })
    })
  }

  async function getApps() {
    if (!isWindows()) return { edge: false, chrome: false, explorer: false, code: false }
    const now = Date.now()
    if (runtime.appsAt > 0 && now - runtime.appsAt < 15000) return runtime.apps
    if (runtime.appsProbe) return runtime.appsProbe
    runtime.appsProbe = (async () => {
      let apps = { edge: false, chrome: false, explorer: false, code: false }
      try {
        const output = String(await execText('tasklist', ['/FO', 'CSV', '/NH'], 6000)).toLowerCase()
        apps = {
          edge: output.includes('msedge.exe'),
          chrome: output.includes('chrome.exe'),
          explorer: output.includes('explorer.exe'),
          code: output.includes('code.exe'),
        }
      } catch (error) {
        log(`检测运行中进程失败：${String(error?.message ?? error)}`)
      }
      runtime.apps = apps
      runtime.appsAt = Date.now()
      runtime.appsProbe = null
      return apps
    })()
    return runtime.appsProbe
  }

  async function getQuarantine(force = false) {
    const now = Date.now()
    if (!force && quarantineCache.value && now - quarantineCache.at < 2500) return quarantineCache.value
    let value
    try {
      value = await store.quarantineStats()
    } catch (error) {
      log(`读取隔离区统计失败：${String(error?.message ?? error)}`)
      value = { dir: statePaths.quarantineDir, bytes: 0, files: 0, batches: [], batchCount: 0, oldestAt: null }
    }
    quarantineCache = { at: now, value }
    return value
  }

  function invalidateQuarantine() {
    quarantineCache = { at: 0, value: null }
  }

  // -------------------------------------------------------------------
  // 任务调度
  // -------------------------------------------------------------------

  function isBusy() {
    return Boolean(runtime.job && runtime.job.status === 'running')
  }

  function jobSnapshot() {
    const job = runtime.job
    if (!job) return null
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      progress: { ...job.progress },
      result: job.result ?? null,
      error: job.error ?? null,
    }
  }

  function summarizeJobResult(kind, result) {
    if (!result || typeof result !== 'object') return null
    if (kind === 'scan') {
      return {
        scanId: result.scanId ?? null,
        planToken: result.planToken ?? null,
        totals: result.totals ?? null,
        durationMs: Number(result.durationMs) || 0,
        cancelled: result.cancelled === true,
      }
    }
    if (kind === 'bigfiles') {
      return {
        id: result.id ?? null,
        roots: Array.isArray(result.roots) ? result.roots : [],
        minBytes: Number(result.minBytes) || 0,
        totalBytes: Number(result.totalBytes) || 0,
        files: Array.isArray(result.files) ? result.files.length : 0,
        truncated: result.truncated === true,
        durationMs: Number(result.durationMs) || 0,
        cancelled: result.cancelled === true,
      }
    }
    if (kind === 'duplicates') {
      return {
        id: result.id ?? null,
        groups: Array.isArray(result.groups) ? result.groups.length : 0,
        totalWastedBytes: Number(result.totalWastedBytes) || 0,
        scannedFiles: Number(result.scannedFiles) || 0,
        durationMs: Number(result.durationMs) || 0,
        cancelled: result.cancelled === true,
      }
    }
    if (kind === 'spacemap') {
      return {
        id: result.id ?? null,
        root: result.root ?? null,
        totalBytes: Number(result.totalBytes) || 0,
        entries: Array.isArray(result.entries) ? result.entries.length : 0,
        partial: result.partial === true,
        durationMs: Number(result.durationMs) || 0,
        cancelled: result.cancelled === true,
      }
    }
    return result
  }

  function startJob(kind, runner) {
    if (isBusy()) return { ok: false, busy: true }
    const job = {
      id: `job-${Date.now()}-${hex(2)}`,
      kind,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      progress: { phase: 'walk', done: 0, total: 0, bytes: 0, current: '', categoryId: '' },
      result: null,
      error: null,
    }
    // 引擎（hash 流）需要真正的 AbortSignal，这里同时维护 aborted 标志，
    // 让两类取消检查（signal.aborted / token.aborted）保持一致。
    const controller = new AbortController()
    const token = {
      aborted: false,
      at: Date.now(),
      signal: controller.signal,
      abort() {
        this.aborted = true
        try {
          controller.abort()
        } catch {
          /* 已经 abort 过就忽略 */
        }
      },
    }
    runtime.job = job
    runtime.cancel = token
    void (async () => {
      try {
        const result = await runner(job, token)
        const cancelled = token.aborted === true || result?.cancelled === true
        job.status = cancelled ? 'cancelled' : 'done'
        job.result = summarizeJobResult(kind, result)
        job.progress.phase = 'done'
      } catch (error) {
        const message = String(error?.message ?? error)
        const cancelled = token.aborted === true || /cancel/i.test(message)
        job.status = cancelled ? 'cancelled' : 'error'
        if (!cancelled) {
          job.error = { code: String(error?.code ?? 'job-failed'), message }
          log(`${kind} 任务失败：${message}`)
        }
        job.progress.phase = 'done'
        job.result = null
      } finally {
        job.finishedAt = Date.now()
        if (runtime.cancel === token) runtime.cancel = null
      }
    })()
    return { ok: true, jobId: job.id }
  }

  function cancelJob() {
    const job = runtime.job
    if (!job || job.status !== 'running') return { cancelled: false, jobId: job?.id ?? null }
    if (runtime.cancel) runtime.cancel.abort()
    return { cancelled: true, jobId: job.id }
  }

  async function waitJob(jobId, timeoutMs) {
    const started = Date.now()
    while (true) {
      const job = runtime.job
      if (!job) throw new Error('任务状态丢失，请重试。')
      if (job.id !== jobId) throw new Error('已有新的任务启动，旧任务结果已不可读。')
      if (job.status !== 'running') return job
      if (Date.now() - started > Math.max(1000, timeoutMs)) {
        throw new Error(`任务超时（约 ${Math.round(timeoutMs / 1000)} 秒）。可先用 disk_status 查看进度，或在面板里取消后重试。`)
      }
      await sleep(200)
    }
  }

  // -------------------------------------------------------------------
  // 扫描
  // -------------------------------------------------------------------

  function normalizeMinAgeDays(requested) {
    const base = clamp(Math.round(cfg.minAgeDays), 1, 365)
    const n = Number(requested)
    if (!Number.isFinite(n) || n <= 0) return base
    return clamp(Math.round(n), base, 365)
  }

  function pickScanCategoryIds(requested) {
    const categories = getCategories()
    const disabled = new Set(cfg.disabledCategories.map(String))
    const selectable = categories.filter((category) => !disabled.has(category.id))
    if (Array.isArray(requested) && requested.length > 0) {
      const wanted = new Set(requested.filter((value) => typeof value === 'string'))
      return selectable.filter((category) => wanted.has(category.id)).map((category) => category.id)
    }
    return selectable.map((category) => category.id)
  }

  function normalizeTotals(raw, categories) {
    const totals = {
      bytes: 0,
      files: 0,
      safeBytes: 0,
      reviewBytes: 0,
      infoBytes: 0,
      byGroup: {},
    }
    let hasRaw = false
    if (raw && typeof raw === 'object') {
      hasRaw = true
      totals.bytes = Math.max(0, Number(raw.bytes) || 0)
      totals.files = Math.max(0, Number(raw.files) || 0)
      totals.safeBytes = Math.max(0, Number(raw.safeBytes) || 0)
      totals.reviewBytes = Math.max(0, Number(raw.reviewBytes) || 0)
      totals.infoBytes = Math.max(0, Number(raw.infoBytes) || 0)
      if (raw.byGroup && typeof raw.byGroup === 'object' && !Array.isArray(raw.byGroup)) {
        for (const [group, bytes] of Object.entries(raw.byGroup)) {
          const n = Number(bytes)
          if (Number.isFinite(n) && n > 0) totals.byGroup[group] = n
        }
      }
    }
    if (!hasRaw || (totals.bytes === 0 && totals.files === 0 && Array.isArray(categories) && categories.length > 0)) {
      const byGroup = {}
      for (const category of categories) {
        const bytes = Math.max(0, Number(category?.scan?.bytes) || 0)
        const files = Math.max(0, Number(category?.scan?.files) || 0)
        totals.bytes += bytes
        totals.files += files
        const group = typeof category?.group === 'string' ? category.group : 'other'
        byGroup[group] = (byGroup[group] || 0) + bytes
        if (category?.risk === 'info') totals.infoBytes += bytes
        else if (category?.risk === 'review') totals.reviewBytes += bytes
        else totals.safeBytes += bytes
      }
      if (Object.keys(byGroup).length > 0) totals.byGroup = { ...byGroup, ...totals.byGroup }
    }
    return totals
  }

  function normalizeWarnings(raw) {
    if (!Array.isArray(raw)) return []
    const out = []
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue
      const text = typeof item.text === 'string' ? item.text : ''
      if (!text) continue
      out.push({
        code: typeof item.code === 'string' ? item.code : 'notice',
        text,
        level: item.level === 'warn' ? 'warn' : 'info',
      })
    }
    return out.slice(0, 20)
  }

  function normalizeProtected(raw) {
    const out = { count: 0, samples: [] }
    if (raw && typeof raw === 'object') {
      out.count = Math.max(0, Number(raw.count) || 0)
      if (Array.isArray(raw.samples)) {
        out.samples = raw.samples
          .filter((sample) => sample && typeof sample.path === 'string')
          .slice(0, 10)
          .map((sample) => ({
            path: sample.path,
            reason: typeof sample.reason === 'string' ? sample.reason : 'protected',
          }))
      }
    }
    return out
  }

  function trimCategoryScan(scan) {
    if (!scan || typeof scan !== 'object') return null
    return {
      bytes: Math.max(0, Number(scan.bytes) || 0),
      files: Math.max(0, Number(scan.files) || 0),
      skipped: Math.max(0, Number(scan.skipped) || 0),
      denied: Math.max(0, Number(scan.denied) || 0),
      truncated: scan.truncated === true,
      sizeOnly: scan.sizeOnly === true,
      items: [],
      notes: Array.isArray(scan.notes) ? scan.notes.filter((v) => typeof v === 'string') : [],
      errors: [],
    }
  }

  function persistScan(scan) {
    try {
      mkdirSync(path.dirname(statePath), { recursive: true })
      const trimmed = {
        version: VERSION,
        savedAt: Date.now(),
        lastScan: {
          ...scan,
          categories: (Array.isArray(scan.categories) ? scan.categories : []).map((category) => ({
            ...category,
            scan: trimCategoryScan(category.scan),
          })),
        },
      }
      const tmp = `${statePath}.${process.pid}.tmp`
      writeFileSync(tmp, JSON.stringify(trimmed), 'utf8')
      renameSync(tmp, statePath)
    } catch (error) {
      log(`持久化扫描摘要失败：${String(error?.message ?? error)}`)
    }
  }

  async function runScanJob(job, token, { categoryIds, minAgeDays }) {
    const env = getEnv()
    job.progress = { phase: 'walk', done: 0, total: 0, bytes: 0, current: '', categoryId: '' }
    const reply = await engine.scanCategories({
      categoryIds,
      minAgeDays,
      env,
      config: cfg,
      signal: token.signal,
      onProgress: (progress) => {
        job.progress = normalizeProgress(progress)
      },
    })
    if (token.aborted) return { cancelled: true, scanId: null, planToken: null, totals: null, durationMs: Date.now() - job.startedAt }
    const categories = (Array.isArray(reply?.categories) ? reply.categories : []).filter(
      (category) => category && typeof category.id === 'string',
    )
    const totals = normalizeTotals(reply?.totals, categories)
    const finishedAt = Date.now()
    const scanId = `scan-${finishedAt}-${hex(3)}`
    const scan = {
      scanId,
      planToken: makePlanToken(scanId, categories, totals),
      startedAt: job.startedAt,
      finishedAt,
      durationMs: finishedAt - job.startedAt,
      minAgeDays,
      categories,
      totals,
      warnings: normalizeWarnings(reply?.warnings),
      protected: normalizeProtected(reply?.protected),
      at: finishedAt,
      fromDisk: false,
    }
    runtime.lastScan = scan
    persistScan(scan)
    job.progress = { phase: 'done', done: totals.files, total: totals.files, bytes: totals.bytes, current: '', categoryId: '' }
    return { scanId, planToken: scan.planToken, totals, durationMs: scan.durationMs, categories: categories.length }
  }

  function startScan({ categoryIds, minAgeDays, trigger = 'ui' }) {
    if (isBusy()) return { ok: false, busy: true }
    const ids = Array.isArray(categoryIds) && categoryIds.length > 0 ? categoryIds : pickScanCategoryIds(null)
    if (ids.length === 0) {
      return { ok: false, error: 'no-category', message: '没有可扫描的类别（可能都被配置禁用了）。' }
    }
    const age = normalizeMinAgeDays(minAgeDays)
    const started = startJob('scan', (job, token) => runScanJob(job, token, { categoryIds: ids, minAgeDays: age }))
    if (started.ok) log(`扫描任务启动：${ids.length} 个类别，最小年龄 ${age} 天，来源 ${trigger}`)
    return started
  }

  // -------------------------------------------------------------------
  // 清理：校验 / 收集 / 执行
  // -------------------------------------------------------------------

  function normalizeMode(value) {
    return value === 'quarantine' || value === 'recycle' || value === 'delete' ? value : null
  }

  function validateClean(body) {
    if (!body || body.confirm !== true) {
      return { error: 'confirm-required', message: '清理必须带 confirm:true 明确确认。' }
    }
    const scan = runtime.lastScan
    if (!scan) {
      return { error: 'no-scan', message: '还没有可用的扫描结果，请先扫描（POST api/disk-cleaner.scan）。' }
    }
    const planToken = typeof body.planToken === 'string' ? body.planToken.trim() : ''
    if (!planToken) {
      return { error: 'stale-plan', message: '缺少 planToken，请先扫描并把 planToken 原样带回。' }
    }
    if (planToken !== scan.planToken) {
      return { error: 'stale-plan', message: 'planToken 与最近一次扫描不匹配，请重新扫描。' }
    }
    const finishedAt = Number(scan.finishedAt) || 0
    if (!finishedAt || Date.now() - finishedAt > PLAN_TTL_MS) {
      return { error: 'stale-plan', message: '扫描结果已超过 30 分钟，请重新扫描后再清理。' }
    }
    const mode = normalizeMode(body.mode ?? cfg.mode)
    if (!mode) {
      return { error: 'bad-mode', message: 'mode 只能是 quarantine、recycle 或 delete。' }
    }
    if (mode === 'delete' && !(cfg.allowPermanentDelete === true && body.allowPermanent === true)) {
      return {
        error: 'delete-forbidden',
        message: '永久删除需要配置 allowPermanentDelete=true，并且请求里带 allowPermanent:true。',
      }
    }
    const requested = Array.isArray(body.categoryIds)
      ? body.categoryIds.filter((value) => typeof value === 'string' && value.length > 0)
      : []
    if (requested.length === 0) {
      return { error: 'bad-request', message: 'categoryIds 不能为空，请至少选择一个类别。' }
    }
    const known = new Map()
    for (const category of Array.isArray(scan.categories) ? scan.categories : []) {
      if (category && typeof category.id === 'string') known.set(category.id, category)
    }
    const selected = []
    const seen = new Set()
    for (const id of requested) {
      if (seen.has(id)) continue
      seen.add(id)
      const category = known.get(id)
      if (!category) {
        return { error: 'bad-category', message: `类别「${id}」不在上次扫描结果里，请重新扫描。` }
      }
      if (category.action !== 'clean' || category.risk === 'info') {
        return { error: 'not-cleanable', message: `类别「${category.title ?? id}」只展示、不可清理。` }
      }
      if (mode === 'delete' && category.risk !== 'safe') {
        return {
          error: 'not-cleanable',
          message: `永久删除只允许 risk=safe 的类别，「${category.title ?? id}」标记为 ${category.risk}。`,
        }
      }
      selected.push(category)
    }
    return {
      ok: true,
      scan,
      mode,
      selected,
      categoryIds: selected.map((category) => category.id),
      minAgeDays: normalizeMinAgeDays(scan.minAgeDays),
      allowHuge: body.allowHuge === true || cfg.allowHuge === true,
    }
  }

  function extensionAllowed(category, filePath) {
    try {
      if (policy.isForbiddenFileName(category, filePath)) return false
    } catch {
      /* 过滤失败就按允许处理，后续 assessFile 还会再挡一次 */
    }
    let allowed = null
    try {
      allowed = policy.allowedExtensionsFor(category)
    } catch {
      allowed = null
    }
    if (!Array.isArray(allowed) || allowed.length === 0) return true
    const ext = path.extname(filePath).toLowerCase()
    return allowed.some((value) => String(value).toLowerCase() === ext)
  }

  async function expandGlobPath(pattern, budgetMs = 5000) {
    const started = Date.now()
    const root = path.parse(pattern).root || 'C:\\'
    const rest = pattern.slice(root.length).split(/[\\/]+/).filter(Boolean)
    let current = [root]
    for (const segment of rest) {
      if (Date.now() - started > budgetMs) break
      if (segment === '*' || segment === '?') {
        const next = []
        for (const base of current) {
          let entries = []
          try {
            entries = await fs.readdir(base, { withFileTypes: true })
          } catch {
            continue
          }
          for (const entry of entries) {
            if (!entry.isDirectory()) continue
            next.push(path.join(base, entry.name))
          }
        }
        current = next
      } else if (/[*?]/.test(segment)) {
        const regex = new RegExp(`^${segment.split(/\*/).map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i')
        const next = []
        for (const base of current) {
          let entries = []
          try {
            entries = await fs.readdir(base, { withFileTypes: true })
          } catch {
            continue
          }
          for (const entry of entries) {
            if (regex.test(entry.name)) next.push(path.join(base, entry.name))
          }
        }
        current = next
      } else {
        current = current.map((base) => path.join(base, segment))
      }
    }
    return current
  }

  async function walkDirectory(rootDir, category, token, out) {
    const stack = [{ dir: rootDir, depth: 0 }]
    while (stack.length > 0) {
      if (token.aborted) return
      const current = stack.pop()
      let entries = []
      try {
        entries = await fs.readdir(current.dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (token.aborted) return
        if (entry.isSymbolicLink()) continue
        const full = path.join(current.dir, entry.name)
        if (entry.isDirectory()) {
          const lowerName = entry.name.toLowerCase()
          if (lowerName === '.git' || lowerName === '.svn' || lowerName === '.hg') continue
          if (lowerName === 'system volume information' || lowerName === '$recycle.bin') continue
          if (category.id === 'user-temp' && /^dsh-spill-/i.test(entry.name)) continue
          if (current.depth + 1 > MAX_DEPTH) continue
          stack.push({ dir: full, depth: current.depth + 1 })
          continue
        }
        if (!entry.isFile()) continue
        if (!extensionAllowed(category, full)) continue
        out.push({ path: full, bytes: 0, mtime: 0 })
      }
    }
  }

  /** 走一遍类别的 roots，返回展开后的具体根目录（供 policy 复核 containment）。 */
  async function walkCategoryRoots(category, token, out) {
    const rawRoots = Array.isArray(category.roots)
      ? category.roots.filter((value) => typeof value === 'string' && value.length > 0)
      : []
    const concrete = []
    const seen = new Set()
    for (const raw of rawRoots) {
      if (token.aborted) return concrete
      let expanded = [raw]
      if (/[*?]/.test(raw)) {
        try {
          expanded = await expandGlobPath(raw)
        } catch (error) {
          log(`展开通配 roots 失败（${category.id}）：${String(error?.message ?? error)}`)
          expanded = []
        }
      }
      for (const target of expanded) {
        if (token.aborted) return concrete
        if (typeof target !== 'string' || target.length === 0) continue
        const abs = path.resolve(target)
        const key = comparePath(abs)
        if (seen.has(key)) continue
        seen.add(key)
        let stat
        try {
          stat = await fs.lstat(abs)
        } catch {
          continue
        }
        if (stat.isSymbolicLink()) continue
        if (stat.isFile()) {
          concrete.push(abs)
          if (extensionAllowed(category, abs)) out.push({ path: abs, bytes: stat.size, mtime: stat.mtimeMs })
          continue
        }
        if (!stat.isDirectory()) continue
        concrete.push(abs)
        await walkDirectory(abs, category, token, out)
      }
    }
    return concrete
  }

  function addBreakdown(map, categoryId, bytes, files) {
    const slot = map.get(categoryId) ?? { categoryId, bytes: 0, files: 0 }
    slot.bytes += Number(bytes) || 0
    slot.files += Number(files) || 0
    map.set(categoryId, slot)
  }

  async function executeQuarantine(plan, files, token, job) {
    const batch = await store.createBatch({ mode: 'quarantine', trigger: plan.trigger, categoryIds: plan.categoryIds })
    const breakdown = new Map()
    const errors = []
    let bytes = 0
    let stored = 0
    let failed = 0
    let cancelled = false
    for (let i = 0; i < files.length; i += 1) {
      if (token.aborted) {
        cancelled = true
        break
      }
      const file = files[i]
      const result = await store.stageFile(batch, {
        originalPath: file.path,
        bytes: file.bytes,
        mtime: file.mtime,
        categoryId: file.categoryId,
      })
      if (result.ok) {
        stored += 1
        bytes += file.bytes
        addBreakdown(breakdown, file.categoryId, file.bytes, 1)
      } else {
        failed += 1
        if (errors.length < 200) errors.push({ path: file.path, reason: String(result.reason ?? 'stage-failed') })
      }
      if (i % 20 === 0) {
        job.progress = { phase: 'stage', done: i + 1, total: files.length, bytes, current: file.path, categoryId: file.categoryId }
      }
    }
    const finalized = await store.finalizeBatch(batch, {})
    if (!finalized.ok) {
      log(`隔离批次 ${batch.batchId} 收尾失败：${finalized.reason ?? 'unknown'}`)
    }
    job.progress = { phase: 'stage', done: files.length, total: files.length, bytes, current: '', categoryId: '' }
    return {
      batchId: stored > 0 && finalized.ok ? batch.batchId : null,
      restorable: stored > 0 && finalized.ok === true,
      bytes,
      files: stored,
      failed,
      errors,
      notes: finalized.ok ? [] : ['隔离批次清单写入失败，这批文件可能无法通过面板撤销。'],
      categoryBreakdown: [...breakdown.values()],
      cancelled,
    }
  }

  // 回收站是否真的能“可恢复地删除”：不同机器的回收站可能被策略关闭（NukeOnDelete=1）。
  // 用一个 5 字节探针文件先走一遍：删掉后能在回收站里找到才允许 recycle 模式，
  // 否则整批拒绝执行——绝不把“移到回收站”悄悄变成永久删除。
  async function probeRecycleBin() {
    if (runtime.recycleProbe) return runtime.recycleProbe
    const env = getEnv()
    const dir = env.TEMP || env.TMP
    const fallback = { available: false, reason: 'probe-unavailable' }
    if (!dir) {
      runtime.recycleProbe = fallback
      return fallback
    }
    let probe = null
    let listFile = null
    let scriptFile = null
    let result = fallback
    try {
      await fs.mkdir(dir, { recursive: true })
      await fs.mkdir(statePaths.tmpDir, { recursive: true })
      const tag = `dsk-recycle-probe-${process.pid}-${Date.now()}`
      probe = path.join(dir, `${tag}.tmp`)
      listFile = path.join(statePaths.tmpDir, `recycle-probe-list-${tag}.json`)
      scriptFile = path.join(statePaths.tmpDir, `recycle-probe-${tag}.ps1`)
      await fs.writeFile(probe, 'probe', 'utf8')
      await fs.writeFile(listFile, JSON.stringify([probe]), 'utf8')
      await fs.writeFile(scriptFile, RECYCLE_SCRIPT, 'utf8')
      const run = await runPowerShell(
        powershellPath(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, '-ListFile', listFile],
        60000,
      )
      const outcome = parseRecycleOutput(run.stdout).get(0)
      if (!outcome?.ok) {
        result = { available: false, reason: 'probe-failed', detail: outcome?.reason || '' }
      } else {
        const name = path.basename(probe)
        const check = await runPowerShell(
          powershellPath(),
          ['-NoProfile', '-NonInteractive', '-Command',
            `$s=New-Object -ComObject Shell.Application; $n=@($s.NameSpace(10).Items()) | ForEach-Object { $_.Name }; if ($n -contains '${name}') { 'yes' } else { 'no' }`],
          30000,
        )
        const present = String(check.stdout || '').trim() === 'yes'
        if (present) {
          result = { available: true, checkedAt: Date.now() }
          // 探针进了回收站，清掉它（失败也只留 5 字节）。
          await runPowerShell(
            powershellPath(),
            ['-NoProfile', '-NonInteractive', '-Command',
              `$s=New-Object -ComObject Shell.Application; @($s.NameSpace(10).Items()) | Where-Object { $_.Name -eq '${name}' } | ForEach-Object { $_.InvokeVerb('delete') }`],
            30000,
          )
        } else {
          result = { available: false, reason: 'recycle-disabled' }
        }
      }
    } catch (error) {
      result = { available: false, reason: 'probe-error', detail: String(error?.message ?? error) }
    } finally {
      for (const target of [probe, listFile, scriptFile]) {
        if (!target) continue
        try {
          await fs.rm(target, { force: true })
        } catch {
          /* 探针清理失败不影响结论 */
        }
      }
    }
    runtime.recycleProbe = result
    return result
  }

  async function executeRecycle(plan, files, token, job) {
    const errors = []
    const breakdown = new Map()
    const notes = []
    let bytes = 0
    let recycled = 0
    let failed = 0
    const exe = powershellPath()
    let listFile = null
    let scriptFile = null
    try {
      await fs.mkdir(statePaths.tmpDir, { recursive: true })
      listFile = path.join(statePaths.tmpDir, `recycle-list-${process.pid}-${Date.now()}.json`)
      scriptFile = path.join(statePaths.tmpDir, `recycle-${process.pid}.ps1`)
      await fs.writeFile(listFile, JSON.stringify(files.map((file) => file.path)), 'utf8')
      await fs.writeFile(scriptFile, RECYCLE_SCRIPT, 'utf8')
    } catch (error) {
      const reason = `prepare-failed:${String(error?.code ?? error?.message ?? error)}`
      for (const file of files.slice(0, 100)) errors.push({ path: file.path, reason })
      return {
        batchId: null,
        bytes: 0,
        files: 0,
        failed: files.length,
        errors,
        notes: ['无法写入回收站临时清单，这批文件未处理。'],
        categoryBreakdown: [],
        cancelled: token.aborted === true,
      }
    }

    job.progress = { phase: 'stage', done: 0, total: files.length, bytes: 0, current: '正在送入回收站…', categoryId: '' }
    const run = await runPowerShell(
      exe,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, '-ListFile', listFile],
      240000,
    )
    const results = parseRecycleOutput(run.stdout)
    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]
      const result = results.get(i)
      if (result?.ok) {
        recycled += 1
        bytes += file.bytes
        addBreakdown(breakdown, file.categoryId, file.bytes, 1)
      } else {
        failed += 1
        if (errors.length < 200) errors.push({
          path: file.path,
          reason: String(
            result?.reason ||
              (run.timedOut ? 'powershell-timeout' : run.spawnError ? `powershell-spawn:${run.spawnError}` : 'recycle-failed'),
          ),
        })
      }
      if (i % 20 === 0) {
        job.progress = { phase: 'stage', done: i + 1, total: files.length, bytes, current: file.path, categoryId: file.categoryId }
      }
    }
    if (run.spawnError) notes.push(`无法启动 powershell.exe（${run.spawnError}），回收站模式不可用，可改用隔离区模式。`)
    else if (run.timedOut) notes.push('powershell 处理超时，未完成的部分计入失败。')
    if (run.code !== 0 && !run.timedOut && !run.spawnError) notes.push(`powershell 退出码 ${run.code}，请检查回收站是否可用。`)

    for (const target of [listFile, scriptFile]) {
      if (!target) continue
      try {
        await fs.rm(target, { force: true })
      } catch {
        /* 临时文件清不掉不影响结果 */
      }
    }
    job.progress = { phase: 'stage', done: files.length, total: files.length, bytes, current: '', categoryId: '' }
    return {
      batchId: null,
      restorable: false,
      bytes,
      files: recycled,
      failed,
      errors,
      notes,
      categoryBreakdown: [...breakdown.values()],
      cancelled: token.aborted === true,
    }
  }

  async function executePermanent(plan, files, token, job) {
    const errors = []
    const breakdown = new Map()
    let bytes = 0
    let removed = 0
    let failed = 0
    let cancelled = false
    for (let i = 0; i < files.length; i += 1) {
      if (token.aborted) {
        cancelled = true
        break
      }
      const file = files[i]
      try {
        await fs.rm(file.path, { force: true })
        removed += 1
        bytes += file.bytes
        addBreakdown(breakdown, file.categoryId, file.bytes, 1)
      } catch (error) {
        failed += 1
        if (errors.length < 200) {
          errors.push({ path: file.path, reason: String(error?.code ?? error?.message ?? error) })
        }
      }
      if (i % 20 === 0) {
        job.progress = { phase: 'stage', done: i + 1, total: files.length, bytes, current: file.path, categoryId: file.categoryId }
      }
    }
    job.progress = { phase: 'stage', done: files.length, total: files.length, bytes, current: '', categoryId: '' }
    return {
      batchId: null,
      restorable: false,
      bytes,
      files: removed,
      failed,
      errors,
      notes: [],
      categoryBreakdown: [...breakdown.values()],
      cancelled,
    }
  }

  async function executeCleanFiles(plan, files, token, job) {
    if (plan.mode === 'quarantine') return executeQuarantine(plan, files, token, job)
    if (plan.mode === 'recycle') return executeRecycle(plan, files, token, job)
    return executePermanent(plan, files, token, job)
  }

  async function runCleanJob(job, token, plan) {
    const env = getEnv()
    const startedAt = job.startedAt
    const notes = []
    const skipNotes = new Set()

    // 1) 重新扫描选定类别（绝不沿用旧计划里的路径）
    job.progress = { phase: 'walk', done: 0, total: 0, bytes: 0, current: '', categoryId: '' }
    const rescan = await engine.scanCategories({
      categoryIds: plan.categoryIds,
      minAgeDays: plan.minAgeDays,
      env,
      config: cfg,
      signal: token.signal,
      onProgress: (progress) => {
        job.progress = normalizeProgress(progress)
      },
    })
    if (token.aborted) {
      return {
        cancelled: true,
        mode: plan.mode,
        files: 0,
        bytes: 0,
        failed: 0,
        skipped: 0,
        truncated: false,
        errors: [],
        categoryBreakdown: [],
        notes: ['已取消：还没有动任何文件。'],
      }
    }
    const rescanned = (Array.isArray(rescan?.categories) ? rescan.categories : []).filter(
      (category) =>
        category &&
        typeof category.id === 'string' &&
        plan.categoryIds.includes(category.id) &&
        category.action === 'clean' &&
        category.risk !== 'info',
    )
    if (rescanned.length === 0) {
      throw new Error('重新扫描后没有任何可清理的类别（类别可能已被禁用或发生变化）。')
    }

    // 2) 逐文件重新过 policy：engine 重扫样本 + 自己走 roots 拿全量
    const files = []
    const seen = new Set()
    let skipped = 0
    let truncated = false
    let totalBytes = 0

    for (const category of rescanned) {
      if (token.aborted) break
      job.progress = { phase: 'walk', done: files.length, total: 0, bytes: totalBytes, current: '', categoryId: category.id }
      const found = []
      for (const item of category.scan?.items ?? []) {
        if (!item || typeof item.path !== 'string') continue
        found.push({ path: item.path, bytes: Number(item.bytes) || 0, mtime: Number(item.mtime) || 0 })
      }
      let concreteRoots = []
      try {
        concreteRoots = await walkCategoryRoots(category, token, found)
      } catch (error) {
        if (token.aborted) break
        log(`遍历类别 ${category.id} 失败：${String(error?.message ?? error)}`)
      }
      if (Array.isArray(category.scan?.notes)) {
        for (const note of category.scan.notes) if (typeof note === 'string') notes.push(note)
      }
      const assessRoots = []
      const seenRoots = new Set()
      for (const root of [...(Array.isArray(category.roots) ? category.roots : []), ...concreteRoots]) {
        if (typeof root !== 'string' || !root || /[*?]/.test(root)) continue
        const key = comparePath(root)
        if (seenRoots.has(key)) continue
        seenRoots.add(key)
        assessRoots.push(root)
      }
      const assessCategory = assessRoots.length > 0 ? { ...category, roots: assessRoots } : category

      for (const candidate of found) {
        if (token.aborted) break
        const key = comparePath(candidate.path)
        if (seen.has(key)) continue
        seen.add(key)
        if (isForbiddenName(candidate.path)) {
          skipped += 1
          continue
        }
        let assessed
        try {
          assessed = await policy.assessFile(candidate.path, assessCategory, { env, config: cfg, minAgeDays: plan.minAgeDays })
        } catch (error) {
          skipped += 1
          if (skipNotes.size < 30) skipNotes.add(String(error?.code ?? 'assess-failed'))
          continue
        }
        if (!assessed || assessed.ok !== true) {
          skipped += 1
          if (assessed?.reason && skipNotes.size < 30) skipNotes.add(String(assessed.reason))
          continue
        }
        const bytes = Math.max(0, Number(assessed.size) || Number(candidate.bytes) || 0)
        if (bytes >= HUGE_BYTES && plan.allowHuge !== true) {
          skipped += 1
          if (skipNotes.size < 30) skipNotes.add('too-large(>=8GiB，需 allowHuge)')
          continue
        }
        if (files.length >= cfg.maxBatchFiles) {
          truncated = true
          break
        }
        if (totalBytes + bytes > cfg.maxBatchBytes) {
          truncated = true
          break
        }
        files.push({
          path: candidate.path,
          bytes,
          mtime: Number(assessed.mtime) || Number(candidate.mtime) || 0,
          categoryId: category.id,
        })
        totalBytes += bytes
      }
      if ((Number(category.scan?.files) || 0) > found.length) truncated = true
      if (files.length >= cfg.maxBatchFiles) {
        truncated = true
        break
      }
    }

    if (skipNotes.size > 0) notes.push(`跳过原因：${[...skipNotes].join('、')}`)
    if (truncated) notes.push(`超出单批上限（${cfg.maxBatchFiles} 个文件 / ${fmtBytes(cfg.maxBatchBytes)}），本批只处理了前 ${files.length} 个。`)
    if (files.length === 0) notes.push('没有满足条件、且复核通过的文件（可能未满最小年龄、被占用或受保护）。')

    if (token.aborted) {
      return {
        cancelled: true,
        mode: plan.mode,
        files: 0,
        bytes: 0,
        failed: 0,
        skipped,
        truncated,
        errors: [],
        categoryBreakdown: [],
        notes: ['已取消：还没有动任何文件。', ...notes],
      }
    }

    // 回收站不可用（系统策略关闭 / 无法验证可恢复）时整批拒绝，绝不降级为永久删除。
    if (files.length > 0 && plan.mode === 'recycle') {
      const probe = await probeRecycleBin()
      if (!probe.available) {
        throw new Error('本机 Windows 回收站不可用或已被策略关闭，回收站模式已拒绝执行（没有移动任何文件）；请改用「移到隔离区」。')
      }
    }

    // 3) 执行（没有候选文件时直接收尾：不建空批次、不启动 powershell）
    const exec = files.length === 0
      ? { batchId: null, restorable: false, bytes: 0, files: 0, failed: 0, errors: [], notes: [], categoryBreakdown: [], cancelled: false }
      : await executeCleanFiles(plan, files, token, job)
    const finishedAt = Date.now()
    const result = {
      ok: true,
      mode: plan.mode,
      batchId: exec.batchId ?? null,
      bytes: exec.bytes,
      files: exec.files,
      failed: exec.failed,
      skipped,
      truncated,
      planToken: plan.scan?.planToken ?? null,
      quarantine: { restorable: exec.restorable === true, dir: statePaths.quarantineDir },
      durationMs: finishedAt - startedAt,
      categoryBreakdown: exec.categoryBreakdown ?? [],
      errors: (exec.errors ?? []).slice(0, 100),
      notes: [...notes, ...(exec.notes ?? [])],
      cancelled: exec.cancelled === true,
    }

    await store.appendJournal({
      at: Date.now(),
      event: 'batch',
      batchId: result.batchId,
      mode: result.mode,
      categoryIds: plan.categoryIds,
      trigger: plan.trigger ?? 'ui',
      bytes: result.bytes,
      files: result.files,
      failed: result.failed,
      skipped: result.skipped,
      truncated: result.truncated,
      cancelled: result.cancelled === true,
      notes: result.notes.slice(0, 8),
    })
    await refreshHistory()
    invalidateQuarantine()
    return result
  }

  function startClean({ validated, trigger = 'ui' }) {
    if (isBusy()) return { ok: false, busy: true }
    const plan = { ...validated, trigger }
    const started = startJob('clean', (job, token) => runCleanJob(job, token, plan))
    if (started.ok) log(`清理任务启动：mode=${plan.mode}，类别 ${plan.categoryIds.length} 个，来源 ${trigger}`)
    return started
  }

  // -------------------------------------------------------------------
  // 手动隔离
  // -------------------------------------------------------------------

  function userProtectedReason(env, abs) {
    const userProfile = env?.USERPROFILE
    if (!userProfile) return null
    for (const name of ['Documents', 'Desktop', 'Pictures', 'Videos', 'Music']) {
      const dir = path.join(userProfile, name)
      if (isInsidePath(dir, abs)) return 'user-file'
    }
    return null
  }

  async function runQuarantinePathsJob(job, token, { paths: rawPaths, trigger = 'ui' }) {
    const env = getEnv()
    const selected = []
    const errors = []
    const seen = new Set()
    const list = Array.isArray(rawPaths) ? rawPaths.slice(0, MAX_MANUAL_PATHS) : []
    job.progress = { phase: 'walk', done: 0, total: list.length, bytes: 0, current: '', categoryId: '' }
    for (let i = 0; i < list.length; i += 1) {
      if (token.aborted) break
      const raw = list[i]
      if (typeof raw !== 'string' || raw.trim().length === 0) continue
      const abs = path.resolve(raw.trim())
      const key = comparePath(abs)
      if (seen.has(key)) continue
      seen.add(key)
      job.progress = { phase: 'walk', done: i, total: list.length, bytes: 0, current: abs, categoryId: '' }
      if (!path.isAbsolute(raw.trim())) {
        errors.push({ path: raw, reason: 'relative-path' })
        continue
      }
      let stat
      try {
        stat = await fs.lstat(abs)
      } catch (error) {
        errors.push({ path: abs, reason: String(error?.code ?? error?.message ?? error) })
        continue
      }
      if (stat.isSymbolicLink()) {
        errors.push({ path: abs, reason: 'reparse-point' })
        continue
      }
      if (stat.isDirectory()) {
        errors.push({ path: abs, reason: 'directory' })
        continue
      }
      if (!stat.isFile()) {
        errors.push({ path: abs, reason: 'not-a-file' })
        continue
      }
      if (isForbiddenName(abs)) {
        errors.push({ path: abs, reason: 'protected' })
        continue
      }
      const userDir = userProtectedReason(env, abs)
      let verdict = null
      try {
        // manual=true 表示用户显式确认的手动隔离：只有 config.allowUserFileDeletion
        // 为 true 时 policy 才会放行用户文档目录，其它保护仍然生效。
        verdict = policy.isProtectedPath(abs, env, cfg, { manual: true })
      } catch {
        verdict = null
      }
      if (verdict?.protected === true && !(userDir && cfg.allowUserFileDeletion === true)) {
        errors.push({ path: abs, reason: String(verdict.reason ?? 'protected') })
        continue
      }
      if (userDir && cfg.allowUserFileDeletion !== true) {
        errors.push({ path: abs, reason: 'user-file-protected' })
        continue
      }
      selected.push({ path: abs, bytes: stat.size, mtime: stat.mtimeMs })
    }

    if (selected.length === 0) {
      return {
        ok: true,
        mode: 'quarantine',
        batchId: null,
        bytes: 0,
        files: 0,
        failed: errors.length,
        skipped: 0,
        truncated: false,
        errors: errors.slice(0, 100),
        categoryBreakdown: [],
        notes: ['没有可以手动隔离的文件。'],
        cancelled: token.aborted === true,
      }
    }

    const batch = await store.createBatch({ mode: 'quarantine', trigger, categoryIds: ['manual'] })
    const breakdown = new Map()
    let bytes = 0
    let stored = 0
    for (let i = 0; i < selected.length; i += 1) {
      if (token.aborted) break
      const file = selected[i]
      const result = await store.stageFile(batch, {
        originalPath: file.path,
        bytes: file.bytes,
        mtime: file.mtime,
        categoryId: 'manual',
      })
      if (result.ok) {
        stored += 1
        bytes += file.bytes
        addBreakdown(breakdown, 'manual', file.bytes, 1)
      } else if (errors.length < 200) {
        errors.push({ path: file.path, reason: String(result.reason ?? 'stage-failed') })
      }
      job.progress = { phase: 'stage', done: i + 1, total: selected.length, bytes, current: file.path, categoryId: 'manual' }
    }
    const finalized = await store.finalizeBatch(batch, {})
    const result = {
      ok: true,
      mode: 'quarantine',
      batchId: stored > 0 && finalized.ok ? batch.batchId : null,
      bytes,
      files: stored,
      failed: errors.length,
      skipped: 0,
      truncated: false,
      quarantine: { restorable: stored > 0 && finalized.ok === true, dir: statePaths.quarantineDir },
      durationMs: Date.now() - job.startedAt,
      categoryBreakdown: [...breakdown.values()],
      errors: errors.slice(0, 100),
      notes: [],
      cancelled: token.aborted === true,
    }
    await store.appendJournal({
      at: Date.now(),
      event: 'batch',
      batchId: result.batchId,
      mode: 'quarantine',
      categoryIds: ['manual'],
      trigger,
      bytes: result.bytes,
      files: result.files,
      failed: result.failed,
      skipped: 0,
      truncated: false,
      cancelled: result.cancelled === true,
      notes: ['手动隔离'],
    })
    await refreshHistory()
    invalidateQuarantine()
    return result
  }

  // -------------------------------------------------------------------
  // 大文件 / 重复 / 空间地图
  // -------------------------------------------------------------------

  function sanitizeRoots(rawRoots, env) {
    const requested = Array.isArray(rawRoots)
      ? rawRoots.filter((value) => typeof value === 'string' && value.trim().length > 0).map((value) => value.trim())
      : []
    let roots = requested
    if (roots.length === 0) {
      try {
        const defaults = engine.defaultBigFileRoots(env)
        roots = Array.isArray(defaults) ? defaults.filter((value) => typeof value === 'string' && value.length > 0) : []
      } catch (error) {
        log(`获取默认大文件根目录失败：${String(error?.message ?? error)}`)
        roots = []
      }
    }
    try {
      const safe = policy.sanitizeRoots(roots, env, cfg)
      return Array.isArray(safe) ? safe.filter((value) => typeof value === 'string' && value.length > 0) : []
    } catch (error) {
      log(`过滤扫描根目录失败：${String(error?.message ?? error)}`)
      return []
    }
  }

  async function runBigFilesJob(job, token, { roots: rawRoots, minMb }) {
    const env = getEnv()
    const roots = sanitizeRoots(rawRoots, env)
    if (roots.length === 0) throw new Error('没有可扫描的根目录（请检查 roots，或去掉自定义目录使用默认用户目录）。')
    const minBytes = Math.max(
      1024 * 1024,
      Math.round((Number(minMb) > 0 ? Number(minMb) : cfg.bigFileMinMB) * 1024 * 1024),
    )
    job.progress = { phase: 'walk', done: 0, total: 0, bytes: 0, current: '', categoryId: '' }
    const reply = await engine.scanBigFiles({
      roots,
      minBytes,
      limit: 2000,
      env,
      config: cfg,
      signal: token.signal,
      onProgress: (progress) => {
        job.progress = normalizeProgress(progress)
      },
    })
    if (token.aborted) return { cancelled: true, id: null, roots, minBytes, files: [], totalBytes: 0, durationMs: 0 }
    const finishedAt = Date.now()
    const result = {
      id: `bigfiles-${finishedAt}-${hex(2)}`,
      startedAt: job.startedAt,
      finishedAt,
      durationMs: finishedAt - job.startedAt,
      roots,
      minBytes,
      files: (Array.isArray(reply?.files) ? reply.files : []).filter((file) => file && typeof file.path === 'string'),
      totalBytes: Math.max(0, Number(reply?.totalBytes) || 0),
      truncated: reply?.truncated === true,
      denied: (Array.isArray(reply?.denied) ? reply.denied : []).slice(0, 100),
    }
    runtime.bigfiles = result
    job.progress = { phase: 'done', done: result.files.length, total: result.files.length, bytes: result.totalBytes, current: '', categoryId: '' }
    return result
  }

  function startBigFiles({ roots, minMb, trigger = 'ui' }) {
    if (isBusy()) return { ok: false, busy: true }
    const started = startJob('bigfiles', (job, token) => runBigFilesJob(job, token, { roots, minMb }))
    if (started.ok) log(`大文件分析启动，来源 ${trigger}`)
    return started
  }

  async function runDuplicatesJob(job, token, { roots: rawRoots, minMb }) {
    const env = getEnv()
    const roots = sanitizeRoots(rawRoots, env)
    if (roots.length === 0) throw new Error('没有可扫描的根目录（请检查 roots，或去掉自定义目录使用默认用户目录）。')
    const minBytes = Math.max(
      1024 * 1024,
      Math.round((Number(minMb) > 0 ? Number(minMb) : cfg.bigFileMinMB) * 1024 * 1024),
    )
    job.progress = { phase: 'hash', done: 0, total: 0, bytes: 0, current: '', categoryId: '' }
    const reply = await engine.findDuplicates({
      roots,
      minBytes,
      limit: 400,
      env,
      config: cfg,
      signal: token.signal,
      onProgress: (progress) => {
        job.progress = normalizeProgress(progress)
      },
    })
    if (token.aborted) return { cancelled: true, id: null, roots, minBytes, groups: [], totalWastedBytes: 0, durationMs: 0 }
    const finishedAt = Date.now()
    const result = {
      id: `duplicates-${finishedAt}-${hex(2)}`,
      startedAt: job.startedAt,
      finishedAt,
      durationMs: finishedAt - job.startedAt,
      roots,
      minBytes,
      scannedFiles: Math.max(0, Number(reply?.scannedFiles) || 0),
      groups: (Array.isArray(reply?.groups) ? reply.groups : [])
        .filter((group) => group && Array.isArray(group.files))
        .map((group) => ({
          hash: typeof group.hash === 'string' ? group.hash : '',
          size: Math.max(0, Number(group.size) || 0),
          wastedBytes: Math.max(0, Number(group.wastedBytes) || 0),
          files: group.files
            .filter((file) => file && typeof file.path === 'string')
            .map((file) => ({ path: file.path, bytes: Math.max(0, Number(file.bytes) || 0), mtime: Number(file.mtime) || 0 })),
        })),
      totalWastedBytes: Math.max(0, Number(reply?.totalWastedBytes) || 0),
      truncated: reply?.truncated === true,
    }
    runtime.duplicates = result
    job.progress = { phase: 'done', done: result.groups.length, total: result.groups.length, bytes: result.totalWastedBytes, current: '', categoryId: '' }
    return result
  }

  function startDuplicates({ roots, minMb, trigger = 'ui' }) {
    if (isBusy()) return { ok: false, busy: true }
    const started = startJob('duplicates', (job, token) => runDuplicatesJob(job, token, { roots, minMb }))
    if (started.ok) log(`重复文件分析启动，来源 ${trigger}`)
    return started
  }

  async function runSpaceMapJob(job, token, { root }) {
    const env = getEnv()
    const target = path.resolve(root && typeof root === 'string' ? root : env.USERPROFILE || homedir())
    if (!isInsidePath(path.parse(target).root, target)) throw new Error('空间地图根目录不合法。')
    job.progress = { phase: 'walk', done: 0, total: 0, bytes: 0, current: target, categoryId: '' }
    const reply = await engine.spaceMap({
      root: target,
      maxDepth: 2,
      budgetMs: 6000,
      env,
      config: cfg,
      signal: token.signal,
      onProgress: (progress) => {
        job.progress = normalizeProgress(progress)
      },
    })
    if (token.aborted) return { cancelled: true, id: null, root: target, entries: [], totalBytes: 0, durationMs: 0 }
    const finishedAt = Date.now()
    const result = {
      id: `spacemap-${finishedAt}-${hex(2)}`,
      root: target,
      startedAt: job.startedAt,
      finishedAt,
      durationMs: finishedAt - job.startedAt,
      entries: (Array.isArray(reply?.entries) ? reply.entries : [])
        .filter((entry) => entry && typeof entry.name === 'string')
        .map((entry) => ({
          name: entry.name,
          path: typeof entry.path === 'string' ? entry.path : '',
          bytes: Math.max(0, Number(entry.bytes) || 0),
          files: Math.max(0, Number(entry.files) || 0),
          depth: Math.max(1, Number(entry.depth) || 1),
        })),
      totalBytes: Math.max(0, Number(reply?.totalBytes) || 0),
      partial: reply?.partial === true,
    }
    runtime.spacemap = result
    job.progress = { phase: 'done', done: result.entries.length, total: result.entries.length, bytes: result.totalBytes, current: '', categoryId: '' }
    return result
  }

  function startSpaceMap({ root, trigger = 'ui' }) {
    if (isBusy()) return { ok: false, busy: true }
    const started = startJob('spacemap', (job, token) => runSpaceMapJob(job, token, { root }))
    if (started.ok) log(`空间地图任务启动，来源 ${trigger}`)
    return started
  }

  // -------------------------------------------------------------------
  // 历史 / 撤销 / 清空
  // -------------------------------------------------------------------

  async function refreshHistory() {
    try {
      runtime.history = await store.readJournal({ limit: 60 })
    } catch (error) {
      log(`刷新历史失败：${String(error?.message ?? error)}`)
    }
  }

  function historyNewestFirst(limit = 30) {
    const n = Math.max(1, Math.floor(Number(limit) || 30))
    return [...runtime.history].reverse().slice(0, n)
  }

  async function undoBatch(batchId, trigger = 'ui') {
    let id = typeof batchId === 'string' && batchId.trim().length > 0 ? batchId.trim() : null
    if (!id) {
      const batches = await store.listBatches()
      const target = batches.find((batch) => !batch.corrupted && Number(batch.files) > 0)
      id = target?.batchId ?? null
    }
    if (!id) return { ok: false, error: 'no-batch', message: '隔离区里没有可撤销的批次。' }
    const result = await store.restoreBatch(id, { trigger })
    if (!result || result.reason === 'batch-not-found' || result.reason === 'bad-batch-id') {
      return { ok: false, error: 'no-batch', message: `找不到批次「${id}」，可能已经被清空。` }
    }
    await refreshHistory()
    invalidateQuarantine()
    return { ok: true, result }
  }

  // 找出「谁占着删不掉的文件」：用 Windows Restart Manager 反查持锁进程，
// 让「清空隔离区」失败时能直接告诉用户关掉哪个程序，而不是丢一个 EPERM。
  async function findHolders(paths) {
    const wanted = (Array.isArray(paths) ? paths : [])
      .filter((value) => typeof value === 'string' && value.length > 0)
      .slice(0, 20)
    const map = new Map()
    if (wanted.length === 0 || process.platform !== 'win32') return map
    let listFile = null
    let scriptFile = null
    try {
      await fs.mkdir(statePaths.tmpDir, { recursive: true })
      listFile = path.join(statePaths.tmpDir, `holders-${process.pid}-${Date.now()}.json`)
      scriptFile = path.join(statePaths.tmpDir, `holders-${process.pid}.ps1`)
      await fs.writeFile(listFile, JSON.stringify(wanted), 'utf8')
      await fs.writeFile(scriptFile, HOLDER_SCRIPT, 'utf8')
      const run = await runPowerShell(
        powershellPath(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, '-ListFile', listFile],
        45000,
      )
      for (const line of String(run.stdout || '').split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('{')) continue
        let parsed
        try {
          parsed = JSON.parse(trimmed)
        } catch {
          continue
        }
        if (parsed && typeof parsed.path === 'string' && typeof parsed.holder === 'string' && parsed.holder) {
          map.set(parsed.path, parsed.holder)
        }
      }
    } catch {
      /* 反查失败不影响清空结论 */
    } finally {
      for (const target of [listFile, scriptFile]) {
        if (!target) continue
        try {
          await fs.rm(target, { force: true })
        } catch {
          /* 忽略 */
        }
      }
    }
    return map
  }

  async function purgeQuarantine({ all, olderThanDays, batchIds }, trigger = 'ui') {
    const result = await store.purgeBatches({ all: all === true, olderThanDays, batchIds, trigger })
    if (Number(result.failedBatches) > 0 && Array.isArray(result.details)) {
      const failedPaths = []
      for (const detail of result.details) {
        if (!detail || detail.ok !== false) continue
        for (const item of Array.isArray(detail.remaining) ? detail.remaining : []) {
          if (item && typeof item.path === 'string') failedPaths.push(item.path)
        }
      }
      const holders = await findHolders(failedPaths)
      for (const detail of result.details) {
        if (!detail || detail.ok !== false) continue
        const list = []
        for (const item of Array.isArray(detail.remaining) ? detail.remaining : []) {
          if (item && holders.has(item.path)) list.push({ path: item.path, process: holders.get(item.path) })
        }
        if (list.length > 0) detail.holders = list
      }
    }
    await refreshHistory()
    invalidateQuarantine()
    return result
  }

  // -------------------------------------------------------------------
  // 健康分 / 通知 / 状态
  // -------------------------------------------------------------------

  function computeHealth(volumes, scan, quarantine) {
    const systemVolume =
      volumes.find((volume) => /^c:/i.test(String(volume.mount ?? ''))) ?? (volumes.length > 0 ? volumes[0] : null)
    const freePct = systemVolume && systemVolume.totalBytes > 0
      ? round1((systemVolume.freeBytes / systemVolume.totalBytes) * 100)
      : null
    const junkBytes = Math.max(0, Number(scan?.totals?.safeBytes) || 0)
    const junkPct = systemVolume && systemVolume.totalBytes > 0 ? round1((junkBytes / systemVolume.totalBytes) * 100) : 0
    const quarantineGB = (Number(quarantine?.bytes) || 0) / 1024 ** 3

    let score = 100
    if (freePct !== null) {
      if (freePct < 5) score -= 35
      else if (freePct < 10) score -= 24
      else if (freePct < 15) score -= 15
      else if (freePct < 25) score -= 7
      else if (freePct < 40) score -= 2
    }
    if (junkPct >= 5) score -= 16
    else if (junkPct >= 2) score -= 9
    else if (junkPct >= 0.5) score -= 4
    if (quarantineGB >= 50) score -= 8
    else if (quarantineGB >= 20) score -= 4
    else if (quarantineGB >= 5) score -= 1
    score = clamp(Math.round(score), 0, 100)

    let grade = '告急'
    if (score >= 85) grade = '优秀'
    else if (score >= 70) grade = '良好'
    else if (score >= 50) grade = '一般'
    else if (score >= 30) grade = '偏紧'

    const tips = []
    if (freePct !== null && freePct < 15) {
      tips.push({ code: 'low-space', text: `系统盘剩余 ${freePct}%，建议尽快清理缓存释放空间。`, level: 'warn' })
    } else if (freePct !== null && freePct < 25) {
      tips.push({ code: 'space-watch', text: `系统盘剩余 ${freePct}%，可以清理缓存释放空间。`, level: 'info' })
    }
    if (junkBytes >= 1024 ** 3) {
      tips.push({ code: 'junk-heavy', text: `上次扫描发现约 ${fmtBytes(junkBytes)} 可安全清理的缓存。`, level: 'warn' })
    } else if (junkBytes > 0) {
      tips.push({ code: 'junk-found', text: `上次扫描发现约 ${fmtBytes(junkBytes)} 可安全清理。`, level: 'info' })
    }
    if (!scan) {
      tips.push({ code: 'no-scan', text: '还没有扫描过，先扫描看看能释放多少空间。', level: 'info' })
    }
    if (quarantineGB >= 5) {
      tips.push({
        code: 'quarantine-big',
        text: `隔离区已占用 ${fmtBytes(quarantine?.bytes)}，确认无误后可在历史页清空。`,
        level: 'info',
      })
    }
    if (score >= 85) {
      tips.push({ code: 'healthy', text: '磁盘状态良好，暂无紧急清理项。', level: 'good' })
    }
    return {
      score,
      grade,
      freePct: freePct ?? 0,
      junkBytes,
      junkPct,
      tips: tips.slice(0, 6),
    }
  }

  function buildNotices(scan, apps, quarantine) {
    const notices = []
    if (!isWindows()) notices.push('当前系统不是 Windows，磁盘清理不可用。')
    if (apps.edge) notices.push('Edge 正在运行，缓存文件可能被占用而跳过。建议关闭浏览器后再清理浏览器缓存。')
    if (apps.chrome) notices.push('Chrome 正在运行，缓存文件可能被占用而跳过。')
    if (apps.code) notices.push('VS Code 正在运行，部分编辑器缓存可能被占用。')
    if (Number(quarantine?.bytes) > 0) {
      notices.push(
        `隔离区占用 ${fmtBytes(quarantine.bytes)}（${quarantine.files} 个文件、${quarantine.batchCount} 个批次），确认无误后可在历史页清空。`,
      )
    }
    if (scan) {
      const age = Date.now() - (Number(scan.finishedAt) || 0)
      if (age > PLAN_TTL_MS) notices.push('上次扫描已超过 30 分钟，清理前请重新扫描。')
      for (const warning of (Array.isArray(scan.warnings) ? scan.warnings : []).filter((item) => item?.level === 'warn').slice(0, 3)) {
        if (warning.text) notices.push(String(warning.text))
      }
    } else {
      notices.push('还没有扫描过。先扫描看看能释放多少空间。')
    }
    const retention = Number(cfg.quarantineRetentionDays) || 0
    const oldest = Number(quarantine?.oldestAt) || 0
    if (oldest > 0 && retention > 0 && Date.now() - oldest > retention * 86400000) {
      notices.push(`有隔离批次超过 ${retention} 天保留期，建议清空隔离区。`)
    }
    return notices.slice(0, 8)
  }

  async function buildState() {
    await ensureBoot()
    const now = Date.now()
    const volumes = await getVolumes()
    const apps = await getApps()
    const quarantine = await getQuarantine()
    const scan = runtime.lastScan
    const scanIndex = new Map()
    for (const category of Array.isArray(scan?.categories) ? scan.categories : []) {
      if (category && typeof category.id === 'string') scanIndex.set(category.id, category)
    }
    const categories = getCategories().map((category) => {
      const found = scanIndex.get(category.id)
      return { ...category, scan: found?.scan ?? null }
    })
    return {
      ok: true,
      version: VERSION,
      platform: process.platform,
      isWindows: isWindows(),
      userProfile: String((getEnv() || {}).USERPROFILE || ''),
      now,
      config: publicConfig(),
      volumes,
      health: computeHealth(volumes, scan, quarantine),
      job: jobSnapshot(),
      scan: scan ?? null,
      categories,
      history: historyNewestFirst(30),
      quarantine: {
        dir: quarantine.dir,
        bytes: quarantine.bytes,
        files: quarantine.files,
        batches: quarantine.batches,
      },
      bigfiles: runtime.bigfiles,
      duplicates: runtime.duplicates,
      spacemap: runtime.spacemap,
      scanAgeMs: scan ? Math.max(0, now - (Number(scan.finishedAt) || now)) : null,
      apps,
      notices: buildNotices(scan, apps, quarantine),
    }
  }

  // -------------------------------------------------------------------
  // Connection 路由
  // -------------------------------------------------------------------

  const route = (routePath, methods, handler) => () =>
    ctx.connection.fetch.register({ path: routePath, methods, requestBody: 'buffered', fetch: handler })

  const guard = (handler) => async (request) => {
    try {
      await ensureBoot()
      return await handler(request)
    } catch (error) {
      log(`路由异常：${String(error?.message ?? error)}`)
      return errorResponse(error)
    }
  }

  ctx.effect(route(ROUTES.state, ['GET'], guard(async () => {
    return jsonResponse(200, await buildState())
  })), 'dsh-disk-cleaner: state route')

  ctx.effect(route(ROUTES.health, ['GET'], guard(async () => {
    const quarantine = await getQuarantine()
    const job = runtime.job
    return jsonResponse(200, {
      ok: true,
      version: VERSION,
      platform: process.platform,
      isWindows: isWindows(),
      stateDir: statePaths.stateDir,
      quarantineDir: statePaths.quarantineDir,
      categories: getCategories().length,
      lastScanAgeMs: runtime.lastScan ? Math.max(0, Date.now() - (Number(runtime.lastScan.finishedAt) || 0)) : null,
      runningJob: job && job.status === 'running' ? { id: job.id, kind: job.kind, progress: { ...job.progress } } : null,
      quarantineBatches: quarantine.batchCount,
      historyEntries: runtime.history.length,
    })
  })), 'dsh-disk-cleaner: health route')

  ctx.effect(route(ROUTES.history, ['GET'], guard(async (request) => {
    const query = readQuery(request)
    const limit = Math.min(500, Math.max(1, Number(query.limit) || 50))
    const batchId = typeof query.batchId === 'string' && query.batchId.length > 0 ? query.batchId : null
    let entries = []
    try {
      entries = await store.readJournal({ limit, batchId })
    } catch (error) {
      log(`读取历史失败：${String(error?.message ?? error)}`)
    }
    return jsonResponse(200, { ok: true, entries: entries.reverse() })
  })), 'dsh-disk-cleaner: history route')

  ctx.effect(route(ROUTES.scan, ['POST'], guard(async (request) => {
    if (!isWindows()) return unsupportedResponse()
    const body = await readJson(request)
    const ids = pickScanCategoryIds(body.categoryIds)
    if (ids.length === 0) return badRequest('no-category', '没有可扫描的类别（可能都被配置禁用了）。')
    log(`路由 scan：类别 ${ids.length} 个`)
    const started = startScan({ categoryIds: ids, minAgeDays: body.minAgeDays, trigger: 'ui' })
    if (!started.ok) {
      if (started.busy) return jsonResponse(409, { ok: false, error: 'busy', message: '已有任务在进行，请等它完成或先取消。' })
      return badRequest(started.error ?? 'scan-failed', started.message ?? '扫描启动失败。')
    }
    return jsonResponse(200, { ok: true, jobId: started.jobId })
  })), 'dsh-disk-cleaner: scan route')

  ctx.effect(route(ROUTES.clean, ['POST'], guard(async (request) => {
    if (!isWindows()) return unsupportedResponse()
    const body = await readJson(request)
    const validated = validateClean(body)
    if (!validated.ok) return badRequest(validated.error, validated.message)
    const started = startClean({ validated, trigger: 'ui' })
    if (!started.ok) {
      if (started.busy) return jsonResponse(409, { ok: false, error: 'busy', message: '已有任务在进行，请等它完成或先取消。' })
      return badRequest('clean-failed', '清理启动失败。')
    }
    return jsonResponse(200, { ok: true, jobId: started.jobId })
  })), 'dsh-disk-cleaner: clean route')

  ctx.effect(route(ROUTES.cancel, ['POST'], guard(async () => {
    if (!isWindows()) return unsupportedResponse()
    const result = cancelJob()
    return jsonResponse(200, { ok: true, cancelled: result.cancelled, jobId: result.jobId })
  })), 'dsh-disk-cleaner: cancel route')

  ctx.effect(route(ROUTES.undo, ['POST'], guard(async (request) => {
    if (!isWindows()) return unsupportedResponse()
    if (isBusy()) {
      return jsonResponse(409, { ok: false, error: 'busy', message: '当前有任务在运行，完成或取消后再撤销。' })
    }
    const body = await readJson(request)
    const result = await undoBatch(body.batchId, 'ui')
    if (!result.ok) return badRequest(result.error, result.message)
    return jsonResponse(200, { ok: true, result: result.result })
  })), 'dsh-disk-cleaner: undo route')

  ctx.effect(route(ROUTES.purge, ['POST'], guard(async (request) => {
    if (!isWindows()) return unsupportedResponse()
    if (isBusy()) {
      return jsonResponse(409, { ok: false, error: 'busy', message: '当前有任务在运行，完成或取消后再清空隔离区。' })
    }
    const body = await readJson(request)
    const all = body.all === true
    const olderThanDays = Number(body.olderThanDays) > 0 ? Number(body.olderThanDays) : 0
    const batchIds = Array.isArray(body.batchIds) ? body.batchIds.filter((value) => typeof value === 'string') : []
    if (!all && olderThanDays === 0 && batchIds.length === 0) {
      return badRequest('bad-request', '请指定 all=true、olderThanDays>0 或 batchIds 之一。')
    }
    const result = await purgeQuarantine({ all, olderThanDays, batchIds }, 'ui')
    return jsonResponse(200, { ok: true, result })
  })), 'dsh-disk-cleaner: purge route')

  ctx.effect(route(ROUTES.quarantinePaths, ['POST'], guard(async (request) => {
    if (!isWindows()) return unsupportedResponse()
    const body = await readJson(request)
    if (body.confirm !== true) {
      return badRequest('confirm-required', '手动隔离也必须带 confirm:true 明确确认。')
    }
    const paths = Array.isArray(body.paths) ? body.paths.filter((value) => typeof value === 'string') : []
    if (paths.length === 0) return badRequest('bad-request', 'paths 不能为空。')
    if (paths.length > MAX_MANUAL_PATHS) {
      return badRequest('too-many', `一次最多手动隔离 ${MAX_MANUAL_PATHS} 个文件。`)
    }
    if (isBusy()) return jsonResponse(409, { ok: false, error: 'busy', message: '已有任务在进行。' })
    const started = startJob('manual', (job, token) => runQuarantinePathsJob(job, token, { paths, trigger: 'ui' }))
    if (!started.ok) return jsonResponse(409, { ok: false, error: 'busy', message: '已有任务在进行。' })
    return jsonResponse(200, { ok: true, jobId: started.jobId })
  })), 'dsh-disk-cleaner: quarantine-paths route')

  ctx.effect(route(ROUTES.bigfiles, ['POST'], guard(async (request) => {
    if (!isWindows()) return unsupportedResponse()
    const body = await readJson(request)
    const started = startBigFiles({ roots: body.roots, minMb: body.minMb, trigger: 'ui' })
    if (!started.ok) return jsonResponse(409, { ok: false, error: 'busy', message: '已有任务在进行。' })
    return jsonResponse(200, { ok: true, jobId: started.jobId })
  })), 'dsh-disk-cleaner: bigfiles route')

  ctx.effect(route(ROUTES.duplicates, ['POST'], guard(async (request) => {
    if (!isWindows()) return unsupportedResponse()
    const body = await readJson(request)
    const started = startDuplicates({ roots: body.roots, minMb: body.minMb, trigger: 'ui' })
    if (!started.ok) return jsonResponse(409, { ok: false, error: 'busy', message: '已有任务在进行。' })
    return jsonResponse(200, { ok: true, jobId: started.jobId })
  })), 'dsh-disk-cleaner: duplicates route')

  ctx.effect(route(ROUTES.spacemap, ['POST'], guard(async (request) => {
    if (!isWindows()) return unsupportedResponse()
    const body = await readJson(request)
    const started = startSpaceMap({ root: body.root, trigger: 'ui' })
    if (!started.ok) return jsonResponse(409, { ok: false, error: 'busy', message: '已有任务在进行。' })
    return jsonResponse(200, { ok: true, jobId: started.jobId })
  })), 'dsh-disk-cleaner: spacemap route')

  ctx.effect(route(ROUTES.reveal, ['POST'], guard(async (request) => {
    if (!isWindows()) return unsupportedResponse()
    const body = await readJson(request)
    if (typeof body.path !== 'string' || body.path.trim().length === 0) {
      return badRequest('bad-request', '缺少 path。')
    }
    const abs = path.resolve(body.path.trim())
    const allowed = new Set()
    const add = (value) => {
      if (typeof value === 'string' && value.length > 0) allowed.add(comparePath(value))
    }
    for (const category of Array.isArray(runtime.lastScan?.categories) ? runtime.lastScan.categories : []) {
      for (const item of category?.scan?.items ?? []) add(item?.path)
    }
    for (const file of Array.isArray(runtime.bigfiles?.files) ? runtime.bigfiles.files : []) add(file?.path)
    for (const group of Array.isArray(runtime.duplicates?.groups) ? runtime.duplicates.groups : []) {
      for (const file of group?.files ?? []) add(file?.path)
    }
    try {
      const batches = await store.listBatchEntries({ limit: 40 })
      for (const batch of batches) {
        for (const entry of batch.entries) {
          add(entry?.originalPath)
          add(entry?.storedPath)
        }
      }
    } catch (error) {
      log(`读取隔离区清单失败：${String(error?.message ?? error)}`)
    }
    // 隔离目录本身（以及其下任何残留文件）也允许定位，方便用户查看/手动处理删不掉的残留。
    if (comparePath(abs) === comparePath(statePaths.quarantineDir) || policy.isPathInside(statePaths.quarantineDir, abs)) {
      allowed.add(comparePath(abs))
    }
    if (!allowed.has(comparePath(abs))) {
      return jsonResponse(403, {
        ok: false,
        error: 'path-not-allowed',
        message: '只能定位「上次扫描结果 / 上次大文件列表 / 隔离区记录」里出现过的路径。',
      })
    }
    try {
      const child = spawn('explorer.exe', ['/select,', abs], { detached: true, stdio: 'ignore' })
      child.unref()
    } catch (error) {
      return errorResponse(error, 'reveal-failed')
    }
    return jsonResponse(200, { ok: true, path: abs })
  })), 'dsh-disk-cleaner: reveal route')

  ctx.effect(route(ROUTES.config, ['POST'], guard(async (request) => {
    const body = await readJson(request)
    const patch = body.patch && typeof body.patch === 'object' && !Array.isArray(body.patch) ? body.patch : body
    assignConfig(patch)
    invalidateCaches()
    const written = await store.writeConfig(publicConfig())
    if (!written.ok) log(`配置只在内存生效，写入文件失败：${written.reason ?? 'unknown'}`)
    return jsonResponse(200, { ok: true, config: publicConfig(), persisted: written.ok === true })
  })), 'dsh-disk-cleaner: config route')

  // -------------------------------------------------------------------
  // Agent 工具
  // -------------------------------------------------------------------

  function requireWindows() {
    if (!isWindows()) throw new Error('磁盘清理仅支持 Windows（win32），当前系统不可用。')
  }

  function healthLine(state) {
    const health = state.health
    return `健康分：${health.score}（${health.grade}），系统盘剩余 ${health.freePct}%，可清理约 ${fmtBytes(health.junkBytes)}`
  }

  function volumeLines(state) {
    const lines = []
    if (state.volumes.length === 0) {
      lines.push('磁盘：暂时读不到卷信息。')
      return lines
    }
    for (const volume of state.volumes) {
      lines.push(
        `磁盘 ${String(volume.mount || '?').padEnd(4)} ${volume.label || '未知卷标'}：总 ${fmtBytes(volume.totalBytes)}，剩余 ${fmtBytes(volume.freeBytes)}（已用 ${volume.usedPct}%）`,
      )
    }
    return lines
  }

  function jobLine(state) {
    const job = state.job
    if (!job) return '任务：当前没有任务。'
    const progress = job.progress ?? {}
    const percent = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : null
    const phaseText =
      progress.phase === 'stage' ? `写入中 ${progress.done}/${progress.total || '?'}` : `${progress.phase} ${percent === null ? '' : `${percent}%`}`
    const statusText =
      job.status === 'running'
        ? '进行中'
        : job.status === 'done'
          ? '已完成'
          : job.status === 'cancelled'
            ? '已取消'
            : `失败（${job.error?.message ?? '未知错误'}）`
    return `任务：${job.kind}（${statusText}）${job.status === 'running' ? ` · ${phaseText}` : ''}`
  }

  function scanText(state) {
    const scan = state.scan
    if (!scan) return '# 磁盘清理 · 扫描\n\n还没有扫描结果。先调用 disk_scan（或面板里的「开始扫描」）。'
    const lines = []
    lines.push('# 磁盘清理 · 扫描结果')
    lines.push('')
    lines.push(
      `共 ${fmtBytes(scan.totals?.bytes)}、${scan.totals?.files ?? 0} 个文件（安全 ${fmtBytes(scan.totals?.safeBytes)}，需复核 ${fmtBytes(scan.totals?.reviewBytes)}，仅展示 ${fmtBytes(scan.totals?.infoBytes)}）`,
    )
    lines.push(`耗时 ${((Number(scan.durationMs) || 0) / 1000).toFixed(1)} 秒，最小年龄 ${scan.minAgeDays} 天，扫描于 ${fmtAge(Date.now() - (Number(scan.finishedAt) || 0))}`)
    lines.push(`planToken：${scan.planToken}`)
    lines.push('')
    const groups = new Map()
    for (const category of Array.isArray(scan.categories) ? scan.categories : []) {
      const bytes = Number(category?.scan?.bytes) || 0
      if (bytes <= 0) continue
      const group = typeof category.group === 'string' ? category.group : 'other'
      if (!groups.has(group)) groups.set(group, [])
      groups.get(group).push(category)
    }
    for (const [group, categories] of groups) {
      lines.push(`【${GROUP_LABEL[group] ?? group}】`)
      categories.sort((a, b) => (Number(b.scan?.bytes) || 0) - (Number(a.scan?.bytes) || 0))
      for (const category of categories) {
        const risk = RISK_LABEL[category.risk] ?? category.risk
        lines.push(
          `  ${String(category.title ?? category.id).padEnd(16)} ${fmtBytes(category.scan?.bytes).padStart(9)}  ${String(category.scan?.files ?? 0).padStart(7)} 个  ${risk}${category.action === 'clean' ? '' : '/仅展示'}`,
        )
      }
    }
    if (groups.size === 0) lines.push('没有发现可清理的文件。')
    if (Array.isArray(scan.warnings) && scan.warnings.length > 0) {
      lines.push('')
      lines.push('提示：')
      for (const warning of scan.warnings.slice(0, 5)) lines.push(`  - ${warning.text}`)
    }
    lines.push('')
    lines.push('下一步：disk_clean（planToken、categoryIds、mode、confirm:true）。默认移入隔离区，可 disk_undo 撤销。')
    return lines.join('\n')
  }

  function cleanText(result) {
    if (!result) return '# 磁盘清理 · 执行结果\n\n任务没有返回结果，请用 disk_status 查看状态。'
    const lines = []
    lines.push('# 磁盘清理 · 执行结果')
    lines.push('')
    const modeText =
      result.mode === 'quarantine' ? '隔离区（可撤销）' : result.mode === 'recycle' ? '系统回收站' : '永久删除（不可恢复）'
    lines.push(`模式：${modeText}`)
    lines.push(`已处理 ${result.files} 个文件，共 ${fmtBytes(result.bytes)}；失败 ${result.failed}，跳过 ${result.skipped}`)
    lines.push(`耗时 ${((Number(result.durationMs) || 0) / 1000).toFixed(1)} 秒${result.truncated ? '；超出单批上限，部分文件未处理' : ''}`)
    if (result.cancelled) lines.push('注意：任务被取消，只完成了上面这些操作。')
    if (result.batchId) lines.push(`隔离批次：${result.batchId}（可用 disk_undo 撤销）`)
    if (Array.isArray(result.categoryBreakdown) && result.categoryBreakdown.length > 0) {
      lines.push('')
      lines.push('分项：')
      for (const item of result.categoryBreakdown.sort((a, b) => (Number(b.bytes) || 0) - (Number(a.bytes) || 0))) {
        lines.push(`  ${String(item.categoryId).padEnd(18)} ${fmtBytes(item.bytes).padStart(9)}  ${item.files} 个`)
      }
    }
    if (Array.isArray(result.errors) && result.errors.length > 0) {
      lines.push('')
      lines.push('失败明细（最多 10 条）：')
      for (const error of result.errors.slice(0, 10)) lines.push(`  ${error.path}：${error.reason}`)
    }
    if (Array.isArray(result.notes) && result.notes.length > 0) {
      lines.push('')
      for (const note of result.notes.slice(0, 6)) lines.push(`· ${note}`)
    }
    lines.push('')
    if (result.mode === 'quarantine' && result.quarantine?.restorable) {
      lines.push('这些文件已被移入隔离区，原路径清单已记录；确认没问题后可在历史页清空，后悔可用 disk_undo 整批恢复。')
    } else if (result.mode === 'delete') {
      lines.push('永久删除已执行，无法恢复。请确认配置与二次确认都符合你的本意。')
    } else if (result.mode === 'recycle') {
      lines.push('文件已送入系统回收站，可在 Windows 回收站里还原（仍占磁盘空间，需要清空回收站才真正释放）。')
    }
    return lines.join('\n')
  }

  function historyText(entries) {
    const lines = []
    lines.push('# 磁盘清理 · 历史')
    lines.push('')
    if (!Array.isArray(entries) || entries.length === 0) {
      lines.push('还没有任何执行记录。')
      return lines.join('\n')
    }
    for (const entry of entries) {
      const eventText = entry.event === 'batch' ? '清理' : entry.event === 'undo' ? '撤销' : entry.event === 'purge' ? '清空隔离区' : String(entry.event ?? '事件')
      const modeText = entry.mode === 'recycle' ? '回收站' : entry.mode === 'delete' ? '永久删除' : '隔离区'
      const main =
        eventText === '清空隔离区'
          ? `清空 ${entry.purged?.batches ?? 1} 个批次，释放 ${fmtBytes(entry.purged?.bytes ?? entry.bytes)}`
          : eventText === '撤销'
            ? `恢复 ${entry.restored?.restored ?? entry.files ?? 0} 个文件，失败 ${entry.restored?.failed ?? entry.failed ?? 0}`
            : `${fmtBytes(entry.bytes)} / ${entry.files ?? 0} 个文件（失败 ${entry.failed ?? 0}）`
      lines.push(`${fmtDateTime(entry.at)}  ${eventText.padEnd(6)} ${modeText.padEnd(5)} ${main}`)
      if (entry.batchId) lines.push(`    批次：${entry.batchId}`)
      if (Array.isArray(entry.categoryIds) && entry.categoryIds.length > 0) {
        lines.push(`    类别：${entry.categoryIds.slice(0, 8).join('、')}${entry.categoryIds.length > 8 ? ' 等' : ''}`)
      }
      if (entry.cancelled) lines.push('    （该次任务被取消）')
    }
    return lines.join('\n')
  }

  function bigFilesText(result) {
    const lines = []
    lines.push('# 磁盘清理 · 大文件')
    lines.push('')
    if (!result) {
      lines.push('还没有大文件分析结果。调用 disk_bigfiles 开始分析。')
      return lines.join('\n')
    }
    lines.push(`根目录：${(result.roots ?? []).join('、')}`)
    lines.push(`最小大小：${fmtBytes(result.minBytes)}，共 ${result.files?.length ?? 0} 个文件，合计 ${fmtBytes(result.totalBytes)}，耗时 ${((Number(result.durationMs) || 0) / 1000).toFixed(1)} 秒`)
    if (result.truncated) lines.push('结果已截断（超过上限）。')
    lines.push('')
    const files = [...(Array.isArray(result.files) ? result.files : [])].sort((a, b) => (Number(b.bytes) || 0) - (Number(a.bytes) || 0))
    for (const file of files.slice(0, 20)) {
      lines.push(`  ${fmtBytes(file.bytes).padStart(9)}  ${String(file.kind ?? '').padEnd(10)} ${file.path}`)
    }
    if (files.length === 0) lines.push('  没有超过阈值的大文件。')
    lines.push('')
    lines.push('可以在面板「分析」页勾选后移入隔离区；这里只展示，不会自动删。')
    return lines.join('\n')
  }

  function duplicatesText(result) {
    const lines = []
    lines.push('# 磁盘清理 · 重复文件')
    lines.push('')
    if (!result) {
      lines.push('还没有重复文件分析结果。调用 disk_duplicates 开始分析。')
      return lines.join('\n')
    }
    lines.push(`根目录：${(result.roots ?? []).join('、')}`)
    lines.push(`扫描 ${result.scannedFiles ?? 0} 个文件，发现 ${result.groups?.length ?? 0} 组重复，理论可省 ${fmtBytes(result.totalWastedBytes)}，耗时 ${((Number(result.durationMs) || 0) / 1000).toFixed(1)} 秒`)
    lines.push('')
    const groups = [...(Array.isArray(result.groups) ? result.groups : [])].sort((a, b) => (Number(b.wastedBytes) || 0) - (Number(a.wastedBytes) || 0))
    for (const group of groups.slice(0, 15)) {
      lines.push(`重复组（每组 ${fmtBytes(group.size)}，可省 ${fmtBytes(group.wastedBytes)}）：`)
      for (const file of (group.files ?? []).slice(0, 4)) lines.push(`    ${file.path}`)
    }
    if (groups.length === 0) lines.push('没有发现重复文件。')
    lines.push('')
    lines.push('默认不勾选任何文件。确认为同一份内容后，可在面板里逐个移入隔离区。')
    return lines.join('\n')
  }

  function rulesText() {
    const lines = []
    lines.push('# 磁盘清理 · 安全规则')
    lines.push('')
    lines.push('S1 只清理落进类别 roots 白名单目录里的文件；S2 保护清单内的任何东西永不自动清理；')
    lines.push('S3 mtime 必须够老，被占用（EBUSY/EPERM/EACCES）的文件跳过；S4 清理必须 planToken + confirm:true 并重新扫描复核；')
    lines.push('S5 默认移入隔离区，可整批撤销；回收站可还原；永久删除需配置+请求双确认且类别 risk=safe；')
    lines.push('S6 risk=info / action=info 的类别只展示大小，永不可清理；S7 单批上限与单文件 8 GiB 需 allowHuge；')
    lines.push('S8 每次执行/撤销/清空都写 journal.ndjson；S9 pagefile/swapfile/hiberfil/bootmgr 等系统文件绝不清理。')
    lines.push('')
    lines.push('保护清单（任何模式都不碰）：')
    lines.push('  · %DSH_HOME%（会话、技能、profile、附件）')
    lines.push('  · %USERPROFILE%\\Documents / Desktop / Pictures / Videos / Music（手动隔离默认拒绝）')
    lines.push('  · %SystemRoot%\\System32、SysWOW64、WinSxS、System32\\config、Boot、Fonts')
    lines.push('  · C:\\Program Files、C:\\Program Files (x86)、C:\\ProgramData（白名单子路径例外）')
    lines.push('  · 任何 .git / .svn / .hg、任何卷根、任何 reparse point（symlink / junction）')
    if (cfg.protectedPaths.length > 0) {
      lines.push('  · 额外配置：')
      for (const extra of cfg.protectedPaths) lines.push(`      ${extra}`)
    }
    lines.push('')
    lines.push(`当前配置：模式 ${cfg.mode}，最小年龄 ${cfg.minAgeDays} 天，隔离区保留 ${cfg.quarantineRetentionDays} 天，永久删除${cfg.allowPermanentDelete ? '已允许' : '未允许'}，用户文档手动隔离${cfg.allowUserFileDeletion ? '已允许' : '未允许'}`)
    lines.push(`单批上限：${cfg.maxBatchFiles} 个文件 / ${fmtBytes(cfg.maxBatchBytes)}，大文件分析阈值 ${cfg.bigFileMinMB} MB，allowHuge ${cfg.allowHuge ? '是' : '否'}`)
    lines.push('')
    lines.push(`类别（${getCategories().length} 个）：`)
    for (const category of getCategories()) {
      lines.push(
        `  ${String(category.id).padEnd(20)} ${String(category.title ?? '').padEnd(16)} ${String(category.minAgeDays ?? '-').padStart(4)} 天  ${String(category.risk ?? '').padEnd(6)} ${category.action === 'clean' ? '可清理' : '仅展示'}`,
      )
    }
    return lines.join('\n')
  }

  ctx.effect(function* registerTools() {
    yield ctx.tools.register({
      name: 'disk_status',
      description: '只读查看磁盘清理状态：各卷剩余空间、健康分与提示、可清理估算、隔离区占用、最近一次任务与运行中的应用。不会删除任何文件。',
      parameters: Type.Object({}, { additionalProperties: false }),
      timeoutMs: 40000,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
      async execute() {
        requireWindows()
        await ensureBoot()
        const state = await buildState()
        const lines = []
        lines.push('# 磁盘清理 · 状态')
        lines.push('')
        lines.push(...volumeLines(state))
        lines.push(healthLine(state))
        lines.push(jobLine(state))
        const scan = state.scan
        lines.push(
          scan
            ? `扫描：${fmtAge(state.scanAgeMs)}，可清理 ${fmtBytes(scan.totals?.safeBytes)} / ${scan.totals?.files ?? 0} 个文件`
            : '扫描：还没有扫描过。',
        )
        lines.push(
          `隔离区：${fmtBytes(state.quarantine.bytes)} / ${state.quarantine.files} 个文件 / ${state.quarantine.batches.length} 个批次`,
        )
        lines.push(
          `类别：${state.categories.length} 个（可清理 ${state.categories.filter((c) => c.action === 'clean').length}，仅展示 ${state.categories.filter((c) => c.action !== 'clean').length}）`,
        )
        if (state.health.tips?.length > 0) {
          lines.push('')
          lines.push('提示：')
          for (const tip of state.health.tips) lines.push(`  - ${tip.text}`)
        }
        if (state.notices.length > 0) {
          lines.push('')
          for (const notice of state.notices.slice(0, 5)) lines.push(`· ${notice}`)
        }
        lines.push('')
        lines.push('下一步：disk_scan 扫描；有结果后按提示用 disk_clean（必须 confirm:true）。')
        return lines.join('\n')
      },
    })

    yield ctx.tools.register({
      name: 'disk_scan',
      description: '扫描已知缓存/临时/日志目录，统计可清理的大小与文件数并生成 planToken（不会删除任何文件）。默认扫描全部类别，可按 categoryIds 限定。',
      parameters: Type.Object({
        categoryIds: Type.Optional(Type.Array(Type.String(), { description: '只扫描这些类别 id（不传则扫描全部未禁用类别）。' })),
        minAgeDays: Type.Optional(Type.Number({ minimum: 1, maximum: 365, description: '最小年龄（天），只能比全局配置更大。' })),
      }, { additionalProperties: false }),
      timeoutMs: 180000,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
      async execute(args) {
        requireWindows()
        await ensureBoot()
        if (isBusy()) throw new Error('已有任务在进行中，请稍后（或先用面板取消当前任务）再扫描。')
        const started = startScan({ categoryIds: args?.categoryIds, minAgeDays: args?.minAgeDays, trigger: 'tool' })
        if (!started.ok) throw new Error(started.message ?? '扫描启动失败。')
        const job = await waitJob(started.jobId, 170000)
        if (job.status === 'error') throw new Error(job.error?.message ?? '扫描失败。')
        if (job.status === 'cancelled') return '# 磁盘清理 · 扫描\n\n扫描已取消，没有结果。'
        await refreshHistory()
        return scanText(await buildState())
      },
    })

    yield ctx.tools.register({
      name: 'disk_clean',
      description: '执行清理（默认移入可撤销的隔离区）。必须带 planToken 与 confirm:true；执行前会重新扫描并逐文件复核。mode=recycle 走系统回收站，mode=delete 需配置 allowPermanentDelete=true 且 allowPermanent=true 且类别 risk=safe。',
      parameters: Type.Object({
        planToken: Type.Optional(Type.String({ description: 'disk_scan 返回的 planToken。' })),
        categoryIds: Type.Optional(Type.Array(Type.String(), { description: '要清理的类别 id（必须来自上次扫描）。' })),
        mode: Type.Optional(Type.String({ enum: ['quarantine', 'recycle', 'delete'], description: '清理模式，默认取配置。' })),
        confirm: Type.Optional(Type.Boolean({ description: '必须为 true，明确确认执行清理。' })),
        allowPermanent: Type.Optional(Type.Boolean({ description: 'mode=delete 时额外确认永久删除。' })),
        allowHuge: Type.Optional(Type.Boolean({ description: '是否允许处理单文件 ≥ 8 GiB。' })),
      }, { additionalProperties: false }),
      timeoutMs: 600000,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
      async execute(args) {
        requireWindows()
        await ensureBoot()
        const validated = validateClean(args)
        if (!validated.ok) {
          if (!args || args.confirm !== true) throw new Error('需要 confirm:true 明确确认。清理默认移入隔离区，可撤销，但不会替你猜。')
          throw new Error(validated.message ?? '清理参数不合法。')
        }
        if (isBusy()) throw new Error('已有任务在进行中，请稍后再清理。')
        const started = startClean({ validated, trigger: 'tool' })
        if (!started.ok) throw new Error(started.message ?? '清理启动失败。')
        const job = await waitJob(started.jobId, 580000)
        if (job.status === 'error') throw new Error(job.error?.message ?? '清理失败。')
        if (job.status === 'cancelled') {
          return '# 磁盘清理 · 已取消\n\n清理任务被取消，已完成的文件见历史记录。可用 disk_undo 撤销隔离批次。'
        }
        return cleanText(job.result)
      },
    })

    yield ctx.tools.register({
      name: 'disk_undo',
      description: '撤销一个隔离批次（恢复文件到原路径）。不传 batchId 时恢复最近一个可撤销批次。原路径已存在时不会覆盖，会改名为 *.restored-<时间戳>。',
      parameters: Type.Object({
        batchId: Type.Optional(Type.String({ description: '要撤销的隔离批次 id（不传则恢复最近一个）。' })),
      }, { additionalProperties: false }),
      timeoutMs: 120000,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
      async execute(args) {
        requireWindows()
        await ensureBoot()
        const result = await undoBatch(args?.batchId, 'tool')
        if (!result.ok) throw new Error(result.message ?? '撤销失败。')
        const detail = result.result
        const lines = ['# 磁盘清理 · 撤销', '']
        lines.push(`批次：${detail.batchId}`)
        lines.push(`已恢复 ${detail.restored} 个文件（${fmtBytes(detail.bytes)}），失败 ${detail.failed} 个。`)
        if (detail.batchRemoved) lines.push('该批次已全部恢复，隔离记录已删除。')
        else if (detail.failed > 0) lines.push('部分文件恢复失败，剩余条目仍留在隔离区，可修复后重试。')
        const renamed = (detail.details ?? []).filter((item) => item.ok && item.restoredTo !== item.originalPath)
        if (renamed.length > 0) {
          lines.push('')
          lines.push('原路径已被占用，以下文件改名恢复：')
          for (const item of renamed.slice(0, 10)) lines.push(`  ${item.originalPath} → ${item.restoredTo}`)
        }
        const failed = (detail.details ?? []).filter((item) => !item.ok)
        if (failed.length > 0) {
          lines.push('')
          lines.push('失败明细（最多 10 条）：')
          for (const item of failed.slice(0, 10)) lines.push(`  ${item.originalPath}：${item.reason}`)
        }
        return lines.join('\n')
      },
    })

    yield ctx.tools.register({
      name: 'disk_history',
      description: '列出磁盘清理的执行历史：清理批次、撤销、清空隔离区，含时间、模式、大小、文件数与批次 id。',
      parameters: Type.Object({
        limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200, description: '最多显示多少条，默认 20。' })),
      }, { additionalProperties: false }),
      timeoutMs: 30000,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
      async execute(args) {
        requireWindows()
        await ensureBoot()
        await refreshHistory()
        const limit = clamp(Math.round(Number(args?.limit) || 20), 1, 200)
        return historyText(historyNewestFirst(limit))
      },
    })

    yield ctx.tools.register({
      name: 'disk_bigfiles',
      description: '分析大文件：在指定根目录（默认用户目录）里找超过阈值的文件，按大小排序给 Top 20。只读，不会删除。',
      parameters: Type.Object({
        roots: Type.Optional(Type.Array(Type.String(), { description: '要扫描的根目录列表（默认 Downloads/Documents/Desktop 等）。' })),
        minMb: Type.Optional(Type.Number({ minimum: 1, maximum: 102400, description: '最小文件大小（MB），默认取配置。' })),
      }, { additionalProperties: false }),
      timeoutMs: 300000,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
      async execute(args) {
        requireWindows()
        await ensureBoot()
        if (isBusy()) throw new Error('已有任务在进行中，请稍后。')
        const started = startBigFiles({ roots: args?.roots, minMb: args?.minMb, trigger: 'tool' })
        if (!started.ok) throw new Error('大文件分析启动失败。')
        const job = await waitJob(started.jobId, 280000)
        if (job.status === 'error') throw new Error(job.error?.message ?? '大文件分析失败。')
        if (job.status === 'cancelled') return '# 磁盘清理 · 大文件\n\n任务已取消。'
        return bigFilesText(runtime.bigfiles)
      },
    })

    yield ctx.tools.register({
      name: 'disk_duplicates',
      description: '重复文件侦探：在指定根目录（默认用户目录）里找内容相同的文件，按可节省空间排序。只读，不会删除；默认不勾选任何文件。',
      parameters: Type.Object({
        roots: Type.Optional(Type.Array(Type.String(), { description: '要扫描的根目录列表（默认用户目录）。' })),
        minMb: Type.Optional(Type.Number({ minimum: 1, maximum: 102400, description: '参与比较的最小文件大小（MB），默认取配置。' })),
      }, { additionalProperties: false }),
      timeoutMs: 300000,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
      async execute(args) {
        requireWindows()
        await ensureBoot()
        if (isBusy()) throw new Error('已有任务在进行中，请稍后。')
        const started = startDuplicates({ roots: args?.roots, minMb: args?.minMb, trigger: 'tool' })
        if (!started.ok) throw new Error('重复文件分析启动失败。')
        const job = await waitJob(started.jobId, 280000)
        if (job.status === 'error') throw new Error(job.error?.message ?? '重复文件分析失败。')
        if (job.status === 'cancelled') return '# 磁盘清理 · 重复文件\n\n任务已取消。'
        return duplicatesText(runtime.duplicates)
      },
    })

    yield ctx.tools.register({
      name: 'disk_rules',
      description: '只读列出磁盘清理的安全规则、保护路径、类别清单（含最小年龄与风险）以及当前配置。不会修改任何东西。',
      parameters: Type.Object({}, { additionalProperties: false }),
      timeoutMs: 30000,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
      async execute() {
        requireWindows()
        await ensureBoot()
        return rulesText()
      },
    })

    yield ctx.tools.register({
      name: 'disk_purge_quarantine',
      description: '永久清空隔离区（真正释放磁盘空间，不可恢复）。必须带 confirm:true。可用 all=true 清空全部，或 olderThanDays / batchIds 限定范围。',
      parameters: Type.Object({
        confirm: Type.Optional(Type.Boolean({ description: '必须为 true，明确确认永久清空。' })),
        all: Type.Optional(Type.Boolean({ description: '清空全部隔离批次。' })),
        olderThanDays: Type.Optional(Type.Number({ minimum: 1, maximum: 365, description: '只清空超过这么多天的批次。' })),
        batchIds: Type.Optional(Type.Array(Type.String(), { description: '只清空这些批次 id。' })),
      }, { additionalProperties: false }),
      timeoutMs: 120000,
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
      async execute(args) {
        requireWindows()
        await ensureBoot()
        if (!args || args.confirm !== true) throw new Error('需要 confirm:true 明确确认：清空隔离区会永久删除文件，无法恢复。')
        const all = args.all === true
        const olderThanDays = Number(args.olderThanDays) > 0 ? Number(args.olderThanDays) : 0
        const batchIds = Array.isArray(args.batchIds) ? args.batchIds.filter((value) => typeof value === 'string') : []
        if (!all && olderThanDays === 0 && batchIds.length === 0) throw new Error('请指定 all=true、olderThanDays>0 或 batchIds 之一。')
        const result = await purgeQuarantine({ all, olderThanDays, batchIds }, 'tool')
        const lines = ['# 磁盘清理 · 清空隔离区', '']
        lines.push(`已永久删除 ${result.purgedBatches} 个批次，释放 ${fmtBytes(result.purgedBytes)}。`)
        if (Number(result.failedBatches) > 0) {
          lines.push(`另有 ${result.failedBatches} 个批次里有文件被程序占用或无权限，未删干净；关闭相关程序后再试一次。`)
        }
        if (result.matched === 0) lines.push('没有匹配的批次（可能已经清空过）。')
        if (Array.isArray(result.details)) {
          const failed = result.details.filter((item) => !item.ok)
          if (failed.length > 0) {
            lines.push('')
            lines.push('失败明细：')
            for (const item of failed.slice(0, 10)) {
              const holders = Array.isArray(item.holders) && item.holders.length > 0
                ? `（被 ${item.holders.map((h) => h.process).filter(Boolean).join('、')} 占用）`
                : ''
              lines.push(`  ${item.batchId}：${item.reason || 'partial'}，剩 ${item.failed || 1} 项${holders}`)
              for (const remaining of (Array.isArray(item.remaining) ? item.remaining : []).slice(0, 3)) {
                lines.push(`    ${remaining.path}（${remaining.reason}）`)
              }
            }
          }
        }
        lines.push('')
        lines.push('这一步不可恢复。')
        return lines.join('\n')
      },
    })
  }, 'dsh-disk-cleaner: tools')

  // -------------------------------------------------------------------
  // 卸载
  // -------------------------------------------------------------------

  return () => {
    runtime.disposed = true
    try {
      if (runtime.cancel) runtime.cancel.abort()
    } catch {
      /* 卸载时不让异常冒出去 */
    }
  }
}