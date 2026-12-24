// dsh-pocket「自建服务器访问」客户端（独立端口 WSS 中继，不依赖 SSH）。
// DSH 运行且公网入口开启时，连接自建中继并预先建立一组空闲连接；中继服务把每个手机 HTTP/WebSocket
// 连接到其中一条，本客户端再转给本机 127.0.0.1:<Pocket代理端口>。DSH 退出时停止并关闭全部连接。
import http from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { RelayLog, describeError, safeLogPath } from './relay-log.mjs';
import { normalizeSelfHostedEndpoint } from './settings.mjs';

const AGENT_PATH = '/_dsh_pocket/agent';
const DEFAULT_POOL_SIZE = 12;
const MAX_QUEUE_BYTES = 64 * 1024 * 1024;
const MAX_QUEUE_MESSAGES = 128;

/** 把 ws 的 data 参数统一转为 Buffer。 */
function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data.map((part) => Buffer.isBuffer(part) ? part : Buffer.from(part)));
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(String(data ?? ''), 'utf8');
}

/** 把服务器传来的 [name,value] 列表转为 Node http 请求头；重复头保留为数组。 */
function headersFromPairs(pairs) {
  const headers = Object.create(null);
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const name = String(pair[0]).toLowerCase();
    const value = String(pair[1]);
    if (name === 'host') continue; // Host 只由服务端指定，避免客户端伪造
    if (headers[name] === undefined) headers[name] = value;
    else if (Array.isArray(headers[name])) headers[name].push(value);
    else headers[name] = [headers[name], value];
  }
  return headers;
}

/** 把 Node 的 res.rawHeaders 扁平数组转成 [name,value] 列表（保留重复的 Set-Cookie）。 */
function pairsFromRawHeaders(raw) {
  const pairs = [];
  for (let i = 0; i + 1 < (raw?.length ?? 0); i += 2) pairs.push([raw[i], raw[i + 1]]);
  return pairs;
}

/** 发送 WebSocket 消息并等待发送回调，形成可背压的顺序写入。 */
function sendWsFrame(ws, data, isBinary) {
  return new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) { reject(new Error('websocket-not-open')); return; }
    ws.send(data, { binary: isBinary }, (err) => (err ? reject(err) : resolve()));
  });
}

/** 等待异步队列消息；连接关闭时拒绝所有等待者。 */
class MessageQueue {
  constructor() { this.items = []; this.waiters = []; this.bytes = 0; this.closed = false; this.error = null; }
  push(item) {
    if (this.closed) return false;
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(item);
    else {
      if (this.items.length >= MAX_QUEUE_MESSAGES || this.bytes + item.buf.length > MAX_QUEUE_BYTES) return false;
      this.items.push(item);
      this.bytes += item.buf.length;
    }
    return true;
  }
  close(error) {
    if (this.closed) return;
    this.closed = true;
    this.error = error ?? new Error('relay-connection-closed');
    this.items.length = 0;
    this.bytes = 0;
    while (this.waiters.length) this.waiters.shift().reject(this.error);
  }
  next() {
    if (this.items.length) {
      const item = this.items.shift();
      this.bytes -= item.buf.length;
      return Promise.resolve(item);
    }
    if (this.closed) return Promise.reject(this.error);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }
}

/** 说明连接失败原因，兼容 confidential 错误输出避免把接入密钥写进日志。 */
function friendlyConnectionError(err) {
  const msg = String(err?.message ?? err ?? 'unknown error');
  if (/Unexpected server response: 401|Unexpected server response: 403/i.test(msg)) {
    return new Error('自建中继接入密钥无效或已被拒绝 | relay access key rejected');
  }
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|socket hang up|handshake/i.test(msg)) {
    return new Error(`无法连接自建中继服务器：${msg} | cannot connect to self-hosted relay`);
  }
  return new Error(`自建中继连接失败：${msg} | self-hosted relay connection failed`);
}

