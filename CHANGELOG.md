# Changelog

本插件的版本记录。行为以 `docs/DETAIL.zh.md` / `docs/DETAIL.md` 为准；本文件只记录变化与验证范围。

## 1.4.1 — 2026-12-13

兼容 DSH 0.3.0。

- **`engines.dsh` 放宽到 `>=0.2.2-rc.5 <0.3.0-0 || >=0.3.0-0 <0.4.0-0`**：原范围在 semver 预发布规则下排除 `0.3.0-rc.1`，DSH 升级后会被拒绝加载。
- 无功能改动；`node --test` 32/32、`plugin_audit` 36/36。

## 1.4.0 — 2026-12-12

英文用户支持（Host 侧文案）。

### 新增

- **`i18n.js`**：Host 产出文案的语言层，`resolveLanguage()` 按 `config.language`（`auto` / `zh` / `en`）→ `DSHDC_LANG` → 系统 UI 语言解析，缺翻译时回退中文。
- **类别名与说明双语**：54 个内置类别 + 自动发现类别（`auto-*`，按「应用名 + 后缀」模板）全部提供英文 title / reason / detail。
- **扫描提示与告警双语**：超时、目录层级上限、读取失败、根目录不可用等提示。
- **受保护路径原因双语**：卷根、DSH 主目录、用户目录、系统目录、版本库元数据、系统关键文件等。
- **新配置项 `language`**：`auto`（默认，跟随系统）/ `zh` / `en`。

### 说明

- 面板 UI 与客户端字典本来就支持中英双语；本次补齐的是 Host 返回的数据文案。
- Agent 工具（`disk_status` 等）的输出仍为中文，由调用方按需转述。

## 1.3.0 — 2026-12-12

发布形态与文案整理，功能行为不变。

### 变更

- **包名迁移**：`@local/dsh-disk-cleaner` → **`@ouyangqiusheng/dsh-disk-cleaner`**（`@local` 不是可发布的 npm scope）。`cordis.patch.yml`、`client.js` 的面板 id、`index.js` / `store.js` 注释、README / INSTALL / CONTRACT / 分发文档同步。
- **补齐上架元数据**：删除 `private`，新增 `engines.dsh`（`>=0.2.2-rc.5 <0.3.0`）、`repository` / `homepage` / `bugs` / `author`，`files` 增加 `assets/` 与 `screenshots.json`。
- **市场素材**：新增 `assets/icon-180.png`（180×180 位图）与 `assets/screenshot-1.png`（640×300 预览），`screenshots.json` 声明截图。
- **描述重写**：`package.json`、`locale/en.json`、`locale/zh.json` 与 README 改为平实的规格描述，去掉与其它清理软件的类比，只陈述能力、安全边界与限制。

### 验证

- `node --test` 32/32 通过；`plugin_audit` 重跑通过（阻塞项清零）。
- 功能、类别与安全策略无改动，故沿用 1.2.x 的实测结论（见下方与 `docs/DETAIL.zh.md` 的「验证状态」）。


## 1.2.1 — 2026-12-10

修复「需确认类别好像不能清理」的问题（后台逻辑本身正常，主要是 UI 状态与可发现性）：

- **扫描过期**：上次扫描超过 30 分钟时，清理页顶部显示黄色提示，底部主按钮直接变成「**重新扫描**」（一键重扫，不再是一个点了没反应的禁用按钮）；重扫后尽量保留用户已勾选的类别，再点「清理」即可。
- **需确认卡片可点**：勾选复选框之外，点击卡片标题或说明文字也会切换勾选（`is-selectable` 光标与提示），「需确认」分组头新增「需先勾选，才会随「清理」执行」提示。
- 顶部操作条提示语改为说明「需确认类别要先勾选」；新增 `scan.cardToggleHint` / `scan.reviewGroupHint` / `scan.staleBanner` / `action.rescan` 等中英文文案。
- 无后端/清理语义变化；复测 host 路由对 `auto-*`（review）类别的 扫描→隔离清理 通过。

