// issue #273：iOS Safari 悬浮底栏/手势条补偿（client/mobile/bottom-inset.ts）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  installBottomInsetCompensation,
  isIosWebKit,
  isStandalone,
  isFullBleed,
  VISUAL_HEIGHT_VAR,
  BOTTOM_INSET_VAR,
  IOS_BAR_ALLOWANCE,
} from '../client/mobile/bottom-inset.ts';

function fakeWindow({ ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', platform = 'iPhone',
  maxTouchPoints = 1, standalone = false, innerHeight = 956, screenHeight = 956, vvHeight = 956,
  displayMode = 'browser' } = {}) {
  const props = new Map();
  const listeners = new Map();
  const on = (type, fn) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
  };
  const off = (type, fn) => listeners.get(type)?.delete(fn);
  const vvListeners = new Map();
  const vvOn = (type, fn) => {
    if (!vvListeners.has(type)) vvListeners.set(type, new Set());
    vvListeners.get(type).add(fn);
  };
  const vvOff = (type, fn) => vvListeners.get(type)?.delete(fn);
  const visualViewport = {
    height: vvHeight,
    addEventListener: vvOn,
    removeEventListener: vvOff,
  };
  return {
    innerHeight,
    screen: { height: screenHeight },
    navigator: { userAgent: ua, platform, maxTouchPoints, standalone },
    matchMedia: (q) => ({ matches: q.includes('standalone') ? displayMode === 'standalone' : false }),
    visualViewport,
    document: {
      documentElement: {
        style: {
          setProperty: (k, v) => props.set(k, v),
          removeProperty: (k) => props.delete(k),
        },
      },
    },
    addEventListener: on,
    removeEventListener: off,
    props,
    listeners,
    vvListeners,
    emit: (type) => { for (const fn of listeners.get(type) ?? []) fn(); },
    emitVv: (type) => { for (const fn of vvListeners.get(type) ?? []) fn(); },
  };
}

test('issue #273：iOS Safari 满屏浮层态预留 72px，--dshp-vvh 取 visualViewport.height', () => {
  const win = fakeWindow();
  const cleanup = installBottomInsetCompensation(win);
  assert.equal(win.props.get(VISUAL_HEIGHT_VAR), '956px');
  assert.equal(win.props.get(BOTTOM_INSET_VAR), IOS_BAR_ALLOWANCE);
  cleanup();
  assert.equal(win.props.has(VISUAL_HEIGHT_VAR), false, '卸载还原变量');
  assert.equal(win.props.has(BOTTOM_INSET_VAR), false, '卸载还原变量');
  assert.equal(win.vvListeners.get('resize')?.size, 0, '卸载移除监听');
});

test('issue #273：iOS 底栏展开态（innerHeight 小于 screen.height）不预留 72px', () => {
  const win = fakeWindow({ innerHeight: 796, vvHeight: 796 });
  installBottomInsetCompensation(win);
  assert.equal(win.props.get(BOTTOM_INSET_VAR), 'env(safe-area-inset-bottom, 0px)');
});

test('issue #273：standalone 主屏 WebApp 与 Android 不预留 72px，交给 env()', () => {
  const pwa = fakeWindow({ displayMode: 'standalone' });
  installBottomInsetCompensation(pwa);
  assert.equal(pwa.props.get(BOTTOM_INSET_VAR), 'env(safe-area-inset-bottom, 0px)');

  const android = fakeWindow({
    ua: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/130.0',
    platform: 'Linux x86_64',
  });
  installBottomInsetCompensation(android);
  assert.equal(android.props.get(BOTTOM_INSET_VAR), 'env(safe-area-inset-bottom, 0px)');
});

test('issue #273：visualViewport 变化时重新计算两个变量', () => {
  const win = fakeWindow();
  installBottomInsetCompensation(win);
  win.visualViewport.height = 800;
  win.innerHeight = 800;
  win.emitVv('resize');
  assert.equal(win.props.get(VISUAL_HEIGHT_VAR), '800px');
  assert.equal(win.props.get(BOTTOM_INSET_VAR), 'env(safe-area-inset-bottom, 0px)', '退出满屏态后撤销 allowance');
});

test('issue #273：样式表为 frame 提供可覆盖的底部补偿规则', async () => {
  const { MOBILE_CSS } = await import('../client/mobile/mobile.css.ts');
  assert.match(MOBILE_CSS, /\[data-mobile-nav="frame"\] \{[^}]*--dshp-vvh, 100dvh/s);
  assert.match(MOBILE_CSS, /\[data-mobile-nav="frame"\] \{[^}]*--dshp-bar, 0px/s);
});
