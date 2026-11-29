import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { existsSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { locateRoot, noteforgeArgs, runNoteforge, closeAll, sweepStale, installNoteforgeCli } = require('../desktop/noteforge-cli.cjs');
const { installShutdown } = require('../desktop/shutdown.cjs');

// 假的 NoteForge 目录和 Python：脚本只认 --audio、--out-dir 和 --features-dir，hang 版一直睡着，ok 版写一份结果就退出；启动过会留下 started 标记。
// 传入 script 可以整段替换 echo pid 之后的部分，用来控制输出的分块和退出码。
const shell = body => '#!/bin/sh\nwhile [ $# -gt 0 ]; do case "$1" in --audio) audio="$2"; shift;; --out-dir) out="$2"; shift;; --features-dir) features="$2"; shift;; esac; shift; done\ntouch "$(dirname "$0")/started"\necho "pid=$$ audio=$audio"\n' + body;
const nfDirs = async () => (await readdir(tmpdir())).filter(name => name.startsWith('rpen-nf-')).sort();
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function fixture(context, mode, script) {
  const home = await mkdtemp(join(tmpdir(), 'rpe-nf-fixture-')); context.after(() => closeAll()); context.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'noteforge-infer'); await mkdir(join(root, 'noteforge'), { recursive: true }); await mkdir(join(root, 'models', 'config'), { recursive: true });
  for (const file of ['models/noteforge-r5.pt', 'models/config/r5-inference.json', 'models/mert2-source']) await writeFile(join(root, file), '');
  await writeFile(join(home, 'events.json'), JSON.stringify({ events: [{ onset_us: 1000000, end_us: 1500000, type: 1 }], duration_us: 4000000, mode: 'phira' }));
  const python = join(home, 'python');
  await writeFile(python, shell(script ?? (mode === 'ok' ? 'mkdir -p "$out" && cp "$(dirname "$0")/events.json" "$out/draft-events.json"\n' : 'exec sleep 600\n')));
  await chmod(python, 0o755);
  return { id: 'nf-test', root, python, home, density: 6.5, consensus: 8, device: 'auto', style: {}, timing: [], bytes: Buffer.alloc(100), name: 'chart.wav', started: join(home, 'started'), cacheRoot: join(home, 'noteforge-cache') };
}
// 同一个目录下再放一个正文不同的假 Python：模型和音频都没变，缓存键不变。
async function withScript(payload, body, tag) { const python = join(payload.home, 'python-' + tag); await writeFile(python, shell(body)); await chmod(python, 0o755); return { ...payload, python }; }
// 进度回调里认出子进程 pid 和临时目录。
const trace = begun => { const state = { pid: 0, dir: '' }; state.onProgress = value => { state.pid ||= Number(value.match(/pid=(\d+)/)?.[1]) || 0; state.dir ||= value.match(/audio=(\S+)/)?.[1] || ''; if (state.pid && state.dir) begun.resolve(); }; return state; };
// 进度回调里认出脚本回显的 --features-dir，即本次用的特征目录。
const featureDir = begun => { const state = { dir: '' }; state.onProgress = value => { state.dir ||= value.match(/features=(\S+)/)?.[1] || ''; if (state.dir) begun?.resolve(); }; return state; };
// 往特征目录里写半截特征的脚本正文，after 决定之后怎么收场；full 版写完整特征并产出结果。两版都回显特征目录。
const half = after => 'mkdir -p "$features" && echo half > "$features/features.npz"; echo "features=$features"; ' + after;
const full = 'mkdir -p "$features" && printf full > "$features/features.npz"; mkdir -p "$out" && cp "$(dirname "$0")/events.json" "$out/draft-events.json"; echo "features=$features"\n';
// 所有 IPC handler 和合法来源：按通道名调用。contents.send 收进度（经 IPC 跑生成时主进程要往窗口发）；缓存目录指到临时目录，免得去 require('electron')。
async function cli(context) {
  const home = await mkdtemp(join(tmpdir(), 'rpe-nf-ipc-')); context.after(() => rm(home, { recursive: true, force: true }));
  const handlers = new Map(), frame = { url: 'rpe://app/index.html' }, contents = { mainFrame: frame, send() {} }, event = { sender: contents, senderFrame: frame };
  installNoteforgeCli({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, origin: 'rpe://app', window: () => ({ webContents: contents, isDestroyed: () => false }), cacheRoot: join(home, 'noteforge-cache') });
  return { call: (name, ...args) => handlers.get(name)(event, ...args), handlers, event };
}

