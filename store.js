/**
 * @ouyangqiusheng/dsh-disk-cleaner — 隔离区、配置与日记（Host 侧本地存储）。
 *
 * 本文件只碰本地文件系统：不依赖 DSH 运行时、不碰 engine/policy。
 * 目录布局：
 *   <DSH_HOME>/disk-cleaner/
 *     config.json            用户配置（Host 写入）
 *     journal.ndjson         只追加的事件日志（批次 / 撤销 / 清空）
 *     state.json             最近一次扫描摘要（index.js 写入）
 *     quarantine/<batchId>/  隔离批次
 *       manifest.json        原路径 → 存放路径 的清单
 *       files/<C>/<相对路径>  真实的隔离文件
 *     tmp/                   回收站 PowerShell 的临时清单与脚本
 *
 * 安全边界：本模块的所有「删除」只发生在 quarantine 目录内部；恢复时只按
 * manifest 里的 originalPath 反向搬回，绝不猜测路径。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'

const STATE_SUBDIR = 'disk-cleaner'
const MANIFEST_NAME = 'manifest.json'
const BATCH_ID_RE = /^[A-Za-z0-9._-]{1,120}$/

// =====================================================================
// 路径与小工具
// =====================================================================

/** 插件状态目录与关键文件路径。 */
export function paths() {
  const home = process.env.DSH_HOME || path.join(homedir(), '.dsh')
  const stateDir = path.join(home, STATE_SUBDIR)
  return {
    stateDir,
    quarantineDir: path.join(stateDir, 'quarantine'),
    journalFile: path.join(stateDir, 'journal.ndjson'),
    configFile: path.join(stateDir, 'config.json'),
    stateFile: path.join(stateDir, 'state.json'),
    tmpDir: path.join(stateDir, 'tmp'),
  }
}

function warn(message) {
  try {
    console.warn(`[dsh-disk-cleaner] ${message}`)
  } catch {
    /* 日志也不允许拖垮插件 */
  }
}

async function pathExists(target) {
  try {
    await fs.lstat(target)
    return true
  } catch {
    return false
  }
}

/**
 * 统计一个目录树的文件数与字节数（只读，用于缺 manifest 的崩溃残留批次）。
 * 默认最多数 20000 个文件，避免异常目录把面板拖垮。
 */
async function dirTreeStats(root, { maxFiles = 20000 } = {}) {
  let files = 0
  let bytes = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries = []
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const target = path.join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(target)
        continue
      }
      files += 1
      try {
        const stat = await fs.stat(target)
        bytes += Number(stat.size) || 0
      } catch {
        /* 统计不到大小就只计文件数 */
      }
      if (files >= maxFiles) return { files, bytes, truncated: true }
    }
  }
  return { files, bytes, truncated: false }
}

/**
 * 容错删除目录树：逐文件 unlink，被占用的文件跳过并记录，删完再尝试 rmdir。
 * 用于「清空隔离区」——绝不允许一个被占用的缓存文件让整次清空看起来毫无效果。
 */
async function removeTreeTolerant(root) {
  const failed = []
  let removedFiles = 0
  let removedBytes = 0
  async function walk(dir) {
    let entries = []
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      failed.push({ path: dir, reason: String(error?.code ?? error?.message ?? 'readdir') })
      return
    }
    for (const entry of entries) {
      const target = path.join(dir, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        await walk(target)
        continue
      }
      try {
        let size = 0
        try {
          const stat = await fs.stat(target)
          size = Number(stat.size) || 0
        } catch {
          /* 大小取不到也继续删 */
        }
        await fs.unlink(target)
        removedFiles += 1
        removedBytes += size
      } catch (error) {
        failed.push({ path: target, reason: String(error?.code ?? error?.message ?? 'unlink') })
      }
    }
    try {
      await fs.rmdir(dir)
    } catch (error) {
      const code = String(error?.code ?? '')
      if (code !== 'ENOTEMPTY' && code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOENT') {
        failed.push({ path: dir, reason: code || String(error?.message ?? 'rmdir') })
      }
    }
  }
  await walk(root)
  return {
    gone: !(await pathExists(root)),
    failed,
    removedFiles,
    removedBytes,
  }
}

