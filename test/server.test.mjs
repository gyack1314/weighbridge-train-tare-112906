import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApiServer, listen as listenApi } from '../src/server.mjs';
import { WeighbridgeService } from '../src/service.mjs';
import { buildDemoActions } from '../src/demo.mjs';

async function withServer(fn) {
  const service = new WeighbridgeService({ seedStations: false, maxWithGross: 30 });
  const server = createApiServer(service);
  const address = await listenApi(server, 0, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  try {
    await fn(base, service);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function jsonFetch(base, path, options = {}) {
  const res = await fetch(base + path, {
    headers: { 'content-type': 'application/json' },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body };
}

test('健康检查与状态查询', async () => {
  await withServer(async (base) => {
    const health = await jsonFetch(base, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    const state = await jsonFetch(base, '/api/state');
    assert.equal(state.status, 200);
    assert.ok(Array.isArray(state.body.parts));
  });
});

test('HTTP 驱动新车件称量→工单→放行', async () => {
  await withServer(async (base) => {
    let r = await jsonFetch(base, '/api/parts', { method: 'POST', body: { id: 'T1', kind: 'tractor', tare: 2, signature: [2, 3] } });
    assert.equal(r.status, 201);
    r = await jsonFetch(base, '/api/parts', { method: 'POST', body: { id: 'P1', kind: 'plate', tare: 3, signature: [4] } });
    assert.equal(r.status, 201);
    r = await jsonFetch(base, '/api/rigs', { method: 'POST', body: { id: 'R1', tractorId: 'T1', plateId: 'P1' } });
    assert.equal(r.status, 201);
    r = await jsonFetch(base, '/api/orders', { method: 'POST', body: { rigId: 'R1', workOrderId: 'WO1' } });
    assert.equal(r.status, 201);
    r = await jsonFetch(base, '/api/weigh', { method: 'POST', body: { rigId: 'R1', group: 'front', direction: '+', weight: 6 } });
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.reading.axles, [2, 3]);
    r = await jsonFetch(base, '/api/weigh', { method: 'POST', body: { rigId: 'R1', group: 'front', direction: '-', weight: 6 } });
    assert.deepEqual(r.body.reading.axles, [3, 2]);
    r = await jsonFetch(base, '/api/weigh', { method: 'POST', body: { rigId: 'R1', group: 'rear', weight: 10 } });
    assert.equal(r.status, 201);
    r = await jsonFetch(base, '/api/orders');
    const wo = r.body.find(o => o.id === 'WO1');
    assert.equal(wo.gross, 16);
    assert.equal(wo.status, 'weighing-complete');
    r = await jsonFetch(base, '/api/orders/WO1/release', { method: 'POST', body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.body.release.gross, 16);
    assert.equal(r.body.release.net.exact, 11);
  });
});

test('HTTP 错误返回 409 与稳定错误码', async () => {
  await withServer(async (base) => {
    const r = await jsonFetch(base, '/api/reweigh/NOPE/assign', { method: 'POST', body: { stationId: 'S1' } });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'UNKNOWN_JOB');
    const notFound = await jsonFetch(base, '/api/nope');
    assert.equal(notFound.status, 404);
  });
});

test('/api/script 可运行完整 demo 动作脚本并返回轨迹', async () => {
  await withServer(async (base) => {
    const r = await jsonFetch(base, '/api/script', { method: 'POST', body: { actions: buildDemoActions() } });
    assert.equal(r.status, 200);
    assert.equal(r.body.trace.length, buildDemoActions().length);
    const codes = r.body.trace.filter(s => !s.ok).map(s => s.error.code);
    assert.ok(codes.includes('NO_STATION_CAPACITY'));
    assert.ok(codes.filter(c => c === 'CANNOT_BACKFILL_OLD_READING').length >= 2);
    assert.equal(r.body.snapshot.releases.length, 2);
  });
});
