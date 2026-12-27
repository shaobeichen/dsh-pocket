// 代理注入的浏览器 polyfill（RANDOM_UUID_POLYFILL）行为测试：
// 1. crypto.randomUUID（非安全上下文缺失时安装）
// 2. AbortSignal.any（issue #53：Android 厂商浏览器/WebView 无原生实现时安装）
// 3. Promise.withResolvers（issue #243：Chrome < 119 缺失）
// 4. AbortSignal.prototype.throwIfAborted / Object.hasOwn / Array.prototype.at
//    （DSH 0.3 连接层直接调用，Chrome < 100 / < 93 / < 92 缺失时页面永久重连）
// 用 node:vm 模拟浏览器全局执行脚本字符串（self 指向 node 全局，删除原生 any 模拟缺失）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';

const { RANDOM_UUID_POLYFILL } = await import('../lib/proxy.mjs');

/** 提取 script 体（vm 只接受纯 JS）。 */
function polyfillJs() {
  return RANDOM_UUID_POLYFILL.match(/<script[^>]*>([\s\S]*)<\/script>/)?.[1] ?? RANDOM_UUID_POLYFILL;
}

test('polyfill：注入内容带判重标记，且包含 AbortSignal.any 与 randomUUID 两个补丁', () => {
  assert.ok(RANDOM_UUID_POLYFILL.includes('data-dsh-pocket-polyfill="1"'), '带注入判重标记');
  assert.ok(RANDOM_UUID_POLYFILL.includes('AbortSignal.any'), '含 AbortSignal.any polyfill');
  assert.ok(RANDOM_UUID_POLYFILL.includes('randomUUID'), '含 crypto.randomUUID polyfill');
});

/** 在模拟浏览器上下文里执行 polyfill 脚本（self = node 全局，能访问 AbortSignal 等）。
 *  RANDOM_UUID_POLYFILL 是完整 <script> 标签，vm 只接受纯 JS——先提取 script 体。 */
function runPolyfill() {
  const js = polyfillJs();
  const context = {
    self: globalThis, AbortController, AbortSignal, Uint8Array, Array, String, setTimeout, clearTimeout,
    window: { location: { hostname: '192.168.1.50', origin: 'http://192.168.1.50:3081', search: '', href: 'http://192.168.1.50:3081/', reload: () => 'reloaded', assign() {}, replace() {} } },
  };
  runInNewContext(js, context);
  return context;
}

test('polyfill：原生 AbortSignal.any 存在时不覆盖', () => {
  const orig = AbortSignal.any;
  try {
    runPolyfill(); // 原生存在（node 22 有）→ 脚本不安装
    assert.equal(AbortSignal.any, orig, '不覆盖原生实现');
  } finally {
    AbortSignal.any = orig;
  }
});

test('polyfill（issue #53）：缺失 AbortSignal.any 时安装且行为正确', () => {
  const orig = AbortSignal.any;
  try {
    delete AbortSignal.any; // 模拟 Android 厂商浏览器/WebView（无原生 any）
    runPolyfill();
    assert.equal(typeof AbortSignal.any, 'function', '缺失时安装 polyfill');

    // ① 任一输入 signal abort → 组合 signal 同步 abort
    const c1 = new AbortController();
    const c2 = new AbortController();
    const s1 = AbortSignal.any([c1.signal, c2.signal]);
    assert.equal(s1.aborted, false, '初始未中止');
    c1.abort('reason-x');
    assert.equal(s1.aborted, true, '任一 abort → 组合 abort');
    assert.equal(s1.reason, 'reason-x', '保留第一个 abort reason');

    // ② 输入 signal 已经 aborted → 立即返回 aborted signal
    const pre = new AbortController();
    pre.abort(new Error('pre-aborted'));
    const s2 = AbortSignal.any([pre.signal]);
    assert.equal(s2.aborted, true, '已 aborted 输入 → 立即 aborted');
    assert.equal(s2.reason.message, 'pre-aborted', '保留 reason');

    // ③ 第二个 signal 之后 abort → 同样生效（reason 保留第一个）
    const c3 = new AbortController();
    const c4 = new AbortController();
    const s3 = AbortSignal.any([c3.signal, c4.signal]);
    c4.abort('reason-y');
    assert.equal(s3.aborted, true, '任意位置的 signal abort 都生效');
    assert.equal(s3.reason, 'reason-y', 'reason 正确');
  } finally {
    AbortSignal.any = orig;
  }
});

