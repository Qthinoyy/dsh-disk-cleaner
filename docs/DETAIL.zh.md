![磁盘清理功能预览：磁盘容量条、白名单盾牌、隔离区托盘与撤销箭头](preview.svg)

# 磁盘清理 · 空间管家

在 DeepSeek Harness 左侧栏点「磁盘清理」打开面板。它只做一件事：把**已知缓存、临时文件、日志与残留**扫出来，让你勾选后再清理；默认不删，先移进可整批撤销的隔离区。文档、桌面、DSH 会话与系统文件不在清理范围内。

功能与用法也可以直接在插件详情的 `meta.description` 里读到；本页给的是完整清单与边界。

## 快速上手

1. 左侧栏「磁盘清理」→ 面板「清理」页签 → 点「开始扫描」（扫描只统计，不删除任何文件）。
2. 扫描结果给出 `共 X · N 个文件`，并按 `安全可清 / 需确认 / 仅信息` 分行显示；下方按「临时文件 / 浏览器缓存 / 显卡缓存 / 开发工具 / 系统缓存 / 应用文件 / 仅信息」分组列出类别。
3. 默认只勾选**安全且可清理**的类别（15 类）；「需确认」类别默认不勾（含新增的应用缓存/旧版本/应用数据），**先勾选（点复选框或点卡片标题）才会随「清理」执行**，可用工具栏「勾选所有需确认项」一键选择；「仅信息」类不可勾选。
4. 底部选清理方式：「移到隔离区」（默认）／「移到回收站」／「永久删除」。
   - 扫描结果只有 **30 分钟**有效；过期时页面顶部会出现黄色提示，底部主按钮会变成「**重新扫描**」，点它即可重新统计（已勾选的类别会尽量保留），扫描完成后再点「清理」。
4. 底部选清理方式：「移到隔离区」（默认）／「移到回收站」／「永久删除」。
5. 点「清理」→ 确认弹层（文件数、字节数、方式、跳过项、计划指纹）→「确认清理」。
6. 结果弹层显示批次、文件数、已处理字节、失败、跳过与按类别明细；要反悔就点「撤销这批」。

面板共有四个页签：`清理` / `分析` / `历史` / `规则`。

- **分析**：`大文件`（「扫描大文件」列 Top 20）、`重复文件`（「查找重复文件」按可节省空间排序）、`空间地图`（「生成空间地图」按目录展开）。重复文件可勾选后移入隔离区。
- **历史**：批次列表、「撤销」、「清空隔离区」、隔离区占用与保留天数。
- **规则**：安全模型摘要、保护路径（含配置追加的额外保护路径）、类别清单（风险与最小年龄）、隔离区策略（保留天数、全局最小年龄、单批上限、永久删除是否允许、用户文档手动隔离是否允许、超大文件是否允许）与隔离目录。

## 三种清理方式

| 方式 | 界面文字 | 能否撤销 | 前置条件 |
| --- | --- | --- | --- |
| `quarantine`（默认） | 移到隔离区 | 可整批撤销（插件负责） | 无 |
| `recycle` | 移到回收站 | 由 Windows 回收站恢复，插件不负责撤销 | 需要可用的回收站；Host 先写 5 字节探针验证「真的能进回收站」，验证失败整批拒绝，绝不降级为永久删除 |
| `delete` | 永久删除 | **不可恢复** | 配置 `allowPermanentDelete=true`，请求带 `allowPermanent:true`，面板勾选「我明白不可恢复」，且类别 `risk=safe` |

`delete` 是三道闸门同时满足才会执行；任何一道不满足，请求直接被拒（`permanent-denied`），文件一动不动。

## 隔离区、撤销与历史

状态目录（`%DSH_HOME%` 默认是 `C:\Users\<你>\.dsh`）：

