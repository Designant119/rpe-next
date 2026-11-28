import { t } from '../i18n.mjs';
import { mapperTiming } from './audio-mapper.mjs';
import { TempoMap } from './tempo.mjs';
import { assertChart, createNote } from './chart.mjs';
import { beatValue } from './beat.mjs';

// NoteForge r5 通过本机 HTTP 服务生成节奏草稿。这里是编辑器侧的配置、校验和选峰。
export const NOTEFORGE_DEFAULTS = Object.freeze({
  noteforgeUrl: 'http://127.0.0.1:8808',
  noteforgeLevel: 6.5,
  noteforgeSamples: 8,
  noteforgeMaxChord: 2,
  noteforgeStart: 0,
  noteforgeEnd: 0,
  noteforgeRangeUnit: 'seconds',
  noteforgeRoot: '',
  noteforgePython: 'python',
  noteforgeDevice: 'auto',
  layoutEnabled: false,
  noteforgeSnap: true,
  noteforgeHoldRatio: null,
  noteforgeFlickRatio: null,
  noteforgeDragRatio: null,
});

const noteTypes = new Set(['tap', 'hold', 'flick', 'drag']);

export function normalizeNoteforgeUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw Error(t('audio-noteforge.s1b3c7f2'));
  let url;
  try { url = new URL(text); } catch { throw Error(t('audio-noteforge.s1b3c7f2')); }
  if (!['http:', 'https:'].includes(url.protocol)) throw Error(t('audio-noteforge.s1b3c7f2'));
  return url.origin + url.pathname.replace(/\/+$/u, '');
}

export function validateNoteforgeSettings(settings) {
  const url = normalizeNoteforgeUrl(settings.noteforgeUrl);
  if (!Number.isFinite(settings.noteforgeLevel) || settings.noteforgeLevel < .1 || settings.noteforgeLevel > 60) throw Error(t('audio-noteforge.s7c2f9e1'));
  if (!Number.isSafeInteger(settings.noteforgeSamples) || settings.noteforgeSamples < 1 || settings.noteforgeSamples > 16) throw Error(t('audio-noteforge.s9d0b4a6'));
  for (const key of ['noteforgeStart', 'noteforgeEnd']) if (!Number.isFinite(settings[key]) || settings[key] < 0 || settings[key] > 36000) throw Error(t('audio-noteforge.s6c1e9a4'));
  if (!['seconds', 'beats'].includes(settings.noteforgeRangeUnit)) throw Error(t('audio-noteforge.s3a7f2c8'));
  if (Number(settings.noteforgeEnd) > 0 && Number(settings.noteforgeEnd) <= Number(settings.noteforgeStart)) throw Error(t('audio-noteforge.s3f7b2d8'));
  if (typeof settings.noteforgeRoot !== 'string' || settings.noteforgeRoot.length > 400) throw Error(t('audio-noteforge.s9e4c1a7'));
  if (typeof settings.noteforgePython !== 'string' || settings.noteforgePython.length > 400) throw Error(t('audio-noteforge.s9e4c1a7'));
  if (!['auto', 'cpu', 'cuda'].includes(settings.noteforgeDevice)) throw Error(t('audio-noteforge.s7b2d5f8'));
  if (!Number.isInteger(Number(settings.noteforgeMaxChord)) || Number(settings.noteforgeMaxChord) < 1 || Number(settings.noteforgeMaxChord) > 8) throw Error(t('audio-noteforge.s8f3a6c2'));
  if (typeof settings.layoutEnabled !== 'boolean') throw Error(t('audio-noteforge.s4b7c2d9'));
  if (typeof settings.noteforgeSnap !== 'boolean') throw Error(t('audio-noteforge.s9e2b5d8'));
  for (const key of ['noteforgeHoldRatio', 'noteforgeFlickRatio', 'noteforgeDragRatio']) if (settings[key] != null && (!Number.isFinite(Number(settings[key])) || Number(settings[key]) < 0 || Number(settings[key]) > 1)) throw Error(t('audio-noteforge.s2f7c4a9'));
  const nonTap = ['noteforgeHoldRatio', 'noteforgeFlickRatio', 'noteforgeDragRatio'].reduce((sum, key) => sum + (settings[key] == null ? 0 : Number(settings[key])), 0);
  if (nonTap > 1 + 1e-9) throw Error(t('audio-noteforge.s8a3d5c1'));
  return { ...settings, noteforgeUrl: url };
}


// NoteForge 没有 tap 的独立字段：Tap 是扣掉 Hold、Flick、Drag 后剩下的部分。
// 三项都填了才算得出固定值；有一项留空时 Tap 仍然自动。
export function noteforgeTapShare(options) {
  const values = ['noteforgeHoldRatio', 'noteforgeFlickRatio', 'noteforgeDragRatio'].map(key => options?.[key] == null ? null : Number(options[key]));
  if (values.some(value => !Number.isFinite(value))) return null;
  return Math.max(0, 1 - values.reduce((sum, value) => sum + value, 0));
}


