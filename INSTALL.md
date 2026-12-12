# 安装 / 卸载

> **内部分发包**：拿到的 `dsh-disk-cleaner-1.2.1.zip` 解压后，用 DSH「插件 → 添加插件」选择解压目录即可；tgz 用于归档/内网 npm。完整说明见 [docs/DISTRIBUTION.zh.md](docs/DISTRIBUTION.zh.md)。

包名 `@ouyangqiusheng/dsh-disk-cleaner`，面板 id `disk-cleaner`，仅支持 Windows（`process.platform === 'win32'`）。

## 要求

- DeepSeek Harness（桌面 GUI），Windows。
- Node.js ≥ 22（见 `package.json` 的 `engines`）。
- 无需额外 npm 依赖：`index.js` / `engine.js` / `store.js` / `policy.js` 只用 Node 内置模块，`client.js` 只用 DSH 提供的 `react`。

## 安装

插件以 **bundle 目录** 的形式安装，二选一：

1. **在 GUI 里安装（推荐）**：打开 DSH →「插件」→「添加插件」，选择本目录（`D:\agentWork\dsh-disk-cleaner`）。DSH 会自己完成包安装与 bundle 选址。
2. **让 Agent 用 `plugin_manager` 安装**：`action: install_bundle`，`target` 填本目录的**绝对路径**。它会执行包安装与 bundle 选择，不要再用 shell 手动改 profile 里的 `package.json` / `cordis.patch.yml`，也不要在 profile 目录里跑 pnpm。

安装后：

- 左侧栏出现「磁盘清理」按钮（`sidebar.panellist` 槽，order 42），点开就是全局面板。
- 打开面板后「清理」页签可见「开始扫描」即安装成功。
- 安装生效范围是整个 profile（所有会话），重启后仍在。

## 首次使用

1. 左侧栏「磁盘清理」→「清理」→「开始扫描」。
2. 扫描只统计、不删除；结果给出 `共 X · N 个文件` 与 `安全可清 / 需确认 / 仅信息` 三档。
3. 勾选类别，选「移到隔离区」，点「清理」→「确认清理」。
4. 需要反悔时在结果弹层或「历史」页签点「撤销这批」。

详细行为见 [docs/DETAIL.zh.md](docs/DETAIL.zh.md)。

## 状态目录与数据

插件的数据在 `%DSH_HOME%\disk-cleaner\`（`DSH_HOME` 未设置时是 `%USERPROFILE%\.dsh`）：

```
config.json         配置（详见 docs/DETAIL.zh.md 的配置表）
journal.ndjson      批次 / 撤销 / 清空 事件日志
state.json          最近一次扫描摘要
quarantine\         隔离区：<batchId>\manifest.json + files\<盘符>\<原路径>
tmp\                回收站模式的 PowerShell 临时清单与脚本
```

## 卸载 / 停用

- 在 DSH 的「插件」页停用或移除 `@ouyangqiusheng/dsh-disk-cleaner`。停用后面板、工具与路由都消失，但**不会删除** `%DSH_HOME%\disk-cleaner\`。
- 卸载只中止正在运行的任务；隔离区里的文件会原样留在磁盘上。
- 要彻底清除数据：先确认隔离区里没有想恢复的文件（隔离区内的文件只能通过插件的「撤销」恢复，手动删除 `quarantine\` 目录等于永久删除），再删除整个 `%DSH_HOME%\disk-cleaner\` 目录。

## 排障

| 现象 | 处理 |
| --- | --- |
| 面板显示「当前平台为 …，磁盘清理仅支持 Windows」 | 插件只支持 Windows；非 Windows 上扫描/清理按钮会被禁用（这是预期行为） |
| 「回收站」模式报「回收站不可用」 | 本机回收站被系统策略关闭（`NukeOnDelete=1`），插件按安全策略整批拒绝、不永久删除；改用「移到隔离区」 |
| 扫描结果里出现「N 处目录或文件无法读取（权限或占用）」 | 需要管理员权限或被进程占用；关闭相关程序、以管理员身份重启 DSH 后再扫 |
| 卷标显示为乱码（如 `ϵͳ`） | 卷标读取编码问题已修复，但需要**重启 DSH** 后才在运行中的实例生效；卷标仅用于展示 |
| 面板没有「磁盘清理」按钮 | 插件未启用；到「插件」页确认 `@ouyangqiusheng/dsh-disk-cleaner` 已启用并重启 DSH |

## 开发与自检

```
node --test test\policy.test.mjs test\engine.test.mjs
```

文档与图片资源：

- `docs/DETAIL.zh.md` / `docs/DETAIL.md`：详情页文档，首行是预览图。
- `docs/preview.svg`：唯一功能预览图（640×300，无文字，中英文共用）。
- `icon.svg`：256×256 图标（无文字）。