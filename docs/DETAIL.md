![Disk Cleaner feature preview: a disk capacity bar, a whitelist shield, a quarantine tray and an undo arrow](preview.svg)

# Disk Cleaner

Open it from the DeepSeek Harness sidebar: **Disk Cleaner**. It does one thing — finds known caches, temporary files, logs and leftovers, lets you pick what to clean, and only then cleans. The default is not to delete: files are moved into a one-click undoable quarantine. Documents, the desktop, DSH sessions and system files are out of scope.

The capability and the usage flow are also readable in the plugin's `meta.description`; this page is the full inventory and the boundaries.

## Quick start

1. Sidebar → **Disk Cleaner** → **Clean** tab → **Start scan** (a scan only measures; it deletes nothing).
2. The scan reports `X total · N files`, split into `Safe to clean / Needs review / Info only`, then lists categories grouped as Temporary / Browser cache / GPU cache / Dev tools / System cache / App files / App caches & logs / Large app data / Old versions & updaters / Info only.
3. **Safe and cleanable** categories are pre-selected (15 of them). **Needs review** categories — including app caches, old versions and large app data — stay unchecked by default and must be checked first (click the checkbox **or the card title**) before Clean includes them; **Select all review items** does it in one click. **Info only** categories cannot be selected.
4. A scan is valid for **30 minutes**. Once it expires, a yellow banner appears and the main button turns into **Scan again**; click it to refresh (your checked categories are kept where possible), then press Clean.
4. At the bottom, choose the cleaning mode: **Move to quarantine** (default) / **Move to Recycle Bin** / **Delete permanently**.
5. Press **Clean** → the confirmation dialog (file count, bytes, mode, skipped items, plan token) → **Confirm cleaning**.
6. The result dialog shows the batch, file count, processed bytes, failures, skipped items and a per-category breakdown. Changed your mind? Press **Undo this batch**.

The panel has four tabs: `Clean` / `Analyze` / `History` / `Rules`.

- **Analyze**: `Large files` (**Scan large files**, top 20), `Duplicates` (**Find duplicates**, ordered by reclaimable bytes), `Space map` (**Build space map**, per-directory breakdown). Duplicate files can be selected and moved into quarantine.
- **History**: batch list, **Undo**, **Empty quarantine**, quarantine footprint and the retention period.
- **Rules**: safety-model summary, protected paths (including extra protected paths from config), the category list with risk and minimum age, quarantine policy (retention, global minimum age, batch caps, whether permanent deletion is allowed, whether manual user-file quarantine is allowed, whether huge files are allowed) and the quarantine directory.

## The three cleaning modes

| Mode | UI label | Reversible? | Preconditions |
| --- | --- | --- | --- |
| `quarantine` (default) | Move to quarantine | Yes — undo the whole batch from the plugin | none |
| `recycle` | Move to Recycle Bin | Restored through the Windows Recycle Bin; the plugin does not undo it | a working Recycle Bin; Host first probes with a 5-byte file and refuses the whole batch if recycling cannot be proven, never silently deleting permanently |
| `delete` | Delete permanently | **No** | config `allowPermanentDelete=true`, request `allowPermanent:true`, the `I understand it cannot be undone` checkbox, and the category must be `risk=safe` |

`delete` runs only when all three gates are satisfied. Otherwise the request is rejected (`permanent-denied`) and nothing is touched.

## Quarantine, undo and history

```
%DSH_HOME%\disk-cleaner\
  config.json                     configuration
  journal.ndjson                  append-only event log (batch / undo / purge)
  state.json                      summary of the last scan
  quarantine\<batchId>\
    manifest.json                 original path -> stored path map
    files\<drive>\<original relative path>
  tmp\                            PowerShell script and list files for recycle mode
```

