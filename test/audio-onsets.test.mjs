import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AudioOnsetService, installAudioOnsets } from '../desktop/audio-onsets.mjs';
import { LocalOnsetDetector, onsetAudioWindow } from '../src/platform/audio-onsets.mjs';
import { selectOnsetPeaks, estimateOnsetBpms } from '../src/core/audio-onsets.mjs';
import { AudioOnsets } from '../src/application/audio-onsets.mjs';
import { ManualSaveQueue } from '../src/application/manual-save.mjs';
import { ProjectEditClock } from '../src/platform/project-edit-clock.mjs';
import { message, t } from '../src/i18n.mjs';
import { noteforgePlacementXs, placeNoteforgeNotes, selectNoteforgePeaks } from '../src/core/noteforge.mjs';
import { AudioSources } from '../src/application/audio-sources.mjs';
import { AgentCommands } from '../src/core/agent-commands.mjs';
import { createAgentEditorCommands } from '../src/application/agent-editor.mjs';
import { EditorSession } from '../src/application/session.mjs';
import { CollaborationClient } from '../src/application/collaboration-client.mjs';
import { CollaborationPanel } from '../src/ui/collaboration.mjs';
import { LargeChartEditor } from '../src/application/large-chart-editor.mjs';
import { beatValue, fromNumber } from '../src/core/beat.mjs';
import { applyBatchAction, nudgeSelection } from '../src/application/batch-edit.mjs';
import { deleteLine, reorderLine } from '../src/application/line-commands.mjs';
import { copyObjects, cutObjects, pasteObjects } from '../src/application/clipboard.mjs';
import { agentTapNotes } from '../src/core/agent-chart.mjs';
import { serializeChart } from '../src/core/chart.mjs';
import { readZip } from '../src/platform/archive.mjs';

const audio = (samples, sampleRate = 12000) => { const channels = Array.isArray(samples) ? samples : [samples]; return { sampleRate, numberOfChannels: channels.length, length: channels[0].length, duration: channels[0].length / sampleRate, getChannelData: index => channels[index] }; };

test('模型候选按显著性、边界与间隔筛选，不重复添加平顶峰；弱音阈值可调整', () => {
  const salience = new Float32Array(300); salience[20] = .8; salience[24] = .9; salience[60] = .1; salience[100] = salience[101] = .7; salience[200] = .9;
  const raw = { salience, startSeconds: 1, frameRate: 100 }, options = { startSeconds: 1.2, endSeconds: 3, minGap: .08, minConfidence: .15 };
  assert.deepEqual(selectOnsetPeaks(raw, options).map(entry => entry.seconds), [1.24, 2]);
  assert.deepEqual(selectOnsetPeaks(raw, { ...options, minConfidence: .05 }).map(entry => entry.seconds), [1.24, 1.6, 2]);
  assert.throws(() => selectOnsetPeaks(raw, { ...options, minConfidence: NaN }), /无效/);
  assert.equal(selectOnsetPeaks({ ...raw, salience: new Float32Array(300) }, options).length, 0); assert.deepEqual(estimateOnsetBpms(new Float32Array(300), 100), []);
});

test('输入只包含所需上下文，反相立体声不相消，时间原点保留，取消先于上传', async () => {
  const samples = new Float32Array(60000).fill(.4), buffer = audio([samples, Float32Array.from(samples, value => -value)]), result = await onsetAudioWindow(buffer, 2, 3);
  assert.equal(result.startSeconds, 1); assert.equal(result.samples.length, 36000); assert.equal(result.channelMode, 'strongest-channel'); assert.ok(result.samples[0] > .39);
  const controller = new AbortController(); controller.abort(); await assert.rejects(onsetAudioWindow(buffer, 2, 3, controller.signal), { name: 'AbortError' });
  await assert.rejects(onsetAudioWindow(buffer, -1, 2), /区间/); await assert.rejects(new LocalOnsetDetector(null).call('probe'), /桌面端/);
});

test('模型推理缓存和门限筛选分离，失败不静默回退，已有请求可取消', async () => {
  const buffer = audio(new Float32Array(36000)), raw = { salience: new Float32Array(300), frameRate: 100, startSeconds: 0, device: 'cpu', version: '.1' }; raw.salience[100] = .6; raw.salience[150] = .12;
  let runs = 0; const detector = { bridge: {}, analyze: async () => { runs++; return raw; } }, onsets = new AudioOnsets({ detector });
  const first = await onsets.analyze(buffer, { startSeconds: 0, endSeconds: 3 }); assert.equal(first.peaks.length, 1);
  const second = await onsets.analyze(buffer, { startSeconds: 0, endSeconds: 3, minConfidence: .1 }); assert.equal(second.peaks.length, 2); assert.equal(second.cacheHit, true); assert.equal(runs, 1);
  await assert.rejects(onsets.analyze(buffer, { startSeconds: 0, endSeconds: 3, focus: 'melody' }), /完整频谱/);
  const failing = new AudioOnsets({ detector: { bridge: {}, analyze: async () => { throw Error('model unavailable'); } } }); await assert.rejects(failing.analyze(buffer, { startSeconds: 0, endSeconds: 3 }), /model unavailable/); assert.equal(failing.busy, false);
  const controller = new AbortController(); controller.abort(); await assert.rejects(onsets.analyze(buffer, { startSeconds: 0, endSeconds: 3 }, controller.signal), { name: 'AbortError' });
  onsets.configure({ detector: 'flux' }); assert.equal(onsets.options.minConfidence, .35); onsets.configure({ detector: 'ddc' }); assert.equal(onsets.options.minConfidence, .15);
});

test('NoteForge 分析缓存键按运行环境区分：CLI 模式带 root/python/device，换任一项都不命中旧缓存；纯网页模式才看 url', async context => {
  context.after(() => { delete globalThis.rpenNoteforge; });
  // 结果留空：缓存命中在选峰之前就能观察到，不依赖 selectNoteforgePeaks。
  const buffer = audio(new Float32Array(36000)), raw = { notes: [], mode: 'phira' };
  let runs = 0; const noteforge = { analyze: async () => { runs++; return raw; } }, base = { detector: 'noteforge', noteforgeRoot: '/opt/noteforge-infer', noteforgePython: 'python', noteforgeDevice: 'auto' };
  const changed = { noteforgeRoot: '/opt/other-infer', noteforgePython: 'python3', noteforgeDevice: 'cuda' };
  // 桌面版注入了 rpenNoteforge.run：CLI 可用。
  globalThis.rpenNoteforge = { run: () => {} };
  const cli = new AudioOnsets({ noteforge });
  assert.equal((await cli.analyze(buffer, base)).cacheHit, false); assert.equal((await cli.analyze(buffer, base)).cacheHit, true); assert.equal(runs, 1);
  assert.equal((await cli.analyze(buffer, { ...base, noteforgeRoot: changed.noteforgeRoot })).cacheHit, false, '换 root 不命中旧缓存');
  assert.equal((await cli.analyze(buffer, { ...base, noteforgeRoot: changed.noteforgeRoot, noteforgePython: changed.noteforgePython })).cacheHit, false, '换 python 不命中旧缓存');
  assert.equal((await cli.analyze(buffer, { ...base, ...changed })).cacheHit, false, '换 device 不命中旧缓存'); assert.equal(runs, 4);
  assert.equal((await cli.analyze(buffer, { ...base, ...changed, noteforgeUrl: 'http://127.0.0.1:8809' })).cacheHit, true, 'CLI 模式下 url 不参与请求，改它不该让缓存失效'); assert.equal(runs, 4);
  // 最小间隔、最多多押数要等缓存之后由 selectNoteforgePeaks 应用，Tap 占比根本不发给 CLI：改这三项不能重跑整段推理。
  assert.equal((await cli.analyze(buffer, { ...base, ...changed, minGap: .5, noteforgeMaxChord: 6, noteforgeTapRatio: .9 })).cacheHit, true, '缓存之后的参数改了不该重跑'); assert.equal(runs, 4);
  // 纯网页模式：走 HTTP 服务，只看 url。
  delete globalThis.rpenNoteforge;
  const web = new AudioOnsets({ noteforge });
  assert.equal((await web.analyze(buffer, base)).cacheHit, false); assert.equal((await web.analyze(buffer, base)).cacheHit, true); assert.equal(runs, 5);
  assert.equal((await web.analyze(buffer, { ...base, ...changed })).cacheHit, true, '网页模式不跑 CLI，换 root/python/device 仍命中'); assert.equal(runs, 5);
  assert.equal((await web.analyze(buffer, { ...base, noteforgeUrl: 'http://127.0.0.1:8809' })).cacheHit, false, '换 url 不命中旧缓存'); assert.equal(runs, 6);
});

test('学习型采音共用谱面延迟与线倍率，切换音源使审批失效且一次撤销重做', async () => {
  const original = audio(new Float32Array(60000)), stem = audio(new Float32Array(24000)), transport = { buffer: original, ensureContext: () => ({ decodeAudioData: async () => stem, createBuffer: (channels, length, rate) => audio(new Float32Array(length), rate) }) }, sources = new AudioSources(() => transport, { separator: {} }), id = await sources.import(new Uint8Array(4), 'drums.wav');
  const raw = { salience: new Float32Array(200), frameRate: 100, startSeconds: 0, device: 'cpu' }; for (const index of [50, 100, 150]) raw.salience[index] = .8;
  const onsets = new AudioOnsets({ detector: { bridge: {}, analyze: async () => raw } }), session = new EditorSession(); session.chart.META.offset = 250; session.chart.judgeLineList[0].bpmfactor = 2;
  const editor = { session, get chart() { return session.chart; }, hasDocument: true, audio: transport, audioSources: sources, audioOnsets: onsets, timeline: { layer: 0 }, currentBeat: () => 0, chartSeconds: () => 0, noiseEditor: { selected: -1, selection: new Set() }, globalEvents: { document: { types: [] } }, assets: new Map(), commit: (label, chart) => session.commit(label, chart) };
  const commands = new AgentCommands(), adapter = createAgentEditorCommands(commands, editor), execute = (name, args, context = {}) => commands.execute(name, args, { permission: 'full', ...context });
  assert.equal((await execute('audio_detector', {})).result.options.detector, 'ddc');
  const analysisArgs = { line: 0, start: .1, end: 1.7, source: id, detector: 'ddc' }, args = { ...analysisArgs, division: 4, quantization: 'none' }, analyzed = (await execute('audio_analyze', analysisArgs)).result;
  assert.deepEqual(analyzed.peaks.map(peak => peak.seconds), [.5, 1, 1.5]); assert.deepEqual(analyzed.peaks.map(peak => peak.beat), [.25, .75, 1.25]);
  const result = await execute('audio_taps', { ...args, revision: adapter.revision() }); assert.equal(result.result.added, 3); assert.deepEqual(session.notes.map(note => beatValue(note.startTime)), [.25, .75, 1.25]); session.travel('undo'); assert.equal(session.notes.length, 0); session.travel('redo'); assert.equal(session.notes.length, 3); session.travel('undo');
  await assert.rejects(execute('audio_taps', { ...args, revision: adapter.revision() }, { permission: 'ask', approve: async () => { await sources.select(id); return true; } }), /状态已变化/); assert.equal(session.notes.length, 0);
});

test('排键模型的 X 原样取用，缺一个就报错而不是静默落到位置 X', () => {
  assert.deepEqual(noteforgePlacementXs([{ x: 250 }, { x: 300 }]), [250, 300]);
  assert.throws(() => noteforgePlacementXs([{ x: 250 }, { x: null }]), /排键/);
  const onsets = new AudioOnsets({ getSession: () => new EditorSession() });
  onsets.applyPeaks([{ seconds: 0 }, { seconds: 0 }], { lineIndex: 0, xs: [250, 300], draft: true });
  assert.deepEqual(onsets.draft.notes.map(note => note.positionX), [250, 300]);
});

test('NoteForge 选峰非空 notes 正常返回，Hold 带上 endSeconds，范围外音符按 endSeconds 过滤', () => {
  const notes = [{ time_ms: 1500, type: 'tap', x: 100 }, { time_ms: 2000, type: 'hold', end_ms: 3200, x: 200 }, { time_ms: 9000, type: 'tap', x: 300 }];
  const peaks = selectNoteforgePeaks(notes, { startSeconds: 0, endSeconds: 5 });
  assert.deepEqual(peaks.map(peak => peak.seconds), [1.5, 2]);
  assert.equal(peaks[0].type, 'tap'); assert.equal('endSeconds' in peaks[0], false);
  assert.equal(peaks[1].type, 'hold'); assert.equal(peaks[1].endSeconds, 3.2);
});

test('NoteForge 采音按开关吸附到当前编辑区网格，关闭后保留原始时刻', () => {
  const grid = () => ({ division: 4 });
  const snapped = new AudioOnsets({ getSession: () => new EditorSession(), getGrid: grid });
  snapped.applyPeaks([{ seconds: .12 }, { seconds: .38 }], { lineIndex: 0, draft: true, snap: true });
  assert.deepEqual(snapped.draft.notes.map(note => beatValue(note.startTime)), [.25, .75]);
  snapped.discardDraft();
  const off = new AudioOnsets({ getSession: () => new EditorSession(), getGrid: grid });
  off.configure({ noteforgeSnap: false });
  off.applyPeaks([{ seconds: .13 }], { lineIndex: 0, draft: true, snap: true });
  assert.equal(beatValue(off.draft.notes[0].startTime), .26);
});

