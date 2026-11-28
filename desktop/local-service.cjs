// 桌面版本机服务直连：渲染层把请求内容交过来，主进程用 node:http 发出去，
// 不经过浏览器的同源规则，所以 NoteForge / 排键这类 127.0.0.1 服务不用再配 CORS。
const http = require('node:http');
const https = require('node:https');

const MAX_BODY = 256 * 1024 * 1024;
const MAX_RESPONSE = 32 * 1024 * 1024;
const ALLOWED = new Set(['GET', 'POST']);

function multipart(bytes, name, type) {
  const boundary = '----rpen' + Math.random().toString(16).slice(2) + Date.now().toString(16);
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { contentType: `multipart/form-data; boundary=${boundary}`, body: Buffer.concat([head, Buffer.from(bytes), tail]) };
}

function send(url, { method, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(url, { method, headers }, response => {
      const chunks = []; let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_RESPONSE) { request.destroy(); reject(Error('服务返回内容过大')); return; }
        chunks.push(chunk);
      });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    request.on('error', error => reject(Error(error.code === 'ECONNREFUSED' ? '连不上本机服务，确认它已经启动' : error.message)));
    request.setTimeout(timeoutMs, () => request.destroy(Error('本机服务响应超时')));
    if (body) request.write(body);
    request.end();
  });
}

// path 以 / 开头时 new URL(path, base) 会丢掉 base 的路径前缀（http://host/nf 变成 http://host/v1/audio），
// 桌面端 404 而网页端的 fetch(`${base}${path}`) 正常。这里改成接在前缀后面，两边拼出的地址一致。
function serviceUrl(base, path) {
  const root = new URL(base.endsWith('/') ? base : base + '/');
  return new URL(path.startsWith('/') ? root.origin + root.pathname.slice(0, -1) + path : path, root);
}

async function handle({ base, path, method = 'GET', headers = {}, body = null, timeoutMs = 600000 } = {}) {
  const url = serviceUrl(base, path);
  if (!['http:', 'https:'].includes(url.protocol)) throw Error('只允许 http/https');
  if (!ALLOWED.has(method)) throw Error('不支持的方法');
  let payload = null, extra = {};
  if (body?.kind === 'json') {
    payload = Buffer.from(String(body.text ?? ''));
    extra = { 'Content-Type': 'application/json' };
  } else if (body?.kind === 'file') {
    if (!body.bytes || body.bytes.byteLength > MAX_BODY) throw Error('音频过大');
    const form = multipart(body.bytes, body.name || 'chart.wav', body.type || 'audio/wav');
    payload = form.body; extra = { 'Content-Type': form.contentType };
  }
  const merged = { Accept: 'application/json', ...headers, ...extra };
  if (payload) merged['Content-Length'] = String(payload.length);
  return send(url, { method, headers: merged, body: payload, timeoutMs: Math.min(Math.max(Number(timeoutMs) || 0, 1000), 30 * 60 * 1000) });
}

function installLocalService({ ipcMain, origin, window: getWindow }) {
  const permitted = event => event.sender === getWindow()?.webContents && event.senderFrame === event.sender.mainFrame && event.senderFrame.url.startsWith(origin + '/');
  ipcMain.handle('rpen-local-service', async (event, request = {}) => {
    if (!permitted(event)) return { ok: false, message: '请求来源无效' };
    try {
      const { base, path } = request;
      if (typeof base !== 'string' || base.length > 200 || typeof path !== 'string' || path.length > 200) throw Error('地址无效');
      const result = await handle(request);
      return { ok: true, status: result.status, text: result.text };
    } catch (error) { return { ok: false, message: String(error?.message ?? error) }; }
  });
}

module.exports = { installLocalService, handle };