- Batch ids look like `batch-1796803905523-b9ffae`; `manifest.json` records `originalPath / storedPath / bytes / mtime / categoryId` per entry.
- Staging always uses **copy → verify size → unlink source**, never a same-volume rename: on Windows a rename can succeed for a file another program still holds open, which would drag an in-use temp file into quarantine and then block purging it. If unlinking the source fails, the copy is rolled back, the original stays put, and the file is counted as "in use / skipped"; `mtime` is preserved.
- Emptying the quarantine deletes file by file: files held open or not permitted are kept and the **holding process is reported** (reverse lookup through the Windows Restart Manager, e.g. "OPPO 互联"), so one stuck file can never make the whole purge look like "0 batches emptied" or fail silently.
- Undo walks `manifest.json` backwards and restores to the recorded original path — it never guesses. If the original path is taken, the file is restored as `<name>.restored-<timestamp><ext>` instead of overwriting. Failures are listed per entry and stay in quarantine so they can be retried; a fully restored batch is deleted and journaled.
- Every clean, undo and purge appends to `journal.ndjson`; the History tab reads it.
- The quarantine keeps files for 14 days (`quarantineRetentionDays`) as a **reminder only**. The plugin never purges automatically — emptying it is a manual, irreversible action.

## Category list (54 categories: 28 built-in + 26 app-data)

`engine.js` defines 54 category ids. The default selection rule is `risk=safe && action=clean` — 15 safe categories are pre-selected, 32 review categories (including the 26 new app-data ones) are not, and 7 info-only categories are measured but can never be selected.

| id | Title | Group | Risk | Default | Min age | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| `user-temp` | User temp files | temp | safe | yes | 7 d | excludes `dsh-spill-*` |
| `dsh-spill` | Session spill files | temp | safe | yes | 3 d | DSH session scratch data |
| `windows-temp` | System temp files | temp | safe | yes | 7 d | needs admin |
| `crash-dumps` | Crash dumps | temp | safe | yes | 1 d | |
| `wer-reports` | Windows Error Reporting | temp | safe | yes | 7 d | ProgramData part needs admin |
| `thumbnails` | Thumbnail and icon cache | system | safe | yes | 7 d | rebuilt on demand |
| `edge-cache` | Edge browser cache | browser | safe | yes | 3 d | logins/bookmarks untouched |
| `chrome-cache` | Chrome browser cache | browser | safe | yes | 3 d | logins/bookmarks untouched |
| `firefox-cache` | Firefox browser cache | browser | safe | yes | 3 d | cache2 only |
| `gpu-cache` | GPU shader cache | gpu | safe | yes | 7 d | Direct3D / NVIDIA / AMD / Intel |
| `npm-cache` | npm cache | dev | safe | yes | 30 d | never touches `node_modules` |
| `pip-cache` | pip cache | dev | safe | yes | 30 d | |
| `yarn-cache` | Yarn cache | dev | safe | yes | 30 d | |
| `pnpm-store` | pnpm content store | dev | review | no | 60 d | all pnpm projects would re-fetch |
| `vscode-cache` | VS Code cache | dev | safe | yes | 7 d | settings and extensions untouched |
| `cursor-cache` | Cursor cache | dev | safe | yes | 7 d | settings and extensions untouched |
| `windows-logs` | Windows logs | system | review | no | 14 d | needs admin; loses diagnostic history |
| `update-download` | Update download cache | system | review | no | 14 d | needs admin |
| `prefetch` | Prefetch files | system | review | no | 30 d | needs admin; first launch slower |
| `minidumps` | Kernel minidumps | system | review | no | 30 d | needs admin |
| `downloads-installers` | Old installers in Downloads | app | review | no | 30 d | only `.exe/.msi/.msix/.zip/.7z/.rar/.iso/.dmg/.pkg` |
| `recyclebin` | Recycle Bin | info | info | no | — | needs admin; measured only, empty it in Explorer |
| `windows-old` | Windows.old | info | info | no | — | needs admin; measured only |
| `hiberfil` | Hibernation file | info | info | no | — | needs admin; measured only |
| `pagefile` | Virtual memory files | info | info | no | — | needs admin; `pagefile.sys`/`swapfile.sys` never cleaned |
| `wechat-files` | WeChat files | app | info | no | — | may hold important data; measured only |
| `qq-files` | QQ files | app | info | no | — | may hold important data; measured only |
| `dingtalk-cache` | DingTalk cache | app | info | no | — | measured only; clear it in the app |

