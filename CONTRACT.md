# dsh-disk-cleaner 构建契约 v1

本文件是唯一的接口契约。所有并行开发的智能体必须**只改自己名下的文件**，严格按本契约实现，不得擅自改形状、改命名、改安全规则。

## 0. 目标

在 DeepSeek Harness 里做一个「磁盘清理」插件（包名 `@ouyangqiusheng/dsh-disk-cleaner`，面板 id `disk-cleaner`），以「**绝不误删有用文件**」为最高前提：

- 只清理**已知缓存/临时/日志**白名单目录里、超过最小年龄、未被占用、非重解析点的文件；
- 删除默认走**隔离区（quarantine）**，随时可一键撤销；可选回收站 / 永久删除；
- 完整的「先扫描出计划 → 用户勾选 → 确认 → 执行」两段式流程，绝不一键盲删；
- 附带大文件分析、重复文件侦探、空间地图、清理历史、安全规则页；
- 既能从 Web 面板点，也能通过 Agent 工具调用。

只支持 Windows（`process.platform === 'win32'`），其它平台要优雅返回 `unsupported`，不能抛未捕获异常。

## 1. 文件所有权（并行开发，禁止越界）

| 文件 | 所有者 |
| --- | --- |
| `CONTRACT.md`, `package.json`, `cordis.patch.yml`, `locale/*.json` | lead |
| `engine.js`, `policy.js`, `test/policy.test.mjs`, `test/engine.test.mjs` | engine-dev |
| `index.js`, `store.js` | host-dev |
| `client.js` | client-dev |
| `docs/*`, `icon.svg`, `README.md`, `INSTALL.md`, `CHANGELOG.md` | docs-dev（后续） |

除自己名下文件外**不要创建、修改、删除任何文件**（包括 profile、其它插件、`D:\agentWork` 下的其它目录）。不要安装依赖、不要跑 `plugin_manager`、不要改 `~/.dsh`。

## 2. 常量

```
PKG            = '@ouyangqiusheng/dsh-disk-cleaner'
PANEL_ID       = 'disk-cleaner'
ROUTE          = 'disk-cleaner'          // 浏览器侧路径 'api/disk-cleaner.<name>'
STATE_DIR      = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'disk-cleaner')
QUARANTINE_DIR = join(STATE_DIR, 'quarantine')
JOURNAL_FILE   = join(STATE_DIR, 'journal.ndjson')
CONFIG_FILE    = join(STATE_DIR, 'config.json')
VERSION        = '1.0.0'
```

工具名（全局唯一，带 `disk_` 前缀）：
`disk_status`, `disk_scan`, `disk_clean`, `disk_undo`, `disk_history`, `disk_bigfiles`, `disk_duplicates`, `disk_rules`, `disk_purge_quarantine`。

主栏 key / 侧边栏行 id 都是 `disk-cleaner`；`main` 槽 keyed、`sidebar.panellist` 槽 list。

## 3. 安全模型（不可协商，任何实现不得放宽）

