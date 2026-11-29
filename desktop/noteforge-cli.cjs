// 桌面版 NoteForge：像 mapper 那样按次起 Python 子进程，跑完就退，不常驻。
const { spawn } = require('node:child_process');
const { mkdtemp, writeFile, readFile, rm, readdir, lstat, stat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, isAbsolute } = require('node:path');
const { homedir } = require('node:os');
const { createHash } = require('node:crypto');
const { existsSync } = require('node:fs');

const running = new Map();
const MAX_AUDIO = 256 * 1024 * 1024, MAX_STDERR = 4000;
// 主进程没有渲染层的 i18n：会到达渲染层的失败一律带稳定 code，渲染层按 code 换成当前语言的文案（src/platform/noteforge.mjs 的 CLI_FAILURES）。
// detail 是 Python、系统给出的原文（stderr 最后一行、spawn 的系统错误）；message 是中文回退，留给日志和不认识 code 的旧渲染层。
const fail = (code, message, detail) => Object.assign(Error(message), { code, ...(detail === undefined ? {} : { detail }) });
const stopped = () => fail('stopped', 'NoteForge 已停止');
// IPC 把抛出的失败带回渲染层：有 code / detail 才带上（文件系统错误的 code 是 ENOENT 这类，渲染层不认识，照旧透出 message）。
const failure = error => ({ ok: false, message: String(error?.message ?? error), ...(error?.code ? { code: error.code } : {}), ...(error?.detail === undefined ? {} : { detail: error.detail }) });
const denied = () => ({ ok: false, message: '请求来源无效', code: 'source-denied' });
// 每次生成的临时目录都建在这个前缀下，启动清扫按它认。
const TEMP_PREFIX = 'rpen-nf-';
// 启动清扫只删这么久没动过的 rpen-nf-* 目录。清扫在窗口建起来、起任何任务之前跑完，一次生成也就跑几分钟，
// 时间窗口足以避开正在用的目录。不用 PID 标记：PID 会被复用，老版本留下的目录也没有标记。
const STALE_AFTER = 6 * 60 * 60 * 1000;
// 进行中的清理数：并发的两次清理里先结束的那个不能提前复位，所以用计数不用布尔。
let cleaningCache = 0;

// 特征缓存（noteforge-cache/noteforge-features/<音频哈希+模型身份>）只增不减：按文件累加占用，符号链接不计。
async function measureCache(root) {
  let bytes = 0, files = 0;
  const walk = async path => {
    let info; try { info = await lstat(path); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (info.isDirectory()) { for (const name of await readdir(path)) await walk(join(path, name)); }
    else if (info.isFile()) { bytes += info.size; files++; }
  };
  await walk(root); return { bytes, files, path: root };
}

function checkRoot(root) {
  if (typeof root !== 'string' || !root || root.length > 400) throw fail('root-missing', '先填 NoteForge 目录（noteforge-infer 那一层）');
  if (!isAbsolute(root)) throw fail('root-not-absolute', 'NoteForge 目录必须是绝对路径');
  if (!existsSync(join(root, 'noteforge')) || !existsSync(join(root, 'models'))) throw fail('root-layout', '这个目录里没有 noteforge/ 和 models/');
  if (!existsSync(join(root, 'models', 'noteforge-r5.pt')) || !existsSync(join(root, 'models', 'config', 'r5-inference.json')) || !existsSync(join(root, 'models', 'mert2-source'))) throw fail('root-models', '这个目录缺少 NoteForge 模型或配套文件');
}

function checkPaths(root, python) {
  checkRoot(root);
  if (typeof python !== 'string' || !python || python.length > 400) throw fail('python-invalid', 'Python 路径无效');
}

// 特征由传给 Python 的三样模型文件决定：按相对路径记每个文件的 size+mtime 进缓存键，模型原地升级后同一段音频不再命中旧特征。
// mert2-source 可能是目录：逐个文件记，目录自身的 mtime 在里面某个文件被覆盖时并不变。
async function modelIdentity(root) {
  const parts = [];
  const walk = async rel => {
    const info = await stat(join(root, rel));
    if (info.isDirectory()) { for (const name of (await readdir(join(root, rel))).sort()) await walk(rel + '/' + name); }
    else parts.push(rel + ':' + info.size + ':' + Math.floor(info.mtimeMs));
  };
  for (const rel of ['models/noteforge-r5.pt', 'models/config/r5-inference.json', 'models/mert2-source']) await walk(rel);
  return parts.join('\n');
}

// stderr 最后一行：Python 自己的报错（traceback 的结尾、ModuleNotFoundError 之类），没有就返回空串。
const lastLine = stderr => stderr.trim().split('\n').slice(-1)[0];
// 环境检测的子进程也要能杀：它最长挂 90 秒，刷新或退出时不能留个孤儿 Python 在那跑。
let probeJob = null;
function probePython(root, python) {
  return new Promise((resolve, reject) => {
    const child = probeJob = spawn(python, ['-c', 'import torch, transformers, numpy, safetensors, yaml'], { cwd: root, windowsHide: true });
    let stderr = '';
    const done = () => { if (probeJob === child) probeJob = null; };
    const timer = setTimeout(() => { child.kill(); done(); reject(fail('probe-timeout', 'Python 环境检测超时')); }, 90000);
    // 检测失败时 stderr 可能刷个没完，只留尾部一段，和生成路径一个上限。
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-MAX_STDERR); });
    child.on('error', error => { clearTimeout(timer); done(); reject(fail('python-start-failed', '起不来 Python：' + error.message, error.message)); });
    child.on('close', code => { clearTimeout(timer); done(); if (code === 0) return resolve(); const line = lastLine(stderr); reject(fail('python-deps-missing', line || 'Python 依赖不完整', line)); });
  });
}