## 1.2.0 — 2026-12-09

把「一/二/三档」从固定应用清单升级为**任意应用的通用能力**：新增按目录名的自动发现（`discoverApps`，默认开）。

### 新增

- **自动发现任意应用**：扫描时对 `%LOCALAPPDATA%` / `%APPDATA%` / `LocalLow` 的应用目录做只读名字发现，生成 `auto-*` 动态类别：
  - `auto-appcache-*`：cache/logs/temp/crash/dump/CachedData/GPUCache/Service Worker 等缓存日志目录；
  - `auto-legacy-*`：`Programs\<应用>` 下多个版本目录（保留最高/最新）、updater/update/installer 目录里的安装包；
  - `auto-appdata-*`：dwnl/download/addons/vm/sandbox 等大件数据目录。
- 自动项全部 `risk=review`、默认不勾、与显式类别按 roots 去重；界面只展示 ≥ 5 MB 的自动项；带 `.db/.sqlite`（以及大件类的 `.vhd/.vhdx/.vmdk/.img`）禁止规则；显式跳过 installer/package cache/backup。
- 新增配置 `discoverApps`（默认 `true`），可一键关闭自动发现。
- 本机实测自动发现额外找到：CodeBuddyExtension 缓存 294 MB、`@deepseek-ai...updater` 安装包 286 MB、baidunetdisk 缓存 251 MB、xmind-updater 安装包 181 MB 等。

### 验证

- `test/appdata.test.mjs` 增加自动发现用例（缓存/旧版本/大件 + `discoverApps=false` + 扫描跳过 `.db`）；全套 **32/32 通过**。
- 真实环境 `listCategories`：54 个显式类别 + 43 个自动发现类别；全量扫描 97 类约 7.3 秒，自动类合计约 1.3 GB。

## 1.1.0 — 2026-12-09

在原有 28 个内置类别之外，新增 **26 个应用数据类别**，把「应用缓存/日志、旧版本与更新包、应用数据大件」做成插件里可直接扫描、勾选、隔离清理的项目。新增类别全部 `risk=review`（默认不勾），面板工具栏新增「勾选所有需确认项」。

### 新增

- **应用缓存与日志（15 个）**：`wechat-log`、`wechat-chat-files`、`dingtalk-logs`、`dingtalk-cef-cache`、`dingtalk-upgrade-cache`、`cloudmusic-cache`、`traecn-cache`、`trae-cache`、`qoder-app-cache`、`codebuddy-cache`、`codearts-cache`、`jetbrains-cache`、`oconnect-cache`、`flash-tool-logs`、`windows-update-logs`。
- **旧版本与更新包（8 个）**：`vscode-old-versions`（保留 `updating_version` 与最新目录）、`qoder-old-versions`（保留最高语义版本）、`githubdesktop-old-versions`、`xmind-update-packages`、`greencore-update-package`、`app-updater-installers`、`nvidia-ota-packages`、`intel-shader-cache`。
- **应用数据大件（3 个）**：`idm-temp-downloads`、`wps-addons-cache`、`trae-solo-vm`。
- 安全模型扩展：ProgramData 白名单新增 5 个子路径；`wechat-chat-files` 是唯一允许进入用户 Documents 的类别，且只允许 `xwechat_files` 的 `cache/temp/msg`；新增 `forbidExtensions`，扫描与执行两层硬性跳过 `.db/.sqlite` 等数据库文件。
- 面板新增 `appcache` / `legacy` / `appdata` 三个分组与对应中英文标签；新增「勾选所有需确认项」。

### 验证