// 只给取消 IPC 用的 handler 表和合法来源。
const ipc = () => { const handlers = new Map(), frame = { url: 'rpe://app/index.html' }, contents = { mainFrame: frame }; installNoteforgeCli({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, origin: 'rpe://app', window: () => ({ webContents: contents, isDestroyed: () => false }) }); return { cancel: id => handlers.get('rpen-noteforge-cancel')({ sender: contents, senderFrame: frame }, id) }; };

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
  assert.deepEqual(await cache({ action: 'clear' }, { sender: {}, senderFrame: {} }), { ok: false, message: '请求来源无效', code: 'source-denied' }); assert.ok(existsSync(join(features, 'abc')), '越权调用不删文件');
  // 生成中拒绝清理：Python 正往缓存里写。
  const payload = await fixture(context, 'hang'), begun = deferred(), child = trace(begun);
  const failure = runNoteforge({ ...payload, id: 'nf-cache' }, child.onProgress).catch(error => error);
  await begun.promise; assert.deepEqual(await cache({ action: 'clear' }), { ok: false, message: 'NoteForge 正在生成，结束后再清理缓存', code: 'cache-busy' }); assert.ok(existsSync(join(features, 'abc')));
  await closeAll(); await failure;
  assert.deepEqual(await cache({ action: 'clear' }), { ok: true, bytes: 3072, files: 2 }); assert.equal(existsSync(cacheRoot), false);
  assert.deepEqual(await cache({ action: 'status' }), { ok: true, bytes: 0, files: 0, path: cacheRoot });
  assert.deepEqual(await cache({ action: 'clear' }), { ok: true, bytes: 0, files: 0 }, '没有缓存时清理也成功');
  assert.deepEqual(await cache({ action: 'drop' }), { ok: false, message: '不支持的缓存操作', code: 'cache-unsupported' });
  // 普通清理（真实统计）结束后生成恢复，不会一直被“正在清理”挡住。
  const ok = await fixture(context, 'ok');
  assert.equal((await runNoteforge({ ...ok, id: 'nf-after-clear' }, () => {})).ok, true, '清理结束后生成恢复');
  // preload 桥与主进程的契约：通道名一致，并以 { action } 发送（handler 按对象解构，直接发字符串会拿到 undefined）。
  const preload = await readFile(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');
  assert.match(preload, /ipcRenderer\.invoke\('rpen-noteforge-cache', \{ action \}\)/); assert.ok(handlers.has('rpen-noteforge-cache'));
});

// 带可控统计的缓存 IPC：每次统计占用都卡在测试手里，由测试决定何时结束、报多少占用。大缓存的统计要几秒，这里把这段时间无限拉长。
async function heldCache(context) {
  const home = await mkdtemp(join(tmpdir(), 'rpe-nf-cache-')), measures = [], clears = [];
  // 断言失败时也要把卡住的统计放行、等清理收尾：否则模块级的清理计数回不到 0，后面的用例全被“正在清理”拒掉。
  context.after(async () => { for (const wait of measures) wait.resolve({ bytes: 0, files: 0 }); await Promise.allSettled(clears); });
  context.after(() => rm(home, { recursive: true, force: true }));
  // contents.send：恢复阶段经 IPC 跑一次成功生成，进度回调要往窗口发。
  const cacheRoot = join(home, 'noteforge-cache'), handlers = new Map(), frame = { url: 'rpe://app/index.html' }, contents = { mainFrame: frame, send() {} }, event = { sender: contents, senderFrame: frame };
  installNoteforgeCli({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) }, origin: 'rpe://app', window: () => ({ webContents: contents, isDestroyed: () => false }), cacheRoot, measure: () => { const wait = deferred(); measures.push(wait); return wait.promise; } });
  await mkdir(join(cacheRoot, 'noteforge-features', 'abc'), { recursive: true }); await writeFile(join(cacheRoot, 'noteforge-features', 'abc', 'features.npz'), Buffer.alloc(1024));
  const payload = await fixture(context, 'ok'), before = await nfDirs();
  const cache = request => { const pending = handlers.get('rpen-noteforge-cache')(event, request); if (request?.action === 'clear') clears.push(pending); return pending; };
  return { cacheRoot, payload, measures, before, cache, run: id => handlers.get('rpen-noteforge-run')(event, { ...payload, id }) };
}
const cleaning = { ok: false, message: 'NoteForge 特征缓存正在清理，清理结束后再预览或生成', code: 'cache-cleaning' };