class SelfHostedRelay {
  constructor({ endpoint, token, publicHost, localPort, poolSize, onPhase, onExit }) {
    this.wsUrl = endpoint.replace(/^https:/i, 'wss:') + AGENT_PATH;
    this.token = token;
    this.publicHost = publicHost; // 电脑发往 Pocket 的安全 Host：公网 IP:端口
    this.localPort = localPort;
    this.poolSize = poolSize;
    this.onPhase = onPhase;
    this.onExit = onExit;
    this.stopped = false;
    this.ready = false;
    this.lost = false;
    this.pendingReplacements = 0;
    this.sockets = new Set();
    this.logger = new RelayLog();
    this.startedAt = 0;
    this.socketSeq = 0;
    this.totals = { requests: 0, httpRequests: 0, wsSessions: 0, txBytes: 0, rxBytes: 0, errors: 0 };
    this.heartbeatTimer = null;
    this.fillTimer = null;
    this.fillFailures = 0;
    const heartbeatEnv = Number(process.env.DSH_POCKET_RELAY_HEARTBEAT_MS);
    this.heartbeatMs = Number.isFinite(heartbeatEnv) && heartbeatEnv >= 0 ? heartbeatEnv : 60_000;
  }

  /** 写一条本机诊断日志；日志自身出错时静默，不能影响隧道。 */
  _log(event, fields = {}) {
    try { this.logger.write(event, fields); } catch { /* 日志失败不影响转发 */ }
  }

  /** 错误信息脱敏，防止接入密钥意外入日志。 */
  _safeError(err) { return describeError(err, this.token); }

  /** 当前连接池状态：空闲、已分配、握手中、已跟踪数量。 */
  _pool() {
    let idle = 0; let busy = 0; let connecting = 0;
    for (const ws of this.sockets) {
      if (ws._assigned) busy += 1;
      else if (ws.readyState === WebSocket.OPEN) idle += 1;
      else if (ws.readyState === WebSocket.CONNECTING) connecting += 1;
    }
    return { idle, busy, connecting, tracked: this.sockets.size };
  }

  /** 累计会话总流量（WSS 消息 payload 字节数；不含 WebSocket 帧头与 TLS 开销）。 */
  _noteTraffic(ws, dir, bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    if (dir === 'rx') {
      this.totals.rxBytes += bytes;
      ws._relayRx = (ws._relayRx ?? 0) + bytes;
    } else {
      this.totals.txBytes += bytes;
      ws._relayTx = (ws._relayTx ?? 0) + bytes;
    }
  }

  /** 启动周期心跳汇总，便于把故障时间和整体连接/流量状态对上。 */
  _startHeartbeat() {
    this._stopHeartbeat();
    if (!(this.heartbeatMs > 0)) return;
    this.heartbeatTimer = setInterval(() => {
      this._log('heartbeat', { uptimeMs: Date.now() - this.startedAt, pool: this._pool(), stats: { ...this.totals } });
    }, this.heartbeatMs);
    this.heartbeatTimer.unref?.();
  }