test('polyfill：randomUUID 在缺失时安装（非安全上下文场景）', () => {
  const { crypto } = globalThis;
  if (!crypto) return; // node 22 有 webcrypto；无则跳过
  const orig = crypto.randomUUID;
  try {
    delete crypto.randomUUID;
    runPolyfill();
    assert.equal(typeof crypto.randomUUID, 'function', '缺失时安装 randomUUID');
    const id = crypto.randomUUID();
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'v4 UUID 格式');
  } finally {
    crypto.randomUUID = orig;
  }
});


test('polyfill（issue #243）：注入内容包含 Promise.withResolvers 补丁', () => {
  assert.ok(RANDOM_UUID_POLYFILL.includes('Promise.withResolvers'), '含 Promise.withResolvers polyfill');
});

test('polyfill（issue #243）：缺失 Promise.withResolvers 时安装且行为正确', () => {
  const orig = Promise.withResolvers;
  try {
    delete Promise.withResolvers; // 模拟 Chrome 114 WebView（119 之前无此 API）
    const js = polyfillJs();
    const context = {
      self: globalThis, Promise, window: {},
    };
    runInNewContext(js, context);
    assert.equal(typeof Promise.withResolvers, 'function', '缺失时安装 polyfill');
    const { promise, resolve, reject } = Promise.withResolvers();
    assert.ok(promise instanceof Promise, '返回的 promise 是 Promise 实例');
    resolve('ok');
    return promise.then((v) => assert.equal(v, 'ok'));
  } finally {
    if (orig === undefined) delete Promise.withResolvers;
    else Promise.withResolvers = orig;
  }
});

test('polyfill（issue #243）：原生 Promise.withResolvers 存在时不覆盖', () => {
  const orig = Promise.withResolvers;
  try {
    runInNewContext(polyfillJs(), { self: globalThis, Promise, window: {} });
    assert.equal(Promise.withResolvers, orig, '不覆盖原生实现');
  } finally {
    Promise.withResolvers = orig;
  }
});

test('polyfill（DSH 0.3 连接层）：注入内容包含 throwIfAborted / Object.hasOwn / Array.prototype.at 补丁', () => {
  assert.ok(RANDOM_UUID_POLYFILL.includes('throwIfAborted'), '含 AbortSignal.prototype.throwIfAborted polyfill');
  assert.ok(RANDOM_UUID_POLYFILL.includes("Object.defineProperty(O,'hasOwn'"), '含 Object.hasOwn polyfill');
  assert.ok(RANDOM_UUID_POLYFILL.includes("Object.defineProperty(A.prototype,'at'"), '含 Array.prototype.at polyfill');
});

test('polyfill（DSH 0.3 连接层）：原生 throwIfAborted / Object.hasOwn / at 存在时不覆盖', () => {
  const origThrowIfAborted = AbortSignal.prototype.throwIfAborted;
  const origHasOwn = Object.hasOwn;
  const origAt = Array.prototype.at;
  try {
    runPolyfill();
    assert.equal(AbortSignal.prototype.throwIfAborted, origThrowIfAborted, '不覆盖原生 throwIfAborted');
    assert.equal(Object.hasOwn, origHasOwn, '不覆盖原生 Object.hasOwn');
    assert.equal(Array.prototype.at, origAt, '不覆盖原生 Array.prototype.at');
  } finally {
    AbortSignal.prototype.throwIfAborted = origThrowIfAborted;
    Object.hasOwn = origHasOwn;
    Array.prototype.at = origAt;
  }
});

