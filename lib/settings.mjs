// dsh-pocket 设置持久化（$DSH_HOME/dsh-pocket/settings.json）
//
// 当前项：
//   - lanEnabled        局域网访问总开关（默认开启）：关闭后局域网扫码/链接直接失效（代理拒绝局域网 Host）
//   - lanAuthEnabled    局域网访问密码开关（issue #24），默认开启
//   - mobileRightbarEnabled 手机端右边栏入口（默认开启）
//   - publicPinCustom   公网密码是否用户自定义（issue #33），自定义后不自动轮换
//   - lanPinCustom      局域网密码是否用户自定义（issue #33）
//   - tunnelMode        公网隧道模式：'quick'（默认，随机 trycloudflare.com）| 'named'（Cloudflare 固定域名）| 'selfhosted'（自建服务器）
//   - selfHosted*       自建服务器访问配置（HTTPS 地址、接入密钥；只存本机）
//   - tunnelToken       Cloudflare 命名隧道 Token（issue #66，秘密；文件 0o600，RPC 不回显）
//   - tunnelHostname    命名隧道绑定的固定域名（issue #66，如 pocket.example.com）
// 默认**开启**（安全优先）：局域网扫码也要输 8 位密码；
// 用户可关闭——关闭后局域网扫码直连（仅同一网络内的设备能访问），公网不受影响（永远要密码）。

import { readFileSync, writeFileSync, mkdirSync, rmSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { isValidIpv4 } from './ip.mjs';
import { classifyHost } from './proxy.mjs';

const settingsRel = join('dsh-pocket', 'settings.json');
export function settingsPath() {
  return join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), settingsRel);
}