export function noteforgeBeatToSeconds(chart, beat) {
  const tempo = new TempoMap(chart?.BPMList);
  const offset = Number(chart?.META?.offset ?? 0) / 1000;
  return tempo.seconds(Number(beat)) + offset;
}

export function noteforgeSecondsToBeat(chart, seconds) {
  const tempo = new TempoMap(chart?.BPMList);
  const offset = Number(chart?.META?.offset ?? 0) / 1000;
  return tempo.beat(Number(seconds) - offset);
}

// 谱面 BPM 交给模型当节奏提示，单位与接口的 Segment 一致（起始毫秒 + BPM）。
export function noteforgeTiming(chart, sourceOffset = 0) {
  return mapperTiming(chart, sourceOffset).map(({ seconds, bpm }) => ({ start_ms: Number((seconds * 1000).toFixed(3)), bpm, meter: 4 }));
}

export function selectNoteforgePeaks(notes, { startSeconds, endSeconds, minGap = .02, noteforgeMaxChord = 2 } = {}) {
  if (!Array.isArray(notes) || notes.length > 60000 || !Number.isFinite(startSeconds) || !(endSeconds > startSeconds) || !Number.isFinite(minGap) || minGap < .02 || minGap > 2) throw Error(t('audio-noteforge.s5c8e2b9'));
  const chordLimit = Number(noteforgeMaxChord);
  if (!Number.isInteger(chordLimit) || chordLimit < 1 || chordLimit > 8) throw Error(t('audio-noteforge.s8f3a6c2'));
  const grouped = new Map();
  for (const note of notes) {
    if (!Number.isFinite(note?.time_ms) || note.time_ms < 0 || !noteTypes.has(note.type)) throw Error(t('audio-noteforge.s8f4d1a7'));
    const seconds = note.time_ms / 1000;
    if (seconds < startSeconds - 1e-7 || seconds >= endSeconds - 1e-7) continue;
    const endSeconds = Number(note.end_ms) / 1000;
    const key = Math.round(seconds * 1000000), peak = { seconds: Number(seconds.toFixed(6)), strength: 1, confidence: 1, band: 'mixed', type: note.type, multiplicity: 1, x: note.x ?? null, ...(Number.isFinite(endSeconds) && endSeconds > seconds + 1e-6 ? { endSeconds: Number(endSeconds.toFixed(6)) } : {}) };
    const group = grouped.get(key); if (group) group.push(peak); else grouped.set(key, [peak]);
  }
  const selected = [];
  for (const group of [...grouped.values()].sort((left, right) => left[0].seconds - right[0].seconds)) {
    if (selected.length && group[0].seconds - selected.at(-1).seconds < minGap - 1e-7) continue;
    selected.push(...group.slice(0, chordLimit));
  }
  return selected;
}

// placement3 已经给每个音符算好了 x；这里只取出来，数量或数值不对就直接报错，不静默落回位置 X。
export function noteforgePlacementXs(peaks) {
  if (!Array.isArray(peaks) || !peaks.length) throw Error(t('audio-noteforge.s7b3c9e2'));
  const xs = peaks.map(peak => peak?.x == null || peak.x === '' ? NaN : Number(peak.x));
  if (xs.some(value => !Number.isFinite(value))) throw Error(t('audio-noteforge.s7d4a2c9'));
  return xs;
}

// 按 placement3 的每个 x 落 Tap，同一时刻不同 x 允许并存（等于排成双押）。
export function placeNoteforgeNotes(chart, lineIndex, entries, draft = false) {
  const next = structuredClone(chart), line = next.judgeLineList[lineIndex];
  if (!line) throw Error(t('audio-noteforge.s9a1d4e6'));
  const existing = new Set((line.notes ?? []).filter(note => !note.isFake && [1, 2].includes(note.type)).map(note => `${beatValue(note.startTime).toFixed(6)}|${Number(note.positionX ?? 0).toFixed(3)}`));
  const added = [];
  for (const entry of entries) {
    const beat = Number(entry.beat), x = Math.max(-675, Math.min(675, Number(entry.x) || 0));
    if (!Number.isFinite(beat) || beat < 0) continue;
    const key = `${beat.toFixed(6)}|${x.toFixed(3)}`;
    if (existing.has(key)) continue;
    existing.add(key);
    const held = entry.type === 'hold' && Number.isFinite(Number(entry.endBeat)) && Number(entry.endBeat) > beat + 1e-9;
    const type = held ? 2 : entry.type === 'flick' ? 3 : entry.type === 'drag' ? 4 : 1;
    const note = createNote(type, beat, x, held ? Number(entry.endBeat) : beat + 1); if (draft) { note.isFake = 1; note.alpha = 128; note.color = [255, 170, 70]; } added.push(note);
  }
  line.notes = [...(line.notes ?? []), ...added].sort((left, right) => beatValue(left.startTime) - beatValue(right.startTime));
  line.numOfNotes = line.notes.length;
  assertChart(next);
  return { chart: next, count: added.length, added };
}
