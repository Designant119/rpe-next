import { checkAgentSignal } from '../core/agent-commands.mjs';
import { normalizeLayoutUrl } from '../core/layout.mjs';
import { t } from '../i18n.mjs';

const TIMEOUT = 10 * 60 * 1000;

// 排键模型走本机 HTTP 服务：送时机列表，拿回每个音符的 x。
export class LocalLayout {
  constructor() { this.bridge = null; }

  async request(path, options, init, signal) {
    const base = normalizeLayoutUrl(options.layoutUrl), bridge = globalThis.rpenLocalService?.request;
    if (bridge) {
      const payload = { base, path, method: init?.method ?? 'GET', headers: { ...(init?.headers ?? {}) }, timeoutMs: TIMEOUT };
      if (init?.json !== undefined) payload.body = { kind: 'json', text: JSON.stringify(init.json) };
      const result = await bridge(payload);
      if (!result?.ok) throw Error(result?.message ?? t('audio-layout.s2f8c5b1'));
      let body = null;
      try { body = result.text ? JSON.parse(result.text) : null; } catch {}
      if (result.status >= 400) throw Error(body?.error?.message ?? t('audio-layout.s9a4d1e6', { p0: result.status }));
      return body;
    }
    let requestInit = { ...init };
    if (init?.json !== undefined) requestInit = { ...init, headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) }, body: JSON.stringify(init.json) };
    delete requestInit.json;
    let response;
    try { response = await fetch(`${base}${path}`, { ...requestInit, signal }); }
    catch (error) { if (error?.name === 'AbortError') throw error; throw Error(t('audio-layout.s2f8c5b1')); }
    let payload = null;
    try { payload = await response.json(); } catch {}
    if (!response.ok) throw Error(payload?.error?.message ?? t('audio-layout.s9a4d1e6', { p0: response.status }));
    return payload;
  }

  async probe(options) {
    const payload = await this.request('/v1/health', options, { method: 'GET' });
    return { ...payload, ready: Boolean(payload?.ready), message: payload?.ready ? t('audio-layout.s5b1e8c4') : t('audio-layout.s3d7a2f9') };
  }

  async analyze(notes, options, signal, bpm = []) {
    checkAgentSignal(signal);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(() => controller.abort(), TIMEOUT);
    try {
      const body = { notes, level: Number(options.layoutLevel ?? 0) || 0 };
      if (Array.isArray(bpm) && bpm.length) body.bpm = bpm;
      const payload = await this.request('/v1/layout', options, { method: 'POST', json: body }, controller.signal);
      if (!Array.isArray(payload?.x)) throw Error(t('audio-layout.s7e1b4d8'));
      return { engine: 'layout', x: payload.x, src: payload.src ?? [], n: payload.n ?? payload.x.length, nModel: payload.n_model ?? 0, nFallback: payload.n_fallback ?? 0 };
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', cancel); }
  }
}