test('NoteForge 落点统一丢掉负拍：谱面偏移之前的候选开不开吸附、带不带 xs、是不是多押都不落，并计入跳过', () => {
  // 谱面偏移 2 s，120 BPM 下是第 4 拍：0.5 s / 1 s 落在 -3 / -2 拍，2.5 s 是第 1 拍。
  const grid = () => ({ division: 4 });
  const placed = (peaks, options) => { const session = new EditorSession(); session.chart.META.offset = 2000; return { session, result: new AudioOnsets({ getSession: () => session, getGrid: grid }).applyPeaks(peaks, { lineIndex: 0, draft: true, dropNegative: true, ...options }) }; };
  const peaks = [{ seconds: .5 }, { seconds: 1 }, { seconds: 2.5 }];
  for (const snap of [true, false]) {
    const { session, result } = placed(peaks, { snap });
    // 修复前开吸附会整段塌到第 0 拍，关吸附则把负拍音符直接落到谱面上。
    assert.deepEqual([result.added, result.skipped, result.candidates], [1, 2, 3], `snap=${snap}`);
    assert.deepEqual(draftNotes(session).map(note => beatValue(note.startTime)), [1], `snap=${snap}`);
  }
  // 紧挨第 0 拍之前的候选开吸附时吸到第 0 拍本身，照常落下；关吸附时是负拍，丢掉。
  assert.deepEqual(draftNotes(placed([{ seconds: 1.95 }], { snap: true }).session).map(note => beatValue(note.startTime)), [0]);
  assert.throws(() => placed([{ seconds: 1.95 }], { snap: false }), /没有可落成音符的候选/);
  // xs 按原候选对齐：丢掉前两个后，第 3 个仍用自己的 x。
  const xs = placed(peaks, { xs: [0, 100, 200] });
  assert.deepEqual([xs.result.added, xs.result.skipped], [1, 2]); assert.equal(draftNotes(xs.session)[0].positionX, 200);
  // 多押只看留下的候选：偏移前的一对整体丢掉，第 1 拍的多押照常摆开。
  const chord = placed([{ seconds: .5 }, { seconds: .5 }, { seconds: 2.5 }, { seconds: 2.5 }]);
  assert.deepEqual([chord.result.added, chord.result.skipped, chord.result.candidates], [2, 2, 4]);
  assert.deepEqual(draftNotes(chord.session).map(note => [beatValue(note.startTime), note.positionX]), [[1, -100], [1, 100]]);
  // 从负拍起头的 Hold 一起丢掉。
  assert.deepEqual(placed([{ seconds: 1, type: 'hold', endSeconds: 3 }, { seconds: 2.5 }]).result, { added: 1, skipped: 1, candidates: 2 });
});

test('NoteForge 返回的 Flick 和 Drag 会保留键型，不会全都落成 Tap', () => {
  const single = new AudioOnsets({ getSession: () => new EditorSession() });
  single.applyPeaks([{ seconds: .5, type: 'flick' }], { lineIndex: 0, draft: true });
  assert.equal(single.draft.notes[0].type, 3);
  single.discardDraft();
  const chord = new AudioOnsets({ getSession: () => new EditorSession() });
  chord.applyPeaks([{ seconds: .5, type: 'flick' }, { seconds: .5, type: 'drag' }], { lineIndex: 0, draft: true });
  assert.deepEqual(chord.draft.notes.map(note => note.type), [3, 4]);
  chord.configure({ noteforgeFlickRatio: .3, noteforgeDragRatio: null });
  assert.equal(chord.options.noteforgeFlickRatio, .3);
  assert.throws(() => chord.configure({ noteforgeDragRatio: 7 }), /占比/);
  assert.throws(() => chord.configure({ noteforgeFlickRatio: 1, noteforgeDragRatio: 1 }), /不能超过/);
  assert.throws(() => chord.configure({ noteforgeHoldRatio: .5, noteforgeFlickRatio: .5, noteforgeDragRatio: .5 }), /不能超过/);
  assert.throws(() => chord.configure({ noteforgeTapRatio: .5, noteforgeHoldRatio: .3, noteforgeFlickRatio: .3, noteforgeDragRatio: .3 }), /不能超过/);
});

test('NoteForge 重复预览→保留：同拍同 x 已有正式 Flick/Drag 时不再叠放，去重只看位置不看键型', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  // 第一轮草稿保留后，Flick/Drag 成为正式音符。
  const peaks = [{ seconds: .5, type: 'flick' }, { seconds: 1, type: 'drag' }];
  assert.equal(onsets.applyPeaks(peaks, { lineIndex: 0, xs: [250, 300], draft: true }).added, 2);
  assert.equal(onsets.keepDraft(), 2); assert.deepEqual(draftNotes(session).map(note => note.type), [3, 4]);
  // 第二轮再遇到同样的候选：同位置已有正式音符就跳过，只有新位置落得下来。
  const again = onsets.applyPeaks([...peaks, { seconds: 1.5, type: 'tap' }], { lineIndex: 0, xs: [250, 300, 250], draft: true });
  assert.deepEqual([again.added, again.skipped], [1, 2]);
  assert.deepEqual(onsets.draft.notes.map(note => [beatValue(note.startTime), note.positionX, note.type]), [[3, 250, 1]]);
  // 占用按位置算：正式 Tap/Hold 挡住后来的 Flick/Drag，正式 Flick/Drag 也挡住后来的 Tap/Hold。
  onsets.applyPeaks([{ seconds: 0, type: 'tap' }, { seconds: 1.5, type: 'hold', endSeconds: 2 }], { lineIndex: 0, xs: [0, 0], draft: true });
  assert.equal(onsets.keepDraft(), 2);
  const placed = placeNoteforgeNotes(session.chart, 0, [
    { beat: 0, x: 0, type: 'flick' }, { beat: 3, x: 0, type: 'drag' },
    { beat: 1, x: 250, type: 'tap' }, { beat: 2, x: 300, type: 'hold', endBeat: 3 },
    { beat: 5, x: 0, type: 'drag' },
  ]);
  assert.deepEqual(placed.added.map(note => [beatValue(note.startTime), note.positionX, note.type]), [[5, 0, 4]]);
});

test('NoteForge 不排键时重复预览→保留：无 xs 路径上同拍同 x 已有正式 Flick/Drag，同样不再叠放', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  const peaks = [{ seconds: .5, type: 'flick' }, { seconds: 1, type: 'drag' }];
  assert.equal(onsets.applyPeaks(peaks, { lineIndex: 0, draft: true }).added, 2);
  assert.equal(onsets.keepDraft(), 2); assert.deepEqual(draftNotes(session).map(note => note.type), [3, 4]);
  // 第二轮再遇到同样的候选：同位置已有正式 Flick/Drag 就跳过，只有新拍落得下来。
  const again = onsets.applyPeaks([...peaks, { seconds: 1.5, type: 'tap' }], { lineIndex: 0, draft: true });
  assert.deepEqual([again.added, again.skipped], [1, 2]);
  assert.deepEqual(onsets.draft.notes.map(note => [beatValue(note.startTime), note.type]), [[3, 1]]);
});

test('NoteForge 排键/多押共用的 placeNoteforgeNotes 同样不在同 x 已有正式 Hold 的身体和端点里落音符：Hold 外、不同 x、只有假 Hold 的 x 照常落', () => {
  const session = new EditorSession();
  // 正式 Hold：x=0 和 x=300 上都是第 1–5 拍；x=100 上只有用户自己的假 Hold，不占位。
  session.insertNotes([session.createNote(2, 1, 0, 5), session.createNote(2, 1, 300, 5), Object.assign(session.createNote(2, 1, 100, 5), { isFake: 1 })]); session.selection.clear();
  const placed = placeNoteforgeNotes(session.chart, 0, [
    // x=0 的 Hold 身体：Tap/Flick/Drag/Hold 一律跳过（修复前这几条都会插进 Hold 里）。
    { beat: 2, x: 0, type: 'tap' }, { beat: 3, x: 0, type: 'flick' }, { beat: 4, x: 0, type: 'drag' }, { beat: 2, x: 0, type: 'hold', endBeat: 3 },
    // 端点也占位，和 agentTapNotes 一致：首拍本来就是同拍同 x，尾拍只靠区间检查挡住。
    { beat: 1, x: 0, type: 'tap' }, { beat: 5, x: 0, type: 'tap' },
    // 另一个 x 的 Hold 同样只管自己那个 x。
    { beat: 2, x: 300, type: 'tap' },
    // 同一拍但不在同 x 的 Hold 里：不同 x 照常落，只有假 Hold 的 x 也照常落。
    { beat: 2, x: 200, type: 'tap' }, { beat: 2, x: 100, type: 'drag' },
    // x=0 上 Hold 之外（之前/之后）照常落。
    { beat: 0, x: 0, type: 'tap' }, { beat: 6, x: 0, type: 'flick' },
  ]);
  assert.deepEqual(placed.added.map(note => [beatValue(note.startTime), note.positionX, note.type]), [[2, 200, 1], [2, 100, 4], [0, 0, 1], [6, 0, 3]]);
  assert.equal(placed.count, 4);
  // 判定与不排键的 agentTapNotes 一致：同一张谱在 x=0 上只有第 0 拍和第 6 拍落得下来。
  assert.deepEqual(agentTapNotes(session.chart, 0, [2, 5, 0, 6], 0).added.map(note => beatValue(note.startTime)), [0, 6]);
});

test('NoteForge 排键（xs）路径：落点落在同 x 已有正式 Hold 里就跳过并计入 skipped，不同 x 的 Hold 不影响，全被挡住时报没有可落的候选', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  // x=0 和 x=300 上第 1–5 拍已有正式 Hold；120 BPM 半秒一拍。
  session.insertNotes([session.createNote(2, 1, 0, 5), session.createNote(2, 1, 300, 5)]); session.selection.clear();
  // 第 2/3/4 拍落在 x=0 的 Hold 里（Tap/Flick/Drag 都跳过），Hold 自己落进 x=300 的 Hold 里也跳过；同一拍 x=100 照常落；第 6 拍在 Hold 外照常落。
  const result = onsets.applyPeaks([{ seconds: 1, type: 'tap' }, { seconds: 1.5, type: 'flick' }, { seconds: 2, type: 'drag' }, { seconds: 1, type: 'tap' }, { seconds: 3, type: 'tap' }, { seconds: 1, type: 'hold', endSeconds: 1.5 }], { lineIndex: 0, xs: [0, 0, 0, 100, 0, 300], draft: true });
  assert.deepEqual([result.added, result.skipped, result.candidates], [2, 4, 6]);
  assert.deepEqual(onsets.draft.notes.map(note => [beatValue(note.startTime), note.positionX, note.type]), [[2, 100, 1], [6, 0, 1]]);
  // 全部落在 Hold 里：和全部同拍同 x 一样报“没有可落的候选”，不是落 0 个还报成功。
  assert.throws(() => onsets.applyPeaks([{ seconds: 1 }], { lineIndex: 0, xs: [0], draft: true }), /没有可落成音符的候选/);
});

test('NoteForge 多押路径：同一时刻的多押摆开后，落在同 x 已有正式 Hold 里的那个跳过并计入 skipped，Hold 另一侧和 Hold 外的照常落', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  // 双押默认摆在 x=-100 / 100；x=-100 上第 1–5 拍已有正式 Hold。
  session.insertNotes([session.createNote(2, 1, -100, 5)]); session.selection.clear();
  // 第 3 拍的双押：x=-100 的 Flick 在 Hold 里跳过，x=100 的 Drag 照常落；第 4 拍同理；第 6 拍的双押在 Hold 外，两个都落。
  const result = onsets.applyPeaks([{ seconds: 1.5, type: 'flick' }, { seconds: 1.5, type: 'drag' }, { seconds: 2, type: 'tap' }, { seconds: 2, type: 'tap' }, { seconds: 3, type: 'tap' }, { seconds: 3, type: 'tap' }], { lineIndex: 0, draft: true });
  assert.deepEqual([result.added, result.skipped, result.candidates], [4, 2, 6]);
  assert.deepEqual(onsets.draft.notes.map(note => [beatValue(note.startTime), note.positionX, note.type]), [[3, 100, 4], [4, 100, 1], [6, -100, 1], [6, 100, 1]]);
});

test('NoteForge 返回的 Tap 和 Hold 也会保留键型，Hold 用 end_ms 做尾拍', () => {
  const onsets = new AudioOnsets({ getSession: () => new EditorSession() });
  const placed = onsets.applyPeaks([{ seconds: .5, type: 'tap' }, { seconds: 1, type: 'hold', endSeconds: 1.5 }, { seconds: 2, type: 'flick' }], { lineIndex: 0, draft: true });
  assert.deepEqual(onsets.draft.notes.map(note => note.type), [1, 2, 3]);
  assert.equal(beatValue(onsets.draft.notes[1].startTime), 2); assert.equal(beatValue(onsets.draft.notes[1].endTime), 3);
});

test('草稿绑定生成它的谱面会话，切谱后不会改到新谱，保存快照也会滤掉橙色草稿', () => {
  let current = new EditorSession(); const onsets = new AudioOnsets({ getSession: () => current });
  const placed = onsets.applyPeaks([{ seconds: 0 }], { lineIndex: 0, draft: true });
  assert.equal(placed.added, 1); assert.equal(current.chart.judgeLineList[0].notes[0].isFake, 1);
  const clean = onsets.chartWithoutDraft(current.chart);
  assert.equal(clean.judgeLineList[0].notes.length, 0); assert.equal(current.chart.judgeLineList[0].notes.length, 1);
  current = new EditorSession();
  assert.throws(() => onsets.keepDraft(), /谱面已切换/);
  assert.equal(onsets.draft, null); assert.equal(current.chart.judgeLineList[0].notes.length, 0);
});

