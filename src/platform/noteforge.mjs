import { checkAgentSignal } from '../core/agent-commands.mjs';
import { pcmWave } from './pcm-wave.mjs';
import { normalizeNoteforgeUrl } from '../core/noteforge.mjs';
import { t } from '../i18n.mjs';

const POLL_INTERVAL = 2000;
const MAX_WAIT = 45 * 60 * 1000;

// 桌面 CLI 的主进程没有 i18n，它的 message 是硬编码中文：会显示给用户的失败都带稳定 code，这里按 code 换成当前语言的文案。
// detail 是 Python、系统给出的原文（stderr 最后一行、spawn 的系统错误），照原样嵌进文案；不认识的 code（旧版主进程、文件系统的 ENOENT 之类）照旧透出 message。
// 主进程每新增一个 code 都要在这里有对应文案：test/noteforge-cli.test.mjs 核对两边的 code 集合一致。
export const CLI_FAILURES = {
  'source-denied': () => t('audio-noteforge.scd315f3'),
  'root-missing': () => t('audio-noteforge.sa9ae473'),
  'root-not-absolute': () => t('audio-noteforge.sf2f645a'),
  'root-layout': () => t('audio-noteforge.s43f5d56'),
  'root-models': () => t('audio-noteforge.s0ab7ead'),
  'python-invalid': () => t('audio-noteforge.s6da1425'),
  'cache-cleaning': () => t('audio-noteforge.s1fae47b9'),
  'audio-empty': () => t('audio-noteforge.s4d7a9e2'),
  'audio-too-large': () => t('audio-noteforge.s487ca02'),
  'density-invalid': () => t('audio-noteforge.s1936755'),
  'samples-invalid': () => t('audio-noteforge.s5e0e8ca'),
  'audio-name-invalid': () => t('audio-noteforge.s4224157'),
  'ratio-invalid': () => t('audio-noteforge.sa051f8d'),
  stopped: () => t('audio-noteforge.s81178e8'),
  'python-start-failed': detail => t('audio-noteforge.sfabc7a4', { p0: detail }),
  'probe-timeout': () => t('audio-noteforge.scaf7b7a'),
  // 环境检测没过：有 stderr 就显示 Python 自己的报错，没有才说依赖不完整。
  'python-deps-missing': detail => detail || t('audio-noteforge.s5eeaf28'),
  // 生成失败：有 stderr 就显示最后一行（Python 的 traceback 结尾），没有才报退出码。
  'noteforge-failed': detail => detail?.stderr || t('audio-noteforge.sdb3742f', { p0: detail?.exit }),
  'no-notes': () => t('audio-noteforge.saf60c61'),
  'cache-unsupported': () => t('audio-noteforge.s0a6c161'),
  'cache-busy': () => t('audio-noteforge.s98a6dd7'),
  // 退出码 0 却没有产物 / 产物坏了：临时目录随即删除，诊断信息只剩 detail 里的（输出目录里实际有什么、文件开头是什么）。
  'no-output': detail => t('audio-noteforge.s7ad6169') + (detail?.produced?.length ? t('audio-noteforge.sf2520b0', { p0: detail.produced.join(', ') }) : ''),
  'bad-output': detail => t('audio-noteforge.sef00fa1', { p0: detail?.reason ?? '', p1: detail?.head ?? '' }),
};
// 主进程的失败结果（{ ok: false, message, code?, detail? }）换成给用户看的文字；没有 code 或不认识就用 message，再没有用 fallback。
export function cliFailureMessage(result, fallback = '') {
  const render = Object.hasOwn(CLI_FAILURES, result?.code) ? CLI_FAILURES[result.code] : null;
  return render ? render(result.detail) : result?.message ?? fallback;
}

const sleep = (milliseconds, signal) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, milliseconds);
  const abort = () => { clearTimeout(timer); reject(Object.assign(Error(t('audio-noteforge.s2d7c9f3')), { name: 'AbortError' })); };
  if (signal?.aborted) return abort();
  signal?.addEventListener('abort', abort, { once: true });
});

// 桌面 CLI 走 IPC，请求本身中断不了：取消和超时都先让主进程杀掉 Python，再从这里抢先抛错，不等子进程退出。
function runCli(task, { signal, cancel, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let timer;
    const cleanup = () => { signal?.removeEventListener('abort', abort); clearTimeout(timer); };
    const settle = (error, value) => { cleanup(); error ? reject(error) : resolve(value); };
    const fail = (error, kill) => { try { kill?.(); } finally { settle(error); } };
    const aborted = () => Object.assign(Error(t('audio-noteforge.s2d7c9f3')), { name: 'AbortError' });
    const abort = () => fail(aborted(), cancel);
    const timeout = () => fail(Error(t('audio-noteforge.s0d1b6e9')), cancel);
    if (signal?.aborted) return fail(aborted());
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(timeout, timeoutMs);
    try { task().then(value => settle(null, value), error => settle(error)); } catch (error) { settle(error); }
  });
}

