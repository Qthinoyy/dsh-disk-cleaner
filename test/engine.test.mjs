// test/engine.test.mjs — engine.js 的扫描引擎单测
// 全部 fixture 建在 os.tmpdir() 下的临时目录，测试结束即删；
// 通过 resolveEnv(overrides) 注入假 TEMP/LOCALAPPDATA/APPDATA/USERPROFILE/
// PROGRAMDATA/SystemRoot/DSH_HOME，不触碰真实系统目录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  defaultBigFileRoots,
  findDuplicates,
  listCategories,
  listVolumes,
  resolveEnv,
  scanBigFiles,
  scanCategories,
  spaceMap,
} from '../engine.js';

const DAY_MS = 86400000;

async function makeTmp(t) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dshdc-engine-'));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {}));
  return dir;
}

function makeEnv(base) {
  const drive = path.parse(base).root.replace(/[\\/]+$/, '');
  return {
    TEMP: path.join(base, 'Temp'),
    TMP: path.join(base, 'Temp'),
    LOCALAPPDATA: path.join(base, 'LocalAppData'),
    APPDATA: path.join(base, 'AppData'),
    USERPROFILE: path.join(base, 'User'),
    PROGRAMDATA: path.join(base, 'ProgramData'),
    SystemRoot: path.join(base, 'Windows'),
    SystemDrive: drive,
    DSH_HOME: path.join(base, 'DshHome'),
    ProgramFiles: path.join(drive, 'Program Files'),
    'ProgramFiles(x86)': path.join(drive, 'Program Files (x86)'),
    ProgramW6432: path.join(drive, 'Program Files'),
    OneDrive: '',
  };
}

async function makeFixture(t) {
  const base = await makeTmp(t);
  const env = makeEnv(base);
  for (const dir of [env.TEMP, env.LOCALAPPDATA, env.APPDATA, env.USERPROFILE, env.PROGRAMDATA, env.SystemRoot, env.DSH_HOME]) {
    await fs.promises.mkdir(dir, { recursive: true });
  }
  return { base, env };
}

async function writeCandidate(filePath, bytes = 32, daysOld = 30) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, Buffer.alloc(bytes, 0x61));
  const when = new Date(Date.now() - daysOld * DAY_MS);
  await fs.promises.utimes(filePath, when, when);
}

async function writeRaw(filePath, buffer, daysOld = 30) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, buffer);
  const when = new Date(Date.now() - daysOld * DAY_MS);
  await fs.promises.utimes(filePath, when, when);
}

async function makeJunction(linkPath, targetPath) {
  try {
    await fs.promises.symlink(targetPath, linkPath, 'junction');
    return true;
  } catch {
    return false;
  }
}

function categoryIdsFromContract(contractText) {
  const ids = [];
  for (const line of contractText.split(/\r?\n/)) {
    const match = /^\| ([a-z][a-z0-9-]*) \| [^|]+ \| (?:temp|browser|gpu|system|dev|app|large|info) \|/.exec(line);
    if (match) ids.push(match[1]);
  }
  return ids;
}