const draftNotes = session => session.chart.judgeLineList[0].notes;
const isFake = note => Number(note.isFake) === 1;
// 用户自己的假音符，颜色碰巧和 NoteForge 草稿一样。
const ownFake = (session, beat, positionX) => Object.assign(session.createNote(1, beat, positionX), { isFake: 1, alpha: 128, color: [255, 170, 70] });
// 走真实编辑路径改草稿音符：批量镜像、方向键位移、属性面板改键型（transformSelection）、拖动（movedNote 的展开写法）。
// 每一步都是 { ...note } 生成新对象，startTime / positionX / type 都会变。
const editDraft = session => {
  session.selection = new Set([0, 1]); applyBatchAction(session, 'MirrorY', 11);
  session.selection = new Set([0, 1]); nudgeSelection(session, 'ArrowDown', 4, 11);
  session.transformSelection('type', note => ({ ...note, type: 3 }));
  session.selection = new Set([2]);
  session.transformSelection('drag', note => ({ ...note, positionX: note.positionX - 40, startTime: fromNumber(beatValue(note.startTime) + .25), endTime: fromNumber(beatValue(note.endTime) + .25) }));
  session.selection.clear();
};
const formal = note => Number(note.isFake) === 0 && note.alpha === 255 && note.color === undefined;

test('NoteForge 草稿保留后撤销：假音符回到谱面时重新认出草稿，保留入口恢复并能再次保留，保存快照不写假音符', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session }); let changes = 0;
  onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }], { lineIndex: 0, draft: true });
  assert.equal(onsets.keepDraft(), 2); assert.equal(onsets.draft, null); assert.equal(draftNotes(session).some(isFake), false);
  onsets.addEventListener('change', () => { changes++; });
  session.travel('undo');
  assert.equal(draftNotes(session).length, 2); assert.equal(draftNotes(session).every(isFake), true);
  assert.equal(onsets.draft?.notes.length, 2, '撤销后应重新识别出草稿');
  assert.equal(changes, 1, '应通知面板重新渲染出保留/放弃入口');
  assert.equal(onsets.chartWithoutDraft(session.chart).judgeLineList[0].notes.length, 0); assert.equal(draftNotes(session).length, 2);
  assert.equal(onsets.keepDraft(), 2); assert.equal(draftNotes(session).some(isFake), false); assert.equal(onsets.draft, null);
});

test('NoteForge 草稿放弃后撤销：草稿重新出现，放弃入口恢复并能再次放弃', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }], { lineIndex: 0, draft: true });
  assert.equal(onsets.discardDraft(), 2); assert.equal(onsets.draft, null); assert.equal(draftNotes(session).length, 0);
  session.travel('undo');
  assert.equal(draftNotes(session).length, 2); assert.equal(draftNotes(session).every(isFake), true);
  assert.equal(onsets.draft?.notes.length, 2, '撤销后应重新识别出草稿');
  assert.equal(onsets.chartWithoutDraft(session.chart).judgeLineList[0].notes.length, 0);
  assert.equal(onsets.discardDraft(), 2); assert.equal(draftNotes(session).length, 0); assert.equal(onsets.draft, null);
});

test('保存快照无论 this.draft 是否为空都滤掉 NoteForge 的 isFake 草稿：靠对象身份认音符，值变了也认得出，不动用户自己的假音符', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  onsets.applyPeaks([{ seconds: 0 }], { lineIndex: 0, draft: true });
  // 草稿对象还在谱面里但值已变化：只按值匹配会漏掉，凭对象身份仍应认出。
  draftNotes(session)[0].positionX = 123;
  assert.equal(onsets.chartWithoutDraft(session.chart).judgeLineList[0].notes.length, 0, '值变化后仍按对象身份过滤');
  assert.equal(onsets.keepDraft(), 1, '值变化后仍能保留'); assert.equal(draftNotes(session)[0].positionX, 123); assert.equal(isFake(draftNotes(session)[0]), false);
  session.travel('undo'); assert.equal(onsets.draft?.notes.length, 1); assert.equal(isFake(draftNotes(session)[0]), true);
  onsets.draft = null;
  assert.equal(onsets.chartWithoutDraft(session.chart).judgeLineList[0].notes.length, 0, 'this.draft 为空时也要滤掉假音符');
  assert.equal(isFake(draftNotes(session)[0]), true, '过滤只作用于快照，不改谱面');
  // 用户自己的假音符（不是 NoteForge 的橙色草稿）和同位置的真音符不能被当成草稿删掉。
  const own = structuredClone(draftNotes(session)[0]); own.color = [0, 0, 255];
  const other = structuredClone(draftNotes(session)[0]); other.isFake = 0; delete other.color;
  const mixed = { ...session.chart, judgeLineList: [{ ...session.chart.judgeLineList[0], notes: [...draftNotes(session), own, other] }] };
  const clean = onsets.chartWithoutDraft(mixed);
  assert.deepEqual(clean.judgeLineList[0].notes, [own, other]); assert.equal(clean.judgeLineList[0].numOfNotes, 2); assert.equal(mixed.judgeLineList[0].notes.length, 3);
});

test('草稿随会话历史变化同步：撤销生成本身入口消失、重做恢复；谱面被整体克隆后按值兜底仍认得出；换谱后遗忘旧记录', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }], { lineIndex: 0, draft: true });
  session.travel('undo'); assert.equal(onsets.draft, null, '草稿不在谱面里就不该保留入口'); assert.equal(draftNotes(session).length, 0);
  session.travel('redo'); assert.equal(onsets.draft?.notes.length, 2); assert.equal(draftNotes(session).every(isFake), true);
  const original = draftNotes(session);
  session.commit('clone', structuredClone(session.chart));
  assert.equal(draftNotes(session).every((note, index) => note !== original[index]), true, '草稿对象已被整体克隆');
  assert.equal(onsets.draft?.notes.length, 2, '对象全被克隆后按值兜底重新识别'); assert.equal(onsets.keepDraft(), 2); assert.equal(draftNotes(session).some(isFake), false);
  session.travel('undo'); session.travel('undo');
  assert.equal(onsets.draft?.notes.length, 2); assert.equal(draftNotes(session).every(isFake), true); assert.equal(draftNotes(session)[0], original[0]);
  session.notify(); assert.equal(onsets.draft?.notes.length, 2, '谱面对象没变的通知不改变草稿状态');
  onsets.resetForChart(); assert.equal(onsets.draft, null); assert.equal(draftNotes(session).length, 0);
  assert.equal(onsets.chartWithoutDraft(session.chart), session.chart, '换谱后不再按旧记录过滤');
});

test('谱面没有假音符时直接跳过全部草稿档案，不逐条对账', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  for (let index = 0; index < 70; index++) {
    onsets.applyPeaks([{ seconds: index * .5 }], { lineIndex: 0, draft: true });
    assert.equal(onsets.keepDraft(), 1);
  }
  const records = onsets.drafts.get(session);
  assert.equal(records.length, 64, '旧档案仍按上限保留');
  assert.equal(draftNotes(session).some(isFake), false, '草稿全部转正');
  let scans = 0; const pick = onsets.pickDraft;
  onsets.pickDraft = (...args) => { scans++; return pick.apply(onsets, args); };
  session.commit('clone', structuredClone(session.chart));
  assert.equal(scans, 0, '没有假音符时不翻旧档案');
  assert.equal(onsets.chartWithoutDraft(session.chart), session.chart);
});

test('草稿音符被编辑（镜像、位移、改键型、拖动）后仍跟着草稿：保留时全部转成正式音符，编辑结果原样留下，保存快照不剩假音符', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }, { seconds: 1 }], { lineIndex: 0, xs: [100, 200, 300], draft: true });
  editDraft(session);
  const edited = draftNotes(session).map(note => [note.positionX, note.type, beatValue(note.startTime)]);
  assert.equal(edited.length, 3); assert.equal(draftNotes(session).every(isFake), true);
  // 修复前编辑过的音符值对不上快照：保留/放弃只处理到 1 个，快照里还剩 2 个 isFake。
  assert.ok(onsets.draft, '草稿入口不应消失');
  const clean = onsets.chartWithoutDraft(session.chart);
  assert.equal(clean.judgeLineList[0].notes.length, 0, '编辑过的草稿音符也要从保存快照里滤掉'); assert.equal(clean.judgeLineList[0].numOfNotes, 0);
  assert.equal(draftNotes(session).length, 3, '滤快照不改谱面');
  assert.equal(onsets.keepDraft(), 3);
  assert.deepEqual(draftNotes(session).map(note => [note.positionX, note.type, beatValue(note.startTime)]), edited, '保留的是编辑后的样子');
  assert.equal(draftNotes(session).length, 3); assert.equal(draftNotes(session).every(formal), true, '全部转成正式音符');
  assert.equal(session.chart.judgeLineList[0].numOfNotes, 3); assert.equal(onsets.draft, null);
});

test('草稿音符被编辑后点放弃：全部删除，一条橙色假音符都不留', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  session.insertNotes([session.createNote(1, 6, 0)]); session.selection.clear();
  onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }, { seconds: 1 }], { lineIndex: 0, xs: [100, 200, 300], draft: true });
  editDraft(session);
  assert.equal(onsets.discardDraft(), 3);
  assert.deepEqual(draftNotes(session).map(note => beatValue(note.startTime)), [6], '只删草稿，正式音符不动');
  assert.equal(session.chart.judgeLineList[0].numOfNotes, 1); assert.equal(onsets.draft, null);
  assert.equal(onsets.chartWithoutDraft(session.chart), session.chart);
});

test('编辑过的草稿撤销/重做后仍认出同一份草稿：撤销回到落谱时的对象、重做回到编辑结果，保留入口都在且能再次保留', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }], { lineIndex: 0, xs: [100, 200], draft: true });
  const record = onsets.draft;
  session.selection = new Set([0, 1]); applyBatchAction(session, 'MirrorY', 11); session.selection.clear();
  assert.equal(onsets.draft, record, '编辑不换草稿');
  session.travel('undo');
  assert.equal(onsets.draft, record, '撤销后还是这份草稿'); assert.deepEqual(draftNotes(session).map(note => note.positionX), [100, 200]); assert.equal(draftNotes(session).every(isFake), true);
  session.travel('redo');
  assert.equal(onsets.draft, record); assert.deepEqual(draftNotes(session).map(note => note.positionX), [-100, -200]); assert.equal(draftNotes(session).every(isFake), true);
  assert.equal(onsets.keepDraft(), 2); assert.equal(draftNotes(session).every(formal), true);
  session.travel('undo');
  assert.equal(onsets.draft, record, '撤销保留后草稿回来'); assert.equal(draftNotes(session).every(isFake), true);
  assert.equal(onsets.chartWithoutDraft(session.chart).judgeLineList[0].notes.length, 0);
  assert.equal(onsets.keepDraft(), 2); assert.equal(draftNotes(session).every(formal), true); assert.equal(onsets.draft, null);
});

test('标记丢失也不漏：谱面被整体克隆后凭延续识别，复制粘贴出的草稿副本也算草稿；已结束的草稿不会认领之后加进来的同色假音符', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }], { lineIndex: 0, xs: [100, 200], draft: true });
  session.selection = new Set([0]); applyBatchAction(session, 'MirrorY', 11); session.selection.clear();
  // Agent 改谱等路径会整谱 structuredClone：标记全丢，而且第一个音符的值已经对不上快照。
  session.commit('clone', structuredClone(session.chart));
  assert.equal(draftNotes(session).every(note => Object.getOwnPropertySymbols(note).length === 0), true, '克隆后音符上没有标记');
  assert.equal(onsets.draft?.notes.length, 2, '当前草稿跨谱面变化延续，入口不消失');
  assert.equal(onsets.chartWithoutDraft(session.chart).judgeLineList[0].notes.length, 0, '编辑过且没标记的也要滤掉');
  // 复制粘贴出来的副本：没有标记、值也对不上快照，但仍是橙色假音符。
  session.selection = new Set([1]); session.copy(); session.paste(4); session.selection.clear();
  assert.equal(draftNotes(session).length, 3); assert.equal(draftNotes(session).every(isFake), true);
  assert.equal(onsets.chartWithoutDraft(session.chart).judgeLineList[0].notes.length, 0);
  assert.equal(onsets.discardDraft(), 3); assert.equal(draftNotes(session).length, 0); assert.equal(onsets.draft, null);
  // 这份草稿已经结束：之后往这条线放的同色假音符是用户自己的，不滤、不认。
  session.insertNotes([ownFake(session, 0, 50)]); session.selection.clear();
  assert.equal(onsets.draft, null, '已结束的草稿不因新加的假音符复活');
  assert.equal(onsets.chartWithoutDraft(session.chart), session.chart, '已结束的草稿记录不认领新加的假音符');
});