test('NoteForge 清理缓存与生成互斥：统计占用期间起生成直接被拒（带 code、不起 Python、不建临时目录），清理结束后恢复', async context => {
  const { cacheRoot, payload, measures, before, cache, run } = await heldCache(context);
  const clearing = cache({ action: 'clear' });
  assert.equal(measures.length, 1, '清理已进入统计占用');
  // 修复前 cleaningCache 要等统计完才置上：这期间起的生成两道检查都能过，Python 往正在删的缓存目录里写特征。
  assert.deepEqual(await run('nf-during-clear'), cleaning, '经 IPC 的失败带 code，渲染层据此本地化');
  await assert.rejects(runNoteforge({ ...payload, id: 'nf-during-clear-2' }, () => {}), { message: cleaning.message, code: 'cache-cleaning' });
  assert.equal(existsSync(payload.started), false, 'Python 没有被启动'); assert.deepEqual(await nfDirs(), before, '被拒的生成不建临时目录');
  assert.ok(existsSync(cacheRoot), '清理还卡在统计，缓存目录还在');
  measures[0].resolve({ bytes: 1024, files: 1 });
  assert.deepEqual(await clearing, { ok: true, bytes: 1024, files: 1 }); assert.equal(existsSync(cacheRoot), false);
  assert.equal((await run('nf-after-clear')).ok, true, '清理结束后生成恢复');
});

test('NoteForge 两次并发清理：先结束的那次不能提前放行生成，两次都结束后才恢复', async context => {
  const { cacheRoot, payload, measures, before, cache, run } = await heldCache(context);
  const first = cache({ action: 'clear' }), second = cache({ action: 'clear' });
  assert.equal(measures.length, 2, '两次清理都进入统计');
  measures[0].resolve({ bytes: 1024, files: 1 });
  assert.deepEqual(await first, { ok: true, bytes: 1024, files: 1 }, '第一次清理完成'); assert.equal(existsSync(cacheRoot), false);
  // 修复前是布尔标志：第一次的 finally 把它复位，而第二次还在统计，这时起的生成就能过。
  assert.deepEqual(await run('nf-between-clears'), cleaning, '第二次清理还在进行：生成照样被拒');
  assert.equal(existsSync(payload.started), false, 'Python 没有被启动'); assert.deepEqual(await nfDirs(), before, '被拒的生成不建临时目录');
  measures[1].resolve({ bytes: 0, files: 0 });
  assert.deepEqual(await second, { ok: true, bytes: 0, files: 0 }, '目录已被第一次删掉，第二次清理照样成功');
  assert.equal((await run('nf-after-clears')).ok, true, '两次都结束后生成恢复');
});

test('桌面 NoteForge 本次新建的特征目录在没跑成时删掉：Python 非零退出、运行中被取消、closeAll、退出码 0 却没产物', async context => {
  const { cancel } = ipc();
  for (const [index, [script, stop, message]] of [[half('exit 3\n'), null, /退出码 3/], [half('exec sleep 600\n'), 'cancel', /退出码/], [half('exec sleep 600\n'), 'closeAll', /已停止/], [half('exit 0\n'), null, /没有生成 draft-events.json/]].entries()) {
    const payload = await fixture(context, 'fail', script), begun = deferred(), child = featureDir(begun), id = 'nf-fresh-' + index;
    const failure = runNoteforge({ ...payload, id, cacheRoot: payload.cacheRoot }, child.onProgress).catch(error => error);
    // 运行中被中断的两种：等半截文件真的写进特征目录再动手。
    if (stop) { await begun.promise; assert.ok(existsSync(join(child.dir, 'features.npz')), `stop=${stop}`); if (stop === 'cancel') await cancel(id); else await closeAll(); }
    assert.match(String((await failure).message), message, `stop=${stop}`);
    assert.ok(child.dir, '脚本回显过特征目录');
    assert.equal(existsSync(child.dir), false, `stop=${stop}：本次新建的特征目录被删掉`);
  }
});