test('resolveEnv：覆盖值全部 path.resolve，SystemDrive 由 SystemRoot 推导', async (t) => {
  const { base, env } = await makeFixture(t);
  const resolved = resolveEnv(env);

  for (const key of ['TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'PROGRAMDATA', 'SystemRoot', 'DSH_HOME']) {
    assert.ok(path.isAbsolute(resolved[key]), `${key} 应为绝对路径`);
    assert.equal(resolved[key], path.resolve(env[key]), `${key} 等于 path.resolve 后的值`);
  }
  assert.equal(resolved.SystemDrive, path.parse(resolved.SystemRoot).root.replace(/[\\/]+$/, ''));
  assert.equal(resolved.SystemDrive, path.parse(base).root.replace(/[\\/]+$/, ''));

  // 相对输入必须被 resolve
  const relative = resolveEnv({ TEMP: path.join('relative', 'temp') });
  assert.equal(relative.TEMP, path.resolve(path.join('relative', 'temp')));
});

test('listCategories：契约 28 类 + 新增 26 个应用数据类别、id 唯一、元数据合法', async (t) => {
  const { env } = await makeFixture(t);
  const contractText = await fs.promises.readFile(new URL('../CONTRACT.md', import.meta.url), 'utf8');
  const contractIds = categoryIdsFromContract(contractText);
  const categories = listCategories(env, {});

  assert.equal(contractIds.length, 28, '契约类别表应有 28 行');
  assert.deepEqual(categories.slice(0, 28).map((category) => category.id), contractIds);
  assert.equal(categories.length, 54, '新增应用数据类别后应为 54 个');
  assert.equal(new Set(categories.map((category) => category.id)).size, categories.length, '类别 id 不能重复');

  const groups = new Set(['temp', 'browser', 'gpu', 'system', 'dev', 'app', 'large', 'info', 'appcache', 'appdata', 'legacy']);
  const risks = new Set(['safe', 'review', 'info']);
  const actions = new Set(['clean', 'info']);
  for (const category of categories) {
    assert.ok(groups.has(category.group), `${category.id} group 非法`);
    assert.ok(risks.has(category.risk), `${category.id} risk 非法`);
    assert.ok(actions.has(category.action), `${category.id} action 非法`);
    assert.equal(category.scan, null);
    assert.equal(typeof category.minAgeDays, 'number');
    assert.equal(typeof category.reason, 'string');
    assert.ok(category.reason.length > 0);
    assert.ok(Array.isArray(category.roots));
    assert.ok(Array.isArray(category.rootTemplates));
    assert.ok(category.rootTemplates.every((template) => typeof template === 'string'));
    if (category.risk === 'info') {
      assert.equal(category.action, 'info');
      assert.equal(category.selectedByDefault, false);
    }
  }

  const byId = new Map(categories.map((category) => [category.id, category]));
  assert.equal(byId.get('user-temp').group, 'temp');
  assert.equal(byId.get('user-temp').minAgeDays, 7);
  assert.equal(byId.get('user-temp').selectedByDefault, true);
  assert.equal(byId.get('dsh-spill').minAgeDays, 3);
  assert.equal(byId.get('edge-cache').group, 'browser');
  assert.equal(byId.get('pnpm-store').risk, 'review');
  assert.equal(byId.get('downloads-installers').minAgeDays, 30);
  assert.equal(byId.get('recyclebin').group, 'info');
  assert.equal(byId.get('recyclebin').action, 'info');
  assert.ok(categories.some((category) => category.id === 'thumbnails'));
  for (const extra of ['wechat-log', 'wechat-chat-files', 'dingtalk-logs', 'vscode-old-versions', 'idm-temp-downloads', 'wps-addons-cache', 'trae-solo-vm']) {
    const category = byId.get(extra);
    assert.ok(category, `缺少新增类别 ${extra}`);
    assert.equal(category.risk, 'review');
    assert.equal(category.selectedByDefault, false);
    assert.ok(Array.isArray(category.forbidExtensions));
  }
});

test('listCategories：%VAR% 展开与通配符展开', async (t) => {
  const { base, env } = await makeFixture(t);
  await fs.promises.mkdir(path.join(env.SystemRoot, 'Temp'), { recursive: true });

  // Edge：User Data\*\Cache 之类（逐段 * 只匹配目录；brace 逐个展开）
  const edgeRoot = path.join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'User Data');
  for (const profile of ['Default', 'Profile 1']) {
    for (const sub of ['Cache', 'Code Cache', 'GPUCache']) {
      await fs.promises.mkdir(path.join(edgeRoot, profile, sub), { recursive: true });
    }
  }
  await fs.promises.mkdir(path.join(edgeRoot, 'Media Cache'), { recursive: true });
  await fs.promises.writeFile(path.join(edgeRoot, 'stray.bin'), 'x');

  // 缩略图：文件模式只匹配文件名
  const explorerDir = path.join(env.LOCALAPPDATA, 'Microsoft', 'Windows', 'Explorer');
  await fs.promises.mkdir(explorerDir, { recursive: true });
  await fs.promises.writeFile(path.join(explorerDir, 'thumbcache_1.db'), 'x');
  await fs.promises.writeFile(path.join(explorerDir, 'iconcache_2.db'), 'x');
  await fs.promises.writeFile(path.join(explorerDir, 'stray.txt'), 'x');

  const categories = listCategories(env, {});
  const byId = new Map(categories.map((category) => [category.id, category]));

  const userTemp = byId.get('user-temp');
  assert.deepEqual(userTemp.roots, [path.resolve(env.TEMP)]);

  const windowsTemp = byId.get('windows-temp');
  assert.deepEqual(windowsTemp.roots, [path.resolve(path.join(env.SystemRoot, 'Temp'))]);

  const edgeRoots = byId.get('edge-cache').roots.map((root) => root.toLowerCase());
  assert.equal(edgeRoots.length, 6, `Edge 应展开 6 个缓存目录，实际 ${JSON.stringify(edgeRoots)}`);
  for (const profile of ['default', 'profile 1']) {
    for (const sub of ['cache', 'code cache', 'gpucache']) {
      const expected = path.join(edgeRoot, profile, sub).toLowerCase();
      assert.ok(edgeRoots.includes(expected), `缺少 Edge 缓存目录 ${expected}`);
    }
  }
  assert.ok(!edgeRoots.some((root) => root.endsWith('media cache')));
  assert.ok(!edgeRoots.some((root) => root.endsWith('.bin')));

  const thumbRoots = byId.get('thumbnails').roots.map((root) => root.toLowerCase());
  assert.equal(thumbRoots.length, 2);
  assert.ok(thumbRoots.some((root) => root.endsWith('thumbcache_1.db')));
  assert.ok(thumbRoots.some((root) => root.endsWith('iconcache_2.db')));
  assert.ok(!thumbRoots.some((root) => root.endsWith('stray.txt')));
  assert.ok(!thumbRoots.some((root) => root.includes('%')));

  // TMP 不同且存在时并列；不存在则不并列
  const tmp2 = path.join(base, 'Temp2');
  await fs.promises.mkdir(tmp2, { recursive: true });
  const withTmp2 = listCategories({ ...env, TMP: tmp2 }, {});
  assert.deepEqual(withTmp2.find((category) => category.id === 'user-temp').roots, [
    path.resolve(env.TEMP),
    path.resolve(tmp2),
  ]);

  const withMissingTmp = listCategories({ ...env, TMP: path.join(base, 'TempMissing') }, {});
  assert.deepEqual(withMissingTmp.find((category) => category.id === 'user-temp').roots, [path.resolve(env.TEMP)]);

  // gpu-cache 的全部模板目录都不存在时应为空
  assert.deepEqual(byId.get('gpu-cache').roots, []);
});