test('落谱前就在线上的同色假音符是用户自己的：不转正、不删除、不从快照滤掉；多份草稿记录各认各的线，调线顺序后草稿跟着线走', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  session.insertNotes([ownFake(session, 0, 50)]); session.selection.clear();
  onsets.applyPeaks([{ seconds: .5 }, { seconds: 1 }], { lineIndex: 0, xs: [100, 200], draft: true });
  let clean = onsets.chartWithoutDraft(session.chart);
  assert.deepEqual(clean.judgeLineList[0].notes.map(note => note.positionX), [50], '快照只滤草稿'); assert.equal(clean.judgeLineList[0].numOfNotes, 1);
  assert.equal(onsets.discardDraft(), 2); assert.deepEqual(draftNotes(session).map(note => note.positionX), [50], '放弃不删用户自己的假音符');
  assert.equal(isFake(draftNotes(session)[0]), true);
  onsets.applyPeaks([{ seconds: .5 }], { lineIndex: 0, xs: [100], draft: true });
  assert.equal(onsets.keepDraft(), 1); assert.deepEqual(draftNotes(session).map(note => [note.positionX, isFake(note)]), [[50, true], [100, false]], '保留不转正用户自己的假音符');
  // 第二条线上放新草稿并编辑；第一条线的记录都已结束，线上的同色假音符不该被它认走。
  session.addLine(); session.insertNotes([ownFake(session, 0, 60)]); session.selection.clear();
  assert.equal(onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }], { lineIndex: 1, xs: [100, 200], draft: true }).added, 2);
  assert.equal(onsets.draft.lineIndex, 1);
  session.selection = new Set([1, 2]); applyBatchAction(session, 'MirrorY', 11); session.selection.clear();
  clean = onsets.chartWithoutDraft(session.chart);
  assert.deepEqual(clean.judgeLineList[0].notes.map(note => note.positionX), [50, 100], '第一条线不受影响');
  assert.deepEqual(clean.judgeLineList[1].notes.map(note => note.positionX), [60], '第二条线只滤掉草稿');
  // 把第二条线挪到最前面：登记的下标失效，草稿跟着自己的音符走。
  session.commit('reorder', reorderLine(session.chart, 1, 0));
  assert.equal(onsets.draft?.lineIndex, 1, '记录本身不变');
  clean = onsets.chartWithoutDraft(session.chart);
  assert.deepEqual(clean.judgeLineList[0].notes.map(note => note.positionX), [60], '挪到第一条的草稿照样滤掉');
  assert.deepEqual(clean.judgeLineList[1].notes.map(note => note.positionX), [50, 100], '原来第一条线上的假音符不被认走');
  assert.equal(onsets.keepDraft(), 2);
  assert.deepEqual(session.chart.judgeLineList[0].notes.map(note => [note.positionX, isFake(note)]), [[60, true], [-100, false], [-200, false]]);
  assert.deepEqual(session.chart.judgeLineList[1].notes.map(note => note.positionX), [50, 100]); assert.equal(onsets.draft, null);
});

test('分析中锁定落点判定线：落谱前核对线的身份，分析期间线被删除、调序、替换都报本地化错误且一个音符不落；线没变或只是内容被改照常落到锁定的线，多线模式一样', () => {
  const key = 'audio-noteforge.s6d1b3e8', refused = { message: t(key) };
  // 中英双语都有这条文案，不是回退出来的裸键。
  assert.match(message('zh-CN', key), /判定线被删除、调序或替换/); assert.match(message('en-US', key), /deleted, reordered or replaced/i);
  // 三条线各有一个音符，锁定第 index + 1 根（默认中间那条）。multi 开多线编辑，三条线都是多线目标。
  const fixture = (multi = false, index = 1) => {
    const session = new EditorSession(); session.addLine(); session.addLine();
    for (const line of [0, 1, 2]) { session.selectLine(line); session.insertNotes([session.createNote(1, line, 50)]); }
    session.selectLine(index); session.selection.clear();
    if (multi) { session.setMultiLineEnabled(true); session.addMultiLine(0); session.addMultiLine(2); }
    const onsets = new AudioOnsets({ getSession: () => session });
    return { session, onsets, locked: onsets.lockTarget(index), counts: () => session.chart.judgeLineList.map(line => line.notes.length) };
  };
  const place = (f, options = {}) => f.onsets.applyPeaks([{ seconds: .5 }, { seconds: 1 }], { lineIndex: f.locked.lineIndex, locked: f.locked, xs: [100, 200], draft: true, ...options });
  // 落谱必须被拒：草稿和正式落谱都报错，什么都不提交、不动草稿状态、每条线的音符数不变。
  const refusedBoth = (f, before, tag) => {
    const history = f.session.history.undoStack.length;
    assert.throws(() => place(f), refused, tag); assert.throws(() => place(f, { draft: false }), refused, tag + '（正式落谱）');
    assert.equal(Boolean(f.onsets.draft), false, tag); assert.equal(f.session.history.undoStack.length, history, tag); assert.deepEqual(f.counts(), before, tag);
  };
  const replaceLine = (f, line) => f.session.commit('replace', { ...f.session.chart, judgeLineList: f.session.chart.judgeLineList.map((current, index) => index === 1 ? line : current) });
  for (const multi of [false, true]) {
    const tag = multi ? '多线模式：' : '';
    assert.deepEqual(fixture(multi).session.targetLineIndices, multi ? [1, 0, 2] : [1]);
    // 线没变：落到锁定的第 2 根上，不碰别的线。
    const kept = fixture(multi), formal = fixture(multi);
    assert.equal(place(kept).added, 2, tag); assert.deepEqual(kept.counts(), [1, 3, 1], tag); assert.equal(kept.onsets.draft.lineIndex, 1, tag);
    assert.equal(place(formal, { draft: false }).added, 2, tag); assert.deepEqual(formal.counts(), [1, 3, 1], tag); assert.equal(Boolean(formal.onsets.draft), false, tag);
    // 分析期间只是改了这条线的内容（加音符）、或切到了别的线：还是同一条线，照常落到锁定的线上而不是当前选中的线。
    const edited = fixture(multi); edited.session.insertNotes([edited.session.createNote(1, 4, 300)]); edited.session.selectLine(0);
    assert.equal(place(edited).added, 2, tag); assert.deepEqual(edited.counts(), [1, 4, 1], tag + '线的内容变了也认得出');
    // 删除：锁在中间时下标被顶上来的线占住，锁在最后时下标失效——修复前分别落到顶上来的线和当前选中的线。
    const middle = fixture(multi); middle.session.commit('delete', deleteLine(middle.session.chart, 1)); refusedBoth(middle, [1, 1], tag + '删除锁定的线');
    const last = fixture(multi, 2); last.session.selectLine(0); last.session.commit('delete', deleteLine(last.session.chart, 2)); refusedBoth(last, [1, 1], tag + '删除最后一根');
    // 调序：第 1 根挪到第 2 根，下标 1 现在是另一条线。
    const swapped = fixture(multi); swapped.session.commit('reorder', reorderLine(swapped.session.chart, 0, 1)); refusedBoth(swapped, [1, 1, 1], tag + '调序');
    // 替换：换成内容一样的克隆，或换成一条新线。
    const cloned = fixture(multi); replaceLine(cloned, structuredClone(cloned.session.chart.judgeLineList[1])); refusedBoth(cloned, [1, 1, 1], tag + '替换成克隆');
    const fresh = fixture(multi); replaceLine(fresh, fresh.session.createLine('replacement')); refusedBoth(fresh, [1, 0, 1], tag + '替换成新线');
  }
  assert.throws(() => fixture().onsets.lockTarget(3), { message: t('audio-noteforge.s9a1d4e6') }, '没有这条线就不能锁定');
  // 核对在弃用旧草稿之前：落谱被拒时放在别的线上的草稿原样留着。
  const elsewhere = fixture(false, 2); assert.equal(elsewhere.onsets.applyPeaks([{ seconds: .25 }], { lineIndex: 0, xs: [80], draft: true }).added, 1);
  const record = elsewhere.onsets.draft; elsewhere.session.commit('delete', deleteLine(elsewhere.session.chart, 2));
  assert.throws(() => place(elsewhere), refused, '别处有草稿时同样拒绝'); assert.equal(elsewhere.onsets.draft, record, '被拒不弃用已有草稿'); assert.deepEqual(elsewhere.counts(), [2, 1], '草稿音符一个不少');
  // 标记挂在 Symbol 键上：克隆和序列化都不带走，谱面文件里不会多出任何字段。
  const tagged = fixture().session.chart.judgeLineList[1];
  assert.equal(Object.getOwnPropertySymbols(tagged).length, 1); assert.equal(Object.getOwnPropertySymbols(structuredClone(tagged)).length, 0); assert.equal(serializeChart(fixture().session.chart).includes('noteforge'), false);
  // 谱里残留的线 id（联机、超大谱留下来的）唯一时凭 id 认线，整谱克隆把标记丢了也照常落。
  const identified = fixture(); identified.session.commit('ids', { ...identified.session.chart, judgeLineList: identified.session.chart.judgeLineList.map((line, index) => ({ ...line, _rpenLargeLine: `line-${index}` })) });
  const locked = identified.onsets.lockTarget(1); identified.session.commit('clone', structuredClone(identified.session.chart));
  assert.equal(identified.onsets.applyPeaks([{ seconds: .5 }], { lineIndex: 1, locked, xs: [100], draft: true }).added, 1); assert.deepEqual(identified.counts(), [1, 2, 1]);
  // id 不唯一（普通谱面里复制线会连 id 一起复制）就不信 id，仍凭标记：调序后同 id 的副本顶上来也要报错。
  const duplicated = fixture(), [first, second, third] = duplicated.session.chart.judgeLineList; first._rpenLargeLine = second._rpenLargeLine = 'dup';
  duplicated.session.commit('ids', { ...duplicated.session.chart, judgeLineList: [first, second, third] });
  const stale = duplicated.onsets.lockTarget(1); duplicated.session.commit('reorder', reorderLine(duplicated.session.chart, 0, 1));
  assert.throws(() => duplicated.onsets.applyPeaks([{ seconds: .5 }], { lineIndex: 1, locked: stale, xs: [100], draft: true }), refused, '线 id 重复时调序'); assert.deepEqual(duplicated.counts(), [1, 1, 1]);
});

test('草稿标记挂在不落盘的地方：序列化和 structuredClone 都不带走它，也不多出任何字符串字段；共享落谱 helper 的非草稿路径不给音符挂东西', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  onsets.applyPeaks([{ seconds: 0 }], { lineIndex: 0, xs: [100], draft: true });
  const note = draftNotes(session)[0];
  assert.equal(Object.getOwnPropertySymbols(note).length, 1, '草稿音符只带一个 Symbol 标记');
  const plain = placeNoteforgeNotes(session.chart, 0, [{ beat: 3, x: 0 }]).added[0], taps = agentTapNotes(session.chart, 0, [5], 0).added[0];
  for (const added of [plain, taps]) {
    assert.equal(Object.getOwnPropertySymbols(added).length, 0); assert.equal(Object.keys(added).includes('color'), false);
    assert.equal(Number(added.isFake), 0); assert.equal(added.alpha, 255); assert.equal(added.type, 1);
  }
  assert.deepEqual(Object.keys(note).filter(key => key !== 'color'), Object.keys(plain), '草稿音符除 color 外与非草稿音符字段一致');
  const text = serializeChart(session.chart), saved = JSON.parse(text).judgeLineList[0].notes[0];
  assert.equal(text.includes('noteforge-draft'), false); assert.equal(Object.getOwnPropertySymbols(saved).length, 0);
  assert.deepEqual(Object.keys(saved), Object.keys(note), '写出的音符只有原有字段');
  assert.equal(Object.getOwnPropertySymbols(structuredClone(note)).length, 0, '克隆不带标记');
});

// app.mjs 依赖 DOM，这里把 save() 和它用到的 keepDrafts() 的源码抽出来放进沙箱，配上真实的 EditorSession / AudioOnsets / ManualSaveQueue 驱动。
const saveSandbox = async (session, onsets) => {
  const source = await readFile(new URL('../src/ui/app.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('async function keepDrafts() {'), end = source.indexOf('\nfunction validateCommit', start);
  assert.ok(start > 0 && end > start, '应能从 app.mjs 定位 save() 和草稿 helper');
  const writes = [], notices = [], keepLabel = t('audio-noteforge.s4b7d1a9'), keeps = () => session.history.undoStack.filter(command => command.label === keepLabel).length;
  const sandbox = {
    session, audioOnsets: onsets, t, structuredClone, crypto: globalThis.crypto,
    manualSaves: new ManualSaveQueue(async project => { writes.push(project); }, callback => callback()),
    projectEditClock: new ProjectEditClock({ getItem: () => '0', setItem() {} }),
    notify: (...args) => notices.push(args), status: () => {}, renderSession: () => {}, noiseEditor: { flush() {} }, checkpointEditTime: () => {},
    agentPanel: null, persistenceRequested: true, requestPersistence: async () => {}, storagePanel: { refresh: async () => {} },
    editorSkinSignal: () => {}, mods: undefined, reportError: () => {},
    chartName: 'test', versionRepoId: 'repo', assets: new Map(), assetFolders: new Set(),
    multiLineState: () => ({}), spatialLineState: () => ({}), multiLineStateStore: { rekey() {} }, spatialLineStateStore: { rekey() {} },
    libraryProject: null, noteLibrarySave: () => {}, assetDirty: false,
  };
  return { save: runInNewContext('(() => {' + source.slice(start, end) + '\nreturn save; })()', sandbox), writes, notices, keeps };
};

test('手动保存等效于保留 NoteForge 采音：save() 先把草稿转正式再写入，只提交一次，不丢音符，保存后谱面不为脏', async () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }], { lineIndex: 0, draft: true });
  const { save, writes, notices, keeps } = await saveSandbox(session, onsets);
  assert.equal(keeps(), 0);
  await save();
  assert.equal(writes.length, 1, '保存应完成一次写入');
  const saved = writes[0].chart.judgeLineList[0];
  assert.equal(saved.numOfNotes, 2, '草稿音符不能丢'); assert.equal(saved.notes.every(note => Number(note.isFake) !== 1 && note.alpha === 255 && note.color === undefined), true, '草稿应以正式音符写入');
  assert.equal(keeps(), 1, '保留只提交一次'); assert.equal(onsets.draft, null); assert.equal(session.history.dirty, false, '保存后谱面不应仍为未保存');
  assert.deepEqual(notices[0], [t('audio-noteforge.s7e3d9b1', { p0: 2 }), 'success']);
  await save();
  assert.equal(writes.length, 2); assert.equal(keeps(), 1, '再次保存不重复提交保留'); assert.equal(writes[1].chart.judgeLineList[0].numOfNotes, 2, '再次保存不丢音符');
});