```
%DSH_HOME%\disk-cleaner\
  config.json                     配置
  journal.ndjson                  只追加的事件日志（批次 / 撤销 / 清空）
  state.json                      最近一次扫描摘要
  quarantine\<batchId>\
    manifest.json                 原路径 → 存放路径 清单
    files\<盘符>\<原路径>          真实隔离文件
  tmp\                            回收站模式用的 PowerShell 临时清单与脚本
```

- 批次 id 形如 `batch-1796803905523-b9ffae`；`manifest.json` 逐条记录 `originalPath / storedPath / bytes / mtime / categoryId`。
- 一律「复制 → 校验大小 → 删源」，**不使用同卷 rename**：Windows 上 rename 对某些被占用文件也会成功，会把正在使用的临时文件搬进隔离区、并让后续清空因文件被锁而删不掉。删源失败时回滚副本、原文件保持不动，并计为「被占用跳过」；`mtime` 保留。
- 清空隔离区逐文件删除：被占用/无权限的文件保留并**报出持锁进程**（Windows Restart Manager 反查，如「OPPO 互联」），不会因为一个文件删不掉而让整次清空显示「已清空 0 批」或悄悄失败。
- 撤销按 `manifest.json` 反向搬回原路径，**绝不猜路径**。原路径已被占用时改名为 `<name>.restored-<时间戳><扩展名>`，不覆盖现有文件；失败条目逐条可见并留在隔离区，可修好后重试。整批全部恢复后删除该批次目录并写 journal。
- 每次清理、撤销、清空隔离区都会追加到 `journal.ndjson`，历史页读的就是它。
- 隔离区默认保留 14 天（`quarantineRetentionDays`），**只用于提醒**（超过保留期会在提示里建议清空）；插件不会自动清空，必须由你手动「清空隔离区」，那一步不可恢复。

## 类别清单（54 类：28 内置 + 26 应用数据）

`engine.js` 的类别清单共 54 个 id。默认勾选规则是「`risk=safe` 且 `action=clean`」——15 类安全项默认勾上，32 类需确认项默认不勾（其中 26 个是新增的应用数据类别），7 类仅信息项只统计、不可勾选。

