// 布局模式判定（issue #74：宽屏手机/Pad 可选电脑布局）
//
// 优先级：URL 参数 (?dsh-layout=desktop|mobile|auto) > localStorage > 默认 auto。
//   - 'auto' 不写 localStorage，仅按 matchMedia 走（并清除已存的偏好）；
//   - 显式 'desktop' / 'mobile' 同步到 localStorage，下次无 URL 参数也走同样布局
//     （persistLayoutFromUrl 对无参数访问不再清除，见 issue #251）。
//
// localStorage 是按浏览器隔离的，但一次误开就会写入（issue #228：桌面浏览器
// 打开一次带 ?dsh-layout=mobile 的配对链接，宽屏页面被永久钉在移动布局）。
// 所以存过的偏好按方向区别对待：
//   - 存过 'desktop'：任何视口都生效（#74 主场景，窄屏设备也尊重显式选择）；
//   - 存过 'mobile'：只在当前视口确实是窄屏时生效——宽屏浏览器里没人会想
//     长期用移动布局，误存即忽略；真想强制走 URL 参数（每次生效，不落盘）。
//
// 纯函数，便于单测；mobile-apply.tsx 读 DOM/localStorage 喂进来。

/** @typedef {'mobile' | 'desktop'} ForcedLayout */

/** 解析输入。 */
export function resolveLayout({ urlValue, stored, narrowMatch }) {
  const url = String(urlValue ?? '').trim();
  if (url === 'desktop') return 'desktop';
  if (url === 'mobile') return 'mobile';
  // 显式 'auto'：URL 参数语义高于一切，无视已存偏好、直接按视口走。
  // （此前漏了这条分支，'auto' 会落到下面的 stored 判定——运行时碰巧正确只因
  // 调用点先用 persistLayoutFromUrl 清了 storage，但纯函数契约与注释不符。）
  if (url === 'auto') return narrowMatch ? 'mobile' : 'desktop';
  // 空 / 非法值 → 用 localStorage / matchMedia
  if (stored === 'desktop') return 'desktop';
  if (stored === 'mobile' && narrowMatch) return 'mobile';
  return narrowMatch ? 'mobile' : 'desktop';
}

/** 同步 localStorage 的副作用（在 mobileApply 入口跑一次）。返回最终存储值。 */
export function persistLayoutFromUrl(urlValue) {
  if (typeof localStorage === 'undefined') return '';
  const v = String(urlValue ?? '').trim();
  try {
    if (v === 'desktop' || v === 'mobile') localStorage.setItem('dsh-pocket.layout', v);
    else if (v === 'auto') localStorage.removeItem('dsh-pocket.layout');
    // URL 无参数（'' / 非法值）时不动作（issue #251）：此前一律 removeItem，
    // 用户带 ?dsh-layout=desktop 存下的偏好在下一次普通访问就被清掉，
    // 「下次无 URL 参数也走同样布局」的持久化从未真正生效；iOS 加主屏
    // 取 start_url 必然丢参数，书签方案也救不回来。显式 ?auto 仍然可清除。
  } catch { /* 隐私模式/无 storage → 静默 */ }
  try {
    const s = localStorage.getItem('dsh-pocket.layout');
    return s === 'desktop' || s === 'mobile' ? s : '';
  } catch {
    return '';
  }
}

/** 读 localStorage 当前的 layout 值（'desktop' | 'mobile' | ''）。 */
export function readStoredLayout() {
  if (typeof localStorage === 'undefined') return '';
  try {
    const v = localStorage.getItem('dsh-pocket.layout');
    return v === 'desktop' || v === 'mobile' ? v : '';
  } catch {
    return '';
  }
}
