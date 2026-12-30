// dsh-pocket 代理测试（假上游，验证 Host/Origin 改写 + WebSocket 透传）

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { WebSocket, WebSocketServer } from 'ws';

import { createPocketProxy, createHandshakeTracker, hasUsableAuthCookie, upstreamPathWithLaunchToken, isSecureRequest } from '../lib/proxy.mjs';

/** 构造一个带掩码的 WS 文本帧（浏览器在握手后立即发的首帧，会进 upgrade 的 head）。 */
function maskedTextFrame(text) {
  const payload = Buffer.from(text);
  const mask = Buffer.from([1, 2, 3, 4]);
  const header = Buffer.alloc(2);
  header[0] = 0x81; // FIN + text
  header[1] = 0x80 | payload.length; // MASK + len
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, masked]);
}

/**
 * 以指定 Host 头取回响应文本。
 *
 * 必须用原始 http.request：fetch() 遵循 Fetch 规范，Host 属于 forbidden header name，
 * 会被静默丢弃，代理看到的永远是 `127.0.0.1:<port>`（→ loopback），写出来的
 * 「公网 Host」测试其实一直在测局域网分支。
 */
function requestWithHost(port, path, hostHeader, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers: { host: hostHeader, accept: 'text/html', ...extraHeaders } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function getWithHost(port, hostHeader, extraHeaders = {}) {
  return requestWithHost(port, '/', hostHeader, extraHeaders);
}

/** 假上游：记录收到的 Host/Origin，回显请求路径。 */
async function fakeUpstream() {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push({ host: req.headers.host, origin: req.headers.origin, path: req.url });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`path=${req.url}`);
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (m) => ws.send(`echo:${m}`));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, seen, server };
}

/** 假上游：对所有请求返回 403 text/plain，body 可配置（模拟 DSH Desktop 的
 *  desktop-browser-access 门禁，或任意其他 403）。 */
async function fakeUpstream403(body = 'forbidden') {
  const server = createServer((req, res) => {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, server };
}

test('issue #81: 导航请求遇上游 403 forbidden → 改写为可操作提示页（保留 403）', async () => {
  const up = await fakeUpstream403('forbidden');
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.port } });
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/`, { headers: { Accept: 'text/html' } });
    assert.equal(res.status, 403, '状态码保持 403（未授权访问未授予）');
    assert.match(res.headers.get('content-type') ?? '', /text\/html/, '提示页是 HTML');
    assert.equal(res.headers.get('x-dsh-pocket-gate'), 'desktop-browser-access', '标记门禁来源');
    const html = await res.text();
    assert.match(html, /浏览器访问/, '提示页说明需开启浏览器访问');
    assert.match(html, /compatibility/, '提示页给出 compatibility 模式配置');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('issue #81: API 请求遇上游 403 forbidden → 原样透传（不改写为提示页）', async () => {
  const up = await fakeUpstream403('forbidden');
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.port } });
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/api/events`, { headers: { Accept: 'application/json' } });
    assert.equal(res.status, 403);
    assert.match(res.headers.get('content-type') ?? '', /text\/plain/, '原样透传 text/plain');
    assert.equal(await res.text(), 'forbidden', '原样透传 body');
    assert.equal(res.headers.get('x-dsh-pocket-gate'), null, 'API 不标门禁');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('issue #81: 其他 403 文本（非 forbidden）不误判为桌面门禁', async () => {
  const up = await fakeUpstream403('denied');
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.port } });
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/`, { headers: { Accept: 'text/html' } });
    assert.equal(res.status, 403);
    assert.match(res.headers.get('content-type') ?? '', /text\/plain/, '原样透传（非提示页）');
    assert.equal(await res.text(), 'denied', '原样透传 body');
    assert.equal(res.headers.get('x-dsh-pocket-gate'), null, '不标门禁');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('HTTP：Host/Origin 被改写成 loopback 权威，响应原样返回', async () => {
  const up = await fakeUpstream();
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.port } });
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/api/hello`, {
      headers: { Host: 'my-lan-ip:3081', Origin: 'http://my-lan-ip:3081' },
    });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'path=/api/hello');
    assert.equal(up.seen[0].host, `127.0.0.1:${up.port}`, 'Host 已改写为 loopback 权威');
    assert.equal(up.seen[0].origin, `http://127.0.0.1:${up.port}`, 'Origin 已改写');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('WS 上游 socket 发 RST（ECONNRESET）不崩进程（PR #49）：error 监听兜底', async () => {
  const { createServer: createUp } = await import('node:http');
  const { createHash } = await import('node:crypto');
  const upSockets = [];
  const up = createUp((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); });
  up.on('upgrade', (req, socket) => {
    upSockets.push(socket);
    // 正常 101 握手（用标准 Sec-WebSocket-Accept 计算）
    const accept = createHash('sha1')
      .update(String(req.headers['sec-websocket-key'] ?? '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    heartbeat: false, // 排除心跳变量，专注 error 兜底
  });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/api/events.host`);
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });

    // 上游发 RST（resetAndDestroy 触发 ECONNRESET）——修复前 proxySocket 无 error 监听，
    // 未处理的 error 事件会让整个 dsh web 进程崩溃退出（uncaught exception）
    for (const s of upSockets) { try { s.resetAndDestroy?.(); } catch { s.destroy(); } }
    await new Promise((r) => setTimeout(r, 250)); // 等 RST 传播

    // 进程未崩：代理仍能服务新请求
    const res = await fetch(`http://127.0.0.1:${proxy.port}/after`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'ok', '上游 RST 后代理进程仍存活');
  } finally {
    try { await proxy.close(); } catch { /* 已关 */ }
    await new Promise((r) => up.close(r));
  }
});

test('WS 半开连接（PR #56）：客户端直接 FIN（不发 close 帧）→ 两端被销毁，连接槽不泄漏', async () => {
  const { createServer: createUp } = await import('node:http');
  const { createHash } = await import('node:crypto');
  const { connect: netConnect } = await import('node:net');
  const upSockets = [];
  const up = createUp((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); });
  up.on('upgrade', (req, socket) => {
    upSockets.push(socket);
    const accept = createHash('sha1')
      .update(String(req.headers['sec-websocket-key'] ?? '') + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    heartbeat: false,
  });
  try {
    // 客户端：net 裸连接完成 WS 握手（不用 ws 库，方便直接发 FIN 而不发 close 帧）
    const client = await new Promise((resolve, reject) => {
      const sock = netConnect(proxy.port, '127.0.0.1', () => {
        sock.write(
          'GET /api/events.host HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
        );
      });
      let buf = '';
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('握手超时')); }, 3000);
      sock.on('data', (c) => {
        buf += c.toString('latin1');
        if (buf.includes('101')) { clearTimeout(timer); resolve(sock); }
      });
      sock.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    assert.ok(upSockets.length >= 1, '上游已建立 WS 连接');

    // 浏览器直接关页：发 FIN（end），不发 WS close 帧
    const upstreamClosed = new Promise((resolve) => {
      upSockets[0].once('close', resolve);
      upSockets[0].once('error', () => resolve('error'));
    });
    client.end();
    const result = await Promise.race([upstreamClosed, new Promise((r) => setTimeout(() => r('timeout'), 2000))]);
    assert.notEqual(result, 'timeout', '客户端 FIN 后上游连接被销毁（不再 half-open 悬挂）');

    // 代理仍可服务新请求（连接槽未泄漏）
    const res = await fetch(`http://127.0.0.1:${proxy.port}/after`);
    assert.equal(res.status, 200);
  } finally {
    try { await proxy.close(); } catch { /* 已关 */ }
    await new Promise((r) => up.close(r));
  }
});