S1. **白名单目录**：只有落进某个类别 `roots` 之内（`path.resolve` 后做路径段包含判断，大小写不敏感）的文件才可能被清理。
S2. **保护清单**：以下路径下的任何东西永不自动清理；手动隔离也一律拒绝：
   - `%DSH_HOME%`（会话、技能、profile、附件）
   - `%USERPROFILE%\Documents|Desktop|Pictures|Videos|Music`（自动清理永不进入；手动隔离默认拒绝，除非 config `allowUserFileDeletion=true` 且显式 `confirm`）
   - `%SystemRoot%\System32`, `SysWOW64`, `WinSxS`, `System32\config`, `Boot`, `Fonts`
   - `C:\Program Files`, `C:\Program Files (x86)`, `C:\ProgramData`（仅白名单类别列出的子路径例外）
   - 任何 `.git`、`.svn`、`.hg` 目录
   - 任何卷根（`C:\`）与 `%USERPROFILE%` 根本身
   - 任何 `reparse point`（symlink / junction），**不跟随、不删除**
S3. **年龄阈值**：`mtime` 距今必须 ≥ 类别 `minAgeDays`（用户可全局调大，不能把类别自带的下限调小）。正在被占用的文件（EBUSY/EPERM/EACCES）跳过并计入 `skipped`，绝不强行删除。
S4. **两段式**：清理必须带 `planToken`（上一次扫描的结果指纹）且 `confirm === true`。执行前 Host **必须重新扫描选定类别**，逐文件重新过 policy 校验；绝不按旧计划里的路径盲删。
S5. **默认隔离**：默认 `mode='quarantine'`，文件移入隔离区并保留原路径清单，支持整批撤销；`recycle` 走系统回收站；`delete` 仅当 `config.allowPermanentDelete === true` 且请求 `allowPermanent === true` 且类别 `risk === 'safe'` 时才允许。
S6. **`risk === 'info'` / `action === 'info'` 的类别永远不可清理**（回收站、Windows.old、休眠文件、微信/QQ 文件等），只展示大小与说明。
S7. **上限**：单批最多 `maxBatchFiles`（默认 50000）个文件、`maxBatchBytes`（默认 20 GiB）；单文件 ≥ 8 GiB 需 `allowHuge === true`。超出部分不删，报告 `truncated`。
S8. **可追溯**：每一次执行、撤销、清空隔离区都写 `journal.ndjson`；历史页可查。
S9. 绝不清理：`pagefile.sys`、`swapfile.sys`、`hiberfil.sys`、`bootmgr`、`ntldr`、`$MFT` 等系统文件。

## 4. 对外数据形状（JSON，全部 camelCase）

### 4.1 `CategoryMeta`（静态元数据 + 扫描结果）

```json
{
  "id": "user-temp",
  "title": "用户临时文件",
  "group": "temp|browser|gpu|system|dev|app|large|info",
  "risk": "safe|review|info",
  "action": "clean|info",
  "selectedByDefault": true,
  "minAgeDays": 7,
  "requiresAdmin": false,
  "reason": "一句话：这类文件是什么、为什么可以清。",
  "detail": "更具体：删掉会损失什么、系统会怎么重建。",
  "roots": ["C:\\Users\\x\\AppData\\Local\\Temp"],
  "rootTemplates": ["%TEMP%"],
  "scan": null
}
```

`scan`（扫描后填充，info 类别只填 bytes/files）：

```json
{
  "bytes": 123456,
  "files": 42,
  "skipped": 3,
  "denied": 0,
  "truncated": false,
  "sizeOnly": false,
  "items": [{ "path": "C:\\...\\a.tmp", "bytes": 1024, "mtime": 1730000000000 }],
  "notes": ["..."],
  "errors": [{ "path": "C:\\...", "reason": "EPERM" }]
}
```

`items` 每个类别最多 200 条（按 bytes 降序）；`bytes`/`files` 是**全量统计**。

### 4.2 `ScanResult`

```json
{
  "scanId": "scan-1730000000000-ab12",
  "planToken": "sha256-hex",
  "startedAt": 0, "finishedAt": 0, "durationMs": 0,
  "minAgeDays": 7,
  "categories": [ { "...CategoryMeta": true, "scan": {} } ],
  "totals": {
    "bytes": 0, "files": 0,
    "safeBytes": 0, "reviewBytes": 0, "infoBytes": 0,
    "byGroup": { "temp": 0, "browser": 0 }
  },
  "warnings": [{ "code": "browser-running", "text": "Edge 正在运行，正在使用的缓存文件会被跳过。", "level": "warn|info" }],
  "protected": { "count": 0, "samples": [{ "path": "...", "reason": "..." }] }
}
```

`planToken = sha256(canonical(scanId + categories[].id + categories[].scan.bytes + totals.bytes))`（具体实现由 host 决定，只要稳定即可；**不对外暴露算法要求**）。

### 4.3 `State`（GET `api/disk-cleaner.state`）

```json
{
  "ok": true,
  "version": "1.0.0",
  "platform": "win32",
  "isWindows": true,
  "now": 0,
  "config": { "...见 4.7": true },
  "volumes": [{ "mount": "C:", "label": "系统", "totalBytes": 0, "freeBytes": 0, "usedPct": 0 }],
  "health": { "score": 82, "grade": "良好", "freePct": 12.3, "junkBytes": 0, "junkPct": 0, "tips": [{ "code": "low-space", "text": "C 盘剩余不足 15%。", "level": "warn|info|good" }] },
  "job": null,
  "scan": null,
  "categories": [ { "...CategoryMeta": true } ],
  "history": [ { "...4.5": true } ],
  "quarantine": { "dir": "C:\\...", "bytes": 0, "files": 0, "batches": [{ "batchId": "...", "at": 0, "bytes": 0, "files": 0, "mode": "quarantine", "categoryIds": [], "restoredAt": null }] },
  "bigfiles": null,
  "duplicates": null,
  "scanAgeMs": null,
  "apps": { "edge": false, "chrome": false, "explorer": true, "code": false },
  "notices": ["..."]
}
```

`job`：

```json
{
  "id": "job-...", "kind": "scan|clean|bigfiles|duplicates|spacemap|purge|undo",
  "status": "running|done|error|cancelled",
  "startedAt": 0, "finishedAt": null,
  "progress": { "phase": "walk|hash|stage|done", "done": 0, "total": 0, "bytes": 0, "current": "", "categoryId": "" },
  "result": null | { ... },
  "error": null | { "code": "string", "message": "string" }
}
```

### 4.4 大文件 / 重复 / 空间地图结果

```json
// bigfiles
{ "id": "...", "startedAt": 0, "finishedAt": 0, "durationMs": 0, "roots": ["C:\\Users\\x\\Downloads"], "minBytes": 209715200,
  "files": [{ "path": "...", "bytes": 0, "mtime": 0, "ext": ".zip", "kind": "installer|video|archive|image|document|backup|database|cache|other", "drive": "C:" }],
  "totalBytes": 0, "truncated": false, "denied": [{ "path": "...", "reason": "..." }] }

