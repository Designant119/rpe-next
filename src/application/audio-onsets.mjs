import { analyzeAgentAudio } from '../core/agent-audio.mjs';
import { ONSET_DETECTORS, selectOnsetPeaks, estimateOnsetBpms } from '../core/audio-onsets.mjs';
import { checkAgentSignal } from '../core/agent-commands.mjs';
import { LocalOnsetDetector } from '../platform/audio-onsets.mjs';
import { LocalAudioMapper } from '../platform/audio-mapper.mjs';
import { LocalNoteforge } from '../platform/noteforge.mjs';
import { MAPPER_DEFAULTS, selectMapperPeaks, validateMapperSettings } from '../core/audio-mapper.mjs';
import { NOTEFORGE_DEFAULTS, selectNoteforgePeaks, validateNoteforgeSettings } from '../core/noteforge.mjs';
import { agentTapNotes } from '../core/agent-chart.mjs';
import { TempoMap } from '../core/tempo.mjs';
import { t } from '../i18n.mjs';

export class AudioOnsets extends EventTarget {
  constructor({ detector = new LocalOnsetDetector(), mapper = new LocalAudioMapper(), noteforge = new LocalNoteforge(), getTiming, getSession } = {}) { super(); this.detector = detector; this.mapper = mapper; this.noteforge = noteforge; this.getTiming = getTiming; this.getSession = getSession; this.options = { ...MAPPER_DEFAULTS, ...NOTEFORGE_DEFAULTS, detector: mapper.bridge ? 'mapper' : detector.bridge ? 'ddc' : 'flux', minConfidence: detector.bridge ? .15 : .35, minGap: mapper.bridge ? .02 : .08, device: 'auto' }; this.cache = new WeakMap(); }
  changed() { this.dispatchEvent(new Event('change')); }
  configure(options) {
    const merged = { ...this.options, ...options }; const next = validateNoteforgeSettings(merged); if (options.detector && options.detector !== this.options.detector && options.minConfidence === undefined) next.minConfidence = options.detector === 'ddc' ? .15 : .35;
    if (options.detector && options.detector !== this.options.detector && options.minGap === undefined) next.minGap = ['mapper', 'noteforge'].includes(options.detector) ? .02 : .08;
    validateMapperSettings(next);
    if (!ONSET_DETECTORS.some(entry => entry.id === next.detector) || !Number.isFinite(next.minConfidence) || next.minConfidence < 0 || next.minConfidence > 1 || !Number.isFinite(next.minGap) || next.minGap < .02 || next.minGap > 2 || !['auto', 'cpu', 'cuda'].includes(next.device)) throw Error(t('audio-onsets.sc5e5034'));
    this.options = next; this.changed();
  }
  clearPreview() { this.preview = null; this.changed(); }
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
      // 整曲跑一次模型，作品是"整首草稿"，所以忽略面板传来的小窗口。
      settings.startSeconds = 0; settings.endSeconds = Number(buffer.duration) || settings.endSeconds;
    }
    this.controller = new AbortController(); const controller = this.controller, cancel = () => controller.abort(); signal?.addEventListener('abort', cancel, { once: true }); if (signal?.aborted) cancel();
    this.busy = true; this.progress = { message: t('audio-onsets.s8180288') }; this.changed();
    try {
      if (settings.detector === 'flux') return { ...await analyzeAgentAudio(buffer, { ...settings, signal: controller.signal }), detector: 'flux', threshold: settings.minConfidence, minGap: settings.minGap };
      let entries = this.cache.get(buffer); if (!entries) { entries = new Map(); this.cache.set(buffer, entries); }
      const key = JSON.stringify([settings.detector, ...(settings.detector === 'noteforge' ? [] : [settings.startSeconds, settings.endSeconds]), ...(settings.detector === 'mapper' ? [settings.mapperModel, settings.mapperMode, settings.difficulty, settings.seed, settings.timing] : settings.detector === 'noteforge' ? [settings.noteforgeUrl, settings.noteforgeMode, settings.noteforgeLevel, settings.noteforgeSamples, settings.timing, settings.minGap] : [])]); let raw = entries.get(key), cacheHit = Boolean(raw);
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
  // 把预览的候选落成当前判定线上的 Tap，走原生撤销历史。
  applyPeaks(peaks, { positionX = 0 } = {}) {
    const session = this.getSession?.(); if (!session) throw Error(t('audio-noteforge.s5c3e7b1'));
    const chart = session.chart, line = chart.judgeLineList[session.lineIndex]; if (!line) throw Error(t('audio-noteforge.s9a1d4e6'));
    if (!Array.isArray(peaks) || !peaks.length) throw Error(t('audio-noteforge.s7b3c9e2'));
    const tempo = new TempoMap(chart.BPMList), offset = Number(chart.META?.offset ?? 0) / 1000, factor = line.bpmfactor ?? 1;
    const beats = peaks.map(peak => tempo.beat(peak.seconds - offset, factor));
    const result = agentTapNotes(chart, session.lineIndex, beats, positionX);
    if (!result.count) throw Error(t('audio-noteforge.s7b3c9e2'));
    session.commit(t('audio-noteforge.s4d8a1c5'), result.chart);
    return { added: result.count, skipped: beats.length - result.count, candidates: beats.length };
  }
}
