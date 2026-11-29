import { t } from '../i18n.mjs';
import { mapperTiming } from './audio-mapper.mjs';
import { TempoMap } from './tempo.mjs';
import { assertChart, createNote } from './chart.mjs';
import { beatValue } from './beat.mjs';
import { IntervalIndex } from './interval-index.mjs';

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
  noteforgeTapRatio: null,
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
  for (const key of ['noteforgeTapRatio', 'noteforgeHoldRatio', 'noteforgeFlickRatio', 'noteforgeDragRatio']) if (settings[key] != null && (!Number.isFinite(Number(settings[key])) || Number(settings[key]) < 0 || Number(settings[key]) > 1)) throw Error(t('audio-noteforge.s2f7c4a9'));
  const ratioTotal = ['noteforgeTapRatio', 'noteforgeHoldRatio', 'noteforgeFlickRatio', 'noteforgeDragRatio'].reduce((sum, key) => sum + (settings[key] == null ? 0 : Number(settings[key])), 0);
  if (ratioTotal > 1 + 1e-9) throw Error(t('audio-noteforge.s8a3d5c1'));
  return { ...settings, noteforgeUrl: url };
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
    const end = Number(note.end_ms) / 1000;
    const key = Math.round(seconds * 1000000), peak = { seconds: Number(seconds.toFixed(6)), strength: 1, confidence: 1, band: 'mixed', type: note.type, multiplicity: 1, x: note.x ?? null, ...(Number.isFinite(end) && end > seconds + 1e-6 ? { endSeconds: Number(end.toFixed(6)) } : {}) };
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
// 同拍同 x 已有正式音符（含 Flick/Drag）就不再插，否则重复预览→保留会把 Flick/Drag 叠在原位。
// 同 x 已有正式 Hold 的 [首拍, 尾拍] 整段也占位：和 agentTapNotes 一样用 IntervalIndex 查，落进 Hold 身体或端点的直接跳过。
// 排键（xs）和多押都走这里，不查的话会把音符插进同 X 的 Hold 里，而不排键的路径却会跳过。
export function placeNoteforgeNotes(chart, lineIndex, entries, draft = false) {
  const next = structuredClone(chart), line = next.judgeLineList[lineIndex];
  if (!line) throw Error(t('audio-noteforge.s9a1d4e6'));
  const notes = line.notes ?? [], xKey = x => Number(x ?? 0).toFixed(3);
  const existing = new Set(notes.filter(note => !note.isFake && [1, 2, 3, 4].includes(note.type)).map(note => `${beatValue(note.startTime).toFixed(6)}|${xKey(note.positionX)}`));
  // “同 x”与 existing 同一口径（保留 3 位小数）：Hold 按 x 分组各建一棵区间树，假音符不占位。
  const groups = new Map();
  for (const note of notes) if (!note.isFake && note.type === 2) { const key = xKey(note.positionX), group = groups.get(key); if (group) group.push(note); else groups.set(key, [note]); }
  const holds = new Map([...groups].map(([key, group]) => [key, new IntervalIndex(group, note => beatValue(note.startTime), note => beatValue(note.endTime))]));
  const added = [];
  for (const entry of entries) {
    const beat = Number(entry.beat), x = Math.max(-675, Math.min(675, Number(entry.x) || 0));
    if (!Number.isFinite(beat) || beat < 0) continue;
    const key = `${beat.toFixed(6)}|${x.toFixed(3)}`;
    if (existing.has(key) || holds.get(x.toFixed(3))?.has(beat - 1e-7, beat + 1e-7)) continue;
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