| id | 名称 | 分组 | 风险 | 默认勾选 | 最小年龄 | 备注 |
| --- | --- | --- | --- | --- | --- | --- |
| `user-temp` | 用户临时文件 | 临时 | 安全 | 是 | 7 天 | 排除 `dsh-spill-*` |
| `dsh-spill` | 会话临时转储 | 临时 | 安全 | 是 | 3 天 | DSH 会话中转目录 |
| `windows-temp` | 系统临时文件 | 临时 | 安全 | 是 | 7 天 | 需管理员 |
| `crash-dumps` | 崩溃转储 | 临时 | 安全 | 是 | 1 天 | |
| `wer-reports` | Windows 错误报告 | 临时 | 安全 | 是 | 7 天 | ProgramData 部分需管理员 |
| `thumbnails` | 缩略图与图标缓存 | 系统 | 安全 | 是 | 7 天 | 按需重建 |
| `edge-cache` | Edge 浏览器缓存 | 浏览器 | 安全 | 是 | 3 天 | 不动登录态/书签 |
| `chrome-cache` | Chrome 浏览器缓存 | 浏览器 | 安全 | 是 | 3 天 | 不动登录态/书签 |
| `firefox-cache` | Firefox 浏览器缓存 | 浏览器 | 安全 | 是 | 3 天 | 仅 cache2 |
| `gpu-cache` | 显卡着色器缓存 | 显卡 | 安全 | 是 | 7 天 | Direct3D / NVIDIA / AMD / Intel |
| `npm-cache` | npm 缓存 | 开发工具 | 安全 | 是 | 30 天 | 不动 `node_modules` |
| `pip-cache` | pip 缓存 | 开发工具 | 安全 | 是 | 30 天 | |
| `yarn-cache` | Yarn 缓存 | 开发工具 | 安全 | 是 | 30 天 | |
| `pnpm-store` | pnpm 内容仓库 | 开发工具 | 需确认 | 否 | 60 天 | 删后所有 pnpm 项目要重新拉依赖 |
| `vscode-cache` | VS Code 缓存 | 开发工具 | 安全 | 是 | 7 天 | 不动设置与扩展 |
| `cursor-cache` | Cursor 缓存 | 开发工具 | 安全 | 是 | 7 天 | 不动设置与扩展 |
| `windows-logs` | Windows 日志 | 系统 | 需确认 | 否 | 14 天 | 需管理员；丢排障历史日志 |
| `update-download` | 更新下载缓存 | 系统 | 需确认 | 否 | 14 天 | 需管理员 |
| `prefetch` | 预读文件 | 系统 | 需确认 | 否 | 30 天 | 需管理员；首次启动略慢 |
| `minidumps` | 内核小转储 | 系统 | 需确认 | 否 | 30 天 | 需管理员 |
| `downloads-installers` | 下载目录里的旧安装包 | 应用 | 需确认 | 否 | 30 天 | 仅 `.exe/.msi/.msix/.zip/.7z/.rar/.iso/.dmg/.pkg` |
| `recyclebin` | 回收站 | 仅信息 | 仅信息 | 否 | — | 需管理员；只统计，请到资源管理器清空 |
| `windows-old` | 旧系统备份 | 仅信息 | 仅信息 | 否 | — | 需管理员；只统计 |
| `hiberfil` | 休眠文件 | 仅信息 | 仅信息 | 否 | — | 需管理员；只统计 |
| `pagefile` | 虚拟内存文件 | 仅信息 | 仅信息 | 否 | — | 需管理员；`pagefile.sys`/`swapfile.sys` 永不清理 |
| `wechat-files` | 微信文件目录 | 应用 | 仅信息 | 否 | — | 可能含重要资料，只统计 |
| `qq-files` | QQ 文件目录 | 应用 | 仅信息 | 否 | — | 可能含重要资料，只统计 |
| `dingtalk-cache` | 钉钉缓存 | 应用 | 仅信息 | 否 | — | 只统计；请到客户端内清理 |

### 新增：应用缓存与日志（分组 `appcache`，26 个新类别中的 15 个）

| id | 名称 | 最小年龄 | 说明 |
| --- | --- | --- | --- |
| `wechat-log` | 微信 4.x 日志 | 1 天 | `%APPDATA%\Tencent\xwechat\log` |
| `wechat-chat-files` | 微信聊天文件与缓存 | 7 天 | 只清账号下 `cache/temp/msg`；**禁删 db_storage、all_users 与 `.db` 文件** |
| `dingtalk-logs` | 钉钉日志与崩溃转储 | 3 天 | `log`、`holmeslogs`、`dumps` |
| `dingtalk-cef-cache` | 钉钉浏览器内核缓存 | 3 天 | Service Worker / Cache / Code Cache / 钉钉直播 CEF 缓存；禁删 `.db` |
| `dingtalk-upgrade-cache` | 钉钉升级包缓存 | 7 天 | `DingpanSyncUpgrade` |
| `cloudmusic-cache` | 网易云音乐缓存与日志 | 3 天 | Cache/Temp/elog，不动 Library 资料库 |
| `traecn-cache` | Trae CN 缓存与日志 | 3 天 | logs / CachedData / Cache |
| `trae-cache` | Trae 缓存与日志 | 3 天 | logs / CachedData / Cache / GPUCache |
| `qoder-app-cache` | Qoder 缓存与日志 | 3 天 | Cache / logs / Code Cache / GPUCache |
| `codebuddy-cache` | CodeBuddy 缓存与崩溃报告 | 3 天 | CrashReport / logs / CachedData / Cache |
| `codearts-cache` | CodeArts Agent 缓存 | 3 天 | Crashpad / CachedData / Cache |
| `jetbrains-cache` | JetBrains IDE 缓存与索引 | 5 天 | 所有 IDE 的 caches/index/log/jcef_cache |
| `oconnect-cache` | OPPO 互联缓存与日志 | 3 天 | Cache/GPUCache/devicespace temp；不动设备数据 |
| `flash-tool-logs` | 刷机工具日志与转储 | 1 天 | ProgramData 的 SP_FT_Logs / SP_FT_V6_Logs（需管理员） |
| `windows-update-logs` | Windows 更新协调器日志 | 3 天 | ProgramData\USOShared\Logs（需管理员） |

