# 磁盘清理 · Disk Cleaner

`@ouyangqiusheng/dsh-disk-cleaner` — DeepSeek Harness 的 Windows 磁盘清理插件：只清理已知缓存、临时文件、日志与残留，默认把文件移进**可一键撤销的隔离区**，绝不碰文档、桌面、DSH 会话与系统文件。

> 安装：`plugin_manager` → `install_bundle`，`target` 填包名 `@ouyangqiusheng/dsh-disk-cleaner`，或指向本地 `.tgz` / 解压后的目录。内网离线分发见 [docs/DISTRIBUTION.zh.md](docs/DISTRIBUTION.zh.md)。

![磁盘清理功能预览：磁盘容量条、白名单盾牌、隔离区托盘与撤销箭头](docs/preview.svg)

## 能力

- **两段式清理**：先扫描生成计划（含计划指纹 `planToken`）→ 勾选类别 → 确认 → 执行。执行前 Host 会**重新扫描并逐文件复核**，不按旧计划盲删。
- **默认可撤销**：默认移入插件隔离区（整批可撤销）；也支持系统回收站（带探针闸门）与永久删除（需配置允许 + 二次勾选）。
- **自动发现（任意应用）**：`discoverApps` 默认开启，每次扫描按目录名自动发现任意应用的「缓存/日志」「旧版本/更新包」「大件应用数据」并生成 `auto-*` 类别（全部需确认、默认不勾，≥5MB 才展示，禁止数据库/镜像文件）；内置 54 个显式类别 + 自动发现，覆盖你实际安装的应用。
- **54 个类别**：28 个内置类别（临时、浏览器缓存、显卡着色器、npm/pip/Yarn/pnpm、VS Code/Cursor、Windows 日志/更新缓存/预读/小转储、下载目录旧安装包等）+ **26 个应用数据类别**（微信/钉钉/网易云/Trae/Qoder/CodeBuddy/CodeArts/JetBrains/OPPO 互联等缓存日志、VS Code/Qoder/GitHub Desktop 旧版本、Xmind/GreenCore/updater 更新包、NVIDIA/Intel 缓存、IDM 暂存、WPS 组件库、TRAE SOLO 沙箱、微信聊天文件）。新增类别全部为「需确认」，默认不勾，可用「勾选所有需确认项」一键选择。
- **分析工具**：大文件 Top 20、重复文件侦探、空间地图、隔离区历史与完整安全规则页。
- **Agent 工具**：`disk_status` / `disk_scan` / `disk_clean` / `disk_undo` / `disk_history` / `disk_bigfiles` / `disk_duplicates` / `disk_rules` / `disk_purge_quarantine`。

## 使用

1. 左侧栏点「磁盘清理」打开面板。
2. 「清理」页签点「开始扫描」——扫描只统计，不删除。
3. 勾选类别（安全项默认已勾），选清理方式「移到隔离区」。
4. 点「清理」→「确认清理」。
5. 反悔就点结果弹层或「历史」页签里的「撤销这批」。

## 安全底线

- 只清类别白名单目录内、够老、未被占用、非重解析点的文件。
- `%DSH_HOME%`、用户文档/桌面/图片/视频/音乐、`System32`/`WinSxS`/`Program Files`/`ProgramData`、`.git`、卷根、symlink/junction 一律不清理。
- 系统文件（`pagefile.sys`、`swapfile.sys`、`hiberfil.sys`、`bootmgr`、`$MFT` 等）永不清理。
- 被占用（EBUSY/EPERM/EACCES）的文件跳过，不强删。
- 单批上限 50,000 文件 / 20 GiB；单文件 ≥ 8 GiB 需显式允许。
- 隔离区默认保留 14 天，仅作提醒；插件**不会**自动清空，清空需手动确认且不可恢复。

## 状态目录

```
%DSH_HOME%\disk-cleaner\
  config.json                  配置
  journal.ndjson               批次 / 撤销 / 清空 事件日志
  state.json                   最近一次扫描摘要
  quarantine\<batchId>\        隔离批次（manifest.json + files\）
```

## 安装与文档

- 安装 / 卸载 / 卸载后的数据清理：[INSTALL.md](INSTALL.md)
- 完整说明（类别表、配置表、工具表、安全模型、限制与验证状态）：[docs/DETAIL.zh.md](docs/DETAIL.zh.md) · [docs/DETAIL.md](docs/DETAIL.md)
- 版本记录：[CHANGELOG.md](CHANGELOG.md)

## 验证状态（摘要）

2026-12-09 在本机 DSH 桌面 GUI 实测（v1.0，28 个内置类别）：扫描命中 7.4 GB / 58,637 个文件（安全 1.3 GB、需确认 475.1 MB、仅信息 5.6 GB）；对「Windows 错误报告」执行隔离清理 16 个文件 / 717.1 KB，随后从历史页撤销，16 个文件全部按原路径恢复、隔离区清空。v1.1 新增的 26 个应用数据类别由单元测试 + 真实 Host 路由的 fixture 冒烟覆盖（附件/日志可隔离，`.db` 不动）；真实 GUI 尚未逐类点击。

**回收站模式的安全闸门已端到端验证**（本机回收站被策略关闭时，插件拒绝整批且文件未动）；成功送入回收站后的恢复链路未在本机验证（本机没有可用回收站）；永久删除模式未做真实的不可逆删除验证；卷标中文乱码修复需重启 DSH 后才在运行中的实例生效。详见 [docs/DETAIL.zh.md](docs/DETAIL.zh.md) 的「验证状态」。

## English

A Windows disk cleaner for DeepSeek Harness. It only touches known caches, temporary files, logs and leftovers, and moves everything into an undoable quarantine by default — never documents, the desktop, DSH sessions or system files. Scans are two-phase: scan produces a plan token, cleaning rescans and re-validates every file. Also ships large-file analysis, a duplicate detective, a space map, history, a safety-rules page, and nine `disk_*` agent tools. Windows only.

See [docs/DETAIL.md](docs/DETAIL.md) for the full category/configuration/tool tables, limits, and verification status.

## License

MIT