test('scanCategories：统计、denied/protected 样本、dsh-spill 排除、reparse 跳过', async (t) => {
  const { base, env } = await makeFixture(t);
  await writeCandidate(path.join(env.TEMP, 'old100.tmp'), 100, 10);
  await writeCandidate(path.join(env.TEMP, 'young.tmp'), 50, 1);
  await writeCandidate(path.join(env.TEMP, 'sub', 'old200.tmp'), 200, 10);
  await writeCandidate(path.join(env.TEMP, 'dsh-spill-abc', 'old300.tmp'), 300, 10);
  await writeCandidate(path.join(env.TEMP, 'protected', 'old400.tmp'), 400, 10);
  await writeCandidate(path.join(base, 'external', 'old500.tmp'), 500, 10);
  const linked = await makeJunction(path.join(env.TEMP, 'junction'), path.join(base, 'external'));
  if (!linked) {
    t.skip('当前环境无法创建 junction');
    return;
  }

  const progressEvents = [];
  const result = await scanCategories({
    categoryIds: ['user-temp', 'dsh-spill'],
    minAgeDays: 7,
    env,
    config: { protectedPaths: [path.join(env.TEMP, 'protected')] },
    collectCandidates: true,
    onProgress: (event) => progressEvents.push(event),
  });

  assert.equal(result.categories.length, 2);
  const userTemp = result.categories.find((category) => category.id === 'user-temp');
  const spill = result.categories.find((category) => category.id === 'dsh-spill');
  assert.ok(userTemp.scan);
  assert.ok(spill.scan);

  // user-temp：old100 + sub/old200 命中；young 太新、protected 受保护；dsh-spill 目录被排除
  assert.equal(userTemp.scan.bytes, 300);
  assert.equal(userTemp.scan.files, 2);
  assert.equal(userTemp.scan.denied, 2);
  assert.equal(userTemp.scan.skipped, 1, 'junction 应计入 skipped');
  assert.equal(userTemp.scan.truncated, false);
  assert.equal(userTemp.scan.sizeOnly, false);
  assert.deepEqual(userTemp.scan.items.map((item) => item.bytes), [200, 100]);
  assert.ok(!userTemp.scan.items.some((item) => item.path.includes('dsh-spill')));
  assert.ok(!userTemp.scan.items.some((item) => item.path.includes('external')));

  // 清理执行阶段需要的完整候选清单（items 只保留展示用的前 200 条）
  assert.ok(Array.isArray(userTemp.scan.candidates));
  assert.equal(userTemp.scan.candidates.length, 2);
  assert.deepEqual(userTemp.scan.candidates.map((item) => item.bytes).sort((a, b) => b - a), [200, 100]);
  assert.equal(spill.scan.candidates.length, 1);

  // dsh-spill：只扫 dsh-spill-* 目录
  assert.equal(spill.scan.bytes, 300);
  assert.equal(spill.scan.files, 1);
  assert.equal(spill.scan.denied, 0);

  assert.equal(result.totals.bytes, 600);
  assert.equal(result.totals.files, 3);
  assert.equal(result.totals.safeBytes, 600);
  assert.equal(result.totals.reviewBytes, 0);
  assert.equal(result.totals.infoBytes, 0);
  assert.equal(result.totals.byGroup.temp, 600);

  assert.equal(result.protected.count, 2);
  assert.equal(result.protected.samples.length, 2);
  assert.ok(result.protected.samples.some((sample) => /受保护路径/.test(sample.reason)));
  assert.ok(result.protected.samples.some((sample) => /未达到/.test(sample.reason)));
  assert.equal(result.warnings.length, 0);

  assert.ok(progressEvents.length >= 1);
  assert.ok(progressEvents.every((event) => ['walk', 'done'].includes(event.phase)));
  assert.ok(progressEvents.some((event) => event.categoryId === 'user-temp'));
  assert.ok(progressEvents.some((event) => event.phase === 'done'));
});