test('桌面 NoteForge 特征目录在起 Python 前已经存在时，失败也不删：之前完整的缓存原样保留', async context => {
  const { cancel } = ipc(), payload = await fixture(context, 'ok', full), first = featureDir();
  assert.equal((await runNoteforge({ ...payload, id: 'nf-keep-ok', cacheRoot: payload.cacheRoot }, first.onProgress)).ok, true);
  const cached = join(first.dir, 'features.npz'); assert.equal(await readFile(cached, 'utf8'), 'full', '跑成后特征留下');
  for (const [index, [body, stop]] of [['echo "features=$features"; exit 3\n', null], ['echo "features=$features"; exec sleep 600\n', 'cancel'], ['echo "features=$features"; exec sleep 600\n', 'closeAll']].entries()) {
    // 模型和音频都没变，只换一个会失败的脚本：缓存键不变，Python 看到的还是同一个特征目录。
    const begun = deferred(), child = featureDir(begun), id = 'nf-keep-' + index;
    const failure = runNoteforge({ ...await withScript(payload, body, index), id, cacheRoot: payload.cacheRoot }, child.onProgress).catch(error => error);
    if (stop) { await begun.promise; if (stop === 'cancel') await cancel(id); else await closeAll(); }
    assert.ok(String((await failure).message));
    assert.equal(child.dir, first.dir, `stop=${stop}：同一个缓存键`);
    assert.equal(await readFile(cached, 'utf8'), 'full', `stop=${stop}：之前完整的缓存不动`);
  }
});

test('桌面 NoteForge 特征缓存键带模型 size+mtime：模型原地升级后换目录、旧缓存不动；模型不变时键不变', async context => {
  const payload = await fixture(context, 'ok', full);
  const run = async id => { const child = featureDir(); await runNoteforge({ ...payload, id, cacheRoot: payload.cacheRoot }, child.onProgress); return child.dir; };
  const first = await run('nf-key-1');
  assert.equal(await run('nf-key-2'), first, '模型和音频都没变：同一段音频命中同一个目录');
  const model = join(payload.root, 'models', 'noteforge-r5.pt');
  // 模型原地升级：size 不变，只有 mtime 变。
  await utimes(model, new Date(), new Date(Date.now() + 86400_000));
  const second = await run('nf-key-3');
  assert.notEqual(second, first, 'mtime 变了：不再命中旧模型的特征');
  assert.equal(await readFile(join(first, 'features.npz'), 'utf8'), 'full', '旧模型的缓存原样留着');
  await writeFile(model, Buffer.alloc(4096));
  const third = await run('nf-key-4');
  assert.notEqual(third, second, 'size 变了：换目录');
  // mert2-source 是目录时，里面某个文件被覆盖也要换键：目录自身的 mtime 在覆盖时不一定变，所以把目录 mtime 按回去验证。
  const mert = join(payload.root, 'models', 'mert2-source'); await rm(mert); await mkdir(mert); await writeFile(join(mert, 'model.bin'), 'a');
  const fourth = await run('nf-key-5');
  assert.notEqual(fourth, third, 'mert2-source 从文件变成目录');
  const before = await stat(mert); await writeFile(join(mert, 'model.bin'), 'bb'); await utimes(mert, before.atime, before.mtime);
  assert.notEqual(await run('nf-key-6'), fourth, '目录里的文件变了、目录 mtime 没变');
});

// 假的 Electron app：quit 每调用一次记一笔 events，并发一次 before-quit；被 preventDefault 就算这次没退成。
const fakeApp = events => {
  const listeners = new Map();
  return {
    on(name, listener) { listeners.set(name, [...listeners.get(name) ?? [], listener]); },
    emit(name) { for (const listener of listeners.get(name) ?? []) listener(); },
    quit() { events.push('quit'); const event = { prevented: false, preventDefault() { this.prevented = true; } }; for (const listener of listeners.get('before-quit') ?? []) listener(event); return event; },
  };
};
// 等微任务全部跑完。
const settled = () => new Promise(resolve => setImmediate(resolve));