// 只跑一段时，把音频裁出来，省时间；笔记时间再整体加回去。
function sliceBuffer(buffer, fromSeconds, toSeconds) {
  const rate = buffer.sampleRate, total = buffer.length;
  const start = Math.max(0, Math.min(total, Math.floor(fromSeconds * rate)));
  const end = Math.max(start + 1, Math.min(total, Math.ceil(toSeconds * rate)));
  const length = end - start;
  const out = new AudioBuffer({ length, numberOfChannels: buffer.numberOfChannels, sampleRate: rate });
  for (let channel = 0; channel < buffer.numberOfChannels; channel++) out.getChannelData(channel).set(buffer.getChannelData(channel).subarray(start, end));
  return out;
}

// BPM 片段换成裁剪后音频自己的时钟。
function sliceTiming(segments, offsetMs, lengthMs) {
  if (!Array.isArray(segments) || !segments.length) return segments;
  const out = []; let carry = null;
  for (const segment of segments) {
    if (segment.start_ms <= offsetMs) { carry = { ...segment, start_ms: 0 }; continue; }
    if (lengthMs > 0 && segment.start_ms - offsetMs >= lengthMs) break;
    out.push({ ...segment, start_ms: segment.start_ms - offsetMs });
  }
  if (carry) out.unshift(carry);
  return out;
}

// 同一时刻的落点超过上限就丢掉后面的。
function capChords(notes, cap) {
  const limit = Math.floor(Number(cap));
  if (!Number.isFinite(limit) || limit < 1 || limit >= 16) return notes;
  const groups = new Map(), order = [];
  for (const note of notes) { const key = Math.round(Number(note.time_ms) || 0); if (!groups.has(key)) { groups.set(key, []); order.push(key); } groups.get(key).push(note); }
  const out = [];
  for (const key of order) out.push(...groups.get(key).slice(0, limit));
  return out;
}

// NoteForge r5 走本机 HTTP 服务：上传音频 → 建草稿 → 轮询 → 取音符。
// 服务端接口见 noteforge 仓库的 /v1/audio、/v1/drafts、/v1/drafts/{id}/events。
export class LocalNoteforge {
  constructor() { this.bridge = null; }

