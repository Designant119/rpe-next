import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { LocalNoteforge } from '../src/platform/noteforge.mjs';
import { AudioOnsetsPanel } from '../src/ui/audio-onsets.mjs';
import { AudioOnsets } from '../src/application/audio-onsets.mjs';
import { EditorSession } from '../src/application/session.mjs';
import { deleteLine, reorderLine } from '../src/application/line-commands.mjs';
import { message, setLocale, t } from '../src/i18n.mjs';

const buffer = (seconds = 1) => { const length = Math.round(seconds * 8000), data = new Float32Array(length); return { duration: seconds, length, numberOfChannels: 1, sampleRate: 8000, getChannelData: () => data }; };
const options = { noteforgeLevel: 4, noteforgeSamples: 1, timing: [] };
const aborted = { name: 'AbortError', message: t('audio-noteforge.s2d7c9f3') };

// 桌面桥：run 记下请求后交给测试控制，cancel 只记 id；onProgress 订阅后原样退订。
function bridge(context, run) {
  const calls = { run: [], cancel: [] };
  globalThis.rpenNoteforge = { run: payload => { calls.run.push(payload); return run(payload); }, cancel: id => { calls.cancel.push(id); return Promise.resolve({ ok: true }); }, onProgress: () => () => {} };
  context.after(() => { delete globalThis.rpenNoteforge; });
  return calls;
}
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

test('桌面 NoteForge 生成中取消：通知主进程杀掉子进程并抛 AbortError，不返回草稿，监听不残留', async context => {
  const begun = deferred(), calls = bridge(context, () => { begun.resolve(); return new Promise(() => {}); });
  const controller = new AbortController(), pending = new LocalNoteforge().analyze(buffer(), options, controller.signal);
  await begun.promise; controller.abort();
  await assert.rejects(pending, aborted);
  assert.deepEqual(calls.cancel, calls.run.map(payload => payload.id));
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('桌面 NoteForge 生成满 45 分钟才按超时处理：通知主进程杀掉子进程，不返回草稿', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] });
  const begun = deferred(), calls = bridge(context, () => { begun.resolve(); return new Promise(() => {}); });
  const controller = new AbortController(); let settled = false;
  const pending = new LocalNoteforge().analyze(buffer(), options, controller.signal); pending.then(() => { settled = true; }, () => { settled = true; });
  context.mock.timers.tick(0); await begun.promise;
  context.mock.timers.tick(45 * 60 * 1000 - 1);
  assert.equal(settled, false); assert.deepEqual(calls.cancel, []);
  context.mock.timers.tick(1);
  await assert.rejects(pending, { message: t('audio-noteforge.s0d1b6e9') });
  assert.deepEqual(calls.cancel, calls.run.map(payload => payload.id));
  assert.equal(controller.signal.aborted, false);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('桌面 NoteForge 正常生成完返回草稿，不打断子进程，监听和计时器用完即清', async context => {
  const calls = bridge(context, async () => ({ ok: true, notes: [{ time_ms: 1000, end_ms: 1500, type: 1 }] }));
  const controller = new AbortController();
  const result = await new LocalNoteforge().analyze(buffer(), options, controller.signal);
  assert.equal(result.engine, 'noteforge-cli'); assert.deepEqual(result.notes, [{ time_ms: 1000, end_ms: 1500, type: 1 }]);
  assert.deepEqual(calls.cancel, []); assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('桌面 NoteForge 请求同步失败时错误原样传出，不误发 cancel，监听照样清掉', async context => {
  const calls = bridge(context, () => { throw Error('ipc down'); });
  const controller = new AbortController();
  await assert.rejects(new LocalNoteforge().analyze(buffer(), options, controller.signal), /ipc down/);
  assert.deepEqual(calls.cancel, []); assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});

test('桌面 NoteForge 只跑一段时 BPM 表随音频一起换到裁剪后的时钟；整曲时 BPM 表原样传入，缺省为空表', async context => {
  const previous = globalThis.AudioBuffer;
  globalThis.AudioBuffer = class { constructor({ length, numberOfChannels, sampleRate }) { this.length = length; this.numberOfChannels = numberOfChannels; this.sampleRate = sampleRate; this.duration = length / sampleRate; this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length)); } getChannelData(channel) { return this.data[channel]; } };
  context.after(() => { if (previous === undefined) delete globalThis.AudioBuffer; else globalThis.AudioBuffer = previous; });
  const calls = bridge(context, async () => ({ ok: true, notes: [] }));
  const timing = [{ start_ms: 0, bpm: 120, meter: 4 }, { start_ms: 5000, bpm: 150 }, { start_ms: 12000, bpm: 90 }, { start_ms: 25000, bpm: 60 }], wave = seconds => 44 + seconds * 8000 * 4;
  await new LocalNoteforge().analyze(buffer(30), { ...options, startSeconds: 10, endSeconds: 20, timing });
  assert.deepEqual(calls.run[0].timing, [{ start_ms: 0, bpm: 150 }, { start_ms: 2000, bpm: 90 }]);
  assert.equal(calls.run[0].bytes.byteLength, wave(10));
  await new LocalNoteforge().analyze(buffer(30), { ...options, timing });
  assert.deepEqual(calls.run[1].timing, timing);
  assert.equal(calls.run[1].bytes.byteLength, wave(30));
  await new LocalNoteforge().analyze(buffer(30), { noteforgeLevel: 4, noteforgeSamples: 1 });
  assert.deepEqual(calls.run[2].timing, []);
});

