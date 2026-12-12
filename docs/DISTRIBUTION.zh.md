# 内部分发说明（dsh-disk-cleaner 1.2.1）

本文件面向拿到分发包的同事/测试同学。包名 `@ouyangqiusheng/dsh-disk-cleaner`，插件面板 id `disk-cleaner`，仅支持 **Windows** 上的 DeepSeek Harness 桌面版（DSH）。

## 分发包里有什么

```
dsh-disk-cleaner-1.2.1.zip          解压即用的插件目录（推荐分发这个）
dsh-disk-cleaner-1.2.1.tgz          npm pack 产物（归档 / 内网 npm 用）
SHA256SUMS.txt                      两个包的校验和
```

包内包含 Host/Client 代码、54 个显式类别 + 任意应用的自动发现规则、中英文 locale、图标、详情文档、安装文档、测试。运行时不依赖任何第三方 npm 包（只用 Node 内置模块与 DSH 提供的 React）。

## 安装方法 A：GUI 选择目录（推荐）

1. 把 `dsh-disk-cleaner-1.2.1.zip` 解压到任意本地目录，例如 `D:\DSH-Plugins\dsh-disk-cleaner-1.2.1`。
2. 打开 DSH → 左侧「**插件**」→「**添加插件**」。
3. 选择解压出来的目录（内有 `package.json` 的那一层）。
4. 安装后左侧栏出现「**磁盘清理**」，点开能看到「开始扫描」即成功。

说明：选目录由 DSH 自己完成包安装与 bundle 选址；不要手动改 profile 的 `package.json`，也不要在 profile 目录里跑 pnpm。

## 安装方法 B：让 Agent 装

对 DSH 里的 Agent 说：

> 用 plugin_manager 安装 `D:\DSH-Plugins\dsh-disk-cleaner-1.2.1` 这个 bundle 目录。

对应 `plugin_manager action=install_bundle, target=<解压目录的绝对路径>`。

## tgz 的用途

- 归档、版本比对、内网制品库上传。
- 若团队有内网 npm registry：维护者需要把 `package.json` 的 `private` 改成 `false`、把 scope `@local` 换成 registry 允许的 scope，再 `npm publish --registry <内网地址>`；装的时候再走 DSH 的「添加插件」或 `plugin_manager`。
- 不要直接在本机 profile 里用 `pnpm add <tgz>` 代替 DSH 的安装流程，容易与 Loader 的 bundle 层叠状态不一致。

## 环境与权限

- DSH 桌面版，Windows 10/11；Node.js ≥ 22（DSH 自带运行时即可）。
- 大部分类别普通权限即可；「Windows 日志 / 更新下载缓存 / NVIDIA OTA / Intel 着色器 / 刷机工具日志」等类别标了「需管理员」，非管理员会逐条跳过，不会报错中断。
- 清理默认进插件隔离区（`%DSH_HOME%\disk-cleaner\quarantine`），可从「历史」页整批撤销；回收站模式带探针闸门——本机回收站被策略关闭时会整批拒绝，不会悄悄永久删除。
- 不会发起任何网络请求；不做遥测；所有路径只在本机读取/删除。

## 升级 / 卸载

- 升级：停用旧插件（或先「移除」）→ 用新目录重新「添加插件」。插件状态目录 `%DSH_HOME%\disk-cleaner`（配置、journal、隔离区）不会被卸载删除；如果新版不兼容，先备份该目录。
- 卸载：插件页 → 移除 bundle。隔离区与历史仍保留在状态目录，需要时手动清理。
- 降级不保证兼容 `state.json`/journal，一般不需要。

## 校验与自检

1. 校验分发包：
   ```powershell
   Get-FileHash .\dsh-disk-cleaner-1.2.1.zip -Algorithm SHA256
   Get-FileHash .\dsh-disk-cleaner-1.2.1.tgz -Algorithm SHA256
   ```
   与 `SHA256SUMS.txt` 对比。
2. 解压后自检（可选，需要 Node ≥ 22）：
   ```powershell
   cd dsh-disk-cleaner-1.2.1
   node --check index.js
   node --check client.js
   node --test test/*.mjs
   ```
   单元测试应显示 32/32 通过（不需要 DSH 运行）。
3. 安装后功能自检：面板「开始扫描」只统计不删除；「分析」「历史」「规则」页签可打开；「清理」确认弹层能出现。

## 已知限制

- 仅 Windows；其它平台会显示不支持并禁用扫描。
- 「自动发现」按目录名推断（`auto-*` 类别），可能漏标/误标，全部默认不勾，需要人工确认。
- 回收站「成功入站后从回收站恢复」链路未在开发机验证（开发机回收站被策略关闭）；永久删除需配置允许，默认关闭。
- 英文界面下扫描数据/服务端提示仍为中文（面板外壳已双语）。
- 预览图/图标为原创 SVG；如需换公司视觉规范，替换 `icon.svg` 与 `docs/preview.svg` 并重打包。

## 重新打包（维护者）

在插件源码目录：

```powershell
npm pack --pack-destination dist
# 重命名 scoped 包：local-dsh-disk-cleaner-<ver>.tgz -> dsh-disk-cleaner-<ver>.tgz
# 解压 tgz 到 dist/dsh-disk-cleaner-<ver>，再：
Compress-Archive -Path dist/dsh-disk-cleaner-<ver> -DestinationPath dist/dsh-disk-cleaner-<ver>.zip
Get-FileHash dist\*.zip,dist\*.tgz -Algorithm SHA256 | Format-Table
```