// duplicates
{ "id": "...", "roots": [], "minBytes": 0, "scannedFiles": 0,
  "groups": [{ "hash": "sha1-hex", "size": 0, "wastedBytes": 0, "files": [{ "path": "...", "bytes": 0, "mtime": 0 }] }],
  "totalWastedBytes": 0, "durationMs": 0, "truncated": false }

// spacemap
{ "id": "...", "root": "C:\\Users\\x", "entries": [{ "name": "AppData", "path": "...", "bytes": 0, "files": 0, "depth": 1 }], "totalBytes": 0, "durationMs": 0, "partial": false }
```

### 4.5 `HistoryEntry`

```json
{ "at": 0, "event": "batch|undo|purge", "batchId": "...", "mode": "quarantine|recycle|delete",
  "categoryIds": [], "trigger": "ui|tool", "bytes": 0, "files": 0, "failed": 0, "notes": [],
  "restored": { "restored": 0, "failed": 0 }, "purged": { "bytes": 0, "batches": 0 } }
```

### 4.6 `State` 里的 `scan` 允许是上次扫描结果；重启后可从 `state.json` 读最后一次 `scanSummary`（可选，不强制）。

### 4.7 Config（带默认值）

```json
{
  "minAgeDays": 7,
  "mode": "quarantine",
  "quarantineRetentionDays": 14,
  "disabledCategories": [],
  "protectedPaths": [],
  "extraCachePaths": [],
  "allowPermanentDelete": false,
  "allowUserFileDeletion": false,
  "allowHuge": false,
  "bigFileMinMB": 200,
  "maxBatchFiles": 50000,
  "maxBatchBytes": 21474836480
}
```

## 5. `engine.js`（engine-dev）

纯 Node，无 DSH 依赖，只 `import` node 内置模块与 `./policy.js`。

```js
export function resolveEnv(overrides)         // -> { TEMP, TMP, LOCALAPPDATA, APPDATA, USERPROFILE, PROGRAMDATA, SystemRoot, DSH_HOME, ... } 全部 path.resolve
export function listCategories(env, config)   // -> CategoryMeta[]（含 rootTemplates、roots；不扫描）
export async function scanCategories({ categoryIds, minAgeDays, env, config, signal, onProgress })
   // -> { categories: CategoryMeta[]（含 scan）, totals: {...}, warnings: [...], protected: {...} }
export async function scanBigFiles({ roots, minBytes, limit, env, signal, onProgress })
   // -> bigfiles 结果（不含 id）
export async function findDuplicates({ roots, minBytes, limit, env, signal, onProgress })
   // -> duplicates 结果（不含 id）
export async function spaceMap({ root, maxDepth = 2, budgetMs = 6000, env, signal, onProgress })
   // -> spacemap 结果（不含 id）