function noteforgeArgs({ audio, root, density, consensus, device, style, curvePath, timingPath, featuresDir, outDir }) {
  const args = ['-m', 'noteforge.scripts.draft_song', '--audio', audio, '--mode', 'phira',
    '--model', join(root, 'models', 'noteforge-r5.pt'),
    '--plan', join(root, 'models', 'config', 'r5-inference.json'),
    '--mert-source', join(root, 'models', 'mert2-source'),
    '--features-dir', featuresDir, '--out-dir', outDir,
    '--consensus', String(consensus)];
  if (style && Object.keys(style).length) {
    args.push('--density-curve', curvePath);
    if (style.flick != null || style.drag != null) args.push('--kind-as-band');
    if (style.hold != null) args.push('--hold-ratio', String(style.hold));
    if (style.flick != null) args.push('--flick-ratio', String(style.flick));
    if (style.drag != null) args.push('--drag-ratio', String(style.drag));
  } else args.push('--density', String(density));
  if (timingPath) args.push('--timing-segments', timingPath);
  if (device === 'cpu' || device === 'cuda' || device === 'mps') args.push('--device', device);
  return args;
}

async function runNoteforge(payload, onProgress = () => {}) {
  const { root, python, density, consensus, device, style, timing, bytes, name, cacheRoot } = payload;
  checkPaths(root, python);
  // 清理缓存的 rm 进行到一半时不能再起新任务：Python 会往正在删除的目录里写特征。带 code，渲染层据此本地化。
  if (cleaningCache) throw fail('cache-cleaning', 'NoteForge 特征缓存正在清理，清理结束后再预览或生成');
  // 空音频和过大音频分开报：0 字节不是“太大”，说清楚让用户换文件，别让它进 Python。
  if (!bytes || !bytes.byteLength) throw fail('audio-empty', '音频是空的（0 字节），换一个再采音');
  if (bytes.byteLength > MAX_AUDIO) throw fail('audio-too-large', '音频过大');
  const densityValue = Number(density), consensusValue = Number(consensus);
  if (!Number.isFinite(densityValue) || densityValue < .1 || densityValue > 60) throw fail('density-invalid', 'NoteForge 密度无效');
  if (!Number.isInteger(consensusValue) || consensusValue < 1 || consensusValue > 16) throw fail('samples-invalid', 'NoteForge 采样次数无效');
  // 音频名会在建临时目录之后才用来拼路径：类型不对要在 mkdtemp 之前就拒掉，别先建了目录再靠 finally 收拾。
  if (name != null && typeof name !== 'string') throw fail('audio-name-invalid', 'NoteForge 音频文件名无效');
  // 先登记再建目录，closeAll() 才拦得住还没起子进程的任务；done 在临时目录删掉之后才结束。
  const job = { dir: null, child: null, reject: null, stopped: false }, key = payload.id || 'nf' + Math.random().toString(16).slice(2);
  job.exited = new Promise(resolve => { job.exit = resolve; }); job.done = new Promise(resolve => { job.finish = resolve; });
  running.set(key, job);
  // fresh：这份特征的目录在 spawn 前还不存在（本次新建）；ok：子进程到读产物整条流程都走完。finally 靠这两个标记决定删不删它。
  let features = null, fresh = false, ok = false;
  try {
    const dir = job.dir = await mkdtemp(join(tmpdir(), TEMP_PREFIX)), audio = join(dir, (name || 'chart.wav').replace(/[^\w.-]/g, '_'));
    const sha = createHash('sha256').update(Buffer.from(bytes)).digest('hex');
    // 缓存键 = 音频哈希 + 模型身份，仍是 noteforge-features 下紧挨着的一层目录。
    features = join(cacheRoot || dir, 'noteforge-features', createHash('sha256').update(sha + '\n' + await modelIdentity(root)).digest('hex'));
    const out = join(dir, 'out');
    await writeFile(audio, Buffer.from(bytes));
    const wanted = {};
    for (const name of ['hold', 'flick', 'drag']) if (style && style[name] != null) { const value = Number(style[name]); if (!Number.isFinite(value) || value < 0 || value > 1) throw fail('ratio-invalid', 'NoteForge 键型占比无效'); wanted[name] = value; }
    const curvePath = Object.keys(wanted).length ? join(dir, 'density-curve.json') : null;
    if (curvePath) await writeFile(curvePath, JSON.stringify([{ start_s: 0, end_s: 1e9, density: densityValue }]));
    const timingParts = Array.isArray(timing) ? timing.filter(part => Number.isFinite(part?.start_ms) && Number.isFinite(part?.bpm) && part.bpm > 0).sort((a, b) => a.start_ms - b.start_ms) : [];
    const timingPath = timingParts.length ? join(dir, 'timing.json') : null;
    if (timingPath) await writeFile(timingPath, JSON.stringify(timingParts.map(part => [Math.round(part.start_ms * 1000), Math.round(60_000_000 / part.bpm), Number(part.meter) || 4])));
    if (job.stopped) throw stopped();
    // 记下这份特征的目录在起 Python 前是否已存在：和 spawn 之间不留 await。
    fresh = !existsSync(features);
    const args = noteforgeArgs({ audio, root, density: densityValue, consensus: consensusValue, device, style: wanted, curvePath, timingPath, featuresDir: features, outDir: out });
    const result = await new Promise((resolvePromise, rejectPromise) => {
      const child = job.child = spawn(python, ['-u', ...args], { cwd: root, windowsHide: true, env: { ...process.env, PYTHONUNBUFFERED: '1' } });
      job.reject = rejectPromise;
      let stderr = '', stdout = '';
      // stdout 按行缓冲：凑满一行（\n 或 \r 结尾）才回调，chunk 边界切开的半截进度不往外发；退出时把最后没换行的尾巴也发出去。
      const flush = () => { const lines = stdout.split(/\r\n|\r|\n/); stdout = lines.pop(); for (const line of lines) { const text = line.trim(); if (text) onProgress(text.slice(0, 300)); } };
      child.stdout.on('data', chunk => { stdout += chunk; flush(); });
      // stderr 可能刷个没完（warning、traceback），只留尾部一段；报错取最后一行够用。
      child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-MAX_STDERR); onProgress(String(chunk).trim().slice(-300)); });
      // 非零退出：有 stderr 就报最后一行（Python 自己的报错），没有就报退出码；两者都放进 detail，渲染层按语言组织文案。
      child.on('error', error => { job.exit(); rejectPromise(fail('python-start-failed', '起不来 Python：' + error.message, error.message)); });
      child.on('close', code => { job.exit(); stdout += '\n'; flush(); if (code === 0) return resolvePromise(code); const line = lastLine(stderr); rejectPromise(fail('noteforge-failed', line || 'NoteForge 退出码 ' + code, { exit: code, stderr: line || null })); });
    });
    // 退出码 0 之后读产物。临时目录在 finally 里就删了：读不到、解析不了时能留下的诊断信息只有这条错误，所以带上输出目录里实际有什么、
    // 文件开头是什么，而不是把 readFile 的 ENOENT、JSON.parse 的 SyntaxError 原样抛给界面。
    const output = join(out, 'draft-events.json');
    let file;
    try { file = await readFile(output, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const produced = (await readdir(out).catch(() => [])).sort();
      throw fail('no-output', 'NoteForge 没有产出结果：Python 正常退出，但没有生成 draft-events.json' + (produced.length ? '（输出目录里只有 ' + produced.join(', ') + '）' : ''), { file: 'draft-events.json', produced });
    }
    const head = file.slice(0, 120).replace(/\s+/g, ' ').trim();
    // 解析器的原因可能把原文片段连换行一起带出来（Node 的 "Unexpected token '<', "<html>\n" is not valid JSON"），压成一行再拼进提示。
    const corrupted = reason => fail('bad-output', 'NoteForge 产出的结果不是合法 JSON，无法解析（' + reason + '）。文件开头：' + head, { file: 'draft-events.json', reason, bytes: file.length, head });
    let data;
    try { data = JSON.parse(file); } catch (error) { throw corrupted(error.message.replace(/\s+/g, ' ').trim().slice(0, 300)); }
    if (!data || typeof data !== 'object') throw corrupted('顶层不是 JSON 对象');
    const notes = Array.isArray(data.events) ? data.events : [];
    if (!notes.length) throw fail('no-notes', 'NoteForge 没有产出音符');
    ok = true;
    return { ok: true, notes: notes.map(event => ({ time_ms: Number(event.onset_us) / 1000, end_ms: Number(event.end_us) / 1000, type: event.type, ...(Number.isFinite(event.x) ? { x: event.x } : {}) })), duration: Number(data.duration_us) / 1000, mode: data.mode };
  } finally {
    // 被 closeAll() 打断时等 Python 真的退出再删目录，否则 Windows 上文件还占着删不掉。
    if (job.child) await job.exited;
    // 本次新建的特征目录在失败、取消、读产物异常时清掉半成品；spawn 前就在的（之前完整的缓存）不动。
    if (fresh && !ok) await rm(features, { recursive: true, force: true }).catch(() => {});
    running.delete(key); if (job.dir) await rm(job.dir, { recursive: true, force: true }).catch(() => {}); job.finish();
  }
}

