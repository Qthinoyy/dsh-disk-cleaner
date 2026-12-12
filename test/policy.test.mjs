// test/policy.test.mjs — policy.js 的安全策略单测
// 全部 fixture 建在 os.tmpdir() 下的临时目录，测试结束即删。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  ageDays,
  allowedExtensionsFor,
  assertSafeRoot,
  assessFile,
  isPathInside,
  isProtectedPath,
  isReparsePoint,
  normalizePath,
  sanitizeRoots,
} from '../policy.js';

const DAY_MS = 86400000;

async function makeTmp(t) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dshdc-policy-'));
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
  };
}

function makeCategory(overrides = {}) {
  return {
    id: 'user-temp',
    title: '用户临时文件',
    group: 'temp',
    risk: 'safe',
    action: 'clean',
    minAgeDays: 7,
    roots: [],
    ...overrides,
  };
}

async function writeCandidate(filePath, bytes = 32, daysOld = 30) {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, Buffer.alloc(bytes, 0x61));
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

test('normalizePath：resolve + 去尾分隔符，卷根保留', () => {
  assert.equal(normalizePath(''), '');
  assert.equal(normalizePath(null), '');
  assert.equal(normalizePath('C:\\Temp\\a\\'), 'C:\\Temp\\a');
  assert.equal(normalizePath('C:\\Temp\\\\a\\\\'), 'C:\\Temp\\a');
  assert.equal(normalizePath('C:\\'), 'C:\\');
});

test('isPathInside：大小写不敏感、按路径段、包含相等', () => {
  assert.equal(isPathInside('C:\\Temp', 'C:\\temp\\a\\b.tmp'), true);
  assert.equal(isPathInside('C:\\Temp', 'C:\\TEMP'), true);
  assert.equal(isPathInside('C:\\Temp', 'C:\\TempExtra\\a'), false);
  assert.equal(isPathInside('C:\\Temp\\', 'C:\\Temp\\a'), true);
  assert.equal(isPathInside('C:\\Temp', ''), false);
  assert.equal(isPathInside('C:\\Temp', 'D:\\Temp\\a'), false);
});

test('ageDays 与 isReparsePoint', () => {
  const now = Date.now();
  assert.ok(Math.abs(ageDays(now - 2 * DAY_MS, now) - 2) < 0.001);
  assert.ok(ageDays(now + DAY_MS, now) < 0);
  assert.equal(ageDays(Number.NaN, now), 0);

  assert.equal(isReparsePoint(null), false);
  assert.equal(isReparsePoint({ isSymbolicLink: () => false, isFile: () => true, isDirectory: () => false }), false);
  assert.equal(isReparsePoint({ isSymbolicLink: () => true }), true);
});

test('allowedExtensionsFor：下载安装包类别有白名单，其它类别不限制', () => {
  const exts = allowedExtensionsFor({ id: 'downloads-installers' });
  assert.ok(Array.isArray(exts));
  for (const ext of ['.exe', '.msi', '.msix', '.zip', '.7z', '.rar', '.iso', '.dmg', '.pkg']) {
    assert.ok(exts.includes(ext), `缺少扩展名 ${ext}`);
  }
  assert.equal(allowedExtensionsFor({ id: 'user-temp' }), null);
  assert.equal(allowedExtensionsFor('thumbnails'), null);
});

test('isProtectedPath：DSH_HOME / 用户目录 / 系统目录 / 版本库 / 系统文件', async (t) => {
  const base = await makeTmp(t);
  const env = makeEnv(base);

  const dshHit = isProtectedPath(path.join(env.DSH_HOME, 'sessions', 'a.jsonl'), env, {});
  assert.equal(dshHit.protected, true);
  assert.equal(dshHit.code, 'dsh-home');

  assert.equal(isProtectedPath(env.DSH_HOME, env, {}).protected, true);

  for (const name of ['Documents', 'Desktop', 'Pictures', 'Videos', 'Music']) {
    const hit = isProtectedPath(path.join(env.USERPROFILE, name, 'x.txt'), env, {});
    assert.equal(hit.protected, true, `${name} 应受保护`);
  }
  // allowUserFileDeletion 只对“手动隔离”生效，自动清理仍然拒绝
  assert.equal(isProtectedPath(path.join(env.USERPROFILE, 'Documents', 'x.txt'), env, { allowUserFileDeletion: true }).protected, true);
  assert.equal(
    isProtectedPath(path.join(env.USERPROFILE, 'Documents', 'x.txt'), env, { allowUserFileDeletion: true }, { manual: true }).protected,
    false,
  );
  // 手动模式但没有开关时依然拒绝
  assert.equal(
    isProtectedPath(path.join(env.USERPROFILE, 'Documents', 'x.txt'), env, { allowUserFileDeletion: false }, { manual: true }).protected,
    true,
  );

  assert.equal(isProtectedPath(path.join(env.SystemRoot, 'System32', 'x.dll'), env, {}).protected, true);
  assert.equal(isProtectedPath(path.join(env.SystemRoot, 'WinSxS', 'x'), env, {}).protected, true);
  assert.equal(isProtectedPath(path.join(env.SystemRoot, 'Boot', 'x'), env, {}).protected, true);
  assert.equal(isProtectedPath(path.join(env.SystemRoot, 'Temp', 'x.tmp'), env, {}).protected, false);

  assert.equal(isProtectedPath(path.join(env.SystemDrive, 'Program Files', 'app', 'x.exe'), env, {}).protected, true);
  assert.equal(isProtectedPath(path.join(env.SystemDrive, 'Program Files (x86)', 'app', 'x.exe'), env, {}).protected, true);
  assert.equal(isProtectedPath(path.join(env.PROGRAMDATA, 'Microsoft', 'Windows', 'WER', 'a.wer'), env, {}).protected, false);
  assert.equal(isProtectedPath(path.join(env.PROGRAMDATA, 'SomeVendor', 'a.dat'), env, {}).protected, true);

  assert.equal(isProtectedPath(path.join(env.TEMP, '.git', 'config'), env, {}).protected, true);
  assert.equal(isProtectedPath(path.join(env.TEMP, 'project', '.hg', 'store'), env, {}).protected, true);

  assert.equal(isProtectedPath(path.parse(base).root, env, {}).protected, true);
  assert.equal(isProtectedPath(env.USERPROFILE, env, {}).protected, true);
  assert.equal(isProtectedPath(path.join(env.SystemDrive, 'pagefile.sys'), env, {}).protected, true);
  assert.equal(isProtectedPath(path.join(env.SystemDrive, 'hiberfil.sys'), env, {}).protected, true);

  const extra = path.join(env.TEMP, 'keep-me');
  assert.equal(isProtectedPath(path.join(extra, 'a.bin'), env, { protectedPaths: [extra] }).protected, true);

  assert.equal(isProtectedPath(path.join(env.TEMP, 'plain.tmp'), env, {}).protected, false);
});