test('手动保存前草稿被编辑过也一样：save() 把编辑过的草稿全部转正式再写入，写出的是一个不带 isFake 的正式音符', async () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }, { seconds: 1 }], { lineIndex: 0, xs: [100, 200, 300], draft: true });
  editDraft(session);
  const { save, writes, notices, keeps } = await saveSandbox(session, onsets);
  await save();
  const saved = writes[0].chart.judgeLineList[0];
  // 修复前只有没编辑过的那个被转正，另外 2 个以 isFake: 1 写进了工程。
  assert.equal(saved.numOfNotes, 3); assert.equal(saved.notes.every(note => Number(note.isFake) !== 1 && note.alpha === 255 && note.color === undefined), true, '写出的是正式音符');
  assert.deepEqual(saved.notes.map(note => [note.positionX, note.type, beatValue(note.startTime)]), draftNotes(session).map(note => [note.positionX, note.type, beatValue(note.startTime)]));
  assert.deepEqual(notices[0], [t('audio-noteforge.s7e3d9b1', { p0: 3 }), 'success']); assert.equal(keeps(), 1);
  assert.equal(onsets.draft, null); assert.equal(session.history.dirty, false);
});

// 超大谱夹具：真实的 LargeChartEditor 接一个假的文档后端（不依赖 SQLite 和 zip）。后端只实现编辑器用到的 page / edit / save，
// 响应同样经 structuredClone（模拟 IPC：page 回来的音符是带 _rpenLargeRef 的新对象，不带草稿标记）。hold() 卡住一次往返，让编辑器处于 busy。
// document.failNextEdit 置 true 后，下一次 edit 像工作线程失败那样抛错（只失败这一次）。
const largeFixture = async () => {
  const base = new EditorSession().chart, lines = base.judgeLineList.map((line, index) => ({ ...line, notes: [], numOfNotes: 0, _rpenLargeLine: `line-${index}` }));
  const document = {
    id: 'large-test', revision: 1, dirty: false, undo: [], redo: [], nextId: 1, calls: [], edits: [], saved: null, saveAs: null, failNextEdit: false,
    header: { ...base, judgeLineList: lines }, rows: lines.map(() => []),
    summary() { return { id: this.id, chart: this.header, revision: this.revision, total: this.rows.flat().length, lines: this.rows.map(rows => rows.length), undo: this.undo, redo: this.redo, dirty: this.dirty }; },
    page({ lines: wanted, start, end }) {
      const notes = [];
      for (const line of wanted) for (const row of this.rows[line]) if (beatValue(row.note.endTime) >= start && beatValue(row.note.startTime) <= end) notes.push({ line, note: { ...row.note, _rpenLargeRef: { id: row.id, count: 1, multi: false, selected: 0 } }, multi: false, selected: 0 });
      return { revision: this.revision, header: this.header, notes, lines: wanted, start, end };
    },
    edit({ revision, label, changes }) {
      if (revision !== this.revision) throw Error('谱面已改变');
      this.undo.push({ label }); this.redo = []; this.dirty = true; this.revision++;
      const result = [];
      for (const change of changes) {
        // 删除只带 id，排在 changes 末尾，没有 line。
        if (!change.note) { for (const rows of this.rows) { const index = rows.findIndex(row => row.id === change.id); if (index >= 0) rows.splice(index, 1); } continue; }
        const rows = this.rows[change.line], index = rows.findIndex(row => row.id === change.id);
        if (index < 0) { const row = { id: this.nextId++, note: change.note }; rows.push(row); result.push(row.id); }
        else { rows[index] = { ...rows[index], note: change.note }; result.push(rows[index].id); }
      }
      return { ...this.summary(), result };
    },
  };
  const session = new EditorSession(structuredClone(document.header)), errors = [];
  const call = async (method, _id, value) => {
    document.calls.push(method); if (method === 'edit') document.edits.push(value);
    if (method === 'edit' && document.failNextEdit) { document.failNextEdit = false; throw Error('工作线程编辑失败'); }
    if (method === 'page') return structuredClone(document.page(value));
    if (method === 'edit') return structuredClone(document.edit(value));
    if (method === 'save') { document.dirty = false; document.saved = structuredClone(document.rows); document.saveAs = value.saveAs; return structuredClone(document.summary()); }
    throw Error(`unexpected ${method}`);
  };
  const editor = new LargeChartEditor(session, structuredClone(document.summary()), call, { error: error => errors.push(error.message) });
  editor.range = { lines: [0], start: -8, end: 24 }; await editor.refresh();
  const hold = () => { let release; const gate = new Promise(resolve => { release = resolve; }); editor.run(() => gate); return async () => { release(); await editor.flush(); }; };
  return { session, editor, document, errors, hold, onsets: new AudioOnsets({ getSession: () => session }) };
};
const largeKeptFirst = document => assert.ok(document.edits.at(-1)?.label === t('audio-noteforge.s4b7d1a9') && document.calls.lastIndexOf('edit') < document.calls.indexOf('save'), '转正提交必须先于保存');
const savedNotes = document => document.saved[0].map(row => row.note);

test('超大谱：预览落草稿后 Ctrl+S 先转正再保存，写进工程的是正式音符；落谱往返还没结束就按 Ctrl+S 也一样', async () => {
  const { session, editor, document, errors, onsets } = await largeFixture();
  const { save, writes, notices } = await saveSandbox(session, onsets);
  onsets.applyPeaks([{ seconds: 4 }, { seconds: 5 }], { lineIndex: 0, xs: [300, 400], draft: true }); await editor.flush();
  assert.equal(onsets.draft?.notes.length, 2); assert.equal(draftNotes(session).every(isFake), true, '落谱后页面上是橙色草稿');
  await save();
  // 修复前 save() 在 keepDrafts() 之前就 return 了 largeDocument.save()：草稿行以 f=1 原样写进工程。
  largeKeptFirst(document);
  assert.ok(document.edits.at(-1).changes.every(change => formal(change.note)), '转正提交发出去的是正式音符');
  assert.deepEqual(savedNotes(document).map(note => [note.positionX, formal(note)]), [[300, true], [400, true]], '写进工程的不是 isFake 草稿');
  assert.deepEqual(notices, [[t('audio-noteforge.s7e3d9b1', { p0: 2 }), 'success'], ['超大谱工程已保存', 'success']]);
  assert.equal(onsets.draft, null); assert.equal(draftNotes(session).every(formal), true); assert.equal(writes.length, 0, '超大谱不进普通保存队列'); assert.deepEqual(errors, []);
  // 落谱的往返还在路上就按 Ctrl+S：这时页面上还没有草稿，保存要等往返结束、草稿换到页面上之后再转正。
  document.edits.length = 0; document.calls.length = 0; notices.length = 0;
  onsets.applyPeaks([{ seconds: 6 }, { seconds: 7 }], { lineIndex: 0, xs: [500, 600], draft: true });
  assert.equal(editor.busy, true); assert.equal(draftNotes(session).some(note => note.positionX === 500), false, '往返结束前页面上还没有新草稿');
  await save();
  largeKeptFirst(document);
  assert.deepEqual(savedNotes(document).map(note => [note.positionX, formal(note)]), [[300, true], [400, true], [500, true], [600, true]]);
  assert.deepEqual(notices, [[t('audio-noteforge.s7e3d9b1', { p0: 2 }), 'success'], ['超大谱工程已保存', 'success']]);
  assert.equal(onsets.draft, null); assert.equal(draftNotes(session).every(formal), true); assert.deepEqual(errors, []);
});

test('超大谱正忙时 Ctrl+S 不会绕过转正：保存先被拦住，等上一次往返结束再先转正再保存，期间不写盘、不报成功', async () => {
  const { session, editor, document, errors, onsets, hold } = await largeFixture();
  const { save, notices } = await saveSandbox(session, onsets);
  onsets.applyPeaks([{ seconds: 4 }, { seconds: 5 }], { lineIndex: 0, xs: [300, 400], draft: true }); await editor.flush();
  const release = hold(); document.calls.length = 0;
  const saving = save();
  // 只把 keepDrafts() 挪到前面也不够：转正提交会被拒（返回 false），保存等完往返后写进工程的还是没转正的草稿。
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.calls.includes('save'), false, '正忙时不写盘'); assert.equal(document.saved, null);
  assert.deepEqual(notices, [], '正忙时不报成功'); assert.equal(onsets.draft?.notes.length, 2, '草稿记录还在'); assert.equal(draftNotes(session).every(isFake), true);
  await release(); await saving;
  largeKeptFirst(document);
  assert.deepEqual(savedNotes(document).map(note => [note.positionX, formal(note)]), [[300, true], [400, true]], '写进工程的是转正后的正式音符');
  assert.deepEqual(notices, [[t('audio-noteforge.s7e3d9b1', { p0: 2 }), 'success'], ['超大谱工程已保存', 'success']]);
  assert.equal(onsets.draft, null); assert.equal(draftNotes(session).every(formal), true); assert.deepEqual(errors, []);
});

test('超大谱正忙时 session.commit 返回 false：落谱抛本地化错误、不设置 this.draft、不发编辑；保留抛错不报成功，放弃不报成功且入口保留', async () => {
  const { session, editor, document, errors, onsets, hold } = await largeFixture(), busy = { message: t('audio-noteforge.s28a7e3f') };
  let release = hold();
  // 修复前 commitPlaced 不看返回值：什么都没落，this.draft 却设置成新记录，状态栏报“已落 N 个”。
  const before = onsets.draft;
  assert.throws(() => onsets.applyPeaks([{ seconds: 4 }], { lineIndex: 0, draft: true }), busy);
  assert.throws(() => onsets.applyPeaks([{ seconds: 4 }], { lineIndex: 0 }), busy, '非草稿落谱同样不能报“已落 N 个”');
  assert.equal(onsets.draft, before, '被拒时不设置 this.draft'); assert.equal(document.calls.includes('edit'), false, '被拒的提交不该发给工作线程'); assert.equal(draftNotes(session).length, 0);
  await release();
  // 等页面换上草稿后再制造 busy：这时谱面上有草稿，保留/放弃的提交照样被拒。
  onsets.applyPeaks([{ seconds: 4 }, { seconds: 5 }], { lineIndex: 0, xs: [300, 400], draft: true }); await editor.flush();
  const record = onsets.draft; release = hold(); const edits = document.edits.length;
  assert.throws(() => onsets.keepDraft(), busy); assert.equal(onsets.draft, record, '保留被拒时不清 this.draft'); assert.equal(draftNotes(session).every(isFake), true);
  assert.equal(onsets.discardDraft(), 0); assert.equal(onsets.draft, record, '放弃被拒时入口保留'); assert.equal(draftNotes(session).length, 2);
  assert.equal(document.edits.length, edits, '保留/放弃被拒的提交都没发出去');
  await release();
  assert.equal(await onsets.keepDraft(), 2); await editor.flush();
  assert.equal(draftNotes(session).every(formal), true); assert.equal(onsets.draft, null); assert.deepEqual(errors, []);
});

test('超大谱：锁定的判定线凭线 id 认，换页把线对象全换了也照常落；锁定的线在工程里被删掉后落谱报本地化错误、不发编辑', async () => {
  const { session, editor, document, onsets, errors } = await largeFixture(), key = 'audio-noteforge.s6d1b3e8';
  // 工程里再加一条线，好把锁定的那条删掉。
  document.header.judgeLineList.push({ ...structuredClone(document.header.judgeLineList[0]), _rpenLargeLine: 'line-1' }); document.rows.push([]); await editor.refresh();
  assert.equal(session.chart.judgeLineList.length, 2);
  const locked = onsets.lockTarget(0), before = session.chart.judgeLineList[0];
  // 换页会重建全部线对象，对象引用对不上，身份靠 _rpenLargeLine。
  await editor.refresh(); assert.notEqual(session.chart.judgeLineList[0], before);
  assert.equal(onsets.applyPeaks([{ seconds: 4 }], { lineIndex: 0, locked, xs: [300], draft: true }).added, 1); await editor.flush();
  assert.deepEqual(draftNotes(session).map(note => note.positionX), [300]); assert.equal(onsets.draft.lineIndex, 0);
  // 锁定的线在工程里被删掉：换页后顶到下标 0 的是另一条线，草稿和正式落谱都不能落上去。
  const gone = onsets.lockTarget(0), edits = document.edits.length;
  document.header.judgeLineList.shift(); document.rows.shift(); await editor.refresh();
  assert.equal(session.chart.judgeLineList[0]._rpenLargeLine, 'line-1');
  assert.throws(() => onsets.applyPeaks([{ seconds: 6 }], { lineIndex: 0, locked: gone, xs: [400], draft: true }), { message: t(key) });
  assert.throws(() => onsets.applyPeaks([{ seconds: 6 }], { lineIndex: 0, locked: gone, xs: [400] }), { message: t(key) }, '正式落谱');
  assert.equal(document.edits.length, edits, '被拒的落谱不发给工作线程'); assert.deepEqual(errors, []);
});

