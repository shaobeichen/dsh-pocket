// 侧边栏「手机访问」独立入口（与设置页入口并存）。
// 用 vm 直接执行真实 client bundle，模拟 DSH 的声明式 slot 系统，验证：
//   1. 设置页 settings.section 入口保留；
//   2. 新版 DSH 的 sidebar.panellist + main keyed slot 正确注册同 id 入口与面板；
//   3. 旧版 DSH 未声明 sidebar.panellist/main 时（回调永不触发）不报错、设置入口照常；
//   4. 图标按候选名动态解析，缺失时用文字字形兜底，不返回 undefined 打崩整条 slot。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const bundle = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8');

/** 极简 React 桩：createElement 记录元素树，hook 不触发副作用。 */
function reactStub() {
  return {
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children,
    }),
    useEffect() {},
    useRef: () => ({ current: null }),
    useState: (v) => [v, () => {}],
  };
}

/**
 * 在沙箱里加载 client/client.js 并返回 apply(ctx)。
 * @param {object} primitives 模拟 @deepseek-ai/dsh-client-ui-primitives 导出。
 */
function loadApply(primitives = {}) {
  const win = {
    location: { href: 'http://127.0.0.1:3081/?dsh-layout=desktop' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: {
      load: ({ factory }) => {
        const exportsObj = factory((id) => {
          if (id === 'react') return reactStub();
          if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives;
          throw new Error(`unexpected require: ${id}`);
        });
        Object.assign(win, exportsObj);
      },
    },
  };
  const doc = {
    body: { getAttribute: () => null, setAttribute() {}, removeAttribute() {} },
    documentElement: { hasAttribute: () => false, getAttribute: () => null, setAttribute() {} },
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  const sandbox = {
    window: win,
    document: doc,
    navigator: { userAgent: 'Mozilla/5.0' },
    console,
    URL,
    CustomEvent: class CustomEvent {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(bundle, sandbox);
  return win.apply;
}

function fakeCtx() {
  const pending = [];
  const registrations = [];
  return {
    pending,
    registrations,
    connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
    locale: {
      bind: () => (key) => `T:${key}`,
      register() {},
      subscribe: () => () => {},
    },
    effect() { /* 不执行清理/监听副作用的安装 */ },
    slots: {
      inject: (name, fn) => pending.push({ name, fn }),
      register: (opts, component) => registrations.push({ opts, component }),
    },
  };
}

test('侧边栏入口与设置入口并存，id/key 对应同一 pocket 面板', () => {
  const apply = loadApply({ IconPhoneOutlineRegular: function IconPhone() {} });
  const ctx = fakeCtx();
  apply(ctx);
  // 触发所有声明感知的 slots.inject（模拟新版 DSH 已声明这些 slot）
  for (const p of ctx.pending) p.fn();

  const settings = ctx.registrations.find((r) => r.opts.name === 'settings.section');
  const panelEntry = ctx.registrations.find((r) => r.opts.name === 'sidebar.panellist');
  const mainPanel = ctx.registrations.find((r) => r.opts.name === 'main');
  assert.ok(settings, '设置页「手机访问」入口保留');
  assert.equal(settings.opts.id, 'pocket');
  assert.ok(panelEntry, '侧边栏导航行已注册');
  assert.equal(panelEntry.opts.id, 'pocket', '导航 id 与 main key 一致');
  assert.equal(panelEntry.opts.order, 20, '排在 插件(0)/自动化任务(10) 之后');
  assert.equal(panelEntry.opts.locale, 'pocket');
  assert.equal(panelEntry.opts.label(), 'T:section', '标签随 pocket 词典本地化');
  assert.ok(mainPanel, '主面板已注册');
  assert.equal(mainPanel.opts.key, 'pocket', 'main keyed slot 与导航 id 对应');
  assert.equal(mainPanel.opts.locale, 'pocket');
  assert.equal(typeof mainPanel.opts.inject().rpcCall, 'function', '面板拿到同一 RPC 通道');
});

test('旧版 DSH 未声明 sidebar.panellist/main：不注册也不报错，设置入口照常', () => {
  const apply = loadApply({});
  const ctx = fakeCtx();
  apply(ctx);
  // 旧版只声明 settings.section，其余 inject 回调永不触发
  const names = ctx.pending.map((p) => p.name);
  assert.ok(names.includes('settings.section'), '声明感知等待设置 slot');
  assert.ok(names.includes('sidebar.panellist'), '声明感知等待新版侧边栏 slot');
  assert.ok(names.includes('main'), '声明感知等待新版主面板 slot');
  ctx.pending.find((p) => p.name === 'settings.section').fn();
  assert.equal(ctx.registrations.length, 1, '仅注册设置页入口');
  assert.equal(ctx.registrations[0].opts.name, 'settings.section');
});

test('图标跨版本动态解析：有手机图标直接用、没有则文字兜底而非 undefined', () => {
  const icon = function IconPhoneOutlineRegular() {};
  for (const [primitives, expectIcon] of [
    [{ IconPhoneOutlineRegular: icon }, true],
    [{ IconPhoneOutlineMedium: icon }, true],
    [{ IconSmartphoneOutlineRegular: icon }, true],
    [{ IconMobileOutline16: icon }, true],
    [{ IconUnrelatedOutlineRegular: icon }, false],
    [{}, false],
  ]) {
    const apply = loadApply(primitives);
    const ctx = fakeCtx();
    apply(ctx);
    ctx.pending.find((p) => p.name === 'sidebar.panellist').fn();
    const IconComponent = ctx.registrations.find((r) => r.opts.name === 'sidebar.panellist').component;
    const rendered = IconComponent({ size: 16 });
    assert.ok(rendered && rendered.type, '图标组件始终返回可渲染元素，绝不返回 undefined');
    if (expectIcon) assert.equal(rendered.type, icon, '命中候选图标名');
    else assert.equal(rendered.type, 'span', '缺失时退回文字字形');
  }
});

test('侧边栏主面板单栏居中，赞助区紧凑地插在手机访问头部下方且纯展示', () => {
  const apply = loadApply({});
  const ctx = fakeCtx();
  apply(ctx);
  ctx.pending.find((p) => p.name === 'main').fn();
  const Panel = ctx.registrations.find((r) => r.opts.name === 'main').component;
  const root = Panel({ rpcCall: async () => ({}), t: (key) => `T:${key}` });
  const col = root.children[0];
  assert.equal(col.props.style.margin, '0 auto', '单栏内容在主栏水平居中');
  assert.equal(col.props.style.maxWidth, 480, '与手机访问设置卡片同宽');
  assert.equal(col.props.style.display, undefined, '不再并排右侧');
  assert.equal(col.children.length, 2, '标题 + 手机访问设置卡片，赞助区不另起独立大卡片');
  const [header, settingsTab] = col.children;
  assert.equal(header.type, 'div');
  assert.equal(settingsTab.type.name, 'PocketSettingsTab');
  const sponsor = settingsTab.props.sponsorSlot;
  assert.ok(sponsor, '赞助区通过 slot 插进设置卡片内部');
  const sponsorCard = sponsor.type(sponsor.props);
  assert.equal(sponsorCard.props.style.borderTop, '1px solid var(--dsw-alias-border-l2,#e5e7eb)', '上方加分隔线与头部隔开');
  assert.equal(sponsorCard.props.style.marginTop, 16, '与上方留出间距');
  assert.equal(sponsorCard.props.style.background, undefined, '不另起底色块，沿用卡片内区块样式');

  // 位置守卫：紧跟头部（starCta）之后、局域网访问（lanAccess）之前
  const src = readFileSync(new URL('../client/index.jsx', import.meta.url), 'utf8');
  const headEnd = src.indexOf("t('starCta')");
  const slotPos = src.indexOf('sponsorSlot ?? null');
  const lanPos = src.indexOf("t('lanAccess')");
  assert.ok(headEnd > 0 && headEnd < slotPos && slotPos < lanPos,
    '赞助区紧跟手机访问头部、位于局域网访问之前');

  const texts = [];
  const visit = (node) => {
    if (node == null) return;
    if (typeof node === 'string') { texts.push(node); return; }
    if (Array.isArray(node)) { node.forEach(visit); return; }
    assert.notEqual(node.type, 'a', '赞助区不放任何链接');
    if (typeof node.type === 'function') { visit(node.type(node.props)); return; }
    for (const [key, value] of Object.entries(node.props ?? {})) {
      assert.ok(!/^on[A-Z]/.test(key), `赞助区不放交互事件：${key}`);
      assert.notEqual(key, 'href', '赞助区不放 href');
      if (key === 'style') assert.ok(!value?.cursor || value.cursor === 'text', '赞助邮箱不做点击态');
    }
    (node.children ?? []).forEach(visit);
  };
  visit(sponsor);
  const joined = texts.join(' ');
  assert.match(joined, /shaobeichen@outlook\.com/, '只留赞助联系邮箱');
  assert.doesNotMatch(joined, /微信|WeChat|shaobeichen01/i, '不放微信号');
  assert.ok(texts.includes('T:sponsorTitle') && texts.includes('T:sponsorCta')
    && texts.includes('T:sponsorThanks'), '文案走 pocket 词典');
  assert.ok(!texts.includes('T:sponsorEmpty'), '不显示「暂无赞助商」空态文案');
});