// 退出、刷新、渲染进程崩溃时调用：杀掉所有 Python，挂起的调用立刻失败，等各自的临时目录删掉才结束。
// 退出路径上会被接连调用几次（窗口 destroyed、before-quit）：后一次也要等前面几次杀掉的任务收拾完，不能因为 running 已清空就立刻返回。
let closingAll = Promise.resolve();
async function closeAll() {
  const jobs = [...running.values()]; running.clear();
  // 环境检测的子进程不在 running 里，单独收掉。
  probeJob?.kill(); probeJob = null;
  for (const job of jobs) { job.stopped = true; job.reject?.(stopped()); job.child?.kill(); }
  // done 只会 resolve，所以这条链不会 reject。
  closingAll = Promise.all([closingAll, ...jobs.map(job => job.done)]);
  await closingAll;
}

// 启动时扫掉上次没来得及删的临时目录（主进程被强杀、崩溃、断电）：只动 dir 下本模块建的 rpen-nf-* 目录，且只删超过 maxAge 没动的。
// 逐个目录兜住错误：一个删不掉（Windows 上还被子进程占着）不耽误其余的，留给下次启动。
async function sweepStale({ dir = tmpdir(), maxAge = STALE_AFTER, now = Date.now() } = {}) {
  let names;
  try { names = await readdir(dir); } catch (error) { if (error.code !== 'ENOENT') console.error(error); return []; }
  const removed = [];
  for (const name of names) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const path = join(dir, name);
    try {
      const info = await lstat(path);
      // 只认目录：同前缀的文件、符号链接不是 mkdtemp 建的，不碰。
      if (!info.isDirectory() || now - info.mtimeMs < maxAge) continue;
      await rm(path, { recursive: true, force: true });
      removed.push(path);
    } catch (error) { if (error.code !== 'ENOENT') console.error(error); }
  }
  return removed;
}