test('scanCategories：info 类别 sizeOnly 只统计字节/数量，不收集 items', async (t) => {
  const { env } = await makeFixture(t);
  await writeCandidate(path.join(env.USERPROFILE, 'Documents', 'WeChat Files', 'a.dat'), 1000, 40);
  await writeCandidate(path.join(env.USERPROFILE, 'Documents', 'WeChat Files', 'sub', 'b.dat'), 2000, 40);

  const result = await scanCategories({ categoryIds: ['wechat-files'], env, config: {}, minAgeDays: 0 });
  assert.equal(result.categories.length, 1);
  const scan = result.categories[0].scan;
  assert.equal(scan.sizeOnly, true);
  assert.equal(scan.items.length, 0, 'info 类别不应收集 items');
  assert.equal(scan.candidates, undefined, '未请求 collectCandidates 时不应额外收集');
  assert.equal(scan.files, 2);
  assert.equal(scan.bytes, 3000);
  assert.equal(scan.denied, 0);
  assert.equal(result.totals.infoBytes, 3000);
});

test('scanCategories：downloads-installers 只收扩展名白名单且年龄 ≥ 30 天', async (t) => {
  const { env } = await makeFixture(t);
  const downloads = path.join(env.USERPROFILE, 'Downloads');
  await writeCandidate(path.join(downloads, 'setup.exe'), 1000, 40);
  await writeCandidate(path.join(downloads, 'bundle.zip'), 2000, 40);
  await writeCandidate(path.join(downloads, 'notes.txt'), 3000, 40);
  await writeCandidate(path.join(downloads, 'fresh.exe'), 500, 2);
  await writeCandidate(path.join(downloads, 'old-folder', 'inner.exe'), 700, 40);

  const result = await scanCategories({ categoryIds: ['downloads-installers'], env, config: {}, minAgeDays: 30 });
  const scan = result.categories[0].scan;
  assert.equal(scan.files, 3);
  assert.equal(scan.bytes, 1000 + 2000 + 700);
  assert.equal(scan.denied, 1, '太新的安装包应计入 denied');
  assert.deepEqual(
    scan.items.map((item) => path.basename(item.path)).sort(),
    ['bundle.zip', 'inner.exe', 'setup.exe'],
  );
  assert.ok(!scan.items.some((item) => item.path.endsWith('notes.txt')), '非白名单扩展名不应进入候选');
});

test('scanCategories：info 类别超时标注“部分统计”', async (t) => {
  const { env } = await makeFixture(t);
  await writeCandidate(path.join(env.USERPROFILE, 'Documents', 'WeChat Files', 'a.dat'), 1000, 40);

  const result = await scanCategories({
    categoryIds: ['wechat-files'],
    env,
    config: {},
    minAgeDays: 0,
    infoBudgetMs: 0,
  });
  const scan = result.categories[0].scan;
  assert.equal(scan.truncated, true);
  assert.ok(scan.notes.some((note) => note.includes('部分统计')), JSON.stringify(scan.notes));
  assert.ok(result.warnings.some((warning) => warning.code === 'partial-scan'));
});