test('assessFile：判定顺序与错误码', async (t) => {
  const base = await makeTmp(t);
  const env = makeEnv(base);
  const root = path.join(env.TEMP, 'scan-root');
  await fs.promises.mkdir(root, { recursive: true });
  const category = makeCategory({ roots: [root] });

  const relative = await assessFile('not-absolute.txt', category, { env, config: {} });
  assert.equal(relative.ok, false);
  assert.equal(relative.code, 'relative-path');

  // 注意：path.join 会折叠 ..，这里必须用原始字符串构造带 .. 段的路径
  const dotdot = await assessFile(`${root}\\..\\escape.txt`, category, { env, config: {} });
  assert.equal(dotdot.code, 'bad-path');

  const unc = await assessFile('\\\\server\\share\\x.txt', category, { env, config: {} });
  assert.equal(unc.code, 'bad-path');

  const protectedFile = path.join(env.DSH_HOME, 'sessions', 'old.jsonl');
  await writeCandidate(protectedFile, 10, 30);
  const prot = await assessFile(protectedFile, category, { env, config: {} });
  assert.equal(prot.code, 'protected');
  assert.match(prot.reason, /受保护路径/);

  const outside = path.join(base, 'outside', 'old.tmp');
  await writeCandidate(outside, 10, 30);
  const outsideVerdict = await assessFile(outside, category, { env, config: {} });
  assert.equal(outsideVerdict.code, 'outside-category');

  const missing = path.join(root, 'missing.tmp');
  const missingVerdict = await assessFile(missing, category, { env, config: {} });
  assert.equal(missingVerdict.code, 'stat-failed');

  const directory = path.join(root, 'a-directory');
  await fs.promises.mkdir(directory, { recursive: true });
  const dirVerdict = await assessFile(directory, category, { env, config: {} });
  assert.equal(dirVerdict.code, 'directory');

  const young = path.join(root, 'young.tmp');
  await writeCandidate(young, 50, 1);
  const youngVerdict = await assessFile(young, category, { env, config: {} });
  assert.equal(youngVerdict.code, 'too-young');

  const good = path.join(root, 'good.tmp');
  await writeCandidate(good, 123, 10);
  const goodVerdict = await assessFile(good, category, { env, config: {} });
  assert.equal(goodVerdict.ok, true);
  assert.equal(goodVerdict.size, 123);
  assert.equal(typeof goodVerdict.mtime, 'number');

  // 全局阈值只能调大：minAgeDays 参数小于类别下限时仍按类别下限拒绝
  const youngForced = await assessFile(young, category, { env, config: {}, minAgeDays: 0 });
  assert.equal(youngForced.code, 'too-young');
  // 全局阈值可以调大
  const goodTight = await assessFile(good, category, { env, config: {}, minAgeDays: 60 });
  assert.equal(goodTight.code, 'too-young');
});

test('assessFile：重解析点（junction）拒绝而不是跟随', async (t) => {
  const base = await makeTmp(t);
  const env = makeEnv(base);
  const root = path.join(env.TEMP, 'link-root');
  const target = path.join(base, 'external');
  await fs.promises.mkdir(root, { recursive: true });
  await writeCandidate(path.join(target, 'old.tmp'), 20, 30);

  const link = path.join(root, 'junction');
  const created = await makeJunction(link, target);
  if (!created) {
    t.skip('当前环境无法创建 junction');
    return;
  }
  const stat = await fs.promises.lstat(link);
  assert.equal(isReparsePoint(stat), true);

  const verdict = await assessFile(link, makeCategory({ roots: [root] }), { env, config: {} });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'reparse-point');
});