test('桌面 NoteForge 关窗退出：窗口还在时只关窗、不动任务；窗口关掉后等 closeAll 杀掉 Python、删掉临时目录才真正 quit', async context => {
  const payload = await fixture(context, 'hang'), begun = deferred(), child = trace(begun), events = [];
  // cleaned 在任务真正收尾（Python 退出、临时目录删掉）之后才记，用它的先后证明 quit 排在清理完成之后。
  const failure = runNoteforge({ ...payload, id: 'nf-quit' }, child.onProgress).catch(error => error).finally(() => events.push('cleaned'));
  await begun.promise;
  const app = fakeApp(events), win = { gone: false, closed: 0, isDestroyed() { return this.gone; }, close() { this.closed++; } };
  installShutdown({ app, window: () => win, started: () => true, release: () => closeAll() });
  // 用户选了退出：窗口还在，只是关窗，退出被拦下——用户这时还能取消。
  assert.equal(app.quit().prevented, true); assert.equal(win.closed, 1); assert.deepEqual(events, ['quit']);
  assert.ok(existsSync(child.dir), '任务没被动'); assert.doesNotThrow(() => process.kill(child.pid, 0), 'Python 还在跑');
  // 窗口关掉：main.cjs 在 webContents 的 destroyed 上先调一次 closeAll，紧接着 window-all-closed 触发退出。
  win.gone = true; const early = closeAll(); app.emit('window-all-closed');
  assert.deepEqual(events, ['quit', 'quit'], '清理没结束，不再 quit');
  await early; await settled();
  // 修复前 release 里的 closeAll 看到 running 已清空会立刻返回：quit 排到 cleaned 前面，目录留给下次。
  assert.deepEqual(events, ['quit', 'quit', 'cleaned', 'quit'], 'quit 排在 closeAll 完成之后');
  assert.equal(existsSync(child.dir), false, '退出时临时目录已经删掉'); assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' }, '退出时 Python 已经退出');
  assert.equal(app.quit().prevented, false, '已经在退出：之后的 quit 不再拦');
  assert.match(String((await failure).message), /已停止/);
});

test('桌面 NoteForge 连续两次 closeAll：后一次也等前一次杀掉的任务收拾完', async context => {
  const payload = await fixture(context, 'hang'), begun = deferred(), child = trace(begun);
  const failure = runNoteforge({ ...payload, id: 'nf-twice' }, child.onProgress).catch(error => error);
  await begun.promise;
  const first = closeAll(); await closeAll();
  // 修复前第二次看到 running 已清空就立刻返回，而第一次杀掉的 Python 还没退、目录还在。
  assert.equal(existsSync(child.dir), false, '第二次 closeAll 结束时临时目录已经删掉'); assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
  await first; await failure;
});

test('桌面 NoteForge 启动清扫：只删超过时限的 rpen-nf-* 目录，时限内的、别的前缀、同前缀的文件都不碰', async context => {
  const dir = await mkdtemp(join(tmpdir(), 'rpe-nf-sweep-')); context.after(() => rm(dir, { recursive: true, force: true }));
  const hour = 3600_000, now = Date.now();
  const make = async (name, age) => { const path = join(dir, name); await mkdir(path); await writeFile(join(path, 'chart.wav'), 'x'); const at = new Date(now - age); await utimes(path, at, at); return path; };
  const stale = await make('rpen-nf-stale', 2 * hour), fresh = await make('rpen-nf-fresh', hour / 2), other = await make('other-' , 3 * hour), file = join(dir, 'rpen-nf-file');
  await writeFile(file, 'x'); const old = new Date(now - 3 * hour); await utimes(file, old, old);
  assert.deepEqual(await sweepStale({ dir, now, maxAge: hour }), [stale]);
  assert.equal(existsSync(stale), false);
  for (const path of [fresh, other, file]) assert.ok(existsSync(path), path);
  assert.deepEqual(await sweepStale({ dir, now, maxAge: hour }), [], '已经扫过一次：第二次什么都不删');
  assert.deepEqual(await sweepStale({ dir: join(dir, 'missing') }), [], '临时目录本身不存在也不报错');
});