test('polyfill（DSH 0.3 连接层）：缺失 throwIfAborted 时安装且行为正确', () => {
  const orig = AbortSignal.prototype.throwIfAborted;
  try {
    delete AbortSignal.prototype.throwIfAborted; // 模拟 Chrome < 100
    runPolyfill();
    assert.equal(typeof AbortSignal.prototype.throwIfAborted, 'function', '缺失时安装 throwIfAborted');

    const live = new AbortController();
    assert.doesNotThrow(() => live.signal.throwIfAborted(), '未中止时不抛错');

    const reason = new Error('stop-now');
    const controller = new AbortController();
    controller.abort(reason);
    let thrown;
    try { controller.signal.throwIfAborted(); } catch (error) { thrown = error; }
    assert.equal(thrown, reason, '已中止时抛出原始 reason');

    // Chrome 92–97 没有 AbortSignal.prototype.reason：降级为 AbortError，而不是抛出 undefined
    let fallback;
    try { AbortSignal.prototype.throwIfAborted.call({ aborted: true }); } catch (error) { fallback = error; }
    assert.equal(fallback?.name, 'AbortError', '没有 reason 时抛出 AbortError');
  } finally {
    AbortSignal.prototype.throwIfAborted = orig;
  }
});

test('polyfill（DSH 0.3 连接层）：缺失 Object.hasOwn 时安装且行为正确', () => {
  const orig = Object.hasOwn;
  try {
    delete Object.hasOwn; // 模拟 Chrome < 93
    runPolyfill();
    assert.equal(typeof Object.hasOwn, 'function', '缺失时安装 Object.hasOwn');
    assert.equal(Object.hasOwn({ a: 1 }, 'a'), true, '自有属性命中');
    assert.equal(Object.hasOwn({ a: 1 }, 'b'), false, '不存在返回 false');
    const inherited = Object.create({ x: 1 });
    inherited.y = 2;
    assert.equal(Object.hasOwn(inherited, 'x'), false, '继承属性不算自有');
    assert.equal(Object.hasOwn(inherited, 'y'), true, '自有属性命中');
    assert.equal(Object.hasOwn('abc', 1), true, '原始值按规范装箱');
    // vm 里新建的 TypeError 属于另一个 realm，按 name 判断
    assert.throws(() => Object.hasOwn(null, 'x'), (error) => error?.name === 'TypeError', 'null/undefined 抛 TypeError');
  } finally {
    Object.hasOwn = orig;
  }
});

test('polyfill（DSH 0.3 连接层）：缺失 Array.prototype.at 时安装且行为正确', () => {
  const orig = Array.prototype.at;
  try {
    delete Array.prototype.at; // 模拟 Chrome < 92
    runPolyfill();
    assert.equal(typeof Array.prototype.at, 'function', '缺失时安装 Array.prototype.at');
    assert.equal([1, 2, 3].at(-1), 3, '负索引从末尾取');
    assert.equal([1, 2, 3].at(0), 1, '正索引从头取');
    assert.equal([1, 2, 3].at(1.9), 2, '正小数向下取整');
    assert.equal([1, 2, 3].at(-1.2), 3, '负小数向零取整');
    assert.equal([1, 2, 3].at(NaN), 1, 'NaN 当 0');
    assert.equal([1, 2, 3].at(3), undefined, '越界返回 undefined');
    assert.equal([1, 2, 3].at(-4), undefined, '负索引越界返回 undefined');
    assert.equal([1, 2, 3].at(Infinity), undefined, 'Infinity 越界返回 undefined');
    assert.equal([1, 2, 3].at(-Infinity), undefined, '-Infinity 越界返回 undefined');
  } finally {
    Array.prototype.at = orig;
  }
});
