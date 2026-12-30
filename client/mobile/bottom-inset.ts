/**
 * issue #273：移动端底部安全区补偿。
 *
 * iOS 26 Safari 的底部悬浮栏在「满屏浮层态」下有三个反直觉行为（模拟器实测）：
 *   - innerHeight / visualViewport.height / 100dvh 全等于整屏高度，栏只是画在上面；
 *   - env(safe-area-inset-bottom) 恒为 0（inset 只对 layout viewport 之外的区域生效）；
 *   - 因此纯 CSS 无法测出遮挡量，必须给显式 allowance。
 *
 * 这里用 visualViewport.height 作为可见高度（--dshp-vvh），并只在
 * 「iOS + 浏览器标签页 + 满屏浮层态」时预留 72px（--dshp-bar）；
 * 其余情况退回 env(safe-area-inset-bottom, 0px)（主屏 standalone PWA 的
 * inset 是准的，Android 手势条也由它覆盖）。CSS 在 frame 上做
 * height: calc(var(--dshp-vvh, 100dvh) - var(--dshp-bar, 0px))，
 * 未发布变量时退化为 100dvh，零行为变化。
 */
export const VISUAL_HEIGHT_VAR = '--dshp-vvh';
export const BOTTOM_INSET_VAR = '--dshp-bar';
export const IOS_BAR_ALLOWANCE = '72px';

export function isIosWebKit(nav: Navigator = navigator): boolean {
  return /iP(hone|ad|od)/.test(nav.userAgent ?? '')
    || (nav.platform === 'MacIntel' && (nav.maxTouchPoints ?? 0) > 1);
}

export function isStandalone(win: Window = window): boolean {
  const nav = win.navigator as Navigator & { standalone?: boolean };
  return nav.standalone === true
    || win.matchMedia?.('(display-mode: standalone)')?.matches === true;
}

/** 底部栏浮层态：视口已占满整屏（底栏展开时 innerHeight 会明显小于 screen.height）。 */
export function isFullBleed(win: Window = window): boolean {
  return win.innerHeight >= (win.screen?.height || 0) - 4;
}

export function installBottomInsetCompensation(win: Window = window): () => void {
  const root = win.document?.documentElement;
  if (!root?.style) return () => {};

  const update = (): void => {
    const vv = win.visualViewport;
    const height = Math.round(vv?.height || win.innerHeight || 0);
    if (height > 0) root.style.setProperty(VISUAL_HEIGHT_VAR, `${height}px`);
    const extra = isIosWebKit(win.navigator) && !isStandalone(win) && isFullBleed(win)
      ? IOS_BAR_ALLOWANCE
      : 'env(safe-area-inset-bottom, 0px)';
    root.style.setProperty(BOTTOM_INSET_VAR, extra);
  };

  update();
  win.visualViewport?.addEventListener('resize', update);
  win.visualViewport?.addEventListener('scroll', update);
  win.addEventListener('resize', update);
  win.addEventListener('orientationchange', update);
  return () => {
    win.visualViewport?.removeEventListener('resize', update);
    win.visualViewport?.removeEventListener('scroll', update);
    win.removeEventListener('resize', update);
    win.removeEventListener('orientationchange', update);
    root.style.removeProperty(VISUAL_HEIGHT_VAR);
    root.style.removeProperty(BOTTOM_INSET_VAR);
  };
}
