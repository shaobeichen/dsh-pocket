// composer-enter.ts 单测（评审发现：#244 是当时风险最高的新逻辑，零覆盖）。
// Node 无 DOM：用最小桩喂 Element/HTMLElement/window/document，
// 只覆盖纯逻辑与事件改写行为。

import { test } from 'node:test';
import assert from 'node:assert/strict';

// ---- 最小 DOM 桩（必须在 import 源码前就位） ----

class FakeElement {
  constructor(attrs = {}) { this.attrs = { ...attrs }; }
  getAttribute(k) { return this.attrs[k] ?? null; }
  hasAttribute(k) { return k in this.attrs; }
  getClientRects() { return this.attrs.__rects ?? [{}]; }
}

const listeners = { window: [], document: [] };
globalThis.Element = FakeElement;
globalThis.HTMLElement = class FakeHTMLElement extends FakeElement {};
globalThis.window = {
  addEventListener: (type, fn, opts) => listeners.window.push({ type, fn, opts }),
  removeEventListener: (type, fn, opts) => {
    listeners.window = listeners.window.filter((l) => !(l.type === type && l.fn === fn && l.opts === opts));
  },
  matchMedia: () => ({ matches: false }),
};
// Node 21+ 的全局 navigator 是只读 getter，用 defineProperty 覆盖
Object.defineProperty(globalThis, 'navigator', { value: { maxTouchPoints: 1 }, configurable: true });globalThis.document = {
  getElementById: (id) => (id === 'menu-visible' || id === 'menu-hidden' ? new FakeElement({ 'aria-activedescendant': 'opt', __rects: id === 'menu-hidden' ? [] : [{}] }) : null),
  querySelectorAll: () => [],
  body: new FakeElement(),
};

const { isComposerEnter, installComposerEnterGuard, isSoftKeyboardDevice } = await import('../client/mobile/composer-enter.ts');

// 守卫源码用 `input instanceof HTMLElement` 判定，桩里的 input 必须是 HTMLElement 实例
const InputCls = globalThis.HTMLElement;

/** 构造一次 composer 内的普通 Enter keydown。targetAttrs 决定 closest 结果。 */
function fakeEvent({ overrides = {}, composer = true } = {}) {
  const input = new InputCls({});
  input.isContentEditable = composer;
  const target = new FakeElement({});
  target.closest = (sel) => (sel.includes('data-composer-input') && composer ? input : null);
  const event = {
    key: 'Enter',
    shiftKey: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    isComposing: false,
    keyCode: 0,
    defaultPrevented: false,
    getModifierState: (k) => k === 'AltGraphPressed', // AltGraph 未按下（返回 false）
    target,
    _claimed: false,
    ...overrides,
  };
  return event;
}

test('isComposerEnter：命中 composer 内的无修饰 Enter', () => {
  assert.equal(isComposerEnter(fakeEvent()), true);
  assert.equal(isComposerEnter(fakeEvent({ composer: false })), false, 'composer 外不命中');
  assert.equal(isComposerEnter(fakeEvent({ overrides: { key: 'a' } })), false);
  assert.equal(isComposerEnter(fakeEvent({ overrides: { shiftKey: true } })), false);
  assert.equal(isComposerEnter(fakeEvent({ overrides: { metaKey: true } })), false);
  assert.equal(isComposerEnter(fakeEvent({ overrides: { altKey: true } })), false);
  assert.equal(isComposerEnter(fakeEvent({ overrides: { isComposing: true } })), false, '输入法组合不介入');
  assert.equal(isComposerEnter(fakeEvent({ overrides: { keyCode: 229 } })), false, '旧组合信号不介入');
  assert.equal(isComposerEnter(fakeEvent({ overrides: { getModifierState: (k) => k === 'AltGraph' || k === 'Shift' } })), false,
    'Shift 物理按下时不改写（宿主本来就走换行分支）');
});

test('守卫挂在 window 捕获阶段（先于宿主 document 监听，评审发现）', () => {
  const remove = installComposerEnterGuard({ isSoftKeyboard: () => true });
  const win = listeners.window.filter((l) => l.type === 'keydown');
  assert.equal(win.length, 1, 'keydown 监听挂在 window 上');
  assert.equal(win[0].opts, true, '捕获阶段');
  remove();
  assert.equal(listeners.window.filter((l) => l.type === 'keydown').length, 0, '卸载后移除');
});

test('Enter 被影子成 Shift+Enter：shiftKey 与 getModifierState("Shift") 都为 true，其余透传', () => {
  const claimed = [];
  const remove = installComposerEnterGuard({
    isSoftKeyboard: () => true,
    hasHighlightedMenu: () => false,
  });
  const onKeyDown = listeners.window.find((l) => l.type === 'keydown').fn;
  const ev = fakeEvent();
  const origGet = ev.getModifierState;
  onKeyDown(ev);
  claimed.push(ev);
  assert.equal(ev.shiftKey, true, 'shiftKey 被改写');
  assert.equal(ev.getModifierState('Shift'), true, 'getModifierState("Shift") 返回 true');
  assert.equal(ev.getModifierState('Control'), false, '其余修饰键查询透传原型');
  assert.equal(ev.getModifierState('AltGraph'), origGet('AltGraph'), 'AltGraph 查询透传');
  assert.equal(ev.defaultPrevented, false, '不 preventDefault');
  remove();
});

test('可见的高亮候选菜单放行原事件（不影子）', () => {
  const remove = installComposerEnterGuard({ isSoftKeyboard: () => true });
  const onKeyDown = listeners.window.find((l) => l.type === 'keydown').fn;
  // composer 根 aria-controls 指向一个可见、带高亮的 listbox
  const input = new InputCls({ 'aria-controls': 'menu-visible' });
  input.isContentEditable = true;
  const target = new FakeElement({});
  target.closest = (sel) => (sel.includes('data-composer-input') ? input : null);
  const ev = { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 0, defaultPrevented: false, getModifierState: () => false, target };
  onKeyDown(ev);
  assert.equal(ev.shiftKey, false, '候选高亮时 Enter 属菜单仲裁，不改写');
  remove();
});

test('隐藏的 listbox（无盒子）不算候选高亮，Enter 仍影子成换行', () => {
  const remove = installComposerEnterGuard({ isSoftKeyboard: () => true });
  const onKeyDown = listeners.window.find((l) => l.type === 'keydown').fn;
  const input = new InputCls({ 'aria-controls': 'menu-hidden' });
  input.isContentEditable = true;
  const target = new FakeElement({});
  target.closest = (sel) => (sel.includes('data-composer-input') ? input : null);
  const ev = { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, isComposing: false, keyCode: 0, defaultPrevented: false, getModifierState: () => false, target };
  onKeyDown(ev);
  assert.equal(ev.shiftKey, true, '隐藏 listbox 不参与仲裁（评审发现：全局查询会误判）');
  remove();
});

test('isSoftKeyboardDevice：无 window/navigator 时安全返回 false', () => {
  // 桩环境里 window/navigator 存在但 matchMedia 恒 false → 不命中软键盘判定
  assert.equal(isSoftKeyboardDevice(), false);
});