class FakeElement {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.className = ''; this.textContent = ''; this.disabled = false; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children.splice(0, this.children.length, ...nodes); }
  setAttribute(name, value) { this[name] = String(value); }
}
const elements = root => [root, ...root.children.flatMap(elements)];

test('NoteForge 采音面板生成中显示取消按钮，点击走 onsets.cancel()，空闲时不显示', async context => {
  const previous = { document: globalThis.document, Option: globalThis.Option };
  globalThis.document = { createElement: tag => new FakeElement(tag) }; globalThis.Option = class extends FakeElement { constructor(text, value) { super('option'); this.text = text; this.value = value; } };
  context.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
  bridge(context, () => new Promise(() => {}));
  const onsets = new EventTarget(); let cancelled = 0;
  Object.assign(onsets, { options: { detector: 'noteforge', noteforgeLevel: 4, noteforgeSamples: 1, noteforgeMaxChord: 1, noteforgeRangeUnit: 'seconds', noteforgeStart: 0, noteforgeEnd: 0, minGap: .02, minConfidence: .35 }, detector: {}, mapper: {}, configure() {}, getSession: () => null, cancel() { cancelled++; } });
  const panel = new AudioOnsetsPanel(onsets, { original: {} }, () => {});
  const cancelButtons = () => elements(panel.host).filter(element => element.tag === 'button' && element.textContent === t('audio-onsets.sed40b99'));
  assert.equal(cancelButtons().length, 0);
  onsets.busy = true; onsets.dispatchEvent(new Event('change'));
  const [cancel] = cancelButtons(); assert.ok(cancel, '生成中应有取消按钮');
  await cancel.onclick(); assert.equal(cancelled, 1);
  onsets.busy = false; onsets.dispatchEvent(new Event('change'));
  assert.equal(cancelButtons().length, 0);
});

test('NoteForge 占比合计提示：超限显示“不能超过 100%”，浮点噪声下的 100% 仍显示合计 100%，未满显示自动补齐', context => {
  const previous = { document: globalThis.document, Option: globalThis.Option };
  globalThis.document = { createElement: tag => new FakeElement(tag) }; globalThis.Option = class extends FakeElement { constructor(text, value) { super('option'); this.text = text; this.value = value; } };
  context.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
  const totalHint = ratios => {
    const onsets = new EventTarget();
    Object.assign(onsets, { options: { detector: 'noteforge', noteforgeLevel: 4, noteforgeSamples: 1, noteforgeMaxChord: 1, noteforgeRangeUnit: 'seconds', noteforgeStart: 0, noteforgeEnd: 0, minGap: .02, minConfidence: .35, noteforgeTapRatio: null, noteforgeHoldRatio: null, noteforgeFlickRatio: null, noteforgeDragRatio: null, ...ratios }, detector: {}, mapper: {}, configure() {}, getSession: () => null, cancel() {} });
    const panel = new AudioOnsetsPanel(onsets, { original: {} }, () => {}), children = panel.host.children;
    const index = children.findIndex(element => element.textContent === t('audio-noteforge.s6a9c2e4'));
    assert.ok(index >= 0, '应渲染占比说明'); return children[index + 1].textContent;
  };
  assert.equal(totalHint({ noteforgeTapRatio: .5, noteforgeHoldRatio: .5, noteforgeFlickRatio: .3, noteforgeDragRatio: .3 }), t('audio-noteforge.s8a3d5c1'), '超限应提示不能超过 100%');
  assert.equal(totalHint({ noteforgeTapRatio: .5, noteforgeHoldRatio: .5, noteforgeDragRatio: .001 }), t('audio-noteforge.s8a3d5c1'), '刚超 0.1% 也要提示');
  // 0.2 + 0.4 + 0.3 + 0.1 的浮点合计是 1.0000000000000002，0.7 + 0.1 + 0.1 + 0.1 是 0.9999999999999999：都是合法的 100%，校验（> 1 + 1e-9）也接受，不能误报。
  assert.equal(totalHint({ noteforgeTapRatio: .2, noteforgeHoldRatio: .4, noteforgeFlickRatio: .3, noteforgeDragRatio: .1 }), t('audio-noteforge.s4d9a1c7'), '浮点噪声略高于 1 的 100% 不应误报超限');
  assert.equal(totalHint({ noteforgeTapRatio: .7, noteforgeHoldRatio: .1, noteforgeFlickRatio: .1, noteforgeDragRatio: .1 }), t('audio-noteforge.s4d9a1c7'), '浮点噪声略低于 1 的 100% 仍显示合计 100%');
  assert.equal(totalHint({ noteforgeTapRatio: .5, noteforgeHoldRatio: .2 }), t('audio-noteforge.s7f2c4b9', { p0: 70, p1: 30 }), '未满 100% 显示自动补齐');
  assert.equal(totalHint({}), t('audio-noteforge.s2c8e4a7'), '全空显示由 NoteForge 决定');
});

