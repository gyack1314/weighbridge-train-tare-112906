import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { analyzeCase } from '../src/analyze.mjs';
import { loadCase } from '../src/case.mjs';
import { WeighbridgeService } from '../src/service.mjs';

const caseFile = fileURLToPath(new URL('../inputs/case.json', import.meta.url));
const caseData = JSON.parse(await readFile(caseFile, 'utf8'));
const report = analyzeCase(caseData);

test('案例外层与资料入口一致', async () => {
  const loaded = await loadCase(caseFile);
  assert.equal(loaded.file, caseFile);
  assert.deepEqual(Object.keys(loaded.data).sort(),
    ['controls', 'events', 'lane', 'reports', 'rigs', 'spacing', 'tows'].sort());
});

test('a/b 经轴序+方向判定为同一前组轮掉头重复压秤', () => {
  const turnBack = report.coverage.pairVerdicts.find(v => v.a === 'a' && v.b === 'b');
  assert.ok(turnBack);
  assert.equal(turnBack.verdict, 'same-wheel-group');
  assert.equal(turnBack.classification, 'turn-back-duplicate');
  assert.equal(turnBack.evidence.oppositeDirection, true);
  assert.equal(turnBack.evidence.weightAgree, true);

  const v1Front = report.rigs.v1.groups.front;
  assert.equal(v1Front.canonical.join(','), '2,3');
  assert.equal(v1Front.status, 'confirmed');
  assert.equal(v1Front.confirmedWeight, 6);
  assert.deepEqual(v1Front.duplicateReadingIds, ['b']);
  assert.match(v1Front.duplicates[0].reason, /掉头|反向重复/);
  assert.equal(v1Front.readings[1].id, 'b');
  assert.deepEqual(v1Front.readings[1].canonical, [2, 3]);
});

test('a/c 判定为不同轴组，拼接成 v1 完整总重 16', () => {
  const different = report.coverage.pairVerdicts.find(v => v.a === 'a' && v.b === 'c');
  assert.equal(different.verdict, 'distinct-wheel-groups');
  assert.equal(different.classification, 'complementary-segments');

  const v1 = report.rigs.v1;
  assert.equal(v1.coverage, 'complete');
  assert.equal(v1.gross, 6 + 10);
  assert.equal(v1.gross, 16);
  assert.equal(v1.groups.rear.confirmedWeight, 10);
  assert.deepEqual(report.coverage.totals.duplicateReadingIds, ['b']);
});

test('不得把重复的 b 计入总重（错误求和 22 会超载，去重后 16 正好在上限）', () => {
  const naiveSum = caseData.reports.filter(r => r.rig === 'v1').reduce((s, r) => s + r.weight, 0);
  assert.equal(naiveSum, 22); // a+b+c
  const v1 = report.rigs.v1;
  assert.equal(v1.gross, 16);
  assert.deepEqual(v1.compliance, { maxWithGross: 16, gross: 16, withinLimit: true, margin: 0 });
  assert.equal(v1.releaseEligible, true);
  assert.deepEqual(v1.releaseBlockers, []);
});

test('v1 皮重 = T 2 + P 3 = 5，净载 11，凭据对应实际组合', () => {
  const v1 = report.rigs.v1;
  assert.equal(v1.tare.mode, 'components-exact');
  assert.equal(v1.tare.exact, 5);
  assert.equal(v1.net.exact, 11);
  assert.deepEqual(v1.tare.sources.map(s => s.partId).sort(), ['P', 'T']);
});

test('v2(T+Q) 只有后组 d=11，前组 T 缺测；冲突定位到 front 组', () => {
  const v2 = report.rigs.v2;
  assert.equal(v2.coverage, 'incomplete');
  assert.equal(v2.gross, null);
  assert.deepEqual(v2.missingGroups, [{ role: 'front', partId: 'T' }]);
  assert.equal(v2.groups.rear.confirmedWeight, 11);
  assert.equal(v2.groups.rear.canonical.join(','), '4');
  const conflict = report.conflicts.find(c => c.code === 'MISSING_GROUP' && c.rigId === 'v2');
  assert.ok(conflict);
  assert.equal(conflict.role, 'front');
  assert.equal(conflict.partId, 'T');
  assert.equal(conflict.action.type, 'reweigh');
});

test('v1 的前组读数 a 不能跨挂接段借给 v2（挂接已改为 T+Q）', () => {
  const v2 = report.rigs.v2;
  assert.equal(v2.crossEpochCandidates.length, 1);
  const candidate = v2.crossEpochCandidates[0];
  assert.equal(candidate.candidateReadingId, 'a');
  assert.equal(candidate.usable, false);
  assert.match(candidate.reason, /挂接关系已变化/);
});

test('presentTare Q 4 之后 Q 获得单独皮重凭据，v2 皮重可确定为 2+4=6', () => {
  // 静态 analyzeCase 使用资料初始登记（Q=null）；用回放后的凭证簿再分析一次。
  const service = new WeighbridgeService();
  service.seedCase(caseData);
  service.presentTare('Q', 4, { source: 'case-event' });
  const updated = analyzeCase(caseData, { credentialBook: service.book });
  const v2Tare = updated.rigs.v2.tare;
  assert.equal(v2Tare.exact, 6);
  assert.deepEqual(v2Tare.interval, { min: 6, max: 6 });
  assert.deepEqual(v2Tare.missing, []);
});

test('controls 中的两个轴序注解都被信号规则独立验证', () => {
  const cc = report.controlsCrossCheck;
  assert.equal(cc.turnBack.matches, true);
  assert.equal(cc.differentAxle.matches, true);
  assert.deepEqual(cc.unmeasuredAfterCouple.declared, ['rear']);
});
