// issue #265：上游 dsh web 绑定非 loopback 地址时，可通过环境变量指定。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { upstreamHost } from '../lib/ip.mjs';

test('issue #265: upstreamHost 默认为 127.0.0.1，环境变量可覆盖', () => {
  const saved = process.env.DSH_POCKET_UPSTREAM_HOST;
  try {
    delete process.env.DSH_POCKET_UPSTREAM_HOST;
    assert.equal(upstreamHost(), '127.0.0.1');
    process.env.DSH_POCKET_UPSTREAM_HOST = '10.10.10.100';
    assert.equal(upstreamHost(), '10.10.10.100');
    process.env.DSH_POCKET_UPSTREAM_HOST = '  ';
    assert.equal(upstreamHost(), '127.0.0.1', '空串回退默认');
  } finally {
    if (saved === undefined) delete process.env.DSH_POCKET_UPSTREAM_HOST;
    else process.env.DSH_POCKET_UPSTREAM_HOST = saved;
  }
});

test('issue #265: 插件与 CLI 都从 ip.mjs 取上游地址（源码守卫）', () => {
  const svc = readFileSync(new URL('../lib/service.mjs', import.meta.url), 'utf8');
  assert.match(svc, /upstream:\s*\{\s*host:\s*upstreamHost\(\)/, '插件模式用 upstreamHost()');
  const bin = readFileSync(new URL('../bin/dsh-pocket.mjs', import.meta.url), 'utf8');
  assert.match(bin, /host:\s*upstreamHost\(\)/, 'CLI 模式用 upstreamHost()');
});