test('scanCategories：目录深度上限触发 truncated（迭代 DFS 不爆栈）', async (t) => {
  const { env } = await makeFixture(t);
  const deep = path.join(env.TEMP, 'deep', ...Array.from({ length: 30 }, (_, index) => `l${index + 1}`));
  await fs.promises.mkdir(deep, { recursive: true });
  await writeCandidate(path.join(deep, 'too-deep.tmp'), 128, 10);

  const result = await scanCategories({ categoryIds: ['user-temp'], env, config: {}, minAgeDays: 7 });
  const scan = result.categories[0].scan;
  assert.equal(scan.truncated, true);
  assert.ok(scan.notes.some((note) => note.includes('目录层级')), JSON.stringify(scan.notes));
  assert.equal(scan.bytes, 0, '深层文件不应被计入');
});

test('scanCategories：signal.aborted 立即退出并抛 cancelled', async (t) => {
  const { env } = await makeFixture(t);
  await writeCandidate(path.join(env.TEMP, 'a.tmp'), 10, 30);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    scanCategories({ categoryIds: ['user-temp'], env, config: {}, signal: controller.signal }),
    (err) => err && (err.code === 'cancelled' || /cancelled/.test(err.message)),
  );

  // 扫描途中在进度回调里取消，也必须尽快退出
  const live = new AbortController();
  await assert.rejects(
    scanCategories({
      categoryIds: ['user-temp'],
      env,
      config: {},
      signal: live.signal,
      onProgress: () => live.abort(),
    }),
    (err) => err && (err.code === 'cancelled' || /cancelled/.test(err.message)),
  );
});

test('scanBigFiles：按字节降序取 limit、分类、truncated、denied 样本', async (t) => {
  const { base, env } = await makeFixture(t);
  const root = path.join(base, 'big');
  await fs.promises.mkdir(root, { recursive: true });
  await writeRaw(path.join(root, 'setup.zip'), Buffer.alloc(3000, 0x41));
  await writeRaw(path.join(root, 'movie.mp4'), Buffer.alloc(2000, 0x42));
  await writeRaw(path.join(root, 'installer.exe'), Buffer.alloc(1000, 0x43));
  await writeRaw(path.join(root, 'tiny.txt'), Buffer.alloc(10, 0x44));

  const progressEvents = [];
  const result = await scanBigFiles({
    roots: [root, env.SystemRoot],
    minBytes: 1000,
    limit: 2,
    env,
    onProgress: (event) => progressEvents.push(event),
  });

  assert.deepEqual(result.roots, [path.resolve(root)]);
  assert.equal(result.minBytes, 1000);
  assert.equal(result.files.length, 2);
  assert.equal(result.truncated, true);
  assert.equal(result.totalBytes, 5000);
  assert.deepEqual(result.files.map((file) => file.bytes), [3000, 2000]);
  assert.equal(result.files[0].kind, 'archive');
  assert.equal(result.files[1].kind, 'video');
  assert.match(result.files[0].drive, /^[A-Z]:$/);
  assert.equal(result.files[0].ext, '.zip');

  assert.equal(result.denied.length, 1);
  assert.equal(result.denied[0].path, env.SystemRoot);
  assert.ok(progressEvents.length >= 1);
});

test('findDuplicates：size → 前 64KiB sha1 → 全文件 sha1，wastedBytes 降序', async (t) => {
  const { base, env } = await makeFixture(t);
  const root = path.join(base, 'dups');
  const sameSmall = Buffer.alloc(5000, 0x41);
  const otherSmall = Buffer.alloc(5000, 0x42);
  const sameLarge = Buffer.alloc(9000, 0x43);
  await writeRaw(path.join(root, 'a.bin'), sameSmall);
  await writeRaw(path.join(root, 'b.bin'), sameSmall);
  await writeRaw(path.join(root, 'c.bin'), otherSmall);
  await writeRaw(path.join(root, 'd.bin'), Buffer.alloc(10, 0x44)); // 低于 minBytes
  await writeRaw(path.join(root, 'e.bin'), sameLarge);
  await writeRaw(path.join(root, 'f.bin'), sameLarge);

  const result = await findDuplicates({ roots: [root], minBytes: 1000, env });
  assert.deepEqual(result.roots, [path.resolve(root)]);
  assert.equal(result.scannedFiles, 5);
  assert.equal(result.truncated, false);
  assert.equal(result.denied.length, 0);
  assert.equal(result.groups.length, 2);

  const first = result.groups[0];
  assert.equal(first.size, 9000);
  assert.equal(first.wastedBytes, 9000);
  assert.equal(first.files.length, 2);
  assert.equal(typeof first.hash, 'string');
  assert.equal(first.hash.length, 40);

  const second = result.groups[1];
  assert.equal(second.size, 5000);
  assert.equal(second.wastedBytes, 5000);
  assert.deepEqual(second.files.map((file) => path.basename(file.path)).sort(), ['a.bin', 'b.bin']);
  assert.equal(result.totalWastedBytes, 14000);

  const limited = await findDuplicates({ roots: [root], minBytes: 1000, env, limit: 1 });
  assert.equal(limited.groups.length, 1);
  assert.equal(limited.truncated, true);
  assert.equal(limited.totalWastedBytes, 9000);
});