function fakeDom(context) {
  const previous = { document: globalThis.document, Option: globalThis.Option };
  globalThis.document = { createElement: tag => new FakeElement(tag) }; globalThis.Option = class extends FakeElement { constructor(text, value) { super('option'); this.text = text; this.value = value; } };
  context.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
}
// 音源解析卡住：记下每次传入的 signal，由测试决定每次解析何时结束、怎么结束。
function stuckSources() {
  const pending = [];
  return { pending, sources: { original: {}, revision: 1, selectedIds: ['original'], getAudio: () => ({ time: 0 }), range: () => ({ startSeconds: 0, endSeconds: 10 }), isCurrent: () => true,
    resolveForAnalysis: (id, signal) => { let resolve, reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); const wait = { promise, resolve, reject }; pending.push({ signal, ...wait }); return promise; } } };
}
function stubOnsets(overrides = {}) {
  const onsets = new EventTarget();
  return Object.assign(onsets, { options: { detector: 'noteforge', noteforgeLevel: 4, noteforgeSamples: 1, noteforgeMaxChord: 1, noteforgeRangeUnit: 'seconds', noteforgeStart: 0, noteforgeEnd: 0, minGap: .02, minConfidence: .35 }, generation: 0, busy: false, progress: null, detector: {}, mapper: {}, configure() {}, getSession: () => null, changed() {}, cancel() {}, lockTarget: () => ({}), analyze: async () => ({ peaks: [] }), applyPeaks: () => ({ added: 1, skipped: 0 }), placementXs: () => [] }, overrides);
}
const buttonsWith = (panel, ...labels) => elements(panel.host).filter(element => element.tag === 'button' && labels.includes(element.textContent));

test('NoteForge 采音面板解析阶段（pending、尚未 busy）也显示取消按钮：点击立刻作废解析并恢复空闲，解析随后结束也不再分析、不报错', async context => {
  fakeDom(context);
  const stuck = stuckSources(), onsets = stubOnsets(); let analysed = 0, cancelled = 0; onsets.analyze = async () => { analysed++; return { peaks: [] }; }; onsets.cancel = () => { cancelled++; };
  const notices = [], panel = new AudioOnsetsPanel(onsets, stuck.sources, (...args) => notices.push(args));
  const cancelButtons = () => buttonsWith(panel, t('audio-onsets.sed40b99'));
  assert.equal(cancelButtons().length, 0);
  const running = panel.analyze({ apply: false });
  assert.equal(panel.pending, true); assert.equal(onsets.busy, false);
  const [cancel] = cancelButtons(); assert.ok(cancel, '解析阶段应有取消按钮');
  await cancel.onclick();
  assert.equal(cancelled, 0, '解析阶段没有分析任务可取消，不走 onsets.cancel()');
  assert.equal(panel.pending, false); assert.equal(cancelButtons().length, 0, '取消后面板立刻恢复空闲');
  assert.equal(panel.statusText, t('audio-noteforge.s2d7c9f3')); assert.equal(stuck.pending[0].signal.aborted, true, '解析应收到中止信号');
  // 解析随后以 AbortError 结束（也可能正常返回）：旧流程安静退出，不再调用分析，也不弹报错。
  stuck.pending[0].reject(Object.assign(new Error('任务已停止'), { name: 'AbortError' })); await running;
  assert.equal(analysed, 0); assert.equal(panel.pending, false); assert.deepEqual(notices, []);
});

test('NoteForge 采音面板 interrupt：换谱确认后同时停解析和分析，旧流程不再分析、不报错', async context => {
  fakeDom(context);
  const stuck = stuckSources(), onsets = stubOnsets(); let analysed = 0, cancelled = 0;
  onsets.analyze = async () => { analysed++; return { peaks: [] }; }; onsets.cancel = () => { cancelled++; };
  const notices = [], panel = new AudioOnsetsPanel(onsets, stuck.sources, (...args) => notices.push(args));
  const running = panel.analyze({ apply: false });
  assert.equal(panel.pending, true); assert.equal(panel.busy, true, '解析阶段也算正在采音');
  panel.interrupt();
  assert.equal(panel.pending, false); assert.equal(panel.busy, false); assert.equal(cancelled, 0, '解析阶段没有核心分析可取消');
  assert.equal(stuck.pending[0].signal.aborted, true, '解析应收到中止信号');
  stuck.pending[0].resolve({ id: 'original', buffer: { duration: 10 } }); await running;
  assert.equal(analysed, 0, '旧流程不应再进分析'); assert.deepEqual(notices, [], '旧流程不报错');
  // 分析阶段：核心 onsets 也要停，不能只停解析 controller。
  onsets.busy = true; onsets.dispatchEvent(new Event('change'));
  const second = new AudioOnsetsPanel(onsets, { original: {} }, () => {});
  second.interrupt();
  assert.equal(cancelled, 1, '分析阶段走 onsets.cancel()');
});

