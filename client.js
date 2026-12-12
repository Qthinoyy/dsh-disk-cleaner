/**
 * dsh-disk-cleaner — Web 清理面板（动态客户端模块，单文件，无构建）
 *
 * 形制与 `dsh-win-pulse/client.js` 一致：
 *   window.__ModuleLoader__.load({ id, factory(require) })
 * `factory` 返回 `{ inject: ['slots', 'locale'], apply }`。
 *
 * 挂载：
 *   - `main` 槽 keyed，key === 'disk-cleaner' → Panel；
 *   - `sidebar.panellist` 槽 list，id === 'disk-cleaner'，order 42 → PanelIcon。
 *
 * 数据：只读 `GET api/disk-cleaner.state`；动作走 `POST api/disk-cleaner.*`
 * （scan / clean / cancel / undo / purge / quarantine-paths / bigfiles /
 * duplicates / spacemap / reveal）。请求使用
 * `window.__DSH_TRANSPORT__?.fetch ?? window.fetch`（同源凭据）。
 *
 * 语言：`ctx.locale.register('diskCleaner', { zh, en })` 包在 `ctx.effect` 里；
 * 所有可见文字（含 title / aria-label）都走字典。
 *
 * 安全语义：面板只展示 Host 的扫描结果，不伪造进度、不假装已删除；
 * 清理默认「移到隔离区（可撤销）」，回收站与永久删除的文案严格区分。
 * 主题颜色只用 `--dsw-alias-*` token；CSS 类名全部 `dsk-` 前缀，
 * `<style>` 作为 React 元素随面板卸载一起消失。
 */

