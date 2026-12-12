/**
 * i18n.js — 磁盘清理插件的宿主侧文案（类别名 / 说明 / 提示）。
 *
 * 面板 UI 的字典在 client.js；本文件只负责 Host 产出的文本：
 *   - 类别 title / reason / detail（列表与详情里显示）
 *   - 扫描提示与警告
 *   - 安全策略的拒绝原因（受保护路径样本）
 *
 * 语言来源：config.language（auto | zh | en）> 环境变量 DSHDC_LANG > 系统 UI 语言。
 * 没有英文翻译时回退中文，绝不返回空串。
 */

const STATIC_EN = {
  'user-temp': ['User temp files', 'Expired files, installer leftovers and extraction debris in your temp folder.', 'Deleting them does not affect installed programs; in-use files are skipped and the system rebuilds the folder as needed.'],
  'dsh-spill': ['Session spill files', 'Temporary spill directory DSH uses to relay large tool output.', 'Running sessions may lose temporary output; spill files of finished sessions are safe to clean.'],
  'windows-temp': ['System temp files', 'Expired files in the Windows temp directory (%SystemRoot%\\Temp).', 'Cleaning needs administrator rights; files in use are skipped and the system recreates the folder.'],
  'crash-dumps': ['Crash dumps', 'Dumps left behind after a program crash, usually large and only useful for diagnosis.', 'Deleted dumps can no longer be analysed; installed programs are unaffected.'],
  'wer-reports': ['Windows Error Reporting', 'Queued and archived Windows Error Reporting data.', 'System operation is unaffected; only historical error reports are lost. The ProgramData part needs administrator rights.'],
  thumbnails: ['Thumbnail and icon cache', 'Explorer thumbnail and icon cache database.', 'Thumbnails are regenerated the next time a folder is opened, which may be briefly slower; original images are untouched.'],
  'edge-cache': ['Edge cache', 'Page, shader and code caches for every Microsoft Edge profile.', 'First page loads are slightly slower afterwards; sign-in state, favourites and history live in other files.'],
  'chrome-cache': ['Chrome cache', 'Page, shader and code caches for every Google Chrome profile.', 'First page loads are slightly slower afterwards; sign-in state, favourites and history are unaffected.'],
  'firefox-cache': ['Firefox cache', 'cache2 web cache for every Firefox profile.', 'First page loads are slightly slower afterwards; sign-in state and bookmarks are unaffected.'],
  'gpu-cache': ['GPU shader cache', 'Shader caches compiled by NVIDIA / AMD / Intel drivers and Direct3D.', 'Games and graphics programs recompile shaders on the next run, which may stutter once.'],
  'npm-cache': ['npm cache', "npm's content-addressable cache (_cacache).", 'Reinstalling dependencies downloads them again; node_modules and global packages are not touched.'],
  'pip-cache': ['pip cache', 'Cached wheels and sdists downloaded by pip.', 'Reinstalling Python packages downloads them again; installed packages are unaffected.'],
  'yarn-cache': ['Yarn cache', 'Package cache used by Yarn.', 'Reinstalling dependencies downloads them again; installed dependencies are unaffected.'],
  'pnpm-store': ['pnpm content store', "pnpm's global content-addressable store, often several GB.", 'Every pnpm project has to fetch dependencies again; keep it if you still use pnpm.'],
  'vscode-cache': ['VS Code cache', 'Caches, GPU cache, logs and crash dumps of VS Code.', 'The first start is slightly slower; settings, extensions and workspace history live elsewhere.'],
  'cursor-cache': ['Cursor cache', 'Caches, GPU cache, logs and crash dumps of the Cursor editor.', 'The first start is slightly slower; settings and extensions live elsewhere.'],
  'windows-logs': ['Windows logs', 'Historical logs under %SystemRoot%\\Logs.', 'Historical diagnostic logs are lost; current logs and system operation are unaffected. Needs administrator rights.'],
  'update-download': ['Update download cache', 'Windows Update packages that were already installed.', 'Installed updates are unaffected; a rollback would download them again. Needs administrator rights.'],
  prefetch: ['Prefetch data', 'Windows Prefetch files that speed up common program starts.', 'Common programs may start slightly slower once while the system rebuilds them. Needs administrator rights.'],
  minidumps: ['Kernel minidumps', 'Kernel minidumps written on a blue screen.', 'Historical blue screens can no longer be analysed; system operation is unaffected. Needs administrator rights.'],
  'downloads-installers': ['Old installers in Downloads', 'Installers and archives sitting in Downloads for more than 30 days.', 'Installers are usually no longer needed; reinstalling requires another download. Only .exe/.msi/.msix/.zip/.7z/.rar/.iso/.dmg/.pkg are matched.'],
  recyclebin: ['Recycle Bin', 'Space used by the Recycle Bin on every drive, including leftovers.', 'Only the size is reported and nothing is ever cleaned automatically; empty the bin in Explorer.'],
  'windows-old': ['Previous Windows installation', 'The Windows.old backup kept after upgrading Windows.', 'Only the size is reported and nothing is cleaned automatically; remove it from Settings → System → Storage.'],
  hiberfil: ['Hibernation file', 'hiberfil.sys, usually about the size of installed memory.', 'Only the size is reported; disabling hibernation (powercfg /h off) is your decision, the plugin never deletes it.'],
  pagefile: ['Page and swap files', 'System page and swap files (pagefile.sys / swapfile.sys).', 'Only the size is reported; these files are in use and never cleaned.'],
  'wechat-files': ['WeChat files', 'Files and chat caches received by WeChat, which may contain important material.', 'Only the size is reported and nothing is cleaned automatically; manage chat files inside WeChat.'],
  'qq-files': ['QQ files', 'Files received by QQ, which may contain important material.', 'Only the size is reported and nothing is cleaned automatically; manage files inside QQ.'],
  'dingtalk-cache': ['DingTalk cache', 'Cache and chat attachment directories of the DingTalk client.', 'Only the size is reported and nothing is cleaned automatically; clear caches inside DingTalk.'],
  'wechat-log': ['WeChat 4.x logs', 'Daily .xlog runtime logs written by WeChat 4.x.', 'Logs are diagnostic only and chat history is unaffected; a running WeChat may hold the current log, which is skipped.'],
  'wechat-chat-files': ['WeChat chat files and cache', 'cache/temp/msg under a WeChat 4.x account directory (received images, files and videos).', 'Only caches and message attachments are cleaned, never db_storage or all_users; images and files in past chats will no longer open.'],
  'dingtalk-logs': ['DingTalk logs and crash dumps', 'gaea/Main logs, holmes logs and local crash dumps of DingTalk.', 'Logs are safe to clean; a running DingTalk locks the current files, which are skipped.'],
  'dingtalk-cef-cache': ['DingTalk CEF cache', 'CEF caches used by DingTalk and DingTalk Live (Service Worker, Cache, Code Cache, GPUCache).', 'Pure cache that is rebuilt on demand; chat databases and local storage are untouched. Cleanest with DingTalk closed.'],
  'dingtalk-upgrade-cache': ['DingTalk upgrade packages', 'Upgrade packages and old versions downloaded by the DingTalk document-sync component.', 'They are downloaded again when needed; installed features are unaffected.'],
  'cloudmusic-cache': ['NetEase CloudMusic cache and logs', 'Cache/Temp and runtime logs of NetEase CloudMusic, excluding the Library database.', 'Caches are rebuilt on demand; the music library and download management data are out of scope.'],
  'traecn-cache': ['Trae CN cache and logs', 'logs / CachedData / Cache of Trae CN.', 'Only caches and logs are cleaned; user settings, workspaces and session data are untouched.'],
  'trae-cache': ['Trae cache and logs', 'logs / CachedData / Cache / GPUCache of Trae.', 'Only caches and logs are cleaned; user settings and session data are untouched.'],
  'qoder-app-cache': ['Qoder cache and logs', 'Cache / logs / Code Cache / GPUCache of the Qoder desktop app.', 'Only caches and logs are cleaned; user settings and workspaces are untouched.'],
  'codebuddy-cache': ['CodeBuddy cache and crash reports', 'CrashReport / logs / CachedData / Cache of CodeBuddy.', 'Crash reports and logs are diagnostic only; extensions and user settings are untouched.'],
  'codearts-cache': ['CodeArts Agent cache', 'Crashpad / CachedData / Cache of CodeArts Agent.', 'Only caches and crash dumps are cleaned; WebStorage and user data are untouched.'],
  'jetbrains-cache': ['JetBrains IDE caches and indexes', 'caches / index / log / jcef_cache of JetBrains IDEs such as PyCharm.', 'Cleanest with the IDE closed; indexes are rebuilt on the next start, which is slower once. Plugins and settings are untouched.'],
  'oconnect-cache': ['OPPO Connect cache and logs', 'Cache / GPUCache and devicespace temp files of O+Connect, excluding pantaconnect device data.', 'Only caches and temp files are cleaned; device connection data and device space content are untouched.'],
  'flash-tool-logs': ['Flashing tool logs and dumps', 'SP_FT_Logs / SP_FT_V6_Logs dumps of Smart Phone Flash Tool.', 'Diagnostic only; deleting needs administrator rights.'],
  'windows-update-logs': ['Windows Update orchestrator logs', 'Update orchestrator .etl logs under USOShared\\Logs.', 'The update service locks files while running and locked files are skipped. Needs administrator rights.'],
  'vscode-old-versions': ['VS Code old versions', 'Old version folders left in Programs\\Microsoft VS Code after an update.', 'Keeps the version named by updating_version and the newest folder, cleaning the rest; the current version still starts but can no longer roll back.'],
  'qoder-old-versions': ['Qoder old versions', 'Old version folders under .qoder-versions in the Qoder update cache.', 'Keeps the highest semantic version and removes the rest; the current version is unaffected.'],
  'githubdesktop-old-versions': ['GitHub Desktop old versions', 'app-x.y.z folders under GitHubDesktop.', 'Keeps the highest version; removing older folders does not affect the current client.'],
  'xmind-update-packages': ['Xmind old installers', 'Old installer executables downloaded by the Xmind Electron updater.', 'Updater download cache; it is downloaded again when needed.'],
  'greencore-update-package': ['GreenCore update packages', 'chrome.7z update packages inside GreenCore7z version folders.', 'Already-extracted update packages that are downloaded again on demand; greencore.dll is untouched.'],
  'app-updater-installers': ['App updater installers', 'installer.exe downloaded by desktop app updaters (GenieBuddy, Qoder and similar).', 'Downloaded update installers; the next update downloads them again.'],
  'nvidia-ota-packages': ['NVIDIA driver OTA packages', 'Driver OTA packages downloaded by the NVIDIA App UpdateFramework.', 'After the driver is installed the package is only used for rollback or reinstall; deleting it frees space but loses one-click rollback. Needs administrator rights.'],
  'intel-shader-cache': ['Intel precompiled shaders', 'PrebuiltShaderBinaries cache of Intel IGSDS.', 'Rebuilt on demand; the graphics driver service may hold files, which are skipped. Needs administrator rights.'],
  'idm-temp-downloads': ['IDM temporary downloads', 'DwnlData of IDM (unfinished downloads and browser-captured intermediate files).', 'Unfinished downloads in IDM must be restarted; clear it when the queue is empty.'],
  'wps-addons-cache': ['WPS add-on cache', 'Online add-ons and add-on data downloaded by WPS (addons\\pool, addons\\data).', 'Some online features download again when used; if a feature misbehaves, repair or reinstall WPS.'],
  'trae-solo-vm': ['TRAE SOLO agent sandboxes', 'ModularData\\ai-agent\\vm sandbox data of TRAE SOLO.', 'Historical agent sandboxes and runtimes are lost and rebuilt on next use; installed programs and account settings are unaffected.'],
  'extra-cache': ['Custom cache directories', 'Directories added through extraCachePaths.', 'Configured manually; the same per-file safety checks still apply.'],
}