/** 原子写 JSON：先写临时文件再 rename，避免半截文件。 */
async function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8')
  try {
    await fs.rename(tmp, file)
  } catch (error) {
    try {
      await fs.rm(tmp, { force: true })
    } catch {
      /* 临时文件清不掉也不影响主流程 */
    }
    throw error
  }
}

/** 校验 batchId 并返回绝对目录；非法 id 一律返回 null，杜绝路径穿越。 */
function batchDirOf(quarantineDir, batchId) {
  const id = typeof batchId === 'string' ? batchId.trim() : ''
  if (!BATCH_ID_RE.test(id) || id.includes('..')) return null
  return path.join(quarantineDir, id)
}

/** 读取一个批次的 manifest.json（不存在或损坏都返回 null）。 */
async function readManifest(dir) {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(dir, MANIFEST_NAME), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    return raw
  } catch {
    return null
  }
}

function numberOr(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function sumEntries(entries) {
  let bytes = 0
  for (const entry of entries) bytes += numberOr(entry?.bytes)
  return bytes
}

// =====================================================================
// 目录 / 配置
// =====================================================================

/** 建好状态目录、隔离区与临时目录；journal 用追加模式创建。 */
export async function ensureDirs() {
  const p = paths()
  await fs.mkdir(p.quarantineDir, { recursive: true })
  await fs.mkdir(p.tmpDir, { recursive: true })
  try {
    await fs.appendFile(p.journalFile, '', 'utf8')
  } catch (error) {
    warn(`初始化 journal 失败：${String(error?.message ?? error)}`)
  }
  return p
}

function coerceLike(template, value) {
  if (typeof template === 'number') {
    const n = Number(value)
    return Number.isFinite(n) ? n : template
  }
  if (typeof template === 'boolean') {
    if (typeof value === 'boolean') return value
    return value === 'true' || value === 1
  }
  if (typeof template === 'string') {
    return typeof value === 'string' ? value : template
  }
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
  return value
}

/** 合并 defaults 与 config.json；读不到或坏文件时安静地退回 defaults。 */
export async function readConfig(defaults = {}) {
  const base = defaults && typeof defaults === 'object' && !Array.isArray(defaults) ? { ...defaults } : {}
  let raw = null
  try {
    raw = JSON.parse(await fs.readFile(paths().configFile, 'utf8'))
  } catch {
    raw = null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  for (const key of Object.keys(base)) {
    if (raw[key] === undefined || raw[key] === null) continue
    base[key] = coerceLike(base[key], raw[key])
  }
  return base
}

/** 写配置文件；失败返回 { ok:false }，不抛。 */
export async function writeConfig(config) {
  const p = paths()
  try {
    await fs.mkdir(p.stateDir, { recursive: true })
    await writeJsonAtomic(p.configFile, config && typeof config === 'object' ? config : {})
    return { ok: true, file: p.configFile }
  } catch (error) {
    const reason = String(error?.message ?? error)
    warn(`写配置失败：${reason}`)
    return { ok: false, reason }
  }
}

// =====================================================================
// Journal（append-only JSONL）
// =====================================================================

/** 追加一行事件；返回 { ok } 而不抛。 */
export async function appendJournal(entry) {
  if (!entry || typeof entry !== 'object') return { ok: false, reason: 'bad-entry' }
  const merged = { ...entry }
  if (!Number.isFinite(Number(merged.at))) merged.at = Date.now()
  merged.at = Number(merged.at)
  const line = `${JSON.stringify(merged)}\n`
  const p = paths()
  try {
    await fs.mkdir(p.stateDir, { recursive: true })
    await fs.appendFile(p.journalFile, line, 'utf8')
    return { ok: true }
  } catch (error) {
    const reason = String(error?.message ?? error)
    warn(`写 journal 失败：${reason}`)
    return { ok: false, reason }
  }
}

/**
 * 读 journal。
 * 返回按写入顺序（旧 → 新）的数组；`limit` 取最后 N 条，`batchId` 只留该批次。
 */
export async function readJournal({ limit = 0, batchId = null } = {}) {
  const p = paths()
  let text = ''
  try {
    text = await fs.readFile(p.journalFile, 'utf8')
  } catch {
    return []
  }
  const wanted = typeof batchId === 'string' && batchId.length > 0 ? batchId : null
  const entries = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let entry
    try {
      entry = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    if (wanted && entry.batchId !== wanted) continue
    entries.push(entry)
  }
  const n = Math.floor(numberOr(limit))
  return n > 0 && entries.length > n ? entries.slice(-n) : entries
}

// =====================================================================
// 批次清单
// =====================================================================

/** 扫描隔离区，按时间倒序返回批次摘要（不含完整 entries）。 */
export async function listBatches() {
  const p = paths()
  let dirents = []
  try {
    dirents = await fs.readdir(p.quarantineDir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    const batchId = dirent.name
    const dir = batchDirOf(p.quarantineDir, batchId)
    if (!dir) continue
    const manifest = await readManifest(dir)
    if (manifest) {
      const entries = Array.isArray(manifest.entries) ? manifest.entries : []
      const stats = manifest.stats && typeof manifest.stats === 'object' ? manifest.stats : {}
      const bytes = Number.isFinite(Number(stats.bytes)) ? Number(stats.bytes) : sumEntries(entries)
      out.push({
        batchId,
        at: numberOr(manifest.at),
        finishedAt: Number.isFinite(Number(manifest.finishedAt)) ? Number(manifest.finishedAt) : null,
        mode: manifest.mode === 'recycle' || manifest.mode === 'delete' ? manifest.mode : 'quarantine',
        trigger: typeof manifest.trigger === 'string' ? manifest.trigger : 'ui',
        categoryIds: Array.isArray(manifest.categoryIds) ? manifest.categoryIds.filter((v) => typeof v === 'string') : [],
        bytes,
        files: entries.length,
        failed: numberOr(stats.failed),
        restoredAt: manifest.restoredAt ?? null,
        dir,
      })
      continue
    }
    // 缺 manifest（崩溃残留）：也列出来，明确标为不可恢复，但把真实占用统计出来，
    // 否则面板会显示「0 B / 0 个文件」，用户点清空只会得到「已清空 0 批」。
    let at = 0
    try {
      const stat = await fs.stat(dir)
      at = stat.mtimeMs || 0
    } catch {
      /* 目录刚被删掉就忽略 */
    }
    const residual = await dirTreeStats(path.join(dir, 'files'))
    out.push({
      batchId,
      at,
      finishedAt: null,
      mode: 'quarantine',
      trigger: 'unknown',
      categoryIds: [],
      bytes: residual.bytes,
      files: residual.files,
      failed: 0,
      restoredAt: null,
      dir,
      corrupted: true,
    })
  }
  out.sort((a, b) => (b.at || 0) - (a.at || 0))
  return out
}

/** 打开一个批次并准备接收文件。 */
export async function createBatch({ mode = 'quarantine', trigger = 'ui', categoryIds = [] } = {}) {
  const p = paths()
  const at = Date.now()
  const batchId = `batch-${at}-${randomBytes(3).toString('hex')}`
  const dir = path.join(p.quarantineDir, batchId)
  const filesDir = path.join(dir, 'files')
  await fs.mkdir(filesDir, { recursive: true })
  return {
    batchId,
    at,
    mode: mode === 'recycle' || mode === 'delete' ? mode : 'quarantine',
    trigger: typeof trigger === 'string' ? trigger : 'ui',
    categoryIds: Array.isArray(categoryIds) ? categoryIds.filter((v) => typeof v === 'string') : [],
    dir,
    filesDir,
    entries: [],
    failures: [],
    ok: 0,
    failed: 0,
    bytes: 0,
  }
}

/**
 * 把一个文件移入隔离区。
 * record = { originalPath, bytes, mtime, categoryId }
 * 同卷 rename；跨卷 copyFile → 校验大小 → unlink 源。
 * 任何失败都返回 { ok:false, reason }，计入 batchCtx.failed，不抛整批。
 */
export async function stageFile(batchCtx, record) {
  const originalPath = path.resolve(String(record?.originalPath ?? ''))
  const fail = (reason) => {
    if (batchCtx && typeof batchCtx === 'object') {
      batchCtx.failed = numberOr(batchCtx.failed) + 1
      if (Array.isArray(batchCtx.failures) && batchCtx.failures.length < 200) {
        batchCtx.failures.push({ originalPath, reason: String(reason) })
      }
    }
    return { ok: false, reason: String(reason) }
  }

  if (!batchCtx || typeof batchCtx !== 'object' || !batchCtx.filesDir) return fail('bad-batch')

  let storedForCleanup = null
  try {
    const root = path.parse(originalPath).root
    if (!root || root.length < 2) return fail('bad-path')
    const relative = originalPath.slice(root.length)
    if (!relative || relative.split(path.sep).some((segment) => segment === '..' || segment.length === 0)) {
      return fail('bad-path')
    }
    const drive = root.replace(/[\\/:]/g, '').toUpperCase().slice(0, 1) || 'X'
    const storedPath = path.join(batchCtx.filesDir, drive, relative)
    storedForCleanup = storedPath
    const filesRoot = `${batchCtx.filesDir}${path.sep}`.toLowerCase()
    if (!storedPath.toLowerCase().startsWith(filesRoot)) return fail('bad-path')

    const stat = await fs.lstat(originalPath)
    if (stat.isSymbolicLink()) return fail('reparse-point')
    if (stat.isDirectory()) return fail('directory')
    if (!stat.isFile()) return fail('not-a-file')

    const bytes = numberOr(stat.size, numberOr(record?.bytes))
    const mtime = Number.isFinite(Number(record?.mtime)) && Number(record.mtime) > 0
      ? new Date(Number(record.mtime))
      : stat.mtime

    await fs.mkdir(path.dirname(storedPath), { recursive: true })

    // 统一走「复制 → 校验大小 → 删源」而不是同卷 rename：
    // Windows 上 rename 对某些被占用文件会成功（句柄跟着移动），会把正在使用的
    // 临时文件搬进隔离区、并让后续清空因文件被锁而删不掉。删源失败时回滚副本，
    // 原文件保持不动，并把它计为「被占用跳过」。
    try {
      await fs.copyFile(originalPath, storedPath)
    } catch (error) {
      await fs.rm(storedPath, { force: true }).catch(() => {})
      return fail(`copy-failed:${String(error?.code ?? error?.message ?? error)}`)
    }
    let copied = null
    try {
      copied = await fs.stat(storedPath)
    } catch (error) {
      await fs.rm(storedPath, { force: true }).catch(() => {})
      return fail(String(error?.code ?? error?.message ?? error))
    }
    if (copied.size !== stat.size) {
      await fs.rm(storedPath, { force: true }).catch(() => {})
      return fail('copy-mismatch')
    }
    try {
      await fs.unlink(originalPath)
    } catch (error) {
      await fs.rm(storedPath, { force: true }).catch(() => {})
      return fail(`in-use:${String(error?.code ?? error?.message ?? error)}`)
    }

    try {
      await fs.utimes(storedPath, new Date(), mtime)
    } catch {
      /* 保留 mtime 是尽力而为；失败不算失败 */
    }

    const entry = {
      originalPath,
      storedPath,
      bytes,
      mtime: mtime instanceof Date ? mtime.getTime() : numberOr(mtime),
      categoryId: typeof record?.categoryId === 'string' ? record.categoryId : '',
    }
    if (Array.isArray(batchCtx.entries)) batchCtx.entries.push(entry)
    batchCtx.ok = numberOr(batchCtx.ok) + 1
    batchCtx.bytes = numberOr(batchCtx.bytes) + bytes
    return { ok: true, storedPath, bytes }
  } catch (error) {
    if (storedForCleanup) await fs.rm(storedForCleanup, { force: true }).catch(() => {})
    return fail(String(error?.code ?? error?.message ?? error))
  }
}

/** 写 manifest.json 收尾；一个文件都没搬成功时顺手删掉空批次目录。 */
export async function finalizeBatch(batchCtx, extra = {}) {
  if (!batchCtx || typeof batchCtx !== 'object' || !batchCtx.batchId) return { ok: false, reason: 'bad-batch' }
  const entries = Array.isArray(batchCtx.entries) ? batchCtx.entries : []
  const files = entries.length
  const bytes = sumEntries(entries)
  const failed = numberOr(batchCtx.failed)
  if (files === 0) {
    await dropBatch(batchCtx.batchId)
    return { ok: true, batchId: batchCtx.batchId, empty: true, files: 0, bytes: 0, failed }
  }
  const manifest = {
    batchId: batchCtx.batchId,
    at: numberOr(batchCtx.at, Date.now()),
    finishedAt: Date.now(),
    mode: batchCtx.mode === 'recycle' || batchCtx.mode === 'delete' ? batchCtx.mode : 'quarantine',
    trigger: typeof batchCtx.trigger === 'string' ? batchCtx.trigger : 'ui',
    categoryIds: Array.isArray(batchCtx.categoryIds) ? batchCtx.categoryIds : [],
    entries,
    stats: { ok: files, failed, files, bytes },
    failures: Array.isArray(batchCtx.failures) ? batchCtx.failures.slice(0, 200) : [],
    restoredAt: null,
    ...(extra && typeof extra === 'object' ? extra : {}),
  }
  try {
    await writeJsonAtomic(path.join(batchCtx.dir, MANIFEST_NAME), manifest)
  } catch (error) {
    const reason = String(error?.message ?? error)
    warn(`写批次清单失败（${batchCtx.batchId}）：${reason}`)
    return { ok: false, reason, batchId: batchCtx.batchId, files, bytes, failed }
  }
  return { ok: true, batchId: batchCtx.batchId, files, bytes, failed, dir: batchCtx.dir }
}

/** 删掉一个批次目录（撤销完成 / 清空隔离区）。 */
export async function dropBatch(batchId) {
  const p = paths()
  const dir = batchDirOf(p.quarantineDir, batchId)
  if (!dir) return { ok: false, reason: 'bad-batch-id' }
  const removal = await removeTreeTolerant(dir)
  if (removal.gone && removal.failed.length === 0) return { ok: true, batchId }
  const reason = removal.failed[0]?.reason ?? 'partial-delete'
  warn(`删除批次目录失败（${batchId}）：${reason}`)
  return { ok: false, reason, remaining: removal.failed.slice(0, 10) }
}

// =====================================================================
// 撤销
// =====================================================================

async function uniqueRestoredName(originalPath) {
  const ts = Date.now()
  const ext = path.extname(originalPath)
  const base = path.basename(originalPath, ext)
  const dir = path.dirname(originalPath)
  for (let i = 0; i < 5; i += 1) {
    const candidate = path.join(dir, `${base}.restored-${ts}${i > 0 ? `-${i}` : ''}${ext}`)
    if (!(await pathExists(candidate))) return candidate
  }
  return path.join(dir, `${base}.restored-${ts}-${randomBytes(2).toString('hex')}${ext}`)
}

async function restoreOne(entry) {
  const originalPath = typeof entry?.originalPath === 'string' ? entry.originalPath : ''
  const storedPath = typeof entry?.storedPath === 'string' ? entry.storedPath : ''
  if (!originalPath || !storedPath) return { ok: false, originalPath, reason: 'bad-entry' }

  try {
    const stat = await fs.lstat(storedPath)
    if (stat.isDirectory()) return { ok: false, originalPath, storedPath, reason: 'stored-is-directory' }
  } catch (error) {
    return {
      ok: false,
      originalPath,
      storedPath,
      reason: error?.code === 'ENOENT' ? 'stored-missing' : String(error?.code ?? error?.message ?? error),
    }
  }

  try {
    let target = originalPath
    if (await pathExists(originalPath)) target = await uniqueRestoredName(originalPath)
    await fs.mkdir(path.dirname(target), { recursive: true })
    if (await pathExists(target)) return { ok: false, originalPath, storedPath, reason: 'target-exists' }

    const sameVolume = path.parse(storedPath).root.toLowerCase() === path.parse(target).root.toLowerCase()
    if (sameVolume) {
      await fs.rename(storedPath, target)
    } else {
      await fs.copyFile(storedPath, target)
      await fs.unlink(storedPath)
    }
    const mtimeMs = numberOr(entry?.mtime)
    if (mtimeMs > 0) {
      try {
        await fs.utimes(target, new Date(), new Date(mtimeMs))
      } catch {
        /* mtime 恢复失败不影响文件已回来 */
      }
    }
    return { ok: true, originalPath, storedPath, restoredTo: target, bytes: numberOr(entry?.bytes) }
  } catch (error) {
    return {
      ok: false,
      originalPath,
      storedPath,
      reason: String(error?.code ?? error?.message ?? error),
    }
  }
}

/**
 * 撤销一个隔离批次。
 * 原路径已存在时改名为 `<name>.restored-<ts><ext>`，绝不覆盖。
 * 全部成功后删批次目录；部分失败时把剩下的条目留在原批次里以便重试。
 */
export async function restoreBatch(batchId, options = {}) {
  const p = paths()
  const dir = batchDirOf(p.quarantineDir, batchId)
  if (!dir) return { ok: false, reason: 'bad-batch-id', restored: 0, failed: 0, details: [] }
  const manifest = await readManifest(dir)
  if (!manifest) {
    return { ok: false, reason: 'batch-not-found', batchId: String(batchId ?? ''), restored: 0, failed: 0, details: [] }
  }
  const entries = Array.isArray(manifest.entries) ? manifest.entries : []
  const details = []
  const remaining = []
  let restored = 0
  let failed = 0
  let bytes = 0

  for (const entry of entries) {
    const result = await restoreOne(entry)
    details.push(result)
    if (result.ok) {
      restored += 1
      bytes += numberOr(entry?.bytes)
    } else {
      failed += 1
      remaining.push(entry)
    }
  }

  let batchRemoved = false
  if (remaining.length === 0) {
    const dropped = await dropBatch(batchId)
    batchRemoved = dropped.ok === true
  } else {
    try {
      await writeJsonAtomic(path.join(dir, MANIFEST_NAME), {
        ...manifest,
        entries: remaining,
        stats: { ok: remaining.length, failed, files: remaining.length, bytes: sumEntries(remaining) },
        restoredAt: null,
        lastRestoreAt: Date.now(),
      })
    } catch (error) {
      warn(`更新批次清单失败（${batchId}）：${String(error?.message ?? error)}`)
    }
  }

  await appendJournal({
    at: Date.now(),
    event: 'undo',
    batchId,
    mode: manifest.mode === 'recycle' || manifest.mode === 'delete' ? manifest.mode : 'quarantine',
    categoryIds: Array.isArray(manifest.categoryIds) ? manifest.categoryIds : [],
    trigger: typeof options?.trigger === 'string' ? options.trigger : 'ui',
    bytes,
    files: restored,
    failed,
    notes: [],
    restored: { restored, failed },
  })

  return {
    ok: failed === 0,
    batchId,
    reason: failed === 0 ? undefined : 'partial-restore',
    restored,
    failed,
    bytes,
    batchRemoved,
    details,
  }
}

// =====================================================================
// 永久清空
// =====================================================================

/**
 * 永久删除隔离区里的批次文件。
 * all=true 清空全部；否则按 batchIds 或 olderThanDays（批次时间）选择。
 */
export async function purgeBatches({ all = false, olderThanDays = 0, batchIds = [], trigger = 'ui' } = {}) {
  const p = paths()
  const now = Date.now()
  const wanted = new Set(
    (Array.isArray(batchIds) ? batchIds : []).filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()),
  )
  const days = numberOr(olderThanDays)
  const olderMs = days > 0 ? days * 86400000 : 0
  const batches = await listBatches()

  const targets = []
  if (all === true) {
    targets.push(...batches)
  } else if (wanted.size > 0) {
    for (const batch of batches) if (wanted.has(batch.batchId)) targets.push(batch)
  } else if (olderMs > 0) {
    for (const batch of batches) {
      const at = numberOr(batch.at)
      if (at > 0 && now - at >= olderMs) targets.push(batch)
    }
  }

  let purgedBatches = 0
  let purgedBytes = 0
  let failedBatches = 0
  const details = []
  for (const target of targets) {
    const dir = batchDirOf(p.quarantineDir, target.batchId)
    if (!dir) {
      details.push({ batchId: target.batchId, ok: false, reason: 'bad-batch-id' })
      continue
    }
    // 逐文件删除：一个被占用的文件不应让整次清空「看起来没发生」。
    const removal = await removeTreeTolerant(dir)
    const ok = removal.gone && removal.failed.length === 0
    if (ok) {
      const bytes = numberOr(target.bytes) || removal.removedBytes
      purgedBatches += 1
      purgedBytes += bytes
      details.push({ batchId: target.batchId, ok: true, bytes, files: numberOr(target.files) || removal.removedFiles, failed: 0 })
    } else {
      failedBatches += 1
      purgedBytes += removal.removedBytes
      details.push({
        batchId: target.batchId,
        ok: false,
        bytes: removal.removedBytes,
        files: removal.removedFiles,
        failed: removal.failed.length || 1,
        reason: removal.failed[0]?.reason ?? 'partial-delete',
        remaining: removal.failed.slice(0, 10),
      })
    }
    // 无论整批是否清干净都写 journal：用户需要看到「删了多少、还剩多少」。
    await appendJournal({
      at: now,
      event: 'purge',
      batchId: target.batchId,
      mode: target.mode === 'recycle' || target.mode === 'delete' ? target.mode : 'quarantine',
      categoryIds: Array.isArray(target.categoryIds) ? target.categoryIds : [],
      trigger: typeof trigger === 'string' ? trigger : 'ui',
      bytes: removal.removedBytes,
      files: removal.removedFiles,
      failed: removal.failed.length,
      notes: ok ? [] : [`${removal.failed.length} 个文件无法删除（被占用/无权限）`],
      purged: { bytes: removal.removedBytes, batches: ok ? 1 : 0 },
    })
  }

  return {
    ok: failedBatches === 0,
    purgedBatches,
    purgedBytes,
    failedBatches,
    matched: targets.length,
    skipped: batches.length - targets.length,
    details,
  }
}

// =====================================================================
// 查询
// =====================================================================

/** 隔离区占用与批次列表（state.quarantine）。 */
export async function quarantineStats() {
  const p = paths()
  const batches = await listBatches()
  let bytes = 0
  let files = 0
  let oldestAt = null
  for (const batch of batches) {
    bytes += numberOr(batch.bytes)
    files += numberOr(batch.files)
    const at = numberOr(batch.at)
    if (at > 0 && (oldestAt === null || at < oldestAt)) oldestAt = at
  }
  return {
    dir: p.quarantineDir,
    bytes,
    files,
    batches,
    batchCount: batches.length,
    oldestAt,
  }
}

/**
 * 扩展：把隔离区 manifest 里的原路径/存放路径摊平（reveal 路由的白名单用）。
 * 只读，最多返回 limit 个批次。
 */
export async function listBatchEntries({ limit = 40 } = {}) {
  const batches = await listBatches()
  const n = Math.max(1, Math.floor(numberOr(limit, 40)))
  const out = []
  for (const batch of batches.slice(0, n)) {
    if (batch.corrupted) continue
    const dir = batchDirOf(paths().quarantineDir, batch.batchId)
    if (!dir) continue
    const manifest = await readManifest(dir)
    if (!manifest) continue
    out.push({
      batchId: batch.batchId,
      entries: Array.isArray(manifest.entries) ? manifest.entries : [],
    })
  }
  return out
}