  /** 清理心跳定时器。 */
  _stopHeartbeat() {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  /** 建立全部初始空闲连接，全部成功才报告就绪；任何一条失败都回收本次创建的 socket。 */
  async start() {
    this.startedAt = Date.now();
    this._log('relay_start', { endpoint: this.publicHost, poolSize: this.poolSize, localProxyPort: this.localPort });
    this.onPhase('starting');
    const initial = [];
    for (let i = 0; i < this.poolSize; i++) initial.push(this._spawn());
    for (const p of initial) p.catch((err) => this._onPoolFailure(err));
    try {
      // 只要求至少一条握手成功即可启动；拥堵时其余连接继续在后台建立。
      await Promise.any(initial);
      if (this.stopped) throw new Error('stopped');
      this.ready = true;
      this.fillFailures = 0;
      const owed = this.pendingReplacements;
      this.pendingReplacements = 0;
      for (let i = 0; i < owed; i++) this._spawnStandby();
      this._ensurePool();
      this._log('relay_ready', { durationMs: Date.now() - this.startedAt, pool: this._pool(), poolSize: this.poolSize });
      this._startHeartbeat();
      this.onPhase('ready');
    } catch (err) {
      const cause = err?.name === 'AggregateError' && Array.isArray(err.errors) && err.errors.length ? err.errors[0] : err;
      this.totals.errors += 1;
      this._log('relay_start_failed', { durationMs: Date.now() - this.startedAt, error: this._safeError(cause), pool: this._pool() });
      this.stop('start_failed');
      throw friendlyConnectionError(cause);
    }
  }

  /** 当前仍缺多少条待命/握手中的连接；已分配的 busy 连接不计入池容量。 */
  _poolDeficit() { const p = this._pool(); return Math.max(0, this.poolSize - p.idle - p.connecting); }

  /** 按当前缺口补足 WSS 连接池；失败由 _onPoolFailure 退避后再次调度。 */
  _ensurePool() {
    if (this.stopped || !this.ready) return;
    const missing = this._poolDeficit();
    for (let i = 0; i < missing; i++) {
      this._spawn().catch((err) => this._onPoolFailure(err));
    }
  }

  /** 单条待命连接失败：记录原因，按 1/2/4/8/15 秒退避补位；只有全池确实为空才交给上层重建。 */
  _onPoolFailure(err) {
    if (this.stopped || !this.ready) return;
    this.fillFailures += 1;
    const delayMs = Math.min(1000 * (2 ** Math.min(this.fillFailures - 1, 4)), 15000);
    this._log('pool_refill_failed', { error: this._safeError(err), failures: this.fillFailures, nextDelayMs: delayMs, pool: this._pool() });
    if (this.sockets.size === 0) { this._signalLost(err); return; }
    this._scheduleRefill(delayMs);
  }

  /** 合并短时间内的补位请求，避免多个失败同时堆出一批重复重试。 */
  _scheduleRefill(delayMs) {
    if (this.stopped || !this.ready || this.fillTimer) return;
    this.fillTimer = setTimeout(() => { this.fillTimer = null; this._ensurePool(); }, Math.max(0, delayMs));
    this.fillTimer.unref?.();
  }

  /** 建立一条新的待命 WSS 连接；open 后返回，错误会在 start 阶段被拒绝。 */
  _spawn() {
    if (this.stopped) return Promise.resolve();
    const sockId = ++this.socketSeq;
    const beginAt = Date.now();
    this._log('socket_connecting', { sock: sockId, pool: this._pool() });
    let ws;
    try {
      ws = new WebSocket(this.wsUrl, {
        headers: { Authorization: `Bearer ${this.token}` },
        perMessageDeflate: false,
        handshakeTimeout: 10_000,
        maxPayload: 64 * 1024 * 1024,
      });
      ws.binaryType = 'nodebuffer';
    } catch (err) {
      this.totals.errors += 1;
      this._log('socket_error', { sock: sockId, phase: 'construct', code: err?.code ?? null, error: this._safeError(err), pool: this._pool() });
      return Promise.reject(err);
    }
    const queue = new MessageQueue();
    ws._relayQueue = queue;
    ws._assigned = false;
    ws._logId = sockId;
    ws._relayRx = 0;
    ws._relayTx = 0;
    ws._opened = false;
    this.sockets.add(ws);
    let opened = false;
    let openedResolve;
    let openedReject;
    let settled = false;
    const openedPromise = new Promise((resolve, reject) => { openedResolve = resolve; openedReject = reject; });
    const failOpen = (err) => {
      if (settled) return;
      settled = true;
      openedReject(err);
    };
    ws.once('open', () => {
      opened = true;
      ws._opened = true;
      if (this.stopped) { try { ws.terminate(); } catch { /* 已关闭 */ } return; }
      settled = true;
      this.fillFailures = 0;
      this._log('socket_open', { sock: sockId, durationMs: Date.now() - beginAt, pool: this._pool() });
      openedResolve(ws);
    });
    ws.on('unexpected-response', (req, res) => {
      const status = res?.statusCode ?? 0;
      ws._rejectedLogged = true;
      const err = new Error(`Unexpected server response: ${status}`);
      this.totals.errors += 1;
      this._log('socket_handshake_rejected', { sock: sockId, status, phase: 'handshake', error: this._safeError(err) });
      failOpen(err);
      try { res?.resume(); } catch { /* 忽略 */ }
      try { req?.destroy?.(); } catch { /* 忽略 */ }
    });
    ws.on('error', (err) => {
      failOpen(err);
      if (ws._rejectedLogged) return;
      this.totals.errors += 1;
      this._log('socket_error', { sock: sockId, phase: ws._assigned ? 'assigned' : ws._opened ? 'idle' : 'handshake', code: err?.code ?? null, error: this._safeError(err), pool: this._pool() });
    });
    ws.on('message', (data, isBinary) => {
      const buf = toBuffer(data);
      this._noteTraffic(ws, 'rx', buf.length);
      if (!queue.push({ buf, isBinary })) {
        ws.terminate();
        return;
      }
      if (!ws._assigned) {
        ws._assigned = true;
        // 待命连接被中继选中后立刻补一条新的，保证池容量不随使用而减少。
        if (this.ready) this._spawnStandby(); else this.pendingReplacements += 1;
        void this._serveAssigned(ws);
      }
    });
    ws.on('close', (code, reason) => {
      this.sockets.delete(ws);
      queue.close(new Error('relay-connection-closed'));
      failOpen(new Error('relay-connection-closed'));
      this._log('socket_closed', {
        sock: sockId, opened, wasAssigned: !!ws._assigned,
        code: Number.isInteger(code) ? code : null,
        reason: describeError(toBuffer(reason ?? '').toString('utf8'), this.token),
        lifetimeMs: Date.now() - beginAt, rxBytes: ws._relayRx ?? 0, txBytes: ws._relayTx ?? 0, pool: this._pool(),
      });
      if (!ws._assigned && opened && !this.stopped) {
        if (this.ready) {
          if (this.sockets.size === 0) this._signalLost(new Error('all relay connections closed'));
          else this._scheduleRefill(1000);
        } else this.pendingReplacements += 1;
      }
      if (ws._assigned && this.ready && this.sockets.size === 0) {
        this._signalLost(new Error('all relay connections closed'));
      }
    });
    return openedPromise;
  }

  /** 新开一条待命连接；单条失败只退避补位，不拆已有可用链路。 */
  _spawnStandby() {
    if (this.stopped || !this.ready) return;
    this._spawn().catch((err) => this._onPoolFailure(err));
  }

  /** 通知 service.mjs 隧道已不可用，由它进行退避重建。 */
  _signalLost(err) {
    if (this.stopped || this.lost) return;
    this.lost = true;
    this._log('relay_lost', { error: this._safeError(err), uptimeMs: Date.now() - this.startedAt, pool: this._pool(), stats: { ...this.totals } });
    try { this.onExit?.(0, err); } catch { /* 忽略上层异常 */ }
  }

  /** 处理被分配的一条连接：解析第一帧并执行 HTTP 或 WebSocket 代理。 */
  async _serveAssigned(ws) {
    try {
      const first = await ws._relayQueue.next();
      if (first.isBinary) throw new Error('unexpected-binary-first-frame');
      const msg = JSON.parse(first.buf.toString('utf8'));
      if (msg?.type === 'http') await this._runHttp(ws, msg);
      else if (msg?.type === 'ws') await this._runWs(ws, msg);
      else throw new Error('unknown-relay-request-type');
    } catch (err) {
      // 连接被关闭/被服务层回收是正常结束路径，不显示为应用层错误。
      if (!this.stopped && !this.lost) {
        this._log('request_error', { sock: ws._logId, error: this._safeError(err) });
        try { await this._sendText(ws, { type: 'error' }); } catch { /* 已断开 */ }
      }
    } finally {
      try { if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(1000); } catch { /* 忽略 */ }
    }
  }

  /** 向中继发送 JSON 文本消息并累计出站 payload 字节数。 */
  async _sendText(ws, obj) { const text = JSON.stringify(obj); await sendWsFrame(ws, text, false); this._noteTraffic(ws, 'tx', Buffer.byteLength(text)); }
  /** 向中继发送二进制消息并累计出站 payload 字节数。 */
  async _sendBytes(ws, buf) { await sendWsFrame(ws, buf, true); this._noteTraffic(ws, 'tx', buf.length); }

  /** 把一条已分配的 WSS 用于普通 HTTP 请求：流式请求体、响应头、响应体与结束标记。 */
  async _runHttp(ws, msg) {
    if (typeof msg.path !== 'string' || !msg.path.startsWith('/')) throw new Error('invalid-http-path');
    const startedAt = Date.now();
    const method = String(msg.method ?? '');
    const path = safeLogPath(msg.path);
    let status = null;
    let reqBytes = 0;
    let resBytes = 0;
    let outcome = 'ok';
    let errorText = null;
    this.totals.requests += 1;
    this.totals.httpRequests += 1;
    this._log('http_start', { sock: ws._logId, method, path });
    const headers = headersFromPairs(msg.headers);
    headers.host = this.publicHost;
    let req = null;
    let finished;
    const done = new Promise((resolve, reject) => { finished = { resolve, reject }; });
    try {
      req = http.request({ host: '127.0.0.1', port: this.localPort, method: msg.method, path: msg.path, headers, agent: false }, (res) => {
        void (async () => {
          try {
            status = res.statusCode ?? 502;
            await this._sendText(ws, { type: 'http-response', status, headers: pairsFromRawHeaders(res.rawHeaders) });
            for await (const chunk of res) {
              resBytes += chunk.length;
              await this._sendBytes(ws, chunk);
            }
            await this._sendText(ws, { type: 'http-end' });
            finished.resolve();
          } catch (err) {
            try { res.destroy(); } catch { /* 忽略 */ }
            finished.reject(err);
          }
        })();
      });
      req.on('error', (err) => finished.reject(err));
      req.on('abort', () => finished.reject(new Error('request-aborted')));
      const upload = async () => {
        while (true) {
          const item = await ws._relayQueue.next();
          if (item.isBinary) {
            if (!item.buf.length) continue;
            reqBytes += item.buf.length;
            if (!req.write(item.buf)) await once(req, 'drain');
          } else {
            const ctrl = JSON.parse(item.buf.toString('utf8'));
            if (ctrl?.type === 'http-end') { req.end(); return; }
          }
        }
      };
      await Promise.all([done, upload()]);
    } catch (err) {
      outcome = 'error';
      errorText = this._safeError(err);
      this.totals.errors += 1;
      try { req?.destroy(); } catch { /* 忽略 */ }
      throw err;
    } finally {
      this._log('http_end', {
        sock: ws._logId, method, path, status, reqBytes, resBytes,
        durationMs: Date.now() - startedAt, outcome, ...(errorText ? { error: errorText } : {}),
      });
    }
  }

  /** 把一条已分配的 WSS 用于浏览器 WebSocket：先连接本机 Pocket，成功后才回复 ws-open。 */
  async _runWs(ws, msg) {
    if (typeof msg.path !== 'string' || !msg.path.startsWith('/')) throw new Error('invalid-websocket-path');
    const startedAt = Date.now();
    const path = safeLogPath(msg.path);
    let outcome = 'ok';
    let errorText = null;
    let opened = false;
    let rxBytes = 0;
    let txBytes = 0;
    let rejectedStatus = null;
    let upstreamProtocol = '';
    let upstreamCloseCode = null;
    let upstreamCloseReason = '';
    let closedByClient = false;
    this.totals.requests += 1;
    this.totals.wsSessions += 1;
    this._log('ws_start', { sock: ws._logId, path });
    const headers = headersFromPairs(msg.headers);
    headers.host = this.publicHost;
    const url = `ws://127.0.0.1:${this.localPort}${msg.path}`;
    const protocols = Array.isArray(msg.protocols) && msg.protocols.length ? msg.protocols.map(String) : undefined;
    const options = { headers, perMessageDeflate: false, handshakeTimeout: 15_000, maxPayload: 64 * 1024 * 1024 };
    let upstream = null;
    let closeResolve;
    const closed = new Promise((resolve) => { closeResolve = resolve; });
    try {
      upstream = protocols ? new WebSocket(url, protocols, options) : new WebSocket(url, options);
      upstream.binaryType = 'nodebuffer';
      let initialRejected = false;
      try {
        await new Promise((resolve, reject) => {
          upstream.once('open', () => {
            upstream.pause();
            resolve();
          });
          upstream.once('unexpected-response', (req, res) => {
            initialRejected = true;
            rejectedStatus = res?.statusCode ?? 502;
            try { res?.resume(); } catch { /* 忽略 */ }
            try { req?.destroy?.(); } catch { /* 忽略 */ }
            void this._sendText(ws, { type: 'ws-reject', status: rejectedStatus }).catch(() => {});
            reject(new Error(`upstream WebSocket rejected with ${rejectedStatus}`));
          });
          upstream.once('error', (err) => { if (!initialRejected) reject(err); });
          upstream.once('close', () => { if (!initialRejected) reject(new Error('upstream closed during handshake')); });
        });
        opened = true;
        upstreamProtocol = upstream.protocol || '';
        await this._sendText(ws, { type: 'ws-open', protocol: upstreamProtocol });
      } catch (err) {
        outcome = 'error';
        errorText = this._safeError(err);
        this.totals.errors += 1;
        try { upstream.terminate(); } catch { /* 忽略 */ }
        if (!initialRejected) await this._sendText(ws, { type: 'error', message: 'upstream websocket failed' }).catch(() => {});
        return;
      }
      upstream.on('message', (data, isBinary) => {
        const payload = toBuffer(data);
        txBytes += payload.length;
        const framed = Buffer.concat([Buffer.from([isBinary ? 1 : 2]), payload]);
        if (ws.bufferedAmount + framed.length > MAX_QUEUE_BYTES) {
          upstream.terminate();
          closeResolve();
          return;
        }
        void this._sendBytes(ws, framed).catch(() => { try { upstream.terminate(); } catch { /* 忽略 */ } closeResolve(); });
      });
      upstream.on('close', (code, reason) => {
        const safeCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000;
        upstreamCloseCode = safeCode;
        upstreamCloseReason = describeError(toBuffer(reason).toString('utf8'), this.token);
        if (!closedByClient && safeCode !== 1000 && outcome === 'ok') { outcome = 'error'; errorText = `upstream-close:${safeCode}`; this.totals.errors += 1; }
        void this._sendText(ws, { type: 'ws-close', code: safeCode, reason: toBuffer(reason).toString('utf8').slice(0, 120) }).catch(() => {}).finally(() => closeResolve());
      });
      upstream.on('error', (err) => {
        if (opened) this._log('ws_upstream_error', { sock: ws._logId, code: err?.code ?? null, error: this._safeError(err) });
      });
      if (upstream.readyState === WebSocket.CLOSED) closeResolve();
      else upstream.resume();
      void (async () => {
        try {
          while (true) {
            const item = await ws._relayQueue.next();
            if (item.isBinary) {
              if (!item.buf.length) continue;
              const flag = item.buf[0];
              const payload = item.buf.subarray(1);
              rxBytes += payload.length;
              if (flag === 1) await sendWsFrame(upstream, payload, true);
              else if (flag === 2) await sendWsFrame(upstream, payload.toString('utf8'), false);
            } else {
              const ctrl = JSON.parse(item.buf.toString('utf8'));
              if (ctrl?.type === 'ws-client-close') { closedByClient = true; upstream.close(1000); break; }
            }
          }
        } catch (err) {
          if (outcome === 'ok') { outcome = 'error'; errorText = this._safeError(err); this.totals.errors += 1; }
          if (!closedByClient) { try { upstream.terminate(); } catch { /* 忽略 */ } }
          closeResolve();
        }
      })();
      await closed;
      try { upstream.terminate(); } catch { /* 已关闭 */ }
    } catch (err) {
      if (outcome === 'ok') { outcome = 'error'; errorText = this._safeError(err); this.totals.errors += 1; }
      try { upstream?.terminate(); } catch { /* 忽略 */ }
      throw err;
    } finally {
      this._log('ws_end', {
        sock: ws._logId, path, opened, rxBytes, txBytes, durationMs: Date.now() - startedAt, outcome,
        clientClosed: closedByClient, upstreamProtocol, upstreamStatus: rejectedStatus, upstreamCloseCode, upstreamCloseReason,
        ...(errorText ? { error: errorText } : {}),
      });
    }
  }

  /** 停止客户端：关掉全部待命与正在转发的连接；这是主动关闭，不触发退出回调。 */
  stop(reason = 'stop') {
    if (this.stopped) return;
    this.stopped = true;
    this._stopHeartbeat();
    if (this.fillTimer) { clearTimeout(this.fillTimer); this.fillTimer = null; }
    this._log('relay_stop', { reason, uptimeMs: Date.now() - this.startedAt, pool: this._pool(), stats: { ...this.totals } });
    for (const ws of [...this.sockets]) {
      try { ws.terminate(); } catch { /* 已关闭 */ }
    }
    this.sockets.clear();
  }
}

/**
 * 启动自建中继客户端（不依赖 SSH）。
 * Args: endpoint HTTPS origin（如 https://203.0.113.10:18444）；relayToken 服务器接入密钥；
 *       port 本机 Pocket 代理端口；signal 取消信号；onPhase 进度回调（starting→ready）；
 *       poolSize 预先建立的空闲 WSS 数量；onExit 运行期失联回调。
 * Returns: { url, kill(), onExit(cb) }，与 cloudflared 隧道结果保持同一契约。
 */
export async function startSelfHostedTunnel({ endpoint, relayToken, port, signal, onPhase = () => {}, poolSize, onExit = null }) {
  const url = new URL(normalizeSelfHostedEndpoint(endpoint));
  endpoint = url.origin;
  if (typeof relayToken !== 'string' || !/^[A-Za-z0-9_-]{32,256}$/.test(relayToken)) throw new Error('自建中继接入密钥未配置或格式不对 | relay access key missing or invalid');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('本机 Pocket 代理端口无效 | invalid local proxy port');
  const envPool = Number(process.env.DSH_POCKET_RELAY_POOL);
  const size = Number.isInteger(poolSize) && poolSize > 0 ? poolSize : Number.isInteger(envPool) && envPool >= 1 && envPool <= 32 ? envPool : DEFAULT_POOL_SIZE;
  if (signal?.aborted) throw new Error('已取消 | cancelled');
  let exitCallback = onExit;
  const relay = new SelfHostedRelay({ endpoint, token: relayToken, publicHost: url.host, localPort: port, poolSize: size, onPhase, onExit: (code, err) => { exitCallback?.(code, err); } });
  const onAbort = () => relay.stop('abort');
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await relay.start();
  } catch (err) {
    signal?.removeEventListener('abort', onAbort);
    throw err;
  }
  return {
    url: endpoint,
    kill: () => { signal?.removeEventListener('abort', onAbort); relay.stop('kill'); },
    /** 注册运行期失联回调（service.mjs 用它自动重建）；若已失联立即触发。 */
    onExit: (cb) => { exitCallback = cb; if (relay.lost) queueMicrotask(() => cb(0)); },
  };
}
