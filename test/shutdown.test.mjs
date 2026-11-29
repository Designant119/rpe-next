import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { installShutdown } = require('../desktop/shutdown.cjs');

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
// 假的 before-quit 事件：preventDefault 之后这次退出就算被拦下。
const event = () => ({ prevented: false, preventDefault() { this.prevented = true; } });
// 等微任务全部跑完。
const settled = () => new Promise(resolve => setImmediate(resolve));

// 假的 Electron app 和窗口：quit 每调用一次记一笔并发一次 before-quit；gone 表示窗口已经关掉。release 由用例给。
function harness(options) {
  const app = new EventEmitter(), win = { gone: false, closed: 0, isDestroyed() { return this.gone; }, close() { this.closed++; } }, calls = [];
  installShutdown({ app, window: () => win, started: () => true, ...options });
  app.quit = () => { calls.push('quit'); const current = event(); app.emit('before-quit', current); return current; };
  return { app, win, calls };
}

test('桌面退出顺序：窗口还在时只关窗；窗口关掉后收尾没结束不 quit，结束后才真正 quit，之后的 before-quit 不再拦', async () => {
  const wait = deferred(), { app, win, calls } = harness({ release: () => { calls.push('release'); return wait.promise; } });
  assert.equal(app.quit().prevented, true, '窗口还在：拦下这次退出');
  assert.equal(win.closed, 1, '改为关窗'); assert.deepEqual(calls, ['quit'], '窗口还在时不开始收尾，用户这时还能取消退出');
  win.gone = true;
  app.emit('window-all-closed');
  assert.deepEqual(calls, ['quit', 'quit', 'release'], '窗口关掉后触发退出，开始收尾并再次拦下');
  await settled();
  assert.deepEqual(calls, ['quit', 'quit', 'release'], '收尾没结束就不退');
  wait.resolve(); await settled();
  assert.deepEqual(calls, ['quit', 'quit', 'release', 'quit'], '收尾结束后才真正退');
  assert.equal(app.quit().prevented, false, '已经在退出：不再拦'); assert.deepEqual(calls, ['quit', 'quit', 'release', 'quit', 'quit'], '也不再收尾一遍');
});

test('桌面退出顺序：谱面库还没打开就退出，不拦也不收尾', () => {
  const released = [], { app, calls } = harness({ started: () => false, release: () => { released.push(true); return Promise.resolve(); } });
  assert.equal(app.quit().prevented, false); assert.deepEqual(calls, ['quit']); assert.deepEqual(released, []);
});

test('桌面退出顺序：收尾出错记一笔错误，照样退出', async () => {
  const errors = [], original = console.error; console.error = error => { errors.push(error); };
  try {
    const { app, win, calls } = harness({ release: async () => { throw Error('boom'); } });
    win.gone = true; app.quit(); await settled();
    assert.deepEqual(errors.map(String), ['Error: boom']); assert.deepEqual(calls, ['quit', 'quit']);
  } finally { console.error = original; }
});
