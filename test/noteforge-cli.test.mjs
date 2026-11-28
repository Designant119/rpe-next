import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { locateRoot, noteforgeArgs, runNoteforge, closeAll, installNoteforgeCli } = require('../desktop/noteforge-cli.cjs');

// 假的 NoteForge 目录和 Python：脚本只认 --audio 和 --out-dir，hang 版一直睡着，ok 版写一份结果就退出；启动过会留下 started 标记。
// 传入 script 可以整段替换 echo pid 之后的部分，用来控制输出的分块和退出码。
const nfDirs = async () => (await readdir(tmpdir())).filter(name => name.startsWith('rpen-nf-')).sort();
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function fixture(context, mode, script) {
  const home = await mkdtemp(join(tmpdir(), 'rpe-nf-fixture-')); context.after(() => closeAll()); context.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'noteforge-infer'); await mkdir(join(root, 'noteforge'), { recursive: true }); await mkdir(join(root, 'models', 'config'), { recursive: true });
  for (const file of ['models/noteforge-r5.pt', 'models/config/r5-inference.json', 'models/mert2-source']) await writeFile(join(root, file), '');
  await writeFile(join(home, 'events.json'), JSON.stringify({ events: [{ onset_us: 1000000, end_us: 1500000, type: 1 }], duration_us: 4000000, mode: 'phira' }));
  const python = join(home, 'python');
  await writeFile(python, '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in --audio) audio="$2"; shift;; --out-dir) out="$2"; shift;; esac; shift; done\ntouch "$(dirname "$0")/started"\necho "pid=$$ audio=$audio"\n'
    + (script ?? (mode === 'ok' ? 'mkdir -p "$out" && cp "$(dirname "$0")/events.json" "$out/draft-events.json"\n' : 'exec sleep 600\n')));
  await chmod(python, 0o755);
  return { id: 'nf-test', root, python, density: 6.5, consensus: 8, device: 'auto', style: {}, timing: [], bytes: Buffer.alloc(100), name: 'chart.wav', started: join(home, 'started') };
}
// 进度回调里认出子进程 pid 和临时目录。
const trace = begun => { const state = { pid: 0, dir: '' }; state.onProgress = value => { state.pid ||= Number(value.match(/pid=(\d+)/)?.[1]) || 0; state.dir ||= value.match(/audio=(\S+)/)?.[1] || ''; if (state.pid && state.dir) begun.resolve(); }; return state; };

const base = {
  audio: '/tmp/a.wav',
  root: '/opt/noteforge-infer',
  density: 6.5,
  consensus: 8,
  device: 'auto',
  featuresDir: '/tmp/features',
  outDir: '/tmp/out',
};

test('桌面 NoteForge 纯密度不带占比时仍走 --density，auto 不传非法 device', () => {
  const args = noteforgeArgs(base);
  assert.ok(args.includes('--density'));
  assert.ok(!args.includes('--density-curve'));
  assert.ok(!args.includes('--device'));
});

test('桌面 NoteForge 带 Hold/Flick/Drag 占比时走密度曲线和风格带，Tap 不发送', () => {
  const args = noteforgeArgs({ ...base, style: { hold: .2, flick: .1, drag: .2 }, curvePath: '/tmp/curve.json', timingPath: '/tmp/timing.json' });
  assert.ok(!args.includes('--density'), 'style 路径不应再传 --density');
  assert.equal(args[args.indexOf('--density-curve') + 1], '/tmp/curve.json');
  assert.ok(args.includes('--kind-as-band'));
  assert.equal(args[args.indexOf('--hold-ratio') + 1], '0.2');
  assert.equal(args[args.indexOf('--flick-ratio') + 1], '0.1');
  assert.equal(args[args.indexOf('--drag-ratio') + 1], '0.2');
  assert.equal(args[args.indexOf('--timing-segments') + 1], '/tmp/timing.json');
  assert.ok(!args.includes('--tap-ratio'));
});

test('桌面 NoteForge closeAll 杀掉运行中的 Python，挂起的调用立即失败，临时目录随之删除', async context => {
  const payload = await fixture(context, 'hang'), begun = deferred(), child = trace(begun);
  const failure = runNoteforge({ ...payload, id: 'nf-close' }, child.onProgress).catch(error => error);
  await begun.promise; assert.ok(existsSync(child.dir));
  await closeAll();
  assert.match(String((await failure).message), /已停止/);
  assert.equal(existsSync(child.dir), false);
  assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
});

test('桌面 NoteForge 子进程还没起就 closeAll：之后不再启动 Python，建好的临时目录也会删掉', async context => {
  const payload = await fixture(context, 'hang'), before = await nfDirs();
  const failure = runNoteforge({ ...payload, id: 'nf-early' }, () => {}).catch(error => error);
  await closeAll();
  assert.match(String((await failure).message), /已停止/);
  assert.equal(existsSync(payload.started), false);
  assert.deepEqual(await nfDirs(), before);
});