test('WebSocket upgrade：原样透传（DSH 流式通道的前提）', async () => {
  const up = await fakeUpstream();
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.port } });
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/api/events.host`, [], {
      headers: { Origin: 'http://whatever.trycloudflare.com' },
    });
    const reply = await new Promise((resolve, reject) => {
      ws.on('message', (m) => resolve(String(m)));
      ws.on('error', reject);
      ws.on('open', () => ws.send('ping'));
      setTimeout(() => reject(new Error('ws timeout')), 3000);
    });
    assert.equal(reply, 'echo:ping');
    ws.close();
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('WS 心跳（PR #41 / #238）：不注入 Ping；有入站流量保持连接，静默链路超时断开', async () => {
  const up = await fakeUpstream();
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.port },
    heartbeat: { intervalMs: 100, missLimit: 5 },
  });
  try {
    // 1) 有入站流量（浏览器 Pong / 应用消息）的连接保持可用；代理不注入 Ping 帧
    const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/api/events.host`, [], { headers: { Origin: 'http://x' } });
    let pings = 0;
    ws.on('ping', () => pings++);
    const echoed = new Promise((resolve, reject) => {
      ws.on('message', (m) => { if (String(m) === 'echo:hello') resolve('echo:hello'); });
      ws.on('error', reject);
    });
    await new Promise((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });
    const keepAlive = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send('tick'); }, 80);
    await new Promise((r) => setTimeout(r, 700)); // 7 个周期 > missLimit
    clearInterval(keepAlive);
    assert.equal(ws.readyState, WebSocket.OPEN, '有入站流量时连接不得被判死');
    assert.equal(pings, 0, '代理不得向浏览器侧注入 Ping 帧（#238）');
    // 心跳检测不影响透传
    ws.send('hello');
    assert.equal(await echoed, 'echo:hello', '透传不受心跳检测影响');
    ws.close();

    // 2) 静默链路（不发送任何数据）→ missLimit 周期后被代理主动断开触发重连
    const dead = new WebSocket(`ws://127.0.0.1:${proxy.port}/api/events.host`, [], { headers: { Origin: 'http://x' } });
    const closed = await new Promise((resolve) => {
      dead.on('close', (code) => resolve(code));
      setTimeout(() => resolve('timeout'), 2000);
    });
    assert.notEqual(closed, 'timeout', '静默链路被代理断开（触发浏览器端重连）');
    assert.equal(closed, 1006, 'close code 1006（异常关闭 → dsh-client-connection 重连）');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('上游未启动：返回 502 且给出提示', async () => {
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: 1 } });
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/`);
    assert.equal(res.status, 502);
    assert.match(await res.text(), /无法连接上游 dsh web/);
  } finally {
    await proxy.close();
  }
});

test('WS 首帧（握手后立即发出，进 upgrade head）必须送达上游——回归：connection lost 根因', async () => {
  const up = await fakeUpstream();
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.port } });
  try {
    const received = await new Promise((resolve, reject) => {
      const sock = connect(proxy.port, '127.0.0.1', () => {
        sock.write(
          `GET /api/events.host HTTP/1.1\r\n` +
          `Host: whatever:3081\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` + // 规范 16 字节 key
          `Sec-WebSocket-Version: 13\r\n\r\n`,
        );
        // 不等 101，立即发出首帧（浏览器就是这么干的）
        sock.write(maskedTextFrame('hello-head'));
      });
      let buf = '';
      const timer = setTimeout(() => reject(new Error('timeout waiting for echo')), 4000);
      sock.on('data', (chunk) => {
        buf += chunk.toString('latin1');
        // 上游把帧回显成 echo:hello-head（文本帧 payload 直接可读）
        if (buf.includes('hello-head')) {
          clearTimeout(timer);
          sock.destroy();
          resolve(true);
        }
      });
      sock.on('error', reject);
    });
    assert.equal(received, true, '上游必须收到握手后立即发出的首帧');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('HTML 注入：非安全上下文 polyfill 只注入 HTML 文档，不碰 JS/CSS', async () => {
  // 假上游：HTML 文档 + JS 资源
  const up = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><head><title>x</title></head><body>app</body>');
    } else {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end('console.log("asset");');
    }
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.address().port } });
  try {
    const html = await (await fetch(`http://127.0.0.1:${proxy.port}/`)).text();
    assert.ok(html.includes('randomUUID'), 'HTML 注入 polyfill');
    assert.ok(html.indexOf('randomUUID') < html.indexOf('</head>'), '注入在 head 内、app 脚本之前');
    const js = await (await fetch(`http://127.0.0.1:${proxy.port}/app.js`)).text();
    assert.ok(!js.includes('randomUUID'), 'JS 资源不注入');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('会话指纹已移除（2.10.0）：页面与登录页不再注入指纹/access 标记（issue #82/#83 后续）', async () => {
  // 2.9.0 引入会话指纹防钓鱼、2.9.1 限制为仅公网生效；2.10.0 整体移除——
  // 钓鱼站不经本代理、跑不到我们的校验代码，自动拦截层是死代码；人工比对不现实。
  // 真正的防线仍是：公网强制密码（fail closed）+ PIN 每次开启轮换 + 登录限速 + 链接勿收藏提示。
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><head><title>x</title></head><body>app</body>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const TOKEN = 'ABCDE123';
  const SK = 'session-key';
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.address().port },
    auth: { getToken: () => TOKEN, isProtected: () => true, sessionKey: SK },
  });
  try {
    const pub = (await getWithHost(proxy.port, 'abc.trycloudflare.com')).body;
    assert.ok(pub.includes('此公网地址'), '公网登录页正常');
    assert.ok(!pub.includes('dsh-pocket-session'), '不再注入会话指纹 meta');
    assert.ok(!pub.includes('dsh-pocket-access'), '不再注入访问类型标记');
    assert.ok(!pub.includes('会话指纹'), '登录页不再展示指纹');

    const lan = (await getWithHost(proxy.port, '192.168.1.100:3081')).body;
    assert.ok(lan.includes('此局域网地址'), '局域网登录页提示为局域网文案');
    assert.ok(!lan.includes('dsh-pocket-session'), '局域网也不含指纹 meta');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('压缩 HTML（gzip）不注入 polyfill——防止损坏压缩流', async () => {
  const zlib = await import('node:zlib');
  const http = await import('node:http');
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' });
    res.end(zlib.gzipSync('<!doctype html><head></head><body>compressed-page</body>'));
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.address().port } });
  try {
    // 用原始 http.request（不带 accept-encoding，避免 undici 自动解压）拿真实字节
    const raw = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/', headers: { accept: 'text/html' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(raw.headers['content-encoding'], 'gzip', '压缩头原样透传');
    assert.ok(raw.body[0] === 0x1f && raw.body[1] === 0x8b, '原始字节仍是 gzip（未做文本注入）');
    assert.ok(!raw.body.toString('utf8').includes('randomUUID'), '压缩流未被注入破坏');
    assert.ok(zlib.gunzipSync(raw.body).toString('utf8').includes('compressed-page'), '解压后内容完整');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('活动 WS 连接存在时 close 不挂起（closeAllConnections）', async () => {
  const up = await fakeUpstream();
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.port } });
  const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/api/events.host`);
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  try {
    // 保持 WS 连接打开直接 close 代理——必须在 3s 内完成（server.close 本身会等连接，会挂）
    await Promise.race([
      proxy.close(),
      new Promise((_, rej) => setTimeout(() => rej(new Error('proxy.close hung on active WS')), 3000)),
    ]);
  } finally {
    ws.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('WS upgrade 遇非 101 响应：客户端拿到状态行，不悬挂', async () => {
  const up = createServer((req, res) => {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('forbidden');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.address().port } });
  try {
    const got403 = await new Promise((resolve, reject) => {
      const sock = connect(proxy.port, '127.0.0.1', () => {
        sock.write(
          `GET /api/events.host HTTP/1.1\r\nHost: x:3081\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        );
      });
      let buf = '';
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('hang: upgrade 客户端没收到任何字节')); }, 3000);
      sock.on('data', (c) => {
        buf += c.toString('latin1');
        if (buf.includes('403')) {
          clearTimeout(timer);
          sock.destroy();
          resolve(true);
        }
      });
      sock.on('error', reject);
    });
    assert.equal(got403, true, '客户端收到 403 状态行而不是永久挂起');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('issue #76 回归：插件不再注入 dsh-desktop-* 标记（否则桌面端 2.0.3 会报「打开恢复模式」/403）', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  // lib/index.js 组装 injectHtml 的地方不能再出现 desktopEnvPatchScript
  assert.ok(!/desktopEnvPatchScript\s*\(/.test(src), 'index.js 已不再注入桌面参数补丁');
  // 注入内容本身也不允许带 dsh-desktop- 前缀的标记
  const { DEFAULT_INJECT, advancedNoticeScript, desktopEnvPatchScript } = await import('../lib/proxy.mjs');
  const injected = DEFAULT_INJECT + advancedNoticeScript();
  assert.ok(!injected.includes('dsh-desktop-'), '默认注入内容不含桌面标记');
  assert.ok(desktopEnvPatchScript('win32').includes('dsh-desktop-mode'), '废弃的补丁函数本身仍保留（仅供旧版兼容）');
});

test('desktopEnvPatchScript：注入 dsh-desktop-mode/platform 参数补丁（issue #3/#4，已废弃见 issue #76）', async () => {
  const { desktopEnvPatchScript, DEFAULT_INJECT } = await import('../lib/proxy.mjs');
  const patch = desktopEnvPatchScript('darwin');
  assert.ok(patch.includes("dsh-desktop-mode"), '补 mode 参数');
  assert.ok(patch.includes("'compatibility'"), '用最轻的 compatibility 模式（不套桌面布局）');
  assert.ok(patch.includes("dsh-desktop-platform"), '补 platform 参数');
  assert.ok(patch.includes("'darwin'"), '平台来自宿主');
  assert.ok(patch.includes('history.replaceState'), '无跳转 replaceState');
  assert.ok(DEFAULT_INJECT.includes('randomUUID'), '默认 polyfill 保留');
  // 非法平台回退 linux
  const fallback = desktopEnvPatchScript('weirdos');
  assert.ok(fallback.includes("'linux'"), '非法平台回退 linux');
});