// 假 DOM：只够驱动真实的导出对话框。dialog.mjs 加载时就缓存 #modal 等节点，所以要先装好 document 再动态 import。
class FakeElement {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.className = ''; this.textContent = ''; this.hidden = false; this.disabled = false; this.checked = false; this.value = ''; this.open = false; }
  append(...nodes) { for (const node of nodes) if (typeof node === 'object') { this.children.push(node); node.parent = this; } }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  setAttribute(name, value) { this[name] = String(value); }
  closest(selector) { for (let node = this; node; node = node.parent) if (node.tag === selector) return node; return null; }
  showModal() { this.open = true; }
  close() { this.open = false; }
}
const descendants = root => [root, ...root.children.flatMap(descendants)];
// 假 DOM 全文件共用一份：dialog.mjs 加载时就把 #modal 等节点缓存成模块变量，换一份节点它就找不到了，第二次 exportSandbox 必须复用同一批。
const exportNodes = new Map();
const exportDom = { createElement: tag => new FakeElement(tag), querySelector: selector => { if (!exportNodes.has(selector)) exportNodes.set(selector, new FakeElement(selector)); return exportNodes.get(selector); } };
const exportOriginals = { document: globalThis.document, Option: globalThis.Option, rpenChartExport: globalThis.rpenChartExport };
// 导出入口（顶栏 #export、工程冲突对话框的“导出 PEZ”）和它们用到的草稿 helper 从 app.mjs 源码抽进沙箱，配上真实的 EditorSession / AudioOnsets
// 和真实的 showExportDialog；产物经 rpenChartExport 截获后解包。exportAs 打开对话框、选格式、点“导出”，返回写出的谱面文本和解析结果。
const exportSandbox = async (context, session, onsets) => {
  globalThis.document = exportDom;
  globalThis.Option = class extends FakeElement { constructor(text, value) { super('option'); this.textContent = text; this.value = value; } };
  const saved = []; globalThis.rpenChartExport = { version: 1, save: async (name, bytes) => { saved.push({ name, bytes: new Uint8Array(bytes) }); return { ok: true, result: name }; } };
  // 每次调用都登记一次还原，还原成的是同一份原始全局，先后顺序无所谓。
  context.after(() => { for (const [key, value] of Object.entries(exportOriginals)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
  const { showExportDialog } = await import('../src/ui/export-dialog.mjs');
  const source = await readFile(new URL('../src/ui/app.mjs', import.meta.url), 'utf8'), lines = source.split('\n');
  // 连 save 一起抽进来：超大谱下顶栏 #export 走 save(true)，普通谱才开导出对话框。
  const helpers = source.slice(source.indexOf('async function keepDrafts() {'), source.indexOf('\nfunction validateCommit'));
  const exportLine = lines.find(line => line.startsWith("listen('#export'")), conflictLine = lines.find(line => line.includes("t('app.s15e8f96'), () => showExportDialog("));
  assert.ok(helpers.includes('function chartForExport(') && helpers.includes('async function save(') && exportLine && conflictLine, '应能从 app.mjs 定位导出入口、保存和草稿 helper');
  const notices = []; let exportButton;
  const sandbox = { session, audioOnsets: onsets, t, notify: (...args) => notices.push(args), status: () => {}, renderSession: () => {}, checkpointEditTime: () => {}, showExportDialog, noiseEditor: { flush() {} }, assets: new Map(), chartName: 'chart.json', libraryProject: null,
    fileOptions: () => ({ editTime: () => 0 }), noteExternalBackup: () => {}, storagePanel: { refresh: async () => {} }, listen: (_selector, callback) => { exportButton = callback; } };
  const { conflictExport, chartForExport, save } = runInNewContext('(() => {' + helpers + exportLine + '\nreturn { conflictExport: ' + conflictLine.slice(conflictLine.indexOf('() => showExportDialog('), conflictLine.lastIndexOf(')],') + 1) + ', chartForExport, save };\n})()', sandbox);
  const exportAs = async (open, format) => {
    open(); descendants(exportNodes.get('#modal-content')).find(node => node.tag === 'select').value = format;
    await exportNodes.get('#modal-apply').onclick();
    assert.equal(exportNodes.get('#modal-error').textContent, '', '导出对话框不应报错');
    const { name, bytes } = saved.at(-1), text = new TextDecoder().decode(name.endsWith('.pez') ? (await readZip(bytes)).get('chart.json') : bytes);
    return { name, text, chart: JSON.parse(text) };
  };
  return { exportAs, exportButton, conflictExport, chartForExport, save, showExportDialog, notices, saved };
};

test('导出与手动保存同一套草稿语义：落草稿后不点保留直接导出，四种格式写出的都是转正后的正式音符，不含 isFake/alpha/color 草稿字段；冲突对话框的导出入口也一样', async context => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session }), keepLabel = t('audio-noteforge.s4b7d1a9');
  const keeps = () => session.history.undoStack.filter(command => command.label === keepLabel).length;
  const draftFree = text => /"isFake":1|"alpha":128|"color":\[255,170,70\]/.test(text) === false;
  const formalRow = note => [note.positionX, note.isFake, note.alpha, note.color];
  onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }, { seconds: 1 }], { lineIndex: 0, xs: [100, 200, 300], draft: true });
  const { exportAs, exportButton, conflictExport, chartForExport, showExportDialog, notices } = await exportSandbox(context, session, onsets);
  // 只打开对话框、没点“导出”：谱面和草稿原样。
  exportButton();
  assert.equal(onsets.draft?.notes.length, 3); assert.equal(draftNotes(session).every(isFake), true); assert.deepEqual(notices, []); assert.equal(keeps(), 0);
  for (const format of ['next:json', 'next:pez', 'rpe:json', 'rpe:pez']) {
    const { text, chart } = await exportAs(exportButton, format), notes = chart.judgeLineList[0].notes;
    // 修复前四种格式都原样写出 isFake: 1、alpha: 128、color: [255,170,70] 的橙色草稿。
    assert.equal(draftFree(text), true, format + '：产物不含草稿字段'); assert.equal(notes.length, 3, format + '：草稿音符不能丢');
    assert.deepEqual(notes.map(formalRow), [[100, 0, 255, undefined], [200, 0, 255, undefined], [300, 0, 255, undefined]], format + '：草稿以正式音符写出');
  }
  assert.equal(keeps(), 1, '转正只提交一次'); assert.deepEqual(notices, [[t('audio-noteforge.s7e3d9b1', { p0: 3 }), 'success']]);
  assert.equal(onsets.draft, null); assert.equal(draftNotes(session).every(formal), true);
  // 工程冲突对话框的“导出 PEZ”入口：新落的草稿被编辑过也照样转正后写出。
  onsets.applyPeaks([{ seconds: 2 }, { seconds: 2.5 }], { lineIndex: 0, xs: [400, 500], draft: true });
  session.selection = new Set([3, 4]); applyBatchAction(session, 'MirrorY', 11); session.selection.clear();
  const { text, chart } = await exportAs(conflictExport, 'next:pez');
  assert.equal(draftFree(text), true); assert.deepEqual(chart.judgeLineList[0].notes.slice(3).map(formalRow), [[-400, 0, 255, undefined], [-500, 0, 255, undefined]]);
  assert.equal(keeps(), 2); assert.deepEqual(notices[1], [t('audio-noteforge.s7e3d9b1', { p0: 2 }), 'success']);
  // 没有草稿的谱面：不提交、不提示，交给导出的还是打开对话框时的那份谱面；对话框不传 prepareChart 时照常导出。
  assert.equal(await chartForExport(session.chart), session.chart);
  const plain = await exportAs(conflictExport, 'rpe:json');
  assert.equal(keeps(), 2); assert.equal(notices.length, 2); assert.equal(plain.chart.judgeLineList[0].notes.length, 5);
  assert.equal((await exportAs(() => showExportDialog(session.chart, new Map(), 'chart.json', () => {}), 'next:json')).chart.judgeLineList[0].notes.length, 5);
});

// 超大谱的草稿转正/删除只是把编辑排进工作线程，成败要等往返落定（AudioOnsets.settleDraft）。落一份草稿并清空调用记录/提示，供下面的失败场景用。
const largeDraft = async () => {
  const fixture = await largeFixture(), { save, notices } = await saveSandbox(fixture.session, fixture.onsets);
  fixture.onsets.applyPeaks([{ seconds: 4 }, { seconds: 5 }], { lineIndex: 0, xs: [300, 400], draft: true }); await fixture.editor.flush();
  fixture.document.calls.length = 0; notices.length = 0;
  return { ...fixture, save, notices, record: fixture.onsets.draft, failure: { message: '工作线程编辑失败' } };
};
const orangeDraft = session => draftNotes(session).length === 2 && draftNotes(session).every(isFake);

test('超大谱：草稿转正/删除在工作线程失败时不清草稿记录——提交在途时按 Ctrl+S 等它落定，失败就中止，不写盘、不报成功，橙色音符和入口都留着；恢复后重试成功，之后的保存不写 isFake', async () => {
  for (const action of ['keepDraft', 'discardDraft']) {
    const { session, editor, document, errors, onsets, save, notices, record, failure } = await largeDraft(), written = action === 'keepDraft' ? [[300, true], [400, true]] : [];
    assert.ok(orangeDraft(session), action + '：落谱后页面上是橙色草稿');
    // 让这次转正/删除在工作线程失败；编辑刚排进队列、还没落定就按 Ctrl+S（面板点完立刻保存的情形）。
    document.failNextEdit = true;
    // 修复前 keepDraft/discardDraft 拿到 true 就把 this.draft 清了；现在落定前记录留着，返回的是只属于这次操作的 promise。
    const failing = onsets[action]();
    assert.equal(typeof failing.then, 'function', action + '：超大谱下返回 promise'); assert.equal(onsets.draftTask, failing); assert.equal(editor.busy, true);
    assert.equal(onsets.draft, record, action + '：提交在途时草稿记录还在');
    const saving = save();
    await assert.rejects(failing, failure, action + '：调用方拿到工作线程的错误'); await assert.rejects(saving, failure, action + '：等它的保存随之中止');
    assert.equal(document.saved, null, action + '：没写盘'); assert.equal(document.calls.includes('save'), false, action + '：没发起保存'); assert.deepEqual(notices, [], action + '：没报成功');
    assert.deepEqual(errors, ['工作线程编辑失败'], action + '：错误经编辑器的错误通道报出');
    assert.equal(onsets.draft, record, action + '：失败后草稿记录还在'); assert.equal(onsets.draftTask, null); assert.equal(editor.busy, false);
    assert.ok(orangeDraft(session), action + '：橙色音符还在谱面上');
    // 恢复后重试成功：在途期间对账监听不碰草稿记录，落定后才清；之后的保存写进工程的不是 isFake 草稿。
    const retry = onsets[action]();
    session.history.document = structuredClone(session.chart); session.notify();
    assert.equal(onsets.draft, record, action + '：在途期间 notify 不对账，草稿记录不会被提前清掉');
    assert.equal(await retry, 2, action + '：重试成功'); await editor.flush();
    assert.equal(onsets.draft, null, action + '：落定后草稿记录清掉'); assert.equal(onsets.draftTask, null); assert.equal(document.saved, null, action + '：转正/删除本身不写盘');
    assert.deepEqual(draftNotes(session).map(note => [note.positionX, formal(note)]), written, action + '：页面上是转正后的音符 / 没有草稿音符');
    await save();
    assert.deepEqual(savedNotes(document).map(note => [note.positionX, formal(note)]), written, action + '：之后保存写进工程的不是 isFake 草稿');
    assert.deepEqual(notices, [['超大谱工程已保存', 'success']], action + '：这次保存才报成功');
  }
});

test('超大谱：空闲时按 Ctrl+S，转正在工作线程失败同样中止保存——不写盘、不报“已保留”，草稿原样留着；导出入口转正失败时对话框报错、不产出；工作线程恢复后再保存才成功', async context => {
  const { session, document, errors, onsets, save, notices, record, failure } = await largeDraft();
  // 修复前 save() 调完 keepDrafts() 就当转正成功：this.draft 已清，随后 largeDocument.save 把橙色 isFake 音符写进工程。
  document.failNextEdit = true;
  await assert.rejects(save(), failure, '保存等转正落定，失败即中止');
  assert.equal(document.saved, null, '没写盘'); assert.equal(document.calls.includes('save'), false, '没发起保存'); assert.deepEqual(notices, [], '没报“已保留”，也没报“已保存”');
  assert.equal(onsets.draft, record, '草稿记录还在'); assert.equal(onsets.draftTask, null); assert.ok(orangeDraft(session), '橙色音符还在'); assert.deepEqual(errors, ['工作线程编辑失败']);
  // 导出对话框的入口（chartForExport → keepDrafts，冲突对话框的“导出 PEZ”就是它）：转正失败时对话框显示错误，什么都不产出。
  // 顶栏 #export 在超大谱下走 largeDocument.save(true)、不开对话框，不在这里。
  document.failNextEdit = true;
  const { conflictExport, saved } = await exportSandbox(context, session, onsets);
  conflictExport(); descendants(exportNodes.get('#modal-content')).find(node => node.tag === 'select').value = 'next:json';
  await exportNodes.get('#modal-apply').onclick();
  assert.equal(exportNodes.get('#modal-error').textContent, '工作线程编辑失败', '导出对话框报错'); assert.deepEqual(saved, [], '没产出文件');
  assert.equal(onsets.draft, record); assert.ok(orangeDraft(session));
  // 工作线程恢复：再保存一次，转正成功后才写盘，写进工程的是正式音符。
  await save();
  assert.deepEqual(savedNotes(document).map(note => [note.positionX, formal(note)]), [[300, true], [400, true]], '写进工程的不是 isFake 草稿');
  assert.equal(onsets.draft, null); assert.ok(draftNotes(session).every(formal));
  assert.deepEqual(notices, [[t('audio-noteforge.s7e3d9b1', { p0: 2 }), 'success'], ['超大谱工程已保存', 'success']]);
});