test('桌面 NoteForge 正常跑完返回音符并删除临时目录，之后再 closeAll 不会卡住', async context => {
  const payload = await fixture(context, 'ok'), begun = deferred(), child = trace(begun);
  const result = await runNoteforge({ ...payload, id: 'nf-ok' }, child.onProgress);
  assert.deepEqual(result, { ok: true, notes: [{ time_ms: 1000, end_ms: 1500, type: 1 }], duration: 4000, mode: 'phira' });
  assert.ok(child.dir); assert.equal(existsSync(child.dir), false);
  await closeAll();
});

test('桌面 NoteForge 取消 IPC 仍按会话 id 杀掉运行中的 Python', async context => {
  const payload = await fixture(context, 'hang'), handlers = new Map(), frame = { url: 'rpe://app/index.html' }, contents = { mainFrame: frame }, event = { sender: contents, senderFrame: frame };
  installNoteforgeCli({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, origin: 'rpe://app', window: () => ({ webContents: contents, isDestroyed: () => false }) });
  const begun = deferred(), child = trace(begun), cancel = () => handlers.get('rpen-noteforge-cancel')(event, 'nf-cancel');
  const failure = runNoteforge({ ...payload, id: 'nf-cancel' }, child.onProgress).catch(error => error);
  await begun.promise; assert.deepEqual(await cancel(), { ok: true });
  assert.match(String((await failure).message), /退出码/);
  assert.equal(existsSync(child.dir), false);
  assert.deepEqual(await cancel(), { ok: false });
});

test('桌面 NoteForge 子进程还没起时取消 IPC：记下停止标记，之后不再启动 Python，临时目录也删掉', async context => {
  const payload = await fixture(context, 'hang'), handlers = new Map(), frame = { url: 'rpe://app/index.html' }, contents = { mainFrame: frame }, event = { sender: contents, senderFrame: frame }, before = await nfDirs();
  installNoteforgeCli({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, origin: 'rpe://app', window: () => ({ webContents: contents, isDestroyed: () => false }) });
  // runNoteforge 同步登记任务后在 mkdtemp 处让出；这时取消没有子进程可杀，只能靠停止标记拦住后面的 spawn。
  const failure = runNoteforge({ ...payload, id: 'nf-early-cancel' }, () => {}).catch(error => error);
  assert.deepEqual(await handlers.get('rpen-noteforge-cancel')(event, 'nf-early-cancel'), { ok: true });
  assert.match(String((await failure).message), /已停止/);
  assert.equal(existsSync(payload.started), false);
  assert.deepEqual(await nfDirs(), before);
});

test('桌面 NoteForge stdout 按行回调：被 chunk 切开的一行只回调一次，一次到达的多行逐行回调，退出时补发没换行的尾巴', async context => {
  const payload = await fixture(context, 'ok', 'printf "load"; sleep 0.2; printf "ing model\\n"; sleep 0.2; printf "step 1\\nstep 2\\r\\n\\n"; sleep 0.2; printf "no trailing newline"; mkdir -p "$out" && cp "$(dirname "$0")/events.json" "$out/draft-events.json"\n');
  const values = [];
  const result = await runNoteforge({ ...payload, id: 'nf-lines' }, value => { values.push(value); });
  assert.equal(result.ok, true);
  assert.match(values[0], /^pid=\d+ audio=\S+$/);
  assert.deepEqual(values.slice(1), ['loading model', 'step 1', 'step 2', 'no trailing newline']);
});

test('桌面 NoteForge stderr 只留最后 4000 字符：超长的一行截尾巴，多行时报错仍取最后一行', async context => {
  // 一行 1000 个 H 接 5000 个 x、不带换行：留尾部就是恰好 4000 个 x，留头部会以 H 开头，不限长则是 6000。
  const long = await fixture(context, 'fail', 'printf "H%s" "$(head -c 5000 /dev/zero | tr "\\0" x)" >&2; exit 3\n');
  const failure = await runNoteforge({ ...long, id: 'nf-stderr-long' }, () => {}).catch(error => error);
  assert.equal(failure.message.length, 4000); assert.match(failure.message, /^x+$/);
  const lines = await fixture(context, 'fail', 'printf "warn %s\\n" "$(head -c 9000 /dev/zero | tr "\\0" x)" >&2; printf "boom: model missing\\n" >&2; exit 3\n');
  assert.equal(String((await runNoteforge({ ...lines, id: 'nf-stderr-lines' }, () => {}).catch(error => error)).message), 'boom: model missing');
});

