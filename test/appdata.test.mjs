// 新增应用缓存/旧版本/应用数据类别的回归：类别注册、动态旧版本根、微信文档例外、数据库禁止。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import * as engine from '../engine.js'
import { assessFile, isForbiddenFileName, isProtectedPath } from '../policy.js'

async function fixtureDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'dsk-appcat-'))
}

async function writeAgedFile(filePath, days, size = 64) {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, Buffer.alloc(size, 1))
  const when = new Date(Date.now() - days * 86400000)
  await fs.utimes(filePath, when, when)
}

test('新类别注册：appcache/legacy/appdata 共 26 个，全部 review 且默认不勾', () => {
  const env = engine.resolveEnv({})
  const categories = engine.listCategories(env, {})
  const ids = categories.filter((c) => ['appcache', 'legacy', 'appdata'].includes(c.group) && !c.id.startsWith('auto-')).map((c) => c.id)
  assert.equal(ids.length, 26, ids.join(','))
  const wanted = [
    'wechat-log', 'wechat-chat-files', 'dingtalk-logs', 'dingtalk-cef-cache', 'cloudmusic-cache',
    'traecn-cache', 'trae-cache', 'qoder-app-cache', 'codebuddy-cache', 'codearts-cache',
    'jetbrains-cache', 'oconnect-cache', 'flash-tool-logs', 'windows-update-logs',
    'vscode-old-versions', 'qoder-old-versions', 'githubdesktop-old-versions',
    'xmind-update-packages', 'greencore-update-package', 'app-updater-installers',
    'nvidia-ota-packages', 'intel-shader-cache', 'idm-temp-downloads', 'wps-addons-cache',
    'trae-solo-vm', 'dingtalk-upgrade-cache',
  ]
  for (const id of wanted) {
    const category = categories.find((c) => c.id === id)
    assert.ok(category, `missing ${id}`)
    assert.equal(category.risk, 'review', `${id} should be review`)
    assert.equal(category.selectedByDefault, false, `${id} should not be selected by default`)
  }
  const idsUnique = new Set(categories.map((c) => c.id))
  assert.equal(idsUnique.size, categories.length, 'category ids must be unique')
})