export async function listVolumes()           // -> [{ mount, label, totalBytes, freeBytes, usedPct }]
export function defaultBigFileRoots(env)      // -> string[]（存在的常见目录：Downloads/Documents/Desktop/Videos/Pictures + 每个盘根下的非系统目录？保守只给用户目录）
```

要求：

- `scanCategories` 必须逐文件调用 `policy.assessFile`，被拒绝的计入 `denied` 并提供 `protected.samples`（最多 10 条）。
- `onProgress({ phase, done, total, bytes, current, categoryId })` 节流（≥120ms 一次），`signal.aborted` 时尽快返回（抛 `Error('cancelled')` 或 `{ cancelled: true }`，host 兼容两种）。
- 读取目录用 `fs.promises.readdir({ withFileTypes: true })`，**跳过 `dirent.isSymbolicLink()` 的条目**（Windows junction 也按 symlink 处理）；遇到 `EPERM/EACCES` 记 error 继续。
- 不要用递归函数拍平超深目录导致栈溢出：用显式栈（迭代 DFS），默认深度上限 24。
- 类别 `roots` 里的通配符 `*` 用「逐段 readdir + 只保留目录」展开（如 `User Data\*\Cache`）。
- `downloads-installers` 只收扩展名 `.exe .msi .msix .zip .7z .rar .iso .dmg .pkg` 且年龄 ≥ 30 天。
- `risk:'info'` 类别 `sizeOnly: true`：只统计 bytes/files，不收集 items；单个 info 类别扫描预算 6 秒，超时标 `notes.push('扫描超时，数值为部分统计')`。
- 保持幂等可测：所有目录来自 `env`，测试可用临时 fixture 目录作为 `TEMP/LOCALAPPDATA/...`。
- `listVolumes` 用 `fs.promises.statfs`；取 label 尽量用 `wmic`/PowerShell 可选（失败就空字符串），不要因此失败。

类别清单（必须逐条实现，id 不得改）：

| id | title | group | risk | action | minAge | roots（模板，`%VAR%` 由 env 展开） |
| --- | --- | --- | --- | --- | --- | --- |
| user-temp | 用户临时文件 | temp | safe | clean | 7 | `%TEMP%`（若 `%TMP%` 不同且存在则并列）；排除 `dsh-spill-*` 目录 |
| dsh-spill | 会话临时转储 | temp | safe | clean | 3 | `%TEMP%\dsh-spill-*` |
| windows-temp | 系统临时文件 | temp | safe | clean | 7 | `%SystemRoot%\Temp` |
| crash-dumps | 崩溃转储 | temp | safe | clean | 1 | `%LOCALAPPDATA%\CrashDumps` |
| wer-reports | Windows 错误报告 | temp | safe | clean | 7 | `%LOCALAPPDATA%\Microsoft\Windows\WER`, `%PROGRAMDATA%\Microsoft\Windows\WER` |
| thumbnails | 缩略图与图标缓存 | system | safe | clean | 7 | `%LOCALAPPDATA%\Microsoft\Windows\Explorer\thumbcache_*.db`, `iconcache_*.db` |
| edge-cache | Edge 浏览器缓存 | browser | safe | clean | 3 | `%LOCALAPPDATA%\Microsoft\Edge\User Data\*\{Cache,Code Cache,GPUCache,ShaderCache,GrShaderCache,DawnCache,DawnGraphiteCache,DawnWebGPUCache}` |
| chrome-cache | Chrome 浏览器缓存 | browser | safe | clean | 3 | 同上，`%LOCALAPPDATA%\Google\Chrome\User Data\*` |
| firefox-cache | Firefox 浏览器缓存 | browser | safe | clean | 3 | `%LOCALAPPDATA%\Mozilla\Firefox\Profiles\*\cache2` |
| gpu-cache | 显卡着色器缓存 | gpu | safe | clean | 7 | `%LOCALAPPDATA%\D3DSCache`, `%LOCALAPPDATA%\NVIDIA\DXCache`, `%LOCALAPPDATA%\NVIDIA\GLCache`, `%LOCALAPPDATA%\AMD\DxCache`, `%LOCALAPPDATA%\AMD\DxcCache`, `%LOCALAPPDATA%\AMD\VkCache`, `%LOCALAPPDATA%\Intel\ShaderCache` |
| npm-cache | npm 缓存 | dev | safe | clean | 30 | `%LOCALAPPDATA%\npm-cache\_cacache` |
| pip-cache | pip 缓存 | dev | safe | clean | 30 | `%LOCALAPPDATA%\pip\Cache` |
| yarn-cache | Yarn 缓存 | dev | safe | clean | 30 | `%LOCALAPPDATA%\Yarn\Cache` |
| pnpm-store | pnpm 内容仓库 | dev | review | clean | 60 | `%LOCALAPPDATA%\pnpm\store` |
| vscode-cache | VS Code 缓存 | dev | safe | clean | 7 | `%APPDATA%\Code\{Cache,CachedData,CachedExtensionVSIXs,GPUCache,logs,Crashpad}` |
| cursor-cache | Cursor 缓存 | dev | safe | clean | 7 | `%APPDATA%\Cursor\{Cache,CachedData,CachedExtensionVSIXs,GPUCache,logs,Crashpad}` |
| windows-logs | Windows 日志 | system | review | clean | 14 | `%SystemRoot%\Logs` |
| update-download | 更新下载缓存 | system | review | clean | 14 | `%SystemRoot%\SoftwareDistribution\Download` |
| prefetch | 预读文件 | system | review | clean | 30 | `%SystemRoot%\Prefetch` |
| minidumps | 内核小转储 | system | review | clean | 30 | `%SystemRoot%\Minidump` |
| downloads-installers | 下载目录里的旧安装包 | app | review | clean | 30 | `%USERPROFILE%\Downloads`（扩展名过滤，见上） |
| recyclebin | 回收站 | info | info | info | - | `C:\$Recycle.Bin`（所有盘符） |
| windows-old | 旧系统备份 | info | info | info | - | `C:\Windows.old` |
| hiberfil | 休眠文件 | info | info | info | - | `C:\hiberfil.sys` |
| pagefile | 虚拟内存文件 | info | info | info | - | `C:\pagefile.sys`, `C:\swapfile.sys` |
| wechat-files | 微信文件目录 | app | info | info | - | `%USERPROFILE%\Documents\WeChat Files`, `%APPDATA%\Tencent\WeChat` |
| qq-files | QQ 文件目录 | app | info | info | - | `%USERPROFILE%\Documents\Tencent Files` |
| dingtalk-cache | 钉钉缓存 | app | info | info | - | `%APPDATA%\DingTalk` |

## 6. `policy.js`（engine-dev）

```js
export function normalizePath(p)                     // path.resolve + 去尾分隔符
export function isPathInside(parent, child)          // 大小写不敏感，按路径段
export function isProtectedPath(absPath, env, config) // -> { protected: boolean, reason: string }
export async function assessFile(absPath, category, { env, config, minAgeDays })
   // -> { ok: true, size, mtime } | { ok: false, reason, code }