test('桌面 NoteForge 音频名不是字符串：建临时目录之前就报清楚的错，不留目录，也不启动 Python', async context => {
  const payload = await fixture(context, 'hang'), before = await nfDirs();
  for (const name of [123, {}, true, []]) {
    const failure = await runNoteforge({ ...payload, id: 'nf-name', name }, () => {}).catch(error => error);
    assert.match(String(failure.message), /音频文件名/, `name=${JSON.stringify(name)}`);
  }
  assert.deepEqual(await nfDirs(), before);
  assert.equal(existsSync(payload.started), false);
});

test('桌面 NoteForge 自动定位复用目录校验：缺模型文件的目录不返回，跳过往下找完整的', async context => {
  const home = await mkdtemp(join(tmpdir(), 'rpe-nf-home-')); context.after(() => rm(home, { recursive: true, force: true }));
  const files = ['models/noteforge-r5.pt', 'models/config/r5-inference.json', 'models/mert2-source'];
  const complete = async root => { await mkdir(join(root, 'noteforge'), { recursive: true }); for (const file of files) { await mkdir(dirname(join(root, file)), { recursive: true }); await writeFile(join(root, file), ''); } };
  const first = join(home, 'noteforge', 'noteforge-infer'), second = join(home, 'noteforge-infer');
  assert.equal(locateRoot(home), null, '什么都没有时返回 null');
  await mkdir(join(first, 'noteforge'), { recursive: true }); await mkdir(join(first, 'models'), { recursive: true });
  assert.equal(locateRoot(home), null, '只有 noteforge/ 和 models/ 目录、缺模型文件：不返回');
  await complete(second);
  assert.equal(locateRoot(home), second, '不完整的靠前候选跳过，返回后面完整的');
  await complete(first);
  assert.equal(locateRoot(home), first, '都完整时按候选顺序返回');
  for (const file of files) {
    await rm(join(first, file)); assert.equal(locateRoot(home), second, `缺 ${file} 的目录不返回`); await writeFile(join(first, file), '');
  }
});

test('NoteForge 特征缓存 IPC：统计占用与文件数，整目录清理后归零；生成中拒绝清理；只接受当前窗口主框架', async context => {
  const home = await mkdtemp(join(tmpdir(), 'rpe-nf-cache-')); context.after(() => rm(home, { recursive: true, force: true }));
  const cacheRoot = join(home, 'noteforge-cache'), handlers = new Map(), frame = { url: 'rpe://app/index.html' }, contents = { mainFrame: frame }, event = { sender: contents, senderFrame: frame };
  installNoteforgeCli({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, origin: 'rpe://app', window: () => ({ webContents: contents, isDestroyed: () => false }), cacheRoot });
  const cache = (request, sender = event) => handlers.get('rpen-noteforge-cache')(sender, request);
  assert.deepEqual(await cache({ action: 'status' }), { ok: true, bytes: 0, files: 0, path: cacheRoot }, '目录还不存在时占用为 0');
  const features = join(cacheRoot, 'noteforge-features');
  await mkdir(join(features, 'abc'), { recursive: true }); await writeFile(join(features, 'abc', 'features.npz'), Buffer.alloc(2048, 1)); await mkdir(join(features, 'def')); await writeFile(join(features, 'def', 'features.npz'), Buffer.alloc(1024, 2));
  assert.deepEqual(await cache({ action: 'status' }), { ok: true, bytes: 3072, files: 2, path: cacheRoot });
  assert.deepEqual(await cache({ action: 'clear' }, { sender: {}, senderFrame: {} }), { ok: false, message: '请求来源无效' }); assert.ok(existsSync(join(features, 'abc')), '越权调用不删文件');
  // 生成中拒绝清理：Python 正往缓存里写。
  const payload = await fixture(context, 'hang'), begun = deferred(), child = trace(begun);
  const failure = runNoteforge({ ...payload, id: 'nf-cache' }, child.onProgress).catch(error => error);
  await begun.promise; assert.deepEqual(await cache({ action: 'clear' }), { ok: false, message: 'NoteForge 正在生成，结束后再清理缓存' }); assert.ok(existsSync(join(features, 'abc')));
  await closeAll(); await failure;
  assert.deepEqual(await cache({ action: 'clear' }), { ok: true, bytes: 3072, files: 2 }); assert.equal(existsSync(cacheRoot), false);
  assert.deepEqual(await cache({ action: 'status' }), { ok: true, bytes: 0, files: 0, path: cacheRoot });
  assert.deepEqual(await cache({ action: 'clear' }), { ok: true, bytes: 0, files: 0 }, '没有缓存时清理也成功');
  assert.deepEqual(await cache({ action: 'drop' }), { ok: false, message: '不支持的缓存操作' });
  // preload 桥与主进程的契约：通道名一致，并以 { action } 发送（handler 按对象解构，直接发字符串会拿到 undefined）。
  const preload = await readFile(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');
  assert.match(preload, /ipcRenderer\.invoke\('rpen-noteforge-cache', \{ action \}\)/); assert.ok(handlers.has('rpen-noteforge-cache'));
});