test('压缩：大 JSON 响应流式 gzip（客户端解压内容一致）；SSE 与已压缩不重复压', async () => {
  const zlib = await import('node:zlib');
  const big = JSON.stringify({ items: Array.from({ length: 20000 }, (_, i) => ({ id: i, text: 'x'.repeat(50) })) });
  const up = createServer((req, res) => {
    if (req.url === '/api/session.history') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(big);
    } else if (req.url === '/api/events.host') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: hello\n\n');
    } else if (req.url === '/precompressed') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.end(zlib.gzipSync(big));
    } else {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('plain');
    }
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.address().port } });
  try {
    // 1) 大 JSON + Accept-Encoding: gzip → 被压缩且内容一致（用原始 http 请求，
    //    避免 undici 自动解压干扰对 gzip 字节的断言）
    const http = await import('node:http');
    const raw1 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/api/session.history', headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(raw1.headers['content-encoding'], 'gzip', '响应被 gzip');
    assert.ok(raw1.body[0] === 0x1f && raw1.body[1] === 0x8b, 'gzip 魔数');
    assert.equal(zlib.gunzipSync(raw1.body).toString('utf8'), big, '解压后内容一致');

    // 2) SSE 不压缩
    const r2 = await fetch(`http://127.0.0.1:${proxy.port}/api/events.host`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(r2.headers.get('content-encoding'), null, 'SSE 原样透传');
    assert.ok((await r2.text()).includes('data: hello'), 'SSE 内容完整');

    // 3) 上游已压缩 → 不重复压（原始请求避免 undici 自动解压）
    const raw3 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/precompressed', headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(raw3.headers['content-encoding'], 'gzip', '已压缩不重复压');
    assert.equal(zlib.gunzipSync(raw3.body).toString('utf8'), big, '上游 gzip 内容一致');

    // 4) 无 Accept-Encoding → 不压缩（原始请求，undici fetch 会自动加 gzip）
    const raw4 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/api/session.history' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(raw4.headers['content-encoding'], undefined, '无 Accept-Encoding 不压缩');
    assert.equal(raw4.body.toString('utf8'), big, '明文透传');

    // 5) Accept-Encoding: gzip, br → 优先 brotli（quality 6），可解压且内容一致
    const raw5 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/api/session.history', headers: { 'Accept-Encoding': 'gzip, br' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(raw5.headers['content-encoding'], 'br', 'br 优先于 gzip');
    assert.ok(!(raw5.body[0] === 0x1f && raw5.body[1] === 0x8b), '不是 gzip 字节');
    assert.equal(zlib.brotliDecompressSync(raw5.body).toString('utf8'), big, 'brotli 解压后内容一致');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('访问令牌认证（issue #13）：公网需登录、cookie 放行、局域网免密码、WS 校验', async () => {
  // fetch 不能设置 Host 头（forbidden header）→ 全部用原始 http.request
  const http = await import('node:http');
  const TOKEN = '12345678';
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>dsh</body></html>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    auth: {
      getToken: () => TOKEN,
      getCredentialKind: (host) => String(host).includes('trycloudflare') ? 'ephemeral' : 'persistent',
      isProtected: () => true,
    },
  });
  const raw = (headers, method = 'GET', body, path = '/') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
  const publicH = { Host: 'abc.trycloudflare.com', Accept: 'text/html' };
  const lanH = { Host: '192.168.1.50:3081', Accept: 'text/html' };

  // 1) 公网无 cookie → 登录页
  const r1 = await raw(publicH);
  assert.equal(r1.status, 200);
  assert.ok(r1.body.includes('访问密码'), '返回登录页');
  assert.match(r1.body, /minlength="6" maxlength="64"/, '登录页允许 CLI 6 位与插件 8–64 位 PIN');
  assert.match(r1.body, /id="current-password"[^>]+autocomplete="off"/, '短期轮换 PIN 不请求密码管理器保存');
  assert.doesNotMatch(r1.body, /autocomplete="username"/, '短期轮换 PIN 不伪装成可保存的完整登录项');
  assert.match(r1.body, /for="current-password"/, '登录页为密码输入框提供关联 label');
  assert.match(r1.body, /type="button"[^>]+aria-controls="current-password"/, '显示密码按钮不会误提交表单且具备可访问语义');
  assert.match(r1.body, /id="eye-icon"[^>]+aria-hidden="true"/, '显示密码按钮使用装饰性眼睛图标');
  assert.match(r1.body, /id="eye-slash"/, '密码默认隐藏时眼睛带斜线');
  assert.match(r1.body, /eyeSlash\.classList\.toggle\('is-hidden',show\)/, '切换时用 SVG 支持的 classList 改变斜线状态');
  assert.match(r1.body, /padding:10px 50px;font-size:18px;line-height:24px;letter-spacing:6px;text-align:center;caret-color:/, '保留社区 PIN 字距与居中风格，同时为眼睛图标对称留位');
  assert.match(r1.body, /setSelectionRange\(start,end\)/, '显示与隐藏切换时保留光标选区');
  assert.match(r1.body, /pointerdown[^\n]+preventDefault/, '指针切换显示状态时不抢走输入框焦点');

  // 2) 公网 API 无 cookie → 401（非 HTML 路径）
  const r2 = await raw({ ...publicH, Accept: 'application/json' }, 'GET', undefined, '/api/hello');
  assert.equal(r2.status, 401, 'API 未认证 401');

  // 3) 错误密码 → 登录页带错误提示
  const r3 = await raw({ ...publicH, 'Content-Type': 'application/x-www-form-urlencoded' }, 'POST', 'token=00000000', '/pocket-login');
  assert.ok(r3.body.includes('密码错误'), '错误密码提示');

  // 4) 正确密码 → Set-Cookie + 302
  const r4 = await raw({ ...publicH, 'Content-Type': 'application/x-www-form-urlencoded' }, 'POST', 'token=' + TOKEN, '/pocket-login');
  assert.equal(r4.status, 302, '正确密码重定向');
  const sc = (r4.headers['set-cookie'] || []).join(';');
  assert.ok(sc.includes('dsh_pocket_token=' + TOKEN), '种 HttpOnly cookie');
  assert.ok(sc.includes('HttpOnly'), 'HttpOnly');

  // 5) 带 cookie → 放行
  const r5 = await raw({ Host: 'abc.trycloudflare.com', Accept: 'application/json', Cookie: 'dsh_pocket_token=' + TOKEN });
  assert.equal(r5.status, 200, '带 cookie 放行');
  assert.ok(r5.body.includes('dsh'), '内容正常');

  // 6) 局域网 Host → 也要密码（issue #18：局域网统一密码保护）
  const r6 = await raw(lanH);
  assert.equal(r6.status, 200);
  assert.ok(r6.body.includes('访问密码'), '局域网也需要密码（登录页）');
  assert.match(r6.body, /id="current-password"[^>]+autocomplete="current-password"/, '长期有效的 LAN PIN 允许密码管理器填充');
  assert.match(r6.body, /id="pocket-username"[^>]+autocomplete="username"[^>]+value="dsh-pocket"/, '固定 PIN 提供稳定的隐式账号供密码管理器关联');
  // 局域网带 cookie → 放行
  const r6b = await raw({ ...lanH, Cookie: 'dsh_pocket_token=' + TOKEN });
  assert.equal(r6b.status, 200, '局域网带 cookie 放行');

  // 7) WS：未认证 → 拒绝
  const wsOk = await new Promise((resolve) => {
    const sock = connect(proxy.port, '127.0.0.1', () => {
      sock.write(
        'GET /api/events.host HTTP/1.1\r\nHost: abc.trycloudflare.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); resolve('timeout'); }, 2000);
    sock.on('data', (c) => {
      buf += c.toString('latin1');
      if (buf.includes('101') || buf.includes('401')) { clearTimeout(timer); sock.destroy(); resolve(buf.includes('101') ? 'ok' : 'denied'); }
    });
    sock.on('error', () => { clearTimeout(timer); resolve('denied'); });
  });
  assert.equal(wsOk, 'denied', 'WS 未认证被拒');

  await proxy.close();
  await new Promise((r) => up.close(r));
});

test('会话保持（issue #33）：登录 cookie 绑定进程 sessionKey，持久 30 天；重启后旧 cookie 失效需重新输入', async () => {
  const http = await import('node:http');
  const { createHash } = await import('node:crypto');
  const TOKEN = '12345678';
  const SK1 = 'session-key-one';
  const SK2 = 'session-key-two';
  const cookieOf = (pin, sk) => createHash('sha256').update(`${pin}:${sk}`).digest('hex');
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>dsh</body></html>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    auth: { getToken: () => TOKEN, isProtected: () => true, sessionKey: SK1 },
  });
  const makeRaw = (p) => (headers, method = 'GET', body, path = '/') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: p, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
  try {
    const raw = makeRaw(proxy.port);
    // 1) 登录 → cookie 派生绑定 sessionKey，且带 Max-Age（持久 30 天）
    const r1 = await raw({ Host: 'abc.trycloudflare.com', 'Content-Type': 'application/x-www-form-urlencoded' }, 'POST', 'token=' + TOKEN, '/pocket-login');
    assert.equal(r1.status, 302, '登录成功');
    const sc = (r1.headers['set-cookie'] || []).join(';');
    assert.ok(sc.includes('dsh_pocket_token=' + cookieOf(TOKEN, SK1)), 'cookie 绑定 sessionKey 派生');
    assert.ok(sc.includes('Max-Age=2592000'), '持久 cookie（30 天）');
    assert.ok(sc.includes('HttpOnly'), 'HttpOnly');

    // 2) 带派生 cookie → 放行
    const r2 = await raw({ Host: 'abc.trycloudflare.com', Accept: 'application/json', Cookie: 'dsh_pocket_token=' + cookieOf(TOKEN, SK1) }, 'GET', undefined, '/api/hello');
    assert.equal(r2.status, 200, '正确 cookie 放行');

    // 3) 旧格式 cookie（= PIN 本身）不再放行（升级后旧登录失效，需重新输入）
    const r3 = await raw({ Host: 'abc.trycloudflare.com', Accept: 'application/json', Cookie: 'dsh_pocket_token=' + TOKEN }, 'GET', undefined, '/api/hello');
    assert.equal(r3.status, 401, '裸 PIN cookie 已失效');

    // 4) 模拟 dsh web 重启（新 sessionKey）→ 旧 cookie 失效，需重新登录；新会话 cookie 放行
    await proxy.close();
    const proxy2 = await createPocketProxy({
      port: 0, host: '127.0.0.1',
      upstream: { host: '127.0.0.1', port: up.address().port },
      auth: { getToken: () => TOKEN, isProtected: () => true, sessionKey: SK2 },
    });
    try {
      const raw2 = makeRaw(proxy2.port);
      const r4 = await raw2({ Host: 'abc.trycloudflare.com', Accept: 'application/json', Cookie: 'dsh_pocket_token=' + cookieOf(TOKEN, SK1) }, 'GET', undefined, '/api/hello');
      assert.equal(r4.status, 401, '重启后旧 cookie 失效（需重新输入）');
      const r5 = await raw2({ Host: 'abc.trycloudflare.com', Accept: 'application/json', Cookie: 'dsh_pocket_token=' + cookieOf(TOKEN, SK2) }, 'GET', undefined, '/api/hello');
      assert.equal(r5.status, 200, '新会话 cookie 放行');
    } finally {
      await proxy2.close();
    }
  } finally {
    await proxy.close().catch(() => {});
    await new Promise((r) => up.close(r));
  }
});

test('访问令牌按 Host 区分（issue #24）：局域网开关关闭 → 免密直连；公网始终要密码', async () => {
  const http = await import('node:http');
  const TOKEN = '12345678';
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>dsh</body></html>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  // 模拟 lanAuthEnabled=false 时的 isProtected：公网永远保护，局域网不保护
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    auth: { getToken: () => TOKEN, isProtected: (host) => /trycloudflare\.com$/i.test(String(host ?? '')) },
  });
  const raw = (headers) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    // 1) 局域网（非公网域名）无 cookie → 直接放行（免密直连）
    const lan = await raw({ Host: '192.168.1.50:3081', Accept: 'text/html' });
    assert.equal(lan.status, 200);
    assert.ok(lan.body.includes('<html>'), '局域网内容直达，无登录页');

    // 2) 公网域名无 cookie → 仍要登录页（公网不受开关影响）
    const pub = await raw({ Host: 'abc.trycloudflare.com', Accept: 'text/html' });
    assert.equal(pub.status, 200);
    assert.ok(pub.body.includes('访问密码'), '公网仍返回登录页');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('局域网访问总开关：关闭后拦截局域网 Host（403 提示页），loopback 与公网放行', async () => {
  const http = await import('node:http');
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>dsh</body></html>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));

  let lanOn = true;
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    lanAccessEnabled: () => lanOn,
  });
  const raw = (host, accept = 'text/html', path = '/') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path, headers: { Host: host, Accept: accept } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });

  try {
    // 1) 开启：局域网 Host 正常放行
    const on = await raw('192.168.1.50:3081');
    assert.equal(on.status, 200, '开启时局域网放行');
    assert.ok(on.body.includes('dsh'), '内容正常');

    // 2) 关闭：局域网 Host 被拦截（浏览器导航 → 403 提示页）
    lanOn = false;
    const off = await raw('192.168.1.50:3081');
    assert.equal(off.status, 403, '关闭时局域网拒绝');
    assert.ok(off.body.includes('局域网访问已关闭'), '返回提示页');

    // 3) 关闭：局域网 API 路径 → 403 JSON
    const offApi = await raw('192.168.1.50:3081', 'application/json', '/api/hello');
    assert.equal(offApi.status, 403, 'API 返回 403');
    assert.equal(offApi.body, '{"error":"lan-disabled"}', 'JSON 错误体');

    // 4) 关闭：loopback 与公网（trycloudflare）不受影响
    const loop = await raw('127.0.0.1:3081');
    assert.equal(loop.status, 200, 'loopback 放行');
    const pub = await raw('abc.trycloudflare.com');
    assert.equal(pub.status, 200, '公网放行');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('off 模式公网访问开关（issue #268）：关闭后拦截公网 Host（403 提示页/JSON），loopback 与局域网不受影响', async () => {
  const http = await import('node:http');
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>dsh</body></html>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));

  let pubOn = true;
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    publicAccessEnabled: () => pubOn,
  });
  const raw = (host, accept = 'text/html', path = '/') => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path, headers: { Host: host, Accept: accept } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });

  try {
    // 1) 开启：公网 Host 正常放行
    const on = await raw('abc.trycloudflare.com');
    assert.equal(on.status, 200, '开启时公网放行');

    // 2) 关闭：公网 Host 被拦截（浏览器导航 → 403 提示页）
    pubOn = false;
    const off = await raw('abc.trycloudflare.com');
    assert.equal(off.status, 403, '关闭时公网拒绝');
    assert.ok(off.body.includes('公网访问已关闭'), '返回提示页');

    // 3) 关闭：公网 API 路径 → 403 JSON
    const offApi = await raw('abc.trycloudflare.com', 'application/json', '/api/hello');
    assert.equal(offApi.status, 403, 'API 返回 403');
    assert.equal(offApi.body, '{"error":"public-disabled"}', 'JSON 错误体');

    // 4) 关闭：loopback 与局域网不受影响
    const loop = await raw('127.0.0.1:3081');
    assert.equal(loop.status, 200, 'loopback 放行');
    const lan = await raw('192.168.1.50:3081');
    assert.equal(lan.status, 200, '局域网放行');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('登录速率限制（issue #40 改进版 A）：单 IP 失败达阈值锁、429 + 提示；cf-connecting-ip 独立计数；成功清空；全局锁', async () => {
  const http = await import('node:http');
  const TOKEN = '12345678';
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>dsh</body></html>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const makeProxy = (rateLimit) => createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    auth: { getToken: () => TOKEN, isProtected: () => true },
    rateLimit,
  });
  const makeLogin = (p) => (ip, pin) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: p, method: 'POST', path: '/pocket-login',
      headers: { Host: 'abc.trycloudflare.com', 'Content-Type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': ip },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.write('token=' + pin);
    req.end();
  });

  // --- 实例 1：单 IP 锁（3 次/5 秒），全局阈值拉高避免干扰 ---
  const proxy = await makeProxy({ windowMs: 60_000, maxFailures: 3, lockMs: 5_000, globalMaxFailures: 100, globalLockMs: 3_000 });
  const login = makeLogin(proxy.port);
  try {
    // 1) IP-A 连续失败 3 次 → 锁定：第 4 次 429 + retry-after + 锁定文案
    for (let i = 0; i < 3; i++) {
      const r = await login('10.0.0.1', '00000000');
      assert.equal(r.status, 200, `第 ${i + 1} 次失败返回登录页`);
      assert.ok(r.body.includes('密码错误'), '错误提示');
    }
    const r4 = await login('10.0.0.1', '00000000');
    assert.equal(r4.status, 429, '超过阈值被锁 429');
    assert.ok(String(r4.headers['retry-after'] ?? '').length > 0, '带 retry-after');
    assert.ok(r4.body.includes('尝试次数过多'), '锁定提示文案');

    // 2) 不同 cf-connecting-ip 独立计数：IP-B 不受 IP-A 锁影响，可正常尝试
    const rb1 = await login('10.0.0.2', '00000000');
    assert.equal(rb1.status, 200, 'IP-B 未被连坐');

    // 3) 成功登录清空该 IP 计数：IP-C 失败 2 次 → 正确密码成功 → 再失败 3 次才锁
    await login('10.0.0.3', '00000000');
    await login('10.0.0.3', '00000000');
    const rcOk = await login('10.0.0.3', TOKEN);
    assert.equal(rcOk.status, 302, '正确密码登录成功');
    for (let i = 0; i < 2; i++) {
      const r = await login('10.0.0.3', '00000000');
      assert.equal(r.status, 200, '清空后重新计数（前 2 次失败不锁）');
    }
    const rc3 = await login('10.0.0.3', '00000000');
    assert.equal(rc3.status, 200, '第 3 次失败触发锁（本次响应仍为错误提示）');
    const rc4 = await login('10.0.0.3', '00000000');
    assert.equal(rc4.status, 429, '清空后累计 3 次失败，下次请求被锁');
  } finally {
    await proxy.close();
  }

  // --- 实例 2：全局锁（3 次/3 秒）——分布式扫描（换 IP）也会被全局阈值拦下 ---
  const proxy2 = await makeProxy({ windowMs: 60_000, maxFailures: 99, lockMs: 5_000, globalMaxFailures: 3, globalLockMs: 3_000 });
  const login2 = makeLogin(proxy2.port);
  try {
    for (let i = 0; i < 2; i++) {
      const r = await login2(`10.1.0.${i + 1}`, '00000000');
      assert.equal(r.status, 200, `全局第 ${i + 1} 次失败正常`);
    }
    const r3 = await login2('10.1.0.99', '00000000'); // 第 3 个不同 IP → 触发全局锁（本次响应仍为错误提示）
    assert.equal(r3.status, 200, '全局第 3 次失败触发锁');
    const r4 = await login2('10.1.0.100', '00000000'); // 新 IP → 被全局锁拦下
    assert.equal(r4.status, 429, '新 IP 也被全局锁拦截（防换 IP 绕过）');
    assert.ok(r4.body.includes('尝试次数过多'), '全局锁提示');
  } finally {
    await proxy2.close();
    await new Promise((r) => up.close(r));
  }
});

