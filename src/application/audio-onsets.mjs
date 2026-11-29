import { analyzeAgentAudio } from '../core/agent-audio.mjs';
import { ONSET_DETECTORS, selectOnsetPeaks, estimateOnsetBpms } from '../core/audio-onsets.mjs';
import { checkAgentSignal } from '../core/agent-commands.mjs';
import { LocalOnsetDetector } from '../platform/audio-onsets.mjs';
import { LocalAudioMapper } from '../platform/audio-mapper.mjs';
import { LocalNoteforge } from '../platform/noteforge.mjs';
import { MAPPER_DEFAULTS, selectMapperPeaks, validateMapperSettings } from '../core/audio-mapper.mjs';
import { NOTEFORGE_DEFAULTS, selectNoteforgePeaks, validateNoteforgeSettings, noteforgeBeatToSeconds, noteforgePlacementXs, placeNoteforgeNotes } from '../core/noteforge.mjs';
import { agentTapNotes } from '../core/agent-chart.mjs';
import { TempoMap } from '../core/tempo.mjs';
import { beatValue } from '../core/beat.mjs';
import { snapTime } from '../core/edit-grid.mjs';
import { t } from '../i18n.mjs';

const sameBeat = (left, right) => Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((value, index) => Number(value) === Number(right[index]));
const draftColor = note => Array.isArray(note.color) && note.color[0] === 255 && note.color[1] === 170 && note.color[2] === 70;
const isDraftNote = note => Number(note.isFake) === 1 && draftColor(note);
// 草稿标记挂在 Symbol 键上，值是草稿记录：拖动、改键型、镜像、批量编辑都是 { ...note } 展开，移线、复制粘贴走 cloneNote，标记原样跟着走，撤销/重做换回的历史快照也带着；
// 而整谱 structuredClone 和 JSON 一律丢弃 Symbol 键，标记不可能被写进谱面文件。
const DRAFT = Symbol('noteforge-draft');
const snapshot = note => ({ startTime: [...note.startTime], endTime: [...note.endTime], positionX: note.positionX, type: note.type });
const matches = (note, snap) => Number(note.type) === snap.type && Math.abs(Number(note.positionX) - Number(snap.positionX)) < 1e-6 && sameBeat(note.startTime, snap.startTime);
// 一条线里属于草稿记录 record 的音符（marked：带标记；value：与落谱时的值快照一致；members：全部成员）。
// 强命中 = 带标记（编辑过也认得出）或值没变（对象被整体克隆、标记丢了之后的兜底）。草稿确实在这条线上时——有强命中，或它是跨本次谱面变化
// 延续下来的当前草稿（continued）——线上其余橙色假音符也一并算草稿：标记和值都没能留下的（复制粘贴出来的副本、克隆后又编辑过的）靠这一步收住。
// 落谱前就在谱面上的同色假音符是用户自己的（记在 own 里），不算。草稿不在这条线上时返回 null。
// wanted 是整张谱面还没对上的值快照，每份只认一次（见 draftSpots），带标记的音符也占掉自己那份；values 关着时只认带标记的音符。
const draftMembers = (record, notes, continued = false, wanted = record?.notes.slice(), values = true) => {
  if (!record || !Array.isArray(notes)) return null;
  const members = new Set(); let marked = 0, value = 0;
  for (const note of notes) {
    if (Number(note?.isFake) !== 1) continue;
    if (note[DRAFT] === record) { marked++; members.add(note); const index = wanted.findIndex(snap => matches(note, snap)); if (index >= 0) wanted.splice(index, 1); continue; }
    if (!values || !isDraftNote(note) || record.own.some(snap => matches(note, snap))) continue;
    const index = wanted.findIndex(snap => matches(note, snap));
    if (index < 0) { members.add(note); continue; }
    wanted.splice(index, 1); value++; members.add(note);
  }
  if (!members.size || !marked && !value && !continued) return null;
  return { marked, value, members };
};
// 多份草稿记录里找当前在谱面上的那份（见 pickDraft）。带标记的命中最多者优先（标记只属于这一份记录）；
// 其次的次序：值命中多者优先，再是延续下来的当前草稿，完全并列时后登记的优先。
const outranks = (rank, best) => rank[0] !== best[0] ? rank[0] > best[0] : rank[1] !== best[1] ? rank[1] > best[1] : rank[2] >= best[2];
// 不等结果的放弃（换谱、改设置、重新落谱前的清理）：超大谱时成败在后台落定，失败由 largeDocument 的 error 通道报出，这里只接住 rejection。
const quiet = result => { if (typeof result?.then === 'function') result.catch(() => {}); return result; };