window.__ModuleLoader__.load({
  id: '@ouyangqiusheng/dsh-disk-cleaner',

  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    // ---------------------------------------------------------------------------------
    // 身份与常量
    // ---------------------------------------------------------------------------------

    /** 等于包名；同时是 main 槽 key 与侧边栏行 id。 */
    const PANEL_ID = 'disk-cleaner'
    const SLOT_MAIN = 'main'
    const SLOT_SIDEBAR_LIST = 'sidebar.panellist'
    const PANEL_ORDER = 42

    /** 语言命名空间；同时用于 `ctx.locale.register`。 */
    const NS = 'diskCleaner'

    /** Host 路由前缀：浏览器路径为 `api/disk-cleaner.<name>`。 */
    const ROUTE = 'disk-cleaner'

    /** 任务运行中 700ms 一次状态轮询；空闲 3s 一次。 */
    const POLL_ACTIVE_MS = 700
    const POLL_IDLE_MS = 3000

    /** Host 的明细上限（契约 4.1）。 */
    const MAX_ITEMS = 200

    /** 清理方式。 */
    const MODES = ['quarantine', 'recycle', 'delete']

    /** 类别分组显示顺序（契约 4.1 group 枚举）。 */
    const GROUP_ORDER = ['temp', 'browser', 'gpu', 'dev', 'system', 'app', 'appcache', 'appdata', 'legacy', 'large', 'info']

    const GROUP_LABEL_KEYS = {
      temp: 'scan.group.temp',
      browser: 'scan.group.browser',
      gpu: 'scan.group.gpu',
      dev: 'scan.group.dev',
      system: 'scan.group.system',
      app: 'scan.group.app',
      appcache: 'scan.group.appcache',
      appdata: 'scan.group.appdata',
      legacy: 'scan.group.legacy',
      large: 'scan.group.large',
      info: 'scan.group.info',
    }

    const RISK_KEYS = {
      safe: 'scan.risk.safe',
      review: 'scan.risk.review',
      info: 'scan.risk.info',
    }

    // 自动发现应用数据类别的展示阈值：小于 5 MB 的自动项不占界面（仍在计划里，勾不到）。
    const AUTO_MIN_BYTES = 5 * 1024 * 1024
    const isAutoCategory = (category) => !!(category && String(category.id).startsWith('auto-'))

    const MODE_KEYS = {
      quarantine: 'mode.quarantine',
      recycle: 'mode.recycle',
      delete: 'mode.delete',
    }

    const MODE_HINT_KEYS = {
      quarantine: 'mode.quarantineHint',
      recycle: 'mode.recycleHint',
      delete: 'mode.deleteHint',
    }

    const JOB_KEYS = {
      scan: 'job.scan',
      clean: 'job.clean',
      bigfiles: 'job.bigfiles',
      duplicates: 'job.duplicates',
      spacemap: 'job.spacemap',
      purge: 'job.purge',
      undo: 'job.undo',
    }

    const PHASE_KEYS = {
      walk: 'phase.walk',
      hash: 'phase.hash',
      stage: 'phase.stage',
      done: 'phase.done',
    }

    const BIG_KIND_KEYS = {
      installer: 'big.kind.installer',
      video: 'big.kind.video',
      archive: 'big.kind.archive',
      image: 'big.kind.image',
      document: 'big.kind.document',
      backup: 'big.kind.backup',
      database: 'big.kind.database',
      cache: 'big.kind.cache',
      other: 'big.kind.other',
    }

    /** 分析页根目录预设；路径由 `deriveRootHints` 从 state 推断。 */
    const ROOT_DEFS = [
      { key: 'downloads', labelKey: 'big.root.downloads' },
      { key: 'desktop', labelKey: 'big.root.desktop' },
      { key: 'documents', labelKey: 'big.root.documents' },
      { key: 'videos', labelKey: 'big.root.videos' },
      { key: 'pictures', labelKey: 'big.root.pictures' },
      { key: 'profile', labelKey: 'big.root.profile' },
    ]

    // ---------------------------------------------------------------------------------
    // 文案
    // ---------------------------------------------------------------------------------

    const zh = {
      panelLabel: '磁盘清理',
      title: '磁盘清理',
      tagline: '只清白名单缓存，默认进隔离区，随时可撤销',

      'tab.clean': '清理',
      'tab.analyze': '分析',
      'tab.history': '历史',
      'tab.rules': '规则',

      'status.loading': '正在读取磁盘状态…',
      'status.loadFailed': '状态读取失败',
      'status.unsupported': '当前平台为 {platform}，磁盘清理仅支持 Windows；清理与扫描按钮已禁用。',
      'status.refreshing': '正在刷新…',
      'status.ready': '已就绪',
      'status.lastScan': '上次扫描 {time}',
      'status.neverScanned': '尚未扫描',
      'status.running': '任务运行中',

      'action.refresh': '刷新',
      'action.retry': '重试',
      'action.scan': '开始扫描',
      'action.rescan': '重新扫描',
      'action.cancel': '取消',
      'action.cancelJob': '取消任务',
      'action.close': '关闭',
      'action.confirm': '确认',
      'action.undo': '撤销',
      'action.purge': '清空隔离区',
      'action.reveal': '在资源管理器中显示',
      'action.dismiss': '知道了',
      'action.add': '添加',
      'action.remove': '移除',
      'action.working': '处理中…',

      'aria.panel': '磁盘清理面板',
      'aria.tabs': '功能页签',
      'aria.tab': '{label}页签',
      'aria.refresh': '刷新磁盘状态',
      'aria.scan': '扫描白名单缓存目录',
      'aria.cancelJob': '取消当前任务',
      'aria.closeNotice': '关闭提示',
      'aria.closeModal': '关闭确认弹层',
      'aria.healthRing': '磁盘健康分 {score}',
      'aria.volumeBar': '{mount} 已使用 {pct}',
      'aria.selectCategory': '选择类别：{title}',
      'aria.expandCategory': '展开类别明细：{title}',
      'aria.collapseCategory': '收起类别明细：{title}',
      'aria.revealPath': '在资源管理器中显示：{path}',
      'aria.modeGroup': '选择清理方式',
      'aria.ackPermanent': '我明白永久删除不可恢复',
      'aria.selectFile': '选择文件：{path}',
      'aria.dupSelectFile': '选择要移入隔离区的重复文件：{path}',
      'aria.selectAll': '全选可清理类别',
      'aria.selectNone': '清空类别勾选',
      'aria.customRoot': '自定义扫描根目录',
      'aria.undoBatch': '撤销批次 {id}',
      'aria.purge': '永久清空隔离区',

      'common.none': '—',
      'common.unknown': '未知',
      'common.never': '从未',
      'common.files': '{n} 个文件',
      'common.items': '{n} 项',
      'common.days': '{days} 天',
      'common.loading': '加载中…',

      'notice.error': '操作失败：{message}',
      'notice.networkError': '网络请求失败：{message}',
      'notice.httpError': 'HTTP {status}：服务未返回可读错误',
      'notice.scanStarted': '扫描已开始；完成后会自动刷新，扫描本身不会删除任何文件。',
      'notice.scanDone': '扫描完成，可以勾选类别并清理了。',
      'notice.cleanStarted': '清理任务已开始；完成后会显示结果与撤销入口。',
      'notice.cleanDone': '清理完成：{n} 个文件，{size}。',
      'notice.jobCancelled': '任务已取消；已统计的部分结果不会保留。',
      'notice.jobError': '任务失败：{message}',
      'notice.cancelRequested': '已请求取消当前任务。',
      'notice.cancelNothing': '当前没有正在运行的任务。',
      'notice.noSelection': '请先勾选要清理的类别。',
      'notice.noPlan': '请先完成一次扫描，取得计划指纹后再清理。',
      'notice.permanentDenied': '配置未允许永久删除；请改用隔离区或回收站。',
      'notice.permanentNeedsAck': '永久删除前必须勾选「我明白不可恢复」。',
      'notice.revealed': '已在资源管理器中定位。',
      'notice.undoDone': '撤销完成：恢复 {n} 个文件。',
      'notice.undoPartial': '撤销部分完成：恢复 {n} 个，失败 {failed} 个。',
      'notice.purgeDone': '已清空 {n} 个批次，释放 {size}。',
      'notice.quarantineStarted': '已提交 {n} 个文件移入隔离区；可在历史页查看批次并撤销。',
      'notice.bigStarted': '大文件扫描已开始。',
      'notice.dupStarted': '重复文件比对已开始。',
      'notice.mapStarted': '空间地图统计已开始。',
      'notice.busyJob': '已有任务在运行，请等待完成或先取消。',
      'notice.invalidRoot': '路径必须是已存在的 Windows 绝对路径，例如 D:\\Backup。',
      'notice.noRoot': '没有可用的根目录；将按 Host 默认目录扫描。',
      'notice.tooManyPaths': '一次最多移入隔离区 {n} 个文件，请减少勾选。',
      'notice.purgeEmpty': '隔离区为空，没有可清空的内容。',
      'notice.purgePartial': '已删除 {n} 个批次（释放 {size}）；{failed} 个批次仍有文件被占用或无权限（{reason}），未删干净，关闭相关程序后再试。',
      'notice.purgePartialHolder': '已删除 {n} 个批次（释放 {size}）；还剩 {failed} 个批次删不掉，文件正被「{holder}」占用。关闭该程序后再点「清空隔离区」。',
      'notice.mapRootMissing': 'Host 未提供该根目录，将按默认用户主目录统计。',

      'volume.title': '卷容量',
      'volume.free': '剩余 {size}',
      'volume.total': '共 {size}',
      'volume.used': '已用 {pct}',
      'volume.labelFallback': '本地磁盘',
      'volume.empty': '没有读取到卷信息',

      'health.title': '磁盘健康',
      'health.score': '健康分',
      'health.free': '剩余空间占比 {pct}',
      'health.junk': '可估算垃圾 {size}',
      'health.junkNone': '尚无可估算的垃圾占用',
      'health.tips': '提示',
      'health.empty': '没有健康信息',

      'scan.heading': '扫描结果',
      'scan.hint': '白名单目录 + 年龄阈值 + 保护路径三重过滤；扫描不会删除任何文件。',
      'scan.empty': '还没有扫描结果',
      'scan.emptyHint': '点「开始扫描」评估白名单缓存目录；扫描只统计，不删除。',
      'scan.totals': '共 {size} · {files} 个文件',
      'scan.safe': '安全可清 {size}',
      'scan.review': '需确认 {size}',
      'scan.info': '仅信息 {size}',
      'scan.protected': '未纳入本次清理 {n} 项（未达年龄/受保护/占用）',
      'scan.errorsSummary': '有 {n} 个类别遇到权限/占用，部分子目录未统计（不影响已统计的可清理项）',
      'scan.excludedSamples': '其中被安全规则拦下的示例',
      'confirm.recheckSkipped': '复检未通过（占用/权限/规则）',
      'bar.cleanPermanent': '永久删除',
      'confirm.goDelete': '确认永久删除',
      'bar.disabled.permanentReview': '永久删除只允许「安全」类别；请取消勾选需确认类别，或改用隔离区',
      'bar.disabled.staleScan': '扫描结果已超过 30 分钟，请重新扫描',
      'notice.quarantineDone': '已移入隔离区 {n} 个文件（{size}），可在历史页整批撤销',
      'notice.quarantinePartial': '已移入 {n} 个，{failed} 个被安全规则拒绝（受保护/占用/无权限）',
      'notice.quarantineNone': '没有文件被移入：{failed} 个都被安全规则拒绝（受保护/占用/无权限）',
      'notice.quarantineFailed': '手动隔离失败：{message}',
      'notice.jobTimeout': '任务等待超时；请刷新面板查看真实结果，不要重复提交。',
      'notice.cleanNothing': '没有文件被处理：可能未满最小年龄、被占用或受保护；详见下方结果卡。',
      'notice.cleanCancelledPartial': '已取消，但已处理 {n} 个文件（{size}）；可在下方结果或历史页撤销',
      'notice.rescanning': '正在重新统计清理后的占用…',
      'history.state.purged': '已清空',
      'history.state.corrupted': '残留（缺清单，只能清空）',
      'scan.warnings': '扫描提示',
      'scan.age': '扫描于 {time}',
      'scan.duration': '耗时 {seconds} 秒',
      'scan.plan': '计划指纹',
      'scan.planHint': '清理时 Host 会重新扫描并复核每个文件，不使用旧路径盲删。',
      'scan.categoryCount': '{n} 个类别',
      'scan.selectSafe': '勾选所有安全项',
      'scan.selectReview': '勾选所有需确认项',
      'aria.selectReview': '勾选所有需确认类别',
      'scan.clearSelection': '清空勾选',
      'scan.noneSelected': '暂未勾选',
      'scan.selectedHint': '默认只勾选「安全」类别；「需确认」类别要先勾选（点标题或复选框）才会随「清理」执行，仅信息类别不可勾选。',
      'scan.cardToggleHint': '点击标题也可以勾选/取消',
      'scan.reviewGroupHint': '需先勾选，才会随「清理」执行',
      'scan.staleBanner': '上次扫描于 {time}，已超过 30 分钟；清理按钮会被禁用，请先重新扫描。',
      'scan.itemsLimit': '仅显示前 {n} 条',
      'scan.itemsTotal': '共 {n} 个文件，明细按大小降序',
      'scan.sizeOnly': '仅统计大小，不收集明细',
      'scan.noItems': '没有可显示的明细（可能都太新、被占用或属于仅信息类别）',
      'scan.truncated': '结果被截断',
      'scan.skipped': '跳过 {n}',
      'scan.denied': '拒绝 {n}',
      'scan.requiresAdmin': '需要管理员',
      'scan.minAge': '最小年龄 {days} 天',
      'scan.expand': '展开明细',
      'scan.collapse': '收起明细',
      'scan.risk.safe': '安全',
      'scan.risk.review': '需确认',
      'scan.risk.info': '仅信息',
      'scan.group.temp': '临时文件',
      'scan.group.browser': '浏览器缓存',
      'scan.group.gpu': '显卡缓存',
      'scan.group.dev': '开发工具',
      'scan.group.system': '系统缓存',
      'scan.group.app': '应用文件',
      'scan.group.appcache': '应用缓存与日志（需确认）',
      'scan.group.appdata': '应用数据大件（需确认）',
      'scan.group.legacy': '旧版本与更新包（需确认）',
      'scan.group.large': '大文件',
      'scan.group.info': '仅信息',
      'scan.group.other': '其它',
      'scan.noItemsForInfo': '此类内容只展示占用，不参与清理。',

      'job.scan': '扫描',
      'job.clean': '清理',
      'job.bigfiles': '大文件扫描',
      'job.duplicates': '重复文件比对',
      'job.spacemap': '空间统计',
      'job.purge': '清空隔离区',
      'job.undo': '撤销',
      'phase.walk': '枚举文件',
      'phase.hash': '计算哈希',
      'phase.stage': '移入隔离区',
      'phase.done': '收尾',
      'job.progress': '{done} / {total}',
      'job.current': '当前：{path}',
      'job.bytes': '已处理 {size}',

      'bar.selected': '已选 {size} · {n} 项',
      'bar.none': '尚未勾选任何类别',
      'bar.mode': '清理方式',
      'bar.ack': '我明白将永久删除选中的 {n} 个文件且不可恢复',
      'bar.clean': '清理',
      'bar.protectedSkipped': '未纳入本次清理 {n} 项',
      'bar.disabled.noSelection': '先勾选要清理的类别',
      'bar.disabled.noPlan': '先扫描一次以生成计划指纹',
      'bar.disabled.busy': '当前有任务在运行，完成或取消后才能清理',
      'bar.disabled.platform': '仅支持 Windows',
      'bar.disabled.permanent': '配置未允许永久删除，请改用隔离区或回收站',
      'bar.disabled.ack': '永久删除前需勾选「我明白不可恢复」',
      'bar.modeHint': '{mode}：{hint}',

      'mode.quarantine': '移到隔离区',
      'mode.recycle': '移到回收站',
      'mode.delete': '永久删除',
      'mode.quarantineHint': '默认方式，文件移入插件隔离区，可在历史页整批撤销',
      'mode.recycleHint': '文件移入 Windows 回收站；若本机回收站被策略关闭，会整批拒绝而不是永久删除',
      'mode.deleteHint': '不可恢复，需配置允许并二次勾选确认（仅限「安全」类别）',

      'confirm.cleanTitle': '确认清理',
      'confirm.files': '文件数',
      'confirm.bytes': '字节数',
      'confirm.mode': '清理方式',
      'confirm.protected': '复检未通过（占用/权限/规则）',
      'confirm.plan': '计划指纹',
      'confirm.warningQuarantine': '文件将移入插件隔离区，可在历史页整批撤销。',
      'confirm.warningRecycle': '文件将移入 Windows 回收站，可从回收站恢复；插件不负责撤销。若本机回收站被关闭，Host 会整批拒绝，不会永久删除。',
      'confirm.warningDelete': '永久删除不可恢复！文件不会进入隔离区或回收站。',
      'confirm.deleteAck': '已勾选「我明白不可恢复」',
      'confirm.deleteNoAck': '尚未勾选「我明白不可恢复」',
      'confirm.go': '确认清理',
      'confirm.cancel': '取消',
      'confirm.escape': '按 Esc 关闭',
      'confirm.undoTitle': '确认撤销',
      'confirm.undoText': '将恢复 {n} 个文件（{size}）到原路径；若原路径已有同名文件，会改写为 .restored-<时间>，不覆盖现有文件。',
      'confirm.undoGo': '确认撤销',
      'confirm.purgeTitle': '确认清空隔离区',
      'confirm.purgeText': '将永久删除隔离区里的 {batches} 个批次、{files} 个文件（{size}），不可恢复。',
      'confirm.purgeGo': '永久清空',
      'confirm.quarantineTitle': '确认移入隔离区',
      'confirm.quarantineText': '将把 {n} 个文件（{size}）移入隔离区，稍后可在历史页撤销。',
      'confirm.quarantineGo': '移入隔离区',

      'result.title': '清理结果',
      'result.batch': '批次',
      'result.mode': '方式',
      'result.bytes': '已处理字节',
      'result.files': '文件数',
      'result.failed': '失败',
      'result.skipped': '跳过',
      'result.truncated': '达到上限，部分文件未处理',
      'result.restorable': '隔离区批次，可整批撤销',
      'result.notRestorable': '此方式不可由插件撤销',
      'result.breakdown': '按类别',
      'result.errors': '失败明细',
      'result.noErrors': '没有失败文件。',
      'result.errorsMore': '另有 {n} 条失败未显示',
      'result.undo': '撤销这批',
      'result.close': '关闭结果',
      'result.continue': '继续清理',
      'result.quarantineRestorable': '可在历史页随时撤销',
      'result.barInfo': '已处理 {n} 个文件（{size}）',
      'result.barOk': '失败 0 · 可在历史页撤销',
      'result.barFailed': '失败 {n} 个，详见结果卡',
      'reason.tooYoung': '未达最小年龄',
      'reason.protected': '受保护路径',
      'reason.outside': '不在类别目录内',
      'reason.reparse': '重解析点（不跟随）',
      'reason.directory': '目录（只删文件）',
      'reason.tooLarge': '文件过大',
      'reason.statFailed': '无法读取',
      'reason.locked': '被占用/无权限',
      'reason.gone': '已不存在',
      'reason.userFile': '用户文档受保护',

      'big.title': '大文件',
      'big.hint': '扫描指定目录里的超大文件；结果只展示，不会自动移动或删除。',
      'big.roots': '扫描根目录',
      'big.root.downloads': '下载',
      'big.root.desktop': '桌面',
      'big.root.documents': '文档',
      'big.root.videos': '视频',
      'big.root.pictures': '图片',
      'big.root.profile': '用户主目录',
      'big.root.custom': '自定义绝对路径',
      'big.root.add': '添加路径',
      'big.root.addHint': '例如 D:\\Backup（只允许已存在的本地目录）',
      'big.root.remove': '移除 {path}',
      'big.root.unavailable': 'Host 未提供该目录，暂时禁用',
      'big.rootsEmpty': '未勾选根目录时按 Host 默认目录扫描。',
      'big.minMb': '最小大小（MB）',
      'big.minMbHint': '默认取配置 bigFileMinMB',
      'big.scan': '扫描大文件',
      'big.total': '共 {size} · {n} 个文件',
      'big.selected': '已选 {size} · {n} 个',
      'big.selectAll': '全选结果',
      'big.selectNone': '清空选择',
      'big.quarantine': '移入隔离区（{n}）',
      'big.empty': '还没有大文件结果',
      'big.emptyHint': '选择根目录与最小大小，然后点「扫描大文件」。',
      'big.truncated': '结果达到上限，已截断',
      'big.denied': '{n} 个路径被拒绝（无权限或受保护）',
      'big.col.path': '路径',
      'big.col.size': '大小',
      'big.col.modified': '修改时间',
      'big.col.kind': '类型',
      'big.kind.installer': '安装包',
      'big.kind.video': '视频',
      'big.kind.archive': '压缩包',
      'big.kind.image': '图片',
      'big.kind.document': '文档',
      'big.kind.backup': '备份',
      'big.kind.database': '数据库',
      'big.kind.cache': '缓存',
      'big.kind.other': '其它',
      'big.disabled.busy': '当前有任务在运行',
      'big.disabled.platform': '仅支持 Windows',
      'big.disabled.none': '先勾选要处理的文件',

      'dup.title': '重复文件',
      'dup.hint': '按内容哈希分组；默认不勾选。勾选的文件会移入隔离区（不是永久删除）。',
      'dup.usesRoots': '扫描范围：{n} 个根目录，≥ {mb} MB（与「大文件」区共用设置）',
      'dup.scan': '查找重复文件',
      'dup.total': '浪费 {size} · {n} 组',
      'dup.group': '{n} 个相同文件 · 每个 {size}',
      'dup.wasted': '可省 {size}',
      'dup.scanned': '参与比对 {n} 个文件',
      'dup.empty': '还没有重复文件结果',
      'dup.emptyHint': '选择根目录与最小大小，然后点「查找重复文件」。',
      'dup.selected': '已选 {n} 个文件（{size}）',
      'dup.action': '移入隔离区（{n}）',
      'dup.truncated': '结果达到上限，已截断',
      'dup.keepHint': '建议每组至少保留一份；这里只移动你勾选的副本。',
      'dup.keepOne': '每组至少保留一份：最后一份不可再勾选',
      'dup.disabled.busy': '当前有任务在运行',
      'dup.disabled.platform': '仅支持 Windows',

      'map.title': '空间地图',
      'map.hint': '按目录汇总占用，最多展示 30 条；只读统计。',
      'map.root': '统计根目录',
      'map.build': '生成空间地图',
      'map.total': '总占用 {size}',
      'map.empty': '还没有空间地图',
      'map.emptyHint': '选择一个根目录，然后点「生成空间地图」。',
      'map.entry': '{files} 个文件',
      'map.partial': '预算用尽，结果为部分统计',
      'map.other': '其它（未展开）',
      'map.disabled.busy': '当前有任务在运行',
      'map.disabled.platform': '仅支持 Windows',

      'history.title': '清理历史',
      'history.hint': '每次清理、撤销、清空隔离区都会写入 journal；这里显示最近记录。',
      'history.empty': '还没有历史记录',
      'history.emptyHint': '完成一次清理后，批次会出现在这里。',
      'history.col.time': '时间',
      'history.col.mode': '方式',
      'history.col.size': '大小',
      'history.col.files': '文件数',
      'history.col.trigger': '触发者',
      'history.col.state': '状态',
      'history.col.action': '操作',
      'history.event.batch': '清理',
      'history.event.undo': '撤销',
      'history.event.purge': '清空',
      'history.trigger.ui': '面板',
      'history.trigger.tool': '工具',
      'history.trigger.other': '其它',
      'history.state.restored': '已撤销',
      'history.state.restorable': '可撤销',
      'history.state.notRestorable': '不可撤销',
      'history.undo': '撤销',
      'history.purge': '清空隔离区',
      'history.purgeHint': '清空会永久删除隔离区文件，不可恢复；被程序占用的文件不会被强删，会保留并提示重试。',
      'history.quarantine': '隔离区：{n} 个批次 · {size} · {files} 个文件',
      'history.batches': '批次数',
      'history.quarantineEmpty': '隔离区为空',
      'history.retention': '建议 {days} 天内处理',
      'history.batchId': '批次 {id}',
      'history.notes': '备注：{notes}',
      'history.refresh': '刷新历史',
      'history.purgeEmpty': '隔离区为空，没有可清空的内容',
      'history.openDir': '打开隔离目录',
      'history.openDirHint': '在资源管理器中打开隔离目录；删不掉的残留可以在这里手动处理',
      'history.disabled.busy': '当前有任务在运行',
      'history.restoredInfo': '恢复 {n} 个，失败 {failed} 个',
      'history.purgedInfo': '清空 {n} 个批次 · {size}',

      'rules.title': '安全规则',
      'rules.hint': '这些规则在 Host 侧强制执行；面板只做展示，不能放宽。',
      'rules.safetyTitle': '安全模型摘要',
      'rules.s1': 'S1 白名单：文件必须落在某个类别 roots 内（路径段包含判断，大小写不敏感）才可能被清理。',
      'rules.s2': 'S2 保护清单：DSH 目录、用户文档/桌面/图片/视频/音乐、系统关键目录、.git/.svn/.hg、卷根、重解析点永不清扫删除。',
      'rules.s3': 'S3 年龄与占用：mtime 必须达到类别最小年龄；被占用或无权限的文件跳过，绝不强删。',
      'rules.s4': 'S4 两段式：清理必须带 planToken 且 confirm=true；执行前重新扫描并逐文件复核，不按旧路径盲删。',
      'rules.s5': 'S5 默认隔离：默认 mode=quarantine，可整批撤销；回收站走系统回收站；永久删除仅在配置允许时开放。',
      'rules.s6': 'S6 仅信息类别：回收站、旧系统、休眠/虚拟内存、微信/QQ 文件等 risk=info / action=info 的类别永远不可清理。',
      'rules.s7': 'S7 上限：单批最多 {files} 个文件、{size}；单文件 ≥ 8 GiB 需显式 allowHuge。',
      'rules.s8': 'S8 可追溯：每次执行、撤销、清空隔离区都写 journal.ndjson。',
      'rules.s9': 'S9 系统文件：pagefile.sys、swapfile.sys、hiberfil.sys、bootmgr、ntldr、$MFT 等绝不清理。',
      'rules.protectedTitle': '保护路径',
      'rules.protectedHint': '以下路径永不被自动清理；手动隔离默认拒绝。',
      'rules.extraProtected': '配置追加的保护路径',
      'rules.protectedNone': '没有额外保护路径',
      'rules.p.dsh': '%DSH_HOME%：会话、技能、profile、附件',
      'rules.p.user': '%USERPROFILE%\\Documents / Desktop / Pictures / Videos / Music（自动清理永不进入，手动隔离默认拒绝）',
      'rules.p.system': '%SystemRoot% 下的 System32、SysWOW64、WinSxS、System32\\config、Boot、Fonts',
      'rules.p.program': 'C:\\Program Files、C:\\Program Files (x86)、C:\\ProgramData（仅白名单类别列出的子路径例外）',
      'rules.p.vcs': '任何 .git、.svn、.hg 目录',
      'rules.p.root': '任何卷根（C:\\）与 %USERPROFILE% 根本身',
      'rules.p.reparse': '任何 reparse point（symlink / junction），不跟随、不删除',
      'rules.p.systemfiles': 'pagefile.sys、swapfile.sys、hiberfil.sys、bootmgr、ntldr、$MFT 等系统文件',
      'rules.categoriesTitle': '类别清单',
      'rules.col.title': '类别',
      'rules.col.minAge': '最小年龄',
      'rules.col.risk': '风险',
      'rules.col.action': '动作',
      'rules.col.reason': '说明',
      'rules.action.clean': '可清理',
      'rules.action.info': '仅信息',
      'rules.action.other': '不可清理',
      'rules.quarantineTitle': '隔离区策略',
      'rules.retention': '隔离区保留提醒',
      'rules.retentionValue': '{days} 天（仅提醒，不会自动删除）',
      'rules.minAgeGlobal': '全局最小年龄',
      'rules.maxBatch': '单批上限',
      'rules.maxBatchValue': '{files} 个文件 / {size}',
      'rules.permanent': '永久删除',
      'rules.userFiles': '用户文档手动隔离',
      'rules.huge': '超大文件（≥ 8 GiB）',
      'rules.on': '已允许',
      'rules.off': '未允许',
      'rules.offDefault': '默认拒绝',
      'rules.denied': '已拒绝',
      'rules.quarantineDir': '隔离目录',
      'rules.quarantineStats': '{n} 个批次 · {size}',
      'rules.categoryCount': '共 {n} 个类别',
      'rules.platform': '执行平台：仅 Windows',

      'footer.version': 'v{version}',
      'footer.safety': '默认隔离可撤销 · 两段式确认 · 绝不盲删',
      'footer.count': '{n} 个类别',
      'footer.quarantine': '隔离区 {size}',
    }

    const en = {
      panelLabel: 'Disk Cleaner',
      title: 'Disk Cleaner',
      tagline: 'Whitelisted caches only · quarantine by default · undo anytime',

      'tab.clean': 'Clean',
      'tab.analyze': 'Analyze',
      'tab.history': 'History',
      'tab.rules': 'Rules',

      'status.loading': 'Reading disk state…',
      'status.loadFailed': 'Failed to read state',
      'status.unsupported': 'Current platform is {platform}; disk cleaning is Windows-only. Scan and clean are disabled.',
      'status.refreshing': 'Refreshing…',
      'status.ready': 'Ready',
      'status.lastScan': 'Last scan {time}',
      'status.neverScanned': 'Not scanned yet',
      'status.running': 'Job running',

      'action.refresh': 'Refresh',
      'action.retry': 'Retry',
      'action.scan': 'Start scan',
      'action.rescan': 'Scan again',
      'action.cancel': 'Cancel',
      'action.cancelJob': 'Cancel job',
      'action.close': 'Close',
      'action.confirm': 'Confirm',
      'action.undo': 'Undo',
      'action.purge': 'Empty quarantine',
      'action.reveal': 'Show in Explorer',
      'action.dismiss': 'Dismiss',
      'action.add': 'Add',
      'action.remove': 'Remove',
      'action.working': 'Working…',

      'aria.panel': 'Disk Cleaner panel',
      'aria.tabs': 'Feature tabs',
      'aria.tab': '{label} tab',
      'aria.refresh': 'Refresh disk state',
      'aria.scan': 'Scan whitelisted cache directories',
      'aria.cancelJob': 'Cancel the current job',
      'aria.closeNotice': 'Dismiss notice',
      'aria.closeModal': 'Close confirmation dialog',
      'aria.healthRing': 'Disk health score {score}',
      'aria.volumeBar': '{mount} is {pct} used',
      'aria.selectCategory': 'Select category: {title}',
      'aria.expandCategory': 'Expand details for {title}',
      'aria.collapseCategory': 'Collapse details for {title}',
      'aria.revealPath': 'Show in Explorer: {path}',
      'aria.modeGroup': 'Choose cleaning mode',
      'aria.ackPermanent': 'I understand permanent deletion cannot be undone',
      'aria.selectFile': 'Select file: {path}',
      'aria.dupSelectFile': 'Select duplicate to quarantine: {path}',
      'aria.selectAll': 'Select all cleanable categories',
      'aria.selectNone': 'Clear category selection',
      'aria.customRoot': 'Custom scan root',
      'aria.undoBatch': 'Undo batch {id}',
      'aria.purge': 'Permanently empty quarantine',

      'common.none': '—',
      'common.unknown': 'Unknown',
      'common.never': 'Never',
      'common.files': '{n} files',
      'common.items': '{n} items',
      'common.days': '{days} days',
      'common.loading': 'Loading…',

      'notice.error': 'Action failed: {message}',
      'notice.networkError': 'Network request failed: {message}',
      'notice.httpError': 'HTTP {status}: server returned no readable error',
      'notice.scanStarted': 'Scan started; the panel refreshes automatically when done. Scanning deletes nothing.',
      'notice.scanDone': 'Scan complete. Select categories to clean.',
      'notice.cleanStarted': 'Cleaning started; results and undo will appear when it finishes.',
      'notice.cleanDone': 'Cleaning finished: {n} files, {size}.',
      'notice.jobCancelled': 'Job cancelled; partial statistics are discarded.',
      'notice.jobError': 'Job failed: {message}',
      'notice.cancelRequested': 'Cancellation requested.',
      'notice.cancelNothing': 'No job is running.',
      'notice.noSelection': 'Select at least one category first.',
      'notice.noPlan': 'Run a scan first to obtain a plan token.',
      'notice.permanentDenied': 'Permanent deletion is disabled by config; use quarantine or Recycle Bin.',
      'notice.permanentNeedsAck': 'Check “I understand it cannot be undone” before permanent deletion.',
      'notice.revealed': 'Located in Explorer.',
      'notice.undoDone': 'Undo complete: {n} files restored.',
      'notice.undoPartial': 'Undo partially complete: {n} restored, {failed} failed.',
      'notice.purgeDone': 'Emptied {n} batches, freed {size}.',
      'notice.quarantineStarted': 'Submitted {n} files to quarantine; see History to undo.',
      'notice.bigStarted': 'Large file scan started.',
      'notice.dupStarted': 'Duplicate scan started.',
      'notice.mapStarted': 'Space map started.',
      'notice.busyJob': 'Another job is running; wait for it or cancel it first.',
      'notice.invalidRoot': 'Path must be an existing absolute Windows path, e.g. D:\\Backup.',
      'notice.noRoot': 'No root available; Host defaults will be used.',
      'notice.tooManyPaths': 'At most {n} files can be quarantined at once; reduce the selection.',
      'notice.purgeEmpty': 'Quarantine is empty.',
      'notice.purgePartial': 'Removed {n} batches ({size}); {failed} batches still hold files that are in use or not permitted ({reason}). Close the program and try again.',
      'notice.purgePartialHolder': 'Removed {n} batches ({size}); {failed} batches cannot be deleted because the files are held by “{holder}”. Close it and press Empty quarantine again.',
      'notice.mapRootMissing': 'Host did not provide that root; the default user profile will be used.',

      'volume.title': 'Volumes',
      'volume.free': '{size} free',
      'volume.total': '{size} total',
      'volume.used': '{pct} used',
      'volume.labelFallback': 'Local disk',
      'volume.empty': 'No volume information',

      'health.title': 'Disk health',
      'health.score': 'Health score',
      'health.free': '{pct} free',
      'health.junk': 'Estimated junk {size}',
      'health.junkNone': 'No estimated junk yet',
      'health.tips': 'Tips',
      'health.empty': 'No health information',

      'scan.heading': 'Scan result',
      'scan.hint': 'Whitelisted roots + minimum age + protected paths. Scanning deletes nothing.',
      'scan.empty': 'No scan result yet',
      'scan.emptyHint': 'Click “Start scan” to evaluate whitelisted cache directories. It only measures.',
      'scan.totals': '{size} · {files} files',
      'scan.safe': 'Safe {size}',
      'scan.review': 'Review {size}',
      'scan.info': 'Info only {size}',
      'scan.protected': '{n} excluded from this scan (too young / protected / in use)',
      'scan.errorsSummary': '{n} categories hit permission/in-use errors; some subfolders were not measured (measured cleanable items are unaffected)',
      'scan.excludedSamples': 'Examples blocked by safety rules',
      'confirm.recheckSkipped': 'Re-check failed (in use / permission / rules)',
      'bar.cleanPermanent': 'Delete permanently',
      'confirm.goDelete': 'Delete permanently',
      'bar.disabled.permanentReview': 'Permanent deletion allows only safe categories; uncheck review categories or use quarantine',
      'bar.disabled.staleScan': 'The scan is over 30 minutes old; scan again',
      'notice.quarantineDone': 'Moved {n} files ({size}) to quarantine; undo from History',
      'notice.quarantinePartial': 'Moved {n}; {failed} were refused by safety rules (protected / in use / no permission)',
      'notice.quarantineNone': 'Nothing was moved: all {failed} paths were refused by safety rules',
      'notice.quarantineFailed': 'Manual quarantine failed: {message}',
      'notice.jobTimeout': 'Timed out waiting for the job; refresh the panel to see the real result instead of resubmitting.',
      'notice.cleanNothing': 'Nothing was processed: the candidates may be too young, in use or protected; see the result card below.',
      'notice.cleanCancelledPartial': 'Cancelled, but {n} files ({size}) were already processed; undo below or from History',
      'notice.rescanning': 'Re-measuring usage after cleaning…',
      'history.state.purged': 'Purged',
      'history.state.corrupted': 'Leftover (no manifest; purge only)',
      'scan.warnings': 'Scan notices',
      'scan.age': 'Scanned {time}',
      'scan.duration': 'took {seconds}s',
      'scan.plan': 'Plan token',
      'scan.planHint': 'Host rescans and re-validates every file before cleaning; old paths are never blindly deleted.',
      'scan.categoryCount': '{n} categories',
      'scan.selectSafe': 'Select all safe items',
      'scan.selectReview': 'Select all review items',
      'aria.selectReview': 'Select all review categories',
      'scan.clearSelection': 'Clear selection',
      'scan.noneSelected': 'Nothing selected',
      'scan.selectedHint': 'Only safe categories are selected by default; review categories must be checked first (click the title or the checkbox) before Clean includes them, and info-only categories cannot be selected.',
      'scan.cardToggleHint': 'Clicking the title also toggles selection',
      'scan.reviewGroupHint': 'Check items first; only then will Clean include them',
      'scan.staleBanner': 'The last scan was at {time}, over 30 minutes ago; the Clean button is disabled until you scan again.',
      'scan.itemsLimit': 'Showing first {n} items',
      'scan.itemsTotal': '{n} files total, largest first',
      'scan.sizeOnly': 'Size only; no item list collected',
      'scan.noItems': 'No item details (too new, in use, or info-only)',
      'scan.truncated': 'Results truncated',
      'scan.skipped': '{n} skipped',
      'scan.denied': '{n} denied',
      'scan.requiresAdmin': 'Admin required',
      'scan.minAge': 'min age {days}d',
      'scan.expand': 'Show details',
      'scan.collapse': 'Hide details',
      'scan.risk.safe': 'Safe',
      'scan.risk.review': 'Review',
      'scan.risk.info': 'Info only',
      'scan.group.temp': 'Temporary files',
      'scan.group.browser': 'Browser caches',
      'scan.group.gpu': 'GPU caches',
      'scan.group.dev': 'Developer tools',
      'scan.group.system': 'System caches',
      'scan.group.app': 'Application files',
      'scan.group.appcache': 'App caches & logs (review)',
      'scan.group.appdata': 'Large app data (review)',
      'scan.group.legacy': 'Old versions & updaters (review)',
      'scan.group.large': 'Large files',
      'scan.group.info': 'Info only',
      'scan.group.other': 'Other',
      'scan.noItemsForInfo': 'Info-only categories show usage only and are never cleaned.',

      'job.scan': 'Scanning',
      'job.clean': 'Cleaning',
      'job.bigfiles': 'Large file scan',
      'job.duplicates': 'Duplicate scan',
      'job.spacemap': 'Space statistics',
      'job.purge': 'Emptying quarantine',
      'job.undo': 'Restoring',
      'phase.walk': 'walking files',
      'phase.hash': 'hashing',
      'phase.stage': 'staging',
      'phase.done': 'finishing',
      'job.progress': '{done} / {total}',
      'job.current': 'Current: {path}',
      'job.bytes': 'Processed {size}',

      'bar.selected': '{size} · {n} selected',
      'bar.none': 'No categories selected',
      'bar.mode': 'Cleaning mode',
      'bar.ack': 'I understand {n} selected files will be permanently deleted and cannot be recovered',
      'bar.clean': 'Clean',
      'bar.protectedSkipped': '{n} excluded from this clean',
      'bar.disabled.noSelection': 'Select categories to clean first',
      'bar.disabled.noPlan': 'Run a scan first to create a plan token',
      'bar.disabled.busy': 'A job is running; wait or cancel before cleaning',
      'bar.disabled.platform': 'Windows only',
      'bar.disabled.permanent': 'Permanent deletion is disabled by config; use quarantine or Recycle Bin',
      'bar.disabled.ack': 'Check “I understand it cannot be undone” first',
      'bar.modeHint': '{mode}: {hint}',

      'mode.quarantine': 'Move to quarantine',
      'mode.recycle': 'Move to Recycle Bin',
      'mode.delete': 'Delete permanently',
      'mode.quarantineHint': 'Default. Files go to the plugin quarantine and can be restored from History.',
      'mode.recycleHint': 'Files go to the Windows Recycle Bin; if the bin is disabled by policy the whole batch is refused instead of deleting permanently',
      'mode.deleteHint': 'Irreversible. Requires config permission and explicit confirmation (safe categories only).',

      'confirm.cleanTitle': 'Confirm cleaning',
      'confirm.files': 'Files',
      'confirm.bytes': 'Bytes',
      'confirm.mode': 'Mode',
      'confirm.protected': 'Re-check failed (in use / permission / rules)',
      'confirm.plan': 'Plan token',
      'confirm.warningQuarantine': 'Files will be moved to the plugin quarantine and can be restored from History.',
      'confirm.warningRecycle': 'Files go to the Windows Recycle Bin. The plugin cannot undo this. If the bin is disabled, Host refuses the whole batch instead of deleting permanently.',
      'confirm.warningDelete': 'Permanent deletion cannot be undone. Files do not go to quarantine or Recycle Bin.',
      'confirm.deleteAck': '“I understand it cannot be undone” is checked',
      'confirm.deleteNoAck': 'Permanent deletion acknowledgement is missing',
      'confirm.go': 'Confirm cleaning',
      'confirm.cancel': 'Cancel',
      'confirm.escape': 'Press Esc to close',
      'confirm.undoTitle': 'Confirm undo',
      'confirm.undoText': 'Restore {n} files ({size}) to their original paths. Existing files are not overwritten; name clashes become .restored-<time>.',
      'confirm.undoGo': 'Confirm undo',
      'confirm.purgeTitle': 'Confirm emptying quarantine',
      'confirm.purgeText': 'Permanently delete {batches} batches / {files} files ({size}) from quarantine. This cannot be undone.',
      'confirm.purgeGo': 'Empty permanently',
      'confirm.quarantineTitle': 'Confirm move to quarantine',
      'confirm.quarantineText': 'Move {n} files ({size}) to quarantine; you can undo this from History.',
      'confirm.quarantineGo': 'Move to quarantine',

      'result.title': 'Cleaning result',
      'result.batch': 'Batch',
      'result.mode': 'Mode',
      'result.bytes': 'Bytes processed',
      'result.files': 'Files',
      'result.failed': 'Failed',
      'result.skipped': 'Skipped',
      'result.truncated': 'Batch limit reached; some files were not processed',
      'result.restorable': 'Quarantine batch can be undone as a whole',
      'result.notRestorable': 'This mode cannot be undone by the plugin',
      'result.breakdown': 'By category',
      'result.errors': 'Failed items',
      'result.noErrors': 'No failed files.',
      'result.errorsMore': '{n} more failures not shown',
      'result.undo': 'Undo this batch',
      'result.close': 'Dismiss result',
      'result.continue': 'Back to cleaning',
      'result.quarantineRestorable': 'Can be undone from History at any time',
      'result.barInfo': 'Processed {n} files ({size})',
      'result.barOk': '0 failed · undo from History',
      'result.barFailed': '{n} failed; see the result card',
      'reason.tooYoung': 'Younger than the minimum age',
      'reason.protected': 'Protected path',
      'reason.outside': 'Outside the category roots',
      'reason.reparse': 'Reparse point (not followed)',
      'reason.directory': 'Directory (files only)',
      'reason.tooLarge': 'File too large',
      'reason.statFailed': 'Cannot read metadata',
      'reason.locked': 'In use / no permission',
      'reason.gone': 'Already gone',
      'reason.userFile': 'User document is protected',

      'big.title': 'Large files',
      'big.hint': 'Scan selected directories for very large files. Results are display-only.',
      'big.roots': 'Scan roots',
      'big.root.downloads': 'Downloads',
      'big.root.desktop': 'Desktop',
      'big.root.documents': 'Documents',
      'big.root.videos': 'Videos',
      'big.root.pictures': 'Pictures',
      'big.root.profile': 'User profile',
      'big.root.custom': 'Custom absolute path',
      'big.root.add': 'Add path',
      'big.root.addHint': 'e.g. D:\\Backup (existing local directory only)',
      'big.root.remove': 'Remove {path}',
      'big.root.unavailable': 'Host did not provide this directory; disabled',
      'big.rootsEmpty': 'With no roots selected, Host defaults are scanned.',
      'big.minMb': 'Minimum size (MB)',
      'big.minMbHint': 'Defaults to config bigFileMinMB',
      'big.scan': 'Scan large files',
      'big.total': '{size} · {n} files',
      'big.selected': '{size} · {n} selected',
      'big.selectAll': 'Select all',
      'big.selectNone': 'Clear selection',
      'big.quarantine': 'Move to quarantine ({n})',
      'big.empty': 'No large-file result yet',
      'big.emptyHint': 'Pick roots and a minimum size, then click “Scan large files”.',
      'big.truncated': 'Result limit reached; truncated',
      'big.denied': '{n} paths denied (permission or protected)',
      'big.col.path': 'Path',
      'big.col.size': 'Size',
      'big.col.modified': 'Modified',
      'big.col.kind': 'Kind',
      'big.kind.installer': 'Installer',
      'big.kind.video': 'Video',
      'big.kind.archive': 'Archive',
      'big.kind.image': 'Image',
      'big.kind.document': 'Document',
      'big.kind.backup': 'Backup',
      'big.kind.database': 'Database',
      'big.kind.cache': 'Cache',
      'big.kind.other': 'Other',
      'big.disabled.busy': 'A job is running',
      'big.disabled.platform': 'Windows only',
      'big.disabled.none': 'Select files first',

      'dup.title': 'Duplicate files',
      'dup.hint': 'Grouped by content hash. Nothing is preselected; checked copies are moved to quarantine (not deleted).',
      'dup.usesRoots': 'Scope: {n} roots, ≥ {mb} MB (shared with the Large files section)',
      'dup.scan': 'Find duplicates',
      'dup.total': '{size} wasted · {n} groups',
      'dup.group': '{n} identical files · {size} each',
      'dup.wasted': '{size} recoverable',
      'dup.scanned': '{n} files compared',
      'dup.empty': 'No duplicate result yet',
      'dup.emptyHint': 'Pick roots and a minimum size, then click “Find duplicates”.',
      'dup.selected': '{n} files selected ({size})',
      'dup.action': 'Move to quarantine ({n})',
      'dup.truncated': 'Result limit reached; truncated',
      'dup.keepHint': 'Keep at least one copy per group; only checked copies are moved.',
      'dup.keepOne': 'Each group keeps at least one copy: the last copy cannot be selected',
      'dup.disabled.busy': 'A job is running',
      'dup.disabled.platform': 'Windows only',

      'map.title': 'Space map',
      'map.hint': 'Directory usage, up to 30 entries. Read-only statistics.',
      'map.root': 'Root to measure',
      'map.build': 'Build space map',
      'map.total': '{size} total',
      'map.empty': 'No space map yet',
      'map.emptyHint': 'Pick a root, then click “Build space map”.',
      'map.entry': '{files} files',
      'map.partial': 'Budget exhausted; partial result',
      'map.other': 'Other (not expanded)',
      'map.disabled.busy': 'A job is running',
      'map.disabled.platform': 'Windows only',

      'history.title': 'Cleaning history',
      'history.hint': 'Every clean, undo, and purge is journaled; the most recent records are shown.',
      'history.empty': 'No history yet',
      'history.emptyHint': 'Batches appear here after a cleaning run.',
      'history.col.time': 'Time',
      'history.col.mode': 'Mode',
      'history.col.size': 'Size',
      'history.col.files': 'Files',
      'history.col.trigger': 'Trigger',
      'history.col.state': 'State',
      'history.col.action': 'Action',
      'history.event.batch': 'Clean',
      'history.event.undo': 'Undo',
      'history.event.purge': 'Purge',
      'history.trigger.ui': 'Panel',
      'history.trigger.tool': 'Tool',
      'history.trigger.other': 'Other',
      'history.state.restored': 'Undone',
      'history.state.restorable': 'Restorable',
      'history.state.notRestorable': 'Not restorable',
      'history.undo': 'Undo',
      'history.purge': 'Empty quarantine',
      'history.purgeHint': 'Emptying permanently deletes quarantined files. Files held open by a program are never force-deleted; they stay and the panel asks you to retry.',
      'history.quarantine': 'Quarantine: {n} batches · {size} · {files} files',
      'history.batches': 'Batches',
      'history.quarantineEmpty': 'Quarantine is empty',
      'history.retention': 'Review within {days} days',
      'history.batchId': 'Batch {id}',
      'history.notes': 'Notes: {notes}',
      'history.refresh': 'Refresh history',
      'history.purgeEmpty': 'Quarantine is empty; nothing to purge',
      'history.openDir': 'Open quarantine folder',
      'history.openDirHint': 'Open the quarantine folder in Explorer; leftovers that cannot be deleted can be handled manually there',
      'history.disabled.busy': 'A job is running',
      'history.restoredInfo': '{n} restored, {failed} failed',
      'history.purgedInfo': '{n} batches purged · {size}',

      'rules.title': 'Safety rules',
      'rules.hint': 'Enforced by Host; this panel only displays them and cannot relax them.',
      'rules.safetyTitle': 'Safety model',
      'rules.s1': 'S1 Allow-list: a file must resolve inside a category root (path-segment check, case-insensitive).',
      'rules.s2': 'S2 Protected: DSH home, user Documents/Desktop/Pictures/Videos/Music, Windows system dirs, .git/.svn/.hg, volume roots, and reparse points are never touched.',
      'rules.s3': 'S3 Age and locks: mtime must reach the category minimum age; files in use or inaccessible are skipped, never forced.',
      'rules.s4': 'S4 Two-phase: cleaning requires planToken and confirm=true; Host rescans and re-validates every file instead of trusting old paths.',
      'rules.s5': 'S5 Quarantine default: mode=quarantine and batch undo; Recycle Bin is also available; permanent delete only when config allows it.',
      'rules.s6': 'S6 Info-only: Recycle Bin, Windows.old, hibernation/pagefile, WeChat/QQ files (risk=info / action=info) are never cleanable.',
      'rules.s7': 'S7 Limits: at most {files} files / {size} per batch; a single file ≥ 8 GiB requires allowHuge.',
      'rules.s8': 'S8 Traceability: every clean, undo, and purge is appended to journal.ndjson.',
      'rules.s9': 'S9 System files: pagefile.sys, swapfile.sys, hiberfil.sys, bootmgr, ntldr, $MFT, etc. are never cleaned.',
      'rules.protectedTitle': 'Protected paths',
      'rules.protectedHint': 'Never auto-cleaned; manual quarantine is denied by default.',
      'rules.extraProtected': 'Extra protected paths from config',
      'rules.protectedNone': 'No extra protected paths',
      'rules.p.dsh': '%DSH_HOME%: sessions, skills, profile, attachments',
      'rules.p.user': '%USERPROFILE%\\Documents / Desktop / Pictures / Videos / Music (never auto-cleaned; manual quarantine denied by default)',
      'rules.p.system': 'System32, SysWOW64, WinSxS, System32\\config, Boot, Fonts under %SystemRoot%',
      'rules.p.program': 'C:\\Program Files, C:\\Program Files (x86), C:\\ProgramData (except whitelisted category subpaths)',
      'rules.p.vcs': 'Any .git, .svn, or .hg directory',
      'rules.p.root': 'Any volume root (C:\\) and %USERPROFILE% itself',
      'rules.p.reparse': 'Any reparse point (symlink / junction); never followed or deleted',
      'rules.p.systemfiles': 'pagefile.sys, swapfile.sys, hiberfil.sys, bootmgr, ntldr, $MFT, etc.',
      'rules.categoriesTitle': 'Categories',
      'rules.col.title': 'Category',
      'rules.col.minAge': 'Min age',
      'rules.col.risk': 'Risk',
      'rules.col.action': 'Action',
      'rules.col.reason': 'Why',
      'rules.action.clean': 'Cleanable',
      'rules.action.info': 'Info only',
      'rules.action.other': 'Not cleanable',
      'rules.quarantineTitle': 'Quarantine policy',
      'rules.retention': 'Quarantine reminder',
      'rules.retentionValue': '{days} days (reminder only, never auto-deleted)',
      'rules.minAgeGlobal': 'Global minimum age',
      'rules.maxBatch': 'Batch limits',
      'rules.maxBatchValue': '{files} files / {size}',
      'rules.permanent': 'Permanent deletion',
      'rules.userFiles': 'Manual quarantine of user files',
      'rules.huge': 'Huge files (≥ 8 GiB)',
      'rules.on': 'Allowed',
      'rules.off': 'Not allowed',
      'rules.offDefault': 'Denied by default',
      'rules.denied': 'Denied',
      'rules.quarantineDir': 'Quarantine directory',
      'rules.quarantineStats': '{n} batches · {size}',
      'rules.categoryCount': '{n} categories',
      'rules.platform': 'Platform: Windows only',

      'footer.version': 'v{version}',
      'footer.safety': 'Quarantine by default · two-phase confirmation · never blind-delete',
      'footer.count': '{n} categories',
      'footer.quarantine': 'Quarantine {size}',
    }

    const DICTS = { zh, en }

    // ---------------------------------------------------------------------------------
    // 语言状态（与 dsh-win-pulse / text-to-image 的 useLiveLocale 同形）
    // ---------------------------------------------------------------------------------

    function detectLanguage() {
      try {
        if (typeof document !== 'undefined' && document.documentElement) {
          const lang = document.documentElement.getAttribute('lang')
          if (typeof lang === 'string' && lang !== '') {
            return lang.toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en'
          }
        }
        if (typeof navigator !== 'undefined') {
          const raw = navigator.language || (Array.isArray(navigator.languages) ? navigator.languages[0] : '')
          if (typeof raw === 'string' && raw !== '') {
            return raw.toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en'
          }
        }
      } catch {
        /* 回落到中文默认 */
      }
      return 'zh'
    }

    function normalizeLocale(tag) {
      return typeof tag === 'string' && tag.toLowerCase().indexOf('zh') === 0 ? 'zh' : 'en'
    }

    const localeState = { active: detectLanguage(), service: null }

    function syncLocale() {
      const service = localeState.service
      if (!service || typeof service.getSnapshot !== 'function') return
      try {
        const snapshot = service.getSnapshot()
        const active = snapshot && typeof snapshot.active === 'string' ? snapshot.active : ''
        if (active !== '') localeState.active = normalizeLocale(active)
      } catch {
        /* 保留上一语言 */
      }
    }

    const isZh = () => localeState.active === 'zh'

    /** 取词并替换 `{name}` 占位符；缺词回落到中文，再回落到 key。 */
    function t(key, params) {
      const dict = DICTS[isZh() ? 'zh' : 'en']
      let template = dict[key]
      if (template === undefined) template = zh[key]
      if (template === undefined) template = key
      if (!params) return template
      return String(template).replace(/\{(\w+)\}/g, (match, name) =>
        params[name] === undefined ? match : String(params[name]),
      )
    }

    /** 订阅 locale 变化，切换语言时重渲染（cleanup 取消订阅）。 */
    function useLiveLocale() {
      const [, setTick] = useState(0)
      useEffect(() => {
        let unsubscribe
        const service = localeState.service
        if (service && typeof service.subscribe === 'function') {
          syncLocale()
          unsubscribe = service.subscribe(() => {
            syncLocale()
            setTick((n) => n + 1)
          })
        }
        return () => {
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, [])
    }

    // ---------------------------------------------------------------------------------
    // 小工具：格式化、路径、错误
    // ---------------------------------------------------------------------------------

    function messageOf(error) {
      if (!error) return t('common.unknown')
      if (typeof error === 'string') return error
      const message = error.message || error.error
      return message ? String(message) : t('common.unknown')
    }

    /** 1 位小数的 B/KB/MB/GB；与契约里的 `formatBytes` 口径一致。 */
    function formatBytes(bytes) {
      const value = Number(bytes)
      if (!Number.isFinite(value) || value <= 0) return '0 B'
      const units = ['B', 'KB', 'MB', 'GB']
      let index = 0
      let number = value
      while (number >= 1024 && index < units.length - 1) {
        number /= 1024
        index += 1
      }
      if (index === 0) return `${Math.round(number)} B`
      return `${number.toFixed(1)} ${units[index]}`
    }

    function formatTime(timestamp) {
      const value = Number(timestamp)
      if (!Number.isFinite(value) || value <= 0) return ''
      try {
        return new Date(value).toLocaleString()
      } catch {
        return ''
      }
    }

    function formatPct(pct) {
      const value = Number(pct)
      if (!Number.isFinite(value)) return '0.0%'
      return `${value.toFixed(1)}%`
    }

    function formatInt(value) {
      const number = Number(value)
      if (!Number.isFinite(number)) return '0'
      return Math.round(number).toLocaleString()
    }

    function trimTrailingSep(path) {
      return String(path || '').replace(/[\\/]+$/, '')
    }

    function joinPath(base, name) {
      const head = trimTrailingSep(base)
      if (!head) return ''
      return `${head}\\${name}`
    }

    function splitPath(path) {
      const text = String(path || '')
      let index = text.lastIndexOf('\\')
      index = Math.max(index, text.lastIndexOf('/'))
      if (index <= 0) return { dir: '', name: text }
      return { dir: text.slice(0, index), name: text.slice(index + 1) }
    }

    function sumBy(list, pick) {
      let total = 0
      for (const item of list) total += Number(pick(item)) || 0
      return total
    }

    /**
     * 从 state 推断分析页可用的用户目录。
     * 契约没有直接给 home；这里优先用 state.userProfile（若 Host 补充），
     * 否则从类别 roots（downloads-installers / 微信/QQ 文档）反推。
     */
    function deriveRootHints(data) {
      const categories = data && Array.isArray(data.categories) ? data.categories : []
      const hints = {
        profile: '',
        downloads: '',
        desktop: '',
        documents: '',
        videos: '',
        pictures: '',
      }

      if (data && typeof data.userProfile === 'string' && data.userProfile !== '') {
        hints.profile = trimTrailingSep(data.userProfile)
      }

      for (const category of categories) {
        if (!category || !Array.isArray(category.roots)) continue
        if (category.id === 'downloads-installers' && category.roots.length > 0) {
          hints.downloads = trimTrailingSep(category.roots[0])
        }
      }

      if (!hints.profile) {
        for (const category of categories) {
          if (!category || !Array.isArray(category.roots)) continue
          for (const root of category.roots) {
            const match = /^([A-Za-z]:\\Users\\[^\\/]+)/i.exec(trimTrailingSep(root))
            if (match) {
              hints.profile = match[1]
              break
            }
          }
          if (hints.profile) break
        }
      }

      if (!hints.profile && hints.downloads) {
        const index = hints.downloads.lastIndexOf('\\')
        if (index > 2) {
          const parent = hints.downloads.slice(0, index)
          if (/\\Users\\[^\\/]+$/i.test(parent)) hints.profile = parent
        }
      }

      if (hints.profile) {
        if (!hints.downloads) hints.downloads = joinPath(hints.profile, 'Downloads')
        hints.desktop = joinPath(hints.profile, 'Desktop')
        hints.documents = joinPath(hints.profile, 'Documents')
        hints.videos = joinPath(hints.profile, 'Videos')
        hints.pictures = joinPath(hints.profile, 'Pictures')
      }

      if (!hints.desktop && hints.downloads) hints.desktop = joinPath(hints.profile, 'Desktop')
      return hints
    }

    // ---------------------------------------------------------------------------------
    // 数据访问：同源 /api 通道
    // ---------------------------------------------------------------------------------

    function transportFetch() {
      const transport = typeof window !== 'undefined' ? window.__DSH_TRANSPORT__ : undefined
      if (transport && typeof transport.fetch === 'function') {
        return (route, init) => transport.fetch(route, init)
      }
      return (route, init) => window.fetch(route, init)
    }

    async function request(route, body) {
      const headers = { accept: 'application/json' }
      const init = { method: 'GET', headers, credentials: 'same-origin' }
      if (body !== undefined) {
        headers['content-type'] = 'application/json'
        init.method = 'POST'
        init.body = JSON.stringify(body)
      }
      let response
      try {
        response = await transportFetch()(`api/${ROUTE}.${route}`, init)
      } catch (error) {
        throw new Error(t('notice.networkError', { message: messageOf(error) }))
      }
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (!response.ok || !data || data.ok === false) {
        const detail = data && (data.message || data.error)
        throw new Error(detail ? String(detail) : t('notice.httpError', { status: response.status }))
      }
      return data
    }

    // 等待后台 job 结束：手动隔离/清理都必须等真实结果，不能拿到 jobId 就提示成功。
    // 失败原因码 → 可读文案；未知码原样显示，方便排障。
    const REASON_KEY_MAP = {
      'too-young': 'reason.tooYoung',
      protected: 'reason.protected',
      'outside-category': 'reason.outside',
      'reparse-point': 'reason.reparse',
      directory: 'reason.directory',
      'too-large': 'reason.tooLarge',
      'stat-failed': 'reason.statFailed',
      EPERM: 'reason.locked',
      EACCES: 'reason.locked',
      EBUSY: 'reason.locked',
      ENOENT: 'reason.gone',
      'user-file-protected': 'reason.userFile',
      'manual-protected': 'reason.userFile',
    }

    function reasonText(reason) {
      const key = REASON_KEY_MAP[String(reason || '')]
      return key ? t(key) : String(reason || '')
    }

    // ---------------------------------------------------------------------------------
    // 内联 SVG 图标
    // ---------------------------------------------------------------------------------

    /** 磁盘 + 扫帚：侧边栏与标题共用的标记。 */
    function DiskGlyph({ size = 18, active = false }) {
      const px = typeof size === 'number' && size > 0 ? size : 18
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: px,
          height: px,
          'aria-hidden': true,
          focusable: 'false',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block', opacity: active ? 1 : 0.78 },
        },
        h('path', {
          key: 'top',
          d: 'M3.4 6.1c0-1.5 3.9-2.6 8.6-2.6s8.6 1.1 8.6 2.6-3.9 2.6-8.6 2.6S3.4 7.6 3.4 6.1Z',
        }),
        h('path', { key: 'side', d: 'M3.4 6.1v4.5c0 1.5 3.9 2.6 8.6 2.6.9 0 1.7-.05 2.5-.15' }),
        h('path', { key: 'side2', d: 'M20.6 6.1v3.2' }),
        h('path', { key: 'handle', d: 'M13.9 15.1l5.2-5.2' }),
        h('path', { key: 'broom', d: 'M13.4 18.4l-1.7-1.7 3.6-3.6 1.7 1.7-3.6 3.6Z' }),
        h('path', { key: 'bristle1', d: 'M12.6 18.1l1.3-1.3' }),
        h('path', { key: 'bristle2', d: 'M13.7 19.2l1.3-1.3' }),
      )
    }

    function RefreshGlyph({ size = 15 }) {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          'aria-hidden': true,
          focusable: 'false',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block' },
        },
        h('path', { d: 'M20 11a8 8 0 1 0-2.3 6.3' }),
        h('path', { d: 'M20 4v7h-7' }),
      )
    }

    function ScanGlyph({ size = 15 }) {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          'aria-hidden': true,
          focusable: 'false',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block' },
        },
        h('circle', { cx: 10.5, cy: 10.5, r: 6.2 }),
        h('path', { d: 'M15.2 15.2L21 21' }),
      )
    }

    function ChevronGlyph({ open }) {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: 14,
          height: 14,
          'aria-hidden': true,
          focusable: 'false',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.9,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: {
            display: 'block',
            transition: 'transform .15s ease',
            transform: open ? 'rotate(180deg)' : 'none',
          },
        },
        h('path', { d: 'M6 9l6 6 6-6' }),
      )
    }

    function CloseGlyph({ size = 15 }) {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          'aria-hidden': true,
          focusable: 'false',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          style: { display: 'block' },
        },
        h('path', { d: 'M6 6l12 12M18 6L6 18' }),
      )
    }

    function TrashGlyph({ size = 14 }) {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          'aria-hidden': true,
          focusable: 'false',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block' },
        },
        h('path', { d: 'M4 7h16' }),
        h('path', { d: 'M9 7V5.6C9 4.7 9.7 4 10.6 4h2.8c.9 0 1.6.7 1.6 1.6V7' }),
        h('path', { d: 'M6.5 7l.8 12.1c.05.75.68 1.34 1.43 1.34h6.54c.75 0 1.38-.59 1.43-1.34L17.5 7' }),
        h('path', { d: 'M10 11v5M14 11v5' }),
      )
    }

    function RestoreGlyph({ size = 14 }) {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          'aria-hidden': true,
          focusable: 'false',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          style: { display: 'block' },
        },
        h('path', { d: 'M9 14L4 9l5-5' }),
        h('path', { d: 'M4 9h9a7 7 0 0 1 0 14h-3' }),
      )
    }

    // ---------------------------------------------------------------------------------
    // 样式：只使用 --dsw-alias-* token；类名全部 dsk- 前缀
    // ---------------------------------------------------------------------------------

    const CSS = `
.dsk-root{display:flex;flex-direction:column;gap:16px;flex:1 1 auto;min-height:0;box-sizing:border-box;width:100%;padding:20px 22px 26px;overflow-y:auto;overflow-x:hidden;container-type:inline-size;color:var(--dsw-alias-label-primary);font-family:system-ui,-apple-system,"Segoe UI",sans-serif;font-size:14px;line-height:1.5}
.dsk-root *{box-sizing:border-box}
.dsk-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap}
.dsk-mark{width:42px;height:42px;flex:0 0 42px;border-radius:12px;display:flex;align-items:center;justify-content:center;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-brand-primary)}
.dsk-headtext{min-width:0;flex:1 1 240px}
.dsk-title{margin:0;font-size:19px;font-weight:650;letter-spacing:.2px;display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.dsk-title small{font-size:11px;font-weight:500;color:var(--dsw-alias-label-tertiary);letter-spacing:.3px}
.dsk-tagline{margin:3px 0 0;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.dsk-badges{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;margin-left:auto}
.dsk-badge{font-size:11px;line-height:1;padding:5px 7px;border-radius:999px;white-space:nowrap;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary)}
.dsk-badge.is-ok{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-secondary)}
.dsk-badge.is-warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-secondary)}
.dsk-badge.is-bad{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-secondary)}
.dsk-badge.is-info{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-border-l2)}
.dsk-tabs{display:flex;gap:4px;flex-wrap:wrap;border-bottom:1px solid var(--dsw-alias-border-l1);padding-bottom:2px;position:sticky;top:-1px;z-index:6;background:var(--dsw-alias-bg-base);padding-top:4px}
.dsk-tab{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;font-weight:500;padding:8px 13px;border-radius:8px 8px 0 0;cursor:pointer;position:relative}
.dsk-tab:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsk-tab.is-active{color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-interactive-bg-hover);font-weight:600}
.dsk-tab.is-active::after{content:"";position:absolute;left:10px;right:10px;bottom:-2px;height:2px;border-radius:2px;background:var(--dsw-alias-brand-primary)}
.dsk-tab:focus-visible,.dsk-btn:focus-visible,.dsk-iconbtn:focus-visible,.dsk-mode:focus-visible,.dsk-item-path:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dsk-tab-count{margin-left:6px;font-size:10.5px;padding:1px 5px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dsk-notice{display:flex;align-items:center;gap:10px;padding:9px 11px;border-radius:9px;font-size:12.5px;line-height:1.5;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.dsk-notice.is-info{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-border-l2)}
.dsk-notice.is-success{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-secondary)}
.dsk-notice.is-warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-secondary)}
.dsk-notice.is-error{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-secondary)}
.dsk-notice-text{flex:1 1 220px;min-width:0;overflow-wrap:anywhere}
.dsk-notice-list{display:flex;flex-direction:column;gap:6px}
.dsk-stale .dsk-btn{margin-left:auto;flex:0 0 auto}
.dsk-card.is-selectable .dsk-card-head,.dsk-card.is-selectable .dsk-card-reason{cursor:pointer}
.dsk-notice-list .dsk-notice{font-size:12px}
.dsk-section{display:flex;flex-direction:column;gap:10px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:14px 15px}
.dsk-section-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.dsk-section-title{margin:0;font-size:14px;font-weight:600;letter-spacing:.2px}
.dsk-section-hint{font-size:11.5px;color:var(--dsw-alias-label-tertiary)}
.dsk-section-spacer{flex:1 1 auto}
.dsk-topgrid{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(260px,1fr);gap:12px}
.dsk-volumes{display:flex;flex-direction:column;gap:9px}
.dsk-volume{display:flex;flex-direction:column;gap:5px}
.dsk-volume-head{display:flex;align-items:baseline;gap:8px;font-size:12.5px;min-width:0}
.dsk-volume-name{font-weight:600;font-variant-numeric:tabular-nums}
.dsk-volume-label{color:var(--dsw-alias-label-tertiary);font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsk-volume-meta{margin-left:auto;color:var(--dsw-alias-label-secondary);font-size:11.5px;font-variant-numeric:tabular-nums;white-space:nowrap}
.dsk-bar{position:relative;height:9px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;border:1px solid var(--dsw-alias-border-l1)}
.dsk-bar-fill{height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary);transition:width .25s ease}
.dsk-bar-fill.is-warn{background:var(--dsw-alias-state-warn-primary)}
.dsk-bar-fill.is-bad{background:var(--dsw-alias-state-error-primary)}
.dsk-bar-fill.is-ok{background:var(--dsw-alias-state-success-primary)}
.dsk-health{display:flex;align-items:center;gap:14px}
.dsk-ring{position:relative;flex:0 0 auto}
.dsk-ring-label{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0;line-height:1.1}
.dsk-ring-label b{font-size:21px;font-weight:650;font-variant-numeric:tabular-nums}
.dsk-ring-label span{font-size:10.5px;color:var(--dsw-alias-label-tertiary);max-width:58px;text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsk-health-meta{display:flex;flex-direction:column;gap:3px;min-width:0;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.dsk-health-meta b{color:var(--dsw-alias-label-primary);font-size:12.5px;font-weight:600}
.dsk-tips{display:flex;flex-direction:column;gap:2px;margin-top:4px}
.dsk-tip{font-size:11px;color:var(--dsw-alias-label-tertiary);line-height:1.45}
.dsk-tip.is-warn{color:var(--dsw-alias-state-warn-primary)}
.dsk-tip.is-bad{color:var(--dsw-alias-state-error-primary)}
.dsk-tip.is-good{color:var(--dsw-alias-state-success-primary)}
.dsk-progress-card{display:flex;flex-direction:column;gap:7px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.dsk-progress-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px;font-weight:500}
.dsk-progress-head .dsk-badge{margin-left:auto}
.dsk-progress{position:relative;height:7px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);overflow:hidden}
.dsk-progress-fill{height:100%;border-radius:999px;background:var(--dsw-alias-brand-primary);transition:width .2s ease}
.dsk-progress.is-indeterminate .dsk-progress-fill{width:34%;animation:dsk-slide 1.2s ease-in-out infinite}
.dsk-progress-meta{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsk-path{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-secondary);direction:rtl;text-align:left;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
.dsk-scanbar{display:flex;align-items:center;gap:9px;flex-wrap:wrap}
.dsk-scanbar .dsk-section-hint{flex:1 1 240px}
.dsk-scan-stats{display:flex;gap:6px 14px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.dsk-scan-stats b{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}
.dsk-scan-stats .is-safe{color:var(--dsw-alias-state-success-primary)}
.dsk-scan-stats .is-review{color:var(--dsw-alias-state-warn-primary)}
.dsk-scan-stats .is-info{color:var(--dsw-alias-label-tertiary)}
.dsk-plan{display:flex;gap:6px;flex-wrap:wrap;align-items:baseline;font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsk-plan code,.dsk-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;padding:1px 5px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.dsk-empty{display:flex;flex-direction:column;align-items:center;gap:7px;text-align:center;padding:30px 18px;border:1px dashed var(--dsw-alias-border-l2);border-radius:12px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-1)}
.dsk-empty b{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dsk-empty span{font-size:11.5px;color:var(--dsw-alias-label-tertiary);max-width:520px}
.dsk-groups{display:flex;flex-direction:column;gap:14px}
.dsk-group-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:0 2px}
.dsk-group-title{font-size:12.5px;font-weight:600;letter-spacing:.3px;color:var(--dsw-alias-label-primary)}
.dsk-group-sum{font-size:11px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}
.dsk-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px}
.dsk-card{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px 13px;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;background:var(--dsw-alias-bg-layer-1)}
.dsk-card.is-selected{border-color:var(--dsw-alias-brand-primary);box-shadow:inset 3px 0 0 var(--dsw-alias-brand-primary)}
.dsk-card.is-info{opacity:.9}
.dsk-card-head{display:flex;align-items:flex-start;gap:8px;min-width:0}
.dsk-check{width:15px;height:15px;margin:1px 0 0;flex:0 0 15px;cursor:pointer;accent-color:var(--dsw-alias-brand-primary)}
.dsk-card-title{display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;min-width:0;font-size:13.5px;font-weight:600;line-height:1.35}
.dsk-card-title span{font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary)}
.dsk-card-meta{display:flex;align-items:baseline;gap:6px 10px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dsk-card-meta b{font-size:14px;font-weight:650;color:var(--dsw-alias-label-primary)}
.dsk-card-reason{margin:0;font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.dsk-card-foot{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:auto}
.dsk-expand{appearance:none;display:inline-flex;align-items:center;gap:5px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer;padding:4px 6px;border-radius:6px}
.dsk-expand:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsk-items{display:flex;flex-direction:column;gap:2px;margin-top:2px;padding-top:7px;border-top:1px dashed var(--dsw-alias-border-l1);max-height:340px;overflow-y:auto}
.dsk-item{display:flex;align-items:baseline;gap:8px;min-width:0;padding:2px 0}
.dsk-item-path{appearance:none;border:none;background:transparent;font:inherit;text-align:left;min-width:0;flex:1 1 auto;cursor:pointer;padding:0;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsk-item-path:hover{color:var(--dsw-alias-brand-primary);text-decoration:underline}
.dsk-item-name{font-size:11.5px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dsk-item-dir{font-size:10px;color:var(--dsw-alias-label-tertiary)}
.dsk-item-size{flex:0 0 auto;font-size:11px;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.dsk-items-note{font-size:10.5px;color:var(--dsw-alias-label-tertiary);padding-top:4px}
.dsk-actionbar{position:sticky;bottom:0;z-index:6;display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:11px 13px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-2);box-shadow:0 -8px 22px color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent)}
.dsk-actionbar-info{display:flex;flex-direction:column;gap:1px;min-width:0;flex:0 1 auto}
.dsk-actionbar-info b{font-size:13px;font-weight:650;font-variant-numeric:tabular-nums}
.dsk-actionbar-info span{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.dsk-actionbar-spacer{flex:1 1 auto}
.dsk-modes{display:flex;gap:4px;flex-wrap:wrap}
.dsk-mode{appearance:none;display:inline-flex;flex-direction:column;align-items:flex-start;gap:1px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;padding:5px 9px;border-radius:8px;cursor:pointer;text-align:left}
.dsk-mode:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsk-mode.is-active{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-interactive-bg-hover)}
.dsk-mode[disabled]{opacity:.45;cursor:not-allowed}
.dsk-mode small{font-size:9.5px;color:var(--dsw-alias-label-tertiary);max-width:180px}
.dsk-ack{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--dsw-alias-state-error-primary);cursor:pointer}
.dsk-ack input{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-state-error-primary);cursor:pointer}
.dsk-btn{appearance:none;display:inline-flex;align-items:center;gap:6px;height:31px;padding:0 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;font-weight:500;cursor:pointer;white-space:nowrap;transition:background-color .12s ease,border-color .12s ease,color .12s ease}
.dsk-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsk-btn[disabled]{opacity:.45;cursor:not-allowed}
.dsk-btn.is-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-inverted)}
.dsk-btn.is-primary:hover{background:var(--dsw-alias-brand-primary);filter:brightness(1.08)}
.dsk-btn.is-danger{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-secondary)}
.dsk-btn.is-danger:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsk-btn.is-danger-solid{background:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-label-on-color)}
.dsk-btn.is-mini{height:26px;padding:0 9px;font-size:11.5px;border-radius:7px}
.dsk-btn.is-icon{width:30px;padding:0;justify-content:center}
.dsk-iconbtn{appearance:none;display:inline-flex;align-items:center;justify-content:center;width:27px;height:27px;border-radius:7px;border:none;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer;flex:0 0 auto}
.dsk-iconbtn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsk-result{display:flex;flex-direction:column;gap:10px;border:1px solid var(--dsw-alias-state-success-secondary);border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:14px 15px}
.dsk-result.is-warn{border-color:var(--dsw-alias-state-warn-secondary)}
.dsk-result-head{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap}
.dsk-result-head h3{margin:0;font-size:14px;font-weight:650;color:var(--dsw-alias-state-success-primary)}
.dsk-result.is-warn .dsk-result-head h3{color:var(--dsw-alias-state-warn-primary)}
.dsk-kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:8px}
.dsk-kv-item{display:flex;flex-direction:column;gap:1px;padding:8px 10px;border-radius:9px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);min-width:0}
.dsk-kv-label{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.dsk-kv-value{font-size:15px;font-weight:650;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dsk-breakdown{display:flex;flex-direction:column;gap:2px;font-size:11.5px}
.dsk-breakdown-row{display:flex;gap:8px;align-items:baseline;min-width:0}
.dsk-breakdown-row span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsk-breakdown-row b{font-weight:600;font-variant-numeric:tabular-nums}
.dsk-errors{display:flex;flex-direction:column;gap:2px;max-height:150px;overflow-y:auto;font-size:11px;color:var(--dsw-alias-label-secondary)}
.dsk-errors code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsk-form{display:flex;align-items:flex-end;gap:10px;flex-wrap:wrap}
.dsk-field{display:flex;flex-direction:column;gap:4px;min-width:0}
.dsk-label{font-size:11px;color:var(--dsw-alias-label-tertiary)}
.dsk-input{height:30px;box-sizing:border-box;padding:0 9px;border-radius:7px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;min-width:120px}
.dsk-input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}
.dsk-chips{display:flex;gap:5px;flex-wrap:wrap;align-items:center}
.dsk-chip{display:inline-flex;align-items:center;gap:5px;font-size:11px;line-height:1;padding:5px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary)}
.dsk-chip button{appearance:none;border:none;background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;cursor:pointer;padding:0;line-height:1}
.dsk-chip button:hover{color:var(--dsw-alias-state-error-primary)}
.dsk-roots{display:flex;gap:5px 12px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.dsk-rootcheck{display:inline-flex;align-items:center;gap:5px;cursor:pointer}
.dsk-rootcheck input{width:14px;height:14px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.dsk-rootcheck[data-disabled="true"]{opacity:.45;cursor:not-allowed}
.dsk-table{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden;background:var(--dsw-alias-bg-layer-1)}
.dsk-table-head,.dsk-row{display:grid;grid-template-columns:28px minmax(0,1fr) 94px 104px 94px;gap:8px;align-items:center;padding:6px 10px;font-size:11.5px;min-width:0}
.dsk-table-head{font-size:10.5px;color:var(--dsw-alias-label-tertiary);border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);position:sticky;top:0;z-index:1}
.dsk-row{border-top:1px solid var(--dsw-alias-border-l1)}
.dsk-row:first-of-type{border-top:none}
.dsk-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dsk-cell{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsk-num{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);text-align:right}
.dsk-filepath{appearance:none;border:none;background:transparent;font:inherit;font-size:11.5px;text-align:left;min-width:0;width:100%;padding:0;cursor:pointer;color:var(--dsw-alias-label-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsk-filepath:hover{color:var(--dsw-alias-brand-primary);text-decoration:underline}
.dsk-table-wrap{max-height:420px;overflow-y:auto;display:flex;flex-direction:column}
.dsk-selectbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11.5px;color:var(--dsw-alias-label-secondary);font-variant-numeric:tabular-nums}
.dsk-selectbar .dsk-section-spacer{flex:1 1 auto}
.dsk-dupgroup{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);overflow:hidden}
.dsk-duphead{display:flex;align-items:baseline;gap:8px;flex-wrap:wrap;padding:8px 11px;font-size:11.5px;background:var(--dsw-alias-bg-layer-2);border-bottom:1px solid var(--dsw-alias-border-l1)}
.dsk-duphead b{font-weight:600;font-variant-numeric:tabular-nums}
.dsk-duphead code{font-size:10px;color:var(--dsw-alias-label-tertiary)}
.dsk-duphead .dsk-badge{margin-left:auto}
.dsk-dupfile{display:flex;align-items:center;gap:8px;padding:4px 11px;font-size:11.5px;min-width:0;border-top:1px solid var(--dsw-alias-border-l1)}
.dsk-dupfile:first-of-type{border-top:none}
.dsk-dupfile input{width:14px;height:14px;margin:0;flex:0 0 14px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.dsk-dupfile .dsk-filepath{flex:1 1 auto}
.dsk-dupfile .dsk-item-size{font-size:10.5px}
.dsk-msg{font-size:12px;color:var(--dsw-alias-label-secondary)}
.dsk-list{display:flex;flex-direction:column;gap:8px}
.dsk-map{display:flex;flex-direction:column;gap:4px}
.dsk-maprow{display:grid;grid-template-columns:minmax(110px,220px) minmax(0,1fr) 92px 90px;gap:9px;align-items:center;font-size:11.5px;min-width:0}
.dsk-mapname{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary)}
.dsk-mapbar{height:12px;border-radius:5px;background:var(--dsw-alias-bg-layer-2);overflow:hidden;border:1px solid var(--dsw-alias-border-l1)}
.dsk-mapfill{height:100%;border-radius:4px;background:var(--dsw-alias-brand-primary);min-width:2px}
.dsk-mapfill.is-alt{background:var(--dsw-alias-state-success-primary)}
.dsk-mapsize,.dsk-mapfiles{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary);white-space:nowrap;text-align:right}
.dsk-history{display:flex;flex-direction:column;gap:7px}
.dsk-hrow{display:grid;grid-template-columns:150px 112px 108px 82px 88px minmax(90px,1fr) auto;gap:8px;align-items:center;padding:7px 10px;border:1px solid var(--dsw-alias-border-l1);border-radius:9px;background:var(--dsw-alias-bg-layer-1);font-size:11.5px;min-width:0}
.dsk-hrow.is-head{border:none;background:transparent;padding:2px 10px;font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.dsk-hcell{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsk-hnum{font-variant-numeric:tabular-nums;text-align:right;color:var(--dsw-alias-label-secondary)}
.dsk-hstate.is-restored{color:var(--dsw-alias-state-success-primary)}
.dsk-hstate.is-restorable{color:var(--dsw-alias-brand-primary)}
.dsk-hstate.is-not{color:var(--dsw-alias-label-tertiary)}
.dsk-hmode .dsk-badge{font-size:10px;padding:3px 6px}
.dsk-rules{display:flex;flex-direction:column;gap:13px}
.dsk-rulelist{display:flex;flex-direction:column;gap:0;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;overflow:hidden;background:var(--dsw-alias-bg-layer-1)}
.dsk-ruleitem{display:flex;gap:8px;align-items:baseline;padding:7px 11px;font-size:11.5px;line-height:1.5;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary)}
.dsk-ruleitem:first-child{border-top:none}
.dsk-ruleitem b{flex:0 0 auto;font-weight:600;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dsk-ruleitem.is-protected{color:var(--dsw-alias-state-warn-primary)}
.dsk-rules-kv{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:8px}
.dsk-rules-kv .dsk-kv-value{font-size:13px}
.dsk-modal-mask{position:fixed;inset:0;z-index:90;display:flex;align-items:center;justify-content:center;padding:22px;background:color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent);backdrop-filter:blur(2px)}
.dsk-modal{display:flex;flex-direction:column;width:min(560px,calc(100vw - 44px));max-height:min(82vh,720px);border-radius:14px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);box-shadow:0 22px 60px color-mix(in srgb, var(--dsw-alias-label-primary) 22%, transparent);overflow:hidden}
.dsk-modal-head{display:flex;align-items:center;gap:8px;padding:14px 16px 10px}
.dsk-modal-title{margin:0;font-size:15px;font-weight:650}
.dsk-modal-head .dsk-iconbtn{margin-left:auto}
.dsk-modal-body{padding:0 16px 14px;overflow-y:auto;display:flex;flex-direction:column;gap:10px;font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}
.dsk-modal-body b{color:var(--dsw-alias-label-primary)}
.dsk-modal-body .dsk-kv-item{padding:7px 9px}
.dsk-modal-body .dsk-kv-value{font-size:14px}
.dsk-warnbox{padding:9px 11px;border-radius:9px;border:1px solid var(--dsw-alias-state-warn-secondary);color:var(--dsw-alias-state-warn-primary);background:var(--dsw-alias-bg-layer-1);font-size:12px;line-height:1.55}
.dsk-warnbox.is-danger{border-color:var(--dsw-alias-state-error-secondary);color:var(--dsw-alias-state-error-primary)}
.dsk-acknote{display:flex;align-items:center;gap:6px;font-size:11.5px}
.dsk-acknote.is-ok{color:var(--dsw-alias-state-success-primary)}
.dsk-acknote.is-bad{color:var(--dsw-alias-state-error-primary)}
.dsk-modal-foot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:11px 16px 14px;border-top:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.dsk-modal-foot .dsk-hint{font-size:10.5px;color:var(--dsw-alias-label-tertiary)}
.dsk-modal-foot .dsk-section-spacer{flex:1 1 auto}
.dsk-footer{display:flex;flex-wrap:wrap;gap:4px 14px;padding-top:12px;font-size:10.5px;line-height:1.6;color:var(--dsw-alias-label-tertiary);border-top:1px solid var(--dsw-alias-border-l1)}
.dsk-footer .dsk-safety{color:var(--dsw-alias-state-success-primary)}
@keyframes dsk-slide{0%{transform:translateX(-100%)}50%{transform:translateX(160%)}100%{transform:translateX(320%)}}
@container (max-width:780px){
  .dsk-topgrid{grid-template-columns:1fr}
  .dsk-cards{grid-template-columns:1fr}
  .dsk-hrow{grid-template-columns:120px 92px 84px 70px 78px minmax(70px,1fr);}
  .dsk-hrow .dsk-hcell.is-action{grid-column:1/-1;text-align:right}
  .dsk-maprow{grid-template-columns:minmax(90px,150px) minmax(0,1fr) 78px}
  .dsk-mapfiles{display:none}
}
@container (max-width:560px){
  .dsk-root{padding:14px 13px 20px;gap:12px}
  .dsk-title{font-size:17px}
  .dsk-table-head,.dsk-row{grid-template-columns:24px minmax(0,1fr) 82px}
  .dsk-row .dsk-cell.is-modified,.dsk-row .dsk-cell.is-kind,.dsk-table-head .dsk-cell.is-modified,.dsk-table-head .dsk-cell.is-kind{display:none}
  .dsk-maprow{grid-template-columns:minmax(0,1fr) 76px}
  .dsk-mapbar{display:none}
  .dsk-mode small{display:none}
  .dsk-hrow{grid-template-columns:100px 1fr auto;gap:6px}
  .dsk-hrow .dsk-hcell.is-trigger,.dsk-hrow .dsk-hcell.is-files,.dsk-hrow .dsk-hcell.is-state,.dsk-hrow .dsk-hcell.is-head{display:none}
  .dsk-actionbar{align-items:stretch}
}
@media (max-width:780px){
  .dsk-topgrid{grid-template-columns:1fr}
  .dsk-cards{grid-template-columns:1fr}
}
@media (prefers-reduced-motion:reduce){
  .dsk-progress-fill,.dsk-bar-fill,.dsk-expand svg{transition:none;animation:none}
}
`

    // ---------------------------------------------------------------------------------
    // 基础展示组件
    // ---------------------------------------------------------------------------------

    function Badge({ tone, children, title }) {
      const className = tone ? `dsk-badge is-${tone}` : 'dsk-badge'
      return h('span', { className, title: title || undefined }, children)
    }

    function Section({ title, hint, actions, children, className }) {
      return h(
        'section',
        { className: className ? `dsk-section ${className}` : 'dsk-section' },
        title || hint || actions
          ? h(
              'div',
              { className: 'dsk-section-head' },
              title ? h('h3', { className: 'dsk-section-title' }, title) : null,
              hint ? h('span', { className: 'dsk-section-hint' }, hint) : null,
              actions ? h('span', { className: 'dsk-section-spacer' }) : null,
              actions,
            )
          : null,
        children,
      )
    }

    function StatusBadge({ platformOk, version, platform, jobRunning, quarantineBytes }) {
      const nodes = []
      if (version) nodes.push(h(Badge, { key: 'v', tone: 'info' }, t('footer.version', { version })))
      nodes.push(h(Badge, { key: 'os', tone: platformOk ? 'ok' : 'bad' }, platformOk ? 'Windows' : (platform || t('common.unknown'))))
      if (quarantineBytes > 0) {
        nodes.push(h(Badge, { key: 'q', tone: 'warn' }, t('footer.quarantine', { size: formatBytes(quarantineBytes) })))
      }
      if (jobRunning) nodes.push(h(Badge, { key: 'job', tone: 'warn' }, t('status.running')))
      return h('div', { className: 'dsk-badges' }, nodes)
    }

    // 卷标兜底：极旧的 PowerShell（5.1 未切换控制台编码）会把 GBK「系统」按 UTF-8 解成
    // 「ϵͳ」这类希腊/西里尔字母。这类明显乱码不渲染，退回本地化文案。
    function safeVolumeLabel(label) {
      const text = String(label || '').trim()
      if (!text) return ''
      if (/[\uFFFD\u03F5\u0373]/.test(text)) return ''
      return text
    }

    function VolumePanel({ volumes }) {
      const items = Array.isArray(volumes) ? volumes : []
      let body
      if (items.length === 0) {
        body = h('span', { className: 'dsk-msg' }, t('volume.empty'))
      } else {
        body = h(
          'div',
          { className: 'dsk-volumes' },
          items.map((volume, index) => {
            const mount = String(volume.mount || volume.name || `#${index + 1}`)
            const total = Number(volume.totalBytes) || 0
            const free = Number(volume.freeBytes) || 0
            const usedPctRaw = Number(volume.usedPct)
            const usedPct = Number.isFinite(usedPctRaw)
              ? Math.max(0, Math.min(100, usedPctRaw))
              : total > 0
                ? Math.max(0, Math.min(100, ((total - free) / total) * 100))
                : 0
            const tone = usedPct >= 90 ? 'is-bad' : usedPct >= 80 ? 'is-warn' : 'is-ok'
            return h(
              'div',
              { className: 'dsk-volume', key: mount },
              h(
                'div',
                { className: 'dsk-volume-head' },
                h('span', { className: 'dsk-volume-name' }, mount),
                h('span', { className: 'dsk-volume-label' }, safeVolumeLabel(volume.label) || t('volume.labelFallback')),
                h(
                  'span',
                  { className: 'dsk-volume-meta' },
                  `${t('volume.free', { size: formatBytes(free) })} · ${t('volume.total', { size: formatBytes(total) })}`,
                ),
              ),
              h(
                'div',
                {
                  className: 'dsk-bar',
                  role: 'img',
                  'aria-label': t('aria.volumeBar', { mount, pct: formatPct(usedPct) }),
                  title: t('volume.used', { pct: formatPct(usedPct) }),
                },
                h('div', { className: `dsk-bar-fill ${tone}`, style: { width: `${usedPct}%` } }),
              ),
            )
          }),
        )
      }
      return h(Section, { title: t('volume.title') }, body)
    }

    function healthTone(score) {
      const value = Number(score) || 0
      if (value >= 80) return 'var(--dsw-alias-state-success-primary)'
      if (value >= 60) return 'var(--dsw-alias-state-warn-primary)'
      return 'var(--dsw-alias-state-error-primary)'
    }

    function HealthPanel({ health, junkBytes }) {
      if (!health) {
        return h(Section, { title: t('health.title') }, h('span', { className: 'dsk-msg' }, t('health.empty')))
      }
      const scoreRaw = Number(health.score)
      const score = Number.isFinite(scoreRaw) ? Math.max(0, Math.min(100, Math.round(scoreRaw))) : 0
      const radius = 38
      const circumference = 2 * Math.PI * radius
      const offset = circumference * (1 - score / 100)
      const tips = Array.isArray(health.tips) ? health.tips : []
      const junk = Number.isFinite(Number(junkBytes)) ? Number(junkBytes) : Number(health.junkBytes) || 0
      return h(
        Section,
        { title: t('health.title') },
        h(
          'div',
          { className: 'dsk-health' },
          h(
            'div',
            { className: 'dsk-ring' },
            h(
              'svg',
              {
                viewBox: '0 0 100 100',
                width: 92,
                height: 92,
                role: 'img',
                'aria-label': t('aria.healthRing', { score }),
              },
              h('circle', {
                cx: 50,
                cy: 50,
                r: radius,
                fill: 'none',
                stroke: 'var(--dsw-alias-border-l2)',
                strokeWidth: 8,
              }),
              h('circle', {
                cx: 50,
                cy: 50,
                r: radius,
                fill: 'none',
                stroke: healthTone(score),
                strokeWidth: 8,
                strokeLinecap: 'round',
                strokeDasharray: `${circumference} ${circumference}`,
                strokeDashoffset: offset,
                transform: 'rotate(-90 50 50)',
              }),
            ),
            h(
              'div',
              { className: 'dsk-ring-label' },
              h('b', null, String(score)),
              h('span', null, String(health.grade || t('health.score'))),
            ),
          ),
          h(
            'div',
            { className: 'dsk-health-meta' },
            h('b', null, t('health.free', { pct: formatPct(health.freePct) })),
            h('span', null, junk > 0 ? t('health.junk', { size: formatBytes(junk) }) : t('health.junkNone')),
            tips.length > 0
              ? h(
                  'div',
                  { className: 'dsk-tips' },
                  tips.slice(0, 3).map((tip, index) => {
                    const level = tip && tip.level === 'warn' ? 'is-warn' : tip && tip.level === 'info' ? 'is-good' : ''
                    return h(
                      'span',
                      { className: `dsk-tip ${level}`, key: `${tip && tip.code ? tip.code : 'tip'}-${index}` },
                      String((tip && tip.text) || (tip && tip.code) || ''),
                    )
                  }),
                )
              : null,
          ),
        ),
      )
    }

    function TabBar({ tab, onSelect, counts }) {
      const tabs = [
        { id: 'clean', labelKey: 'tab.clean' },
        { id: 'analyze', labelKey: 'tab.analyze' },
        { id: 'history', labelKey: 'tab.history' },
        { id: 'rules', labelKey: 'tab.rules' },
      ]
      return h(
        'div',
        { className: 'dsk-tabs', role: 'tablist', 'aria-label': t('aria.tabs') },
        tabs.map((item) =>
          h(
            'button',
            {
              key: item.id,
              type: 'button',
              role: 'tab',
              'aria-selected': tab === item.id,
              'aria-label': t('aria.tab', { label: t(item.labelKey) }),
              className: tab === item.id ? 'dsk-tab is-active' : 'dsk-tab',
              onClick: () => onSelect(item.id),
            },
            t(item.labelKey),
            counts && counts[item.id] !== undefined && counts[item.id] !== null
              ? h('span', { className: 'dsk-tab-count' }, String(counts[item.id]))
              : null,
          ),
        ),
      )
    }

    function NoticeBanner({ notice, onDismiss }) {
      if (!notice) return null
      const tone = notice.tone === 'error'
        ? 'is-error'
        : notice.tone === 'warn'
          ? 'is-warn'
          : notice.tone === 'success'
            ? 'is-success'
            : 'is-info'
      return h(
        'div',
        { className: `dsk-notice ${tone}`, role: notice.tone === 'error' ? 'alert' : 'status' },
        h('span', { className: 'dsk-notice-text' }, notice.text),
        onDismiss
          ? h(
              'button',
              {
                type: 'button',
                className: 'dsk-iconbtn',
                title: t('action.dismiss'),
                'aria-label': t('aria.closeNotice'),
                onClick: onDismiss,
              },
              h(CloseGlyph, { size: 13 }),
            )
          : null,
      )
    }

    function JobProgress({ job, busy, onCancel }) {
      if (!job) return null
      const progress = job.progress || {}
      const total = Number(progress.total) || 0
      const done = Number(progress.done) || 0
      const indeterminate = !(total > 0)
      const pct = indeterminate ? 0 : Math.max(0, Math.min(100, (done / total) * 100))
      const kindLabel = JOB_KEYS[job.kind] ? t(JOB_KEYS[job.kind]) : String(job.kind || '')
      const phaseKey = PHASE_KEYS[progress.phase]
      const phaseLabel = phaseKey ? t(phaseKey) : String(progress.phase || '')
      const bytes = Number(progress.bytes) || 0
      const current = typeof progress.current === 'string' ? progress.current : ''
      const running = job.status === 'running'
      return h(
        'div',
        { className: 'dsk-progress-card', role: 'status', 'aria-live': 'polite' },
        h(
          'div',
          { className: 'dsk-progress-head' },
          h('span', null, `${kindLabel}${phaseLabel ? ` · ${phaseLabel}` : ''}`),
          running ? h(Badge, { tone: 'warn' }, t('status.running')) : null,
          running
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsk-btn is-mini',
                  disabled: !!busy,
                  title: busy ? t('bar.disabled.busy') : t('action.cancelJob'),
                  onClick: onCancel,
                },
                t('action.cancelJob'),
              )
            : null,
        ),
        h(
          'div',
          { className: indeterminate ? 'dsk-progress is-indeterminate' : 'dsk-progress' },
          h('div', { className: 'dsk-progress-fill', style: indeterminate ? undefined : { width: `${pct}%` } }),
        ),
        h(
          'div',
          { className: 'dsk-progress-meta' },
          total > 0 ? h('span', null, t('job.progress', { done: formatInt(done), total: formatInt(total) })) : null,
          total > 0 ? h('span', null, formatPct(pct)) : h('span', null, t('action.working')),
          bytes > 0 ? h('span', null, t('job.bytes', { size: formatBytes(bytes) })) : null,
        ),
        current
          ? h('div', { className: 'dsk-path', title: current }, t('job.current', { path: current }))
          : null,
      )
    }

    function CleanResultCard({ result, categories, onUndo, onClose }) {
      if (!result) return null
      const mode = MODES.indexOf(result.mode) >= 0 ? result.mode : 'quarantine'
      const modeLabel = t(MODE_KEYS[mode])
      const failed = Number(result.failed) || 0
      const truncated = result.truncated === true
      const restorable = result.mode === 'quarantine' && !(result.quarantine && result.quarantine.restorable === false)
      const errors = Array.isArray(result.errors) ? result.errors : []
      const breakdown = Array.isArray(result.categoryBreakdown) ? result.categoryBreakdown : []
      const titleById = new Map()
      for (const category of Array.isArray(categories) ? categories : []) {
        if (category && typeof category.id === 'string') titleById.set(category.id, category.title || category.id)
      }
      return h(
        'div',
        { className: failed > 0 || truncated ? 'dsk-result is-warn' : 'dsk-result' },
        h(
          'div',
          { className: 'dsk-result-head' },
          h('h3', null, t('result.title')),
          h('span', { className: 'dsk-section-hint' }, `${t('result.batch')} ${result.batchId || t('common.none')}`),
          h('span', { className: 'dsk-section-spacer' }),
          h(
            'button',
            { type: 'button', className: 'dsk-btn is-mini', onClick: onClose, title: t('result.close') },
            t('action.close'),
          ),
        ),
        h(
          'div',
          { className: 'dsk-kv' },
          h(
            'div',
            { className: 'dsk-kv-item' },
            h('span', { className: 'dsk-kv-label' }, t('result.mode')),
            h('span', { className: 'dsk-kv-value' }, modeLabel),
          ),
          h(
            'div',
            { className: 'dsk-kv-item' },
            h('span', { className: 'dsk-kv-label' }, t('result.files')),
            h('span', { className: 'dsk-kv-value' }, formatInt(result.files)),
          ),
          h(
            'div',
            { className: 'dsk-kv-item' },
            h('span', { className: 'dsk-kv-label' }, t('result.bytes')),
            h('span', { className: 'dsk-kv-value' }, formatBytes(result.bytes)),
          ),
          h(
            'div',
            { className: 'dsk-kv-item' },
            h('span', { className: 'dsk-kv-label' }, t('result.failed')),
            h('span', { className: 'dsk-kv-value' }, formatInt(failed)),
          ),
          h(
            'div',
            { className: 'dsk-kv-item' },
            h('span', { className: 'dsk-kv-label' }, t('result.skipped')),
            h('span', { className: 'dsk-kv-value' }, formatInt(result.skipped)),
          ),
        ),
        result.mode === 'quarantine'
          ? h(
              'div',
              { className: restorable ? 'dsk-acknote is-ok' : 'dsk-acknote is-bad' },
              restorable ? t('result.restorable') : t('result.notRestorable'),
            )
          : h('div', { className: 'dsk-warnbox' }, result.mode === 'recycle' ? t('confirm.warningRecycle') : t('confirm.warningDelete')),
        truncated ? h('div', { className: 'dsk-warnbox' }, t('result.truncated')) : null,
        breakdown.length > 0
          ? h(
              'div',
              { className: 'dsk-breakdown' },
              h('span', { className: 'dsk-kv-label' }, t('result.breakdown')),
              breakdown.map((row, index) =>
                h(
                  'div',
                  { className: 'dsk-breakdown-row', key: `${row.categoryId || 'cat'}-${index}` },
                  h('span', null, String(titleById.get(String(row.categoryId || '')) || row.categoryId || '')),
                  h('b', null, formatBytes(row.bytes)),
                  h('span', { className: 'dsk-hnum' }, t('common.files', { n: formatInt(row.files) })),
                ),
              ),
            )
          : null,
        h(
          'div',
          { className: 'dsk-errors' },
          h('span', { className: 'dsk-kv-label' }, t('result.errors')),
          errors.length === 0
            ? h('span', null, t('result.noErrors'))
            : errors.slice(0, 8).map((error, index) =>
                h(
                  'div',
                  { key: `${error.path || 'err'}-${index}`, title: error.path || undefined },
                  h('code', null, `${error.path || t('common.unknown')} — ${reasonText(error.reason || error.code) || t('common.unknown')}`),
                ),
              ),
          errors.length > 8
            ? h('span', { className: 'dsk-items-note' }, t('result.errorsMore', { n: errors.length - 8 }))
            : null,
        ),
        restorable && result.batchId
          ? h(
              'div',
              { className: 'dsk-card-foot' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsk-btn',
                  onClick: () => onUndo(result),
                  title: t('result.quarantineRestorable'),
                },
                h(RestoreGlyph, { size: 13 }),
                t('result.undo'),
              ),
            )
          : null,
      )
    }

    // ---------------------------------------------------------------------------------
    // 清理页：类别卡片
    // ---------------------------------------------------------------------------------

    function CategoryCard({
      category,
      checked,
      expanded,
      disabled,
      disabledReason,
      onToggle,
      onExpand,
      onReveal,
    }) {
      const scan = (category && category.scan) || {}
      const risk = category && RISK_KEYS[category.risk] ? category.risk : 'info'
      const action = category ? category.action : 'info'
      const selectable = action === 'clean' && risk !== 'info'
      const bytes = Number(scan.bytes) || 0
      const files = Number(scan.files) || 0
      const skipped = Number(scan.skipped) || 0
      const denied = Number(scan.denied) || 0
      const items = Array.isArray(scan.items) ? scan.items : []
      const sizeOnly = scan.sizeOnly === true
      const truncated = scan.truncated === true
      const title = String((category && category.title) || (category && category.id) || '')
      const reason = String((category && category.reason) || '')
      const detail = String((category && category.detail) || '')
      const minAge = Number(category && category.minAgeDays)
      const riskTone = risk === 'safe' ? 'ok' : risk === 'review' ? 'warn' : 'info'
      const toggle = selectable && !disabled ? () => onToggle(category.id) : undefined

      return h(
        'div',
        {
          className: ['dsk-card', checked ? 'is-selected' : '', selectable && !disabled ? 'is-selectable' : '', selectable ? '' : 'is-info'].filter(Boolean).join(' '),
        },
        h(
          'div',
          { className: 'dsk-card-head', onClick: toggle, title: toggle ? t('scan.cardToggleHint') : undefined },
          selectable
            ? h('input', {
                type: 'checkbox',
                className: 'dsk-check',
                checked: !!checked,
                disabled: !!disabled,
                title: disabled ? disabledReason : undefined,
                'aria-label': t('aria.selectCategory', { title }),
                onClick: (event) => event.stopPropagation(),
                onChange: () => onToggle(category.id),
              })
            : h('span', { className: 'dsk-check', 'aria-hidden': true }),
          h(
            'div',
            { className: 'dsk-card-title', title: detail || reason || title },
            h('span', null, title),
            h(Badge, { tone: riskTone }, t(RISK_KEYS[risk])),
            category && category.requiresAdmin ? h(Badge, { tone: 'warn' }, t('scan.requiresAdmin')) : null,
          ),
        ),
        h(
          'div',
          { className: 'dsk-card-meta' },
          h('b', null, formatBytes(bytes)),
          h('span', null, t('common.files', { n: formatInt(files) })),
          minAge > 0 ? h('span', null, t('scan.minAge', { days: formatInt(minAge) })) : null,
          skipped > 0 ? h('span', null, t('scan.skipped', { n: formatInt(skipped) })) : null,
          denied > 0 ? h('span', null, t('scan.denied', { n: formatInt(denied) })) : null,
          truncated ? h(Badge, { tone: 'warn' }, t('scan.truncated')) : null,
        ),
        reason ? h('p', { className: 'dsk-card-reason', title: detail || undefined, onClick: toggle }, reason) : null,
        action === 'info' ? h('p', { className: 'dsk-card-reason' }, detail || t('scan.noItemsForInfo')) : null,
        h(
          'div',
          { className: 'dsk-card-foot' },
          action === 'info'
            ? null
            : items.length > 0 || sizeOnly
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'dsk-expand',
                  onClick: () => onExpand(category.id),
                  'aria-expanded': !!expanded,
                  'aria-label': expanded
                    ? t('aria.collapseCategory', { title })
                    : t('aria.expandCategory', { title }),
                  title: expanded ? t('scan.collapse') : t('scan.expand'),
                },
                h(ChevronGlyph, { open: !!expanded }),
                expanded ? t('scan.collapse') : t('scan.expand'),
                h('span', { className: 'dsk-tab-count' }, formatInt(items.length)),
              )
            : null,
        ),
        expanded
          ? h(
              'div',
              { className: 'dsk-items' },
              sizeOnly
                ? h('div', { className: 'dsk-items-note' }, t('scan.sizeOnly'))
                : items.length === 0
                  ? h('div', { className: 'dsk-items-note' }, t('scan.noItems'))
                  : items.slice(0, MAX_ITEMS).map((item, index) => {
                      const path = String((item && item.path) || '')
                      const parts = splitPath(path)
                      return h(
                        'div',
                        { className: 'dsk-item', key: `${path}-${index}` },
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsk-item-path',
                            title: t('aria.revealPath', { path }) || path,
                            'aria-label': t('aria.revealPath', { path }),
                            onClick: () => onReveal(path),
                          },
                          h('span', { className: 'dsk-item-name' }, parts.name),
                          parts.dir ? h('span', { className: 'dsk-item-dir' }, parts.dir) : null,
                        ),
                        h('span', { className: 'dsk-item-size' }, formatBytes(item && item.bytes)),
                      )
                    }),
              !sizeOnly && items.length >= MAX_ITEMS
                ? h(
                    'div',
                    { className: 'dsk-items-note' },
                    `${t('scan.itemsLimit', { n: MAX_ITEMS })} (${t('scan.itemsTotal', { n: formatInt(files) })})`,
                  )
                : !sizeOnly && items.length > 0 && files > items.length
                  ? h('div', { className: 'dsk-items-note' }, t('scan.itemsTotal', { n: formatInt(files) }))
                  : null,
            )
          : null,
      )
    }

    function GroupBlock({ group, categories, selected, expanded, disabled, disabledReason, actions }) {
      const key = GROUP_LABEL_KEYS[group] || 'scan.group.other'
      const sumBytes = sumBy(categories, (category) => category.scan && category.scan.bytes)
      const reviewOnly = categories.length > 0 && categories.every((category) => category && category.risk === 'review')
      return h(
        'div',
        { className: 'dsk-group' },
        h(
          'div',
          { className: 'dsk-group-head' },
          h('span', { className: 'dsk-group-title' }, t(key)),
          h('span', { className: 'dsk-group-sum' }, formatBytes(sumBytes)),
          reviewOnly ? h('span', { className: 'dsk-section-hint' }, t('scan.reviewGroupHint')) : null,
          h('span', { className: 'dsk-section-spacer' }),
        ),
        h(
          'div',
          { className: 'dsk-cards' },
          categories.map((category) =>
            h(CategoryCard, {
              key: category.id,
              category,
              checked: selected.has(category.id),
              expanded: expanded.has(category.id),
              disabled,
              disabledReason,
              onToggle: actions.onToggle,
              onExpand: actions.onExpand,
              onReveal: actions.onReveal,
            }),
          ),
        ),
      )
    }

    // ---------------------------------------------------------------------------------
    // 确认弹层（组件内 fixed 遮罩，无 portal）
    // ---------------------------------------------------------------------------------

    function Dialog({
      title,
      tone,
      children,
      confirmLabel,
      onConfirm,
      cancelLabel,
      onCancel,
      busy,
      confirmDisabled,
      confirmTitle,
      hideConfirm,
      danger,
    }) {
      const confirmRef = useRef(null)
      const cancelRef = useRef(null)
      const escapeRef = useRef(onCancel)
      escapeRef.current = onCancel

      useEffect(() => {
        // 危险动作默认把焦点放在「取消」，避免回车误删；普通确认才聚焦确认键。
        const node = danger ? cancelRef.current : confirmRef.current
        if (node && typeof node.focus === 'function') {
          try {
            node.focus()
          } catch {
            /* 忽略焦点失败 */
          }
        }
      }, [])

      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          if (busy) return
          const handler = escapeRef.current
          if (typeof handler === 'function') {
            event.preventDefault()
            handler()
          }
        }
        window.addEventListener('keydown', onKeyDown)
        return () => window.removeEventListener('keydown', onKeyDown)
      }, [busy])

      const confirmClassName = danger ? 'dsk-btn is-danger-solid' : 'dsk-btn is-primary'
      return h(
        'div',
        {
          className: 'dsk-modal-mask',
          role: 'presentation',
          onMouseDown: (event) => {
            if (event.target === event.currentTarget && !busy) onCancel()
          },
        },
        h(
          'div',
          {
            className: 'dsk-modal',
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': title,
            onMouseDown: (event) => event.stopPropagation(),
          },
          h(
            'div',
            { className: 'dsk-modal-head' },
            h('h3', { className: 'dsk-modal-title' }, title),
            h(
              'button',
              {
                type: 'button',
                className: 'dsk-iconbtn',
                title: t('action.close'),
                'aria-label': t('aria.closeModal'),
                disabled: !!busy,
                onClick: onCancel,
              },
              h(CloseGlyph, { size: 15 }),
            ),
          ),
          h('div', { className: 'dsk-modal-body' }, tone === 'danger' ? h('div', { className: 'dsk-warnbox is-danger' }, children) : children),
          h(
            'div',
            { className: 'dsk-modal-foot' },
            h('span', { className: 'dsk-hint' }, t('confirm.escape')),
            h('span', { className: 'dsk-section-spacer' }),
            hideConfirm
              ? null
              : h(
                  'button',
                  {
                    type: 'button',
                    ref: confirmRef,
                    className: confirmClassName,
                    disabled: !!busy || !!confirmDisabled,
                    title: confirmTitle || undefined,
                    onClick: onConfirm,
                  },
                  busy ? t('action.working') : confirmLabel || t('action.confirm'),
                ),
            h(
              'button',
              { type: 'button', ref: cancelRef, className: 'dsk-btn', disabled: !!busy, onClick: onCancel },
              cancelLabel || t('confirm.cancel'),
            ),
          ),
        ),
      )
    }

    // ---------------------------------------------------------------------------------
    // 清理页
    // ---------------------------------------------------------------------------------

    function CleanTab({
      data,
      scan,
      jobRunning,
      platformOk,
      busy,
      selected,
      expanded,
      mode,
      ack,
      permanentAllowed,
      scanCats,
      groups,
      selectedBytes,
      selectedFiles,
      selectedCategories,
      protectedCount,
      onScan,
      onToggleCategory,
      onExpandCategory,
      onSelectSafe,
      onSelectReview,
      onClearSelection,
      onReveal,
      onMode,
      onAck,
      onClean,
      lastClean,
      onUndoResult,
      onCloseResult,
      onRetry,
      error,
    }) {
      const scanExists = !!scan
      const planToken = scan && scan.planToken ? String(scan.planToken) : ''
      const totals = (scan && scan.totals) || {}
      const warnings = (scan && Array.isArray(scan.warnings)) ? scan.warnings : []
      // 权限/占用导致的读取失败会产生每类别一条 info 提示；合并成一行，避免看起来像一串报错。
      const errorWarnings = warnings.filter((warning) => warning && warning.code === 'scan-errors')
      const shownWarnings = warnings.filter((warning) => !(warning && warning.code === 'scan-errors'))
      const scanProtected = scan && scan.protected ? scan.protected : null
      const health = data && data.health ? data.health : null
      const volumes = data && Array.isArray(data.volumes) ? data.volumes : []
      const junkBytes = health && Number.isFinite(Number(health.junkBytes)) ? Number(health.junkBytes) : 0

      const nodes = []
      const scanStale = scanExists && Number(data && data.scanAgeMs) > 30 * 60 * 1000
      if (scanStale) {
        nodes.push(h(
          'div',
          { className: 'dsk-notice is-warn dsk-stale', key: 'stale' },
          h('span', { className: 'dsk-notice-text' }, t('scan.staleBanner', { time: formatTime(scan && scan.finishedAt) || '' })),
          h(
            'button',
            {
              type: 'button',
              className: 'dsk-btn is-mini is-primary',
              disabled: !!busy || jobRunning || !platformOk,
              onClick: onScan,
            },
            h(ScanGlyph, { size: 13 }),
            t('action.rescan'),
          ),
        ))
      }
      nodes.push(h('div', { className: 'dsk-topgrid', key: 'top' },
        h(VolumePanel, { volumes }),
        h(HealthPanel, { health, junkBytes }),
      ))

      const disabledReason = !platformOk
        ? t('bar.disabled.platform')
        : jobRunning || busy
          ? t('bar.disabled.busy')
          : ''

      const scanActions = h(
        'div',
        { className: 'dsk-scanbar' },
        h('span', { className: 'dsk-section-hint' }, t('scan.hint')),
        h(
          'button',
          {
            type: 'button',
            className: 'dsk-btn is-primary',
            disabled: !platformOk || !!busy || jobRunning,
            title: !platformOk
              ? t('bar.disabled.platform')
              : busy || jobRunning
                ? t('bar.disabled.busy')
                : t('aria.scan'),
            'aria-label': t('aria.scan'),
            onClick: onScan,
          },
          h(ScanGlyph, { size: 14 }),
          scanExists ? t('action.rescan') : t('action.scan'),
        ),
      )

      let scanBody
      if (!scanExists) {
        scanBody = h(
          'div',
          { className: 'dsk-empty' },
          h(DiskGlyph, { size: 28 }),
          h('b', null, t('scan.empty')),
          h('span', null, t('scan.emptyHint')),
          h(
            'button',
            {
              type: 'button',
              className: 'dsk-btn is-primary',
              disabled: !platformOk || !!busy || jobRunning,
              title: !platformOk ? t('bar.disabled.platform') : busy || jobRunning ? t('bar.disabled.busy') : t('action.scan'),
              onClick: onScan,
            },
            h(ScanGlyph, { size: 14 }),
            t('action.scan'),
          ),
        )
      } else {
        scanBody = h(
          'div',
          { className: 'dsk-list' },
          h(
            'div',
            { className: 'dsk-scan-stats' },
            h('b', null, t('scan.totals', { size: formatBytes(totals.bytes), files: formatInt(totals.files) })),
            h('span', { className: 'is-safe' }, t('scan.safe', { size: formatBytes(totals.safeBytes) })),
            h('span', { className: 'is-review' }, t('scan.review', { size: formatBytes(totals.reviewBytes) })),
            h('span', { className: 'is-info' }, t('scan.info', { size: formatBytes(totals.infoBytes) })),
            protectedCount > 0 ? h('span', null, t('scan.protected', { n: formatInt(protectedCount) })) : null,
            scan && scan.finishedAt ? h('span', null, t('scan.age', { time: formatTime(scan.finishedAt) })) : null,
          ),
          h(
            'div',
            { className: 'dsk-plan' },
            h('span', null, t('scan.plan')),
            planToken ? h('code', { title: planToken }, planToken.slice(0, 16)) : h('code', null, t('common.none')),
            h('span', null, t('scan.planHint')),
          ),
          warnings.length > 0
            ? h(
                'div',
                { className: 'dsk-notice-list' },
                shownWarnings.map((warning, index) =>
                  h(
                    'div',
                    {
                      key: `${(warning && warning.code) || 'w'}-${index}`,
                      className: `dsk-notice ${warning && warning.level === 'warn' ? 'is-warn' : 'is-info'}`,
                    },
                    h('span', { className: 'dsk-notice-text' }, String((warning && warning.text) || (warning && warning.code) || '')),
                  ),
                ),
                errorWarnings.length > 0
                  ? h(
                      'div',
                      { className: 'dsk-notice is-info' },
                      h('span', { className: 'dsk-notice-text' }, t('scan.errorsSummary', { n: formatInt(errorWarnings.length) })),
                    )
                  : null,
              )
            : null,
          scanProtected && scanProtected.count > 0 && Array.isArray(scanProtected.samples)
            ? h(
                'div',
                { className: 'dsk-scansamples' },
                h('span', { className: 'dsk-label' }, `${t('scan.protected', { n: formatInt(scanProtected.count) })}`),
                h(
                  'div',
                  { className: 'dsk-errors' },
                  scanProtected.samples.slice(0, 5).map((sample, index) =>
                    h(
                      'div',
                      { key: `${sample.path || 'p'}-${index}`, title: sample.path || undefined },
                      h('code', null, `${sample.path || ''} — ${sample.reason || ''}`),
                    ),
                  ),
                ),
              )
            : null,
        )
      }

      nodes.push(h(Section, { key: 'scan', title: t('scan.heading'), actions: scanActions }, scanBody))

      if (lastClean) {
        nodes.push(h(CleanResultCard, {
          key: 'result',
          result: lastClean,
          categories: scanCats,
          onUndo: onUndoResult,
          onClose: onCloseResult,
        }))
      }

      if (scanExists && scanCats.length > 0) {
        nodes.push(h(
          'div',
          { className: 'dsk-scanbar', key: 'selectbar' },
          h('span', { className: 'dsk-section-hint' }, t('scan.selectedHint')),
          h('span', { className: 'dsk-section-spacer' }),
          h(
            'button',
            {
              type: 'button',
              className: 'dsk-btn is-mini',
              disabled: !!disabledReason,
              title: disabledReason || undefined,
              'aria-label': t('aria.selectAll'),
              onClick: onSelectSafe,
            },
            t('scan.selectSafe'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsk-btn is-mini',
              disabled: !!disabledReason,
              title: disabledReason || t('scan.selectReview'),
              'aria-label': t('aria.selectReview'),
              onClick: onSelectReview,
            },
            t('scan.selectReview'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'dsk-btn is-mini',
              disabled: !!disabledReason || selected.size === 0,
              title: disabledReason || (selected.size === 0 ? t('bar.disabled.noSelection') : undefined),
              'aria-label': t('aria.selectNone'),
              onClick: onClearSelection,
            },
            t('scan.clearSelection'),
          ),
        ))
        nodes.push(h(
          'div',
          { className: 'dsk-groups', key: 'groups' },
          groups.map((group) =>
            h(GroupBlock, {
              key: group.group,
              group: group.group,
              categories: group.categories,
              selected,
              expanded,
              disabled: !!disabledReason,
              disabledReason,
              actions: {
                onToggle: onToggleCategory,
                onExpand: onExpandCategory,
                onReveal,
              },
            }),
          ),
        ))
      }

      // —— 底部固定操作条 ——
      let cleanDisabledReason = ''
      if (!platformOk) cleanDisabledReason = t('bar.disabled.platform')
      else if (busy || jobRunning) cleanDisabledReason = t('bar.disabled.busy')
      else if (!scanExists || !planToken) cleanDisabledReason = t('bar.disabled.noPlan')
      else if (Number(data && data.scanAgeMs) > 30 * 60 * 1000) cleanDisabledReason = t('bar.disabled.staleScan')
      else if (selected.size === 0) cleanDisabledReason = t('bar.disabled.noSelection')
      else if (mode === 'delete' && !permanentAllowed) cleanDisabledReason = t('bar.disabled.permanent')
      else if (mode === 'delete' && selectedCategories.some((category) => category.risk !== 'safe')) cleanDisabledReason = t('bar.disabled.permanentReview')
      else if (mode === 'delete' && !ack) cleanDisabledReason = t('bar.disabled.ack')

      const modeNodes = MODES.map((candidate) => {
        const label = t(MODE_KEYS[candidate])
        const hint = t(MODE_HINT_KEYS[candidate])
        const disabled = candidate === 'delete' && !permanentAllowed
        return h(
          'button',
          {
            key: candidate,
            type: 'button',
            className: mode === candidate ? 'dsk-mode is-active' : 'dsk-mode',
            role: 'radio',
            'aria-checked': mode === candidate,
            'aria-label': t('bar.modeHint', { mode: label, hint }),
            disabled,
            title: disabled ? t('bar.disabled.permanent') : hint,
            onClick: () => {
              if (!disabled) onMode(candidate)
            },
          },
          h('span', null, label),
          h('small', null, hint),
        )
      })

      // 清理完成后，底部操作条切换为结果条：撤销入口永远在拇指边，不用滚回上方找。
      const hasCleanResult = !!lastClean && Number(lastClean.files) > 0
      const cleanButtonLabel = mode === 'delete' ? t('bar.cleanPermanent') : t('bar.clean')
      const ackLabel = t('bar.ack', { n: formatInt(selectedFiles) })
      // 扫描过期时，主按钮直接变成「重新扫描」：按钮不用禁用、用户点一下就能继续。
      const cleanOrRescan = scanStale
        ? h(
            'button',
            {
              type: 'button',
              className: 'dsk-btn is-primary',
              disabled: !!busy || jobRunning || !platformOk,
              title: t('scan.staleBanner', { time: formatTime(scan && scan.finishedAt) || '' }),
              onClick: onScan,
            },
            h(ScanGlyph, { size: 14 }),
            t('action.rescan'),
          )
        : h(
            'button',
            {
              type: 'button',
              className: mode === 'delete' ? 'dsk-btn is-danger-solid' : 'dsk-btn is-primary',
              disabled: !!cleanDisabledReason,
              title: cleanDisabledReason || t('bar.modeHint', { mode: t(MODE_KEYS[mode]), hint: t(MODE_HINT_KEYS[mode]) }),
              onClick: onClean,
            },
            h(TrashGlyph, { size: 14 }),
            cleanButtonLabel,
          )

      nodes.push(
        hasCleanResult
          ? h(
              'div',
              { className: 'dsk-actionbar is-result', key: 'actionbar', role: 'region', 'aria-label': t('result.title') },
              h(
                'div',
                { className: 'dsk-actionbar-info' },
                h('b', null, t('result.barInfo', { n: formatInt(lastClean.files), size: formatBytes(lastClean.bytes) })),
                h('span', null, Number(lastClean.failed) > 0 ? t('result.barFailed', { n: formatInt(lastClean.failed) }) : t('result.barOk')),
              ),
              h('span', { className: 'dsk-actionbar-spacer' }),
              lastClean.quarantine && lastClean.quarantine.restorable
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'dsk-btn is-primary',
                      disabled: !!busy || jobRunning,
                      title: busy || jobRunning ? t('bar.disabled.busy') : t('result.restorable'),
                      onClick: () => onUndoResult(lastClean),
                    },
                    h(RestoreGlyph, { size: 14 }),
                    t('result.undo'),
                  )
                : null,
              h(
                'button',
                { type: 'button', className: 'dsk-btn is-mini', onClick: onCloseResult },
                t('result.continue'),
              ),
            )
          : h(
              'div',
              { className: 'dsk-actionbar', key: 'actionbar', role: 'region', 'aria-label': t('bar.mode') },
              h(
                'div',
                { className: 'dsk-actionbar-info' },
                h('b', null, selected.size > 0 ? t('bar.selected', { size: formatBytes(selectedBytes), n: formatInt(selectedFiles) }) : t('bar.none')),
                h('span', null, protectedCount > 0 ? t('bar.protectedSkipped', { n: formatInt(protectedCount) }) : t('scan.selectedHint')),
              ),
              h('span', { className: 'dsk-actionbar-spacer' }),
              h('div', { className: 'dsk-modes', role: 'radiogroup', 'aria-label': t('aria.modeGroup') }, modeNodes),
              mode === 'delete' && permanentAllowed
                ? h(
                    'label',
                    { className: 'dsk-ack' },
                    h('input', {
                      type: 'checkbox',
                      checked: !!ack,
                      'aria-label': t('aria.ackPermanent'),
                      onChange: (event) => onAck(event.target.checked),
                    }),
                    ackLabel,
                  )
                : null,
              cleanOrRescan,
            ),
      )

      if (error && data) {
        nodes.push(h(NoticeBanner, {
          key: 'refreshError',
          notice: { tone: 'error', text: `${t('status.loadFailed')} ${error}` },
          onDismiss: onRetry,
        }))
      }

      return h(React.Fragment, null, nodes)
    }

    // ---------------------------------------------------------------------------------
    // 分析页
    // ---------------------------------------------------------------------------------

    function AnalyzeTab({ data, busy, jobRunning, platformOk, execute, load, notify }) {
      const hints = useMemo(() => deriveRootHints(data), [data])
      const config = (data && data.config) || {}
      const bigfiles = data && data.bigfiles ? data.bigfiles : null
      const duplicates = data && data.duplicates ? data.duplicates : null
      const spacemap = data && data.spacemap ? data.spacemap : null

      const [rootChoice, setRootChoice] = useState(() => new Set(['downloads', 'desktop', 'documents', 'videos', 'pictures']))
      const [customRoots, setCustomRoots] = useState([])
      const [customInput, setCustomInput] = useState('')
      const [minMb, setMinMb] = useState('200')
      const [bigSelected, setBigSelected] = useState(() => new Set())
      const [dupSelected, setDupSelected] = useState(() => new Set())
      const [mapRootKey, setMapRootKey] = useState('profile')
      const [dialog, setDialog] = useState(null)

      const lastBigId = useRef(null)
      const lastDupId = useRef(null)
      const minInit = useRef(false)

      useEffect(() => {
        const configMin = Number(config.bigFileMinMB)
        if (minInit.current || !Number.isFinite(configMin) || configMin <= 0) return
        minInit.current = true
        setMinMb(String(configMin))
      }, [config])

      useEffect(() => {
        const id = bigfiles && bigfiles.id ? String(bigfiles.id) : ''
        if (!id || id === lastBigId.current) return
        lastBigId.current = id
        setBigSelected(new Set())
      }, [bigfiles])

      useEffect(() => {
        const id = duplicates && duplicates.id ? String(duplicates.id) : ''
        if (!id || id === lastDupId.current) return
        lastDupId.current = id
        setDupSelected(new Set())
      }, [duplicates])

      const collectRoots = () => {
        const roots = []
        for (const def of ROOT_DEFS) {
          const value = hints[def.key]
          if (rootChoice.has(def.key) && value) roots.push(value)
        }
        for (const item of customRoots) {
          if (item && item.path) roots.push(item.path)
        }
        return roots
      }

      const rootBusyTitle = !platformOk
        ? t('big.disabled.platform')
        : busy || jobRunning
          ? t('big.disabled.busy')
          : ''

      const toggleRoot = (key) => {
        setRootChoice((previous) => {
          const next = new Set(previous)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }

      const addCustomRoot = () => {
        const raw = customInput.trim()
        if (!/^[A-Za-z]:[\\/]/.test(raw)) {
          notify({ tone: 'warn', text: t('notice.invalidRoot') })
          return
        }
        const path = trimTrailingSep(raw)
        if (customRoots.some((item) => item.path.toLowerCase() === path.toLowerCase())) {
          setCustomInput('')
          return
        }
        setCustomRoots((previous) => [...previous, { path }])
        setCustomInput('')
      }

      const removeCustomRoot = (path) => {
        setCustomRoots((previous) => previous.filter((item) => item.path !== path))
      }

      const runBig = () => {
        const mb = Number(minMb)
        const body = {}
        const roots = collectRoots()
        if (roots.length > 0) body.roots = roots
        if (Number.isFinite(mb) && mb > 0) body.minMb = mb
        execute('bigfiles', async () => {
          await request('bigfiles', body)
          await load()
          return { notice: { tone: 'info', text: t('notice.bigStarted') } }
        })
      }

      const runDuplicates = () => {
        const mb = Number(minMb)
        const body = {}
        const roots = collectRoots()
        if (roots.length > 0) body.roots = roots
        if (Number.isFinite(mb) && mb > 0) body.minMb = mb
        execute('duplicates', async () => {
          await request('duplicates', body)
          await load()
          return { notice: { tone: 'info', text: t('notice.dupStarted') } }
        })
      }

      const runSpaceMap = () => {
        const root = hints[mapRootKey] || ''
        const body = root ? { root } : {}
        execute('spacemap', async () => {
          await request('spacemap', body)
          await load()
          return { notice: { tone: 'info', text: t('notice.mapStarted') } }
        })
      }

      const openQuarantine = (paths, bytes, source) => {
        if (paths.length === 0) {
          notify({ tone: 'info', text: t('notice.noSelection') })
          return
        }
        if (paths.length > MAX_ITEMS) {
          notify({ tone: 'warn', text: t('notice.tooManyPaths', { n: MAX_ITEMS }) })
          return
        }
        setDialog({ kind: 'quarantine', paths, bytes, source })
      }

      const runQuarantine = () => {
        if (!dialog) return
        const snapshot = dialog
        setDialog(null)
        execute('quarantine', async () => {
          try {
            await request('quarantine-paths', { paths: snapshot.paths, confirm: true })
          } catch (error) {
            return { notice: { tone: 'error', text: t('notice.quarantineFailed', { message: messageOf(error) }) } }
          }
          if (snapshot.source === 'big') setBigSelected(new Set())
          if (snapshot.source === 'dup') setDupSelected(new Set())
          await load()
          // 真实结果由 Panel 的任务完成副作用统一提示（kind='manual'），这里只给提交回执。
          return { notice: { tone: 'info', text: t('notice.quarantineStarted', { n: formatInt(snapshot.paths.length) }) } }
        })
      }

      const rootNodes = ROOT_DEFS.map((def) => {
        const value = hints[def.key]
        const disabled = !value
        return h(
          'label',
          {
            key: def.key,
            className: 'dsk-rootcheck',
            'data-disabled': disabled ? 'true' : 'false',
            title: disabled ? t('big.root.unavailable') : value || undefined,
          },
          h('input', {
            type: 'checkbox',
            checked: rootChoice.has(def.key),
            disabled,
            onChange: () => toggleRoot(def.key),
          }),
          t(def.labelKey),
        )
      })

      const rootForm = h(
        'div',
        { className: 'dsk-list' },
        h('span', { className: 'dsk-label' }, t('big.roots')),
        h('div', { className: 'dsk-roots' }, rootNodes),
        customRoots.length > 0
          ? h(
              'div',
              { className: 'dsk-chips' },
              customRoots.map((item) =>
                h(
                  'span',
                  { className: 'dsk-chip', key: item.path, title: item.path },
                  h('span', null, item.path),
                  h(
                    'button',
                    {
                      type: 'button',
                      title: t('big.root.remove', { path: item.path }),
                      onClick: () => removeCustomRoot(item.path),
                    },
                    h(CloseGlyph, { size: 10 }),
                  ),
                ),
              ),
            )
          : null,
        h(
          'div',
          { className: 'dsk-form' },
          h(
            'label',
            { className: 'dsk-field', style: { flex: '1 1 240px' } },
            h('span', { className: 'dsk-label' }, t('big.root.custom')),
            h('input', {
              type: 'text',
              className: 'dsk-input',
              value: customInput,
              placeholder: t('big.root.addHint'),
              'aria-label': t('aria.customRoot'),
              onChange: (event) => setCustomInput(event.target.value),
              onKeyDown: (event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  addCustomRoot()
                }
              },
            }),
          ),
          h(
            'button',
            { type: 'button', className: 'dsk-btn', onClick: addCustomRoot },
            t('big.root.add'),
          ),
          h(
            'label',
            { className: 'dsk-field' },
            h('span', { className: 'dsk-label' }, t('big.minMb')),
            h('input', {
              type: 'number',
              min: 1,
              step: 50,
              className: 'dsk-input',
              style: { width: 118, minWidth: 90 },
              value: minMb,
              'aria-label': t('big.minMb'),
              onChange: (event) => setMinMb(event.target.value),
            }),
          ),
        ),
        collectRoots().length === 0 ? h('span', { className: 'dsk-items-note' }, t('big.rootsEmpty')) : null,
      )

      // —— 大文件 ——
      let bigBody
      if (!bigfiles) {
        bigBody = h(
          'div',
          { className: 'dsk-empty' },
          h('b', null, t('big.empty')),
          h('span', null, t('big.emptyHint')),
        )
      } else {
        const files = Array.isArray(bigfiles.files) ? bigfiles.files : []
        const selectedSize = sumBy(
          files.filter((file) => bigSelected.has(String(file.path))),
          (file) => file.bytes,
        )
        const denied = Array.isArray(bigfiles.denied) ? bigfiles.denied.length : 0
        const revealPath = (path) => {
          execute('reveal', async () => {
            await request('reveal', { path })
            return { notice: { tone: 'success', text: t('notice.revealed') } }
          })
        }
        const rows = files.map((file, index) => {
          const path = String(file.path || '')
          const checked = bigSelected.has(path)
          const parts = splitPath(path)
          return h(
            'div',
            { className: 'dsk-row', key: `${path}-${index}` },
            h('span', { className: 'dsk-cell' },
              h('input', {
                type: 'checkbox',
                className: 'dsk-check',
                checked,
                'aria-label': t('aria.selectFile', { path }),
                onChange: () => {
                  setBigSelected((previous) => {
                    const next = new Set(previous)
                    if (next.has(path)) next.delete(path)
                    else next.add(path)
                    return next
                  })
                },
              }),
            ),
            h('span', { className: 'dsk-cell' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dsk-filepath',
                  title: path,
                  'aria-label': t('aria.revealPath', { path }),
                  onClick: () => revealPath(path),
                },
                parts.name,
                parts.dir ? h('span', { className: 'dsk-item-dir' }, `  ${parts.dir}`) : null,
              ),
            ),
            h('span', { className: 'dsk-cell dsk-num' }, formatBytes(file.bytes)),
            h('span', { className: 'dsk-cell dsk-num is-modified' }, formatTime(file.mtime) || t('common.none')),
            h(
              'span',
              { className: 'dsk-cell is-kind' },
              h(Badge, { tone: 'info' }, t(BIG_KIND_KEYS[file.kind] || 'big.kind.other')),
            ),
          )
        })

        bigBody = h(
          'div',
          { className: 'dsk-list' },
          h(
            'div',
            { className: 'dsk-scan-stats' },
            h('b', null, t('big.total', { size: formatBytes(bigfiles.totalBytes), n: formatInt(files.length) })),
            denied > 0 ? h('span', null, t('big.denied', { n: formatInt(denied) })) : null,
            bigfiles.truncated ? h(Badge, { tone: 'warn' }, t('big.truncated')) : null,
            bigfiles.durationMs ? h('span', null, t('scan.duration', { seconds: formatInt(Math.round(Number(bigfiles.durationMs) / 1000)) })) : null,
          ),
          h(
            'div',
            { className: 'dsk-selectbar' },
            h('span', null, t('big.selected', { size: formatBytes(selectedSize), n: formatInt(bigSelected.size) })),
            h('span', { className: 'dsk-section-spacer' }),
            h(
              'button',
              {
                type: 'button',
                className: 'dsk-btn is-mini',
                onClick: () => setBigSelected(new Set(files.map((file) => String(file.path)))),
              },
              t('big.selectAll'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsk-btn is-mini',
                disabled: bigSelected.size === 0,
                title: bigSelected.size === 0 ? t('big.disabled.none') : t('big.selectNone'),
                onClick: () => setBigSelected(new Set()),
              },
              t('big.selectNone'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsk-btn is-mini',
                disabled: bigSelected.size === 0 || !!rootBusyTitle,
                title: rootBusyTitle || (bigSelected.size === 0 ? t('big.disabled.none') : undefined),
                onClick: () => openQuarantine(Array.from(bigSelected), selectedSize, 'big'),
              },
              t('big.quarantine', { n: formatInt(bigSelected.size) }),
            ),
          ),
          h(
            'div',
            { className: 'dsk-table' },
            h(
              'div',
              { className: 'dsk-table-head' },
              h('span', { className: 'dsk-cell' }),
              h('span', { className: 'dsk-cell' }, t('big.col.path')),
              h('span', { className: 'dsk-cell dsk-num' }, t('big.col.size')),
              h('span', { className: 'dsk-cell dsk-num is-modified' }, t('big.col.modified')),
              h('span', { className: 'dsk-cell is-kind' }, t('big.col.kind')),
            ),
            h('div', { className: 'dsk-table-wrap' }, rows),
          ),
        )
      }

      // —— 重复文件 ——
      let dupBody
      if (!duplicates) {
        dupBody = h(
          'div',
          { className: 'dsk-empty' },
          h('b', null, t('dup.empty')),
          h('span', null, t('dup.emptyHint')),
        )
      } else {
        const groupsList = Array.isArray(duplicates.groups) ? duplicates.groups : []
        const groupFiles = groupsList.flatMap((group) => (Array.isArray(group.files) ? group.files : []))
        const dupSize = sumBy(
          groupFiles.filter((file) => dupSelected.has(String(file.path))),
          (file) => file.bytes,
        )
        dupBody = h(
          'div',
          { className: 'dsk-list' },
          h(
            'div',
            { className: 'dsk-scan-stats' },
            h('b', null, t('dup.total', { size: formatBytes(duplicates.totalWastedBytes), n: formatInt(groupsList.length) })),
            h('span', null, t('dup.scanned', { n: formatInt(duplicates.scannedFiles) })),
            duplicates.truncated ? h(Badge, { tone: 'warn' }, t('dup.truncated')) : null,
          ),
          h(
            'div',
            { className: 'dsk-selectbar' },
            h('span', null, t('dup.selected', { n: formatInt(dupSelected.size), size: formatBytes(dupSize) })),
            h('span', { className: 'dsk-section-spacer' }),
            h('span', { className: 'dsk-items-note' }, t('dup.keepHint')),
            h(
              'button',
              {
                type: 'button',
                className: 'dsk-btn is-mini',
                disabled: dupSelected.size === 0 || !!rootBusyTitle,
                title: rootBusyTitle || (dupSelected.size === 0 ? t('big.disabled.none') : undefined),
                onClick: () => openQuarantine(Array.from(dupSelected), dupSize, 'dup'),
              },
              t('dup.action', { n: formatInt(dupSelected.size) }),
            ),
          ),
          groupsList.length === 0
            ? h(
                'div',
                { className: 'dsk-empty' },
                h('b', null, t('dup.empty')),
                h('span', null, t('dup.emptyHint')),
              )
            : h(
                'div',
                { className: 'dsk-list' },
                groupsList.map((group, groupIndex) => {
                  const groupFilesList = Array.isArray(group.files) ? group.files : []
                  return h(
                    'div',
                    { className: 'dsk-dupgroup', key: group.hash || `group-${groupIndex}` },
                    h(
                      'div',
                      { className: 'dsk-duphead' },
                      h('b', null, t('dup.group', { n: formatInt(groupFilesList.length), size: formatBytes(group.size) })),
                      h('code', null, String(group.hash || '').slice(0, 12)),
                      h(Badge, { tone: 'warn' }, t('dup.wasted', { size: formatBytes(group.wastedBytes) })),
                    ),
                    groupFilesList.map((file, fileIndex) => {
                      const path = String(file.path || '')
                      const checked = dupSelected.has(path)
                      const selectedInGroup = groupFilesList.filter((item) => dupSelected.has(String(item.path))).length
                      const lastOne = !checked && selectedInGroup >= Math.max(1, groupFilesList.length - 1)
                      return h(
                        'div',
                        { className: 'dsk-dupfile', key: `${path}-${fileIndex}` },
                        h('input', {
                          type: 'checkbox',
                          checked,
                          disabled: lastOne,
                          title: lastOne ? t('dup.keepOne') : undefined,
                          'aria-label': t('aria.dupSelectFile', { path }),
                          onChange: () => {
                            setDupSelected((previous) => {
                              const next = new Set(previous)
                              if (next.has(path)) next.delete(path)
                              else next.add(path)
                              return next
                            })
                          },
                        }),
                        h(
                          'button',
                          {
                            type: 'button',
                            className: 'dsk-filepath',
                            title: path,
                            'aria-label': t('aria.revealPath', { path }),
                            onClick: () => {
                              execute('reveal', async () => {
                                await request('reveal', { path })
                                return { notice: { tone: 'success', text: t('notice.revealed') } }
                              })
                            },
                          },
                          path,
                        ),
                        h('span', { className: 'dsk-item-size' }, formatBytes(file.bytes)),
                      )
                    }),
                  )
                }),
              ),
        )
      }

      // —— 空间地图 ——
      let mapBody
      if (!spacemap) {
        mapBody = h(
          'div',
          { className: 'dsk-empty' },
          h('b', null, t('map.empty')),
          h('span', null, t('map.emptyHint')),
        )
      } else {
        const entries = Array.isArray(spacemap.entries) ? spacemap.entries.slice() : []
        entries.sort((a, b) => (Number(b.bytes) || 0) - (Number(a.bytes) || 0))
        const top = entries.slice(0, 30)
        const maxBytes = top.reduce((max, entry) => Math.max(max, Number(entry.bytes) || 0), 0) || 1
        mapBody = h(
          'div',
          { className: 'dsk-list' },
          h(
            'div',
            { className: 'dsk-scan-stats' },
            h('b', null, t('map.total', { size: formatBytes(spacemap.totalBytes) })),
            h('span', null, String(spacemap.root || '')),
            spacemap.partial ? h(Badge, { tone: 'warn' }, t('map.partial')) : null,
          ),
          top.length === 0
            ? h('span', { className: 'dsk-msg' }, t('map.empty'))
            : h(
                'div',
                { className: 'dsk-map' },
                top.map((entry, index) => {
                  const bytes = Number(entry.bytes) || 0
                  const width = Math.max(2, Math.min(100, (bytes / maxBytes) * 100))
                  return h(
                    'div',
                    { className: 'dsk-maprow', key: `${entry.path || entry.name || 'e'}-${index}`, title: entry.path || entry.name || '' },
                    h('span', { className: 'dsk-mapname' }, String(entry.name || entry.path || '')),
                    h(
                      'span',
                      { className: 'dsk-mapbar' },
                      h('span', { className: index % 2 === 1 ? 'dsk-mapfill is-alt' : 'dsk-mapfill', style: { width: `${width}%` } }),
                    ),
                    h('span', { className: 'dsk-mapsize' }, formatBytes(bytes)),
                    h('span', { className: 'dsk-mapfiles' }, t('map.entry', { files: formatInt(entry.files) })),
                  )
                }),
              ),
        )
      }

      const mapRootOptions = ROOT_DEFS.map((def) =>
        h('option', { key: def.key, value: def.key }, t(def.labelKey)),
      )

      return h(
        React.Fragment,
        null,
        h(
          Section,
          { title: t('big.title'), hint: t('big.hint') },
          rootForm,
          h(
            'div',
            { className: 'dsk-scanbar' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsk-btn is-primary',
                disabled: !!rootBusyTitle,
                title: rootBusyTitle || undefined,
                onClick: runBig,
              },
              h(ScanGlyph, { size: 14 }),
              t('big.scan'),
            ),
            h('span', { className: 'dsk-section-hint' }, t('big.root.addHint')),
          ),
          bigBody,
        ),
        h(
          Section,
          { title: t('dup.title'), hint: t('dup.hint') },
          h('span', { className: 'dsk-section-hint' }, t('dup.usesRoots', { n: formatInt(collectRoots().length), mb: formatInt(Number(minMb) || 0) })),
          h(
            'div',
            { className: 'dsk-scanbar' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsk-btn',
                disabled: !!rootBusyTitle,
                title: rootBusyTitle || undefined,
                onClick: runDuplicates,
              },
              h(ScanGlyph, { size: 14 }),
              t('dup.scan'),
            ),
          ),
          dupBody,
        ),
        h(
          Section,
          { title: t('map.title'), hint: t('map.hint') },
          h(
            'div',
            { className: 'dsk-form' },
            h(
              'label',
              { className: 'dsk-field' },
              h('span', { className: 'dsk-label' }, t('map.root')),
              h(
                'select',
                {
                  className: 'dsk-input',
                  value: mapRootKey,
                  'aria-label': t('map.root'),
                  onChange: (event) => setMapRootKey(event.target.value),
                },
                mapRootOptions,
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'dsk-btn is-primary',
                disabled: !!rootBusyTitle,
                title: rootBusyTitle || undefined,
                onClick: runSpaceMap,
              },
              h(ScanGlyph, { size: 14 }),
              t('map.build'),
            ),
            hints[mapRootKey] ? null : h('span', { className: 'dsk-items-note' }, t('notice.mapRootMissing')),
          ),
          mapBody,
        ),
        dialog && dialog.kind === 'quarantine'
          ? h(
              Dialog,
              {
                title: t('confirm.quarantineTitle'),
                tone: 'warn',
                confirmLabel: t('confirm.quarantineGo'),
                onConfirm: runQuarantine,
                onCancel: () => setDialog(null),
                busy: !!busy,
              },
              h(
                'div',
                { className: 'dsk-kv' },
                h(
                  'div',
                  { className: 'dsk-kv-item' },
                  h('span', { className: 'dsk-kv-label' }, t('confirm.files')),
                  h('span', { className: 'dsk-kv-value' }, formatInt(dialog.paths.length)),
                ),
                h(
                  'div',
                  { className: 'dsk-kv-item' },
                  h('span', { className: 'dsk-kv-label' }, t('confirm.bytes')),
                  h('span', { className: 'dsk-kv-value' }, formatBytes(dialog.bytes)),
                ),
              ),
              h('div', null, t('confirm.quarantineText', { n: formatInt(dialog.paths.length), size: formatBytes(dialog.bytes) })),
              h('div', { className: 'dsk-warnbox' }, t('confirm.warningQuarantine')),
            )
          : null,
      )
    }

    // ---------------------------------------------------------------------------------
    // 历史页
    // ---------------------------------------------------------------------------------

    function HistoryTab({ data, busy, jobRunning, platformOk, execute, load, notify, rescan }) {
      const [dialog, setDialog] = useState(null)
      const quarantine = (data && data.quarantine) || {}
      const batches = Array.isArray(quarantine.batches) ? quarantine.batches : []
      const rawHistory = data && Array.isArray(data.history) ? data.history : []
      const entries = useMemo(() => rawHistory.slice().sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0)), [rawHistory])

      const undone = useMemo(() => {
        const set = new Set()
        for (const entry of entries) {
          if (entry && entry.event === 'undo' && entry.batchId) set.add(String(entry.batchId))
        }
        return set
      }, [entries])

      // 隔离区里仍存在（未恢复）的批次；已清空的批次不应再显示「可撤销」。
      const activeBatches = useMemo(() => {
        const set = new Set()
        for (const batch of batches) {
          // 缺 manifest 的崩溃残留没有原路径清单，不能撤销，只能清空。
          if (!batch || !batch.batchId || batch.restoredAt || batch.corrupted) continue
          set.add(String(batch.batchId))
        }
        return set
      }, [batches])

      const corruptedBatches = useMemo(() => {
        const set = new Set()
        for (const batch of batches) {
          if (batch && batch.batchId && batch.corrupted) set.add(String(batch.batchId))
        }
        return set
      }, [batches])

      const disabledReason = !platformOk
        ? t('bar.disabled.platform')
        : busy || jobRunning
          ? t('history.disabled.busy')
          : ''

      const requestUndo = (entry) => {
        if (!entry || !entry.batchId) return
        setDialog({
          kind: 'undo',
          batchId: String(entry.batchId),
          files: Number(entry.files) || 0,
          bytes: Number(entry.bytes) || 0,
        })
      }

      const runUndo = () => {
        if (!dialog) return
        const snapshot = dialog
        setDialog(null)
        execute('undo', async () => {
          const response = await request('undo', { batchId: snapshot.batchId })
          const result = (response && response.result) || {}
          const restored = Number(result.restored) || 0
          const failed = Number(result.failed) || 0
          await load()
          if (typeof rescan === 'function') void rescan([])
          return {
            notice: failed > 0
              ? { tone: 'warn', text: t('notice.undoPartial', { n: formatInt(restored), failed: formatInt(failed) }) }
              : { tone: 'success', text: t('notice.undoDone', { n: formatInt(restored) }) },
          }
        })
      }

      const requestPurge = () => {
        if (batches.length === 0) {
          notify({ tone: 'info', text: t('history.purgeEmpty') })
          return
        }
        setDialog({
          kind: 'purge',
          batches: batches.length,
          files: Number(quarantine.files) || 0,
          bytes: Number(quarantine.bytes) || 0,
        })
      }

      const runPurge = () => {
        if (!dialog) return
        setDialog(null)
        execute('purge', async () => {
          const response = await request('purge', { all: true })
          const result = (response && response.result) || {}
          const purgedBatches = Number(result.purgedBatches) || 0
          const purgedBytes = Number(result.purgedBytes) || 0
          const failedBatches = Number(result.failedBatches) || 0
          const matched = Number(result.matched) || 0
          await load()
          if (failedBatches > 0) {
            const detail = Array.isArray(result.details)
              ? result.details.find((item) => item && item.ok === false)
              : null
            const holder = detail && Array.isArray(detail.holders) && detail.holders[0]
              ? String(detail.holders[0].process || '')
              : ''
            const reason = detail && detail.reason ? String(detail.reason) : ''
            return {
              notice: {
                tone: 'warn',
                text: holder
                  ? t('notice.purgePartialHolder', {
                      n: formatInt(purgedBatches),
                      size: formatBytes(purgedBytes),
                      failed: formatInt(failedBatches),
                      holder,
                    })
                  : t('notice.purgePartial', {
                      n: formatInt(purgedBatches),
                      size: formatBytes(purgedBytes),
                      failed: formatInt(failedBatches),
                      reason: reason || t('common.unknown'),
                    }),
              },
            }
          }
          if (matched === 0) {
            return { notice: { tone: 'info', text: t('notice.purgeEmpty') } }
          }
          return { notice: { tone: 'success', text: t('notice.purgeDone', { n: formatInt(purgedBatches), size: formatBytes(purgedBytes) }) } }
        })
      }

      const openQuarantineDir = () => {
        if (!quarantine.dir) return
        execute('reveal', async () => {
          await request('reveal', { path: String(quarantine.dir) })
          return { notice: { tone: 'info', text: t('notice.revealed') } }
        })
      }

      const modeLabel = (mode) => (MODE_KEYS[mode] ? t(MODE_KEYS[mode]) : t('common.none'))
      const eventLabel = (event) =>
        event === 'batch'
          ? t('history.event.batch')
          : event === 'undo'
            ? t('history.event.undo')
            : event === 'purge'
              ? t('history.event.purge')
              : String(event || t('common.unknown'))
      const triggerLabel = (trigger) =>
        trigger === 'ui'
          ? t('history.trigger.ui')
          : trigger === 'tool'
            ? t('history.trigger.tool')
            : t('history.trigger.other')

      const rows = []
      rows.push(h(
        'div',
        { className: 'dsk-hrow is-head', key: 'head' },
        h('span', { className: 'dsk-hcell' }, t('history.col.time')),
        h('span', { className: 'dsk-hcell' }, t('history.col.mode')),
        h('span', { className: 'dsk-hcell dsk-hnum' }, t('history.col.size')),
        h('span', { className: 'dsk-hcell dsk-hnum is-files' }, t('history.col.files')),
        h('span', { className: 'dsk-hcell is-trigger' }, t('history.col.trigger')),
        h('span', { className: 'dsk-hcell is-state' }, t('history.col.state')),
        h('span', { className: 'dsk-hcell is-action' }, t('history.col.action')),
      ))

      entries.forEach((entry, index) => {
        const batchId = entry && entry.batchId ? String(entry.batchId) : ''
        const event = entry && entry.event ? String(entry.event) : ''
        const mode = entry && entry.mode ? String(entry.mode) : ''
        const isBatch = event === 'batch'
        const undoneBatch = isBatch && batchId && undone.has(batchId)
        const restorable = isBatch
          && mode === 'quarantine'
          && batchId
          && !undoneBatch
          && activeBatches.has(batchId)
        const purgedBatch = isBatch && mode === 'quarantine' && batchId && !undoneBatch && !restorable && batches.length === 0
        const corruptedBatch = isBatch && batchId && corruptedBatches.has(String(batchId)) && !undoneBatch
        const stateLabel = isBatch
          ? undoneBatch
            ? { tone: 'is-restored', text: t('history.state.restored') }
            : restorable
              ? { tone: 'is-restorable', text: t('history.state.restorable') }
              : corruptedBatch
                ? { tone: 'is-not', text: t('history.state.corrupted') }
                : purgedBatch
                  ? { tone: 'is-not', text: t('history.state.purged') }
                  : { tone: 'is-not', text: t('history.state.notRestorable') }
          : { tone: 'is-not', text: eventLabel(event) }
        const notes = Array.isArray(entry && entry.notes) && entry.notes.length > 0
          ? entry.notes.join('; ')
          : ''
        rows.push(h(
          'div',
          { className: 'dsk-hrow', key: `${batchId || 'row'}-${index}` },
          h('span', { className: 'dsk-hcell', title: formatTime(entry && entry.at) }, formatTime(entry && entry.at) || t('common.none')),
          h('span', { className: 'dsk-hcell dsk-hmode' }, h(Badge, { tone: 'info' }, modeLabel(mode))),
          h('span', { className: 'dsk-hcell dsk-hnum' }, formatBytes(entry && entry.bytes)),
          h('span', { className: 'dsk-hcell dsk-hnum is-files' }, formatInt(entry && entry.files)),
          h('span', { className: 'dsk-hcell is-trigger' }, triggerLabel(entry && entry.trigger)),
          h('span', { className: `dsk-hcell dsk-hstate ${stateLabel.tone} is-state`, title: notes || undefined }, stateLabel.text),
          h(
            'span',
            { className: 'dsk-hcell is-action', style: { textAlign: 'right' } },
            restorable
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsk-btn is-mini',
                    disabled: !!disabledReason,
                    title: disabledReason || t('aria.undoBatch', { id: batchId }),
                    'aria-label': t('aria.undoBatch', { id: batchId }),
                    onClick: () => requestUndo(entry),
                  },
                  h(RestoreGlyph, { size: 12 }),
                  t('history.undo'),
                )
              : event === 'undo' && entry && entry.restored
                ? h('span', { className: 'dsk-items-note' }, t('history.restoredInfo', { n: formatInt(entry.restored.restored), failed: formatInt(entry.restored.failed) }))
                : event === 'purge' && entry && entry.purged
                  ? h('span', { className: 'dsk-items-note' }, t('history.purgedInfo', { n: formatInt(entry.purged.batches), size: formatBytes(entry.purged.bytes) }))
                  : null,
          ),
        ))
      })

      const listBody = entries.length === 0
        ? h(
            'div',
            { className: 'dsk-empty' },
            h('b', null, t('history.empty')),
            h('span', null, t('history.emptyHint')),
          )
        : h('div', { className: 'dsk-list' }, rows)

      return h(
        React.Fragment,
        null,
        h(
          Section,
          { title: t('history.title'), hint: t('history.hint') },
          h(
            'div',
            { className: 'dsk-scanbar' },
            h('span', { className: 'dsk-section-hint' }, t('history.quarantine', {
              n: formatInt(batches.length),
              size: formatBytes(quarantine.bytes),
              files: formatInt(quarantine.files),
            })),
            h('span', { className: 'dsk-section-spacer' }),
            h(
              'button',
              {
                type: 'button',
                className: 'dsk-btn is-danger',
                disabled: !!disabledReason || batches.length === 0,
                title: disabledReason || (batches.length === 0 ? t('history.purgeEmpty') : t('history.purgeHint')),
                'aria-label': t('aria.purge'),
                onClick: requestPurge,
              },
              h(TrashGlyph, { size: 13 }),
              t('history.purge'),
            ),
          ),
          quarantine.dir
            ? h('div', { className: 'dsk-plan' },
                h('span', null, t('rules.quarantineDir')),
                h('code', { title: quarantine.dir }, String(quarantine.dir)),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'dsk-btn is-mini',
                    disabled: !!disabledReason,
                    title: disabledReason || t('history.openDirHint'),
                    onClick: openQuarantineDir,
                  },
                  t('history.openDir'),
                ),
              )
            : null,
          listBody,
        ),
        dialog && dialog.kind === 'undo'
          ? h(
              Dialog,
              {
                title: t('confirm.undoTitle'),
                tone: 'warn',
                confirmLabel: t('confirm.undoGo'),
                onConfirm: runUndo,
                onCancel: () => setDialog(null),
                busy: !!busy,
              },
              h(
                'div',
                { className: 'dsk-kv' },
                h(
                  'div',
                  { className: 'dsk-kv-item' },
                  h('span', { className: 'dsk-kv-label' }, t('confirm.files')),
                  h('span', { className: 'dsk-kv-value' }, formatInt(dialog.files)),
                ),
                h(
                  'div',
                  { className: 'dsk-kv-item' },
                  h('span', { className: 'dsk-kv-label' }, t('confirm.bytes')),
                  h('span', { className: 'dsk-kv-value' }, formatBytes(dialog.bytes)),
                ),
                h(
                  'div',
                  { className: 'dsk-kv-item' },
                  h('span', { className: 'dsk-kv-label' }, t('result.batch')),
                  h('span', { className: 'dsk-kv-value', style: { fontSize: 11 } }, dialog.batchId),
                ),
              ),
              h('div', null, t('confirm.undoText', { n: formatInt(dialog.files), size: formatBytes(dialog.bytes) })),
            )
          : null,
        dialog && dialog.kind === 'purge'
          ? h(
              Dialog,
              {
                title: t('confirm.purgeTitle'),
                tone: 'danger',
                danger: true,
                confirmLabel: t('confirm.purgeGo'),
                onConfirm: runPurge,
                onCancel: () => setDialog(null),
                busy: !!busy,
              },
              h(
                'div',
                { className: 'dsk-kv' },
                h(
                  'div',
                  { className: 'dsk-kv-item' },
                  h('span', { className: 'dsk-kv-label' }, t('history.col.files')),
                  h('span', { className: 'dsk-kv-value' }, formatInt(dialog.files)),
                ),
                h(
                  'div',
                  { className: 'dsk-kv-item' },
                  h('span', { className: 'dsk-kv-label' }, t('history.col.size')),
                  h('span', { className: 'dsk-kv-value' }, formatBytes(dialog.bytes)),
                ),
                h(
                  'div',
                  { className: 'dsk-kv-item' },
                  h('span', { className: 'dsk-kv-label' }, t('history.batches')),
                  h('span', { className: 'dsk-kv-value' }, formatInt(dialog.batches)),
                ),
              ),
              h('div', null, t('confirm.purgeText', {
                batches: formatInt(dialog.batches),
                files: formatInt(dialog.files),
                size: formatBytes(dialog.bytes),
              })),
            )
          : null,
      )
    }

    // ---------------------------------------------------------------------------------
    // 规则页
    // ---------------------------------------------------------------------------------

    const BUILTIN_PROTECTED_KEYS = [
      'rules.p.dsh',
      'rules.p.user',
      'rules.p.system',
      'rules.p.program',
      'rules.p.vcs',
      'rules.p.root',
      'rules.p.reparse',
      'rules.p.systemfiles',
    ]

    const RULE_CATEGORY_GRID = 'minmax(130px,1.25fr) 92px 92px 84px minmax(0,2fr)'

    function RulesTab({ data }) {
      const config = (data && data.config) || {}
      const categories = data && Array.isArray(data.categories) ? data.categories : []
      const quarantine = (data && data.quarantine) || {}
      const extraProtected = Array.isArray(config.protectedPaths) ? config.protectedPaths : []
      const maxFiles = Number(config.maxBatchFiles) || 50000
      const maxBytes = Number(config.maxBatchBytes) || 0
      const retention = Number(config.quarantineRetentionDays) || 0
      const minAge = Number(config.minAgeDays) || 0
      const permanent = config.allowPermanentDelete === true
      const userFiles = config.allowUserFileDeletion === true
      const huge = config.allowHuge === true

      const safetyKeys = [
        'rules.s1', 'rules.s2', 'rules.s3', 'rules.s4', 'rules.s5',
        'rules.s6', 'rules.s7', 'rules.s8', 'rules.s9',
      ]

      const categoryRows = categories.map((category, index) => {
        const risk = RISK_KEYS[category.risk] ? category.risk : 'info'
        const action = category.action === 'clean' ? 'clean' : category.action === 'info' ? 'info' : 'other'
        return h(
          'div',
          {
            className: 'dsk-row',
            key: `${category.id || 'cat'}-${index}`,
            style: { gridTemplateColumns: RULE_CATEGORY_GRID },
          },
          h('span', { className: 'dsk-cell', title: String(category.title || category.id || '') }, String(category.title || category.id || '')),
          h('span', { className: 'dsk-cell dsk-num' }, category.minAgeDays === null || category.minAgeDays === undefined ? t('common.none') : t('common.days', { days: formatInt(category.minAgeDays) })),
          h('span', { className: 'dsk-cell' }, h(Badge, { tone: risk === 'safe' ? 'ok' : risk === 'review' ? 'warn' : 'info' }, t(RISK_KEYS[risk]))),
          h('span', { className: 'dsk-cell' }, t(`rules.action.${action}`)),
          h('span', { className: 'dsk-cell', title: String(category.detail || category.reason || '') }, String(category.reason || '')),
        )
      })

      return h(
        'div',
        { className: 'dsk-rules' },
        h(
          'div',
          { className: 'dsk-notice is-info', role: 'status' },
          h('span', { className: 'dsk-notice-text' }, `${t('rules.title')} · ${t('rules.hint')}`),
        ),
        h(
          Section,
          { title: t('rules.safetyTitle'), hint: t('rules.hint') },
          h(
            'div',
            { className: 'dsk-rulelist' },
            safetyKeys.map((key, index) =>
              h('div', { className: 'dsk-ruleitem', key },
                h('b', null, `S${index + 1}`),
                h('span', null, t(key, { files: formatInt(maxFiles), size: formatBytes(maxBytes) })),
              ),
            ),
          ),
        ),
        h(
          Section,
          { title: t('rules.protectedTitle'), hint: t('rules.protectedHint') },
          h(
            'div',
            { className: 'dsk-rulelist' },
            BUILTIN_PROTECTED_KEYS.map((key) =>
              h('div', { className: 'dsk-ruleitem is-protected', key }, h('span', null, t(key))),
            ),
          ),
          extraProtected.length > 0
            ? h(
                'div',
                { className: 'dsk-list' },
                h('span', { className: 'dsk-label' }, t('rules.extraProtected')),
                h(
                  'div',
                  { className: 'dsk-chips' },
                  extraProtected.map((path, index) => h('span', { className: 'dsk-chip', key: `${path}-${index}`, title: String(path) }, String(path))),
                ),
              )
            : h('span', { className: 'dsk-items-note' }, t('rules.protectedNone')),
        ),
        h(
          Section,
          { title: t('rules.quarantineTitle') },
          h(
            'div',
            { className: 'dsk-rules-kv' },
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('rules.retention')),
              h('span', { className: 'dsk-kv-value' }, t('rules.retentionValue', { days: formatInt(retention) })),
            ),
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('rules.minAgeGlobal')),
              h('span', { className: 'dsk-kv-value' }, t('common.days', { days: formatInt(minAge) })),
            ),
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('rules.maxBatch')),
              h('span', { className: 'dsk-kv-value' }, t('rules.maxBatchValue', { files: formatInt(maxFiles), size: formatBytes(maxBytes) })),
            ),
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('rules.permanent')),
              h('span', { className: 'dsk-kv-value' }, permanent ? t('rules.on') : t('rules.off')),
            ),
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('rules.userFiles')),
              h('span', { className: 'dsk-kv-value' }, userFiles ? t('rules.on') : t('rules.offDefault')),
            ),
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('rules.huge')),
              h('span', { className: 'dsk-kv-value' }, huge ? t('rules.on') : t('rules.off')),
            ),
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('rules.quarantineTitle')),
              h(
                'span',
                { className: 'dsk-kv-value', style: { fontSize: 12, whiteSpace: 'normal' } },
                `${t('rules.quarantineStats', {
                  n: formatInt(Array.isArray(quarantine.batches) ? quarantine.batches.length : 0),
                  size: formatBytes(quarantine.bytes),
                })} · ${String(quarantine.dir || t('common.none'))}`,
              ),
            ),
          ),
        ),
        h(
          Section,
          { title: t('rules.categoriesTitle'), hint: t('rules.categoryCount', { n: formatInt(categories.length) }) },
          h(
            'div',
            { className: 'dsk-table' },
            h(
              'div',
              { className: 'dsk-table-head', style: { gridTemplateColumns: RULE_CATEGORY_GRID } },
              h('span', { className: 'dsk-cell' }, t('rules.col.title')),
              h('span', { className: 'dsk-cell dsk-num' }, t('rules.col.minAge')),
              h('span', { className: 'dsk-cell' }, t('rules.col.risk')),
              h('span', { className: 'dsk-cell' }, t('rules.col.action')),
              h('span', { className: 'dsk-cell' }, t('rules.col.reason')),
            ),
            h(
              'div',
              { className: 'dsk-table-wrap', style: { maxHeight: 460 } },
              categoryRows,
            ),
          ),
        ),
      )
    }

    // ---------------------------------------------------------------------------------
    // 主面板
    // ---------------------------------------------------------------------------------

    function Panel() {
      useLiveLocale()

      const [view, setView] = useState({ status: 'loading', data: null, error: null })
      const [tab, setTab] = useState('clean')
      const [selected, setSelected] = useState(() => new Set())
      const [expanded, setExpanded] = useState(() => new Set())
      const [mode, setMode] = useState('quarantine')
      const [ack, setAck] = useState(false)
      const [busy, setBusy] = useState(null)
      const [notice, setNotice] = useState(null)
      const [dialog, setDialog] = useState(null)
      const [lastClean, setLastClean] = useState(null)

      const busyRef = useRef(false)
      const seq = useRef(0)
      const aliveRef = useRef(true)
      const lastScanId = useRef(null)
      const lastJobId = useRef(null)
      const modeInit = useRef(false)
      const jobInit = useRef(false)
      const rootRef = useRef(null)

      // 切换页签回到顶部：否则会继承上一页的滚动位置，看上去像“页面跳到了中间”。
      useEffect(() => {
        if (rootRef.current) rootRef.current.scrollTop = 0
      }, [tab])

      useEffect(() => () => { aliveRef.current = false }, [])

      const load = useCallback(async () => {
        const ticket = ++seq.current
        try {
          const data = await request('state')
          if (!aliveRef.current || ticket !== seq.current) return
          setView({ status: 'ready', data, error: null })
        } catch (error) {
          if (!aliveRef.current || ticket !== seq.current) return
          const message = messageOf(error)
          setView((previous) => (previous.data
            ? { ...previous, error: message }
            : { status: 'error', data: null, error: message }))
        }
      }, [])

      // 清理/撤销之后局部重扫，避免「已移走」但卡片还显示旧占用（用户会怀疑到底删没删）。
      const rescan = useCallback(async (categoryIds) => {
        try {
          const body = Array.isArray(categoryIds) && categoryIds.length > 0 ? { categoryIds } : {}
          await request('scan', body)
          await load()
        } catch (error) {
          /* 下一次刷新或手动扫描会纠正数字；不覆盖当前提示，只在控制台留痕 */
          try {
            console.warn('[dsh-disk-cleaner] 局部重扫失败', error)
          } catch {
            /* 忽略 */
          }
        }
      }, [load])

      const execute = useCallback(async (kind, task) => {
        if (busyRef.current) return null
        busyRef.current = true
        setBusy(kind)
        setNotice(null)
        try {
          const result = await task()
          if (aliveRef.current && result && result.notice) setNotice(result.notice)
          return result
        } catch (error) {
          if (aliveRef.current) {
            setNotice({ tone: 'error', text: t('notice.error', { message: messageOf(error) }) })
          }
          return null
        } finally {
          busyRef.current = false
          if (aliveRef.current) setBusy(null)
        }
      }, [])

      const data = view.data
      const job = data && data.job ? data.job : null
      const jobRunning = !!(job && job.status === 'running')
      const scan = data && data.scan ? data.scan : null
      const config = (data && data.config) || {}
      const platformOk = !data || data.isWindows !== false
      const permanentAllowed = config.allowPermanentDelete === true

      const scanCats = useMemo(
        () => (scan && Array.isArray(scan.categories) ? scan.categories : []),
        [scan],
      )

      const groups = useMemo(() => {
        const buckets = new Map()
        for (const category of scanCats) {
          if (isAutoCategory(category) && Number(category.scan && category.scan.bytes) < AUTO_MIN_BYTES) continue
          const group = category && category.group ? String(category.group) : 'other'
          if (!buckets.has(group)) buckets.set(group, [])
          buckets.get(group).push(category)
        }
        const result = []
        for (const group of buckets.keys()) {
          const list = buckets.get(group)
          if (list.length > 0) result.push({ group, categories: list })
        }
        const rank = (group) => {
          const index = GROUP_ORDER.indexOf(group)
          return index < 0 ? GROUP_ORDER.length : index
        }
        result.sort((a, b) => rank(a.group) - rank(b.group))
        return result
      }, [scanCats])

      const selectedCategories = useMemo(
        () => scanCats.filter((category) => selected.has(category.id)),
        [scanCats, selected],
      )
      const selectedBytes = sumBy(selectedCategories, (category) => category.scan && category.scan.bytes)
      const selectedFiles = sumBy(selectedCategories, (category) => category.scan && category.scan.files)

      // 全局「未纳入」：engine 的 protected.count 本身已经是 Σdenied，这里只再加 Σskipped，
      // 避免把 denied 统计两遍（曾经把 25,775 显示成两倍口径）。
      const protectedCount = useMemo(() => {
        if (!scan) return 0
        let total = Number(scan.protected && scan.protected.count) || 0
        for (const category of scanCats) total += Number((category.scan || {}).skipped) || 0
        return total
      }, [scan, scanCats])

      // 本次勾选类别的复检口径：只统计这些类别里的 skipped + denied，供确认弹层使用。
      const recheckSkipped = useMemo(() => {
        let total = 0
        for (const category of selectedCategories) {
          const stats = category.scan || {}
          total += Number(stats.skipped) || 0
          total += Number(stats.denied) || 0
        }
        return total
      }, [selectedCategories])

      const quotaBytes = Number(data && data.quarantine && data.quarantine.bytes) || 0

      // 默认清理方式：首次拿到 config 时对齐；delete 未开放时回落。
      useEffect(() => {
        if (modeInit.current || !data || !data.config) return
        modeInit.current = true
        const configured = data.config.mode
        if (configured === 'recycle') setMode('recycle')
        else if (configured === 'quarantine') setMode('quarantine')
        else if (configured === 'delete' && data.config.allowPermanentDelete === true) setMode('delete')
        else setMode('quarantine')
      }, [data])

      useEffect(() => {
        if (!modeInit.current) return
        if (mode === 'delete' && !permanentAllowed) {
          setMode('quarantine')
          setAck(false)
        }
      }, [mode, permanentAllowed])

      // 新扫描完成后，按 selectedByDefault 重置勾选。
      useEffect(() => {
        if (!scan) return
        const id = scan.scanId ? String(scan.scanId) : ''
        if (!id || id === lastScanId.current) return
        lastScanId.current = id
        const next = new Map()
        for (const category of scan.categories || []) {
          if (!category || category.action !== 'clean' || category.risk === 'info') continue
          next.set(category.id, Number(category.scan && category.scan.bytes) || 0)
        }
        setSelected((previous) => {
          const merged = new Set()
          // 重新扫描后保留用户已勾选、且仍然存在的类别（过期重扫不用重新勾一遍）
          for (const id of previous) {
            const bytes = next.get(id)
            if (bytes === undefined || bytes <= 0) continue
            const category = (scan.categories || []).find((item) => item && item.id === id)
            // 与界面一致：被隐藏的小 auto 类别不进入选择，避免「看不见却被清理」
            if (category && isAutoCategory(category) && bytes < AUTO_MIN_BYTES) continue
            merged.add(id)
          }
          for (const [id, bytes] of next) {
            const category = (scan.categories || []).find((item) => item && item.id === id)
            const defaultOn = category && (category.selectedByDefault === true || (category.selectedByDefault === undefined && category.risk === 'safe'))
            if (defaultOn && bytes > 0) merged.add(id)
          }
          return merged
        })
        setExpanded(new Set())
      }, [scan])

      // 首次拿到状态时，把已经结束的旧任务记为「已读」，避免刚打开面板就弹旧提示；
      // 若打开时任务仍在运行，则保留空标记，让完成那一刻能照常抓取结果。
      useEffect(() => {
        if (!data || jobInit.current) return
        jobInit.current = true
        if (data.job && data.job.id && data.job.status !== 'running') {
          lastJobId.current = data.job.id
          if (data.job.kind === 'clean' && (data.job.status === 'done' || data.job.status === 'cancelled') && data.job.result) {
            setLastClean(data.job.result)
          }
        }
      }, [data])

      // 任务完成后抓取清理结果 / 提示。
      useEffect(() => {
        if (!job || !job.id) return
        if (job.status === 'running') return
        if (lastJobId.current === job.id) return
        lastJobId.current = job.id
        const result = job.result
        if (job.kind === 'manual' && result) {
          // 手动隔离（分析页/重复文件）单独处理：不显示清理结果条，不触发类别重扫。
          const moved = Number(result.files) || 0
          const failed = Number(result.failed) || 0
          if (job.status === 'cancelled') {
            setNotice({
              tone: 'warn',
              text: moved > 0
                ? t('notice.cleanCancelledPartial', { n: formatInt(moved), size: formatBytes(result.bytes) })
                : t('notice.jobCancelled'),
            })
          } else if (moved === 0) {
            setNotice({ tone: 'error', text: t('notice.quarantineNone', { failed: formatInt(Math.max(failed, 0)) }) })
          } else if (failed > 0) {
            setNotice({ tone: 'warn', text: t('notice.quarantinePartial', { n: formatInt(moved), failed: formatInt(failed) }) })
          } else {
            setNotice({ tone: 'success', text: t('notice.quarantineDone', { n: formatInt(moved), size: formatBytes(result.bytes) }) })
          }
          void rescan([])
        } else if (job.kind === 'clean' && result && (job.status === 'done' || job.status === 'cancelled')) {
          const moved = Number(result.files) || 0
          setLastClean(result)
          if (job.status === 'cancelled') {
            setNotice({
              tone: 'warn',
              text: moved > 0
                ? t('notice.cleanCancelledPartial', { n: formatInt(moved), size: formatBytes(result.bytes) })
                : t('notice.jobCancelled'),
            })
          } else if (moved === 0) {
            setNotice({ tone: 'info', text: t('notice.cleanNothing') })
          } else {
            setNotice({
              tone: 'success',
              text: t('notice.cleanDone', { n: formatInt(moved), size: formatBytes(result.bytes) }),
            })
          }
          // 全量重扫：Host 会用新扫描整体替换 lastScan，局部重扫会让其余类别卡片消失。
          void rescan([])
        } else if (job.status === 'error') {
          const detail = (job.error && (job.error.message || job.error.code)) || t('common.unknown')
          setNotice({ tone: 'error', text: t('notice.jobError', { message: String(detail) }) })
        } else if (job.status === 'cancelled') {
          setNotice({ tone: 'info', text: t('notice.jobCancelled') })
        } else if (job.kind === 'scan' && job.status === 'done') {
          setNotice({ tone: 'success', text: t('notice.scanDone') })
        }
      }, [job, rescan])

      // 轮询：运行中 700ms；空闲 3s；页面隐藏时暂停，重新可见补一次。
      useEffect(() => {
        let timer = 0
        let active = true
        const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
        const tick = () => {
          if (visible()) load()
        }
        const start = () => {
          if (!active) return
          tick()
          if (timer) window.clearInterval(timer)
          timer = window.setInterval(tick, jobRunning ? POLL_ACTIVE_MS : POLL_IDLE_MS)
        }
        const onVisibility = () => {
          if (visible()) start()
        }
        start()
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        if (typeof window !== 'undefined') window.addEventListener('focus', onVisibility)
        return () => {
          active = false
          if (timer) window.clearInterval(timer)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          if (typeof window !== 'undefined') window.removeEventListener('focus', onVisibility)
        }
      }, [load, jobRunning])

      useEffect(() => {
        if (!notice) return undefined
        const timer = window.setTimeout(() => {
          if (aliveRef.current) setNotice(null)
        }, 8000)
        return () => window.clearTimeout(timer)
      }, [notice])

      const retry = () => {
        setView((previous) => (previous.data
          ? { ...previous, error: null }
          : { status: 'loading', data: null, error: null }))
        load()
      }

      const startScan = () => execute('scan', async () => {
        await request('scan', {})
        await load()
        return { notice: { tone: 'info', text: t('notice.scanStarted') } }
      })

      const cancelJob = () => execute('cancel', async () => {
        const response = await request('cancel', {})
        await load()
        return {
          notice: {
            tone: 'info',
            text: response && response.cancelled ? t('notice.cancelRequested') : t('notice.cancelNothing'),
          },
        }
      })

      const reveal = (path) => execute('reveal', async () => {
        await request('reveal', { path })
        return { notice: { tone: 'success', text: t('notice.revealed') } }
      })

      const toggleCategory = (id) => {
        setSelected((previous) => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      const toggleExpanded = (id) => {
        setExpanded((previous) => {
          const next = new Set(previous)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }

      const selectSafe = () => {
        const next = new Set(selected)
        for (const category of scanCats) {
          if (category.action !== 'clean' || category.risk === 'info') continue
          if (category.risk !== 'safe') continue
          const bytes = Number(category.scan && category.scan.bytes) || 0
          if (bytes > 0) next.add(category.id)
        }
        setSelected(next)
      }

      const clearSelection = () => setSelected(new Set())

      const selectReview = () => {
        const next = new Set(selected)
        for (const category of scanCats) {
          if (category.action !== 'clean' || category.risk !== 'review') continue
          const bytes = Number(category.scan && category.scan.bytes) || 0
          if (isAutoCategory(category) && bytes < AUTO_MIN_BYTES) continue
          if (bytes > 0) next.add(category.id)
        }
        setSelected(next)
      }

      const chooseMode = (next) => {
        if (next === 'delete' && !permanentAllowed) return
        setMode(next)
        if (next !== 'delete') setAck(false)
      }

      const setAckSafe = (value) => setAck(!!value)

      const requestClean = () => {
        if (!scan || !scan.planToken) {
          setNotice({ tone: 'warn', text: t('notice.noPlan') })
          return
        }
        if (Number(data && data.scanAgeMs) > 30 * 60 * 1000) {
          setNotice({ tone: 'warn', text: t('bar.disabled.staleScan') })
          return
        }
        if (selected.size === 0) {
          setNotice({ tone: 'info', text: t('notice.noSelection') })
          return
        }
        if (!jobRunning && !busy) {
          if (mode === 'delete' && !permanentAllowed) {
            setNotice({ tone: 'warn', text: t('notice.permanentDenied') })
            return
          }
          if (mode === 'delete' && !ack) {
            setNotice({ tone: 'warn', text: t('notice.permanentNeedsAck') })
            return
          }
          setDialog({
            kind: 'clean',
            mode,
            buttonMode: mode,
            planToken: String(scan.planToken),
            categoryIds: Array.from(selected),
            bytes: selectedBytes,
            files: selectedFiles,
            recheckSkipped,
          })
        }
      }

      const runClean = () => {
        if (!dialog || dialog.kind !== 'clean') return
        const snapshot = dialog
        setDialog(null)
        setLastClean(null)
        execute('clean', async () => {
          const body = {
            planToken: snapshot.planToken,
            categoryIds: snapshot.categoryIds,
            mode: snapshot.mode,
            confirm: true,
          }
          if (snapshot.mode === 'delete') body.allowPermanent = true
          await request('clean', body)
          await load()
          return { notice: { tone: 'info', text: t('notice.cleanStarted') } }
        })
      }

      const requestUndoResult = (result) => {
        if (!result || !result.batchId) return
        setDialog({
          kind: 'undoLast',
          batchId: String(result.batchId),
          files: Number(result.files) || 0,
          bytes: Number(result.bytes) || 0,
        })
      }

      const runUndoResult = () => {
        if (!dialog || dialog.kind !== 'undoLast') return
        const snapshot = dialog
        setDialog(null)
        execute('undo', async () => {
          const response = await request('undo', { batchId: snapshot.batchId })
          const result = (response && response.result) || {}
          const restored = Number(result.restored) || 0
          const failed = Number(result.failed) || 0
          await load()
          void rescan([])
          if (failed === 0) setLastClean(null)
          return {
            notice: failed > 0
              ? { tone: 'warn', text: t('notice.undoPartial', { n: formatInt(restored), failed: formatInt(failed) }) }
              : { tone: 'success', text: t('notice.undoDone', { n: formatInt(restored) }) },
          }
        })
      }

      const counts = {
        clean: scanCats.length > 0 ? scanCats.length : null,
        history: Array.isArray(data && data.history) ? data.history.length : null,
        analyze: data && data.duplicates && Array.isArray(data.duplicates.groups) ? data.duplicates.groups.length : null,
      }

      const header = h(
        'div',
        { className: 'dsk-head' },
        h('div', { className: 'dsk-mark' }, h(DiskGlyph, { size: 26 })),
        h(
          'div',
          { className: 'dsk-headtext' },
          h(
            'h1',
            { className: 'dsk-title' },
            t('title'),
            h('small', null, t('footer.version', { version: (data && data.version) || '1.0.0' })),
          ),
          h('p', { className: 'dsk-tagline' }, t('tagline')),
        ),
        h(
          'div',
          { className: 'dsk-badges' },
          h(StatusBadge, {
            platformOk,
            version: null,
            platform: data ? data.platform : 'win32',
            jobRunning,
            quarantineBytes: quotaBytes,
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'dsk-iconbtn',
              title: t('action.refresh'),
              'aria-label': t('aria.refresh'),
              disabled: !!busy,
              onClick: () => load(),
            },
            h(RefreshGlyph, { size: 15 }),
          ),
        ),
      )

      if (!data && view.status === 'loading') {
        return h(
          'div',
          { className: 'dsk-root', 'data-dsh-disk-cleaner': 'panel', ref: rootRef },
          h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
          header,
          h('div', { className: 'dsk-empty', role: 'status' }, h('b', null, t('status.loading'))),
        )
      }

      if (!data && view.status === 'error') {
        return h(
          'div',
          { className: 'dsk-root', 'data-dsh-disk-cleaner': 'panel', ref: rootRef },
          h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
          header,
          h(
            'div',
            { className: 'dsk-empty', role: 'alert' },
            h('b', null, t('status.loadFailed')),
            h('span', null, view.error || ''),
            h(
              'button',
              { type: 'button', className: 'dsk-btn is-primary', onClick: retry },
              t('action.retry'),
            ),
          ),
        )
      }

      const content = []
      if (data && !platformOk) {
        content.push(h(
          'div',
          { className: 'dsk-notice is-warn', key: 'unsupported', role: 'status' },
          h('span', { className: 'dsk-notice-text' }, t('status.unsupported', { platform: data.platform || '?' })),
        ))
      }
      if (data && Array.isArray(data.notices) && data.notices.length > 0) {
        content.push(h(
          'div',
          { className: 'dsk-notice-list', key: 'notices' },
          data.notices.map((text, index) => h(
            'div',
            { className: 'dsk-notice is-warn', key: `notice-${index}` },
            h('span', { className: 'dsk-notice-text' }, String(text)),
          )),
        ))
      }
      if (notice) {
        content.push(h(NoticeBanner, {
          key: 'notice',
          notice,
          onDismiss: () => setNotice(null),
        }))
      }
      if (jobRunning) {
        content.push(h(JobProgress, {
          key: 'job',
          job,
          busy,
          onCancel: cancelJob,
        }))
      }

      content.push(h(TabBar, { key: 'tabs', tab, onSelect: setTab, counts }))

      let body
      if (tab === 'clean') {
        body = h(CleanTab, {
          key: 'clean',
          data,
          scan,
          jobRunning,
          platformOk,
          busy,
          selected,
          expanded,
          mode,
          ack,
          permanentAllowed,
          scanCats,
          groups,
          selectedBytes,
          selectedFiles,
          selectedCategories,
          protectedCount,
          onScan: startScan,
          onToggleCategory: toggleCategory,
          onExpandCategory: toggleExpanded,
          onSelectSafe: selectSafe,
          onSelectReview: selectReview,
          onClearSelection: clearSelection,
          onReveal: reveal,
          onMode: chooseMode,
          onAck: setAckSafe,
          onClean: requestClean,
          lastClean,
          onUndoResult: requestUndoResult,
          onCloseResult: () => setLastClean(null),
          onRetry: retry,
          error: view.error,
        })
      } else if (tab === 'analyze') {
        body = h(AnalyzeTab, {
          key: 'analyze',
          data,
          busy,
          jobRunning,
          platformOk,
          execute,
          load,
          notify: setNotice,
        })
      } else if (tab === 'history') {
        body = h(HistoryTab, {
          key: 'history',
          data,
          busy,
          jobRunning,
          platformOk,
          execute,
          load,
          notify: setNotice,
          rescan,
        })
      } else {
        body = h(RulesTab, { key: 'rules', data })
      }
      content.push(body)

      content.push(h(
        'div',
        { className: 'dsk-footer', key: 'footer' },
        h('span', null, t('footer.version', { version: (data && data.version) || '1.0.0' })),
        h('span', { className: 'dsk-safety' }, t('footer.safety')),
        h('span', null, t('footer.count', { n: formatInt(Array.isArray(data && data.categories) ? data.categories.length : 0) })),
        h('span', null, t('footer.quarantine', { size: formatBytes(quotaBytes) })),
      ))

      // 清理确认 / 撤销这批
      if (dialog && dialog.kind === 'clean') {
        content.push(h(
          Dialog,
          {
            key: 'clean-dialog',
            title: dialog.mode === 'delete' ? t('bar.cleanPermanent') : t('confirm.cleanTitle'),
            tone: dialog.mode === 'delete' ? 'danger' : 'warn',
            danger: dialog.mode === 'delete',
            confirmLabel: dialog.mode === 'delete' ? t('confirm.goDelete') : t('confirm.go'),
            onConfirm: runClean,
            onCancel: () => setDialog(null),
            busy: !!busy,
            confirmDisabled: dialog.mode === 'delete' && !ack,
            confirmTitle: dialog.mode === 'delete' && !ack ? t('bar.disabled.ack') : undefined,
          },
          h(
            'div',
            { className: 'dsk-kv' },
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('confirm.files')),
              h('span', { className: 'dsk-kv-value' }, formatInt(dialog.files)),
            ),
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('confirm.bytes')),
              h('span', { className: 'dsk-kv-value' }, formatBytes(dialog.bytes)),
            ),
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('confirm.mode')),
              h('span', { className: 'dsk-kv-value' }, t(MODE_KEYS[dialog.mode] || 'common.unknown')),
            ),
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('confirm.protected')),
              h('span', { className: 'dsk-kv-value' }, formatInt(dialog.recheckSkipped)),
            ),
          ),
          h(
            'div',
            { className: 'dsk-plan' },
            h('span', null, t('confirm.plan')),
            h('code', { title: dialog.planToken }, dialog.planToken.slice(0, 16)),
          ),
          h(
            'div',
            { className: dialog.mode === 'delete' ? 'dsk-warnbox is-danger' : 'dsk-warnbox' },
            dialog.mode === 'quarantine'
              ? t('confirm.warningQuarantine')
              : dialog.mode === 'recycle'
                ? t('confirm.warningRecycle')
                : t('confirm.warningDelete'),
          ),
          dialog.mode === 'delete'
            ? h(
                'div',
                { className: ack ? 'dsk-acknote is-ok' : 'dsk-acknote is-bad' },
                ack ? t('confirm.deleteAck') : t('confirm.deleteNoAck'),
              )
            : null,
        ))
      }

      if (dialog && dialog.kind === 'undoLast') {
        content.push(h(
          Dialog,
          {
            key: 'undo-dialog',
            title: t('confirm.undoTitle'),
            tone: 'warn',
            confirmLabel: t('confirm.undoGo'),
            onConfirm: runUndoResult,
            onCancel: () => setDialog(null),
            busy: !!busy,
          },
          h(
            'div',
            { className: 'dsk-kv' },
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('confirm.files')),
              h('span', { className: 'dsk-kv-value' }, formatInt(dialog.files)),
            ),
            h(
              'div',
              { className: 'dsk-kv-item' },
              h('span', { className: 'dsk-kv-label' }, t('confirm.bytes')),
              h('span', { className: 'dsk-kv-value' }, formatBytes(dialog.bytes)),
            ),
          ),
          h('div', null, t('confirm.undoText', { n: formatInt(dialog.files), size: formatBytes(dialog.bytes) })),
        ))
      }

      return h(
        'div',
        {
          className: 'dsk-root',
          'data-dsh-disk-cleaner': 'panel',
          ref: rootRef,
          role: 'region',
          'aria-label': t('aria.panel'),
        },
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        header,
        content,
      )
    }

    /** 侧边栏入口图标；owner 传入 `{ size, active }`。 */
    function PanelIcon(props) {
      const owner = props && typeof props === 'object' ? props : {}
      const size = typeof owner.size === 'number' && owner.size > 0 ? owner.size : 16
      return h(DiskGlyph, { size, active: owner.active === true })
    }

    // ---------------------------------------------------------------------------------
    // 激活
    // ---------------------------------------------------------------------------------

    function warn(scope, error) {
      try {
        // eslint-disable-next-line no-console
        console.error(`[dsh-disk-cleaner] ${scope} registration failed`, error)
      } catch {
        /* ignore */
      }
    }

    /**
     * 注册面板与侧边栏入口，收集所有 disposer。
     * 词典注册包在 `ctx.effect` 里；返回的清理函数在插件卸载时释放。
     */
    function apply(ctx) {
      const disposers = []
      const track = (value) => {
        if (typeof value === 'function') disposers.push(value)
        return value
      }

      let slots
      let locale
      try {
        slots = ctx && ctx.slots
      } catch {
        slots = undefined
      }
      try {
        locale = ctx && ctx.locale
      } catch {
        locale = undefined
      }

      if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
        warn('slots', new Error('the Client slots service is unavailable'))
        return () => {}
      }

      if (locale && typeof locale.register === 'function') {
        try {
          localeState.service = typeof locale.getSnapshot === 'function' ? locale : null
          syncLocale()
          const register = () => locale.register(NS, { zh, en })
          if (typeof ctx.effect === 'function') track(ctx.effect(register))
          else track(register())
        } catch (error) {
          warn('locale', error)
        }
      } else {
        warn('locale', new Error('the Client locale service is unavailable; using the bundled dictionary'))
      }

      try {
        track(
          slots.inject(SLOT_MAIN, () =>
            slots.register({ name: SLOT_MAIN, key: PANEL_ID }, Panel),
          ),
        )
      } catch (error) {
        warn('main', error)
      }

      try {
        track(
          slots.inject(SLOT_SIDEBAR_LIST, () =>
            slots.register(
              {
                name: SLOT_SIDEBAR_LIST,
                id: PANEL_ID,
                order: PANEL_ORDER,
                label: () => {
                  syncLocale()
                  return t('panelLabel')
                },
              },
              PanelIcon,
            )),
        )
      } catch (error) {
        warn('sidebar.panellist', error)
      }

      return () => {
        for (const dispose of disposers.splice(0)) {
          try {
            dispose()
          } catch (error) {
            warn('dispose', error)
          }
        }
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply,
      // 仅 Node 冒烟检查使用；浏览器模块表忽略插件对象上的额外字段。
      __internals: {
        PANEL_ID,
        NS,
        ROUTE,
        TEXT: { zh, en },
        localeState,
        syncLocale,
        detectLanguage,
        normalizeLocale,
        formatBytes,
        deriveRootHints,
      },
    }
  },
})