test('并发登录请求在读取 body 后重新检查限速，不能批量穿透失败阈值', async () => {
  const up = createServer((_req, res) => res.end('ok'));
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0,
    host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    auth: { getToken: () => '87654321', isProtected: () => true, sessionKey: 'test-session-key' },
    rateLimit: { windowMs: 60_000, maxFailures: 3, lockMs: 60_000, globalMaxFailures: 3, globalLockMs: 60_000 },
  });
  try {
    const pending = Array.from({ length: 20 }, (_, index) => {
      let submit;
      const response = new Promise((resolve, reject) => {
        const body = `token=${String(index).padStart(8, '0')}`;
        const req = httpRequest({
          host: '127.0.0.1',
          port: proxy.port,
          path: '/pocket-login',
          method: 'POST',
          headers: {
            host: 'abc.trycloudflare.com',
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': Buffer.byteLength(body),
            'cf-connecting-ip': '10.2.0.1',
          },
        }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode));
        });
        req.on('error', reject);
        req.flushHeaders();
        submit = () => req.end(body);
      });
      return { response, submit: () => submit() };
    });

    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const request of pending) request.submit();
    const statuses = await Promise.all(pending.map((request) => request.response));

    assert.equal(statuses.filter((status) => status === 200).length, 3, '只有阈值内的请求执行密码比较');
    assert.equal(statuses.filter((status) => status === 429).length, 17, '其余并发请求在比较前被锁定');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('issue #90：?token= 与 WS 的密码尝试同样计入限速（堵掉可绕开登录限速的无限穷举通道）', async () => {
  const TOKEN = '12345678';
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>dsh</body></html>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    auth: { getToken: () => TOKEN, isProtected: () => true, sessionKey: 'k' },
    rateLimit: { windowMs: 60_000, maxFailures: 3, lockMs: 5_000, globalMaxFailures: 100, globalLockMs: 3_000 },
  });

  /** 以 ?token= 猜一次密码（模拟扫码/分享链接直达的那条通道）。 */
  const guess = (ip, pin, path = null) => new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port: proxy.port, method: 'GET',
      path: path ?? `/?token=${pin}`,
      headers: { Host: 'abc.trycloudflare.com', 'cf-connecting-ip': ip },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });

  /** 发起一次 WS upgrade，返回状态行。 */
  const wsGuess = (ip, pin) => new Promise((resolve, reject) => {
    const sock = connect(proxy.port, '127.0.0.1', () => {
      sock.write(
        `GET /api/events.mux?token=${pin} HTTP/1.1\r\nHost: abc.trycloudflare.com\r\n`
        + `cf-connecting-ip: ${ip}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
        + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
      );
    });
    let buf = '';
    sock.on('data', (c) => { buf += c.toString('utf8'); });
    sock.on('close', () => resolve(buf.split('\r\n')[0] ?? ''));
    sock.on('error', reject);
    setTimeout(() => sock.destroy(), 500);
  });

  try {
    // 1) 无凭据的普通访问不算密码尝试——否则正常用户第一次打开就会把自己锁死
    for (let i = 0; i < 6; i++) {
      const r = await guess('10.9.0.1', '', '/');
      assert.equal(r.status, 200, '未带凭据只是看到登录页');
      assert.ok(!r.body.includes('尝试次数过多'), `第 ${i + 1} 次无凭据访问不应计入失败`);
    }

    // 2) ?token= 猜错要计数：3 次后锁定（此前这条通道完全不计数，可全速穷举）
    for (let i = 0; i < 3; i++) {
      const r = await guess('10.9.0.2', '00000000');
      assert.equal(r.status, 200, `第 ${i + 1} 次猜错返回登录页`);
    }
    const locked = await guess('10.9.0.2', '00000000');
    assert.ok(locked.body.includes('尝试次数过多'), '?token= 猜错达阈值后被锁');

    // 3) 锁定期内即使给对了密码也不放行——否则锁定窗口本身就是免费穷举窗口
    const lockedButRight = await guess('10.9.0.2', TOKEN);
    assert.ok(lockedButRight.body.includes('尝试次数过多'), '锁定期内不再比对密码');
    assert.ok(
      !(lockedButRight.headers['set-cookie'] ?? []).toString().includes('dsh_pocket_token'),
      '锁定期内不得种认证 cookie',
    );

    // 4) 非 HTML 请求（API 子资源）在锁定期给 429 + retry-after，便于客户端退避
    const apiLocked = await guess('10.9.0.2', '00000000', `/api/x?token=00000000`);
    assert.equal(apiLocked.status, 429, '锁定期 API 请求 429');
    assert.ok(String(apiLocked.headers['retry-after'] ?? '').length > 0, '带 retry-after');

    // 5) 正确的 ?token= 直达要清空计数（分享链接的正常用法不应逐步累积到锁定）
    await guess('10.9.0.3', '00000000');
    await guess('10.9.0.3', '00000000');
    const ok = await guess('10.9.0.3', TOKEN);
    assert.ok(
      (ok.headers['set-cookie'] ?? []).toString().includes('dsh_pocket_token'),
      '正确 ?token= 放行并种 cookie',
    );
    // 清空的证据：又要重新累计 3 次才锁（前 2 次仍是普通错误提示）
    for (let i = 0; i < 2; i++) {
      const r = await guess('10.9.0.3', '00000000');
      assert.ok(!r.body.includes('尝试次数过多'), `成功后计数已清空，第 ${i + 1} 次失败不锁`);
    }
    const relocked = await guess('10.9.0.3', '00000000');
    assert.ok(relocked.body.includes('尝试次数过多'), '重新累计到阈值才锁');

    // 6) WS 通道的 token 猜测同样计数（否则换到 WS 上继续无限穷举）
    for (let i = 0; i < 3; i++) {
      const line = await wsGuess('10.9.0.4', '00000000');
      assert.ok(line.includes('401'), `WS 第 ${i + 1} 次猜错 401`);
    }
    const wsLocked = await wsGuess('10.9.0.4', '00000000');
    assert.ok(wsLocked.includes('429'), 'WS 猜错达阈值后被锁 429');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('issue #90：Host 头不可再伪造成本机——用 TCP 源地址给声明设下限（只收紧不放松）', async () => {
  const { policyHost, classifySource } = await import('../lib/proxy.mjs');
  const reqFrom = (addr) => ({ socket: { remoteAddress: addr } });

  // --- 源地址分类：认不出的形态一律按公网兜底（fail closed） ---
  assert.equal(classifySource('127.0.0.1'), 'loopback');
  assert.equal(classifySource('::1'), 'loopback');
  assert.equal(classifySource('::ffff:127.0.0.1'), 'loopback', 'IPv4-mapped IPv6 要先归一化');
  assert.equal(classifySource('192.168.1.9'), 'lan');
  assert.equal(classifySource('::ffff:192.168.1.9'), 'lan');
  assert.equal(classifySource('100.101.1.2'), 'lan', 'CGNAT/Tailscale 段算局域网');
  assert.equal(classifySource('169.254.1.2'), 'lan', 'IPv4 link-local');
  assert.equal(classifySource('fe80::1'), 'lan');
  assert.equal(classifySource('203.0.113.9'), 'public');
  assert.equal(classifySource('2001:db8::1'), 'public', '全局 IPv6 源不能被当成本机');
  assert.equal(classifySource(''), null, '拿不到源地址 → 不做收紧');
  assert.equal(classifySource(undefined), null);

  // --- 攻击面：伪造 Host 冒充本机，被源地址拆穿 ---
  assert.equal(
    policyHost(reqFrom('192.168.1.9'), '127.0.0.1:3081'), '192.168.1.9',
    '局域网直连伪造 Host: 127.0.0.1 → 按局域网判定（此前会被当成本机免密）',
  );
  assert.equal(
    policyHost(reqFrom('192.168.1.9'), 'localhost:3081'), '192.168.1.9',
    'Host: localhost 同样不可信',
  );
  assert.equal(
    policyHost(reqFrom('203.0.113.9'), '127.0.0.1:3081'), '203.0.113.9',
    '公网直连伪造本机 Host → 按公网判定（强制公网密码）',
  );
  assert.equal(
    policyHost(reqFrom('203.0.113.9'), '192.168.1.5:3081'), '203.0.113.9',
    '公网直连伪造私网 Host → 收紧到公网',
  );

  // --- 只收紧不放松：cloudflared 从 127.0.0.1 回连，不能把公网降级成本机免密 ---
  assert.equal(
    policyHost(reqFrom('127.0.0.1'), 'abc.trycloudflare.com'), 'abc.trycloudflare.com',
    '经隧道进来的公网请求源地址就是 127.0.0.1，绝不能因此降级',
  );
  assert.equal(
    policyHost(reqFrom('127.0.0.1'), 'pocket.example.com'), 'pocket.example.com',
    '自建命名隧道同理',
  );
  assert.equal(
    policyHost(reqFrom('192.168.1.9'), 'pocket.example.com'), 'pocket.example.com',
    '局域网源 + 公网 Host（前置反代场景）保持公网判定，不放松',
  );

  // --- 声明与来源一致时原样透传（含用户手动设置的「局域网地址」覆盖不受影响） ---
  assert.equal(policyHost(reqFrom('127.0.0.1'), '127.0.0.1:3081'), '127.0.0.1:3081');
  assert.equal(policyHost(reqFrom('192.168.1.9'), '192.168.1.5:3081'), '192.168.1.5:3081');
  assert.equal(
    policyHost(reqFrom(''), '127.0.0.1:3081'), '127.0.0.1:3081',
    '拿不到源地址时保持原有行为，不误伤',
  );
});

test('issue #90：HTTP 与 WS 两条入口都必须走 policyHost，不能只改一边', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../lib/proxy.mjs', import.meta.url), 'utf8');
  const wired = src.match(/policyHost\(req, String\(req\.headers\.host \?\? ''\)\)/g) ?? [];
  assert.equal(wired.length, 2, 'createServer 与 server.on("upgrade") 各一处');
  assert.ok(
    !/const host = String\(req\.headers\.host \?\? ''\);/.test(src),
    '不得再有直接把原始 Host 头当策略依据的入口',
  );
});

test('advancedNoticeScript：注入 advanced 模式提示覆盖层（issue #19）', async () => {
  const { advancedNoticeScript } = await import('../lib/proxy.mjs');
  const s = advancedNoticeScript();
  assert.ok(s.includes('dsh-pocket-advanced-notice'), '有标记');
  assert.ok(s.includes('advanced'), '提示 advanced');
  assert.ok(s.includes('compatibility'), '提示切回 compatibility');
  assert.ok(s.includes('position:fixed'), '固定覆盖层（白屏也能看到）');
});

// ---------- Host 信任边界（issue #66：fail closed） ----------

test('classifyHost（issue #66）：loopback/私网归类，陌生域名一律 public（fail closed）', async () => {
  const { classifyHost } = await import('../lib/proxy.mjs');
  // loopback：本机与 cloudflared 回连
  assert.equal(classifyHost('localhost'), 'loopback');
  assert.equal(classifyHost('localhost:3081'), 'loopback');
  assert.equal(classifyHost('127.0.0.1'), 'loopback');
  assert.equal(classifyHost('127.0.0.1:3081'), 'loopback');
  assert.equal(classifyHost('[::1]:3081'), 'loopback');
  assert.equal(classifyHost('0.0.0.0'), 'loopback');
  // 无 Host / 全局 IPv6 字面量 → public（issue #242-1：fail closed，
  // 此前兜底成 loopback 与文档相反，loopback 源 + 伪造 Host 可跳过公网密码）
  assert.equal(classifyHost(''), 'public');
  assert.equal(classifyHost('2606:4700::1'), 'public', '任意全局 IPv6 不再判成本机');
  // lan：RFC1918 私网 / IPv6 ULA / mDNS / NetBIOS 单标签名
  assert.equal(classifyHost('192.168.1.5:3081'), 'lan');
  assert.equal(classifyHost('10.0.0.2'), 'lan');
  assert.equal(classifyHost('172.16.3.4'), 'lan');
  assert.equal(classifyHost('172.32.1.1'), 'public', '172.32 不在 RFC1918 范围');
  // lan：CGNAT 100.64/10（RFC 6598，Tailscale/ZeroTier 默认网段，issue #79）
  assert.equal(classifyHost('100.64.0.1'), 'lan');
  assert.equal(classifyHost('100.127.255.254:3081'), 'lan');
  assert.equal(classifyHost('100.63.0.1'), 'public', '100.63 不在 100.64/10 范围');
  assert.equal(classifyHost('100.128.0.1'), 'public', '100.128 不在 100.64/10 范围');
  assert.equal(classifyHost('fd00::5'), 'lan');
  assert.equal(classifyHost('fe80::1%en0'), 'lan');
  assert.equal(classifyHost('mypc.local'), 'lan');
  assert.equal(classifyHost('DESKTOP-ABC123'), 'lan');
  // public：trycloudflare 及一切陌生域名（自建命名隧道固定域名）→ 强制公网密码
  assert.equal(classifyHost('abc-def-hij.trycloudflare.com'), 'public');
  assert.equal(classifyHost('pocket.example.com'), 'public');
  assert.equal(classifyHost('random.host.org'), 'public');
});

// ---------- dsh web 浏览器会话 token（issue #77） ----------

test('upstreamPathWithLaunchToken（issue #77）：首屏根路径补 token，已有 cookie / 非根路径不补（防 303 循环）', async () => {
  const { upstreamPathWithLaunchToken } = await import('../lib/proxy.mjs');
  const TOK = 'abcDEF123-_launch-token';
  // 首屏：GET / 且没有 dsh-auth cookie → 补 token
  assert.equal(upstreamPathWithLaunchToken('/', 'GET', undefined, TOK), `/?token=${TOK}`, '根路径补 token');
  assert.equal(upstreamPathWithLaunchToken('/', 'GET', 'other=1', TOK), `/?token=${TOK}`, '无会话 cookie 也补');
  assert.equal(upstreamPathWithLaunchToken('/?x=1', 'GET', undefined, TOK), `/?x=1&token=${TOK}`, '保留原有 query');
  // 尚未学到当前 cookie 名（knownAuthNames 默认 null）：无法区分新旧 cookie，
  // 一律补一次 token（多一次 303 握手，学到名字后停止；issue #185 重启死锁修复）
  assert.equal(upstreamPathWithLaunchToken('/', 'GET', 'dsh-auth-abc=xyz', TOK), `/?token=${TOK}`, '未学到名字时补 token（一次握手）');
  // 学到名字后，当前有效 cookie 不再补（保留 #77 防 303 循环优化）
  assert.equal(upstreamPathWithLaunchToken('/', 'GET', 'dsh-auth-abc=xyz', TOK, new Set(['dsh-auth-abc'])), '/', '学到名字且 cookie 匹配 → 不补');
  // 非根路径 / 非 GET → 不补
  assert.equal(upstreamPathWithLaunchToken('/api/events.mux', 'GET', undefined, TOK), '/api/events.mux', 'API 路径不补');
  assert.equal(upstreamPathWithLaunchToken('/', 'POST', undefined, TOK), '/', '非 GET 不补');
  // 老版本 dsh（无 token）→ 原样转发
  assert.equal(upstreamPathWithLaunchToken('/', 'GET', undefined, ''), '/', '无 token 时原样');
  // 登录成功后的强制握手标记：即使带着旧 cookie 也重做一次（cookie 可能已过期/被撤销）
  assert.equal(upstreamPathWithLaunchToken('/?dsh-pocket-auth=1', 'GET', 'dsh-auth-abc=1', TOK),
    `/?dsh-pocket-auth=1&token=${TOK}`, '带强制标记时无视旧 cookie');
});

// ---------- 清理历史遗留的 dsh-desktop-* 参数（issue #75） ----------

test('stripDesktopMarkers（issue #75）：URL 上的 dsh-desktop-* 参数全部清掉，其余原样', async () => {
  const { stripDesktopMarkers } = await import('../lib/proxy.mjs');
  // 2.1.1 及更早注入、被 history.replaceState 写进 URL 的那两个
  assert.equal(
    stripDesktopMarkers('/?dsh-desktop-mode=compatibility&dsh-desktop-platform=win32'),
    '/',
    '清掉注入的 mode/platform',
  );
  // 只清 dsh-desktop- 前缀，别的参数一个都不能动
  assert.equal(
    stripDesktopMarkers('/?a=1&dsh-desktop-mode=compatibility&b=2'),
    '/?a=1&b=2',
    '保留其他 query 参数',
  );
  assert.equal(
    stripDesktopMarkers('/api/events.mux?dsh-desktop-material=mica&x=9'),
    '/api/events.mux?x=9',
    'API / WS 握手路径同样清理（不只对 GET / 生效）',
  );
  // 五个标记齐备也要清——上游 decideDesktopBrowserAccess 见到前缀就 403
  assert.equal(
    stripDesktopMarkers(
      '/?dsh-desktop-mode=compatibility&dsh-desktop-platform=darwin&dsh-desktop-material=mica&dsh-desktop-version=2.0.3&dsh-desktop-mica=1',
    ),
    '/',
    '整组标记一律清掉',
  );
  // 无该前缀参数时原样返回（不重写 URL，避免把 %20 之类改写得不一样）
  assert.equal(stripDesktopMarkers('/?x=1'), '/?x=1', '无目标参数时原样返回');
  assert.equal(stripDesktopMarkers('/'), '/', '无 query 时原样返回');
  assert.equal(stripDesktopMarkers(undefined), undefined, '非法输入不抛错');
});

test('端到端（issue #75）：代理转发前清掉 dsh-desktop-*，上游拿到的是干净路径', async () => {
  const http = await import('node:http');
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head></head><body>ok</body></html>');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const { createPocketProxy } = await import('../lib/proxy.mjs');
  const proxy = await createPocketProxy({
    port: 0,
    host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: upstream.address().port },
  });
  try {
    for (const p of [
      '/?dsh-desktop-mode=compatibility&dsh-desktop-platform=win32',
      '/api/events.mux?dsh-desktop-material=mica',
    ]) {
      const res = await fetch(`http://127.0.0.1:${proxy.port}${p}`);
      await res.text();
    }
    assert.deepEqual(
      seen.map((s) => s.url),
      ['/', '/api/events.mux'],
      '上游收到的路径里不应再有 dsh-desktop-* 参数',
    );
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('端到端（issue #77 + #91）：代理建立和恢复 DSH 浏览器会话', async () => {
  const http = await import('node:http');
  const TOK = 'launch-token-abc123';
  const COOKIE = 'dsh-auth-abc=1';
  const seen = [];
  // 模拟 DSH 会话认证。启动 token 换取 cookie，有效 cookie 访问首页，其余请求返回 401。
  const upstream = http.createServer((req, res) => {
    seen.push(req.url);
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/' && u.searchParams.get('token') === TOK) {
      res.writeHead(303, { location: '/', 'set-cookie': `${COOKIE}; Path=/; HttpOnly; SameSite=Strict` });
      res.end();
      return;
    }
    if (String(req.headers.cookie ?? '').split(/;\s*/).includes(COOKIE)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body>index</body></html>');
      return;
    }
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('dsh web authentication required; reopen the URL printed by dsh web');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: upstream.address().port },
    injectHtml: '', launchToken: () => TOK, handshakeLimit: 2,
  });
  try {
    // 第一次访问（手机扫码进来的 URL 没有 token）：代理补 token → 上游 303 + 下发 cookie。
    // issue #91：这里不再是 303（Safari 会丢 3xx 上的 cookie → 死循环），而是 200 过渡页，
    // Set-Cookie 照发、meta refresh 跳回 `/`。
    const first = await getWithHost(proxy.port, 'abc.trycloudflare.com');
    assert.equal(first.status, 200, '首屏返回 200 过渡页（不是 303）');
    assert.equal(first.headers['x-dsh-pocket-handshake'], 'transition', '标记为握手过渡页');
    const setCookie = String(first.headers['set-cookie'] ?? '');
    assert.ok(setCookie.includes('dsh-auth-'), '过渡页照常下发会话 cookie');
    const page = first.body;
    assert.match(page, /http-equiv="refresh"/, '过渡页用 meta refresh 跳回根路径');
    assert.match(page, /url=\//, '跳转目标是干净的 /');
    assert.ok(seen.some((u) => u.includes(`token=${TOK}`)), '上游确实收到了启动 token');

    // 浏览器带着 cookie 再访问：不再补 token → 直接拿到首页（不会循环）
    const second = await getWithHost(proxy.port, 'abc.trycloudflare.com', { cookie: COOKIE });
    assert.equal(second.status, 200, '带 cookie 直接返回首页');
    assert.match(second.body, /index/, '首页内容正确');
    assert.ok(!seen[seen.length - 1].includes('token='), '带 cookie 的请求不再补 token（防循环）');

    // issue #185：区分两种「失效」。名字对但值失效（同名不同值）仍走上游 401 →
    // 303 重做握手的路径；名字不匹配（旧 authority 遗留）现在会直接补 token，
    // 不再先吃一次 401，单独在下面的用例覆盖。
    const staleHeaders = { cookie: 'dsh-auth-abc=stale' };
    const renewStaleSession = async () => {
      const retry = await getWithHost(proxy.port, 'abc.trycloudflare.com', staleHeaders);
      assert.equal(retry.status, 303, retry.body);
      const location = retry.headers.location;
      assert.equal(location, '/?dsh-pocket-auth=1', '重试地址只包含握手标记');
      return requestWithHost(proxy.port, location, 'abc.trycloudflare.com', staleHeaders);
    };

    // 浏览器一直发送失效的 cookie 时，补发会话也要受重试上限约束。
    for (let attempt = 0; attempt < 2; attempt++) {
      const renewed = await renewStaleSession();
      assert.equal(renewed.status, 200);
      assert.equal(renewed.headers['x-dsh-pocket-handshake'], 'transition');
      assert.equal(String(renewed.headers['set-cookie'] ?? '').split(';')[0], COOKIE);
    }
    const blocked = await renewStaleSession();
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers['x-dsh-pocket-handshake'], 'blocked');

    const recovered = await getWithHost(proxy.port, 'abc.trycloudflare.com', { cookie: `${staleHeaders.cookie}; ${COOKIE}` });
    assert.equal(recovered.status, 200);
    assert.match(recovered.body, /index/, '首页内容正确');
    const reset = await renewStaleSession();
    assert.equal(reset.headers['x-dsh-pocket-handshake'], 'transition', '上游接受会话后清空重试计数');
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('issue #91：cookie 回不来时握手不会无限循环——达到上限后给可操作提示页', async () => {
  const http = await import('node:http');
  const TOK = 'launch-token-abc123';
  let upstreamHits = 0;
  const seen = [];
  // 上游永远 303（模拟 Safari 场景：cookie 下发了但浏览器不回传）
  const upstream = http.createServer((req, res) => {
    upstreamHits += 1;
    seen.push(req.url);
    res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-abc=1; Path=/; HttpOnly; SameSite=Strict' });
    res.end();
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: upstream.address().port },
    injectHtml: '', launchToken: () => TOK, handshakeLimit: 3,
  });
  const base = `http://127.0.0.1:${proxy.port}`;
  try {
    // 前 3 次：代理补 token → 上游 303 → 过渡页 200（每次都是新的一次握手尝试）
    for (let i = 1; i <= 3; i++) {
      const r = await getWithHost(proxy.port, '192.168.1.50:3081');
      assert.equal(r.status, 200, `第 ${i} 次仍是过渡页`);
      assert.equal(r.headers['x-dsh-pocket-handshake'], 'transition', `第 ${i} 次标记为过渡页`);
    }
    // 第 4 次：已达上限 → 不再注入 token，直接给提示页（不再转发给上游）
    const hitsBefore = upstreamHits;
    const blocked = await getWithHost(proxy.port, '192.168.1.50:3081');
    assert.equal(blocked.status, 503, '达到上限后返回 503 提示页');
    assert.equal(blocked.headers['x-dsh-pocket-handshake'], 'blocked', '标记为握手被阻断');
    const body = blocked.body;
    assert.match(body, /太多|Safari|cookie/, '提示页说明了原因与规避办法');
    assert.equal(upstreamHits, hitsBefore, '已达上限后不再打上游（不无限循环）');
    assert.match(body, /dsh-pocket-retry=1/, '提示页给了「重试」出口，用户不会被锁死');

    // 点「重试」：清零计数 → 握手重新走一遍；且这个自家参数不能透传给上游
    const retried = await requestWithHost(proxy.port, '/?dsh-pocket-retry=1', '192.168.1.50:3081');
    assert.equal(retried.status, 200, '重试后重新进入握手（过渡页）');
    assert.equal(retried.headers['x-dsh-pocket-handshake'], 'transition', '重试后回到过渡页');
    assert.ok(seen.every((u) => !u.includes('dsh-pocket-retry')), '重试参数不往上游透传');
    assert.ok(seen[seen.length - 1].includes(`token=${TOK}`), '重试请求仍带上启动 token');
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('createHandshakeTracker：窗口内累计、clear 清零、过期重新计数', () => {
  const t = createHandshakeTracker({ max: 3, windowMs: 1000 });
  const now = Date.now();
  assert.equal(t.record('1.2.3.4', now), 1);
  assert.equal(t.record('1.2.3.4', now + 10), 2);
  assert.equal(t.record('1.2.3.4', now + 20), 3);
  assert.equal(t.exhausted('1.2.3.4', now + 1000), true, '窗口内达到上限');
  assert.equal(t.exhausted('1.2.3.4', now + 1001), false, '窗口过期后可再次尝试');
  assert.equal(t.exhausted('5.6.7.8'), false, '别的 IP 不受影响');
  t.clear('1.2.3.4');
  assert.equal(t.exhausted('1.2.3.4'), false, 'clear 后清零');
  // 窗口过期重新计数
  assert.equal(t.record('9.9.9.9', now), 1);
  assert.equal(t.record('9.9.9.9', now + 2000), 1, '超过窗口 → 重新从第 1 次开始');
  // prune 清理过期条目
  t.record('8.8.8.8', now);
  t.prune(now + 5000);
  assert.equal(t.exhausted('8.8.8.8'), false, '过期条目被清掉');
});

test('?token=<原始 PIN> 直达种 HttpOnly cookie，issue #35', async () => {
  // 背景：从公网 URL 首次进入带 ?token=<密码> 时，浏览器需要把 cookie 种下，
  // 否则后续子资源（assets/*.js 等）不带 token 也不带 cookie → 401 → 白屏。
  const http = await import('node:http');
  const TOKEN = 'pin12345';
  const SK = 'sess-key';
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><head><script src="/assets/x.js"></script></head><body>hi</body></html>`);
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    auth: { getToken: () => TOKEN, isProtected: () => true, sessionKey: SK },
  });
  const crypto = await import('node:crypto');
  const hashed = crypto.createHash('sha256').update(`${TOKEN}:${SK}`).digest('hex');
  try {
    // 1) 首次带 ?token=<原始 PIN>：200 + set-cookie（哈希值）
    const r1 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: `/?token=${TOKEN}`, headers: { Host: 'x:3081', Accept: 'text/html' } }, (res) => {
        res.resume(); res.on('end', () => resolve({ status: res.statusCode, setCookie: res.headers['set-cookie'] }));
      });
      req.on('error', reject); req.end();
    });
    assert.equal(r1.status, 200, '主页 200');
    const sc = Array.isArray(r1.setCookie) ? r1.setCookie.join(';') : String(r1.setCookie ?? '');
    assert.ok(sc.includes(`dsh_pocket_token=${hashed}`), `种 cookie 含哈希值（实得：${sc.slice(0, 200)}）`);
    assert.ok(sc.includes('HttpOnly'), 'HttpOnly 标记');
    assert.ok(sc.includes('Max-Age=2592000'), '30 天持久');

    // 2) 用刚种的 cookie 访问子资源：200（不再依赖 ?token=）
    const r2 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/assets/x.js', headers: { Host: 'x:3081', Cookie: `dsh_pocket_token=${hashed}` } }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject); req.end();
    });
    assert.equal(r2, 200, '子资源 200');

    // 3) 没 cookie 也没 ?token=：401
    const r3 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/assets/x.js', headers: { Host: 'x:3081' } }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject); req.end();
    });
    assert.equal(r3, 401, '无认证 → 401');

    // 4) 错误 PIN：401 + 不种 cookie
    const r4 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/?token=wrongpin', headers: { Host: 'x:3081', Accept: 'text/html' } }, (res) => {
        res.resume(); res.on('end', () => resolve({ status: res.statusCode, setCookie: res.headers['set-cookie'] }));
      });
      req.on('error', reject); req.end();
    });
    assert.equal(r4.status, 200, '错误密码走登录页（200）');
    assert.ok(!String(r4.setCookie ?? '').includes('dsh_pocket_token'), '错误密码不种 cookie');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});


test('失效的旧 dsh_pocket_token cookie 不能阻止 ?token= 补种新 cookie', async () => {
  // 回归：浏览器保留上一代理实例签发的失效 cookie（sessionKey 已变）时，带 ?token=
  // 的分享链接能打开首页（authCheck 认 query token），但修前 maybeSeedAuthCookie 因
  // 「已有 cookie」提前返回、不补发新 cookie → 后续子资源全部 401 → 页面报
  // client-modules: HTML did not preload。
  const http = await import('node:http');
  const TOKEN = 'pin12345';
  const SK = 'sess-key';
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>hi</body></html>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    auth: { getToken: () => TOKEN, isProtected: () => true, sessionKey: SK },
  });
  const crypto = await import('node:crypto');
  const hashed = crypto.createHash('sha256').update(`${TOKEN}:${SK}`).digest('hex');
  const STALE = 'f'.repeat(64); // 上一实例的失效哈希，当前 sessionKey 下必然不匹配
  try {
    // 1) 带失效旧 cookie + 正确 ?token=：200 且补发正确的新 cookie
    const r1 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: `/?token=${TOKEN}`, headers: { Host: 'x:3081', Accept: 'text/html', Cookie: `dsh_pocket_token=${STALE}` } }, (res) => {
        res.resume(); res.on('end', () => resolve({ status: res.statusCode, setCookie: res.headers['set-cookie'] }));
      });
      req.on('error', reject); req.end();
    });
    assert.equal(r1.status, 200, '首页 200');
    const sc = Array.isArray(r1.setCookie) ? r1.setCookie.join(';') : String(r1.setCookie ?? '');
    assert.ok(sc.includes(`dsh_pocket_token=${hashed}`), `失效旧 cookie 也应被新 cookie 覆盖（实得：${sc.slice(0, 200)}）`);

    // 2) 用新 cookie 访问子资源：200（修前这里 401）
    const r2 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/assets/x.js', headers: { Host: 'x:3081', Cookie: `dsh_pocket_token=${hashed}` } }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject); req.end();
    });
    assert.equal(r2, 200, '子资源 200');

    // 3) 对照：只有失效 cookie、没有 ?token= → 401（不能借此放宽鉴权）
    const r3 = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, path: '/assets/x.js', headers: { Host: 'x:3081', Cookie: `dsh_pocket_token=${STALE}` } }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject); req.end();
    });
    assert.equal(r3, 401, '仅失效 cookie 无 token → 401');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});


// ---------- issue #261：HTTPS 入口的 dsh_pocket_token 带 Secure ----------
test('issue #261 + #268: isSecureRequest 按 x-forwarded-proto / 实际协议判定，明文 http 一律不加 Secure', () => {
  assert.equal(isSecureRequest({ headers: {} }, 'lan:3081'), false, '局域网 IP → 不加 Secure');
  assert.equal(isSecureRequest({ headers: {} }, '127.0.0.1:3081'), false, '回环 → 不加 Secure');
  assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'https' } }, 'lan:3081'), true, '反代声明 https → 加 Secure');
  assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'http, https' } }, 'lan:3081'), false, '取第一个 proto');
  assert.equal(isSecureRequest({ headers: { 'x-forwarded-proto': 'https' } }, 'abc.trycloudflare.com'), true, '公网域名 + 反代声明 https → 加 Secure');
  assert.equal(isSecureRequest({ headers: {}, socket: { encrypted: true } }, 'abc.trycloudflare.com'), true, '公网域名 + 代理自身监听 TLS → 加 Secure');
  assert.equal(isSecureRequest({ headers: {} }, 'abc.trycloudflare.com'), false, '公网域名但纯明文 http（自建反代未做 TLS）→ 不加 Secure（issue #268：加了浏览器丢 cookie、登录死循环）');
  assert.equal(isSecureRequest({ headers: {} }, '192.168.1.5:3081'), false, '纯 IP 局域网 → 不加');
});


test('issue #261 + #268: ?token= 种 cookie 仅浏览器侧 HTTPS 才带 Secure，公网明文 http 与局域网都不带', async () => {
  const http = await import('node:http');
  const TOKEN = 'pin12345';
  const SK = 'sess-key';
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body>hi</body></html>');
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    auth: { getToken: () => TOKEN, isProtected: () => true, sessionKey: SK },
  });
  const ask = (host, extraHeaders = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, path: `/?token=${TOKEN}`, headers: { Host: host, Accept: 'text/html', ...extraHeaders } }, (res) => {
      res.resume(); res.on('end', () => resolve(res.headers['set-cookie'] ?? []));
    });
    req.on('error', reject); req.end();
  });
  try {
    const publicHttps = (await ask('abc.trycloudflare.com', { 'x-forwarded-proto': 'https' })).join(';');
    assert.match(publicHttps, /dsh_pocket_token=[^;]+; HttpOnly; SameSite=Lax; Path=\/; Max-Age=\d+; Secure/, '公网 + https 声明 → Secure');
    const publicPlain = (await ask('abc.trycloudflare.com')).join(';');
    assert.doesNotMatch(publicPlain, /Secure/, '公网明文 http → 不带 Secure（否则浏览器丢弃 cookie、入口不可用）');
    const lanCookie = (await ask('192.168.1.5:3081')).join(';');
    assert.doesNotMatch(lanCookie, /Secure/, '局域网不带 Secure');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});


// ---------- issue #185：按「当前上游」的 cookie 名判定会话 ----------

test('issue #185：hasUsableAuthCookie 只认学到的当前 cookie 名，未学到时一律不认（补一次握手）', () => {
  assert.equal(hasUsableAuthCookie(undefined, null), false);
  assert.equal(hasUsableAuthCookie('foo=1', new Set(['dsh-auth-current'])), false);
  assert.equal(hasUsableAuthCookie('dsh-auth-OLDPORT=stale', null), false, '没学到名字 → 不信任（补 token 走一次握手）');
  assert.equal(hasUsableAuthCookie('dsh-auth-OLDPORT=stale', new Set()), false, '空集合同理（避免 stale cookie 死锁）');
  assert.equal(hasUsableAuthCookie('dsh-auth-OLDPORT=stale', new Set(['dsh-auth-current'])), false, '旧端口残留 cookie 不算已登录');
  assert.equal(hasUsableAuthCookie('dsh_pocket_token=x; dsh-auth-current=1', new Set(['dsh-auth-current'])), true);
});

test('issue #185：旧 authority 的 cookie 不再阻止补 launch token', () => {
  const names = new Set(['dsh-auth-current']);
  assert.equal(upstreamPathWithLaunchToken('/', 'GET', 'dsh-auth-OLDPORT=stale', 'TOK', names), '/?token=TOK');
  assert.equal(upstreamPathWithLaunchToken('/', 'GET', 'dsh-auth-current=1', 'TOK', names), '/');
  assert.equal(upstreamPathWithLaunchToken('/', 'GET', 'dsh-auth-OLDPORT=stale', 'TOK'), '/?token=TOK', '未学到名字时补一次 token（重启死锁修复）');
  assert.equal(upstreamPathWithLaunchToken('/?dsh-pocket-auth=1', 'GET', 'dsh-auth-current=1', 'TOK', names), '/?dsh-pocket-auth=1&token=TOK', 'force 仍优先');
});

test('issue #185：端到端——学到 cookie 名后，旧端口残留 cookie 直接补 token 恢复（不再先吃 401）', async () => {
  const http = await import('node:http');
  const TOK = 'launch-185';
  const COOKIE = 'dsh-auth-current=1';
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.url);
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/' && u.searchParams.get('token') === TOK) {
      res.writeHead(303, { location: '/', 'set-cookie': COOKIE + '; Path=/; HttpOnly' });
      res.end();
      return;
    }
    if (String(req.headers.cookie ?? '').split(/;\s*/).includes(COOKIE)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('index');
      return;
    }
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('dsh web authentication required');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: upstream.address().port },
    injectHtml: '', launchToken: () => TOK, handshakeLimit: 10,
  });
  try {
    // 首次握手：上游下发 Set-Cookie，代理学到确切名字
    const first = await getWithHost(proxy.port, 'abc.trycloudflare.com');
    assert.equal(first.status, 200);
    assert.equal(first.headers['x-dsh-pocket-handshake'], 'transition');
    // 浏览器里残留的旧 authority cookie：不该再被当成「已登录」而吞掉握手
    const stale = await getWithHost(proxy.port, 'abc.trycloudflare.com', { cookie: 'dsh-auth-OLDPORT=stale' });
    assert.equal(stale.status, 200, '旧 cookie 不再导致裸 401 / 反复重连');
    assert.equal(stale.headers['x-dsh-pocket-handshake'], 'transition', '直接补 token 重做握手');
    assert.ok(seen[seen.length - 1].includes('token=' + TOK), '确实重新向上游发了 launch token');
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('issue #185 重启死锁修复：未学到名字时 stale cookie 不再吞掉首握手，直接补 token 恢复', async () => {
  const http = await import('node:http');
  const TOK = 'launch-restart';
  const COOKIE = 'dsh-auth-FRESH=1';
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.url);
    const u = new URL(req.url ?? '/', 'http://x');
    // 模拟真实 DSH：根路径只有 token 握手或有效会话 cookie 才放行，
    // 旧 authority 的 stale cookie 既非 token 也非当前 cookie → 返回 200 登录页（不 401）。
    if (u.pathname === '/' && u.searchParams.get('token') === TOK) {
      res.writeHead(303, { location: '/', 'set-cookie': COOKIE + '; Path=/; HttpOnly' });
      res.end();
      return;
    }
    if (String(req.headers.cookie ?? '').split(/;\s*/).includes(COOKIE)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('index');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<title>Connect to this Host</title>');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: upstream.address().port },
    injectHtml: '', launchToken: () => TOK, handshakeLimit: 10,
  });
  try {
    // 首次访问就带旧 authority 的 stale cookie（手机重启 dsh 后的真实状态）。
    // 修复前：knownAuthNames 空 → 前缀判断 return true → 不补 token → 透传 stale → 卡登录页。
    // 修复后：不信任未学到的名字 → 补一次 token → 上游 303 + Set-Cookie → 学到名字。
    const stale = await getWithHost(proxy.port, 'abc.trycloudflare.com', { cookie: 'dsh-auth-OLDPORT=stale' });
    assert.equal(stale.headers['x-dsh-pocket-handshake'], 'transition', 'stale cookie 被重做握手而非透传');
    assert.ok(seen[0].includes('token=' + TOK), '首次请求就带了 launch token');
    // 握手学到名字后，后续裸请求（带新 cookie）直接放行，不再补 token
    const after = await getWithHost(proxy.port, 'abc.trycloudflare.com', { cookie: COOKIE });
    assert.equal(after.headers['x-dsh-pocket-handshake'], undefined, '有效 cookie 不再握手');
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('issue #185 回归：上游换 cookie 名后旧名字被淘汰，stale cookie 不再被误判', async () => {
  const http = await import('node:http');
  const TOK = 'launch-name-change';
  let COOKIE = 'dsh-auth-AAA=1';
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.url);
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/' && u.searchParams.get('token') === TOK) {
      res.writeHead(303, { location: '/', 'set-cookie': COOKIE + '; Path=/; HttpOnly' });
      res.end();
      return;
    }
    if (String(req.headers.cookie ?? '').split(/;\s*/).includes(COOKIE)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('index');
      return;
    }
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('dsh web authentication required');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: upstream.address().port },
    injectHtml: '', launchToken: () => TOK, handshakeLimit: 10,
  });
  try {
    // 首次握手：代理学到 dsh-auth-AAA
    const first = await getWithHost(proxy.port, 'abc.trycloudflare.com');
    assert.equal(first.headers['x-dsh-pocket-handshake'], 'transition');

    // 模拟上游/桌面重启换端口：会话 cookie 名变成 BBB
    COOKIE = 'dsh-auth-BBB=1';
    // force 参数绕过 cookie 判定，让上游下发新名字，代理据此淘汰旧名
    const forced = await requestWithHost(proxy.port, '/?dsh-pocket-auth=1', 'abc.trycloudflare.com', { cookie: 'dsh-auth-AAA=stale' });
    assert.equal(forced.headers['x-dsh-pocket-handshake'], 'transition');

    // 关键：带旧 AAA 的 stale cookie 应当直接补 token（旧名已淘汰），
    // 而不是被当成当前会话 → 上游 401 → 再靠 303 兜底。
    const stale = await getWithHost(proxy.port, 'abc.trycloudflare.com', { cookie: 'dsh-auth-AAA=stale' });
    assert.equal(stale.headers['x-dsh-pocket-handshake'], 'transition', '旧名字淘汰后应直接补 token');
    assert.ok(seen[seen.length - 1].includes('token=' + TOK), '确实重发了 launch token');
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('issue #217：XHR 风格请求拿到原始 401，不被 303 重做握手劫持', async () => {
  const http = await import('node:http');
  const upstream = http.createServer((_req, res) => {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('dsh web authentication required');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: upstream.address().port },
    injectHtml: '', launchToken: () => 'TOK', handshakeLimit: 10,
  });
  try {
    // 首次浏览器导航：未学到 cookie 名时补一次 token（#185 重启死锁修复）。
    // 本 mock 对带 token 也恒 401（模拟上游拒发），代理不应改写成 303 重做握手，
    // 浏览器导航拿到的是上游原始 401。
    const nav = await getWithHost(proxy.port, 'abc.trycloudflare.com', { cookie: 'dsh-auth-abc=stale' });
    assert.equal(nav.status, 401, '浏览器导航拿到上游原始 401（未被代理 303 劫持）');
    // XHR/fetch（accept: application/json）必须拿到原始 401，否则会把跳转后的 HTML 当接口响应解析
    const xhr = await requestWithHost(proxy.port, '/', 'abc.trycloudflare.com', {
      cookie: 'dsh-auth-abc=stale', accept: 'application/json',
    });
    assert.equal(xhr.status, 401, 'XHR 应透传上游 401');
    assert.match(xhr.body, /authentication required/);
  } finally {
    await proxy.close();
    await new Promise((r) => upstream.close(r));
  }
});

test('原生 iOS 登录入口不可用时退回公网访问密码登录', async () => {
  const pin = 'test123456';
  const proxy = await createPocketProxy({
    port: 0,
    host: '127.0.0.1',
    auth: { getToken: () => pin, isProtected: () => true, sessionKey: 'test-session' },
  });
  const base = `http://127.0.0.1:${proxy.port}`;
  const post = (path, token) => fetch(base + path, {
    method: 'POST',
    redirect: 'manual',
    body: new URLSearchParams({ token }),
  });
  try {
    const missing = await post('/dsh-pocket-ios/login', pin);
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('set-cookie'), null);

    const invalid = await post('/pocket-login', 'wrong-password');
    assert.equal(invalid.headers.get('set-cookie'), null);
    await invalid.body.cancel();

    const valid = await post('/pocket-login', pin);
    assert.equal(valid.status, 302);
    assert.match(valid.headers.get('set-cookie') ?? '', /^dsh_pocket_token=/);

    const protectedApi = await fetch(base + '/api', { headers: { accept: 'application/json' } });
    assert.equal(protectedApi.status, 401);
    await protectedApi.body.cancel();
  } finally {
    await proxy.close();
  }
});

// ---------- issue #239：按 authority 精确算出上游会话 cookie 名 ----------

test('issue #239：dshAuthCookieName 算出的名字与上游下发的一致', async () => {
  const { dshAuthCookieName } = await import('../lib/proxy.mjs');
  // 上游把会话 cookie 命名为 dsh-auth-<sha256(authority) 的 base64url 编码>
  assert.equal(
    dshAuthCookieName('127.0.0.1:63187'),
    'dsh-auth-yyBoP4y-pmHklEj4hoNx-_uKbXikt82xzeSnrkeS-9Y',
  );
  // 端口不同 → 名字不同（旧端口的 cookie 不能被当成当前会话）
  assert.notEqual(dshAuthCookieName('127.0.0.1:1234'), dshAuthCookieName('127.0.0.1:63187'));
});

test('issue #239：hasUsableAuthCookie 认得按 authority 算出的名字', async () => {
  const { hasUsableAuthCookie, dshAuthCookieName } = await import('../lib/proxy.mjs');
  const expected = dshAuthCookieName('127.0.0.1:63187');
  assert.equal(hasUsableAuthCookie('dsh_pocket_token=x; ' + expected + '=1', null, expected), true);
  assert.equal(hasUsableAuthCookie('dsh-auth-OLDPORT=stale', null, expected), false, '旧端口 cookie 不算已登录');
});

test('issue #239：upstreamPathWithLaunchToken 用算出的名字判断会话，省掉一次失败握手', async () => {
  const { upstreamPathWithLaunchToken, dshAuthCookieName } = await import('../lib/proxy.mjs');
  const expected = dshAuthCookieName('127.0.0.1:63187');
  assert.equal(
    upstreamPathWithLaunchToken('/', 'GET', expected + '=1', 'TOK', null, expected),
    '/',
    '算出的名字匹配 → 不补 token',
  );
  assert.equal(
    upstreamPathWithLaunchToken('/', 'GET', 'dsh-auth-OLDPORT=stale', 'TOK', null, expected),
    '/?token=TOK',
    '旧端口 cookie → 补 token',
  );
});

// ---------- issue #242：受保护 Host 拿不到 token 时必须 fail closed ----------

test('issue #242-3：protectedHost 为真而 getToken 缺失 → HTTP 请求一律 503，不放行到上游', async () => {
  const up = await fakeUpstream();
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.port },
    injectHtml: '',
    // 故意只给 isProtected、不给 getToken：受保护但无凭据可校验
    auth: { isProtected: () => true, sessionKey: 'k' },
  });
  try {
    const html = await getWithHost(proxy.port, 'abc.trycloudflare.com', { accept: 'text/html' });
    assert.equal(html.status, 503, '浏览器导航拿到 503（此前会静默放行到上游）');
    // 根路径按导航处理（isHtmlRequest），JSON 分支用非 .html 路径验证
    const api = await requestWithHost(proxy.port, '/api/data.json', 'abc.trycloudflare.com', { accept: 'application/json' });
    assert.equal(api.status, 503, 'API 请求拿到 503');
    assert.ok(api.body.includes('auth-misconfigured'), '错误标记可见，便于排障');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('issue #242-5：畸形 request-target 不再把 authCheck 炸成 500（按无 ?token= 处理）', async () => {
  const up = await fakeUpstream();
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.port },
    injectHtml: '',
    auth: { getToken: () => '12345678', isProtected: () => true, sessionKey: 'k' },
  });
  try {
    // `//[` 会让 authCheck 里的 new URL(req.url, 'http://x') 抛 Invalid URL
    const res = await requestWithHost(proxy.port, '//[', 'abc.trycloudflare.com', { accept: 'application/json' });
    assert.notEqual(res.status, 500, 'authCheck 不得抛出未捕获异常');
    assert.ok(res.status === 401 || res.status === 200, `畸形路径走正常认证判定（实际 ${res.status}）`);
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

// ---------- issue #242 评审收尾：hop-by-hop 头 / passRaw403 / WS fail-closed / cookie 计算名作废 ----------

test('评审 P1：带 Trailer 头的原始请求不再打挂代理进程（hop-by-hop 剥离）', async () => {
  // 上游回显它实际收到的 connection/te/trailer 头，供断言剥离效果
  const up = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      trailer: req.headers.trailer ?? null,
      te: req.headers.te ?? null,
      upgrade: req.headers.upgrade ?? null,
      connection: req.headers.connection ?? null,
    }));
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.address().port }, injectHtml: '' });
  try {
    // 原始 TCP（http.request 会自己管理头，构造不出带 Trailer 的恶意请求）
    const resp = await new Promise((resolve, reject) => {
      const sock = connect(proxy.port, '127.0.0.1', () => {
        sock.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nTrailer: X-Foo\r\nTE: trailers\r\nUpgrade: h2c\r\nConnection: close, x-drop-me\r\n\r\n');
      });
      let raw = '';
      sock.on('data', (d) => { raw += d.toString(); });
      sock.on('close', () => resolve(raw));
      sock.on('error', reject);
      setTimeout(() => reject(new Error('timeout')), 5000);
    });
    assert.match(resp, /^HTTP\/1\.1 200/, '代理存活并正常响应（修复前 ERR_HTTP_TRAILER_INVALID 未捕获异常炸进程）');
    // 响应体是 chunked：去掉每块的长度行再拼 JSON
    const bodyPart = resp.split('\r\n\r\n').slice(1).join('\r\n\r\n');
    const body = JSON.parse(bodyPart.split('\r\n').filter((l) => !/^[0-9a-f]+$/i.test(l) && l !== '0').join(''));
    assert.equal(body.trailer, null, 'trailer 已剥离');
    assert.equal(body.te, null, 'te 已剥离');
    assert.equal(body.upgrade, null, 'upgrade 已剥离');
    assert.notEqual(body.connection, 'close, x-drop-me', 'connection 点名的 x-drop-me 不再透传');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('评审 P2：>64KB 的 403 门禁响应溢出后客户端仍收到完整 body（content-length 自洽）', async () => {
  const big = 'x'.repeat(80_000);
  const up = createServer((req, res) => {
    // 显式声明 content-length：模拟真实上游（chunked 的场景客户端本来就不等长度）
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'content-length': String(Buffer.byteLength(big)) });
    res.end(big);
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const proxy = await createPocketProxy({ port: 0, host: '127.0.0.1', upstream: { host: '127.0.0.1', port: up.address().port }, injectHtml: '' });
  try {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/api/data.json`, { headers: { Accept: 'application/json' } });
    assert.equal(res.status, 403);
    const text = await res.text();
    assert.equal(text.length, 80_000, '溢出走 passRaw403 后 body 完整（修复前被清空缓存截断）');
    const cl = Number(res.headers.get('content-length'));
    assert.equal(cl, 80_000, 'content-length 与 body 自洽，客户端不会等不满挂起');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('评审 P2：受保护入口缺 token 时 WS 握手被拒且带 auth-misconfigured 标记', async () => {
  const up = await fakeUpstream();
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.port },
    injectHtml: '',
    auth: { isProtected: () => true, sessionKey: 'k' }, // 无 getToken
  });
  try {
    const resp = await new Promise((resolve, reject) => {
      const sock = connect(proxy.port, '127.0.0.1', () => {
        sock.write('GET /api/events.mux HTTP/1.1\r\nHost: abc.trycloudflare.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
      });
      let raw = '';
      sock.on('data', (d) => { raw += d.toString('latin1'); });
      sock.on('close', () => resolve(raw));
      sock.on('error', reject);
      setTimeout(() => reject(new Error('timeout')), 5000);
    });
    assert.match(resp, /^HTTP\/1\.1 503/, 'WS 握手 fail closed（503，不放行）');
    assert.match(resp, /X-Dsh-Pocket-Auth: auth-misconfigured/i, '错误标记可见');
  } finally {
    await proxy.close();
    await new Promise((r) => up.server.close(r));
  }
});

test('评审 P2：学到与计算名不同的 cookie 名后，计算名自动作废（stale cookie 不再被当成会话）', async () => {
  const { dshAuthCookieName } = await import('../lib/proxy.mjs');
  const TOKEN = 'TOK123';
  const up = createServer((req, res) => {
    const url = String(req.url);
    const cookie = String(req.headers.cookie ?? '');
    if (url.includes(`token=${TOKEN}`)) {
      // 上游的真实算法发出来的名字（与按 authority 算的不同）
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-realname=s1; Path=/; HttpOnly' });
      res.end();
    } else if (cookie.includes('dsh-auth-realname=')) {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    } else {
      res.writeHead(401, { 'content-type': 'text/plain' });
      res.end('unauthorized');
    }
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const computed = dshAuthCookieName(`127.0.0.1:${up.address().port}`);
  const proxy = await createPocketProxy({
    port: 0, host: '127.0.0.1',
    upstream: { host: '127.0.0.1', port: up.address().port },
    injectHtml: '',
    launchToken: () => TOKEN,
  });
  try {
    // 1) 带「计算名但值过期」的 cookie 访问：计算名初始有效，视为已有会话 → 不补 token → 上游 401
    //    （这正好触发学习路径之前的状态，不改变行为；先做一次空 cookie 请求完成学习）
    await requestWithHost(proxy.port, '/', '127.0.0.1', { accept: 'text/html' }); // 无 cookie → 注入 token → 303 → 学习 realname
    // 2) 学习完成（realname ≠ computed）：计算名作废。带计算名 stale cookie 的请求
    //    必须被当成「没有会话」→ 补 token → 上游看到 token（修复前并集里仍含计算名 → 401）
    const r2 = await requestWithHost(proxy.port, '/', '127.0.0.1', { accept: 'text/html', cookie: `${computed}=stale` });
    // 计算名 stale cookie 不再被当成有效会话 → 补 token → 上游 303。
    // 根路径按导航处理，303 被 #91 机制转成 200 过渡页（x-dsh-pocket-handshake: transition）；
    // 若计算名未被作废（旧行为），请求不带 token → 上游 401 → 303 dsh-pocket-auth 重试。
    assert.equal(r2.status, 200, '注入 token 后上游 303 被转成 200 过渡页');
    assert.equal(r2.headers['x-dsh-pocket-handshake'], 'transition', '标记为 token 过渡页，而非 303 重试');
    assert.ok((r2.headers['set-cookie'] ?? []).toString().includes('dsh-auth-realname'), '上游的会话 cookie 照发');
  } finally {
    await proxy.close();
    await new Promise((r) => up.close(r));
  }
});

test('评审 P2：ipLocks 有过期清理与 2000 条上限，不无限增长', async () => {
  const { createRateLimiter } = await import('../lib/proxy.mjs');
  // 关掉全局锁（globalMaxFailures 拉满），否则 50 次后全局锁定，单 IP 断言无从谈起
  const limiter = createRateLimiter({ maxFailures: 1, lockMs: 60_000, globalMaxFailures: Infinity });
  limiter.record('victim-a'); // 第一个锁
  assert.equal(limiter.status('victim-a').locked, true);
  // 制造 3000 个不同 IP 的锁 → 超限后最旧的被丢弃
  for (let i = 0; i < 3000; i++) limiter.record(`ip-${i}`);
  assert.equal(limiter.status('victim-a').locked, false, '最旧的锁条目被上限清理丢弃');
  assert.equal(limiter.status('ip-2999').locked, true, '新条目仍然有效');
  // 过期锁：status 读到已过期的条目顺手清理，返回未锁
  const limiter2 = createRateLimiter({ maxFailures: 1, lockMs: 20, globalMaxFailures: Infinity });
  limiter2.record('short-lived');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(limiter2.status('short-lived').locked, false, '过期锁不再命中');
});

test('CLI 6 位 PIN 与登录表单一致，且超大登录表单只回一次 413', async () => {
  const { port, close } = await createPocketProxy({
    port: 0,
    auth: { sessionKey: 'sess', isProtected: () => true, getToken: () => '123456' },
  });
  const post = (form, { chunked = false } = {}) => new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port, path: '/pocket-login', method: 'POST',
      headers: {
        host: 'pocket.example.com',
        'content-type': 'application/x-www-form-urlencoded',
        ...(chunked ? {} : { 'content-length': Buffer.byteLength(form) }),
      },
    }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    if (chunked) {
      for (let i = 0; i < form.length; i += 200) req.write(form.slice(i, i + 200));
      req.end();
    } else {
      req.end(form);
    }
  });
  try {
    const ok = await post('token=123456');
    assert.equal(ok.status, 302, '6 位 CLI PIN 通过登录页校验');
    assert.match(String(ok.headers['set-cookie']), /dsh_pocket_token=/, '种下登录 cookie');

    const big = await post('token=' + 'x'.repeat(2000), { chunked: true });
    assert.equal(big.status, 413, '超限登录表单回 413');
    assert.match(big.body, /payload too large/, '原因明确');
  } finally {
    await close();
  }
});