// 分析中锁定的判定线的身份（lockTarget 记、placePeaks 凭句柄核对）。联机谱面的线带 _rpeCollabId、超大谱的带 _rpenLargeLine，整谱克隆、换页后仍在，
// 但要谱内唯一才可信（普通谱面里复制线会连 id 一起复制）。普通谱面的线没有 id，对象引用也不可靠（编辑器改线都是 { ...line } 展开），
// 所以锁定时在线对象上打 LINE 标记：展开会带上它，线被删除或被别的线顶替后才消失。structuredClone 和 JSON 不带 Symbol，标记进不了谱面文件。
const LINE = Symbol('noteforge-line'), LINE_IDS = ['_rpeCollabId', '_rpenLargeLine'];
const lockedIn = (chart, locked) => { const line = chart?.judgeLineList?.[locked.lineIndex]; return Boolean(line) && (locked.id ? line[locked.id] === locked.key : (line[LINE] ?? line) === locked.key); };

export class AudioOnsets extends EventTarget {
  constructor({ detector = new LocalOnsetDetector(), mapper = new LocalAudioMapper(), noteforge = new LocalNoteforge(), getTiming, getSession, getGrid } = {}) { super(); this.detector = detector; this.mapper = mapper; this.noteforge = noteforge; this.getTiming = getTiming; this.getSession = getSession; this.getGrid = getGrid; this.options = { ...MAPPER_DEFAULTS, ...NOTEFORGE_DEFAULTS, detector: mapper.bridge ? 'mapper' : detector.bridge ? 'ddc' : 'flux', minConfidence: detector.bridge ? .15 : .35, minGap: mapper.bridge ? .02 : .08, device: 'auto' }; this.cache = new WeakMap(); this.generation = 0; this.drafts = new WeakMap(); this.draftLines = new WeakMap(); this.watched = new WeakSet(); this.settling = false; this.draftTask = null; }
  changed() { this.dispatchEvent(new Event('change')); }
  configure(options) {
    const merged = { ...this.options, ...options }; const next = validateNoteforgeSettings(merged); if (options.detector && options.detector !== this.options.detector && options.minConfidence === undefined) next.minConfidence = options.detector === 'ddc' ? .15 : .35;
    if (options.detector && options.detector !== this.options.detector && options.minGap === undefined) next.minGap = ['mapper', 'noteforge'].includes(options.detector) ? .02 : .08;
    validateMapperSettings(next);
    if (!ONSET_DETECTORS.some(entry => entry.id === next.detector) || !Number.isFinite(next.minConfidence) || next.minConfidence < 0 || next.minConfidence > 1 || !Number.isFinite(next.minGap) || next.minGap < .02 || next.minGap > 2 || !['auto', 'cpu', 'cuda'].includes(next.device)) throw Error(t('audio-onsets.sc5e5034'));
    this.options = next; this.preview = null; this.changed();
  }
  clearPreview() { this.preview = null; this.changed(); }
  placementXs(peaks) { return noteforgePlacementXs(peaks); }
  resetForChart() { this.cancel(); const session = this.getSession?.(); if (this.draft) this.discardDraftQuietly(); else { this.preview = null; this.changed(); } this.draft = null; this.preview = null; this.draftTask = null; if (session) this.drafts.delete(session); this.generation++; this.changed(); }
  cancel() { this.controller?.abort(); }
  async analyze(buffer, options, signal) {
    checkAgentSignal(signal); if (this.busy) throw Error(t('audio-onsets.s8d704ac'));
    const settings = { ...this.options, ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) };
    if (settings.detector !== this.options.detector && options.minConfidence === undefined) settings.minConfidence = settings.detector === 'ddc' ? .15 : .35;
    if (settings.detector !== this.options.detector && options.minGap === undefined) settings.minGap = ['mapper', 'noteforge'].includes(settings.detector) ? .02 : .08;
    if (!ONSET_DETECTORS.some(entry => entry.id === settings.detector)) throw Error(t('audio-onsets.s68bb9c8'));
    if (settings.detector !== 'flux' && settings.focus && settings.focus !== 'all') throw Error(t('audio-onsets.s3e16511'));
    if (settings.detector === 'mapper') { validateMapperSettings(settings); settings.timing = settings.useChartTiming ? options.timing ?? this.getTiming?.(settings.sourceOffset ?? 0) ?? [] : []; }
    if (settings.detector === 'noteforge') {
      validateNoteforgeSettings(settings);
      const timing = options.timing ?? this.getTiming?.(settings.sourceOffset ?? 0) ?? [];
      settings.timing = timing.map(entry => ({ start_ms: Number((entry.seconds * 1000).toFixed(3)), bpm: Number(entry.bpm), meter: 4 })).filter(entry => Number.isFinite(entry.start_ms) && entry.start_ms >= 0 && Number.isFinite(entry.bpm) && entry.bpm > 0);
      // 默认整曲；面板给了有效区间就只跑这一段，省时间。
      const from = Math.max(0, Number(settings.noteforgeStart) || 0), to = Math.max(0, Number(settings.noteforgeEnd) || 0);
      settings.startSeconds = 0; settings.endSeconds = Number(buffer.duration) || 0;
      if (to > from) {
        let fromSeconds = from, toSeconds = to;
        if (settings.noteforgeRangeUnit === 'beats') {
          const chart = this.getSession?.()?.chart; if (!chart?.BPMList?.length) throw Error(t('audio-noteforge.s3b8e1c7'));
          fromSeconds = noteforgeBeatToSeconds(chart, from); toSeconds = noteforgeBeatToSeconds(chart, to);
        }
        settings.startSeconds = Math.max(0, Math.min(fromSeconds, settings.endSeconds - .5)); settings.endSeconds = Math.min(toSeconds, settings.endSeconds);
      }
    }
    this.controller = new AbortController(); const controller = this.controller, cancel = () => controller.abort(); signal?.addEventListener('abort', cancel, { once: true }); if (signal?.aborted) cancel();
    this.busy = true; this.progress = { message: t('audio-onsets.s8180288') }; this.changed();
    try {
      if (settings.detector === 'flux') return { ...await analyzeAgentAudio(buffer, { ...settings, signal: controller.signal }), detector: 'flux', threshold: settings.minConfidence, minGap: settings.minGap };
      let entries = this.cache.get(buffer); if (!entries) { entries = new Map(); this.cache.set(buffer, entries); }
      // 缓存键要带上真正决定结果的环境：桌面 CLI（注入了 rpenNoteforge.run）看 root/python/device，纯网页模式才看服务 url。
      // NoteForge 只把模型、区间、采样数、键型占比和时值交给 CLI：最小间隔、最多多押数在缓存之后才由 selectNoteforgePeaks 应用，
      // Tap 占比根本不发给 CLI，这几项改了不该重跑整段推理。
      const key = JSON.stringify([settings.detector, ...(settings.detector === 'noteforge' ? [] : [settings.startSeconds, settings.endSeconds]), ...(settings.detector === 'mapper' ? [settings.mapperModel, settings.mapperMode, settings.difficulty, settings.seed, settings.timing] : settings.detector === 'noteforge' ? [...(globalThis.rpenNoteforge?.run ? [settings.noteforgeRoot, settings.noteforgePython, settings.noteforgeDevice] : [settings.noteforgeUrl]), settings.noteforgeLevel, settings.startSeconds, settings.endSeconds, settings.noteforgeSamples, settings.noteforgeHoldRatio, settings.noteforgeFlickRatio, settings.noteforgeDragRatio, settings.timing] : [])]); let raw = entries.get(key), cacheHit = Boolean(raw);
      if (!raw) { raw = await (settings.detector === 'mapper' ? this.mapper : settings.detector === 'noteforge' ? this.noteforge : this.detector).analyze(buffer, settings, controller.signal, value => { this.progress = value; this.dispatchEvent(new Event('progress')); }); checkAgentSignal(controller.signal); entries.set(key, raw); if (entries.size > 6) entries.delete(entries.keys().next().value); cacheHit = raw.cacheHit === true; }
      checkAgentSignal(controller.signal);
      if (settings.detector === 'noteforge') {
        const peaks = selectNoteforgePeaks(raw.notes, settings);
        return { peaks, estimatedBpms: [], sampleRate: buffer.sampleRate, startSeconds: settings.startSeconds, endSeconds: settings.endSeconds, detector: 'noteforge', method: 'noteforge-rhythm-draft', cacheHit, model: { name: 'NoteForge r5', mode: raw.mode, level: settings.noteforgeLevel, samples: settings.noteforgeSamples, draftId: raw.draftId, revision: raw.revision }, minGap: settings.minGap, statistics: { generatedObjects: raw.notes.length, selected: peaks.length, warnings: raw.warnings?.length ?? 0 }, warnings: raw.warnings ?? [], caution: t('audio-noteforge.s2f5a8c1') };
      }
      if (settings.detector === 'mapper') {
        const peaks = selectMapperPeaks(raw.objects, settings);
        return { peaks, estimatedBpms: [], sampleRate: buffer.sampleRate, startSeconds: settings.startSeconds, endSeconds: settings.endSeconds, detector: 'mapper', method: 'mapperatorinator-rhythm-draft', cacheHit, model: { name: raw.model, revision: raw.modelRevision, sourceRevision: raw.sourceRevision, device: raw.device, gamemode: raw.gamemode, difficulty: raw.difficulty, seed: raw.seed, usedChartTiming: raw.usedChartTiming }, minGap: settings.minGap, statistics: { generatedObjects: raw.objects.length, selected: peaks.length, windows: raw.windows, channelMode: raw.channelMode }, caution: t('audio-onsets.sbb8e524') };
      }
      const peaks = selectOnsetPeaks(raw, settings), first = Math.max(0, Math.ceil((settings.startSeconds - raw.startSeconds) * raw.frameRate)), last = Math.min(raw.salience.length, Math.ceil((settings.endSeconds - raw.startSeconds) * raw.frameRate));
      return { peaks, estimatedBpms: estimateOnsetBpms(raw.salience.subarray(first, last), raw.frameRate), sampleRate: buffer.sampleRate, startSeconds: settings.startSeconds, endSeconds: settings.endSeconds, detector: 'ddc', method: 'ddc-onset-cnn', focus: 'all', threshold: settings.minConfidence, minGap: settings.minGap, cacheHit, model: { version: raw.version, revision: raw.revision, frameRate: raw.frameRate, device: raw.device }, statistics: { frames: last - first, selected: peaks.length, channelMode: raw.channelMode }, caution: t('audio-onsets.s8504ccf') };
    } finally { signal?.removeEventListener('abort', cancel); this.busy = false; this.progress = null; this.controller = null; this.changed(); }
  }
  // 草稿的落谱、保留、放弃都会自己提交并触发会话变化；这期间由方法自己维护 this.draft，监听不必再对账。
  settled(task) { const previous = this.settling; this.settling = true; try { return task(); } finally { this.settling = previous; } }
  // 登记草稿记录并监听这份谱面会话的历史变化。撤销/重做只是换回历史里的旧谱面对象，this.draft 不会自己跟着变：
  // 每次谱面对象换了，就看草稿音符是否回到谱面里，据此恢复或清掉 this.draft（保留/放弃入口随之出现或消失）。
  // 记录按会话隔离，换谱（resetForChart）即遗忘；最多留 64 份，超出丢最旧的。
  remember(session, record) {
    if (!session || typeof session.addEventListener !== 'function') return;
    const records = this.drafts.get(session) ?? [];
    records.push(record); if (records.length > 64) records.shift();
    this.drafts.set(session, records);
    if (this.watched.has(session)) return;
    this.watched.add(session);
    let seen = session.chart;
    session.addEventListener('change', () => {
      const chart = session.chart; if (chart === seen) return;
      const previous = seen; seen = chart;
      // 超大谱的草稿转正/删除在途时（draftTask）由 settleDraft 收尾，监听不对账：旧草稿不会被一次 notify 清掉或换成别的记录。
      if (this.settling || this.draftTask || (this.draft && this.draft.session !== session)) return;
      // 先按变化前的谱面记下“草稿不在的线上”的假音符，再对账：这次变化若正好把草稿移到或粘贴到那条线上，线上原有的假音符已被记成用户自己的。
      if (this.draft) this.rememberOwn(this.draft, previous);
      // 谱面里连一个假音符都没有时，任何草稿记录都不可能落在这里：直接跳过全部旧档案，不逐条扫描。
      const found = this.scan(chart).fakes.length ? this.pickDraft(this.drafts.get(session) ?? [], chart) : null;
      if (found === this.draft) return;
      this.draft = found; this.preview = null; this.changed();
    });
  }
  // 一张谱面的扫描结果，按谱面对象缓存，一张谱面只扫一遍（没有假音符、一个标记都没有的克隆谱面也记下空结果）：
  // fakes 是各线的假音符（[线下标, 音符]），marked 是每份草稿记录带标记的音符落在哪条线。落谱之后增删线、调顺序会让登记的下标失效，
  // 所以凭带标记的草稿音符重新定位；同一条记录的标记分散在几条线上（复制粘贴）时，登记的那条优先。
  scan(chart) {
    let scan = chart && typeof chart === 'object' ? this.draftLines.get(chart) : undefined;
    if (!scan) {
      const marked = new Map(), fakes = [];
      chart?.judgeLineList?.forEach((line, index) => {
        let notes;
        for (const note of line?.notes ?? []) {
          if (Number(note?.isFake) === 1) (notes ??= []).push(note);
          const owner = note?.[DRAFT]; if (owner && (index === owner.lineIndex || !marked.has(owner))) marked.set(owner, index);
        }
        if (notes) fakes.push([index, notes]);
      });
      scan = { marked, fakes };
      if (chart && typeof chart === 'object') this.draftLines.set(chart, scan);
    }
    return scan;
  }
  // 草稿所在判定线的下标：带标记的音符在哪条线上就在哪条线上，一个标记都没有时仍是登记的那条。
  draftLine(record, chart) { return this.scan(chart).marked.get(record) ?? record.lineIndex; }
  // 这份记录在整张谱面上的落点：lines 列出有它音符的每条线及线上的成员（见 draftMembers），marked / value 是合计的强命中数；谱面上没有它的音符时为 null。
  // 草稿会跨线：移线、剪切粘贴把它整条挪到别的线，复制粘贴让同一条记录的音符分布在几条线上——每条线都要认，保留、放弃、保存快照才不留 isFake。
  // 所在线先对并带延续识别（continued）；它认剩的值快照才轮到其余线，所在线上还在的草稿音符不会被别处碰巧同值的假音符抢注。
  // 其余线上只认带标记的音符（移线、粘贴时标记跟着音符走），以及当前草稿按值对得上的音符（超大谱换页、整谱克隆丢了标记之后的移线）；
  // 已结束的记录不在别的线上按值认，免得凭一处碰巧同值的假音符复活、把那条线上的假音符从保存快照里滤掉。
  draftSpots(record, chart) {
    const scan = this.scan(chart); if (!scan.fakes.length) return null;
    const home = this.draftLine(record, chart), current = record === this.draft, wanted = record.notes.slice(), entries = scan.fakes;
    const lines = []; let marked = 0, value = 0;
    const visit = (lineIndex, fakes, continued, values) => {
      const found = draftMembers(record, fakes, continued, wanted, values); if (!found) return;
      lines.push([lineIndex, found]); marked += found.marked; value += found.value;
    };
    for (const [lineIndex, fakes] of entries) if (lineIndex === home) visit(lineIndex, fakes, current, true);
    for (const [lineIndex, fakes] of entries) if (lineIndex !== home) visit(lineIndex, fakes, false, current);
    return lines.length ? { lines, marked, value } : null;
  }
  // 多份草稿记录里找当前在谱面上的那份（各记录看自己的落点）。谱面没有假音符时直接返回，不翻旧档案。
  pickDraft(records, chart) {
    if (!this.scan(chart).fakes.length) return null;
    let best = null;
    for (const record of records) {
      const found = this.draftSpots(record, chart); if (!found) continue;
      const rank = [found.marked, found.value, record === this.draft ? 1 : 0];
      if (!best || outranks(rank, best.rank)) best = { record, rank };
    }
    return best?.record ?? null;
  }
  // 草稿此刻不在的线上，没带标记的假音符都是用户自己的：记下值快照（own 落谱时只记了当时谱面上已有的）。之后草稿移到或粘贴到那条线上，
  // 线上原有的假音符已被记下，不会被连带转正、删除或从保存快照里滤掉。
  rememberOwn(record, chart) {
    const present = new Set((this.draftSpots(record, chart)?.lines ?? []).map(([lineIndex]) => lineIndex));
    for (const [lineIndex, fakes] of this.scan(chart).fakes) {
      if (present.has(lineIndex)) continue;
      for (const note of fakes) if (!note[DRAFT] && !record.own.some(snap => matches(note, snap))) record.own.push(snapshot(note));
    }
  }
  // 草稿只在生成它的那个谱面会话里有效，换谱后不能拿旧坐标去改新谱。notes 是落谱时的值快照；音符对象本身挂上标记（见 DRAFT）。
  draftState(session, lineIndex, added, chart) {
    const fresh = new Set(added);
    const record = { session, lineIndex, notes: added.map(snapshot),
      // 落谱前谱面上已有的橙色假音符是用户自己的（不只在落谱这条线上，草稿之后会移线）：记下值快照，之后不当作草稿转正或删除。
      own: chart.judgeLineList.flatMap(line => line?.notes ?? []).filter(note => isDraftNote(note) && !fresh.has(note)).map(snapshot) };
    for (const note of added) note[DRAFT] = record;
    return record;
  }
  // 落谱提交。草稿音符在提交前打上标记（提交链路不克隆音符对象，所以之后撤销回来仍能凭标记认出草稿），记录在提交成功后才登记。
  // session.commit 返回 false 表示什么都没提交（超大谱正忙，或 mod 钩子取消了提交）：不能当成已落谱，否则状态栏报“已落 N 个”而谱面没有变化。
  commitPlaced(session, target, placed, draft) {
    const record = draft ? this.draftState(session, target, placed.added, placed.chart) : null;
    if (session.commit(draft ? t('audio-noteforge.s9a4c2e7') : t('audio-noteforge.s4d8a1c5'), placed.chart) === false) throw Error(t('audio-noteforge.s28a7e3f'));
    if (record) { this.remember(session, record); this.draft = record; }
  }
  // 分析开始时锁定目标判定线：记下它的身份，落谱时把句柄带回来（placePeaks 的 locked）核对。
  lockTarget(lineIndex) {
    const lines = this.getSession?.()?.chart?.judgeLineList ?? [], line = lines[lineIndex];
    if (!line) throw Error(t('audio-noteforge.s9a1d4e6'));
    const id = LINE_IDS.find(name => line[name] != null && lines.filter(other => other?.[name] === line[name]).length === 1);
    if (!id) line[LINE] ??= Symbol('noteforge-lock');
    return { lineIndex, id, key: id ? line[id] : line[LINE] };
  }
  // 把预览的候选落成当前判定线上的 Tap，走原生撤销历史。传 xs 就按每个音符自己的 x 落。
  applyPeaks(peaks, options) { return this.settled(() => this.placePeaks(peaks, options)); }
  placePeaks(peaks, { positionX = 0, xs, lineIndex, locked = null, draft = false, generation, snap = false, dropNegative = false } = {}) {
    if (generation !== undefined && generation !== this.generation) throw Error(t('audio-noteforge.s4c7a2e1'));
    // 联机房间里不落草稿。草稿只靠本机记录认（音符上的标记、this.drafts），而联机时 session.commit 走协作提交：标记随 identifyChart 的克隆丢掉，
    // 橙色 isFake 音符被当成普通 edit 广播给其他成员；他们没有这份记录，保存和导出都剔除不了。放在弃用旧草稿之前，已有的草稿才不会被连带弃用并广播出去。
    if (draft && this.getSession?.()?.collaboration) throw Error(t('audio-noteforge.s7144ca0'));
    // 分析期间锁定的判定线：落谱前核对还是那一条、还在原来的位置。对不上（被删除、调序、替换）就报错，旧草稿也不动，不能拿旧下标落到现在的线上。
    if (locked && !lockedIn(this.getSession?.()?.chart, locked)) throw Error(t('audio-noteforge.s6d1b3e8'));
    if (draft && this.draft) this.discardDraftQuietly();
    const session = this.getSession?.(); if (!session) throw Error(t('audio-noteforge.s5c3e7b1'));
    const target = Number.isInteger(lineIndex) && lineIndex >= 0 && lineIndex < (session.chart.judgeLineList?.length ?? 0) ? lineIndex : session.lineIndex;
    const chart = session.chart, line = chart.judgeLineList[target]; if (!line) throw Error(t('audio-noteforge.s9a1d4e6'));
    if (!Array.isArray(peaks) || !peaks.length) throw Error(t('audio-noteforge.s7b3c9e2'));
    const tempo = new TempoMap(chart.BPMList), offset = Number(chart.META?.offset ?? 0) / 1000, factor = line.bpmfactor ?? 1;
    const snapping = snap === true && this.options.noteforgeSnap !== false;
    const division = Math.max(1, Number(this.getGrid?.()?.division) || 4);
    // 吸附不钳到第 0 拍：负时间照常吸到最近的网格线（可能是负拍），不会整段塌到第 0 拍。
    const at = peaks.map(peak => { const seconds = Number(peak.seconds) - offset; return snapping ? beatValue(snapTime(seconds, division, tempo, factor, { clamp: false })) : tempo.beat(seconds, factor); });
    // NoteForge 落点不收负拍（谱面偏移之前的候选）：开不开吸附、带不带 xs、是不是多押都一样丢掉，计入 skipped。
    const candidates = peaks.length, landable = peaks.map((peak, index) => index).filter(index => !dropNegative || at[index] >= 0);
    const kept = landable.map(index => peaks[index]), beats = landable.map(index => at[index]);
    const keys = snapping ? beats.map(beat => beat.toFixed(6)) : kept.map(peak => Number(peak.seconds).toFixed(6));
    const endBeats = kept.map((peak, index) => {
      const start = Number(peak.seconds), end = Number(peak.endSeconds);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start + 1e-7) return null;
      const duration = tempo.beat(end - offset, factor) - tempo.beat(start - offset, factor);
      return duration > 1e-9 ? beats[index] + duration : null;
    });
    if (Array.isArray(xs) && xs.length) {
      const entries = landable.map((index, slot) => ({ beat: beats[slot], x: xs[index] ?? positionX, type: kept[slot].type, ...(endBeats[slot] == null ? {} : { endBeat: endBeats[slot] }) }));
      const placed = placeNoteforgeNotes(chart, target, entries, draft);
      if (!placed.count) throw Error(t('audio-noteforge.s7b3c9e2'));
      this.commitPlaced(session, target, placed, draft);
      return { added: placed.count, skipped: candidates - placed.count, candidates };
    }
    const groups = new Map();
    kept.forEach((peak, index) => { const key = keys[index], group = groups.get(key); if (group) group.push(index); else groups.set(key, [index]); });
    const chords = [...groups.values()].filter(group => group.length > 1);
    if (chords.length) {
      const entries = kept.map((peak, index) => {
        const group = groups.get(keys[index]), slot = group.indexOf(index), count = group.length;
        const spacing = count > 1 ? Math.min(200, 1350 / (count - 1)) : 0, half = (count - 1) * spacing / 2;
        const center = count > 1 ? Math.max(-675 + half, Math.min(675 - half, positionX)) : positionX;
        const x = count > 1 ? center + (slot - (count - 1) / 2) * spacing : positionX;
        return { beat: beats[index], x: Math.max(-675, Math.min(675, x)), type: peak.type, ...(endBeats[index] == null ? {} : { endBeat: endBeats[index] }) };
      });
      const placed = placeNoteforgeNotes(chart, target, entries, draft);
      if (!placed.count) throw Error(t('audio-noteforge.s7b3c9e2'));
      this.commitPlaced(session, target, placed, draft);
      return { added: placed.count, skipped: candidates - placed.count, candidates };
    }
    const result = agentTapNotes(chart, target, beats, positionX, draft, kept.map(peak => peak.type), endBeats);
    if (!result.count) throw Error(t('audio-noteforge.s7b3c9e2'));
    this.commitPlaced(session, target, result, draft);
    return { added: result.count, skipped: candidates - result.count, candidates };
  }
  // 保留/放弃先克隆谱面再改；认音符时用克隆前对应的原对象（source[线][下标]），这样标记也能用上。草稿跨了几条线（移线、复制粘贴）就改几条线。
  keepDraft() {
    return this.settled(() => {
      const draft = this.draft, session = this.getSession?.();
      if (!draft) throw Error(t('audio-noteforge.s6c2b8e1'));
      if (!session) throw Error(t('audio-noteforge.s5c3e7b1'));
      if (draft.session && draft.session !== session) { this.draft = null; this.preview = null; this.changed(); throw Error(t('audio-noteforge.s4c7a2e1')); }
      const source = session.chart.judgeLineList, chart = structuredClone(session.chart); let kept = 0;
      for (const [lineIndex, found] of this.draftSpots(draft, session.chart)?.lines ?? []) {
        const line = chart.judgeLineList[lineIndex], original = source[lineIndex]?.notes; if (!line?.notes) continue;
        line.notes.forEach((note, index) => {
          if (!found.members.has(original[index])) return;
          note.isFake = 0; note.alpha = 255; if (draftColor(note)) delete note.color; kept++;
        });
        line.numOfNotes = line.notes.length;
      }
      // 提交被拒（超大谱正忙）时草稿还原样在线上：抛错、不动 this.draft，不能报“已保留 N 个”。
      if (kept) {
        if (session.commit(t('audio-noteforge.s4b7d1a9'), chart) === false) throw Error(t('audio-noteforge.s28a7e3f'));
        if (session.largeDocument) return this.settleDraft(draft, session, kept);
      }
      this.draft = null; this.preview = null; this.changed(); return kept;
    });
  }
  discardDraft() {
    return this.settled(() => {
      const draft = this.draft, session = this.getSession?.(); let removed = 0;
      if (draft && session?.chart && (!draft.session || draft.session === session)) {
        const source = session.chart.judgeLineList, chart = structuredClone(session.chart);
        for (const [lineIndex, found] of this.draftSpots(draft, session.chart)?.lines ?? []) {
          const line = chart.judgeLineList[lineIndex], original = source[lineIndex]?.notes; if (!line?.notes) continue;
          line.notes = line.notes.filter((note, index) => { if (!found.members.has(original[index])) return true; removed++; return false; });
          line.numOfNotes = line.notes.length;
        }
        if (removed) {
          // 提交被拒（超大谱正忙）时草稿还原样在线上：入口留着下次再放弃，也不报“已弃用 N 个”。这里不能抛错——换谱、改设置、
          // 重新落谱都先调它清草稿，不能因为超大谱正忙而中断。
          if (session.commit(t('audio-noteforge.s2e8c4b6'), chart) === false) return 0;
          if (session.largeDocument) return this.settleDraft(draft, session, removed);
        }
      }
      this.draft = null; this.preview = null; this.changed(); return removed;
    });
  }
  // 超大谱的提交只是排进工作线程（session.commit 返回 true），成败要等 largeDocument.pending 落定。落定前草稿记录和预览都留着，
  // 对账监听也不碰它（见 remember）；落定成功才清，而且只清这次操作自己的那份记录；失败则原样留着，把错误交给调用方。
  // 返回的 promise 只属于这次操作；draftTask 指向在途的那一个，save() 据此等它落定、失败即中止。
  settleDraft(draft, session, count) {
    const task = session.largeDocument.pending.then(() => {
      if (this.draftTask === task) this.draftTask = null;
      if (this.draft === draft) { this.draft = null; this.preview = null; }
      this.changed(); return count;
    }, error => { if (this.draftTask === task) this.draftTask = null; this.changed(); throw error; });
    this.draftTask = task; this.changed(); return task;
  }
  // 换谱、改设置、重新落谱前的清理：不等结果。超大谱时成败在后台落定，失败由 largeDocument 的 error 通道报出。
  discardDraftQuietly() { return quiet(this.discardDraft()); }
  // 保存时不把橙色草稿写进谱面文件。不看 this.draft 此刻是否为空（撤销后可能还没对账上），而是按这份谱面会话
  // 登记的全部草稿记录，把仍在谱面里的 isFake 草稿音符一律滤掉（草稿跨了几条线就滤几条线）；只替换有草稿的判定线，其他对象保持原样。
  chartWithoutDraft(chart) {
    const records = this.drafts.get(this.getSession?.());
    if (!chart?.judgeLineList || !records?.length || !this.scan(chart).fakes.length) return chart;
    const judgeLineList = chart.judgeLineList.slice(); let removed = 0;
    for (const record of records) {
      for (const [lineIndex, found] of this.draftSpots(record, chart)?.lines ?? []) {
        const line = judgeLineList[lineIndex]; if (!line?.notes?.length) continue;
        const notes = line.notes.filter(note => !found.members.has(note));
        if (notes.length === line.notes.length) continue;
        judgeLineList[lineIndex] = { ...line, notes, numOfNotes: notes.length }; removed += line.notes.length - notes.length;
      }
    }
    return removed ? { ...chart, judgeLineList } : chart;
  }
}