// 自动定位和手动填写走同一套目录检查：不完整的候选（缺 noteforge/、models/ 或模型文件）直接跳过，不留给后续 probe 再报错。
function locateRoot(home = homedir()) {
  const candidates = ['noteforge/noteforge-infer', 'noteforge-infer', 'Downloads/noteforge-infer', 'Desktop/noteforge-infer', 'Documents/noteforge-infer', 'source/repos/noteforge-infer', 'projects/noteforge-infer'];
  for (const candidate of candidates) {
    const path = join(home, candidate);
    try { checkRoot(path); return path; } catch {}
  }
  return null;
}

function installNoteforgeCli({ ipcMain, origin, window: getWindow, cacheRoot, measure = measureCache }) {
  const permitted = event => event.sender === getWindow()?.webContents && event.senderFrame === event.sender.mainFrame && event.senderFrame.url.startsWith(origin + '/');
  const send = value => { const win = getWindow(); if (win && !win.isDestroyed()) win.webContents.send('rpen-noteforge-progress', value); };
  // 特征缓存默认放在 userData/noteforge-cache；测试可以传入临时目录，也可以把统计占用换成可控的慢版本。
  const cacheAt = () => cacheRoot ?? join(require('electron').app.getPath('userData'), 'noteforge-cache');
  ipcMain.handle('rpen-noteforge-locate', async event => {
    if (!permitted(event)) return denied();
    return { ok: true, root: locateRoot() };
  });
  ipcMain.handle('rpen-noteforge-chooseRoot', async event => {
    if (!permitted(event)) return denied();
    const result = await require('electron').dialog.showOpenDialog(getWindow(), { properties: ['openDirectory'] });
    return { ok: true, path: result.canceled ? null : result.filePaths[0] ?? null };
  });
  ipcMain.handle('rpen-noteforge-choosePython', async event => {
    if (!permitted(event)) return denied();
    const result = await require('electron').dialog.showOpenDialog(getWindow(), { properties: ['openFile'], filters: process.platform === 'win32' ? [{ name: 'Python', extensions: ['exe'] }] : [] });
    return { ok: true, path: result.canceled ? null : result.filePaths[0] ?? null };
  });
  ipcMain.handle('rpen-noteforge-probe', async (event, { root, python } = {}) => {
    if (!permitted(event)) return denied();
    try { checkPaths(root, python); await probePython(root, python); return { ok: true, pythonPath: python, root }; } catch (error) { return failure(error); }
  });
  ipcMain.handle('rpen-noteforge-cancel', async (event, id) => {
    if (!permitted(event)) return { ok: false };
    // mkdtemp/写 WAV 期间子进程还没起，kill 无从谈起：记下停止标记，runNoteforge 在 spawn 前会检查它。
    const job = running.get(id); if (!job) return { ok: false };
    if (job.child) job.child.kill(); else job.stopped = true;
    return { ok: true };
  });
  ipcMain.handle('rpen-noteforge-run', async (event, payload = {}) => {
    if (!permitted(event)) return denied();
    try { return await runNoteforge({ ...payload, cacheRoot: cacheAt() }, value => send({ id: payload.id, message: value })); }
    // 失败结果带上 code / detail：渲染层按 code 挑本地化文案，message 只是回退。
    catch (error) { return failure(error); }
  });
  // status 只统计占用；clear 整目录删掉。生成中拒绝清理：Python 正往缓存里写。
  ipcMain.handle('rpen-noteforge-cache', async (event, { action } = {}) => {
    if (!permitted(event)) return denied();
    const root = cacheAt();
    try {
      if (action === 'status') return { ok: true, ...await measure(root) };
      if (action !== 'clear') return { ok: false, message: '不支持的缓存操作', code: 'cache-unsupported' };
      if (running.size) return { ok: false, message: 'NoteForge 正在生成，结束后再清理缓存', code: 'cache-busy' };
      // 确认没有生成任务后立刻登记清理，不等统计占用：大缓存的统计要几秒，这期间点“预览”会起 Python 往正在删的目录里写特征。
      // runNoteforge 查 cleaningCache 和登记进 running 之间没有 await，所以过了这一行再起的任务一定被它拒掉。
      cleaningCache++;
      try {
        const { bytes, files } = await measure(root);
        // 统计让出过事件循环：删之前再确认一次没有生成任务。
        if (running.size) return { ok: false, message: 'NoteForge 正在生成，结束后再清理缓存', code: 'cache-busy' };
        await rm(root, { recursive: true, force: true });
        return { ok: true, bytes, files };
      } finally { cleaningCache--; }
    } catch (error) { return failure(error); }
  });
}

module.exports = { installNoteforgeCli, runNoteforge, noteforgeArgs, locateRoot, closeAll, sweepStale };