test('桌面 NoteForge 启动清扫不碰正在运行的任务目录：旧目录删掉，正在用的和 Python 都留着', async context => {
  const payload = await fixture(context, 'hang'), begun = deferred(), child = trace(begun);
  const failure = runNoteforge({ ...payload, id: 'nf-sweep-live' }, child.onProgress).catch(error => error);
  await begun.promise;
  // 在真实的 tmpdir() 里照启动时的样子用默认参数扫一遍：放一个上次留下的旧目录，任务目录是刚建的。
  const stale = await mkdtemp(join(tmpdir(), 'rpen-nf-')); context.after(() => rm(stale, { recursive: true, force: true }));
  await writeFile(join(stale, 'chart.wav'), 'x'); const old = new Date(Date.now() - 7 * 3600_000); await utimes(stale, old, old);
  assert.ok((await sweepStale()).includes(stale), '旧目录被扫掉');
  assert.equal(existsSync(stale), false); assert.ok(existsSync(child.dir), '正在用的目录还在'); assert.doesNotThrow(() => process.kill(child.pid, 0), 'Python 没受影响');
  await closeAll(); await failure;
});

test('桌面 NoteForge 启动清扫：一个目录删不掉不耽误其余的', { skip: process.getuid?.() === 0 && 'root 不受权限限制，拦不住 rm' }, async context => {
  const dir = await mkdtemp(join(tmpdir(), 'rpe-nf-sweep-')); context.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.now(), old = new Date(now - 7 * 3600_000), locked = join(dir, 'rpen-nf-locked'), stale = join(dir, 'rpen-nf-stale');
  for (const path of [locked, stale]) { await mkdir(path); await writeFile(join(path, 'chart.wav'), 'x'); await utimes(path, old, old); }
  await chmod(locked, 0o000);
  const errors = [], original = console.error; console.error = error => { errors.push(error); };
  try {
    assert.deepEqual(await sweepStale({ dir, now }), [stale]);
    assert.equal(errors.length, 1); assert.ok(existsSync(locked), '删不掉的原样留着'); assert.equal(existsSync(stale), false);
  } finally { console.error = original; await chmod(locked, 0o755); }
});

test('桌面 NoteForge 经 IPC 回到渲染层的失败一律带稳定 code：参数校验、目录和 Python 路径、来源校验都不再只有一句中文 message', async context => {
  const payload = await fixture(context, 'ok'), { call, handlers } = await cli(context), run = overrides => call('rpen-noteforge-run', { ...payload, ...overrides });
  // 参数校验在建临时目录、起 Python 之前就拒掉。
  const before = await nfDirs(), layout = join(payload.home, 'layout');
  await mkdir(join(layout, 'noteforge'), { recursive: true }); await mkdir(join(layout, 'models', 'config'), { recursive: true });
  for (const file of ['noteforge-r5.pt', 'config/r5-inference.json']) await writeFile(join(layout, 'models', file), '');
  for (const [overrides, message, code] of [
    [{ density: 'x' }, 'NoteForge 密度无效', 'density-invalid'], [{ density: 0 }, 'NoteForge 密度无效', 'density-invalid'],
    [{ consensus: 0 }, 'NoteForge 采样次数无效', 'samples-invalid'], [{ consensus: 1.5 }, 'NoteForge 采样次数无效', 'samples-invalid'],
    [{ bytes: null }, '音频是空的（0 字节），换一个再采音', 'audio-empty'], [{ bytes: new Uint8Array(0) }, '音频是空的（0 字节），换一个再采音', 'audio-empty'], [{ name: 123 }, 'NoteForge 音频文件名无效', 'audio-name-invalid'],
    [{ root: '' }, '先填 NoteForge 目录（noteforge-infer 那一层）', 'root-missing'], [{ root: 'relative/path' }, 'NoteForge 目录必须是绝对路径', 'root-not-absolute'],
    [{ root: payload.home }, '这个目录里没有 noteforge/ 和 models/', 'root-layout'], [{ root: layout }, '这个目录缺少 NoteForge 模型或配套文件', 'root-models'],
    [{ python: '' }, 'Python 路径无效', 'python-invalid'],
  ]) assert.deepEqual(await run(overrides), { ok: false, message, code }, JSON.stringify(overrides));
  // 占比校验在建临时目录之后、起 Python 之前：目录随即清掉，Python 没被启动。
  assert.deepEqual(await run({ style: { hold: 2 } }), { ok: false, message: 'NoteForge 键型占比无效', code: 'ratio-invalid' });
  assert.equal(existsSync(payload.started), false); assert.deepEqual(await nfDirs(), before);
  // 来源校验失败（所有通道同一种结果）同样带 code。
  for (const name of ['rpen-noteforge-run', 'rpen-noteforge-probe', 'rpen-noteforge-cache', 'rpen-noteforge-locate']) {
    assert.deepEqual(await handlers.get(name)({ sender: {}, senderFrame: {} }, {}), { ok: false, message: '请求来源无效', code: 'source-denied' }, name);
  }
});