test('assessFile：manual 手动模式跳过类别归属与年龄，但仍守保护清单', async (t) => {
  const base = await makeTmp(t);
  const env = makeEnv(base);

  const manualFile = path.join(base, 'manual', 'fresh.bin');
  await writeCandidate(manualFile, 10, 1);
  const manualVerdict = await assessFile(manualFile, null, { env, config: {}, manual: true });
  assert.equal(manualVerdict.ok, true);
  assert.equal(manualVerdict.size, 10);
  // 非手动模式且没有类别 roots → 不在白名单
  assert.equal((await assessFile(manualFile, null, { env, config: {} })).code, 'outside-category');

  const docFile = path.join(env.USERPROFILE, 'Documents', 'keep.txt');
  await writeCandidate(docFile, 10, 1);
  assert.equal((await assessFile(docFile, null, { env, config: {}, manual: true })).code, 'protected');
  assert.equal(
    (await assessFile(docFile, null, { env, config: { allowUserFileDeletion: true }, manual: true })).ok,
    true,
  );
  // DSH_HOME 即使手动 + 开关也永不放开
  assert.equal(
    (await assessFile(path.join(env.DSH_HOME, 'x.bin'), null, { env, config: { allowUserFileDeletion: true }, manual: true })).code,
    'protected',
  );
});

test('assertSafeRoot：存在、非重解析点的目录；拒绝卷根/受保护/不存在', async (t) => {
  const base = await makeTmp(t);
  const env = makeEnv(base);
  const goodRoot = path.join(env.TEMP, 'root-ok');
  await fs.promises.mkdir(goodRoot, { recursive: true });

  assert.deepEqual(await assertSafeRoot(goodRoot, null, { env, config: {} }), { ok: true });
  assert.deepEqual(await assertSafeRoot(`${goodRoot}\\`, null, { env, config: {} }), { ok: true });
  // %VAR% 模板也会先展开
  assert.deepEqual(await assertSafeRoot('%TEMP%\\root-ok', null, { env, config: {} }), { ok: true });

  const volumeRoot = path.parse(base).root;
  assert.equal((await assertSafeRoot(volumeRoot, null, { env, config: {} })).ok, false);
  assert.equal((await assertSafeRoot(path.join(env.DSH_HOME, 'x'), null, { env, config: {} })).ok, false);
  assert.equal((await assertSafeRoot(path.join(base, 'no-such-dir'), null, { env, config: {} })).ok, false);

  const fileRoot = path.join(rootFileDir(base), 'file.bin');
  await writeCandidate(fileRoot, 10, 30);
  assert.equal((await assertSafeRoot(fileRoot, null, { env, config: {} })).ok, false);

  const category = makeCategory({ roots: [goodRoot] });
  assert.equal((await assertSafeRoot(path.join(base, 'outside'), category, { env, config: {} })).ok, false);

  const linkDir = path.join(base, 'link-root');
  const created = await makeJunction(linkDir, goodRoot);
  if (created) {
    assert.equal((await assertSafeRoot(linkDir, null, { env, config: {} })).ok, false);
  }
});

function rootFileDir(base) {
  return path.join(base, 'files');
}

test('sanitizeRoots：只留已存在绝对目录，拒绝系统关键目录与卷根', async (t) => {
  const base = await makeTmp(t);
  const env = makeEnv(base);
  const okRoot = path.join(env.TEMP, 'big');
  const userDocs = path.join(env.USERPROFILE, 'Documents');
  const sysRoot = path.join(env.SystemRoot);
  const sys32 = path.join(env.SystemRoot, 'System32');
  for (const dir of [okRoot, userDocs, sysRoot, sys32]) {
    await fs.promises.mkdir(dir, { recursive: true });
  }

  const cleaned = sanitizeRoots(
    [okRoot, `${okRoot}\\`, 'relative-dir', path.parse(base).root, sysRoot, sys32,
      path.join(base, 'missing-dir'), userDocs],
    env,
    {},
  );
  assert.deepEqual(cleaned, [normalizePath(okRoot), normalizePath(userDocs)]);

  // %VAR% 模板先展开再校验
  assert.deepEqual(sanitizeRoots(['%TEMP%\\big'], env, {}), [normalizePath(okRoot)]);
  assert.deepEqual(sanitizeRoots(['%NO_SUCH_VAR%\\x'], env, {}), []);
});

test('sanitizeRoots：跳过 junction', async (t) => {
  const base = await makeTmp(t);
  const env = makeEnv(base);
  const target = path.join(base, 'real-dir');
  const link = path.join(base, 'link-dir');
  await fs.promises.mkdir(target, { recursive: true });
  const created = await makeJunction(link, target);
  if (!created) {
    t.skip('当前环境无法创建 junction');
    return;
  }
  assert.deepEqual(sanitizeRoots([link], env, {}), []);
});