- 单元测试新增 `test/appdata.test.mjs`（6 项），覆盖类别注册、微信 Documents 例外与 `.db` 禁止、ProgramData 白名单、VS Code/Qoder 动态旧版本根、扫描跳过数据库；全套 `node --test test/*.mjs` 31 项通过。
- Host 路由 fixture 冒烟：`wechat-chat-files` + `flash-tool-logs` 扫描 → 隔离清理，旧附件/日志移动，同目录 `.db` 保持不动。
- 真实 GUI 逐类点击尚未执行；本机已在这些类别对应的实际目录上做过手工删除验证。

## 1.0.0 — 2026-12-09

首个版本。包名 `@ouyangqiusheng/dsh-disk-cleaner`，面板 id `disk-cleaner`，仅 Windows。

### 新增

- **两段式清理流程**：`scan` 生成计划与计划指纹 `planToken`（扫描 30 分钟后过期）→ 勾选类别 → `clean` 必须带 `planToken` + `confirm:true`，执行前 Host 重新扫描选定类别并逐文件复核。
- **三种清理方式**：默认 `quarantine`（隔离区，可整批撤销）、`recycle`（系统回收站）、`delete`（永久删除，需 `config.allowPermanentDelete=true` + 请求 `allowPermanent:true` + 面板二次勾选，且类别 `risk=safe`）。
- **隔离区**：`%DSH_HOME%\disk-cleaner\quarantine\<batchId>\files\<盘符>\<原路径>` + `manifest.json`；同卷 rename、跨卷复制校验后删源、保留 `mtime`；撤销按 manifest 反向恢复，原路径被占用时改名 `.restored-<时间戳>` 不覆盖；整批恢复后删除批次目录。
- **可追溯**：每次清理 / 撤销 / 清空都追加到 `journal.ndjson`，历史页可查批次、模式、字节、文件数、失败与恢复统计。
- **28 个类别**（15 安全 / 6 需确认 / 7 仅信息），覆盖临时文件、浏览器缓存、GPU 着色器缓存、npm/pip/Yarn/pnpm、VS Code/Cursor、Windows 日志/更新缓存/预读/小转储、下载目录旧安装包，以及回收站/Windows.old/休眠/虚拟内存/微信/QQ/钉钉等只读类别；`config.extraCachePaths` 非空时追加「自定义缓存目录」类别（需确认，默认不勾）。
- **安全模型**：类别白名单 + 保护清单（`%DSH_HOME%`、用户文档/桌面/图片/视频/音乐、`System32`/`WinSxS`/`Program Files`/`ProgramData`、`.git`、卷根、重解析点）+ 年龄阈值 + 占用跳过 + 系统文件黑名单 + 单批上限（50,000 文件 / 20 GiB，≥ 8 GiB 单文件需 `allowHuge`）。
- **分析能力**：大文件 Top 20、重复文件侦探（按可节省空间排序，默认不勾选）、空间地图、Explorer 定位（只允许定位出现过的路径）。
- **Agent 工具**（9 个）：`disk_status`、`disk_scan`、`disk_clean`、`disk_undo`、`disk_history`、`disk_bigfiles`、`disk_duplicates`、`disk_rules`、`disk_purge_quarantine`；`disk_clean` 与 `disk_purge_quarantine` 强制 `confirm:true`。
- **面板**：「清理 / 分析 / 历史 / 规则」四个页签，卷容量、磁盘健康分与提示、类别勾选（安全项默认勾选）、清理方式选择、确认弹层、清理结果弹层、历史批次与撤销、安全规则与保护路径展示；全部走 `--dsw-alias-*` 主题 token，浅色/深色主题均可读。
- **文档与视觉资源**：`docs/DETAIL.zh.md` / `docs/DETAIL.md`（首行为预览图）、`docs/preview.svg`（640×300，无文字，中英文共用）、`icon.svg`（256×256，无文字）、`README.md`、`INSTALL.md`。

### 验证

已在本机 DSH 桌面 GUI 跑通「扫描 → 勾选 → 隔离清理 → 撤销」端到端流程：

