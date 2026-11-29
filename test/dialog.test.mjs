import test from 'node:test';
import assert from 'node:assert/strict';

class FakeElement {
  constructor(tag = 'div') { this.tag = tag; this.textContent = ''; this.hidden = false; this.disabled = false; this.open = false; this.children = []; this.onclick = null; this.listeners = new Set(); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children.splice(0, this.children.length, ...nodes); }
  addEventListener(type, listener) { if (type === 'close') this.listeners.add(listener); }
  removeEventListener(type, listener) { if (type === 'close') this.listeners.delete(listener); }
  showModal() { this.open = true; }
  close() { if (!this.open) return; this.open = false; queueMicrotask(() => { for (const listener of [...this.listeners]) listener(); }); }
}

const modal = new FakeElement('dialog'), content = new FakeElement(), apply = new FakeElement(), remove = new FakeElement(), title = new FakeElement(), description = new FakeElement(), error = new FakeElement();
globalThis.document = { querySelector: selector => ({ '#modal': modal, '#modal-content': content, '#modal-apply': apply, '#modal-delete': remove, '#modal-title': title, '#modal-description': description, '#modal-error': error })[selector], querySelectorAll: () => [], createElement: tag => new FakeElement(tag) };
const { confirmChoice } = await import('../src/ui/dialog.mjs');

const button = text => content.children.find(element => element.tag === 'button' && element.textContent === text);

test('confirmChoice：选“继续”返回 true，选“留下”返回 false', async () => {
  const yes = confirmChoice('分析中', '切换会取消', '继续切换', '留在当前');
  button('继续切换').onclick();
  assert.equal(await yes, true);
  const no = confirmChoice('分析中', '切换会取消', '继续切换', '留在当前');
  button('留在当前').onclick();
  assert.equal(await no, false);
});

test('confirmChoice：点关闭或 Esc（close 事件）按“留下”处理，不误放行', async () => {
  const answer = confirmChoice('分析中', '切换会取消', '继续切换', '留在当前');
  modal.close();
  assert.equal(await answer, false);
});
