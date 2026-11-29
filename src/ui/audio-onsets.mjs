import { ONSET_DETECTORS } from '../core/audio-onsets.mjs';
import { localPreferences } from '../platform/local-preferences.mjs';
import { MAPPER_MODELS } from '../core/audio-mapper.mjs';
import { noteforgeBeatToSeconds, noteforgeSecondsToBeat } from '../core/noteforge.mjs';
import { cliFailureMessage } from '../platform/noteforge.mjs';
import { beatValue, formatBeat, fromNumber, parseBeat } from '../core/beat.mjs';
import { evaluateNumericExpression } from '../core/numeric-expression.mjs';
import { t } from '../i18n.mjs';

const node = (tag, text = '', className = '') => { const element = document.createElement(tag); element.textContent = text; element.className = className; return element; };
const preferenceKey = 'rpe-next-audio-onsets-v1';

export class AudioOnsetsPanel {
  constructor(onsets, sources, notify) {
    this.onsets = onsets; this.sources = sources; this.notify = notify; this.host = node('div', '', 'audio-onsets-panel'); this.positionX = 0; this.pending = false; this.cleaningCache = false;
    try { const options = JSON.parse(localPreferences.getItem(preferenceKey) ?? '{}'); if (options.detector === 'mapper' && !onsets.mapper.bridge || options.detector === 'ddc' && !onsets.detector.bridge) options.detector = 'flux'; onsets.configure(options); } catch {}
    onsets.addEventListener('change', () => this.render()); onsets.addEventListener('progress', () => this.progress());
    const liveSession = onsets.getSession?.(); liveSession?.addEventListener?.('change', () => this.updateLineTarget());
    globalThis.addEventListener?.('rpen-session-change', () => this.updateLineTarget());
    for (const backend of [onsets.detector, onsets.mapper]) backend.bridge?.onProgress(value => { if (value.id === 'environment' && this.configuring) { this.statusText = value.message ?? t('audio-onsets.sd7b86bc'); this.progress(); } }); this.render();
    if (globalThis.rpenNoteforge?.locate && !onsets.options.noteforgeRoot) globalThis.rpenNoteforge.locate().then(result => { if (result?.root && !this.onsets.options.noteforgeRoot) { this.setting('noteforgeRoot', result.root); this.render(); } }).catch(() => {});
  }
  button(label, task) { const button = node('button', label); button.type = 'button'; button.onclick = async () => { try { await task(); } catch (error) { this.statusText = error.message; this.notify(error.message, error.name === 'AbortError' ? 'warning' : 'error'); } this.render(); }; return button; }
  backend() { const onsets = this.onsets, detector = onsets.options.detector; return detector === 'mapper' ? onsets.mapper : detector === 'noteforge' ? onsets.noteforge : onsets.detector; }
  async environment(action) {
    if (this.configuring) return; this.configuring = true; this.statusText = t('audio-onsets.sec8954c'); this.render();
    try { const backend = this.backend(), info = await backend.call(action); if (info) this.statusText = info.ready ? t('audio-onsets.s5bf1ec3', { p0: info.engine === 'mapper' ? 'Mapperatorinator · PyTorch ' + info.torch : 'DDC ' + info.version, p1: info.cuda ? t('audio-onsets.scdfcf6d') : 'CPU', p2: info.pythonPath }) : info.message; }
    finally { this.configuring = false; this.render(); }
  }
  async probeNoteforge() {
    if (this.configuring) return; this.configuring = true; this.statusText = t('audio-noteforge.s9b3d1f7'); this.render();
    try { const info = await this.onsets.noteforge.probe(this.onsets.options); this.statusText = info.ready ? t('audio-noteforge.s0e5b7a2') : t('audio-noteforge.s4f9c1d6', { p0: info.message ?? '' }); }
    catch (error) { this.statusText = error.message; this.notify(error.message, 'error'); }
    finally { this.configuring = false; this.render(); }
  }
  setting(name, value) { if (this.pending) return; if (this.onsets.draft) this.onsets.discardDraftQuietly(); this.onsets.configure({ [name]: value }); localPreferences.setItem(preferenceKey, JSON.stringify(this.onsets.options)); }
  changeRangeUnit(unit) {
    if (this.pending) return;
    const previous = this.onsets.options.noteforgeRangeUnit === 'beats' ? 'beats' : 'seconds';
    if (unit === previous) return; if (this.onsets.draft) this.onsets.discardDraftQuietly();
    let start = Math.max(0, Number(this.onsets.options.noteforgeStart) || 0), end = Math.max(0, Number(this.onsets.options.noteforgeEnd) || 0);
    try {
      if (unit === 'beats') {
        const chart = this.onsets.getSession?.()?.chart; if (!chart?.BPMList?.length) throw Error(t('audio-noteforge.s3b8e1c7'));
        if (start) start = noteforgeSecondsToBeat(chart, start);
        if (end) end = noteforgeSecondsToBeat(chart, end);
      } else {
        const chart = this.onsets.getSession?.()?.chart; if (!chart?.BPMList?.length) throw Error(t('audio-noteforge.s3b8e1c7'));
        if (start) start = noteforgeBeatToSeconds(chart, start);
        if (end) end = noteforgeBeatToSeconds(chart, end);
      }
      const round = value => Number(value.toFixed(3));
      this.onsets.configure({ noteforgeRangeUnit: unit, noteforgeStart: round(start), noteforgeEnd: round(end) });
      localPreferences.setItem(preferenceKey, JSON.stringify(this.onsets.options)); this.render();
    } catch (error) { this.statusText = error.message; this.notify(error.message, 'error'); this.render(); }
  }
  // 解析阶段（取音源、解码、混音）和分析阶段都能取消。分析阶段走 onsets.cancel()；解析阶段解析本身可能要等解码
  // 结束才停下，所以先作废令牌、面板立刻恢复空闲，旧流程等解析结束时发现令牌已换就不再往下走。
  cancel() {
    if (this.onsets.busy) { this.onsets.cancel(); return; }
    const controller = this.resolving; if (!controller) return;
    controller.abort(); this.resolving = null; this.pending = false;
    this.statusText = t(this.onsets.options.detector === 'noteforge' ? 'audio-noteforge.s2d7c9f3' : 'agent-commands.sb5b228a'); this.render();
  }
  // 采音在进行：解析阶段 pending 为真，分析阶段 onsets.busy 也为真。换谱前据此决定要不要确认。
  get busy() { return Boolean(this.pending || this.onsets.busy); }
  // 换谱时停掉这轮采音（确认框选“继续切换”，或 replaceChart 给未经确认的换谱兜底）：解析的 AbortController 和核心分析的 controller 都停，
  // 令牌一并作废——旧流程收尾时发现已不持有令牌，就不再往下分析、不落草稿、不改状态、不报错（见 analyze 的 catch / finally）。
  interrupt() {
    if (this.onsets.busy) this.onsets.cancel();
    const controller = this.resolving; if (!controller) return;
    controller.abort(); this.resolving = null; this.pending = false; this.targetLineIndex = null; this.render();
  }
  async analyze({ apply = true } = {}) {
    if (this.onsets.busy || this.pending) { this.cancel(); return; }
    // 联机房间里不落草稿（见 AudioOnsets.placePeaks）：在解析音源、跑模型之前就拒绝，别让用户白等几分钟。
    if (!apply && this.onsets.getSession?.()?.collaboration) throw Error(t('audio-noteforge.s7144ca0'));
    // resolving 兼作这次采音的令牌：只有仍持有令牌的流程才能改 pending 和收尾。
    const controller = this.resolving = new AbortController();
    this.pending = true; this.render();
    try {
      const generation = this.onsets.generation, analysisSession = this.onsets.getSession?.();
      const entry = await this.sources.resolveForAnalysis(undefined, controller.signal), revision = this.sources.revision, offset = 0, selection = this.sources.selectedIds.join('\0');
      if (this.resolving !== controller) return;
      const current = Number(this.sources.getAudio().time) || 0, end = Math.min(offset + entry.buffer.duration, current + 10);
      if (!(end > current)) throw Error(t('audio-onsets.sfe4fd1b'));
      const range = this.sources.range(entry, current, end), options = this.onsets.options;
      if (options.detector === 'noteforge' && Number(options.noteforgeEnd) > Number(options.noteforgeStart)) { range.startSeconds = Number(options.noteforgeStart); range.endSeconds = Math.min(Number(options.noteforgeEnd), entry.buffer.duration); }
      const lockLine = options.detector === 'noteforge';
      const lineIndex = lockLine ? (this.onsets.getSession?.()?.lineIndex ?? 0) : null;
      // 锁定不只是显示：记下这条线的身份，落谱前核对还是它、还在原位，否则报错不落（见 AudioOnsets.lockTarget / placePeaks）。
      const locked = lockLine ? this.onsets.lockTarget(lineIndex) : null;
      if (lockLine) { this.targetLineIndex = lineIndex; this.updateLineTarget(); }
      try {
        const result = await this.onsets.analyze(entry.buffer, { ...range, sourceOffset: offset });
        if (this.resolving !== controller) return;
        if (revision !== this.sources.revision || !this.sources.isCurrent(entry)) throw Error(t('audio-onsets.s5655475'));
        if (generation !== this.onsets.generation || analysisSession !== this.onsets.getSession?.()) throw Error(t('audio-noteforge.s4c7a2e1'));
        this.onsets.preview = { ...result, buffer: entry.buffer, source: entry.id, selection, sourceRevision: revision, offsetSeconds: 0 }; this.onsets.changed();
        if (options.detector === 'noteforge') {
          if (apply) {
            const xs = options.layoutEnabled ? this.onsets.placementXs(result.peaks) : null;
            if (generation !== this.onsets.generation || analysisSession !== this.onsets.getSession?.()) throw Error(t('audio-noteforge.s4c7a2e1'));
            const placed = this.onsets.applyPeaks(result.peaks, { positionX: this.positionX, xs, lineIndex, locked, generation, snap: options.noteforgeSnap, dropNegative: true });
            this.statusText = t('audio-noteforge.s1c9f5a3', { p0: placed.added, p1: placed.skipped });
          } else { const xs = options.layoutEnabled ? this.onsets.placementXs(result.peaks) : null; if (generation !== this.onsets.generation || analysisSession !== this.onsets.getSession?.()) throw Error(t('audio-noteforge.s4c7a2e1')); const placed = this.onsets.applyPeaks(result.peaks, { positionX: this.positionX, xs, lineIndex, locked, draft: true, generation, snap: options.noteforgeSnap, dropNegative: true }); this.statusText = t('audio-noteforge.s4d8b2f6', { p0: placed.added }); }
        }
        else this.statusText = t('audio-onsets.s4502cb0', { p0: result.peaks.length, p1: options.detector === 'mapper' ? t('audio-onsets.scfa5beb') : t('audio-onsets.s6597711'), p2: current.toFixed(2), p3: end.toFixed(2), p4: options.detector === 'mapper' ? 'Mapperatorinator ' + result.model.name : options.detector === 'ddc' ? 'DDC' : t('audio-onsets.s97b3dd0') }); this.render();
      } finally { if (lockLine && this.resolving === controller) { this.targetLineIndex = null; this.updateLineTarget(); } }
    } catch (error) {
      // 已取消（或已被新一轮采音取代）的旧流程不再报错，免得盖掉新一轮的状态。
      if (this.resolving !== controller) return;
      throw error;
    } finally {
      // 只有仍持有令牌的流程才收尾：清 pending，并让特征缓存占用重新统计（采音会往缓存里写）。被换谱作废的旧流程只重绘。
      if (this.resolving === controller) { this.resolving = null; this.pending = false; if (this.onsets.options.detector === 'noteforge') this.cacheBytes = undefined; }
      this.render();
    }
  }
  // 特征缓存（userData/noteforge-cache）只增不减：显示占用并给清理入口。占用异步取，取到后重绘一次。
  refreshCacheUsage() {
    if (this.cacheBytes !== undefined || this.cacheLoading || !globalThis.rpenNoteforge?.cache) return;
    this.cacheLoading = true;
    globalThis.rpenNoteforge.cache('status').then(result => { this.cacheBytes = result?.ok ? result.bytes : null; this.cachePath = result?.ok ? result.path : null; }, () => { this.cacheBytes = null; this.cachePath = null; })
      .finally(() => { this.cacheLoading = false; this.render(); });
  }
  cacheControls() {
    this.refreshCacheUsage();
    const row = node('div', '', 'audio-source-actions'), clear = this.button(t('audio-noteforge.s40e95c2'), async () => {
      if (!confirm(t('audio-noteforge.s0d84d80'))) return;
      // 清理是异步的（统计占用加整目录删除）：期间“预览/生成”会被主进程拒掉，这里同步禁用，结束再恢复。
      this.cleaningCache = true; this.render();
      try {
        // 主进程拒绝（生成中、不支持的操作）带稳定 code：换成当前语言的文案；没有 code 的照旧透出 message。
        const result = await globalThis.rpenNoteforge.cache('clear'); if (!result?.ok) throw Error(cliFailureMessage(result));
        this.cacheBytes = 0; this.statusText = t('audio-noteforge.saddeb9b', { p0: (result.bytes / 1024 ** 2).toFixed(1) });
      } finally { this.cleaningCache = false; this.render(); }
    });
    clear.disabled = this.onsets.busy || this.pending || this.configuring || this.cleaningCache || !this.cacheBytes;
    row.append(clear);
    const pathHint = this.cachePath ? node('p', t('audio-noteforge.s3e9c1f2', { p0: this.cachePath }), 'hint') : null;
    const usageHint = node('p', this.cacheBytes == null ? '' : t('audio-noteforge.se9eec1d', { p0: (this.cacheBytes / 1024 ** 2).toFixed(1) }), 'hint');
    return [row, ...(pathHint ? [pathHint] : []), usageHint];
  }
  render() {
    const onsets = this.onsets, detector = onsets.options.detector, isMapper = detector === 'mapper', isNoteforge = detector === 'noteforge', backend = this.backend(), bridged = Boolean(globalThis.rpenLocalService?.request), cli = Boolean(globalThis.rpenNoteforge?.run); this.host.replaceChildren(); this.host.append(node('h3', t('audio-onsets.s239ca8d')));
    const algorithm = node('label', t('audio-onsets.s2b362f8'), 'field'), select = node('select'); select.setAttribute('aria-label', t('audio-onsets.s7966d12')); select.replaceChildren(...ONSET_DETECTORS.map(entry => new Option(entry.name, entry.id))); select.value = onsets.options.detector; select.disabled = onsets.busy || this.pending || this.configuring; select.onchange = () => this.setting('detector', select.value); algorithm.append(select); this.host.append(algorithm);
    if (isMapper) {
      for (const [name, title, choices] of [['mapperModel', t('audio-onsets.s0ad017e'), MAPPER_MODELS.map(model => [model.id, model.name])], ['mapperMode', t('audio-onsets.s85dcb29'), [[3, t('audio-onsets.sd3f29cb')], [0, t('audio-onsets.s5e1d94c')]]]]) {
        const label = node('label', title, 'field'), input = node('select'); input.setAttribute('aria-label', title); input.replaceChildren(...choices.map(([value, text]) => new Option(text, value))); input.value = onsets.options[name]; input.disabled = onsets.busy || this.pending || this.configuring; input.onchange = () => this.setting(name, name === 'mapperMode' ? Number(input.value) : input.value); label.append(input); this.host.append(label);
      }
      for (const [name, title, min, max, step] of [['difficulty', t('audio-onsets.s9f6b3c7'), .1, 15, .1], ['seed', t('audio-onsets.sed73926'), 0, 0xffffffff, 1]]) {
        const label = node('label', title, 'field'), input = node('input'); input.type = 'number'; input.min = min; input.max = max; input.step = step; input.value = onsets.options[name]; input.setAttribute('aria-label', title); input.disabled = onsets.busy || this.pending; input.onchange = () => { try { this.setting(name, Number(input.value)); } catch (error) { this.notify(error.message, 'error'); this.render(); } }; label.append(input); this.host.append(label);
      }
      const label = node('label', t('audio-onsets.sb1ad39a'), 'field'), checkbox = node('input'); checkbox.type = 'checkbox'; checkbox.checked = onsets.options.useChartTiming; checkbox.disabled = onsets.busy || this.pending; checkbox.setAttribute('aria-label', t('audio-onsets.sb1ad39a')); checkbox.onchange = () => this.setting('useChartTiming', checkbox.checked); label.append(checkbox); this.host.append(label);
    }
    if (isNoteforge) {
      if (cli) {
        const environment = node('details'); environment.open = this.expandedEnvironment ?? false; environment.ontoggle = () => { this.expandedEnvironment = environment.open; }; environment.append(node('summary', t('audio-noteforge.s9c1e5a3')));
        const actions = node('div', '', 'audio-source-actions'), probe = this.button(t('audio-onsets.s5321f48'), () => this.probeNoteforge()); probe.disabled = this.configuring; actions.append(probe);
        const choosePython = this.button(t('audio-noteforge.s2b8d6e1'), async () => { const result = await globalThis.rpenNoteforge.choosePython(); if (result?.path) { this.setting('noteforgePython', result.path); this.render(); } }); choosePython.disabled = onsets.busy || this.pending || this.configuring; actions.append(choosePython);
        const chooseRoot = this.button(t('audio-noteforge.s9a5c1e3'), async () => { const result = await globalThis.rpenNoteforge.chooseRoot(); if (result?.path) { this.setting('noteforgeRoot', result.path); this.render(); } }); chooseRoot.disabled = onsets.busy || this.pending || this.configuring; actions.append(chooseRoot);
        environment.append(actions, node('p', onsets.options.noteforgeRoot ? t('audio-noteforge.s4b9e2d1', { p0: onsets.options.noteforgeRoot }) : t('audio-noteforge.s8c3f6a2'), 'hint'), node('p', t('audio-noteforge.s7a2f9c4', { p0: onsets.options.noteforgePython || 'python' }), 'hint'));
        const deviceLabel = node('label', t('audio-noteforge.s5c8f3a6'), 'field'), device = node('select'); device.setAttribute('aria-label', t('audio-noteforge.s5c8f3a6')); device.replaceChildren(...[['auto', t('audio-onsets.s4afad87')], ['cpu', 'CPU'], ['cuda', 'NVIDIA CUDA']].map(([value, text]) => new Option(text, value))); device.value = onsets.options.noteforgeDevice ?? 'auto'; device.disabled = onsets.busy || this.pending; device.onchange = () => this.setting('noteforgeDevice', device.value); deviceLabel.append(device); environment.append(deviceLabel, node('p', t('audio-noteforge.s3d9a7e2'), 'hint'), node('p', t('audio-noteforge.s5e7c2a9'), 'hint'));
        this.host.append(environment);
      } else if (bridged) this.host.append(node('p', t('audio-noteforge.s2a8f5c1'), 'hint'));
      else for (const [name, title, type] of [['noteforgeUrl', t('audio-noteforge.s3e8b1d4'), 'text']]) {
        const label = node('label', title, 'field'), input = node('input'); input.type = type; input.value = onsets.options[name] ?? ''; input.setAttribute('aria-label', title); input.disabled = onsets.busy || this.pending || this.configuring; input.onchange = () => { try { this.setting(name, input.value); } catch (error) { this.notify(error.message, 'error'); this.render(); } }; label.append(input); this.host.append(label);
      }
      {
        const rangeUnit = onsets.options.noteforgeRangeUnit === 'beats' ? 'beats' : 'seconds', unitText = t(rangeUnit === 'beats' ? 'audio-noteforge.s7f3b6c2' : 'audio-noteforge.s5a2d8f1');
        const unitLabel = node('label', t('audio-noteforge.s1c4e7b9'), 'field'), unitSelect = node('select');
        unitSelect.setAttribute('aria-label', t('audio-noteforge.s1c4e7b9')); unitSelect.replaceChildren(...[['seconds', t('audio-noteforge.s5a2d8f1')], ['beats', t('audio-noteforge.s7f3b6c2')]].map(([value, text]) => new Option(text, value)));
        unitSelect.value = rangeUnit; unitSelect.disabled = onsets.busy || this.pending; unitSelect.onchange = () => this.changeRangeUnit(unitSelect.value); unitLabel.append(unitSelect); this.host.append(unitLabel);
        for (const [name, titleKey] of [['noteforgeStart', 'audio-noteforge.s4b8e1c6'], ['noteforgeEnd', 'audio-noteforge.s7a2d5f9']]) {
          const title = t(titleKey, { p0: unitText });
          const label = node('label', title, 'field'), input = node('input');
          input.setAttribute('aria-label', title); input.disabled = onsets.busy || this.pending;
          if (rangeUnit === 'beats') {
            input.type = 'text'; input.spellcheck = false; input.placeholder = 'xx:y/z'; input.dataset.numericExpression = 'beat'; input.value = formatBeat(fromNumber(Number(onsets.options[name]) || 0));
            input.onchange = () => { try { const beat = parseBeat(input.value); this.setting(name, Number(beatValue(beat).toFixed(9))); input.value = formatBeat(beat); } catch (error) { this.notify(error.message, 'error'); this.render(); } };
          } else {
            input.type = 'text'; input.inputMode = 'decimal'; input.dataset.numericExpression = 'number'; input.value = String(onsets.options[name]);
            input.onchange = () => { try { const value = evaluateNumericExpression(input.value); this.setting(name, value); input.value = String(value); } catch (error) { this.notify(error.message, 'error'); this.render(); } };
          }
          label.append(input); this.host.append(label);
        }
        this.host.append(node('p', t('audio-noteforge.s9d2c6b1'), 'hint'));
      }
      {
        const label = node('label', t('audio-noteforge.s5f1d8b3'), 'field'), input = node('input'); input.type = 'number'; input.min = .1; input.max = 60; input.step = .1; input.value = onsets.options.noteforgeLevel; input.setAttribute('aria-label', t('audio-noteforge.s5f1d8b3')); input.disabled = onsets.busy || this.pending; input.onchange = () => { try { this.setting('noteforgeLevel', Number(input.value)); } catch (error) { this.notify(error.message, 'error'); this.render(); } }; label.append(input); this.host.append(label);
      }
      const chordLabel = node('label', t('audio-noteforge.s6e9d1b7'), 'field'), chord = node('input'); chord.type = 'number'; chord.min = 1; chord.max = 8; chord.step = 1; chord.value = onsets.options.noteforgeMaxChord; chord.setAttribute('aria-label', t('audio-noteforge.s6e9d1b7')); chord.disabled = onsets.busy || this.pending; chord.onchange = () => { try { this.setting('noteforgeMaxChord', Number(chord.value)); } catch (error) { this.notify(error.message, 'error'); this.render(); } }; chordLabel.append(chord); this.host.append(chordLabel, node('p', t('audio-noteforge.s7d3e9a1'), 'hint'));
      const samplesLabel = node('label', t('audio-noteforge.s2a6e4c9'), 'field audio-noteforge-samples'), samples = node('input'); samples.type = 'number'; samples.min = 1; samples.max = 16; samples.step = 1; samples.value = onsets.options.noteforgeSamples; samples.setAttribute('aria-label', t('audio-noteforge.s2a6e4c9')); samples.disabled = onsets.busy || this.pending; samples.onchange = () => { try { this.setting('noteforgeSamples', Number(samples.value)); } catch (error) { this.notify(error.message, 'error'); this.render(); } }; samplesLabel.append(samples); this.host.append(samplesLabel);
      const snapLabel = node('label', t('audio-noteforge.s3c8f1a7'), 'field'), snapBox = node('input'); snapBox.type = 'checkbox'; snapBox.checked = Boolean(onsets.options.noteforgeSnap); snapBox.disabled = onsets.busy || this.pending || this.configuring; snapBox.setAttribute('aria-label', t('audio-noteforge.s3c8f1a7')); snapBox.onchange = () => { try { this.setting('noteforgeSnap', snapBox.checked); } catch (error) { this.notify(error.message, 'error'); this.render(); } }; snapLabel.append(snapBox); this.host.append(snapLabel, node('p', t('audio-noteforge.s7b4e2d9'), 'hint'));
      for (const [name, titleKey] of [['noteforgeTapRatio', 'audio-noteforge.s3b7e1d9'], ['noteforgeHoldRatio', 'audio-noteforge.s9c4a2f7'], ['noteforgeFlickRatio', 'audio-noteforge.s4c8a1d7'], ['noteforgeDragRatio', 'audio-noteforge.s8e2f7b3']]) {
        const label = node('label', t(titleKey), 'field'), input = node('input'); input.type = 'number'; input.min = 0; input.max = 100; input.step = .1; input.placeholder = t('audio-noteforge.s1d7b5c8'); input.value = onsets.options[name] == null ? '' : Math.round(Number(onsets.options[name]) * 1000) / 10; input.setAttribute('aria-label', t(titleKey)); input.disabled = onsets.busy || this.pending; input.onchange = () => { try { const raw = input.value.trim(); this.setting(name, raw ? Number(raw) / 100 : null); } catch (error) { this.notify(error.message, 'error'); this.render(); } }; label.append(input); this.host.append(label);
      }
      const ratioValues = ['noteforgeTapRatio', 'noteforgeHoldRatio', 'noteforgeFlickRatio', 'noteforgeDragRatio'].map(name => onsets.options[name] == null ? null : Number(onsets.options[name])).filter(value => value != null);
      const ratioTotal = ratioValues.reduce((sum, value) => sum + value, 0);
      // 先判超限再判满额：>= 1 - 1e-9 排在前面会把超限也吞成“合计 100%”。两侧容差与校验（core/noteforge.mjs 的 > 1 + 1e-9）一致，浮点噪声下的 100% 不误报。
      const totalText = !ratioValues.length ? t('audio-noteforge.s2c8e4a7') : ratioTotal > 1 + 1e-9 ? t('audio-noteforge.s8a3d5c1') : ratioTotal >= 1 - 1e-9 ? t('audio-noteforge.s4d9a1c7') : t('audio-noteforge.s7f2c4b9', { p0: Math.round(ratioTotal * 1000) / 10, p1: Math.round((1 - ratioTotal) * 1000) / 10 });
      this.host.append(node('p', t('audio-noteforge.s6a9c2e4'), 'hint'), node('p', totalText, 'hint'));
      const layoutLabel = node('label', t('audio-noteforge.s4a7c1e9'), 'field'), layoutBox = node('input'); layoutBox.type = 'checkbox'; layoutBox.checked = Boolean(onsets.options.layoutEnabled); layoutBox.disabled = onsets.busy || this.pending || this.configuring; layoutBox.setAttribute('aria-label', t('audio-noteforge.s4a7c1e9')); layoutBox.onchange = () => { try { this.setting('layoutEnabled', layoutBox.checked); } catch (error) { this.notify(error.message, 'error'); this.render(); } }; layoutLabel.append(layoutBox); this.host.append(layoutLabel);
      if (onsets.options.layoutEnabled) this.host.append(node('p', t('audio-noteforge.s7d1e4b9'), 'hint'));
    }
    for (const [name, text, min, max, step] of [['minConfidence', t('audio-onsets.s627216b'), 0, 1, .01], ['minGap', t('audio-onsets.s2557401'), .02, 2, .01]]) {
      if ((isMapper || isNoteforge) && name === 'minConfidence') continue;
      const label = node('label', text, 'field'), input = node('input'); input.type = 'number'; input.min = min; input.max = max; input.step = step; input.value = onsets.options[name]; input.setAttribute('aria-label', text); input.disabled = onsets.busy || this.pending; input.onchange = () => { try { this.setting(name, Number(input.value)); } catch (error) { this.notify(error.message, 'error'); this.render(); } }; label.append(input); this.host.append(label);
    }
    this.host.append(node('p', isMapper ? t('audio-onsets.sff05dc5') : isNoteforge ? t('audio-noteforge.s8f2b6d3') : t('audio-onsets.s0ec64b2'), 'hint'));
    if (isNoteforge) {
      if (!cli) { const controls = node('div', '', 'audio-source-actions'), probe = this.button(t('audio-noteforge.s0b4f6c8'), () => this.probeNoteforge()); probe.disabled = this.configuring; controls.append(probe); this.host.append(controls); }
      if (!bridged && !cli) this.host.append(node('p', t('audio-noteforge.s6d9c2e7'), 'hint'));
      if (cli) { this.host.append(node('p', t('audio-noteforge.s8b7e2c5'), 'hint')); this.host.append(...this.cacheControls()); }
    } else {
      const environment = node('details'); environment.open = this.expanded ?? false; environment.ontoggle = () => { this.expanded = environment.open; }; environment.append(node('summary', isMapper ? t('audio-onsets.saffa87a') : t('audio-onsets.s1f67372')));
      if (backend.bridge) {
        const controls = node('div', '', 'audio-source-actions');
        for (const [label, action] of [[t('audio-onsets.s5321f48'), 'probe'], [t('audio-onsets.sa735f51'), 'choosePython'], [t('audio-onsets.s3a03c22'), 'install']]) { const button = this.button(label, () => this.environment(action)); button.disabled = onsets.busy || this.pending || this.configuring; controls.append(button); }
        if (this.configuring) controls.append(this.button(t('audio-onsets.saa385c0'), () => backend.call('cancel', 'environment'))); environment.append(controls);
        const deviceLabel = node('label', t('audio-onsets.s37f8f29'), 'field'), device = node('select'); device.setAttribute('aria-label', t('audio-onsets.sb98291d')); device.replaceChildren(...[['auto', t('audio-onsets.s4afad87')], ['cpu', 'CPU'], ['cuda', 'NVIDIA CUDA']].map(([value, label]) => new Option(label, value))); device.value = onsets.options.device; device.disabled = onsets.busy || this.pending; device.onchange = () => this.setting('device', device.value); deviceLabel.append(device); environment.append(deviceLabel);
        environment.append(this.button(t('audio-onsets.s3966b13'), async () => { if (!confirm(t('audio-onsets.sbba10e9'))) return; await backend.call('clear'); onsets.cache = new WeakMap(); onsets.clearPreview(); this.statusText = t('audio-onsets.s8418be9'); }));
      } else environment.append(node('p', t('audio-onsets.s51b01d2'), 'hint'));
      this.host.append(environment);
    }
    if (!isNoteforge) {
      const controls = node('div', '', 'audio-source-actions'), analyze = this.button(onsets.busy || this.pending ? t('audio-onsets.sed40b99') : t('audio-onsets.s0ddbe76'), () => this.analyze()); analyze.disabled = this.configuring || !this.sources.original; controls.append(analyze, this.button(t('audio-onsets.s143d8ea'), () => { onsets.clearPreview(); this.statusText = ''; })); this.host.append(controls);
    }
    this.lineTarget = node('p', '', 'hint audio-onsets-target'); this.host.append(this.lineTarget); this.updateLineTarget();
    const insertRow = node('div', '', 'audio-source-actions'), positionLabel = node('label', t('audio-noteforge.s7d2c5b8'), 'field'), position = node('input'); position.type = 'number'; position.step = 10; position.value = this.positionX; position.setAttribute('aria-label', t('audio-noteforge.s7d2c5b8')); position.disabled = onsets.busy || this.pending; position.onchange = () => { this.positionX = Number(position.value) || 0; };
    const draft = isNoteforge && Boolean(onsets.draft);
    const insert = this.button(draft ? t('audio-noteforge.s9b3d1c7') : isNoteforge ? t('audio-noteforge.s7c1e9a4') : t('audio-noteforge.s6e8b2d4'), async () => {
      if (isNoteforge) {
        if (!draft) { await this.analyze({ apply: false }); return; }
        // 超大谱的转正要等工作线程落定（keepDraft 返回 promise）：落定后才报成功，失败由 button() 显示错误。
        const kept = await onsets.keepDraft(); this.statusText = t('audio-noteforge.s7e3d9b1', { p0: kept }); return;
      }
      if (!onsets.preview) throw Error(t('audio-noteforge.s3d1a7e5'));
      const xs = onsets.options.detector === 'noteforge' && onsets.options.layoutEnabled ? onsets.placementXs(onsets.preview.peaks) : null;
      const result = onsets.applyPeaks(onsets.preview.peaks, { positionX: this.positionX, xs });
      this.statusText = t('audio-noteforge.s1c9f5a3', { p0: result.added, p1: result.skipped });
    });
    // 清理特征缓存期间预览/落谱按钮禁用（主进程同样会拒）；同一个按钮充当“保留草稿”时不碰缓存，不受影响。草稿转正/删除在途时也不能再点。
    insert.disabled = onsets.busy || this.pending || this.configuring || Boolean(onsets.draftTask) || (isNoteforge && this.cleaningCache && !draft) || !this.sources.original || (!isNoteforge && !onsets.preview); positionLabel.append(position);
    if (isNoteforge) {
      const actionRow = node('div', '', 'audio-source-actions'); actionRow.append(insert); if (onsets.busy || this.pending) actionRow.append(this.button(t('audio-onsets.sed40b99'), () => this.cancel())); this.host.append(actionRow, node('p', t('audio-noteforge.s8e2d6c1'), 'hint'));
      if (draft) {
        const discardRow = node('div', '', 'audio-source-actions'), discard = this.button(t('audio-noteforge.s2f6a8d1'), async () => { const removed = await onsets.discardDraft(); this.statusText = t('audio-noteforge.s8c4e1b9', { p0: removed }); });
        discard.disabled = onsets.busy || this.pending || Boolean(onsets.draftTask); discardRow.append(discard); this.host.append(discardRow);
      }
      const positionRow = node('div', '', 'audio-source-actions'); positionRow.append(positionLabel); this.host.append(positionRow);
    } else { insertRow.append(insert, positionLabel); this.host.append(insertRow); }
    this.message = node('p', '', 'hint audio-onsets-status'); this.message.setAttribute('role', 'status'); this.host.append(this.message); this.progress();
  }
  updateLineTarget() {
    if (!this.lineTarget) return;
    const session = this.onsets.getSession?.(), lines = session?.chart?.judgeLineList ?? [], index = this.targetLineIndex ?? session?.lineIndex ?? 0;
    const locked = this.targetLineIndex != null ? t('audio-noteforge.s7e5b2c9') : '';
    const text = t('audio-noteforge.s9d3f7a1', { p0: String(index + 1) }) + locked;
    if (this.lineTarget.textContent !== text) this.lineTarget.textContent = text;
  }
  progress() { if (this.message) this.message.textContent = this.onsets.progress?.message ?? this.statusText ?? ''; }
}