function readSettings() {
  try {
    const raw = JSON.parse(readFileSync(settingsPath(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { /* 无文件/损坏 → 默认 */ }
  return {};
}

function writeSettings(s) {
  try {
    mkdirSync(dirname(settingsPath()), { recursive: true });
    writeFileSync(settingsPath(), JSON.stringify(s, null, 2), { mode: 0o600 });
  } catch { /* 忽略 */ }
  return s;
}

/** 局域网访问总开关：默认开启（文件缺失/损坏都视为开启）。 */
export function lanEnabled() {
  return readSettings().lanEnabled !== false;
}

/** 设置局域网访问总开关，返回新状态（持久化）。 */
export function setLanEnabled(on) {
  const s = readSettings();
  s.lanEnabled = !!on;
  writeSettings(s);
  return s.lanEnabled;
}

/** 局域网访问密码开关：默认开启（文件缺失/损坏都视为开启）。 */
export function lanAuthEnabled() {
  return readSettings().lanAuthEnabled !== false;
}

/** 设置局域网访问密码开关，返回新状态（持久化）。 */
export function setLanAuthEnabled(on) {
  const s = readSettings();
  s.lanAuthEnabled = !!on;
  writeSettings(s);
  return s.lanAuthEnabled;
}

/** 手机端右边栏入口：默认开启，可按需关闭以保持更紧凑的标题栏。 */
export function mobileRightbarEnabled() {
  return readSettings().mobileRightbarEnabled !== false;
}

/** 设置手机端右边栏入口，返回新状态（持久化）。 */
export function setMobileRightbarEnabled(on) {
  const s = readSettings();
  s.mobileRightbarEnabled = !!on;
  writeSettings(s);
  return s.mobileRightbarEnabled;
}

/** 局域网地址手动覆盖：默认空字符串 = 自动选择。 */
export function lanIpOverride() {
  return readSettings().lanIpOverride ?? '';
}

/** 设置局域网地址覆盖；空字符串清除覆盖，恢复自动选择。非法 IPv4 抛错。 */
export function setLanIpOverride(value) {
  const ip = String(value ?? '').trim();
  if (ip && !isValidIpv4(ip)) {
    throw new Error('局域网地址必须是 IPv4 地址 | LAN address must be an IPv4 address');
  }
  const s = readSettings();
  if (ip) s.lanIpOverride = ip;
  else delete s.lanIpOverride;
  writeSettings(s);
  return ip;
}

/**
 * 网卡黑名单：settings.json 的 `blacklist` 字段，
 * 局域网地址自动选择时忽略命中的网卡/地址。用于排除 VirtualBox host-only 等虚拟网卡
 * （如 192.168.56.1 排在 WLAN 前面被选中的场景）；WiFi 重连换 IP 后自动选择跟着走，
 * 不必把 lanIpOverride 写死。默认空 = 不排除。
 */
export function lanBlacklist() {
  const v = readSettings().blacklist;
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x ?? '').trim()).filter(Boolean);
}

// ---------- 访问密码「自定义」标记（issue #33） ----------
// 用户可把公网/局域网密码设成自己固定的 8–64 位密码（英文字母大小写或数字；自定义后不再自动轮换）。
// 标记存 settings.json：publicPinCustom / lanPinCustom。
const PIN_CUSTOM_KEYS = { public: 'publicPinCustom', lan: 'lanPinCustom' };

/** 该 PIN（public | lan）是否用户自定义过（自定义后不自动轮换）。 */
export function pinCustom(which) {
  const key = PIN_CUSTOM_KEYS[which];
  if (!key) return false;
  return readSettings()[key] === true;
}

/** 设置自定义标记，返回新状态。 */
export function setPinCustom(which, on) {
  const key = PIN_CUSTOM_KEYS[which];
  if (!key) return false;
  const s = readSettings();
  s[key] = !!on;
  writeSettings(s);
  return !!on;
}

// ---------- 恢复出厂设置 ----------
// 设置出问题时的临时兜底：删掉 settings.json 即回到出厂默认（文件缺失 = 默认开启，
// 于是局域网访问开、访问密码开、手机端右边栏开、局域网地址自动、公网模式随机）。
// DSH 自身的会话、模型、插件配置都在 $DSH_HOME 的其他目录，不受影响。

/** 删除本机设置文件（不存在也算成功）；返回 true 表示已清空。 */
export function resetSettings() {
  try {
    rmSync(settingsPath(), { force: true });
    return true;
  } catch {
    return false;
  }
}

// ---------- 命名隧道配置（issue #66：固定公网域名） ----------
// 用户在 Cloudflare Zero Trust（Networks → Tunnels）创建命名隧道并复制 Tunnel Token，
// 把自己域名的 ingress Service 指向 http://127.0.0.1:<代理端口>；填到这里后，
// 开启公网改用 `cloudflared tunnel run`，公网地址固定为该域名（重启不再变化）。
// token 是长期凭据：只存本机 0o600 文件，RPC 只写不读（回显仅 tokenSet 布尔值）。

/** 隧道模式：'quick'（默认，随机地址）| 'named'（Cloudflare 固定域名）| 'selfhosted'（自建服务器）。 */
export function tunnelMode() {
  const mode = readSettings().tunnelMode;
  return mode === 'named' || mode === 'selfhosted' ? mode : 'quick';
}

/** 设置隧道模式（持久化）；非法值抛错。 */
export function setTunnelMode(mode) {
  if (mode !== 'quick' && mode !== 'named' && mode !== 'selfhosted') {
    throw new Error('隧道模式必须是 quick、named 或 selfhosted | tunnel mode must be quick, named or selfhosted');
  }
  const s = readSettings();
  if (mode === 'quick') delete s.tunnelMode;
  else s.tunnelMode = mode;
  writeSettings(s);
  return mode;
}

/** 命名隧道 Token（未配置返回空字符串）。 */
export function tunnelToken() {
  const v = readSettings().tunnelToken;
  return typeof v === 'string' ? v : '';
}

/**
 * 设置命名隧道 Token（持久化）。空字符串清除；非空要求至少 20 个
 * base64url 字符（Cloudflare Token 是长 base64 串，过短/含空白视为无效）。
 */
export function setTunnelToken(value) {
  const v = String(value ?? '').trim();
  if (v) {
    if (v.length < 20 || !/^[A-Za-z0-9+/_=-]+$/.test(v)) {
      throw new Error('Tunnel Token 格式不对（应为 Cloudflare 后台复制的完整 Token） | invalid tunnel token');
    }
  }
  const s = readSettings();
  if (v) s.tunnelToken = v;
  else delete s.tunnelToken;
  writeSettings(s);
  return v;
}

/** 命名隧道绑定的固定域名（未配置返回空字符串）。 */
export function tunnelHostname() {
  const v = readSettings().tunnelHostname;
  return typeof v === 'string' ? v : '';
}

/**
 * 设置固定域名（持久化）。接受 `https://host/path` 粘贴并归一化为裸域名；
 * 空字符串清除。要求是带点的合法公网域名（局域网主机名/裸 IP 不允许——
 * 那不该走公网密码边界之外的东西）。
 */
export function setTunnelHostname(value) {
  let v = String(value ?? '').trim().toLowerCase();
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#\s]/)[0].replace(/:\d+$/, '').replace(/\.$/, '');
  if (v) {
    const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
    const IS_IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
    if (IS_IPV4.test(v) || !v.includes('.') || !HOSTNAME_RE.test(v)) {
      throw new Error('固定域名格式不对（如 pocket.example.com） | invalid tunnel hostname');
    }
  }
  const s = readSettings();
  if (v) s.tunnelHostname = v;
  else delete s.tunnelHostname;
  writeSettings(s);
  return v;
}

// ---------- 自建服务器访问 ----------
// 只保存服务器 HTTPS 地址与接入密钥（本机 settings.json）；手机访问仍由 Pocket 的公网密码保护。
// 自建中继入口使用 HTTPS，目前支持 IPv4 和域名。

/** 归一化自建服务器 HTTPS 地址，返回 origin（无末尾斜杠）；空字符串返回 ''。 */
export function normalizeSelfHostedEndpoint(value) {
  let raw = String(value ?? '').trim();
  if (!raw) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = 'https://' + raw;
  let u;
  try { u = new URL(raw); } catch { throw new Error('服务器地址格式不对（如 https://pocket.example.com） | invalid self-hosted URL'); }
  if (u.protocol !== 'https:') throw new Error('自建服务器访问必须使用 HTTPS | self-hosted access requires HTTPS');
  if (u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== '/')) {
    throw new Error('服务器地址只填写协议、IP/域名和可选端口，不要带路径、账号或查询参数 | invalid self-hosted URL');
  }
  const host = u.hostname.toLowerCase();
  const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
  if (host.includes(':') || host.startsWith('[') || (!isValidIpv4(host) && !DOMAIN_RE.test(host))) {
    throw new Error('服务器地址仅支持 IPv4 或公网域名，且不能是 localhost / .local | use an IPv4 address or public domain');
  }
  if (u.port === '0') throw new Error('服务器端口必须在 1–65535 之间 | invalid relay port');
  if (host.endsWith('.localhost') || classifyHost(u.host) !== 'public') {
    throw new Error('自建中继必须使用公网地址 | public relay address required');
  }
  const origin = `${u.protocol}//${u.host}`;
  if (origin.length > 300) throw new Error('服务器地址过长 | self-hosted URL too long');
  return origin;
}

/**
 * 解析云服务器打印的配对链接（形如 https://IP:端口/#key=接入密钥）。
 * 功能：从一条配对链接取得 HTTPS origin 与接入密钥。
 * Args: value - 用户粘贴的完整配对链接；
 * Returns: { endpoint: 'https://IP:端口', token: '接入密钥' }。
 */
export function parseSelfHostedPairing(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('请粘贴自建服务器配对链接 | pairing link is missing');
  let url;
  try { url = new URL(raw); } catch { throw new Error('配对链接格式不对，请完整复制云服务器输出的链接 | invalid pairing link'); }
  if (url.protocol !== 'https:') throw new Error('配对链接必须使用 HTTPS | pairing link must use HTTPS');
  if (url.username || url.password || url.search || (url.pathname && url.pathname !== '/')) {
    throw new Error('配对链接格式不对，请完整复制云服务器输出的链接 | invalid pairing link');
  }
  let token = '';
  try {
    const hash = url.hash && url.hash.length > 1 ? new URLSearchParams(url.hash.slice(1)) : null;
    token = hash?.get('key') || '';
  } catch { token = ''; }
  token = token.trim();
  if (!token) throw new Error('配对链接里没有接入密钥，请完整复制云服务器输出的整串链接 | access key is missing from pairing link');
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error('配对链接中的接入密钥格式不对 | invalid access key in pairing link');
  const endpoint = normalizeSelfHostedEndpoint(url.origin);
  return { endpoint, token };
}

export function selfHostedEndpoint() {
  const v = readSettings().selfHostedEndpoint;
  return typeof v === 'string' ? v : '';
}

export function selfHostedToken() {
  const v = readSettings().selfHostedToken;
  return typeof v === 'string' ? v : '';
}

/** 校验整组自建中继配置后一次保存，失败时保留原有地址和密钥。 */
export function setSelfHostedConfig({ pairing, endpoint, relayToken } = {}) {
  const settings = readSettings();
  const parsed = String(pairing ?? '').trim() ? parseSelfHostedPairing(pairing) : null;
  const address = normalizeSelfHostedEndpoint(parsed?.endpoint ?? endpoint ?? settings.selfHostedEndpoint);
  const token = String(parsed?.token ?? relayToken ?? settings.selfHostedToken ?? '').trim();
  if (token && !/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
    throw new Error('接入密钥格式不对 | invalid relay access key');
  }
  if (endpoint !== undefined && address !== settings.selfHostedEndpoint && !parsed && !relayToken) {
    throw new Error('更换自建服务器需同时提供新配对链接或密钥 | changing relay address requires a new key');
  }
  settings.tunnelMode = 'selfhosted';
  if (address) settings.selfHostedEndpoint = address;
  else delete settings.selfHostedEndpoint;
  if (token) settings.selfHostedToken = token;
  else delete settings.selfHostedToken;
  const path = settingsPath();
  const temporary = `${path}.${randomBytes(8).toString('hex')}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temporary, JSON.stringify(settings, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } catch {
    rmSync(temporary, { force: true });
    throw new Error('无法保存自建中继配置 | failed to save relay settings');
  }
}

// ---------- 代理端口（issue #70） ----------
// 局域网代理的监听端口（默认 3081）。插件模式下唯一改法就是写 settings.json 的
// proxyPort 字段（CLI 模式可用 dsh-pocket --port）。允许范围 1-65535；
// 端口已被占用时 dsh web 启动会直接抛 EADDRINUSE（保持原行为），不必在 setter 校验。
/** 当前代理端口（0 = 用默认 3081）。 */
export function proxyPort() {
  const v = Number(readSettings().proxyPort);
  return Number.isInteger(v) && v >= 1 && v <= 65535 ? v : 0;
}

/** 设置代理端口（持久化）。空/0/非法值清除，回退默认 3081。 */
export function setProxyPort(value) {
  const n = Number(value);
  const s = readSettings();
  if (Number.isInteger(n) && n >= 1 && n <= 65535) s.proxyPort = n;
  else delete s.proxyPort;
  writeSettings(s);
  return proxyPort();
}

// ---------- cloudflared 路径（issue #45：远程 Linux 服务器下载源不可达时手动指定） ----------
// Linux 服务器在国内/部分企业网下，所有 CDN 源（GitHub / ghproxy / gh.ddlc / gh-proxy）
// 都连不上时，下载 cloudflared 二进制始终失败。允许用户在 settings.json 里**写死
// 一个已经存在 / 自己上传的 cloudflared 路径**，跳过下载。`lib/tunnel.mjs` 的
// `resolveCloudflared` 启动时会优先读 `process.env.DSH_POCKET_CLOUDFLARED`，
// 找不到再回退到 PATH 探测和下载。`lib/index.js` 在插件 apply 时把 settings
// 的这个值写入 env，确保 service 走自定义路径。
// 空字符串 = 清除，回退到默认行为（PATH 探测 + 下载）。
/** 当前 cloudflared 自定义路径（空 = 用默认）。 */
export function cloudflaredPath() {
  return readSettings().cloudflaredPath ?? '';
}

/** 设置 cloudflared 自定义路径。空字符串清除（回退到 PATH 探测 + 下载）。 */
export function setCloudflaredPath(value) {
  const v = String(value ?? '').trim();
  const s = readSettings();
  if (v) s.cloudflaredPath = v;
  else delete s.cloudflaredPath;
  writeSettings(s);
  return v;
}