test('spaceMap：深度 2 聚合、字节降序、partial 预算标记', async (t) => {
  const { base, env } = await makeFixture(t);
  const root = path.join(base, 'space');
  await fs.promises.mkdir(root, { recursive: true });
  await writeCandidate(path.join(root, 'A', 'f1'), 100, 10);
  await writeCandidate(path.join(root, 'A', 'f2'), 200, 10);
  await writeCandidate(path.join(root, 'A', 'sub', 'deep.bin'), 400, 10);
  await writeCandidate(path.join(root, 'B', 'f'), 50, 10);
  await writeCandidate(path.join(root, 'root.txt'), 10, 10);

  const result = await spaceMap({ root, maxDepth: 2, env });
  assert.equal(result.partial, false);
  assert.equal(result.entries.length, 3);
  assert.deepEqual(result.entries.map((entry) => entry.name), ['A', 'B', 'root.txt']);
  assert.equal(result.entries[0].bytes, 300);
  assert.equal(result.entries[0].files, 2);
  assert.equal(result.entries[0].depth, 1);
  assert.equal(result.entries[1].bytes, 50);
  assert.equal(result.entries[2].bytes, 10);
  assert.equal(result.totalBytes, 360);

  const deeper = await spaceMap({ root, maxDepth: 3, env });
  assert.equal(deeper.entries.find((entry) => entry.name === 'A').bytes, 700);
  assert.equal(deeper.totalBytes, 760);

  const budgeted = await spaceMap({ root, maxDepth: 2, budgetMs: 0, env });
  assert.equal(budgeted.partial, true);

  const missing = await spaceMap({ root: path.join(base, 'no-such-root'), env });
  assert.equal(missing.partial, true);
  assert.deepEqual(missing.entries, []);
});

test('defaultBigFileRoots：只给存在的用户目录，不返回系统目录', async (t) => {
  const { env } = await makeFixture(t);
  for (const name of ['Downloads', 'Documents', 'Desktop']) {
    await fs.promises.mkdir(path.join(env.USERPROFILE, name), { recursive: true });
  }

  const roots = defaultBigFileRoots(env);
  assert.equal(roots.length, 3, JSON.stringify(roots));
  for (const root of roots) {
    assert.equal(root.toLowerCase().startsWith(env.USERPROFILE.toLowerCase() + '\\'), true, `${root} 应在用户目录下`);
  }
  const names = roots.map((root) => path.basename(root)).sort();
  assert.deepEqual(names, ['Desktop', 'Documents', 'Downloads']);
  // 不存在的 Videos/Pictures 不返回
  assert.ok(!roots.some((root) => /Videos|Pictures$/i.test(root)));
});

test('listVolumes：A:-Z: 枚举，字段形状与 usedPct 一位小数', async () => {
  const volumes = await listVolumes();
  assert.ok(Array.isArray(volumes));
  if (process.platform !== 'win32') {
    assert.equal(volumes.length, 0);
    return;
  }
  assert.ok(volumes.length > 0, 'Windows 上至少应枚举到系统盘');
  for (const volume of volumes) {
    assert.match(volume.mount, /^[A-Z]:$/);
    assert.equal(typeof volume.label, 'string');
    assert.ok(Number.isInteger(volume.totalBytes) && volume.totalBytes > 0);
    assert.ok(Number.isInteger(volume.freeBytes) && volume.freeBytes >= 0);
    assert.ok(volume.usedPct >= 0 && volume.usedPct <= 100);
    assert.equal(Math.round(volume.usedPct * 10) / 10, volume.usedPct, 'usedPct 应为 1 位小数');
  }
});