### 新增：旧版本与更新包（分组 `legacy`，8 个）

| id | 名称 | 最小年龄 | 说明 |
| --- | --- | --- | --- |
| `vscode-old-versions` | VS Code 旧版本目录 | 1 天 | 保留 `updating_version` 指向版本与最新目录，只清旧目录 |
| `qoder-old-versions` | Qoder 旧版本目录 | 1 天 | `.qoder-versions` 只保留语义版本最高者 |
| `githubdesktop-old-versions` | GitHub Desktop 旧版本 | 1 天 | 只保留最高版本 `app-x.y.z` |
| `xmind-update-packages` | Xmind 旧安装包 | 1 天 | `auto-updater\Xmind-for-Windows-*.exe` |
| `greencore-update-package` | GreenCore 更新包 | 1 天 | 只清 `chrome.7z`，不动 `greencore.dll` |
| `app-updater-installers` | 应用更新器安装包 | 1 天 | GenieBuddy / Qoder / DSH updater 的 `installer.exe` |
| `nvidia-ota-packages` | NVIDIA 驱动 OTA 包 | 1 天 | ProgramData\...\UpdateFramework\ota-artifacts（需管理员） |
| `intel-shader-cache` | Intel 预编译着色器 | 1 天 | IGSDS\PrebuiltShaderBinaries（需管理员，可能被驱动占用） |

### 新增：应用数据大件（分组 `appdata`，3 个）

| id | 名称 | 最小年龄 | 说明 |
| --- | --- | --- | --- |
| `idm-temp-downloads` | IDM 暂存下载数据 | 7 天 | `IDM\DwnlData\*`；有未完成下载时请先在 IDM 里清理 |
| `wps-addons-cache` | WPS 组件库缓存 | 30 天 | `addons\pool`、`addons\data` |
| `trae-solo-vm` | TRAE SOLO Agent 沙箱数据 | 7 天 | `ModularData\ai-agent\vm`；历史 Agent 沙箱会丢失 |

所有新增类别均为 `risk=review`（默认不勾），并带 `forbidExtensions` 的类别会硬性跳过 `.db/.sqlite` 等数据库文件；`wechat-chat-files` 是唯一允许进入用户 Documents 的类别，且只允许 `xwechat_files` 下的缓存/附件目录。

另有条件类别 `extra-cache`（自定义缓存目录）：当 `config.extraCachePaths` 非空时追加，分组 `dev`、风险 `review`、**默认不勾**，最小年龄取 `config.minAgeDays`（默认 7 天）。它不在内置白名单里，只有你显式勾选才会清理，执行前仍逐文件复核保护路径、年龄与占用。

### 自动发现：把三档能力套到任意应用

`discoverApps`（默认 `true`）打开时，每次扫描都会对 `%LOCALAPPDATA%` / `%APPDATA%` / `LocalLow` 下的应用目录做一次**只读名字发现**，为任意已安装应用生成三类动态类别（id 以 `auto-` 开头，全部 `risk=review`、默认不勾、与上面的显式类别按 roots 去重）：