const AUTO_TITLE_EN = [
  [/^(.+) 缓存与日志$/, '$1 caches and logs'],
  [/^(.+) 旧版本目录$/, '$1 old versions'],
  [/^(.+) 更新\/安装包$/, '$1 installers'],
  [/^(.+) 应用数据（需确认）$/, '$1 app data (review)'],
  [/^(.+) 更新包缓存$/, '$1 update packages'],
  [/^(.+) 大件数据$/, '$1 large data'],
  [/^(.+) 缓存$/, '$1 cache'],
]

const AUTO_REASON_EN = {
  appcache: (app) => ['Caches and logs of ' + app + ', discovered by folder name.', 'Rebuilt on demand; database files are always skipped.'],
  legacy: (app) => ['Old version folders of ' + app + ', discovered by folder name.', 'Keeps the newest version; older folders are removed.'],
  appdata: (app) => ['Large data folders of ' + app + ', discovered by folder name.', 'Selected only when you tick it; the app rebuilds what it needs.'],
}

const NOTICE_EN = {
  '目录层级超过上限，更深层未计入': 'Directory depth limit reached; deeper levels were not counted',
  '扫描超时，数值为部分统计': 'Scan timed out; numbers are partial',
  '根目录不可用（不存在、非目录、受保护或为重解析点）': 'Root unavailable (missing, not a directory, protected or a reparse point)',
}