  async request(path, options, init, signal) {
    const base = normalizeNoteforgeUrl(options.noteforgeUrl), bridge = globalThis.rpenLocalService?.request;
    if (bridge) {
      const payload = { base, path, method: init?.method ?? 'GET', headers: { ...(init?.headers ?? {}) }, timeoutMs: MAX_WAIT };
      if (init?.file) payload.body = { kind: 'file', name: init.file.name, type: init.file.type, bytes: await init.file.blob.arrayBuffer() };
      else if (init?.json !== undefined) payload.body = { kind: 'json', text: JSON.stringify(init.json) };
      const result = await bridge(payload);
      if (!result?.ok) throw Error(result?.message ?? t('audio-noteforge.s6b1e4d8'));
      let body = null;
      try { body = result.text ? JSON.parse(result.text) : null; } catch {}
      if (result.status >= 400) throw Error(body?.error?.message ?? t('audio-noteforge.s8c3a0f5', { p0: result.status }));
      return body;
    }
    let requestInit = { ...init };
    if (init?.json !== undefined) requestInit = { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) }, body: JSON.stringify(init.json) };
    if (init?.file) { const form = new FormData(); form.append('file', init.file.blob, init.file.name); requestInit = { ...init, body: form }; }
    delete requestInit.json; delete requestInit.file;
    let response;
    try { response = await fetch(`${base}${path}`, { ...requestInit, signal }); }
    catch (error) { if (error?.name === 'AbortError') throw error; throw Error(t('audio-noteforge.s6b1e4d8')); }
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (!response.ok) throw Error(payload?.error?.message ?? t('audio-noteforge.s8c3a0f5', { p0: response.status }));
    return payload;
  }

  async probe(options) {
    if (globalThis.rpenNoteforge?.probe) {
      const result = await globalThis.rpenNoteforge.probe({ root: options.noteforgeRoot, python: options.noteforgePython });
      return { ready: Boolean(result?.ok), message: result?.ok ? t('audio-noteforge.s1e6b9d3') : cliFailureMessage(result, t('audio-noteforge.s4f9c1d6', { p0: '' })) };
    }
    const payload = await this.request('/v1/health', options, { method: 'GET' });
    return { ready: Boolean(payload?.ready), message: payload?.ready ? t('audio-noteforge.s0e5b7a2') : t('audio-noteforge.s4f9c1d6', { p0: payload?.reason ?? payload?.missing?.join(', ') ?? '' }) , ...payload };
  }

  async analyze(buffer, options, signal, progress = () => {}) {
    checkAgentSignal(signal);
    const full = Number(buffer.duration) || 0;
    const from = Math.max(0, Number(options.startSeconds) || 0), to = Math.max(0, Number(options.endSeconds) || 0);
    const windowed = from > .01 || (to > 0 && to < full - .01);
    const audioBuffer = windowed ? sliceBuffer(buffer, from, to > from ? to : full) : buffer;
    const offsetMs = windowed ? Math.round(from * 1000) : 0;
    const lengthMs = windowed ? Math.round((Number(audioBuffer.duration) || 0) * 1000) : 0;

    progress({ stage: 'encoding', message: t('audio-noteforge.s7a3d8e4') });
    const blob = await pcmWave(audioBuffer, () => Boolean(signal?.aborted));
    if (!blob) throw Object.assign(Error(t('audio-noteforge.s2d7c9f3')), { name: 'AbortError' });
    checkAgentSignal(signal);

    const cli = globalThis.rpenNoteforge?.run;
    if (cli) {
      const id = 'nf' + Math.random().toString(16).slice(2), off = globalThis.rpenNoteforge.onProgress?.(value => { if (value?.id === id && value.message) progress({ stage: 'running', message: value.message }); });
      try {
        progress({ stage: 'running', message: t('audio-noteforge.s3c7a1f4') });
        const style = {};
        if (options.noteforgeHoldRatio != null) style.hold = Number(options.noteforgeHoldRatio);
        if (options.noteforgeFlickRatio != null) style.flick = Number(options.noteforgeFlickRatio);
        if (options.noteforgeDragRatio != null) style.drag = Number(options.noteforgeDragRatio);
        const bytes = await blob.arrayBuffer();
        const timing = windowed ? sliceTiming(options.timing, offsetMs, lengthMs) : (Array.isArray(options.timing) ? options.timing : []);
        const result = await runCli(() => cli({ id, root: options.noteforgeRoot, python: options.noteforgePython, density: options.noteforgeLevel, consensus: options.noteforgeSamples, device: options.noteforgeDevice ?? 'auto', style, timing, bytes, name: 'chart.wav' }), { signal, cancel: () => globalThis.rpenNoteforge.cancel(id).catch(() => {}), timeoutMs: MAX_WAIT });
        // 主进程的 message 是硬编码中文：失败带稳定 code 时换成当前语言的文案（见 cliFailureMessage），没有 code 的照旧透出 message。
        if (!result?.ok) throw Error(cliFailureMessage(result, t('audio-noteforge.s2c8f4a6', { p0: 'cli' })));
        const notes = capChords(offsetMs ? result.notes.map(note => ({ ...note, time_ms: Number(note.time_ms) + offsetMs, ...(Number.isFinite(note.end_ms) ? { end_ms: Number(note.end_ms) + offsetMs } : {}) })) : result.notes, options.noteforgeMaxChord);
        return { engine: 'noteforge-cli', notes, draftId: 'cli', revision: 0, mode: result.mode ?? 'phira', warnings: [], cacheHit: false };
      } finally { off?.(); }
    }

    progress({ stage: 'upload', message: t('audio-noteforge.s9e4b2c7') });
    const audio = await this.request('/v1/audio', options, { method: 'POST', file: { name: 'chart.wav', type: 'audio/wav', blob } }, signal);
    if (!audio?.audio_id) throw Error(t('audio-noteforge.s3f6c8a1'));
    checkAgentSignal(signal);

    progress({ stage: 'draft', message: t('audio-noteforge.s5b0d9e3') });
    const body = { audio_id: audio.audio_id, mode: 'phira', level: options.noteforgeLevel, samples: options.noteforgeSamples, aggregation: 'vote' };
    const style = {};
    if (options.noteforgeHoldRatio != null) style.hold = Number(options.noteforgeHoldRatio);
    if (options.noteforgeFlickRatio != null) style.flick = Number(options.noteforgeFlickRatio);
    if (options.noteforgeDragRatio != null) style.drag = Number(options.noteforgeDragRatio);
    if (Object.keys(style).length) body.style = style;
    if (Array.isArray(options.timing) && options.timing.length) body.timing = { segments: windowed ? sliceTiming(options.timing, offsetMs, lengthMs) : options.timing };
    const draft = await this.request('/v1/drafts', options, { method: 'POST', json: body }, signal);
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
    const notes = capChords(offsetMs ? events.notes.map(note => ({ ...note, time_ms: Number(note.time_ms) + offsetMs, ...(Number.isFinite(note.end_ms) ? { end_ms: Number(note.end_ms) + offsetMs } : {}) })) : events.notes, options.noteforgeMaxChord);
    return { engine: 'noteforge', notes, window: windowed ? { startSeconds: from, endSeconds: from + Number(audioBuffer.duration) } : null, draftId, revision: events.revision, mode: events.mode, warnings: events.warnings ?? [], song: polled.song ?? null, used: polled.used ?? null, cacheHit: false };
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