| 档位 | 分组 | 发现规则 | 安全限制 |
| --- | --- | --- | --- |
| 缓存/日志 | `appcache` | 应用目录下名字是 cache/caches/log/logs/temp/tmp/crash/crashpad/dump/CachedData/GPUCache/Service Worker 等的子目录 | 最小年龄 3 天；禁止 `.db/.sqlite/.ldb` |
| 旧版本/更新包 | `legacy` | `Programs\<应用>` 下同时存在 ≥2 个版本目录（语义版本 / 哈希 / app-x.y.z）时，保留最高/最新版本，只列旧目录；以及名字含 updater/update/installer 的目录里的 `.exe/.msi/.zip/.7z` | 最小年龄 1 天；保留当前版本 |
| 大件应用数据 | `appdata` | 应用目录下名字含 dwnl/download/addons/vm/sandbox 的子目录 | 最小年龄 30 天；禁止 `.db/.vhd/.vhdx/.vmdk/.img`，且明确跳过 installer/package cache/backup |

自动发现项在界面里只有 ≥ 5 MB 才展示（避免上百个 0 B 卡片）；它们同样需要勾选、走两段式复核、默认进隔离区。发现规则只读目录名，不解析应用内部格式，所以可能漏掉或误标；界面上的类别说明会标明「自动发现」，你可以不勾它。关闭方式：`config.json` 里把 `discoverApps` 设为 `false`。

仅信息类别的 `scan` 只填大小与文件数（`sizeOnly`），不收集明细条目；单个仅信息类别有 6 秒扫描预算，超时会标注「扫描超时，数值为部分统计」。

## 安全模型

