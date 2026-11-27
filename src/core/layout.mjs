import { assertChart, createNote } from './chart.mjs';
import { beatValue } from './beat.mjs';
import { t } from '../i18n.mjs';

// 排键模型只负责「往哪放」，时机由采音给。这里管配置、校验和整条线的落谱。
export const LAYOUT_DEFAULTS = Object.freeze({
  layoutEnabled: false,
  layoutUrl: 'http://127.0.0.1:8819',
  layoutToken: '',
});

export const LAYOUT_MAX_NOTES = 4096;

export function normalizeLayoutUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw Error(t('audio-layout.s1d7c2a5'));
  let url;
  try { url = new URL(text); } catch { throw Error(t('audio-layout.s1d7c2a5')); }
  if (!['http:', 'https:'].includes(url.protocol)) throw Error(t('audio-layout.s1d7c2a5'));
  return url.origin + url.pathname.replace(/\/+$/u, '');
}

export function validateLayoutSettings(settings) {
  const url = normalizeLayoutUrl(settings.layoutUrl);
  if (typeof settings.layoutEnabled !== 'boolean') throw Error(t('audio-layout.s8b3e6f1'));
  if (typeof settings.layoutToken !== 'string' || settings.layoutToken.length > 512) throw Error(t('audio-layout.s4c9a1d7'));
  return { ...settings, layoutUrl: url };
}

// 候选 → 排键模型入参：只送时机，位置交给模型。
export function layoutRequest(peaks) {
  if (!Array.isArray(peaks) || !peaks.length) throw Error(t('audio-noteforge.s7b3c9e2'));
  if (peaks.length > LAYOUT_MAX_NOTES) throw Error(t('audio-layout.s6a2f9c3'));
  return peaks.map(peak => ({ t: Number(peak.seconds.toFixed(6)), type: 1, dur: 0, line_id: 0 }));
}

// 模型回的 x 是像素（中心 0，±675），和谱面里的 positionX 同一个坐标。
export function layoutPositions(xs) {
  if (!Array.isArray(xs)) throw Error(t('audio-layout.s7e1b4d8'));
  return xs.map(value => Math.max(-675, Math.min(675, Number(value) || 0)));
}

// 按每个音符自己的 x 落 Tap，同一时刻不同 x 允许并存（等于排成双押）。
export function placeLayoutNotes(chart, lineIndex, entries) {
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
    added.push(createNote(1, beat, x));
  }
  line.notes = [...(line.notes ?? []), ...added].sort((left, right) => beatValue(left.startTime) - beatValue(right.startTime));
  line.numOfNotes = line.notes.length;
  assertChart(next);
  return { chart: next, count: added.length };
}