export async function assertSafeRoot(absRoot, category, { env, config })
   // -> { ok: true } | { ok: false, reason }
export function sanitizeRoots(rawRoots, env, config)  // 大文件/重复扫描用：只允许已存在的绝对目录；拒绝系统关键目录
export function isReparsePoint(stat)                  // stat.isSymbolicLink() 等
export function ageDays(mtimeMs, now)
export function allowedExtensionsFor(category)
```

`assessFile` 的判定顺序（第一个命中即返回拒绝）：非绝对路径 → 非 Windows 盘符路径 → 含 `..` / 空 → 在保护清单内 → 不在类别 roots 内 → 是重解析点（`lstat`）→ 目录（类别只能删文件）→ 年龄不足 → 文件过大且未 allowHuge。错误码用稳定英文：`relative-path`, `bad-path`, `protected`, `outside-category`, `reparse-point`, `directory`, `too-young`, `too-large`, `stat-failed`。

## 7. `store.js`（host-dev）

```js
export function paths()                              // { stateDir, quarantineDir, journalFile, configFile }
export async function ensureDirs()
export async function readConfig(defaults)           // 合并 defaults + 文件内容
export async function writeConfig(config)
export async function appendJournal(entry)           // 追加一行 JSON
export async function readJournal({ limit, batchId })
export async function listBatches()                  // 扫描隔离区目录 + manifest，按时间倒序
export async function createBatch({ mode, trigger, categoryIds })
export async function stageFile(batchCtx, record)     // record = { originalPath, bytes, mtime, categoryId }
export async function finalizeBatch(batchCtx, extra) // 写 manifest.json，统计成功/失败
export async function restoreBatch(batchId)          // -> { ok, restored, failed, details }
export async function purgeBatches({ all, olderThanDays, batchIds }) // -> { purgedBatches, purgedBytes }
export async function quarantineStats()
export async function dropBatch(batchId)             // 撤销/清空后删目录
```

隔离区布局：`QUARANTINE_DIR\<batchId>\files\<C>\<原相对路径>`（盘符 `:` 去掉），`manifest.json` 记录
`{ batchId, at, mode, trigger, categoryIds, entries: [{ originalPath, storedPath, bytes, mtime, categoryId }], stats }`。

`stageFile`：
- 同卷（源与隔离区同卷）→ `fs.rename`；跨卷 → `copyFile` → 校验大小 → `unlink` 源。
- 失败（EPERM/EBUSY/ENOENT…）返回 `{ ok:false, reason }`，不抛整批。
- 保留 mtime（`utimes`）。

`restoreBatch`：逐条反向恢复；原路径已存在 → 改成 `<name>.restored-<timestamp><ext>` 不覆盖；成功后删 batch 目录并写 journal。任何失败都要在 `details` 可见。

`purgeBatches`：永久删除隔离区文件（`fs.rm(dir, {recursive:true, force:true})`），写 journal。

## 8. `index.js`（host-dev）

`export const inject = ['connection', 'tools']`；`export function apply(ctx, config)`。响应工具函数：

```js
jsonResponse(status, payload)      // 与 dsh-win-pulse 相同（Response + content-type json + no-store）
errorResponse(error, code)         // 500 { ok:false, error, message }
readJson(request)                  // 空体 => {}
readQuery(request)                 // 从 request.url 解析 query，返回普通对象
```

路由（全部注册在 `ctx.connection.fetch.register({ path: '/api/disk-cleaner.<name>', methods, requestBody: 'buffered', fetch })`，用 `ctx.effect(...)` 收集）：

| 路由 | 方法 | 请求 | 响应 |
| --- | --- | --- | --- |
| `api/disk-cleaner.state` | GET | - | `State` |
| `api/disk-cleaner.health` | GET | - | `{ ok, version, platform, stateDir, quarantineDir, categories: n, lastScanAgeMs, runningJob }` |
| `api/disk-cleaner.history` | GET | `?limit=50&batchId=` | `{ ok, entries: HistoryEntry[] }` |
| `api/disk-cleaner.scan` | POST | `{ categoryIds?, minAgeDays? }` | `{ ok, jobId }`（异步） |
| `api/disk-cleaner.clean` | POST | `{ planToken, categoryIds, mode?, confirm, allowPermanent?, allowHuge? }` | `{ ok, jobId }` |
| `api/disk-cleaner.cancel` | POST | `{}` | `{ ok, cancelled }` |
| `api/disk-cleaner.undo` | POST | `{ batchId }` | `{ ok, result }`（快，可同步） |
| `api/disk-cleaner.purge` | POST | `{ all?, olderThanDays?, batchIds? }` | `{ ok, result }` |
| `api/disk-cleaner.quarantine-paths` | POST | `{ paths:[], confirm:true }` | `{ ok, jobId }`（异步；手动隔离，逐路径过 policy 的手动模式） |
| `api/disk-cleaner.bigfiles` | POST | `{ roots?, minMb? }` | `{ ok, jobId }` |
| `api/disk-cleaner.duplicates` | POST | `{ roots?, minMb? }` | `{ ok, jobId }` |
| `api/disk-cleaner.spacemap` | POST | `{ root? }` | `{ ok, jobId }` |
| `api/disk-cleaner.reveal` | POST | `{ path }` | `{ ok }`（Explorer 定位；只允许上次扫描/大文件/隔离记录里出现过的路径） |
| `api/disk-cleaner.config` | POST | `{ patch:{...} }` | `{ ok, config }` |

所有非 ok 响应：`{ ok:false, error:'<code>', message:'<中文说明>' }`，HTTP 400（参数/权限）或 500（内部）。

异步 job 规则：
- 同一时刻只允许一个 job；已有 running → 返回 409 `{ ok:false, error:'busy' }`。
- `scan` job 完成后把结果放进内存 `lastScan` 与 state.scan，并**持久化摘要**到 `state.json`（可选）。
- `clean` job：
  1. 校验 `confirm === true`、`planToken` 与上次扫描匹配、`mode` 合法、`delete` 模式需 `config.allowPermanentDelete && allowPermanent`、类别必须 `action==='clean'`。
  2. **重新扫描**选定类别（同一 `minAgeDays`），逐文件 `assessFile` 复核。
  3. 按优先级 `quarantine → 回收站 → 永久删除` 执行；记录成功/失败/跳过/truncated。
  4. 写 journal（`event:'batch'`），更新 state，返回 result。
- `clean` result 形状：`{ batchId, mode, bytes, files, failed, skipped, truncated, quarantine: { restorable: bool }, durationMs, categoryBreakdown: [{categoryId, bytes, files}], errors: [{path, reason}] }`。
- `undo`：调用 store.restoreBatch，写 journal，刷新 state。
- `purge`：`all` 或 `olderThanDays` 或 `batchIds`；返回 `{ purgedBatches, purgedBytes }`。
- `scan` 结果需要 `planToken`，生成方式自定（`node:crypto` sha256，稳定即可）。
- `quarantine-paths`（手动隔离）：逐路径 `lstat` → 拒绝 reparse/目录/非绝对/保护清单（`allowUserFileDeletion=false` 时拒绝用户文档目录）→ 同一批 `mode:'quarantine'`；最多 200 条。
- `bigfiles`：`roots` 为空用 `engine.defaultBigFileRoots(env)`；`minMb` 默认 `config.bigFileMinMB`；结果存 state.bigfiles。
- `duplicates`：结果存 state.duplicates。
- `spacemap`：默认根 `%USERPROFILE%`；结果存 state.spacemap。
- 启动时：`ensureDirs()`、读 config、读最后一次 journal/scan 摘要；**不做任何自动清理**。
- `state` 需包含 `config`、`categories`（engine.listCategories）、`volumes`、`health`、`quarantine`、`history`（最近 30 条）、`apps`（`tasklist` 检测 msedge/chrome/explorer/Code，失败返回全 false）、`notices`。
- 工具（全部 `ctx.tools.register`，中文描述，`timeoutMs`：status 40s、scan 180s、clean 600s、undo 120s、history 30s、bigfiles 300s、duplicates 300s、purge 120s、rules 30s）：
  - `disk_status` 只读，文本含各卷剩余、可清理估算（若已有扫描）、隔离区占用、最近一次 job。
  - `disk_scan` 同步等待 job 完成（轮询内存状态，每 200ms，直到完成或超时），返回可读文本：按组的类别表 + 合计 + `planToken` + 下一步提示。
  - `disk_clean` **必须** `confirm === true`，否则抛错「需要 confirm:true 明确确认」；文本描述隔离/永久差异与撤销方法。默认 `mode` 取 config.mode。
  - `disk_undo` 无 batchId 时恢复最近一个可恢复批次。
  - `disk_history` 文本列出历史。
  - `disk_bigfiles` / `disk_duplicates` 同步等待 job；文本给 Top 20。
  - `disk_rules` 只读列出类别、安全规则、保护清单。
  - `disk_purge_quarantine` 需 `confirm:true`，否则抛错。
- 工具的 `output.render` 用 `[{ type:'text', text }]`。
- 所有工具在非 Windows 抛「磁盘清理仅支持 Windows」。
- Config schema：用与 `dsh-win-pulse` 相同的 `Type` 迷你 DSL + `~standard.validate`（可复制该模式），字段见 4.7，全部 Optional，`mode` 用 enum。
- 日志：`console.warn('[dsh-disk-cleaner] ...')`，不要往外抛未捕获异常。

## 9. `client.js`（client-dev）

形制与 `dsh-win-pulse/client.js` 完全一致：

```js
window.__ModuleLoader__.load({ id: '@ouyangqiusheng/dsh-disk-cleaner', factory(require) { ... } })
```

- `require('react')`，不要引任何其它包；`inject: ['slots','locale']`；`apply(ctx)` 注册：
  - `main` 槽（keyed，key `disk-cleaner`）→ 面板组件；
  - `sidebar.panellist` 槽（list，id `disk-cleaner`，order 42，label 走本地化）→ 图标组件（`size/active` props）。
  - `ctx.locale.register('diskCleaner', { zh, en })`，包在 `ctx.effect` 里；所有可见文字必须走字典。
- 主题只用 `--dsw-alias-*` token；不写全局 CSS 类；组件内 `<style>` 可以，但类名全部 `dsk-` 前缀。
- 请求：`window.__DSH_TRANSPORT__?.fetch ?? window.fetch`，路径 `api/disk-cleaner.<name>`，`credentials:'same-origin'`。
- 轮询：`job.status === 'running'` 时每 700ms `GET state`；`scanAgeMs` 等直接读 state。
- 页面结构（4 个页签）：
  1. **清理**：顶部卷容量条 + 健康分；「开始扫描」；类别卡片按 group 分组，每张显示标题/大小/文件数/风险徽章/勾选框/展开明细（前 200 条 path+size，点击可在资源管理器定位）；底部固定操作条：已选大小与项数、清理模式选择（隔离区/回收站/永久删除，永久需二次勾选）、「清理」按钮 → 确认弹层（必须列出：将移动/删除多少文件、多少字节、目标模式、不可恢复警告、被保护跳过数）→ 执行；执行后展示结果 + 「撤销」按钮。
  2. **分析**：大文件（选根目录：下载/桌面/文档/视频/图片/用户目录/自定义输入；最小 MB；扫描按钮；结果表，可勾选 → 移入隔离区）；重复文件（按组展示，默认不勾选，可单选文件移入隔离区）；空间地图（条形图，按目录大小降序，最多 30 条）。
  3. **历史**：批次列表（时间/模式/大小/文件数/类别/是否已撤销），可撤销、可清空隔离区（带确认）。
  4. **规则**：安全模型说明（S1-S9 摘要）、保护路径列表、类别清单（含 minAge 与风险）、隔离区保留策略。
- 状态处理：loading / error（可重试）/ 无扫描 / 扫描中（进度条 + 当前路径 + 取消按钮）/ 完成后。
- 不做 DOM 操作、不 portal、不写 `document.body`；确认弹层用 `position: fixed` 的组件内遮罩即可（面板在 main 槽内，不要用 portal）。
- 空状态、加载态、禁用态、键盘 Escape 关闭弹层都要有；按钮 disabled 时给出原因 tooltip（`title`）。
- 代码保持单文件、无构建；`node --check client.js` 必须通过。

## 10. 验收

- `node --check` 全部 JS 通过。
- `node --test test/` 通过（engine-dev 负责；至少覆盖：年龄、保护路径、白名单外、reparse point、通配符展开、扫描统计）。
- 在 Windows 真机上实际扫描不崩、不误删（lead 用真实机器验证）。
- 面板在 DSH Web GUI 里可见可用（lead 用 Edge 验证）。
- 清理默认隔离、可撤销（lead 端到端验证）。

## 11. 实现后的补充约定（与初版契约的差异，均已落地）

- 新增条件类别 `extra-cache`：`config.extraCachePaths` 非空时由 `engine.listCategories` 追加，`group='dev'`、`risk='review'`、默认不勾，最小年龄取 `config.minAgeDays`；只收纳真实存在、非重解析点、非系统关键的绝对目录。
- `recycle` 模式新增**探针闸门**：执行前写 5 字节探针文件走一遍 `SHFileOperation(FOF_ALLOWUNDO)`，再查它是否真的出现在回收站；查不到（回收站被 `NukeOnDelete` 等策略关闭）就整批拒绝且不动任何文件，绝不降级为永久删除。`RECYCLE_SCRIPT` 因此改用 `SHFileOperation` 而非 `Microsoft.VisualBasic`，全程无确认框/错误弹窗。
- 手动隔离 job 的 `kind` 由 `clean` 修正为 `manual`，面板据此单独提示真实结果，不触发普通清理的结果条与类别重扫。
- `state` 额外提供 `userProfile`（供分析页推导常见目录），`state.recycle` 不主动探测（避免每次轮询启动 PowerShell）。
- 清理/撤销完成后客户端执行**全量重扫**（`rescan([])`）：Host 的 `runtime.lastScan` 是整体替换，局部重扫会让其余类别卡片消失。
- 清理「未纳入」计数口径：全局 = `engine.protected.count + Σskipped`（`protected.count` 已含 `Σdenied`，不得再加）；确认弹层 = 所选类别的 `Σskipped + Σdenied`。
- `history.state.purged` 只对 `mode='quarantine'` 且隔离区已无该批次时显示。
- v1.1 追加 26 个应用数据类别（`appcache` 15 / `legacy` 8 / `appdata` 3），全部 `risk=review`、默认不勾：
  `wechat-log`、`wechat-chat-files`、`dingtalk-logs`、`dingtalk-cef-cache`、`dingtalk-upgrade-cache`、`cloudmusic-cache`、`traecn-cache`、`trae-cache`、`qoder-app-cache`、`codebuddy-cache`、`codearts-cache`、`jetbrains-cache`、`oconnect-cache`、`flash-tool-logs`、`windows-update-logs`、`vscode-old-versions`、`qoder-old-versions`、`githubdesktop-old-versions`、`xmind-update-packages`、`greencore-update-package`、`app-updater-installers`、`nvidia-ota-packages`、`intel-shader-cache`、`idm-temp-downloads`、`wps-addons-cache`、`trae-solo-vm`。
- 类别定义新增字段：`forbidExtensions`（文件名后缀黑名单，扫描与执行双层跳过）、`rootsFn(env)`（动态根目录，用于旧版本目录，只保留当前/最新版本）。
- policy 扩展：`%PROGRAMDATA%` 白名单新增 `NVIDIA Corporation\NVIDIA App\UpdateFramework\ota-artifacts`、`Intel\IGSDS\PrebuiltShaderBinaries`、`SP_FT_Logs`、`SP_FT_V6_Logs`、`USOShared\Logs`；用户 Documents 仅对 `wechat-chat-files` 开放 `xwechat_files\<账号>\cache|temp|msg`，`db_storage`、`all_users`、`backup` 与 `.db/.db-wal/.db-shm` 硬性拒绝。
- v1.2 通用自动发现：`config.discoverApps !== false` 时，`engine.listCategories` 追加 `auto-*` 动态类别（appcache/legacy/appdata 三组，均为 review、默认不勾）。发现规则只读 AppData 下目录名：缓存日志名 token、Programs 下多版本目录（保留最高/最新）、updater/update/installer 目录里的安装包、dwnl/download/addons/vm/sandbox 大件目录；与显式类别按 roots 去重；大件与缓存类带 forbidExtensions；installer/package cache/backup 明确跳过。客户端只展示 ≥5MB 的自动项，且「勾选所有需确认项」对自动项同样应用 5MB 阈值。
- `store.stageFile` 一律「复制 → 校验大小 → 删源」，不再同卷 `rename`：实测 Windows 上 rename 对内存映射/被占用文件也会成功，会把在用临时文件搬进隔离区且之后删不掉。删源失败回滚副本并返回 `in-use:<code>`。
- `store.purgeBatches` 逐文件容错删除：返回 `failedBatches` / `details[].remaining`；失败时仍写 journal（`failed` 计数）。缺 manifest 的残留批次按真实目录统计 bytes/files 并可被清空。Host 在清理任务运行时拒绝 purge/undo（409 busy），并对失败文件用 Windows Restart Manager 反查持锁进程，附在 `details[].holders`。

## 12. 风格

- 注释与说明用中文，代码标识符英文；错误消息中文。
- 不要 `TODO` 占位；未实现就明确说不可能并返回结构化错误。
- 不要用第三方依赖；不要写 `package.json` 以外的依赖声明。
- 不要吞掉真正需要用户知道的错误：state.notices / result.errors 要展示。