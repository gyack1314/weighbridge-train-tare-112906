import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const caseFile = fileURLToPath(new URL('../inputs/case.json', import.meta.url));

function runCli(args, cwd) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 30000 });
}

test('analyze 内置案例输出规范 JSON 且结论正确', () => {
  const got = runCli(['analyze', caseFile]);
  assert.equal(got.status, 0, got.stderr);
  const out = JSON.parse(got.stdout);
  assert.equal(out.command, 'analyze');
  assert.equal(out.file, caseFile);
  const r = out.report;
  assert.equal(r.rigs.v1.gross, 16);
  assert.equal(r.rigs.v1.releaseEligible, true);
  assert.equal(r.rigs.v1.tare.exact, 5);
  assert.deepEqual(r.rigs.v2.missingGroups.map(g => g.role), ['front']);
  assert.ok(r.conflicts.some(c => c.code === 'MISSING_GROUP' && c.role === 'front'));
});

test('analyze 默认使用内置 inputs/case.json（从临时目录启动）', () => {
  const got = runCli(['analyze'], tmpdir());
  assert.equal(got.status, 0, got.stderr);
  const out = JSON.parse(got.stdout);
  assert.match(out.file, /inputs\/case\.json$/);
});

test('replay 回放事件：Q 皮重凭证入册，v2 皮重变为 6，lookup v1 为 5', () => {
  const got = runCli(['replay', caseFile]);
  assert.equal(got.status, 0, got.stderr);
  const out = JSON.parse(got.stdout);
  assert.equal(out.eventResults.length, 6);
  assert.ok(out.eventResults.every(e => e.ok), JSON.stringify(out.eventResults.filter(e => !e.ok)));
  const q = out.state.credentials.find(c => c.subject === 'Q');
  assert.equal(q.weight, 4);
  // 回放后的分析使用了新凭证簿
  assert.equal(out.analysis.rigs.v2.tare.exact, 6);
  const lookup = out.eventResults[5].result;
  assert.equal(lookup.rigId, 'v1');
  assert.equal(lookup.tare.exact, 5);
  // request v2 产生的工单定位 front 缺测
  const wo = out.state.orders[0];
  assert.equal(wo.rigId, 'v2');
  assert.deepEqual(wo.missingGroups.map(g => g.role), ['front']);
});

test('demo 命令成功并包含三类关键拒绝码与两份放行', () => {
  const got = runCli(['demo']);
  assert.equal(got.status, 0, got.stderr);
  const out = JSON.parse(got.stdout);
  const codes = out.summary.expectedRefusals.map(e => e.code);
  assert.ok(codes.includes('NO_STATION_CAPACITY'));
  assert.ok(codes.filter(c => c === 'CANNOT_BACKFILL_OLD_READING').length >= 2);
  assert.equal(out.summary.releases.length, 2);
  assert.equal(out.summary.releases[0].status, 'released');
  assert.equal(out.summary.releases[1].status, 'released-range');
});

test('script 命令执行 JSON 动作数组文件', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'wb-cli-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'actions.json');
  await writeFile(file, JSON.stringify([
    { op: 'registerPart', part: { id: 'A', kind: 'tractor', tare: 1, signature: [1] } },
    { op: 'registerPart', part: { id: 'B', kind: 'plate', tare: 2, signature: [2] } },
    { op: 'registerRig', rig: { id: 'R', tractorId: 'A', plateId: 'B' } },
    { op: 'request', rigId: 'R', workOrderId: 'W' },
    { op: 'weigh', rigId: 'R', group: 'front', weight: 4 },
    { op: 'weigh', rigId: 'R', group: 'rear', weight: 6 },
    { op: 'release', orderId: 'W' },
  ]));
  const got = runCli(['script', file]);
  assert.equal(got.status, 0, got.stderr);
  const out = JSON.parse(got.stdout);
  assert.ok(out.trace.every(s => s.ok), JSON.stringify(out.trace.filter(s => !s.ok)));
  assert.equal(out.snapshot.releases[0].gross, 10);
  assert.equal(out.snapshot.releases[0].net.exact, 7);
});

test('未知命令与损坏资料以非零退出并给出信息', () => {
  const bad = runCli(['nope']);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /未知命令/);

  const missing = runCli(['analyze', '/nonexistent/case.json']);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /找不到资料路径/);
});

test('help 输出包含全部子命令', () => {
  const got = runCli(['help']);
  assert.equal(got.status, 0);
  for (const cmd of ['analyze', 'replay', 'demo', 'script', 'serve', 'inspect']) {
    assert.match(got.stdout, new RegExp(cmd));
  }
});