const REASON_EN = {
  '空路径或非法路径': 'empty or invalid path',
  '卷根目录': 'volume root',
  'DSH 主目录（会话/技能/配置/附件）': 'DSH home (sessions, skills, config, attachments)',
  '用户主目录本身': 'user profile directory itself',
  '程序安装目录': 'program installation directory',
  'ProgramData 系统数据目录': 'ProgramData system data directory',
  '回收站目录': 'Recycle Bin directory',
  '系统卷信息目录': 'System Volume Information directory',
}

function normalizeLang(value) {
  const text = String(value || '').toLowerCase()
  if (text === 'zh' || text.startsWith('zh-')) return 'zh'
  if (text === 'en' || text.startsWith('en-')) return 'en'
  return ''
}

/** 解析语言：config.language > DSHDC_LANG > 系统 UI 语言 > zh。 */
export function resolveLanguage(config = {}) {
  const explicit = normalizeLang(config && config.language)
  if (explicit) return explicit
  const fromEnv = normalizeLang(process.env.DSHDC_LANG)
  if (fromEnv) return fromEnv
  try {
    return normalizeLang(new Intl.DateTimeFormat().resolvedOptions().locale) || 'zh'
  } catch {
    return 'zh'
  }
}

function autoEn(id, group, title) {
  for (const [re, replace] of AUTO_TITLE_EN) {
    if (!re.test(title)) continue
    const app = title.replace(re, replace)
    const [reason, detail] = (AUTO_REASON_EN[group] || ((name) => ['Discovered cache data of ' + name + '.', 'Rebuilt on demand.']))(app)
    return [app, reason, detail]
  }
  return null
}