test('超大谱顶栏导出（工程另存为）和手动保存同一套草稿处理：先转正 NoteForge 草稿再 save(true)，写进工程的是正式音符、用户自己的假音符照留；正忙时等往返再从头保存不丢 saveAs；转正失败就中止，不写盘、不报成功', async context => {
  // 修复前 #export 直接调 largeDocument.save(true)，不经过 keepDrafts：橙色 isFake 草稿原样写进工程，重开后变成没有记录的普通假音符。
  const { session, editor, document, errors, onsets } = await largeFixture(), { exportButton, notices } = await exportSandbox(context, session, onsets);
  session.insertNotes([Object.assign(session.createNote(1, 6, 50), { isFake: 1 })]); session.selection.clear(); await editor.flush();
  onsets.applyPeaks([{ seconds: 4 }, { seconds: 5 }], { lineIndex: 0, xs: [300, 400], draft: true }); await editor.flush();
  assert.deepEqual(draftNotes(session).map(note => [note.positionX, isFake(note)]), [[50, true], [300, true], [400, true]], '导出前页面上有用户自己的假音符和橙色草稿');
  document.calls.length = 0; document.edits.length = 0; notices.length = 0;
  // 顶栏 #export 的回调（从 app.mjs 抽出）：超大谱分支走 save(true)，先转正 edit 再 save。
  await exportButton();
  largeKeptFirst(document);
  assert.equal(document.saveAs, true, '另存为：save 收到 saveAs=true');
  assert.deepEqual(savedNotes(document).map(note => [note.positionX, formal(note), isFake(note)]), [[50, false, true], [300, true, false], [400, true, false]], '草稿以正式音符写进工程，用户自己的假音符照留');
  assert.equal(onsets.draft, null); assert.deepEqual(draftNotes(session).map(note => [note.positionX, formal(note)]), [[50, false], [300, true], [400, true]], '本地草稿也已转正');
  assert.deepEqual(notices, [[t('audio-noteforge.s7e3d9b1', { p0: 2 }), 'success'], ['超大谱工程已保存', 'success']]); assert.deepEqual(errors, []);
  // 正忙时（落谱往返未结束）按导出：等往返结束再从头保存，saveAs 不丢。
  const busy = await largeFixture(), { save, notices: busyNotices } = await saveSandbox(busy.session, busy.onsets);
  busy.onsets.applyPeaks([{ seconds: 4 }, { seconds: 5 }], { lineIndex: 0, xs: [300, 400], draft: true });
  assert.equal(busy.editor.busy, true, '落谱往返未结束');
  await save(true);
  assert.equal(busy.document.saveAs, true, '重试时仍是另存为'); largeKeptFirst(busy.document);
  assert.deepEqual(savedNotes(busy.document).map(note => [note.positionX, formal(note)]), [[300, true], [400, true]]);
  assert.deepEqual(busyNotices, [[t('audio-noteforge.s7e3d9b1', { p0: 2 }), 'success'], ['超大谱工程已保存', 'success']]);
  // 转正在工作线程失败：导出中止，不写盘、不报成功，草稿记录和橙色音符都还在。
  const failing = await largeDraft(); failing.document.failNextEdit = true;
  await assert.rejects(failing.save(true), failing.failure, '转正失败，导出中止');
  assert.equal(failing.document.saved, null, '没写盘'); assert.equal(failing.document.calls.includes('save'), false, '没发起 save'); assert.equal(failing.document.saveAs, null);
  assert.deepEqual(failing.notices, [], '没报成功'); assert.equal(failing.onsets.draft, failing.record); assert.ok(orangeDraft(failing.session));
});

// 跨线夹具：草稿落在第 1 条线。两条线上都有用户自己的同色假音符——源线的 50 和目标线的 60 落谱前就在，目标线的 70 是落谱之后才放的——
// 都不能被移过去的草稿连带转正、删除或从快照里滤掉。放完 70 再移动，own 才有机会记下它。
const crossLineFixture = move => {
  const session = new EditorSession(); session.addLine(); session.selectLine(1);
  session.insertNotes([ownFake(session, 0, 60)]); session.selection.clear(); session.selectLine(0);
  session.insertNotes([ownFake(session, 0, 50)]); session.selection.clear();
  const onsets = new AudioOnsets({ getSession: () => session });
  onsets.applyPeaks([{ seconds: .5 }, { seconds: 1 }, { seconds: 1.5 }], { lineIndex: 0, xs: [100, 200, 300], draft: true });
  session.selectLine(1); session.insertNotes([ownFake(session, 0, 70)]); session.selection.clear(); session.selectLine(0);
  move(session); return { session, onsets };
};
const draftIndices = session => new Set(session.chart.judgeLineList[0].notes.flatMap((note, index) => [100, 200, 300].includes(note.positionX) ? [index] : []));
// 各线音符的 [x, 是否假音符]。刚移过去：草稿在目标线上（复制时源线也留着）仍是假音符；保留（保存、导出等效保留）：草稿转正；放弃：草稿消失。
// 用户自己的 50 / 60 / 70 在每种结局里都是假音符。
const shapeOf = chart => chart.judgeLineList.map(line => line.notes.map(note => [note.positionX, isFake(note)]));
const drafts = fake => [[100, fake], [200, fake], [300, fake]];
const movedShape = copied => [[[50, true], ...(copied ? drafts(true) : [])], [[60, true], [70, true], ...drafts(true)]];
const keptShape = copied => [[[50, true], ...(copied ? drafts(false) : [])], [[60, true], [70, true], ...drafts(false)]];
const discardedShape = [[[50, true]], [[60, true], [70, true]]];
const ownIntact = chart => chart.judgeLineList.flatMap(line => line.notes).filter(note => [50, 60, 70].includes(note.positionX))
  .every(note => isFake(note) && note.alpha === 128 && note.color.join() === '255,170,70');

test('草稿跨线后仍是草稿：单线移线、多线移线、复制/剪切粘贴到另一条线之后，保留、放弃、保存、导出都不留 isFake，两条线上用户自己的同色假音符原样', async context => {
  const paths = [
    ['单线模式移线', false, session => { session.selection = draftIndices(session); session.moveSelectionToLine(1); }],
    ['多线模式移线', false, session => { session.setMultiLineEnabled(true); session.addMultiLine(1); session.multiLineSelection = new Map([[0, draftIndices(session)]]); session.selection = draftIndices(session); session.moveSelectionToLine(1); }],
    ['复制粘贴到另一条线', true, session => { session.selection = draftIndices(session); copyObjects(session); session.selection.clear(); pasteObjects(session, 4, { targetLineIndex: 1 }); }],
    ['剪切粘贴到另一条线', false, session => { session.selection = draftIndices(session); cutObjects(session); pasteObjects(session, 4, { targetLineIndex: 1 }); }],
    // Agent 改谱等路径整谱 structuredClone 之后再移线：标记已经丢了，凭值快照到目标线上找回来。
    ['整谱克隆后移线', false, session => { session.commit('clone', structuredClone(session.chart)); session.selection = draftIndices(session); session.moveSelectionToLine(1); }],
  ];
  for (const [name, copied, move] of paths) {
    const placed = () => crossLineFixture(move), count = copied ? 6 : 3;
    // 移动之后草稿入口还在，记录认到了目标线上的音符；保存快照两条线都不剩草稿，用户自己的假音符留着，谱面本身没动。
    const { session, onsets } = placed();
    assert.ok(onsets.draft, name + '：草稿入口不应消失'); assert.deepEqual(shapeOf(onsets.chartWithoutDraft(session.chart)), discardedShape, name + '：快照滤掉两条线上的草稿');
    assert.deepEqual(shapeOf(session.chart), movedShape(copied), name + '：滤快照不改谱面');
    // 保留：目标线上的草稿全部转正，用户自己的假音符不动。
    const kept = placed(); assert.equal(kept.onsets.keepDraft(), count, name); assert.deepEqual(shapeOf(kept.session.chart), keptShape(copied), name + '：保留');
    assert.ok(ownIntact(kept.session.chart), name + '：保留不动用户自己的假音符'); assert.equal(kept.onsets.draft, null);
    assert.equal(kept.onsets.chartWithoutDraft(kept.session.chart), kept.session.chart, name + '：保留后没有可滤的');
    // 放弃：目标线（复制时连源线）上的草稿全部删除，用户自己的假音符不动。
    const discarded = placed(); assert.equal(discarded.onsets.discardDraft(), count, name); assert.deepEqual(shapeOf(discarded.session.chart), discardedShape, name + '：放弃');
    assert.ok(ownIntact(discarded.session.chart), name + '：放弃不动用户自己的假音符'); assert.equal(discarded.onsets.draft, null);
    // 手动保存：写进工程的是转正后的音符，源线和目标线都没有 isFake 草稿。
    const saved = placed(), { save, writes } = await saveSandbox(saved.session, saved.onsets); await save();
    assert.deepEqual(shapeOf(writes[0].chart), keptShape(copied), name + '：保存写出的谱面'); assert.deepEqual(shapeOf(saved.session.chart), keptShape(copied), name + '：保存后的谱面');
    assert.ok(ownIntact(writes[0].chart), name + '：保存不动用户自己的假音符'); assert.equal(saved.onsets.draft, null);
    // 导出：四种格式都等效保留。
    const exported = placed(), { exportAs, exportButton } = await exportSandbox(context, exported.session, exported.onsets);
    for (const format of ['next:json', 'next:pez', 'rpe:json', 'rpe:pez']) {
      const { chart } = await exportAs(exportButton, format);
      assert.deepEqual(shapeOf(chart), keptShape(copied), `${name}：导出 ${format}`);
      assert.ok(ownIntact(chart), `${name}：导出 ${format} 不动用户自己的假音符`);
    }
    assert.deepEqual(shapeOf(exported.session.chart), keptShape(copied), name + '：导出后的谱面'); assert.equal(exported.onsets.draft, null);
  }
});

test('已结束的草稿记录不在别的线上按值认假音符：之后在别的线上放的同色假音符不被滤掉，草稿入口也不复活；落谱前在别的线上的同色假音符也不会被按值认走', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  session.addLine(); session.selectLine(0);
  // 落谱前第 2 条线上就有和草稿同拍同 x 的假音符：草稿没落在这条线上，own 只记落谱那条线的旧口径会漏掉它。
  session.selectLine(1); session.insertNotes([ownFake(session, 1, 100)]); session.selection.clear(); session.selectLine(0);
  onsets.applyPeaks([{ seconds: .5 }], { lineIndex: 0, xs: [100], draft: true });
  assert.deepEqual(shapeOf(onsets.chartWithoutDraft(session.chart)), [[], [[100, true]]], '快照只滤第 1 条线上的草稿');
  assert.equal(onsets.keepDraft(), 1); assert.equal(onsets.draft, null);
  // 草稿已结束：第 2 条线上再放一个和快照同值的假音符，不能被当成草稿。
  session.selectLine(1); session.insertNotes([ownFake(session, 1, 200)]); session.selection.clear();
  assert.equal(onsets.draft, null, '已结束的草稿不复活'); assert.equal(onsets.chartWithoutDraft(session.chart), session.chart, '别的线上的同值假音符不被滤掉');
  assert.equal(isFake(session.chart.judgeLineList[1].notes[1]), true);
});

// 联机夹具：房间里的成员各持真实的 EditorSession / AudioOnsets / CollaborationClient，只把传输层换成内存里的中继。
// 中继扮演服务器：记下成员发出的每条消息，给每次 edit 递增 revision 并复制一份转发给房间里的每个成员（发送者收到回执后出队，
// 其他成员据此应用变更）；复制会丢掉 Symbol 标记，和线上走 JSON 一样。
const collaborationRoom = () => {
  const sent = [], members = []; let revision = 0;
  const roster = () => members.map(member => ({ id: member.id, name: member.id, online: true }));
  const enter = (id, invitation = null) => {
    const session = new EditorSession(), notices = [];
    class Transport extends EventTarget {
      connected = true; hello = null;
      connect(server, hello) { this.hello = hello; }
      send(message) { sent.push({ id, message }); if (message.type !== 'edit') return; for (const peer of members) peer.transport.dispatchEvent(new CustomEvent('message', { detail: { ...structuredClone(message), id, revision: ++revision, stats: {} } })); }
      close() {}
    }
    const transport = new Transport(), client = new CollaborationClient(transport, { session: () => session, receiveChart: () => {}, notify: (...args) => notices.push(args) });
    const member = { id, session, transport, client, notices, onsets: new AudioOnsets({ getSession: () => session }) };
    members.push(member); client.connect('ws://room', { name: id, color: '#64dba5' }, invitation);
    // 服务器欢迎：房主拿到自己刚登记的谱面，后来者拿到房间的谱面。
    const chart = invitation ? structuredClone(members[0].client.authoritative) : transport.hello.chart;
    for (const peer of members) peer.client.message({ type: 'members', members: roster() });
    client.message({ type: 'welcome', id, host: 'host', chart, revision, room: 'r', invite: 't', members: roster(), locks: [], chat: [] });
    return member;
  };
  const host = enter('host'), guest = enter('guest', { room: 'r', token: 't' });
  return { host, guest, edits: () => sent.filter(entry => entry.message.type === 'edit') };
};