### New: app caches & logs (group `appcache`, 15 of the 26 new categories)

| id | Title | Min age | Notes |
| --- | --- | --- | --- |
| `wechat-log` | WeChat 4.x logs | 1 day | `%APPDATA%\Tencent\xwechat\log` |
| `wechat-chat-files` | WeChat chat files & cache | 7 days | only account `cache/temp/msg`; **never `db_storage`, `all_users` or `.db` files** |
| `dingtalk-logs` | DingTalk logs & crash dumps | 3 days | `log`, `holmeslogs`, `dumps` |
| `dingtalk-cef-cache` | DingTalk CEF cache | 3 days | Service Worker / Cache / Code Cache / dinglive CEF cache; `.db` forbidden |
| `dingtalk-upgrade-cache` | DingTalk upgrade cache | 7 days | `DingpanSyncUpgrade` |
| `cloudmusic-cache` | NetEase CloudMusic cache & logs | 3 days | Cache/Temp/elog; Library database untouched |
| `traecn-cache` | Trae CN cache & logs | 3 days | logs / CachedData / Cache |
| `trae-cache` | Trae cache & logs | 3 days | logs / CachedData / Cache / GPUCache |
| `qoder-app-cache` | Qoder cache & logs | 3 days | Cache / logs / Code Cache / GPUCache |
| `codebuddy-cache` | CodeBuddy cache & crash reports | 3 days | CrashReport / logs / CachedData / Cache |
| `codearts-cache` | CodeArts Agent cache | 3 days | Crashpad / CachedData / Cache |
| `jetbrains-cache` | JetBrains IDE caches & indexes | 5 days | every IDE's caches/index/log/jcef_cache |
| `oconnect-cache` | OPPO Connect cache & logs | 3 days | Cache/GPUCache/devicespace temp; device data untouched |
| `flash-tool-logs` | Flash tool logs & dumps | 1 day | ProgramData SP_FT_Logs / SP_FT_V6_Logs (admin) |
| `windows-update-logs` | Windows Update orchestrator logs | 3 days | ProgramData\USOShared\Logs (admin) |

### New: old versions & updaters (group `legacy`, 8)

| id | Title | Min age | Notes |
| --- | --- | --- | --- |
| `vscode-old-versions` | VS Code old version dirs | 1 day | keeps the `updating_version` dir and the newest dir, removes the rest |
| `qoder-old-versions` | Qoder old version dirs | 1 day | keeps the highest semver in `.qoder-versions` |
| `githubdesktop-old-versions` | GitHub Desktop old versions | 1 day | keeps the highest `app-x.y.z` |
| `xmind-update-packages` | Xmind old installers | 1 day | `auto-updater\Xmind-for-Windows-*.exe` |
| `greencore-update-package` | GreenCore update package | 1 day | only `chrome.7z`; `greencore.dll` is kept |
| `app-updater-installers` | App updater installers | 1 day | GenieBuddy / Qoder / DSH updater `installer.exe` |
| `nvidia-ota-packages` | NVIDIA driver OTA packages | 1 day | ProgramData\...\UpdateFramework\ota-artifacts (admin) |
| `intel-shader-cache` | Intel prebuilt shaders | 1 day | IGSDS\PrebuiltShaderBinaries (admin, may be held by the driver) |

### New: large app data (group `appdata`, 3)