1. **白名单目录**：只有落在某个类别 `roots` 内的文件才可能被清理（按路径段比较，大小写不敏感）。
2. **保护清单**（永不自动清理，手动隔离也拒绝）：
   - `%DSH_HOME%`（会话、技能、profile、附件）
   - `%USERPROFILE%\Documents`、`Desktop`、`Pictures`、`Videos`、`Music`
   - `%SystemRoot%\System32`、`SysWOW64`、`WinSxS`、`System32\config`、`Boot`、`Fonts`
   - `C:\Program Files`、`C:\Program Files (x86)`、`C:\ProgramData`（仅白名单类别列出的子路径例外）
   - 任何 `.git` / `.svn` / `.hg` 目录
   - 任何卷根（`C:\`）与 `%USERPROFILE%` 根本身
   - 任何重解析点（symlink / junction）：不跟随、不删除
3. **年龄阈值**：`mtime` 距今必须 ≥ 类别最小年龄。用户只能把全局最小年龄调大，不能把类别自带的 30/60 天降到更低。
4. **占用跳过**：正在被占用（EBUSY/EPERM/EACCES）的文件跳过并计入 `skipped`，绝不强删。
5. **两段式**：清理必须带 `planToken` 与 `confirm:true`；执行前 Host **重新扫描选定类别并逐文件重新过 policy**，绝不按旧计划里的路径盲删。计划指纹在扫描 30 分钟后过期，需重新扫描。
6. **系统文件永不清理**：`pagefile.sys`、`swapfile.sys`、`hiberfil.sys`、`bootmgr`、`ntldr`、`$MFT` 等。
7. **上限**：单批最多 50,000 个文件 / 20 GiB；单文件 ≥ 8 GiB 需 `allowHuge=true`，否则跳过并计 `truncated`。超出部分不处理并在结果里标注。
8. **ProgramData 例外**：只允许 `Microsoft\Windows\WER`、`NVIDIA Corporation\NVIDIA App\UpdateFramework\ota-artifacts`、`Intel\IGSDS\PrebuiltShaderBinaries`、`SP_FT_Logs`、`SP_FT_V6_Logs`、`USOShared\Logs` 这六个白名单子路径；ProgramData 其余位置仍一律受保护。
9. **应用数据例外**：新增类别默认只能进入 AppData / ProgramData 白名单路径；唯一能进入用户 Documents 的是 `wechat-chat-files`，且只允许 `xwechat_files\<账号>\cache|temp|msg`，`db_storage`、`all_users` 与 `.db/.db-wal/.db-shm` 文件被硬性挡住。带 `forbidExtensions` 的类别会在扫描与执行两层跳过数据库文件。

手动隔离（把分析页/重复文件页勾选的文件移入隔离区）同样逐条复核：拒绝重解析点、目录、非绝对路径与保护清单；用户文档目录默认拒绝，除非配置 `allowUserFileDeletion=true` 且显式确认；一次最多 200 条。

## 作为 Agent 工具

同一套能力以 `disk_` 前缀工具暴露，全部只支持 Windows：

| 工具 | 作用 | 关键参数 |
| --- | --- | --- |
| `disk_status` | 只读状态：各卷剩余、健康分与提示、可清理估算、隔离区占用、最近任务 | — |
| `disk_scan` | 扫描并生成计划指纹，不删任何文件 | `categoryIds?`、`minAgeDays?` |
| `disk_clean` | 执行清理，默认移入隔离区 | `planToken`、`categoryIds`、`mode?`、**`confirm:true`**、`allowPermanent?`、`allowHuge?` |
| `disk_undo` | 撤销批次，恢复原路径 | `batchId?`（不传恢复最近可撤销批次） |
| `disk_history` | 列出批次 / 撤销 / 清空记录 | `limit?` |
| `disk_bigfiles` | 大文件 Top 20，只读 | `roots?`、`minMb?` |
| `disk_duplicates` | 重复文件侦探，只读，默认不勾选 | `roots?`、`minMb?` |
| `disk_rules` | 只读列出安全规则、保护路径、类别与当前配置 | — |
| `disk_purge_quarantine` | 永久清空隔离区（不可恢复） | **`confirm:true`**、`all?`、`olderThanDays?`、`batchIds?` |

`disk_clean` 缺 `confirm:true` 会直接抛错「需要 confirm:true 明确确认」；`disk_purge_quarantine` 同样必须带 `confirm:true`。

## 配置

配置在 `%DSH_HOME%\disk-cleaner\config.json`，也可用 `POST api/disk-cleaner.config` 带 `{ patch: {...} }` 写入（写入后立即生效；写文件失败时只在内存生效并在日志里说明）。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `minAgeDays` | `7` | 全局最小年龄（天）。只能调大；类别自带下限更高时以类别为准 |
| `mode` | `quarantine` | 默认清理方式：`quarantine` / `recycle` / `delete`；也是面板的初始选中项 |
| `quarantineRetentionDays` | `14` | 隔离区保留天数，仅用于提醒，不会自动清空 |
| `disabledCategories` | `[]` | 禁用的类别 id：既不扫描也不清理 |
| `protectedPaths` | `[]` | 额外保护路径，其下文件永不清理（规则页会展示） |
| `extraCachePaths` | `[]` | 额外缓存目录，非空时追加 `extra-cache` 类别（需确认，默认不勾） |
| `allowPermanentDelete` | `false` | 是否允许永久删除模式（还需请求 `allowPermanent:true` 与二次勾选） |
| `allowUserFileDeletion` | `false` | 是否允许手动隔离用户文档目录里的文件 |
| `allowHuge` | `false` | 是否允许处理单文件 ≥ 8 GiB |
| `bigFileMinMB` | `200` | 大文件分析默认最小 MB |
| `maxBatchFiles` | `50000` | 单批最多文件数 |
| `maxBatchBytes` | `21474836480`（20 GiB） | 单批最多字节数 |
| `discoverApps` | `true` | 是否按目录名自动发现任意应用的缓存/日志、旧版本/更新包、大件应用数据；发现项全部为需确认、默认不勾 |

面板里选择的清理方式只作用于**这一次请求**，不会写回配置；想让某个模式成为默认值，请改 `config.json` 的 `mode`。

## 限制与已知边界

- **语言**：面板外壳（按钮、页签、确认弹层、结果条等）支持中/英双语；但扫描数据本身（类别标题与说明、健康提示、告警、服务端错误）由 Host 以中文生成，英文界面下这部分仍是中文。后续会改为「Host 只传 id/code，客户端用字典渲染」。
- **仅 Windows**：其它平台 `state.isWindows` 为 `false`，面板显示「当前平台为 …，磁盘清理仅支持 Windows」并禁用扫描/清理按钮；工具调用直接抛「磁盘清理仅支持 Windows」。
- **回收站模式**通过 shell 的 `SHFileOperation(FOF_ALLOWUNDO)` 静默送入回收站，无确认框、无错误弹窗。执行前 Host 会写一个 5 字节探针文件实测「删掉后能不能在回收站里找到」：找不到说明本机回收站被策略关闭（`NukeOnDelete=1`），**整批拒绝、文件一动不动**，绝不会把「移到回收站」悄悄变成永久删除。本机实测即为此种情况（回收站被关闭 → 拒绝执行）。
- **超大文件**：单文件 ≥ 8 GiB 需 `allowHuge=true`，否则跳过。
- **扫描异常不中断**：目录无权限（EPERM/EACCES）、扫描超时、浏览器正在运行等，都会在「扫描提示」与类别的 `notes` / `errors` 里标注，其余类别继续。
- 扫描结果里的 `items` 每个类别最多 200 条（按大小降序），但 `bytes` / `files` 是全量统计。
- 隔离区不会被插件自动清理；超过保留期只是提醒，清空需你手动确认，且不可恢复。
- 面板没有「删除任意文件」的入口：要么清白名单类别，要么走逐条复核的手动隔离。

## 验证状态

**已验证（2026-12-09，本机 DSH 桌面 GUI，Windows，Node 22）**

- 扫描（v1.0，新增应用数据类别之前）：28 个内置类别全部命中，合计 **7.4 GB / 58,637 个文件**；其中安全可清 **1.3 GB**、需确认 **475.1 MB**、仅信息 **5.6 GB**；另有 25,775 项因未达年龄/受保护/被占用而未纳入清理。
- 清理：对「Windows 错误报告」执行「移到隔离区」→ 批次 `batch-1796803905523-b9ffae`，**16 个文件 / 717.1 KB** 全部移入 `quarantine\<batchId>\files\…`，失败 0、跳过 1。
- 撤销：历史页对同一批次执行撤销，**16 个文件全部按原路径恢复**，随后隔离区显示 **0 B**、无残留批次。
- 同时验证过：面板四个页签渲染、类别勾选与全选/清空、计划指纹生成、确认弹层、结果弹层、历史页批次列表、规则页安全规则与保护路径、Agent 工具调用链路（`disk_status` / `disk_scan` / `disk_clean` / `disk_undo` / `disk_history` / `disk_rules` 等）。
- 新增应用数据类别（v1.1）：在 fixture 环境用真实 Host 路由跑通「扫描 → 隔离清理」——`wechat-chat-files` 的旧附件与 `flash-tool-logs` 的旧日志被移入隔离区，同目录 `.db` 文件保持不动；单元测试覆盖微信 Documents 例外、ProgramData 白名单与动态旧版本根。真实 GUI 尚未逐个类别点击验证。

**未做端到端验证（已实现，但未在本机跑完整流程）**

- **回收站模式**（`mode=recycle`）：安全闸门已端到端验证——本机回收站被策略关闭时，Host 拒绝整批且文件未动；「成功送入回收站 → 从回收站恢复」链路未在本机验证（本机没有可用回收站）。
- **永久删除模式**（`mode=delete`）：已实现三道闸门与逐条复核，但未在本机真正执行过不可恢复的删除。
- 因此文档中关于这两种模式的描述均以代码与契约实现为准，尚未取得端到端证据。

**已知展示问题**

- 卷标（如 C: 的中文卷名）曾因 PowerShell 控制台按 ANSI(936) 输出而乱码。修复方式是在读取卷标前把 PowerShell 输出编码切到 UTF-8；该修复**需要重启 DSH** 后才在运行中的实例生效——重启前的实例仍显示旧卷标/乱码，重启后正常。卷标只用于展示，乱码不影响任何清理判断。