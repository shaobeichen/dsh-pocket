// Small shared helpers for the optional LAN IP override.

/**
 * 上游 dsh web 的监听地址（issue #265）。
 *
 * 默认 127.0.0.1 覆盖绝大多数场景；当 dsh web 以非 loopback 地址启动时
 * （`dsh web --host 10.10.10.100`），代理必须连到同一地址，否则 ECONNREFUSED。
 * 环境变量覆盖是显式、零猜测的方案：绝不做自动探测——cookie 名按 authority
 * 哈希，猜错 host 会让每次请求都被上游判为无会话 → 303 死循环（见 MEMORY.md）。
 */
export function upstreamHost() {
  const value = String(process.env.DSH_POCKET_UPSTREAM_HOST ?? '').trim();
  return value || '127.0.0.1';
}

/** @param {unknown} value
 *  @returns {boolean} */
export function isValidIpv4(value) {
  const m = String(value ?? '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  return m !== null && m.slice(1).every((part) => {
    const n = Number(part);
    return n >= 0 && n <= 255;
  });
}