test('桌面 NoteForge Python 起不来、非零退出、没产出音符：失败带 code，系统错误、stderr 最后一行和退出码放进 detail', async context => {
  const payload = await fixture(context, 'ok'), { call } = await cli(context), run = overrides => call('rpen-noteforge-run', overrides);
  // 起不来：spawn 的系统错误（ENOENT 之类，操作系统给的原文）进 detail，渲染层按语言把它嵌进文案。
  const missing = await run({ ...payload, python: join(payload.home, 'no-such-python') });
  assert.equal(missing.code, 'python-start-failed'); assert.match(missing.message, /^起不来 Python：/);
  assert.ok(missing.detail.length > 0); assert.equal(missing.message, '起不来 Python：' + missing.detail);
  // 非零退出且有 stderr：message 是最后一行，detail 里退出码和这一行都有。
  const boom = await run(await withScript(payload, 'printf "warn\\nboom: model missing\\n" >&2; exit 3\n', 'boom'));
  assert.deepEqual(boom, { ok: false, message: 'boom: model missing', code: 'noteforge-failed', detail: { exit: 3, stderr: 'boom: model missing' } });
  // 非零退出但没有 stderr：只剩退出码。
  assert.deepEqual(await run(await withScript(payload, 'exit 3\n', 'silent')), { ok: false, message: 'NoteForge 退出码 3', code: 'noteforge-failed', detail: { exit: 3, stderr: null } });
  // 退出码 0 但一个音符都没有。
  await writeFile(join(payload.home, 'events.json'), JSON.stringify({ events: [], duration_us: 4000000, mode: 'phira' }));
  assert.deepEqual(await run(await withScript(payload, 'mkdir -p "$out" && cp "$(dirname "$0")/events.json" "$out/draft-events.json"\n', 'empty')), { ok: false, message: 'NoteForge 没有产出音符', code: 'no-notes' });
});

test('桌面 NoteForge 环境检测的失败带 code：Python 起不来带系统错误，依赖不完整带 stderr 最后一行（没有 stderr 时为空串）', async context => {
  const payload = await fixture(context, 'ok'), { call } = await cli(context), probe = python => call('rpen-noteforge-probe', { root: payload.root, python });
  const missing = await probe(join(payload.home, 'no-such-python'));
  assert.equal(missing.code, 'python-start-failed'); assert.equal(missing.message, '起不来 Python：' + missing.detail); assert.ok(missing.detail.length > 0);
  const deps = 'ModuleNotFoundError: No module named "torch"';
  assert.deepEqual(await probe((await withScript(payload, `printf "%s\\n" '${deps}' >&2; exit 1\n`, 'deps')).python), { ok: false, message: deps, code: 'python-deps-missing', detail: deps });
  assert.deepEqual(await probe((await withScript(payload, 'exit 1\n', 'quiet')).python), { ok: false, message: 'Python 依赖不完整', code: 'python-deps-missing', detail: '' });
  assert.deepEqual(await probe(''), { ok: false, message: 'Python 路径无效', code: 'python-invalid' });
  const fine = (await withScript(payload, 'exit 0\n', 'fine')).python;
  assert.deepEqual(await probe(fine), { ok: true, pythonPath: fine, root: payload.root }, '退出码 0：检测通过');
  // 检测挂在半路时 closeAll 也要把它杀掉：不留孤儿 Python，检测调用立刻以失败返回。
  const hanging = (await withScript(payload, 'exec sleep 600\n', 'hang')).python;
  const pending = probe(hanging);
  await new Promise(resolve => setTimeout(resolve, 200));
  await closeAll();
  const killed = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('timeout'), 5000))]);
  assert.notEqual(killed, 'timeout', 'closeAll 后挂着的检测应立即结束');
  assert.equal(killed.ok, false, '被杀掉的检测要返回失败而不是成功');
});