test('解析阶段取消后可以立刻重新采音：旧流程收尾不影响新一轮，新一轮照常走到分析', async context => {
  fakeDom(context);
  const stuck = stuckSources(), onsets = stubOnsets(); let analysed = 0; onsets.analyze = async () => { analysed++; return { peaks: [] }; };
  const notices = [], panel = new AudioOnsetsPanel(onsets, stuck.sources, (...args) => notices.push(args));
  const first = panel.analyze({ apply: false });
  panel.cancel(); assert.equal(panel.pending, false);
  const second = panel.analyze({ apply: false });
  assert.equal(panel.pending, true); assert.equal(stuck.pending.length, 2); assert.equal(buttonsWith(panel, t('audio-onsets.sed40b99')).length, 1);
  // 旧流程此时才正常返回：不能把新一轮的 pending 清掉，也不能抢着分析。
  stuck.pending[0].resolve({ id: 'original', buffer: { duration: 10 } }); await first;
  assert.equal(panel.pending, true, '旧流程收尾不应影响新一轮'); assert.equal(analysed, 0); assert.equal(buttonsWith(panel, t('audio-onsets.sed40b99')).length, 1);
  stuck.pending[1].resolve({ id: 'original', buffer: { duration: 10 } }); await second;
  assert.equal(analysed, 1); assert.equal(panel.pending, false); assert.equal(buttonsWith(panel, t('audio-onsets.sed40b99')).length, 0); assert.deepEqual(notices, []);
});

test('其他采音方式的“预览”按钮在解析阶段也显示“取消采音”，点击同样中止解析', async context => {
  fakeDom(context);
  const stuck = stuckSources(), onsets = stubOnsets(); onsets.options = { ...onsets.options, detector: 'flux', device: 'auto', minGap: .08 };
  const panel = new AudioOnsetsPanel(onsets, stuck.sources, () => {});
  const analyse = () => buttonsWith(panel, t('audio-onsets.sed40b99'), t('audio-onsets.s0ddbe76'))[0];
  assert.equal(analyse().textContent, t('audio-onsets.s0ddbe76'));
  const running = panel.analyze();
  assert.equal(analyse().textContent, t('audio-onsets.sed40b99'), '解析阶段应显示取消');
  await analyse().onclick();
  assert.equal(panel.pending, false); assert.equal(analyse().textContent, t('audio-onsets.s0ddbe76'));
  assert.equal(panel.statusText, t('agent-commands.sb5b228a')); assert.equal(stuck.pending[0].signal.aborted, true);
  stuck.pending[0].resolve({ id: 'original', buffer: { duration: 10 } }); await running;
  assert.equal(panel.pending, false);
});

test('联机房间里点“开始采音”在解析音源之前就被拒绝：显示本地化报错、不进入 pending、不解析音源也不落谱；非联机会话照常走到落谱', async context => {
  fakeDom(context);
  const stuck = stuckSources(), session = new EditorSession(), onsets = stubOnsets({ getSession: () => session }); let placed = 0; onsets.applyPeaks = () => { placed++; return { added: 1, skipped: 0 }; };
  const notices = [], panel = new AudioOnsetsPanel(onsets, stuck.sources, (...args) => notices.push(args));
  // 联机状态以 session.collaboration 标识；这里只需要它是真值，真实的协作客户端见 audio-onsets.test.mjs。
  session.collaboration = {};
  const [preview] = buttonsWith(panel, t('audio-noteforge.s7c1e9a4')); assert.ok(preview, 'NoteForge 面板应有“开始采音”按钮');
  await preview.onclick();
  assert.equal(panel.statusText, t('audio-noteforge.s7144ca0')); assert.deepEqual(notices, [[t('audio-noteforge.s7144ca0'), 'error']]);
  assert.equal(stuck.pending.length, 0, '联机时不解析音源、不跑模型'); assert.equal(panel.pending, false); assert.equal(Boolean(panel.resolving), false, '不留令牌'); assert.equal(placed, 0);
  // 离开房间后：同一个面板照常解析音源并落草稿。
  session.collaboration = null;
  const running = panel.analyze({ apply: false });
  assert.equal(panel.pending, true); assert.equal(stuck.pending.length, 1, '非联机会话照常开始解析');
  stuck.pending[0].resolve({ id: 'original', buffer: { duration: 10 } }); await running;
  assert.equal(placed, 1); assert.equal(panel.statusText, t('audio-noteforge.s4d8b2f6', { p0: 1 })); assert.equal(panel.pending, false); assert.equal(notices.length, 1);
});