| id | Title | Min age | Notes |
| --- | --- | --- | --- |
| `idm-temp-downloads` | IDM temporary downloads | 7 days | `IDM\DwnlData\*`; clean the queue in IDM first if downloads are unfinished |
| `wps-addons-cache` | WPS addon library cache | 30 days | `addons\pool`, `addons\data` |
| `trae-solo-vm` | TRAE SOLO agent sandboxes | 7 days | `ModularData\ai-agent\vm`; historical agent sandboxes are lost |

All new categories are `risk=review` (unselected by default). Categories that carry `forbidExtensions` hard-skip `.db/.sqlite` database files in both scanning and execution; `wechat-chat-files` is the only category allowed into user Documents, and only for `xwechat_files` cache/attachment directories.

There is one conditional category, `extra-cache` (Custom cache directory): it is appended when `config.extraCachePaths` is non-empty, with group `dev`, risk `review`, **unselected by default**, and its minimum age comes from `config.minAgeDays` (default 7 days). Those directories are not part of the built-in whitelist, so they are cleaned only if you explicitly select them — and the per-file re-check of protected paths, age and locks still applies.

### Auto-discovery: applying the three tiers to any app

When `discoverApps` (default `true`) is on, every scan performs a read-only **name-based discovery** over application folders under `%LOCALAPPDATA%` / `%APPDATA%` / `LocalLow` and generates three kinds of dynamic categories for any installed app (ids start with `auto-`, all `risk=review`, unselected by default, de-duplicated against the explicit categories above):

| Tier | Group | Discovery rule | Safety limits |
| --- | --- | --- | --- |
| Cache/logs | `appcache` | app subfolders named cache/caches/log/logs/temp/tmp/crash/crashpad/dump/CachedData/GPUCache/Service Worker and similar | minimum age 3 days; `.db/.sqlite/.ldb` forbidden |
| Old versions/updaters | `legacy` | under `Programs\<app>`, when ≥2 version-like directories exist (semver / hash / app-x.y.z), keep the highest/newest and list the rest; plus `.exe/.msi/.zip/.7z` in updater/update/installer folders | minimum age 1 day; current version kept |
| Large app data | `appdata` | app subfolders named dwnl/download/addons/vm/sandbox | minimum age 30 days; `.db/.vhd/.vhdx/.vmdk/.img` forbidden, and installer/package-cache/backup folders are skipped |

Auto-discovered items are shown in the panel only above 5 MB (to avoid hundreds of 0 B cards). They still need explicit selection, go through the two-phase re-check, and default to quarantine. Discovery is name-based only and can miss or mislabel things; the card explains that it is auto-discovered and you can leave it unchecked. Disable with `discoverApps: false` in `config.json`.

Info-only categories fill only `bytes` and `files` (`sizeOnly`) and do not collect item lists; each info category has a 6-second scan budget and reports "scan timed out, partial numbers" when it is exceeded.

## Safety model