test('桌面 NoteForge 退出码 0 却没有产物、或产物不是合法 JSON：报可识别的失败并带诊断细节，不把 ENOENT、SyntaxError 的原文抛给界面；临时目录照常删掉', async context => {
  const payload = await fixture(context, 'ok'), { call } = await cli(context), before = await nfDirs();
  const run = async (script, tag) => call('rpen-noteforge-run', await withScript(payload, script, tag));
  const noOutput = 'NoteForge 没有产出结果：Python 正常退出，但没有生成 draft-events.json';
  // 修复前这里是 readFile 的 "ENOENT: no such file or directory, open '…/out/draft-events.json'"，IPC 还把它当成 code: 'ENOENT'。
  assert.deepEqual(await run('exit 0\n', 'nothing'), { ok: false, message: noOutput, code: 'no-output', detail: { file: 'draft-events.json', produced: [] } });
  // 写了别的文件：输出目录里实际有什么留在错误里——临时目录随后就删，这是唯一能留下的线索。
  assert.deepEqual(await run('mkdir -p "$out" && touch "$out/events.npy" "$out/notes.json"\n', 'other'), { ok: false, message: noOutput + '（输出目录里只有 events.npy, notes.json）', code: 'no-output', detail: { file: 'draft-events.json', produced: ['events.npy', 'notes.json'] } });
  // 产物不是合法 JSON（比如写进了一段 HTML）：带上解析错误和文件开头，而不是光秃秃的 SyntaxError；解析器带换行的原因压成一行。
  const broken = await run('mkdir -p "$out" && printf "<html>oops\\n" > "$out/draft-events.json"\n', 'html');
  assert.equal(broken.code, 'bad-output'); assert.ok(broken.message.startsWith('NoteForge 产出的结果不是合法 JSON，无法解析（') && broken.message.endsWith('）。文件开头：<html>oops'), broken.message);
  assert.equal(broken.message.includes('\n'), false, '提示是单行'); assert.match(broken.detail.reason, /not valid JSON|Unexpected token/, '解析器给的原因留在 detail 里'); assert.equal(broken.detail.bytes, '<html>oops\n'.length); assert.equal(broken.detail.head, '<html>oops');
  // 合法 JSON 但顶层不是对象：修复前是 "Cannot read properties of null (reading 'events')" 这样的 TypeError。
  const nulls = await run('mkdir -p "$out" && printf "null" > "$out/draft-events.json"\n', 'null');
  assert.equal(nulls.code, 'bad-output'); assert.match(nulls.message, /（顶层不是 JSON 对象）。文件开头：null$/);
  assert.deepEqual(await nfDirs(), before, '临时目录照常删掉');
});

test('桌面 NoteForge 主进程的失败 code 和渲染层的文案表一致：主进程新增 code 没补文案、或文案表多出没用的 code，都在这里报出来', async () => {
  const source = await readFile(new URL('../desktop/noteforge-cli.cjs', import.meta.url), 'utf8');
  const produced = [...new Set([...source.matchAll(/fail\('([a-z-]+)'|code: '([a-z-]+)'/g)].map(match => match[1] ?? match[2]))].sort();
  const { CLI_FAILURES } = await import('../src/platform/noteforge.mjs');
  assert.deepEqual(produced, Object.keys(CLI_FAILURES).sort());
});

test('桌面 NoteForge 退出与清扫在 main.cjs 里的接线：closeAll 进退出的收尾，窗口 destroyed 也接上，启动时清扫，不再有没人等的 before-quit 清理', async () => {
  // main.cjs 一加载就要 Electron，只能按源码核对接线；顺序本身由上面的关窗用例和 shutdown.test.mjs 覆盖。
  const main = await readFile(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
  assert.match(main, /Promise\.all\(\[native\.close\(\), largePreview\?\.close\(\), noteforgeCli\.closeAll\(\)\]\)/);
  assert.match(main, /webContents\.on\('destroyed', \(\) => noteforgeCli\.closeAll\(\)\)/);
  assert.match(main, /await noteforgeCli\.sweepStale\(\)/);
  assert.doesNotMatch(main, /app\.on\('before-quit', \(\) => noteforgeCli\.closeAll\(\)\)/);
});