// 桌面桥上带 cache 的假环境：calls 记下每次调用，clearResult 决定清理的返回。
function cacheBridge(context, clearResult) {
  const calls = []; let bytes = 3.5 * 1024 ** 2;
  globalThis.rpenNoteforge = { run() {}, cache: async action => { calls.push(action); if (action === 'status') return { ok: true, bytes, files: 2 }; const result = clearResult ?? { ok: true, bytes, files: 2 }; bytes = result.ok ? 0 : bytes; return result; } };
  context.after(() => { delete globalThis.rpenNoteforge; });
  return calls;
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test('NoteForge 面板显示特征缓存占用并提供清理：生成中按钮禁用，确认后清掉并提示释放量，清空后显示 0', async context => {
  fakeDom(context);
  const previousConfirm = globalThis.confirm; globalThis.confirm = () => true; context.after(() => { if (previousConfirm === undefined) delete globalThis.confirm; else globalThis.confirm = previousConfirm; });
  const calls = cacheBridge(context), stuck = stuckSources(), onsets = stubOnsets(), notices = [], panel = new AudioOnsetsPanel(onsets, stuck.sources, (...args) => notices.push(args));
  const texts = () => elements(panel.host).map(element => element.textContent), clear = () => buttonsWith(panel, t('audio-noteforge.s40e95c2'))[0];
  assert.ok(clear(), '桌面 CLI 模式应有清理按钮'); assert.equal(clear().disabled, true, '占用还没取到前按钮禁用');
  await settle();
  assert.deepEqual(calls, ['status'], '占用只取一次'); assert.ok(texts().includes(t('audio-noteforge.se9eec1d', { p0: '3.5' })), '显示占用'); assert.equal(clear().disabled, false);
  // 生成中不能清。
  onsets.busy = true; onsets.dispatchEvent(new Event('change')); assert.equal(clear().disabled, true); onsets.busy = false; onsets.dispatchEvent(new Event('change'));
  await clear().onclick();
  assert.deepEqual(calls, ['status', 'clear']); assert.equal(panel.statusText, t('audio-noteforge.saddeb9b', { p0: '3.5' }));
  assert.ok(texts().includes(t('audio-noteforge.se9eec1d', { p0: '0.0' })), '清空后显示 0'); assert.equal(clear().disabled, true, '清空后按钮禁用'); assert.deepEqual(notices, []);
  // 采音会写入特征缓存：采音结束后重新取一次占用。
  const running = panel.analyze({ apply: false }); stuck.pending[0].resolve({ id: 'original', buffer: { duration: 10 } }); await running; await settle();
  assert.deepEqual(calls.slice(0, 2), ['status', 'clear']); assert.equal(calls.length, 3, '采音后应重新统计一次'); assert.equal(calls.at(-1), 'status');
});

test('NoteForge 特征缓存清理：取消确认不动缓存；主进程拒绝（如正在生成）时提示原因', async context => {
  fakeDom(context);
  let confirmed = false; const previousConfirm = globalThis.confirm; globalThis.confirm = () => confirmed; context.after(() => { if (previousConfirm === undefined) delete globalThis.confirm; else globalThis.confirm = previousConfirm; });
  const calls = cacheBridge(context, { ok: false, message: 'NoteForge 正在生成，结束后再清理缓存' }), onsets = stubOnsets(), notices = [], panel = new AudioOnsetsPanel(onsets, { original: {} }, (...args) => notices.push(args));
  const clear = () => buttonsWith(panel, t('audio-noteforge.s40e95c2'))[0];
  await settle(); assert.equal(clear().disabled, false);
  await clear().onclick(); assert.deepEqual(calls, ['status'], '取消确认不应调用清理');
  confirmed = true; await clear().onclick();
  assert.deepEqual(calls, ['status', 'clear']); assert.deepEqual(notices, [['NoteForge 正在生成，结束后再清理缓存', 'error']]);
  assert.ok(elements(panel.host).map(element => element.textContent).includes(t('audio-noteforge.se9eec1d', { p0: '3.5' })), '清理失败占用保持原值');
});

test('桌面 NoteForge 清理特征缓存期间生成被拒：主进程带 code 的失败换成当前语言的文案，没有 code 的失败仍原样透出 message', async context => {
  const key = 'audio-noteforge.s1fae47b9';
  // 中英双语都有这条文案，不是回退出来的裸键。
  assert.match(message('zh-CN', key), /正在清理/); assert.match(message('en-US', key), /being cleared/i);
  context.after(() => setLocale('zh-CN')); setLocale('zh-CN');
  let result = { ok: false, message: 'NoteForge 特征缓存正在清理，清理结束后再预览或生成', code: 'cache-cleaning' };
  const calls = bridge(context, async () => result), controller = new AbortController(), analyze = () => new LocalNoteforge().analyze(buffer(), options, controller.signal);
  await assert.rejects(analyze(), { message: message('zh-CN', key) });
  setLocale('en-US');
  await assert.rejects(analyze(), { message: message('en-US', key) }, '切换语言后是英文文案');
  // 其他失败（没有 code）照旧透出主进程的 message；被拒的请求不误发 cancel。
  result = { ok: false, message: 'boom' }; setLocale('zh-CN');
  await assert.rejects(analyze(), { message: 'boom' }); assert.deepEqual(calls.cancel, []);
});

test('桌面 NoteForge 主进程失败的文案按 code 本地化：英文界面不再出现主进程的中文 message，中文界面文案不变，Python 和系统的原文照嵌', async context => {
  context.after(() => setLocale('zh-CN')); setLocale('zh-CN');
  // 主进程每种失败的样本（desktop/noteforge-cli.cjs）：message 是它的中文回退，detail 是 Python、系统给的原文。
  const samples = [
    { code: 'source-denied', message: '请求来源无效' }, { code: 'root-missing', message: '先填 NoteForge 目录（noteforge-infer 那一层）' },
    { code: 'root-not-absolute', message: 'NoteForge 目录必须是绝对路径' }, { code: 'root-layout', message: '这个目录里没有 noteforge/ 和 models/' },
    { code: 'root-models', message: '这个目录缺少 NoteForge 模型或配套文件' }, { code: 'python-invalid', message: 'Python 路径无效' },
    { code: 'audio-empty', message: '音频是空的（0 字节），换一个再采音' }, { code: 'audio-too-large', message: '音频过大' }, { code: 'density-invalid', message: 'NoteForge 密度无效' }, { code: 'samples-invalid', message: 'NoteForge 采样次数无效' },
    { code: 'audio-name-invalid', message: 'NoteForge 音频文件名无效' }, { code: 'ratio-invalid', message: 'NoteForge 键型占比无效' }, { code: 'stopped', message: 'NoteForge 已停止' },
    { code: 'no-notes', message: 'NoteForge 没有产出音符' }, { code: 'probe-timeout', message: 'Python 环境检测超时' },
    { code: 'cache-cleaning', message: 'NoteForge 特征缓存正在清理，清理结束后再预览或生成' },
    { code: 'python-start-failed', message: '起不来 Python：spawn python ENOENT', detail: 'spawn python ENOENT' },
    { code: 'python-deps-missing', message: 'Python 依赖不完整', detail: '' },
    { code: 'noteforge-failed', message: 'NoteForge 退出码 3', detail: { exit: 3, stderr: null } },
    { code: 'noteforge-failed', message: 'boom: model missing', detail: { exit: 3, stderr: 'boom: model missing' } },
    { code: 'no-output', message: 'NoteForge 没有产出结果：Python 正常退出，但没有生成 draft-events.json', detail: { file: 'draft-events.json', produced: [] } },
    { code: 'no-output', message: 'NoteForge 没有产出结果：Python 正常退出，但没有生成 draft-events.json（输出目录里只有 notes.json）', detail: { file: 'draft-events.json', produced: ['notes.json'] } },
    { code: 'bad-output', message: 'NoteForge 产出的结果不是合法 JSON，无法解析（Unexpected token）。文件开头：<html>oops', detail: { file: 'draft-events.json', reason: 'Unexpected token', bytes: 11, head: '<html>oops' } },
  ];
  let result; const calls = bridge(context, async () => result), controller = new AbortController(), analyze = () => new LocalNoteforge().analyze(buffer(), options, controller.signal);
  // 修复前只有 cache-cleaning 会换文案：其余失败在英文界面原样显示这里的中文 message。
  for (const sample of samples) {
    result = { ok: false, ...sample };
    setLocale('zh-CN');
    assert.equal(await analyze().catch(error => error.message), sample.message, `${sample.code}：中文界面文案不变`);
    setLocale('en-US');
    const english = await analyze().catch(error => error.message);
    assert.doesNotMatch(english, /[\u4e00-\u9fff]/, `${sample.code}：英文界面不再出现主进程的中文`); assert.ok(english.length > 0);
    if (typeof sample.detail === 'string' && sample.detail) assert.ok(english.includes(sample.detail), `${sample.code}：系统错误的原文照嵌`);
  }
  // Python 自己的 stderr 不翻译，原样显示；退出码按语言组织。
  result = { ok: false, message: 'boom: model missing', code: 'noteforge-failed', detail: { exit: 3, stderr: 'boom: model missing' } };
  assert.equal(await analyze().catch(error => error.message), 'boom: model missing');
  result = { ok: false, message: 'NoteForge 退出码 3', code: 'noteforge-failed', detail: { exit: 3, stderr: null } };
  assert.equal(await analyze().catch(error => error.message), t('audio-noteforge.sdb3742f', { p0: 3 }));
  // 退出码 0 却没有产物 / 产物坏了：修复前英文界面看到的是 "ENOENT: no such file…"、"Unexpected token…" 这类原文；现在是本地化文案，诊断细节照带。
  setLocale('en-US');
  result = { ok: false, message: 'NoteForge 没有产出结果：Python 正常退出，但没有生成 draft-events.json（输出目录里只有 notes.json）', code: 'no-output', detail: { file: 'draft-events.json', produced: ['notes.json'] } };
  const missing = await analyze().catch(error => error.message);
  assert.match(missing, /did not write draft-events\.json/); assert.ok(missing.includes('notes.json'), '输出目录里实际有什么留在提示里');
  result = { ok: false, message: 'NoteForge 产出的结果不是合法 JSON，无法解析（Unexpected token）。文件开头：<html>oops', code: 'bad-output', detail: { file: 'draft-events.json', reason: 'Unexpected token', bytes: 11, head: '<html>oops' } };
  const corrupted = await analyze().catch(error => error.message);
  assert.match(corrupted, /not valid JSON/); assert.ok(corrupted.includes('Unexpected token') && corrupted.includes('<html>oops'), '解析错误和文件开头留在提示里');
  assert.deepEqual(calls.cancel, [], '失败不误发 cancel');
});

test('桌面 NoteForge 环境检测失败按 code 本地化：英文界面不再显示主进程的中文，Python 的 stderr 原样显示', async context => {
  context.after(() => setLocale('zh-CN')); setLocale('zh-CN');
  bridge(context, async () => ({ ok: true }));
  let result = { ok: false, message: 'Python 依赖不完整', code: 'python-deps-missing', detail: '' };
  globalThis.rpenNoteforge.probe = async () => result;
  const probe = () => new LocalNoteforge().probe({ noteforgeRoot: '/opt/noteforge-infer', noteforgePython: 'python' });
  assert.equal((await probe()).message, 'Python 依赖不完整');
  setLocale('en-US');
  let info = await probe(); assert.equal(info.ready, false); assert.equal(info.message, t('audio-noteforge.s5eeaf28')); assert.doesNotMatch(info.message, /[\u4e00-\u9fff]/);
  result = { ok: false, message: 'ModuleNotFoundError: No module named "torch"', code: 'python-deps-missing', detail: 'ModuleNotFoundError: No module named "torch"' };
  assert.equal((await probe()).message, 'ModuleNotFoundError: No module named "torch"', 'Python 自己的报错原样显示');
  result = { ok: false, message: '起不来 Python：spawn python ENOENT', code: 'python-start-failed', detail: 'spawn python ENOENT' };
  info = await probe(); assert.equal(info.message, t('audio-noteforge.sfabc7a4', { p0: 'spawn python ENOENT' })); assert.ok(info.message.endsWith('spawn python ENOENT'));
  result = { ok: false, message: '请求来源无效', code: 'source-denied' }; assert.doesNotMatch((await probe()).message, /[\u4e00-\u9fff]/);
  result = { ok: true }; assert.equal((await probe()).ready, true);
});

test('NoteForge 面板清缓存被主进程拒绝且带 code（生成中、不支持的操作）：提示当前语言的原因，中文界面文案不变', async context => {
  fakeDom(context);
  const previousConfirm = globalThis.confirm; globalThis.confirm = () => true; context.after(() => { if (previousConfirm === undefined) delete globalThis.confirm; else globalThis.confirm = previousConfirm; });
  context.after(() => setLocale('zh-CN')); setLocale('en-US');
  const refusal = { ok: false, message: 'NoteForge 正在生成，结束后再清理缓存', code: 'cache-busy' }, calls = cacheBridge(context, refusal), onsets = stubOnsets(), notices = [], panel = new AudioOnsetsPanel(onsets, { original: {} }, (...args) => notices.push(args));
  const clear = () => buttonsWith(panel, t('audio-noteforge.s40e95c2'))[0];
  await settle(); assert.equal(clear().disabled, false);
  // 修复前面板把主进程的 message 原样抛给 button()：英文界面看到的是这句中文。
  await clear().onclick(); assert.deepEqual(calls, ['status', 'clear']);
  assert.deepEqual(notices, [[t('audio-noteforge.s98a6dd7'), 'error']]); assert.doesNotMatch(panel.statusText, /[\u4e00-\u9fff]/);
  Object.assign(refusal, { message: '不支持的缓存操作', code: 'cache-unsupported' }); await clear().onclick();
  assert.deepEqual(notices[1], [t('audio-noteforge.s0a6c161'), 'error']);
  // 切回中文后让面板重绘一次（真实界面切语言会整体重绘），再按中文标签找按钮。
  setLocale('zh-CN'); onsets.dispatchEvent(new Event('change'));
  Object.assign(refusal, { message: 'NoteForge 正在生成，结束后再清理缓存', code: 'cache-busy' }); await clear().onclick();
  assert.deepEqual(notices[2], ['NoteForge 正在生成，结束后再清理缓存', 'error'], '中文界面文案不变');
  assert.ok(elements(panel.host).map(element => element.textContent).includes(t('audio-noteforge.se9eec1d', { p0: '3.5' })), '清理失败占用保持原值');
});

test('NoteForge 面板清理特征缓存期间“预览/生成”和清理按钮禁用，清理结束或被拒后恢复；同一按钮充当“保留草稿”时不碰缓存，不禁用', async context => {
  fakeDom(context);
  const previousConfirm = globalThis.confirm; globalThis.confirm = () => true; context.after(() => { if (previousConfirm === undefined) delete globalThis.confirm; else globalThis.confirm = previousConfirm; });
  // 桥上的 clear 由测试决定何时结束、怎么结束。
  const calls = []; let finishClear;
  globalThis.rpenNoteforge = { run() {}, cache: action => { calls.push(action); return action === 'status' ? Promise.resolve({ ok: true, bytes: 3.5 * 1024 ** 2, files: 2 }) : new Promise(resolve => { finishClear = resolve; }); } };
  context.after(() => { delete globalThis.rpenNoteforge; });
  const stuck = stuckSources(), onsets = stubOnsets(), notices = [], panel = new AudioOnsetsPanel(onsets, stuck.sources, (...args) => notices.push(args));
  const preview = () => buttonsWith(panel, t('audio-noteforge.s7c1e9a4'))[0], clear = () => buttonsWith(panel, t('audio-noteforge.s40e95c2'))[0];
  await settle(); assert.equal(clear().disabled, false); assert.equal(preview().disabled, false);
  // 修复前清理是异步的：期间“预览”照常可点，而主进程要到统计完占用才置 cleaningCache，点下去的生成两道检查都能过。
  const clearing = clear().onclick();
  assert.deepEqual(calls, ['status', 'clear']); assert.equal(panel.cleaningCache, true);
  assert.equal(preview().disabled, true, '清理期间预览/生成禁用'); assert.equal(clear().disabled, true, '清理期间清理按钮禁用');
  onsets.dispatchEvent(new Event('change')); assert.equal(preview().disabled, true, '清理期间因别的原因重绘，按钮照样禁用');
  assert.equal(stuck.pending.length, 0, '清理期间没有起采音');
  // 主进程拒绝（如正在生成）：状态复位，两个按钮恢复。
  finishClear({ ok: false, message: 'NoteForge 正在生成，结束后再清理缓存' }); await clearing;
  assert.equal(panel.cleaningCache, false); assert.equal(preview().disabled, false, '清理结束后预览恢复'); assert.equal(clear().disabled, false, '清理被拒：占用还在，清理按钮恢复');
  assert.deepEqual(notices, [['NoteForge 正在生成，结束后再清理缓存', 'error']]);
  // 有草稿时同一个按钮是“保留草稿”：不碰特征缓存，清理期间照常可点。
  onsets.draft = { notes: [] }; panel.render();
  const keep = () => buttonsWith(panel, t('audio-noteforge.s9b3d1c7'))[0]; assert.ok(keep(), '有草稿时按钮是“保留”');
  const again = clear().onclick();
  assert.equal(keep().disabled, false, '清理期间保留草稿不禁用'); assert.equal(clear().disabled, true);
  finishClear({ ok: true, bytes: 3.5 * 1024 ** 2, files: 2 }); await again;
  assert.equal(panel.cleaningCache, false); assert.equal(keep().disabled, false); assert.equal(clear().disabled, true, '缓存已清空：清理按钮按既有规则禁用');
  assert.equal(panel.statusText, t('audio-noteforge.saddeb9b', { p0: '3.5' })); assert.equal(notices.length, 1);
});

test('NoteForge 面板分析中锁定落点判定线：分析期间这条线被删除、调序或替换时预览以本地化错误结束且一个音符不落；线没变时草稿落到锁定的线上', async context => {
  fakeDom(context);
  const key = 'audio-noteforge.s6d1b3e8', refused = { message: t(key) }, notes = [{ time_ms: 500, end_ms: 500, type: 'tap' }];
  const sources = { original: {}, revision: 1, selectedIds: ['original'], getAudio: () => ({ time: 0 }), range: () => ({ startSeconds: 0, endSeconds: 10 }), isCurrent: () => true,
    resolveForAnalysis: async () => ({ id: 'original', buffer: buffer(10) }) };
  // 真实的 EditorSession + AudioOnsets，只把模型换成假的：三条线各有一个音符，当前选中的是第 2 根。模型卡到 begun，等测试改完谱面（during）才返回。
  const preview = async (during, apply = false) => {
    const session = new EditorSession(); session.addLine(); session.addLine();
    for (const line of [0, 1, 2]) { session.selectLine(line); session.insertNotes([session.createNote(1, line, 50)]); }
    session.selectLine(1); session.selection.clear();
    const begun = deferred(), release = deferred();
    const onsets = new AudioOnsets({ getSession: () => session, noteforge: { analyze: () => { begun.resolve(); return release.promise.then(() => { during(session); return { notes }; }); } } });
    onsets.configure({ detector: 'noteforge' });
    const panel = new AudioOnsetsPanel(onsets, sources, () => {});
    return { session, onsets, panel, begun, release, notes: () => session.chart.judgeLineList.map(line => line.notes.map(note => note.positionX)) };
  };
  const replace = (session, line) => session.commit('replace', { ...session.chart, judgeLineList: session.chart.judgeLineList.map((current, index) => index === 1 ? line : current) });
  // 删除：模型还在跑的时候把锁定的线删掉。修复前下标 1 被顶上来的线占住，草稿静默落到那条线上。
  const deleted = await preview(session => session.commit('delete', deleteLine(session.chart, 1)));
  const pending = deleted.panel.analyze({ apply: false }); await deleted.begun.promise;
  assert.equal(deleted.panel.targetLineIndex, 1, '分析中显示锁定的线');
  deleted.release.resolve(); await assert.rejects(pending, refused);
  assert.deepEqual(deleted.notes(), [[50], [50]], '一个音符不落'); assert.equal(Boolean(deleted.onsets.draft), false); assert.equal(deleted.panel.pending, false); assert.equal(deleted.panel.targetLineIndex, null, '结束后解除锁定');
  // 调序、替换成内容一样的克隆：同样报错不落。
  for (const [during, expected] of [
    [session => session.commit('reorder', reorderLine(session.chart, 0, 1)), [[50], [50], [50]]],
    [session => replace(session, structuredClone(session.chart.judgeLineList[1])), [[50], [50], [50]]],
  ]) {
    const run = await preview(during); const task = run.panel.analyze({ apply: false }); await run.begun.promise; run.release.resolve();
    await assert.rejects(task, refused); assert.deepEqual(run.notes(), expected); assert.equal(Boolean(run.onsets.draft), false); assert.equal(run.panel.pending, false); assert.equal(run.panel.targetLineIndex, null);
  }
  // 线没变：落到锁定的第 2 根上（不是分析期间切过去的线），预览（草稿）和生成（正式落谱）都一样。
  for (const apply of [false, true]) {
    const run = await preview(() => {}, apply); const task = run.panel.analyze({ apply }); await run.begun.promise;
    run.session.selectLine(0); run.release.resolve(); await task;
    assert.deepEqual(run.notes(), [[50], [50, 0], [50]], `apply=${apply}`); assert.equal(run.panel.pending, false); assert.equal(run.panel.targetLineIndex, null);
    assert.equal(run.panel.statusText, t(apply ? 'audio-noteforge.s1c9f5a3' : 'audio-noteforge.s4d8b2f6', apply ? { p0: 1, p1: 0 } : { p0: 1 }));
  }
});
