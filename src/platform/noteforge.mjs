import { checkAgentSignal } from '../core/agent-commands.mjs';
import { pcmWave } from './pcm-wave.mjs';
import { normalizeNoteforgeUrl } from '../core/noteforge.mjs';
import { t } from '../i18n.mjs';

const POLL_INTERVAL = 2000;
const MAX_WAIT = 45 * 60 * 1000;

const sleep = (milliseconds, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, milliseconds);
  const abort = () => { clearTimeout(timer); reject(Object.assign(Error(t('audio-noteforge.s2d7c9f3')), { name: 'AbortError' })); };
  if (signal?.aborted) return abort();
  signal?.addEventListener('abort', abort, { once: true });
});

// NoteForge r5 走本机 HTTP 服务：上传音频 → 建草稿 → 轮询 → 取音符。
// 服务端接口见 noteforge 仓库的 /v1/audio、/v1/drafts、/v1/drafts/{id}/events。
export class LocalNoteforge {
  constructor() { this.bridge = null; }

  headers(options) { return options.noteforgeToken ? { Authorization: `Bearer ${options.noteforgeToken}` } : {}; }

  async request(path, options, init, signal) {
    const base = normalizeNoteforgeUrl(options.noteforgeUrl);
    let response;
    try { response = await fetch(`${base}${path}`, { ...init, signal, headers: { ...this.headers(options), ...(init?.headers ?? {}) } }); }
    catch (error) { if (error?.name === 'AbortError') throw error; throw Error(t('audio-noteforge.s6b1e4d8')); }
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (!response.ok) throw Error(payload?.error?.message ?? t('audio-noteforge.s8c3a0f5', { p0: response.status }));
    return payload;
  }

  async probe(options) {
    const payload = await this.request('/v1/health', options, { method: 'GET' });
    return { ready: Boolean(payload?.ready), message: payload?.ready ? t('audio-noteforge.s0e5b7a2') : t('audio-noteforge.s4f9c1d6', { p0: payload?.reason ?? payload?.missing?.join(', ') ?? '' }) , ...payload };
  }

  async analyze(buffer, options, signal, progress = () => {}) {
    checkAgentSignal(signal);
    progress({ stage: 'encoding', message: t('audio-noteforge.s7a3d8e4') });
    const blob = await pcmWave(buffer, () => Boolean(signal?.aborted));
    if (!blob) throw Object.assign(Error(t('audio-noteforge.s2d7c9f3')), { name: 'AbortError' });
    checkAgentSignal(signal);

    progress({ stage: 'upload', message: t('audio-noteforge.s9e4b2c7') });
    const form = new FormData(); form.append('file', blob, 'chart.wav');
    const audio = await this.request('/v1/audio', options, { method: 'POST', body: form }, signal);
    if (!audio?.audio_id) throw Error(t('audio-noteforge.s3f6c8a1'));
    checkAgentSignal(signal);

    progress({ stage: 'draft', message: t('audio-noteforge.s5b0d9e3') });
    const body = { audio_id: audio.audio_id, mode: options.noteforgeMode, samples: options.noteforgeSamples, aggregation: 'vote' };
    if (options.noteforgeMode === 'phira') body.level = options.noteforgeLevel;
    if (Array.isArray(options.timing) && options.timing.length) body.timing = { segments: options.timing };
    const draft = await this.request('/v1/drafts', options, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, signal);
    if (!draft?.draft_id) throw Error(t('audio-noteforge.s1a7e5b9'));
    const draftId = draft.draft_id;

    const started = Date.now();
    let polled = draft;
    while (polled?.state !== 'done') {
      checkAgentSignal(signal);
      if (polled?.state === 'failed' || polled?.state === 'cancelled') throw Error(polled?.error?.message ?? t('audio-noteforge.s2c8f4a6', { p0: polled?.state ?? '?' }));
      if (Date.now() - started > MAX_WAIT) throw Error(t('audio-noteforge.s0d1b6e9'));
      progress({ stage: polled?.state === 'queued' ? 'queued' : 'running', message: this.describe(polled) });
      await sleep(POLL_INTERVAL, signal);
      polled = await this.request(`/v1/drafts/${draftId}`, options, { method: 'GET' }, signal);
    }

    progress({ stage: 'events', message: t('audio-noteforge.s4a9c2f7') });
    const events = await this.request(`/v1/drafts/${draftId}/events`, options, { method: 'GET' }, signal);
    if (!Array.isArray(events?.notes)) throw Error(t('audio-noteforge.s6e2d4b8'));
    return { engine: 'noteforge', notes: events.notes, draftId, revision: events.revision, mode: events.mode, warnings: events.warnings ?? [], song: polled.song ?? null, used: polled.used ?? null, cacheHit: false };
  }

  describe(state) {
    const progress = state?.progress;
    if (!progress) return state?.queue_position ? t('audio-noteforge.s8b2e6d1', { p0: state.queue_position }) : t('audio-noteforge.s3c7a1f4');
    const percent = Number(progress.percent);
    if (Number.isFinite(percent)) return t('audio-noteforge.s9f0d3b6', { p0: Math.round(percent) });
    if (progress.section && progress.total) return t('audio-noteforge.s5e1c7a9', { p0: progress.section, p1: progress.total });
    return t('audio-noteforge.s3c7a1f4');
  }
}