- 扫描 28 个类别命中 **7.4 GB / 58,637 个文件**（安全 1.3 GB、需确认 475.1 MB、仅信息 5.6 GB）。
- 对「Windows 错误报告」执行「移到隔离区」：批次 `batch-1796803905523-b9ffae`，**16 个文件 / 717.1 KB**，失败 0。
- 从历史页撤销该批次：**16 个文件全部按原路径恢复**，隔离区清空。

### 未验证

- **回收站模式**（`mode=recycle`）：安全闸门已端到端验证——执行前用 5 字节探针实测本机回收站是否真的可恢复；本机回收站被策略关闭时整批拒绝、文件一动不动。成功入站后的恢复链路未在本机验证（本机没有可用回收站）。
- **永久删除模式**（`mode=delete`）：三道闸门与逐条复核已实现，未真正执行过不可恢复删除。

### 修复

- 卷标读取：PowerShell 控制台默认按 ANSI(936) 输出，中文卷标会显示成乱码；改为读取前把输出编码切到 UTF-8。该修复需**重启 DSH** 后才在运行中的实例生效。卷标仅用于展示，不影响任何清理判断。
- 扫描「未纳入本次清理」计数：`engine.protected.count` 已经包含 `Σdenied`，面板又加了一次 `denied`，显示值被放大；同时确认弹层误用了全类别口径。现在全局只加 `Σskipped`，确认弹层只统计所选类别的 `skipped+denied`。
- 手动隔离（分析页把大文件/重复副本移入隔离区）此前拿到 jobId 就提示成功，即使 Host 因保护路径全部拒绝；现在 Host 把它标记为独立的 `manual` 任务，面板在任务完成时按真实 `files/failed` 提示（全被拒时明确报错），且不会与普通清理的结果条/重扫逻辑混淆。
- 清理被取消但已移动部分文件时，此前只提示「结果不会保留」且不给撤销入口；现在展示结果条与「撤销这批」，文案如实说明已处理数量。
- 清理/撤销成功后此前不刷新扫描数字（卡片仍显示旧占用）；现在自动局部重扫，且不到 30 分钟的有效期在界面上可感知。
- 历史页在隔离区被清空后，旧批次仍显示「可撤销」；现在只看真实存在的批次，已清空显示「已清空」。
- 永久删除模式此前允许勾选「需确认」类别并在 Host 侧整单失败；现在只允许安全类别，主按钮与确认按钮改为「永久删除 / 确认永久删除」，勾选文案带上文件数。
- 重复文件此前可以勾满一组把所有副本都移走；现在每组最后一份不可勾选。
- 回收站模式此前直接用 shell 删除，在回收站被策略关闭（`NukeOnDelete=1`）的机器上会悄悄变成永久删除；现在执行前用 5 字节探针验证可恢复性，验证失败整批拒绝、文件不动。
- 面板可用性：页签吸顶、切页签回到顶部、清理结果与撤销入口进入底部固定操作条、危险确认弹层默认聚焦「取消」、权限/占用告警合并为一行、仅信息类别不再显示年龄/展开按钮。
- 隔离区搬移改为「复制 → 校验 → 删源」：Windows 上同卷 rename 对被占用文件也可能成功，会把正在使用的临时文件搬进隔离区（实测把「OPPO 互联」的内存映射临时文件搬走，导致后续无法删除）。现在删源失败会回滚副本、原文件不动，并计为「被占用跳过」。
- 清空隔离区改为逐文件容错删除：此前一个被占用文件会让整批 `fs.rm` 失败并显示「已清空 0 批 / 0 B」，看起来像没生效；更早还会把 manifest 一并删掉、留下无法统计的残留目录。现在会删除能删的文件、保留被占用文件、写入 journal（含失败数），并通过 Windows Restart Manager 反查持锁进程，在面板直接提示「文件正被某某程序占用」；缺 manifest 的残留批次也会统计真实占用并可被清空。
- 清空/撤销在后台任务运行期间会被拒绝（409 busy），避免与清理搬移并发破坏批次。