test('联机房间里禁止预览落草稿：落谱被本地化报错拒绝、不发任何编辑，其他成员的谱面和保存导出里没有 isFake 假音符；正式落谱照常同步，离开房间后草稿恢复', () => {
  const { host, guest, edits } = collaborationRoom(), peaks = [{ seconds: 0 }, { seconds: .5 }], xs = [100, 200], key = 'audio-noteforge.s7144ca0';
  assert.equal(host.client.ready && guest.client.ready, true); assert.equal(host.session.collaboration, host.client);
  // 中英双语都有这条文案，不是回退出来的裸键。
  assert.match(message('zh-CN', key), /联机房间/); assert.match(message('en-US', key), /collaboration room/i);
  const refused = { message: t(key) }, drafts = () => [host, guest].map(member => member.onsets.draft), before = drafts();
  // 修复前：草稿经 session.commit 走协作提交，当成普通 edit 广播；另一位成员的谱面上出现橙色 isFake 音符，他那边没有草稿记录，保存和导出都不会剔除。
  assert.throws(() => host.onsets.applyPeaks(peaks, { lineIndex: 0, xs, draft: true }), refused);
  assert.throws(() => guest.onsets.applyPeaks(peaks, { lineIndex: 0, xs, draft: true }), refused, '任一成员都一样');
  assert.deepEqual(edits(), [], '被拒的落草稿不产生任何协作广播'); assert.deepEqual(drafts(), before, '被拒不改动草稿状态');
  for (const { session } of [host, guest]) {
    assert.deepEqual(session.chart.judgeLineList[0].notes, [], '自己的谱面上也不留草稿');
    assert.equal(/"isFake":1/.test(serializeChart(session.chart)), false, '保存/导出的谱面不含假音符');
  }
  // 中继是通的：不带草稿的落谱照常作为普通编辑同步给另一位成员。
  assert.equal(host.onsets.applyPeaks(peaks, { lineIndex: 0, xs }).added, 2); assert.equal(edits().length, 1);
  assert.deepEqual(guest.session.chart.judgeLineList[0].notes.map(note => [note.positionX, Number(note.isFake)]), [[100, 0], [200, 0]], '正式音符正常同步');
  // 离开房间后不再是联机会话：草稿照常可落、可保留。
  host.client.leave(); assert.equal(host.session.collaboration, null);
  assert.equal(host.onsets.applyPeaks([{ seconds: 1 }, { seconds: 1.5 }], { lineIndex: 0, xs: [300, 400], draft: true }).added, 2);
  assert.equal(draftNotes(host.session).slice(2).every(isFake), true); assert.equal(host.onsets.keepDraft(), 2); assert.equal(draftNotes(host.session).every(formal), true);
  assert.deepEqual([host, guest].map(member => member.notices.filter(([, level]) => level === 'error')), [[], []], '联机双方都没有报错');
});

test('非联机会话的草稿路径保持原样：预览落草稿、保留、再落一份、弃用都照常', () => {
  const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
  assert.equal(session.collaboration, undefined);
  assert.equal(onsets.applyPeaks([{ seconds: 0 }, { seconds: .5 }], { lineIndex: 0, xs: [100, 200], draft: true }).added, 2);
  assert.equal(onsets.draft?.notes.length, 2); assert.equal(draftNotes(session).every(isFake), true); assert.equal(onsets.chartWithoutDraft(session.chart).judgeLineList[0].notes.length, 0);
  assert.equal(onsets.keepDraft(), 2); assert.equal(draftNotes(session).every(formal), true); assert.equal(onsets.draft, null);
  assert.equal(onsets.applyPeaks([{ seconds: 1 }, { seconds: 1.5 }], { lineIndex: 0, xs: [300, 400], draft: true }).added, 2);
  assert.equal(onsets.discardDraft(), 2); assert.deepEqual(draftNotes(session).map(note => note.positionX), [100, 200]); assert.equal(onsets.draft, null);
});

test('联机房间里锁定的判定线凭 _rpeCollabId 认：协作提交把改过的线换成新对象后照常落；锁定的线被删掉后落谱报本地化错误、不广播', () => {
  const { host, edits } = collaborationRoom(), key = 'audio-noteforge.s6d1b3e8';
  host.session.addLine(); host.session.selectLine(1); host.session.insertNotes([host.session.createNote(1, 0, 60)]); host.session.selectLine(0);
  assert.equal(typeof host.session.chart.judgeLineList[0]._rpeCollabId, 'string');
  const locked = host.onsets.lockTarget(0), before = host.session.chart.judgeLineList[0];
  // 协作提交走 identifyChart 克隆：改过的线换成新对象，id 不变。
  host.session.insertNotes([host.session.createNote(1, 0, 50)]);
  assert.notEqual(host.session.chart.judgeLineList[0], before); assert.equal(host.session.chart.judgeLineList[0]._rpeCollabId, locked.key);
  assert.equal(host.onsets.applyPeaks([{ seconds: .5 }], { lineIndex: 0, locked, xs: [100] }).added, 1);
  // 锁定的线被删掉：下标 0 换成另一条线。
  const gone = host.onsets.lockTarget(0);
  host.session.commit('delete', deleteLine(host.session.chart, 0));
  assert.equal(host.session.chart.judgeLineList.length, 1);
  const sent = edits().filter(entry => entry.id === 'host').length;
  assert.throws(() => host.onsets.applyPeaks([{ seconds: 1 }], { lineIndex: 0, locked: gone, xs: [200] }), { message: t(key) });
  assert.equal(edits().filter(entry => entry.id === 'host').length, sent, '被拒的落谱不广播'); assert.deepEqual(host.session.chart.judgeLineList[0].notes.map(note => note.positionX), [60]);
});

// 面板对象按 collaboration-display 的做法从原型上造，只填 connect 用到的字段；client 用真实的 CollaborationClient，传输层只记下 connect 收到的载荷。
// prepareChart 传的是从 app.mjs 抽出来的真实 chartForExport（keepDrafts → keepDraft），和 app 构造面板时传的一致。
const roomPanel = async (context, session, onsets) => {
  const sent = [], errors = [];
  const client = new CollaborationClient({ connect: (_server, hello) => sent.push(hello), addEventListener() {}, send() {} }, { session: () => session, receiveChart: () => {}, notify: () => {} });
  const { chartForExport, notices } = await exportSandbox(context, session, onsets);
  const panel = Object.assign(Object.create(CollaborationPanel.prototype), { context: () => ({ session }), prepareChart: chart => chartForExport(chart), client,
    notify: (message, level) => errors.push([message, level]), invitation: { value: '' }, server: { value: 'ws://room' }, name: { value: 'host' }, color: { value: '#64dba5' }, creationKey: { value: '' } });
  return { panel, client, sent, errors, notices };
};
const roomInvitation = 'rpenext:' + encodeURIComponent(JSON.stringify({ server: 'wss://room', room: 'r'.repeat(16), token: 't'.repeat(24) }));
const fakeXs = chart => chart.judgeLineList[0].notes.filter(isFake).map(note => note.positionX);

test('带 NoteForge 草稿创建联机房间：连接前先等效保留草稿，create 载荷里没有草稿的 isFake、用户自己的普通假音符照发，本地不留悬空记录；没有草稿原样发；加入房间不处理也不发；转正失败就提示错误、不连接', async context => {
  const previous = globalThis.location; globalThis.location = { protocol: 'http:' };
  context.after(() => { if (previous === undefined) delete globalThis.location; else globalThis.location = previous; });
  const build = async (withDraft = true) => {
    const session = new EditorSession(), onsets = new AudioOnsets({ getSession: () => session });
    // 用户自己的普通假音符（没上橙色）：不是草稿，必须原样发给房间。
    session.insertNotes([Object.assign(session.createNote(1, 6, 50), { isFake: 1 })]); session.selection.clear();
    if (withDraft) onsets.applyPeaks([{ seconds: .5 }, { seconds: 1 }], { lineIndex: 0, xs: [100, 200], draft: true });
    return { session, onsets, ...await roomPanel(context, session, onsets) };
  };
  // 创建房间：修复前 identifyChart 直接拿当前谱面，草稿的 Symbol 标记在传输里丢掉，别人收到的是两个普通假音符。
  // 草稿落在第 1、2 拍，排在第 6 拍的用户假音符前面。
  const created = await build();
  assert.deepEqual(fakeXs(created.session.chart), [100, 200, 50], '连接前谱面上有草稿和用户自己的假音符');
  await created.panel.connect();
  assert.equal(created.sent.length, 1, '连接一次'); assert.equal(created.sent[0].type, 'create');
  assert.deepEqual(fakeXs(created.sent[0].chart), [50], '载荷里只剩用户自己的假音符，草稿以正式音符发出');
  assert.deepEqual(created.sent[0].chart.judgeLineList[0].notes.map(note => [note.positionX, formal(note)]), [[100, true], [200, true], [50, false]]);
  assert.equal(created.onsets.draft, null, '本地草稿记录已清，不留悬空记录'); assert.ok(draftNotes(created.session).every((note, index) => index === 2 || formal(note)), '本地草稿也已转正');
  assert.equal(created.session.collaboration, created.client, '照常进入联机'); assert.deepEqual(created.errors, [], '连接本身没报错');
  assert.deepEqual(created.notices, [[t('audio-noteforge.s7e3d9b1', { p0: 2 }), 'success']], '提示等效保留了草稿');
  // 没有草稿：prepareChart 原样返回，谱面一个音符不动。
  const plain = await build(false);
  await plain.panel.connect();
  assert.equal(plain.sent[0].type, 'create'); assert.deepEqual(fakeXs(plain.sent[0].chart), [50]); assert.deepEqual(plain.notices, []); assert.deepEqual(plain.errors, []);
  // 加入已有房间：不调用 prepareChart，载荷里没有初始谱面，本地草稿不动。
  const joined = await build(); let prepared = 0; joined.panel.prepareChart = () => { prepared++; }; joined.panel.invitation.value = roomInvitation;
  await joined.panel.connect(true);
  assert.equal(prepared, 0, '加入房间不处理草稿'); assert.equal(joined.sent[0].type, 'join'); assert.equal('chart' in joined.sent[0], false, '加入房间不发初始谱面');
  assert.equal(joined.onsets.draft?.notes.length, 2, '本地草稿原样'); assert.deepEqual(joined.errors, []);
  // 草稿转正失败（超大谱正忙时 session.commit 返回 false）：提示错误，不连接、不发 create，橙色音符和草稿记录都还在。
  const failing = await build(); failing.session.commit = () => false;
  await failing.panel.connect();
  assert.equal(failing.sent.length, 0, '没连接、没发 create'); assert.equal(Boolean(failing.client.active), false, '没进入联机');
  assert.deepEqual(failing.errors, [[t('audio-noteforge.s28a7e3f'), 'error']]); assert.deepEqual(failing.notices, [], '没提示保留了草稿');
  assert.equal(failing.onsets.draft?.notes.length, 2, '草稿记录还在'); assert.deepEqual(fakeXs(failing.session.chart), [100, 200, 50], '橙色音符还在');
});

test('原生模型只在完整上传后运行，复用并验证磁盘缓存，取消清理上传且IPC拒绝越权', async context => {
  const root = await mkdtemp(join(tmpdir(), 'rpen-onset-')); context.after(() => rm(root, { recursive: true, force: true }));
  const service = new AudioOnsetService(root, { python: process.execPath, script: 'fixture' }); let runs = 0;
  service.run = async (python, args) => { runs++; const request = JSON.parse(await readFile(args.at(-1), 'utf8')); await writeFile(request.output, new Uint8Array(new Float32Array(100).fill(.25).buffer)); return { engine: 'ddc', version: '.1', frames: 100, frameRate: 100 }; };
  const input = async () => { const token = await service.begin({ id: 'onset-test', sampleRate: 12000, frames: 12000, device: 'cpu' }); await service.write(token, 0, new Uint8Array(48000)); return token; };
  await assert.rejects(service.begin({ id: '../bad', frames: 10, sampleRate: 12000 }), /参数/);
  const token = await service.begin({ id: 'cancel', frames: 12000, sampleRate: 12000 }); await assert.rejects(service.execute(token), /完整/); await assert.rejects(service.write(token, 1, new Uint8Array(4)), /分片/); await service.cancel(token); assert.equal(service.jobs.size, 0);
  const first = await service.execute(await input()), second = await service.execute(await input()); assert.equal(runs, 1); assert.equal(second.cacheHit, true); assert.equal((await service.read(first.cacheId)).length, 400);
  const directory = join(root, 'cache', (await readdir(join(root, 'cache')))[0]); await writeFile(join(directory, 'salience.f32'), new Uint8Array(new Float32Array(100).fill(NaN).buffer)); const repaired = await service.execute(await input()); assert.equal(repaired.cacheHit, false); assert.equal(runs, 2); assert.deepEqual(await readdir(join(root, 'jobs')), []);
  await assert.rejects(service.read('../bad'), /句柄/);
  const handlers = new Map(), sender = { mainFrame: { url: 'rpe://app/' } }; installAudioOnsets({ ipcMain: { handle: (name, callback) => handlers.set(name, callback) }, service, origin: 'rpe://app', window: () => ({ webContents: sender }), dialog: {} }); const handle = handlers.get('rpen-audio-onsets');
  assert.equal((await handle({ sender: {}, senderFrame: {} }, { action: 'clear' })).ok, false); assert.equal((await handle({ sender, senderFrame: { url: 'rpe://app/' } }, { action: 'read', args: [first.cacheId] })).ok, false); assert.equal((await handle({ sender, senderFrame: sender.mainFrame }, { action: 'exec' })).ok, false);
});