test('微信聊天文件例外：msg/附件可判定，db_storage 仍受保护、.db 被禁止', async () => {
  const home = await fixtureDir()
  try {
    const userProfile = path.join(home, 'user')
    const account = path.join(userProfile, 'Documents', 'xwechat_files', 'wxid_test')
    for (const sub of ['msg', 'cache', 'temp', 'db_storage']) await fs.mkdir(path.join(account, sub), { recursive: true })
    const env = engine.resolveEnv({ USERPROFILE: userProfile, HOME: home, DSH_HOME: path.join(home, 'dsh') })
    const categories = engine.listCategories(env, {})
    const category = categories.find((c) => c.id === 'wechat-chat-files')
    assert.ok(category)
    assert.ok(category.roots.some((root) => /msg$/i.test(root)), JSON.stringify(category.roots))
    const att = path.join(userProfile, 'Documents', 'xwechat_files', 'wxid_test', 'msg', 'attach', 'a.jpg')
    await writeAgedFile(att, 10)
    const ok = await assessFile(att, category, { env, config: {}, minAgeDays: 1 })
    assert.equal(ok.ok, true, JSON.stringify(ok))
    const db = path.join(userProfile, 'Documents', 'xwechat_files', 'wxid_test', 'msg', 'x.db')
    await writeAgedFile(db, 10)
    const blocked = await assessFile(db, category, { env, config: {}, minAgeDays: 1 })
    assert.equal(blocked.ok, false)
    assert.ok(['protected', 'forbidden-file-type'].includes(blocked.code), JSON.stringify(blocked))
    assert.equal(isForbiddenFileName(category, db), true)
    const storage = path.join(userProfile, 'Documents', 'xwechat_files', 'wxid_test', 'db_storage', 'chat.db')
    await writeAgedFile(storage, 10)
    const protectedVerdict = isProtectedPath(storage, env, {}, { categoryId: category.id })
    assert.equal(protectedVerdict.protected, true, JSON.stringify(protectedVerdict))
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('ProgramData 白名单扩展：SP_FT_Logs 可清，其它 ProgramData 仍受保护', async () => {
  const home = await fixtureDir()
  try {
    const programData = path.join(home, 'ProgramData')
    await fs.mkdir(path.join(programData, 'SP_FT_Logs', 'dump'), { recursive: true })
    const env = engine.resolveEnv({ PROGRAMDATA: programData, USERPROFILE: path.join(home, 'user') })
    const categories = engine.listCategories(env, {})
    const category = categories.find((c) => c.id === 'flash-tool-logs')
    const file = path.join(programData, 'SP_FT_Logs', 'dump', 'a.log')
    await writeAgedFile(file, 5)
    const ok = await assessFile(file, category, { env, config: {}, minAgeDays: 1 })
    assert.equal(ok.ok, true, JSON.stringify(ok))
    const other = path.join(programData, 'Random', 'x.log')
    await writeAgedFile(other, 5)
    const verdict = isProtectedPath(other, env, {})
    assert.equal(verdict.protected, true, JSON.stringify(verdict))
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('VS Code 旧版本根：保留 updating_version 与最新目录，仅返回旧目录', async () => {
  const home = await fixtureDir()
  try {
    const local = path.join(home, 'Local')
    const base = path.join(local, 'Programs', 'Microsoft VS Code')
    const old = path.join(base, 'aaaaaa1111')
    const keepUpdate = path.join(base, 'bbbbbb2222')
    const newest = path.join(base, 'cccccc3333')
    for (const dir of [old, keepUpdate, newest]) await fs.mkdir(dir, { recursive: true })
    const now = Date.now()
    await fs.utimes(old, new Date(now - 3 * 86400000), new Date(now - 3 * 86400000))
    await fs.utimes(keepUpdate, new Date(now - 2 * 86400000), new Date(now - 2 * 86400000))
    await fs.utimes(newest, new Date(now - 1 * 86400000), new Date(now - 1 * 86400000))
    await fs.writeFile(path.join(base, 'updating_version'), 'bbbbbb2222\n', 'utf8')
    const env = engine.resolveEnv({ LOCALAPPDATA: local, USERPROFILE: path.join(home, 'user') })
    const category = engine.listCategories(env, {}).find((c) => c.id === 'vscode-old-versions')
    assert.deepEqual(category.roots, [old])
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('Qoder 旧版本根：保留语义版本最高者', async () => {
  const home = await fixtureDir()
  try {
    const local = path.join(home, 'Local')
    const base = path.join(local, 'Programs', 'Qoder CN', '.qoder-versions')
    for (const version of ['0.5.21', '0.6.1', '0.6.6']) await fs.mkdir(path.join(base, version), { recursive: true })
    const env = engine.resolveEnv({ LOCALAPPDATA: local, USERPROFILE: path.join(home, 'user') })
    const category = engine.listCategories(env, {}).find((c) => c.id === 'qoder-old-versions')
    const names = category.roots.map((root) => path.basename(root)).sort()
    assert.deepEqual(names, ['0.5.21', '0.6.1'])
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('自动发现：按目录名生成缓存/旧版本/大件类别，可被 discoverApps=false 关闭', async () => {
  const home = await fixtureDir()
  try {
    const local = path.join(home, 'Local')
    const roaming = path.join(home, 'Roaming')
    // 缓存/日志
    const cacheRoot = path.join(local, 'FooApp', 'Cache')
    const logRoot = path.join(local, 'FooApp', 'logs')
    await fs.mkdir(cacheRoot, { recursive: true })
    await fs.mkdir(logRoot, { recursive: true })
    await writeAgedFile(path.join(cacheRoot, 'a.bin'), 10, 100)
    // 旧版本
    const programs = path.join(local, 'Programs', 'BarApp')
    await fs.mkdir(path.join(programs, '1.0.0'), { recursive: true })
    await fs.mkdir(path.join(programs, '2.0.0'), { recursive: true })
    await fs.utimes(path.join(programs, '1.0.0'), new Date(Date.now() - 9 * 86400000), new Date(Date.now() - 9 * 86400000))
    // 大件数据
    const vmRoot = path.join(roaming, 'BazApp', 'vm')
    await fs.mkdir(vmRoot, { recursive: true })
    await writeAgedFile(path.join(vmRoot, 'disk.bin'), 40, 100)

    const env = engine.resolveEnv({
      LOCALAPPDATA: local,
      APPDATA: roaming,
      TEMP: path.join(home, 'Temp'),
      TMP: path.join(home, 'Temp'),
      USERPROFILE: path.join(home, 'user'),
      DSH_HOME: path.join(home, 'dsh'),
    })
    const categories = engine.listCategories(env, {})
    const autoCache = categories.find((c) => c.id.startsWith('auto-appcache-') && c.title.startsWith('FooApp'))
    const autoLegacy = categories.find((c) => c.id.startsWith('auto-legacy-') && c.title.startsWith('BarApp'))
    const autoData = categories.find((c) => c.id.startsWith('auto-appdata-') && c.title.startsWith('BazApp'))
    assert.ok(autoCache, 'missing auto cache category')
    assert.deepEqual(autoCache.roots.sort(), [cacheRoot, logRoot].sort())
    assert.equal(autoCache.risk, 'review')
    assert.equal(autoCache.selectedByDefault, false)
    assert.ok(autoLegacy, 'missing auto legacy category')
    assert.equal(autoLegacy.roots.length, 1)
    assert.match(autoLegacy.roots[0], /1\.0\.0$/)
    assert.ok(autoData, 'missing auto appdata category')
    assert.deepEqual(autoData.roots, [vmRoot])
    assert.ok(autoData.forbidExtensions.includes('.db'))

    const without = engine.listCategories(env, { discoverApps: false })
    assert.equal(without.some((c) => c.id.startsWith('auto-')), false)

    // 自动发现的缓存类别也能正常扫描（库文件被 forbid 挡住）
    await writeAgedFile(path.join(cacheRoot, 'state.db'), 10, 100)
    const scan = await engine.scanCategories({ categoryIds: [autoCache.id], minAgeDays: 1, env, config: {}, onProgress() {} })
    const result = scan.categories[0]
    assert.equal(result.scan.files, 1, JSON.stringify(result.scan))
    assert.ok(result.scan.skipped >= 1)
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('扫描会跳过类别禁止的数据库文件', async () => {
  const home = await fixtureDir()
  try {
    const userProfile = path.join(home, 'user')
    const msg = path.join(userProfile, 'Documents', 'xwechat_files', 'wxid_test', 'msg')
    await writeAgedFile(path.join(msg, 'photo.jpg'), 12, 128)
    await writeAgedFile(path.join(msg, 'secret.db'), 12, 128)
    const env = engine.resolveEnv({ USERPROFILE: userProfile, DSH_HOME: path.join(home, 'dsh') })
    const result = await engine.scanCategories({ categoryIds: ['wechat-chat-files'], minAgeDays: 1, env, config: {}, onProgress() {} })
    const category = result.categories.find((c) => c.id === 'wechat-chat-files')
    assert.equal(category.scan.files, 1, JSON.stringify(category.scan))
    assert.ok(category.scan.skipped >= 1)
    assert.equal(category.scan.items[0].path, path.join(msg, 'photo.jpg'))
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
})