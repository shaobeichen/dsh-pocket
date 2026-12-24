import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { apply } from '../lib/index.js';
import { POCKET_ENDPOINTS } from '../client/api.js';

async function waitFor(check, message) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await setTimeout(10);
  }
  assert.fail(message);
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-pocket-entry-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  const disposers = [];
  t.after(async () => {
    for (const dispose of disposers.reverse()) await dispose();
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    await rm(dir, { recursive: true, force: true });
  });
  let starts = 0;
  let restores = 0;
  let relayStops = 0;
  const originalInfo = console.info;
  t.mock.method(console, 'info', (message, ...args) => {
    if (message.includes('public tunnel auto-restored')) restores += 1;
    originalInfo(message, ...args);
  });
  const marker = (home = dir) => join(home, 'dsh-pocket', 'tunnel-auto.json');
  const hasMarker = async (home) => /"at"\s*:/.test(await readFile(marker(home), 'utf8').catch(() => ''));

  function mount({ desktop = false, home } = {}) {
    let handler;
    let proxyReady = false;
    let disposed = false;
    let cleanup;
    const ctx = {
      webServer: { port: 3080 },
      connection: { rpc: { handle: (_channel, fn) => { handler = fn; return () => {}; } } },
      get: (name) => desktop && name === 'desktopProfiles' ? {} : undefined,
      logger: () => ({
        info(message) { if (message.includes('proxy ready')) proxyReady = true; },
        warn() {}, error() {},
      }),
      effect: (callback) => { cleanup = callback(); },
    };
    // Keep the real entry, service, RPC and filesystem. Only the network/process
    // boundaries are replaced; no service or persistence home is injected by default.
    apply(ctx, {}, {
      ...(home === undefined ? {} : { home }),
      createProxy: async () => ({ port: 3081, close: async () => {} }),
      startTunnel: async () => {
        starts += 1;
        return { url: 'https://example.trycloudflare.com', kill() {} };
      },
      startSelfHostedTunnel: async ({ endpoint }) => {
        starts += 1;
        return { url: endpoint, kill() { relayStops += 1; } };
      },
      lanIPv4: () => '192.168.1.2',
      lanCandidates: async () => ['192.168.1.2'],
      encodeQr: async () => 'data:qr',
    });
    const dispose = async () => { if (!disposed) { disposed = true; await cleanup(); } };
    disposers.push(dispose);
    return {
      ready: () => waitFor(() => proxyReady, 'entry did not start its proxy'),
      call: (endpoint, payload = {}) => handler(endpoint, payload),
      dispose,
    };
  }
  return { dir, mount, hasMarker, starts: () => starts, restores: () => restores, relayStops: () => relayStops };
}

for (const desktop of [false, true]) {
  test(`plugin entry persists and restores tunnels using DSH_HOME (desktop=${desktop})`, async (t) => {
    const f = await fixture(t);
    const first = f.mount({ desktop });
    await first.ready();
    const started = await first.call(POCKET_ENDPOINTS.tunnelStart, { disclaimer: true });
    assert.equal(started.ok, true);
    assert.equal(f.starts(), 1);
    await waitFor(() => f.hasMarker(), 'production entry did not persist the tunnel marker in DSH_HOME');
    await first.dispose();
    assert.equal(await f.hasMarker(), true, 'unloading keeps the restoration marker');

    const restarted = f.mount({ desktop });
    await restarted.ready();
    await waitFor(() => f.restores() === 1, 'new entry did not finish restoring the previous tunnel');
    assert.equal(f.starts(), 2);
    const stopped = await restarted.call(POCKET_ENDPOINTS.tunnelStop);
    assert.equal(stopped.ok, true);
    await waitFor(async () => !await f.hasMarker(), 'manual stop did not clear the marker');
    await restarted.dispose();
  });
}

test('plugin entry preserves an explicit persistence home override', async (t) => {
  const f = await fixture(t);
  const override = join(f.dir, 'override');
  const entry = f.mount({ home: override });
  await entry.ready();
  assert.equal((await entry.call(POCKET_ENDPOINTS.tunnelStart, { disclaimer: true })).ok, true);
  await waitFor(() => f.hasMarker(override), 'explicit persistence home was not used');
  assert.equal(await f.hasMarker(), false, 'DSH_HOME must not replace an explicit home');
});

test('切换公网模式停止旧隧道并保留配对，切回后可直接开启', async (t) => {
  const f = await fixture(t);
  const entry = f.mount({ desktop: true });
  await entry.ready();
  const { tunnelSetConfig, tunnelStart } = POCKET_ENDPOINTS;
  const relay = 'https://relay.example.test:18444';
  const key = 'relay-test-key'.padEnd(32, '_');
  assert.equal((await entry.call(tunnelSetConfig, { mode: 'selfhosted', pairing: `${relay}/#key=${key}` })).ok, true);
  const start = () => entry.call(tunnelStart, { disclaimer: true });
  const running = await start();
  assert.equal(running.ok, true);
  assert.equal(running.value.tunnelUrl, relay);
  assert.equal(running.value.tunnelQr, 'data:qr');
  await waitFor(() => f.hasMarker(), '开启公网后应写入恢复标记');

  const invalid = await entry.call(tunnelSetConfig, { mode: 'named', hostname: 'invalid' });
  assert.equal(invalid.ok, false);
  assert.equal(f.relayStops(), 0);

  for (const mode of ['named', 'quick', 'selfhosted']) {
    const switched = await entry.call(tunnelSetConfig, { mode });
    assert.equal(switched.ok, true);
    const { tunnelConfig, tunnelRunning, tunnelUrl, tunnelQr, activeTunnelMode, tunnelState } = switched.value;
    assert.equal(tunnelConfig.mode, mode);
    assert.equal(tunnelConfig.endpoint, relay);
    assert.equal(tunnelConfig.relayTokenSet, true);
    assert.equal(tunnelRunning, false);
    assert.equal(tunnelUrl, null);
    assert.equal(tunnelQr, null);
    assert.equal(activeTunnelMode, null);
    assert.equal(tunnelState.phase, 'idle');
  }
  assert.equal(f.relayStops(), 1);
  assert.equal(f.starts(), 1);
  await waitFor(async () => !await f.hasMarker(), '切换模式后应清除恢复标记');
  assert.equal((await entry.call(tunnelStart)).ok, false);
  assert.equal((await start()).value.tunnelUrl, relay);
  assert.equal(f.starts(), 2);

  const unchanged = await entry.call(tunnelSetConfig, { mode: 'selfhosted', pairing: '' });
  assert.equal(unchanged.ok, true);
  assert.equal(unchanged.value.tunnelUrl, relay);
  assert.equal(f.relayStops(), 1);
});