/** 本地化一个类别；lang !== 'en' 时原样返回。 */
export function localizeCategory(category, lang) {
  if (!category || lang !== 'en') return category
  const id = String(category.id || '')
  const hit = STATIC_EN[id] || (id.startsWith('auto-') ? autoEn(id, category.group, category.title) : null)
  if (!hit) return category
  return { ...category, title: hit[0], reason: hit[1], detail: hit[2] }
}

/** 本地化一段提示（扫描告警、根目录拒绝原因等）。 */
export function localizeText(text, lang) {
  if (lang !== 'en' || typeof text !== 'string') return text
  for (const [zh, en] of Object.entries(NOTICE_EN)) {
    if (text.includes(zh)) return text.split(zh).join(en)
  }
  return text
}

/** 本地化安全策略的拒绝原因（受保护路径样本用）。 */
export function localizeReason(reason, lang) {
  if (lang !== 'en' || typeof reason !== 'string') return reason
  if (REASON_EN[reason]) return REASON_EN[reason]
  const userDir = /^用户 (.+) 目录$/.exec(reason)
  if (userDir) return 'user ' + userDir[1] + ' directory'
  const sysDir = /^系统目录 (.+)$/.exec(reason)
  if (sysDir) return 'system directory ' + sysDir[1]
  const vcs = /^版本库元数据目录 (.+)$/.exec(reason)
  if (vcs) return 'version-control metadata ' + vcs[1]
  const sysFile = /^系统关键文件 (.+)$/.exec(reason)
  if (sysFile) return 'critical system file ' + sysFile[1]
  const custom = /^自定义保护路径 (.+)$/.exec(reason)
  if (custom) return 'configured protected path ' + custom[1]
  const critical = /^系统关键目录 (.+)$/.exec(reason)
  if (critical) return 'critical system directory ' + critical[1]
  return reason
}
