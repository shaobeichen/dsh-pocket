// #238：WS 心跳必须是纯被动的——不向透传 socket 写任何字节。
// 旧实现直接在透传字节流里写 `0x89 0x00`（Ping）；大帧被 TCP 切成多段时，
// 这 2 个字节会落进未传完的帧载荷，浏览器报 1007（Could not decode a text
// frame as UTF-8）并周期性重连。这里用假 socket + mock 定时器直接断言「零写入」。
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { attachWebSocketHeartbeat } from '../lib/proxy.mjs';

class FakeSocket extends EventEmitter {
  destroyed = false;
  writes = 0;
  keepAlive = null;

  write() {
    this.writes += 1;
    return true;
  }

  setKeepAlive(enable, delayMs) {
    this.keepAlive = { enable, delayMs };
  }

  destroy() {
    this.destroyed = true;
    this.emit('close');
  }
}

test('不向透传 socket 写任何字节（#238：大帧中途注入 Ping 会损坏帧）', (t) => {
  mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => mock.timers.reset());
  const sock = new FakeSocket();
  attachWebSocketHeartbeat(sock, { intervalMs: 1000 });
  for (let i = 0; i < 40; i++) {
    mock.timers.tick(1000);
    sock.emit('data', Buffer.from([0x8a, 0x00])); // 浏览器自动回的 Pong（入站活性）
  }
  assert.equal(sock.writes, 0, '代理不得向透传字节流写任何帧');
  assert.equal(sock.destroyed, false, '有入站流量的连接不得被判成死链');
});

test('TCP keepalive 兜底开启（不依赖应用层写帧）', () => {
  const sock = new FakeSocket();
  attachWebSocketHeartbeat(sock, { intervalMs: 60_000 });
  assert.deepEqual(sock.keepAlive, { enable: true, delayMs: 30_000 });
});

test('默认连续 8 个静默周期才销毁（4 分钟，不误杀正常空闲）', (t) => {
  mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => mock.timers.reset());
  const sock = new FakeSocket();
  attachWebSocketHeartbeat(sock, { intervalMs: 1000 });
  for (let i = 0; i < 7; i++) {
    mock.timers.tick(1000);
    assert.equal(sock.destroyed, false, `第 ${i + 1} 个静默周期仍应保活`);
  }
  mock.timers.tick(1000);
  assert.equal(sock.destroyed, true, '第 8 个静默周期才销毁');
  assert.equal(sock.writes, 0, '销毁前也没有写过任何字节');
});

test('missLimit <= 0 只观测、永不主动断链', (t) => {
  mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => mock.timers.reset());
  const sock = new FakeSocket();
  attachWebSocketHeartbeat(sock, { intervalMs: 1000, missLimit: 0 });
  for (let i = 0; i < 100; i++) mock.timers.tick(1000);
  assert.equal(sock.destroyed, false, '逃生阀生效，不主动断');
});

test('close 后清理定时器（不再销毁，无定时器泄漏）', (t) => {
  mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => mock.timers.reset());
  const sock = new FakeSocket();
  attachWebSocketHeartbeat(sock, { intervalMs: 1000 });
  sock.emit('close');
  for (let i = 0; i < 20; i++) mock.timers.tick(1000);
  assert.equal(sock.destroyed, false, 'close 之后定时器已清理');
});
