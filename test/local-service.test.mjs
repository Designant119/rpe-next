import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { installLocalService, handle } = require('../desktop/local-service.cjs');

// 本机回显服务：记下收到的路径、方法和请求体，统一回 200。
async function echo(context) {
  const seen = [];
  const server = createServer((request, response) => {
    let body = ''; request.setEncoding('utf8'); request.on('data', chunk => { body += chunk; });
    request.on('end', () => { seen.push({ method: request.method, url: request.url, body, type: request.headers['content-type'] ?? '' }); response.setHeader('Content-Type', 'application/json'); response.end('{"ok":true}'); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); context.after(() => new Promise(resolve => server.close(resolve)));
  return { seen, origin: 'http://127.0.0.1:' + server.address().port };
}

test('本机服务保留 base 的路径前缀：http://host/nf + /v1/audio 请求 /nf/v1/audio，与网页端拼接一致', async context => {
  const { seen, origin } = await echo(context);
  // 修复前 new URL(path, base) 丢掉前缀，实际请求的是 /v1/audio。
  const result = await handle({ base: origin + '/nf', path: '/v1/audio', method: 'POST', body: { kind: 'json', text: '{"a":1}' } });
  assert.equal(result.status, 200); assert.deepEqual(JSON.parse(result.text), { ok: true });
  assert.deepEqual(seen, [{ method: 'POST', url: '/nf/v1/audio', body: '{"a":1}', type: 'application/json' }]);
  // base 带不带末尾斜杠、path 是相对路径，都落在前缀下面。
  await handle({ base: origin + '/nf/', path: '/v1/health' }); assert.equal(seen.at(-1).url, '/nf/v1/health');
  await handle({ base: origin + '/nf', path: 'v1/health' }); assert.equal(seen.at(-1).url, '/nf/v1/health');
  // 多层前缀原样保留；没有前缀的 base 照常。
  await handle({ base: origin + '/a/b', path: '/v1/drafts/x/events' }); assert.equal(seen.at(-1).url, '/a/b/v1/drafts/x/events');
  await handle({ base: origin, path: '/v1/audio' }); assert.equal(seen.at(-1).url, '/v1/audio');
  await handle({ base: origin + '/', path: '/v1/audio' }); assert.equal(seen.at(-1).url, '/v1/audio');
  assert.equal(seen.length, 6);
});

test('文件上传走 multipart 且同样带前缀；非 http(s) 与不支持的方法在发请求前就拒绝；IPC 只接受当前窗口主框架', async context => {
  const { seen, origin } = await echo(context);
  await handle({ base: origin + '/nf', path: '/v1/audio', method: 'POST', body: { kind: 'file', name: 'chart.wav', type: 'audio/wav', bytes: new Uint8Array([1, 2, 3]) } });
  const upload = seen.at(-1); assert.equal(upload.url, '/nf/v1/audio'); assert.match(upload.type, /^multipart\/form-data; boundary=/); assert.match(upload.body, /filename="chart\.wav"/); assert.match(upload.body, /\r\n\r\n\x01\x02\x03\r\n/);
  await assert.rejects(handle({ base: 'file:///tmp/nf', path: '/v1/audio' }), /只允许 http\/https/);
  await assert.rejects(handle({ base: origin + '/nf', path: '/v1/audio', method: 'DELETE' }), /不支持的方法/);
  await assert.rejects(handle({ base: 'not a url', path: '/v1/audio' }));
  assert.equal(seen.length, 1, '被拒绝的请求不应发出');
  const handlers = new Map(), frame = { url: 'rpe://app/index.html' }, contents = { mainFrame: frame }, event = { sender: contents, senderFrame: frame };
  installLocalService({ ipcMain: { handle: (name, callback) => handlers.set(name, callback) }, origin: 'rpe://app', window: () => ({ webContents: contents }) });
  const call = (request, sender = event) => handlers.get('rpen-local-service')(sender, request);
  assert.deepEqual(await call({ base: origin + '/nf', path: '/v1/health' }, { sender: {}, senderFrame: {} }), { ok: false, message: '请求来源无效' });
  assert.deepEqual(await call({ base: origin + '/nf', path: '/v1/health' }), { ok: true, status: 200, text: '{"ok":true}' }); assert.equal(seen.at(-1).url, '/nf/v1/health');
  assert.equal((await call({ base: origin, path: 'x'.repeat(201) })).message, '地址无效');
  assert.equal((await call({ base: 'file:///tmp/nf', path: '/v1/audio' })).message, '只允许 http/https');
  assert.equal(seen.length, 2);
});