1. **Whitelist roots**: a file can only be cleaned when it sits inside a category's `roots` (segment-wise, case-insensitive).
2. **Protected list** — never auto-cleaned, manual quarantine refused too:
   - `%DSH_HOME%` (sessions, skills, profiles, attachments)
   - `%USERPROFILE%\Documents`, `Desktop`, `Pictures`, `Videos`, `Music`
   - `%SystemRoot%\System32`, `SysWOW64`, `WinSxS`, `System32\config`, `Boot`, `Fonts`
   - `C:\Program Files`, `C:\Program Files (x86)`, `C:\ProgramData` (only the sub-paths listed by whitelist categories are exempt)
   - any `.git` / `.svn` / `.hg` directory
   - any volume root (`C:\`) and `%USERPROFILE%` itself
   - any reparse point (symlink / junction): not followed, not deleted
3. **Age threshold**: `mtime` must be at least the category's minimum age. You can raise the global minimum age; you cannot lower a category's own 30/60-day floor.
4. **Locks are skipped**: files held by another process (EBUSY/EPERM/EACCES) are skipped and counted in `skipped`; they are never force-deleted.
5. **Two-phase**: a clean must carry a `planToken` and `confirm:true`; before executing, Host **rescans the selected categories and re-validates every file against policy**. Old paths are never blindly deleted. A plan token expires 30 minutes after the scan.
6. **System files are never cleaned**: `pagefile.sys`, `swapfile.sys`, `hiberfil.sys`, `bootmgr`, `ntldr`, `$MFT` and friends.
7. **Caps**: at most 50,000 files / 20 GiB per batch; a single file ≥ 8 GiB requires `allowHuge=true`, otherwise it is skipped and counted as `truncated`. Whatever exceeds a cap is left alone and reported.

Manual quarantine (moving files selected on the Analyze or Duplicates tabs) re-validates each path too: reparse points, directories, relative paths and the protected list are refused; user-document paths are refused unless `allowUserFileDeletion=true` and you confirm explicitly; at most 200 paths per run.

## Callable as agent tools

The same capability is exposed through `disk_`-prefixed tools, Windows-only:

| Tool | What it does | Key parameters |
| --- | --- | --- |
| `disk_status` | Read-only status: free space, health score and tips, cleanable estimate, quarantine footprint, last job | — |
| `disk_scan` | Scan and produce a plan token; deletes nothing | `categoryIds?`, `minAgeDays?` |
| `disk_clean` | Execute the clean; quarantine by default | `planToken`, `categoryIds`, `mode?`, **`confirm:true`**, `allowPermanent?`, `allowHuge?` |
| `disk_undo` | Undo a batch, restoring original paths | `batchId?` (defaults to the newest restorable batch) |
| `disk_history` | List batch / undo / purge records | `limit?` |
| `disk_bigfiles` | Top 20 large files; read-only | `roots?`, `minMb?` |
| `disk_duplicates` | Duplicate detective; read-only, selects nothing by default | `roots?`, `minMb?` |
| `disk_rules` | Read-only dump of safety rules, protected paths, categories and current config | — |
| `disk_purge_quarantine` | Permanently empty the quarantine (irreversible) | **`confirm:true`**, `all?`, `olderThanDays?`, `batchIds?` |

`disk_clean` without `confirm:true` throws "confirm:true required"; `disk_purge_quarantine` requires `confirm:true` as well.

## Configuration

Config lives in `%DSH_HOME%\disk-cleaner\config.json` and can also be written via `POST api/disk-cleaner.config` with `{ patch: {...} }` (takes effect immediately; if the file write fails, the value stays in memory only and the log says so).

| Field | Default | Meaning |
| --- | --- | --- |
| `minAgeDays` | `7` | Global minimum age in days. Can only be raised; a higher category floor still wins |
| `mode` | `quarantine` | Default cleaning mode: `quarantine` / `recycle` / `delete`; also the panel's initial selection |
| `quarantineRetentionDays` | `14` | Quarantine retention, used for reminders only; nothing is auto-purged |
| `disabledCategories` | `[]` | Category ids to disable: neither scanned nor cleaned |
| `protectedPaths` | `[]` | Extra protected paths; files below them are never cleaned (shown on the Rules tab) |
| `extraCachePaths` | `[]` | Extra cache directories; when non-empty they add the `extra-cache` category (review, unselected) |
| `allowPermanentDelete` | `false` | Whether permanent deletion is allowed at all (a request must also pass `allowPermanent:true` and the second checkbox) |
| `allowUserFileDeletion` | `false` | Whether manual quarantine of user-document files is allowed |
| `allowHuge` | `false` | Whether single files ≥ 8 GiB may be processed |
| `bigFileMinMB` | `200` | Default minimum MB for large-file analysis |
| `maxBatchFiles` | `50000` | Max files per batch |
| `maxBatchBytes` | `21474836480` (20 GiB) | Max bytes per batch |
| `discoverApps` | `true` | Whether to auto-discover cache/logs, old versions/updaters and large app data for any app by folder name; discovered items are review-only and unselected |

The cleaning mode chosen in the panel applies to **that request only** and is not written back; to change the default, edit `mode` in `config.json`.

## Limits and known boundaries

- **Windows only**: on other platforms `state.isWindows` is `false`, the panel shows "the current platform is …; Disk Cleaner supports Windows only" and disables the scan/clean buttons, and tool calls throw "Disk Cleaner supports Windows only".
- **Recycle mode** sends files through the shell's `SHFileOperation(FOF_ALLOWUNDO)` silently (no confirmation or error dialogs). First it writes a 5-byte probe and checks whether that probe can be found in the Recycle Bin afterwards; if not, the machine's bin is disabled by policy (`NukeOnDelete=1`) and Host **refuses the whole batch, leaving every file untouched** rather than silently deleting permanently. This machine's bin is disabled, so the refusal path is what was verified here.
- **Huge files**: a single file ≥ 8 GiB needs `allowHuge=true`, otherwise it is skipped.
- **Scan gaps are reported, not fatal**: unreadable directories (EPERM/EACCES), scan timeouts and running browsers are surfaced in the scan warnings and in each category's `notes` / `errors`; the remaining categories continue.
- `items` are capped at 200 per category (largest first), while `bytes` / `files` are always full totals.
- The plugin never auto-purges the quarantine; passing the retention period only raises a reminder, and emptying it requires your explicit confirmation and is irreversible.
- The panel has no "delete any file" entry point: you either clean whitelisted categories or go through per-file re-validation.

## Verification status

**Verified (2026-12-09, this machine's DSH desktop GUI, Windows, Node 22)**

- Scan (v1.0, before the app-data categories existed): all 28 built-in categories matched, **7.4 GB / 58,637 files** in total; **1.3 GB** safe to clean, **475.1 MB** needs review, **5.6 GB** info only; another 25,775 candidates were left out (too new / protected / in use).
- Clean: **Move to quarantine** on "Windows Error Reporting" → batch `batch-1796803905523-b9ffae`, **16 files / 717.1 KB** moved into `quarantine\<batchId>\files\…`, 0 failures, 1 skipped.
- Undo: undoing that batch from the History tab **restored all 16 files to their original paths**; the quarantine then reported **0 B** with no leftover batches.
- Also exercised: all four panel tabs, category selection plus select-all/clear, plan-token generation, the confirmation dialog, the result dialog, the history batch list, the rules page (safety rules and protected paths), and the agent tool path (`disk_status` / `disk_scan` / `disk_clean` / `disk_undo` / `disk_history` / `disk_rules` and friends).
- New app-data categories (v1.1): a fixture-driven end-to-end smoke on the real Host routes scanned `wechat-chat-files` + `flash-tool-logs` and moved the old attachment/log into quarantine while the `.db` file stayed untouched; unit tests cover the WeChat Documents exception, program-data allowlist and dynamic old-version roots. The real GUI scan of every new category was not clicked one by one.

**Not verified end-to-end (implemented, but never run through on this machine)**

- **Recycle mode** (`mode=recycle`): the safety gate is verified end to end — this machine's Recycle Bin is disabled by policy, Host refused the whole batch and left every file untouched. The successful "send to bin → restore from bin" path was not verified here because this machine has no usable Recycle Bin.
- **Permanent deletion** (`mode=delete`): the three gates and the per-file re-check are implemented, but no irreversible deletion was actually performed here.
- The descriptions of those two modes therefore follow the implementation and the build contract, not end-to-end evidence.

**Known display issue**

- Volume labels (for example a Chinese C: label) used to be mojibake because the PowerShell console emitted ANSI(936). The fix switches the PowerShell output encoding to UTF-8 before reading labels, and it **needs a DSH restart** to apply to a running instance — before the restart the old label/mojibake is still shown, after it the label is correct. Labels are display-only and never affect a cleaning decision.