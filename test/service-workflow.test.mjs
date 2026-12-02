import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WeighbridgeService } from '../src/service.mjs';
import { runDemo, demoSummary, buildDemoActions } from '../src/demo.mjs';
import { ErrorCode, DomainError } from '../src/errors.mjs';

test('内置 demo 全流程：重复去重、放行、换板、复称、离场拒绝、范围放行', async () => {
  const { service, trace } = await runDemo();
  const summary = demoSummary({ service, trace });

  // 三个预期的业务拒绝都被脚本捕获且 code 正确
  const codes = summary.expectedRefusals.map(e => e.code);
  assert.ok(codes.includes(ErrorCode.NO_STATION_CAPACITY), '应有复称位容量拒绝');
  const backfillRefusals = summary.expectedRefusals.filter(e => e.code === ErrorCode.CANNOT_BACKFILL_OLD_READING);
  assert.equal(backfillRefusals.length, 2, '离场后改派与执行各被拒绝一次');

  // WO-D1：掉头重复的前组被合并，总重 21，组合皮重 8，净 13，已放行
  const wo1 = service.getOrder('WO-D1');
  assert.equal(wo1.status, 'released');
  assert.equal(wo1.gross, 21);
  assert.equal(wo1.tare.mode, 'combination-exact');
  assert.equal(wo1.tare.exact, 8);
  assert.equal(wo1.net.exact, 13);
  const frontGroup = wo1.coverage.groups.front;
  assert.equal(frontGroup.confirmedWeight, 9);
  assert.deepEqual(frontGroup.duplicateReadingIds, ['D1-F2']);
  assert.equal(service.releases.get('REL-001').status, 'released');

  // 配对事件核验为掉头重复
  const pair = service.pairClaims.find(p => p.a === 'D1-F1');
  assert.equal(pair.verdict.classification, 'turn-back-duplicate');

  // 换板后旧组合凭证不可用，HT-1 单独皮重沿用，PB-2 只有范围 → [8,10]
  const creds = service.queryCredentials('D1');
  // D1 最终配置是 HT-1+PB-2
  assert.equal(creds.config.plateId, 'PB-2');
  assert.deepEqual(creds.tare.interval, { min: 8, max: 10 });
  assert.ok(creds.tare.rejected.some(r => r.subject === 'HT-1+PB-1'));

  // WO-D2：两组复称后完整，总重 22，净范围 [12,14]，范围放行
  const wo2 = service.getOrder('WO-D2');
  assert.equal(wo2.status, 'released');
  assert.equal(wo2.gross, 22);
  assert.equal(wo2.tare.mode, 'components-range');
  assert.deepEqual(wo2.net.interval, { min: 12, max: 14 });
  assert.equal(service.releases.get('REL-002').status, 'released-range');

  // 复称工单最终完成且记录站点与读数
  const j1 = service.getJob('RW-J1');
  const j2 = service.getJob('RW-J2');
  assert.equal(j1.status, 'done');
  assert.equal(j1.stationId, 'RW-1');
  assert.equal(j2.status, 'done');
  assert.equal(j2.stationId, 'RW-2');
  assert.ok(j1.readingId && j2.readingId);

  // 冲突列表最终为空（全部补齐/放行）
  assert.equal(service.conflicts().length, 0);

  // D3：只换牵引头，PB-1 单独皮重可跨车头复用
  const d3 = service.queryCredentials('D3');
  assert.equal(d3.tare.plateTareReusableAcrossTractors, true);
  assert.deepEqual(d3.tare.interval, { min: 3, max: null });
  assert.deepEqual(d3.tare.missing, ['HT-2']);

  // 脚本步骤数与动作定义一致，且没有未预期的失败
  assert.equal(trace.length, buildDemoActions().length);
  const unexpected = trace.filter(s => !s.ok &&
    ![ErrorCode.NO_STATION_CAPACITY, ErrorCode.CANNOT_BACKFILL_OLD_READING].includes(s.error?.code));
  assert.deepEqual(unexpected, [], JSON.stringify(unexpected, null, 2));
});

test('容量规则：同一复称位满员后拒绝新分配', () => {
  const svc = new WeighbridgeService({ seedStations: false, maxWithGross: 100 });
  svc.addStation({ id: 'S1', capacity: 1 });
  svc.registerPart({ id: 'T', kind: 'tractor', tare: 1, signature: [1] });
  svc.registerPart({ id: 'P', kind: 'plate', tare: 1, signature: [2] });
  svc.registerRig({ id: 'R', tractorId: 'T', plateId: 'P' });
  svc.requestWeigh({ rigId: 'R', workOrderId: 'WO' });
  const j1 = svc.createReweighJob({ orderId: 'WO', groupRole: 'front', jobId: 'J1' });
  svc.assignReweigh('J1', 'S1');
  const j2 = svc.createReweighJob({ orderId: 'WO', groupRole: 'rear', jobId: 'J2' });
  assert.throws(() => svc.assignReweigh('J2', 'S1'),
    e => e instanceof DomainError && e.code === ErrorCode.NO_STATION_CAPACITY);
  // 改派到第二个站点成功
  svc.addStation({ id: 'S2', capacity: 1 });
  const assigned = svc.assignReweigh('J2', 'S2');
  assert.equal(assigned.stationId, 'S2');
  assert.equal(svc.getJob('J2').history[0].action, 'assign');
  assert.equal(svc.getJob('J2').history[0].to, 'S2');
});

test('车件离场后不能改派/执行补旧读数；重新到场后可新称', () => {
  const svc = new WeighbridgeService({ seedStations: false });
  svc.addStation({ id: 'S1', capacity: 2 });
  svc.registerPart({ id: 'T', kind: 'tractor', signature: [1] });
  svc.registerPart({ id: 'P', kind: 'plate', signature: [2] });
  svc.registerRig({ id: 'R', tractorId: 'T', plateId: 'P' });
  svc.requestWeigh({ rigId: 'R', workOrderId: 'WO' });
  const job = svc.createReweighJob({ orderId: 'WO', groupRole: 'rear', jobId: 'J' });
  svc.assignReweigh('J', 'S1');
  svc.departPart('P');
  assert.equal(svc.getJob('J').status, 'blocked');
  assert.throws(() => svc.assignReweigh('J', 'S1'),
    e => e.code === ErrorCode.CANNOT_BACKFILL_OLD_READING);
  assert.throws(() => svc.executeReweigh('J', { id: 'OLD', rig: 'R', direction: '+', axles: [2], weight: 9 }),
    e => e.code === ErrorCode.CANNOT_BACKFILL_OLD_READING);
  // 重新到场后执行一条“当前”新读数即可完成
  svc.returnPart('P');
  const out = svc.executeReweigh('J', { id: 'NEW', rig: 'R', direction: '+', axles: [2], weight: 9, time: 1234 });
  assert.equal(out.job.status, 'done');
  assert.equal(out.reading.source, 'reweigh');
  assert.equal(out.reading.time, 1234);
});

test('重量冲突会定位组并由复称读数取代争议读数', () => {
  const svc = new WeighbridgeService({ seedStations: false });
  svc.addStation({ id: 'S1', capacity: 2 });
  svc.registerPart({ id: 'T', kind: 'tractor', tare: 1, signature: [1] });
  svc.registerPart({ id: 'P', kind: 'plate', tare: 1, signature: [4] });
  svc.registerRig({ id: 'R', tractorId: 'T', plateId: 'P' });
  svc.requestWeigh({ rigId: 'R', workOrderId: 'WO' });
  svc.ingestReading({ id: 'r1', rig: 'R', direction: '+', axles: [1], weight: 5 }); // front
  svc.ingestReading({ id: 'p1', rig: 'R', direction: '+', axles: [4], weight: 10 }); // rear
  svc.ingestReading({ id: 'p2', rig: 'R', direction: '-', axles: [4], weight: 11 }); // rear 冲突
  let order = svc.getOrder('WO');
  assert.equal(order.status, 'conflict');
  const mismatch = order.conflicts.find(c => c.code === ErrorCode.WEIGHT_MISMATCH);
  assert.ok(mismatch && mismatch.role === 'rear');
  // 建 rear 复称并执行一致读数
  const job = svc.createReweighJob({ orderId: 'WO', groupRole: 'rear', jobId: 'JR' });
  svc.assignReweigh('JR', 'S1');
  svc.executeReweigh('JR', { id: 'p3', rig: 'R', direction: '+', axles: [4], weight: 10 });
  order = svc.getOrder('WO');
  assert.equal(order.status, 'weighing-complete');
  assert.equal(order.gross, 15); // 5 + 10（争议的 11 被取代）
  assert.ok(svc.readings.find(r => r.id === 'p2').superseded === true);
});

test('挂接变更后旧工单被标记 superseded，不能用旧配置放行或复称', () => {
  const svc = new WeighbridgeService({ seedStations: false, maxWithGross: 100 });
  svc.addStation({ id: 'S1', capacity: 2 });
  svc.registerPart({ id: 'T', kind: 'tractor', tare: 2, signature: [1] });
  svc.registerPart({ id: 'P1', kind: 'plate', tare: 3, signature: [4] });
  svc.registerPart({ id: 'P2', kind: 'plate', tare: 4, signature: [5] });
  svc.registerRig({ id: 'R', tractorId: 'T', plateId: 'P1' });
  svc.requestWeigh({ rigId: 'R', workOrderId: 'WO-OLD' });
  svc.ingestReading({ id: 'f', rig: 'R', direction: '+', axles: [1], weight: 6 });
  svc.ingestReading({ id: 'r', rig: 'R', direction: '+', axles: [4], weight: 10 });
  const job = svc.createReweighJob({ orderId: 'WO-OLD', groupRole: 'front', jobId: 'J-OLD' });
  svc.assignReweigh('J-OLD', 'S1');
  svc.swapPlate('R', 'P2');
  assert.equal(svc.getOrder('WO-OLD').superseded, true);
  assert.throws(() => svc.issueRelease('WO-OLD'), e => e.code === ErrorCode.COUPLING_CHANGED);
  assert.throws(() => svc.executeReweigh('J-OLD', { id: 'x', rig: 'R', axles: [1], weight: 6 }),
    e => e.code === ErrorCode.COUPLING_CHANGED);
  // 新配置需要新工单；旧读数不跨挂接复用
  svc.requestWeigh({ rigId: 'R', workOrderId: 'WO-NEW' });
  const fresh = svc.getOrder('WO-NEW');
  assert.deepEqual(fresh.missingGroups.map(g => g.role).sort(), ['front', 'rear']);
});

test('超总重上限产生 OVER_GROSS 冲突且不能放行', () => {
  const svc = new WeighbridgeService({ seedStations: false, maxWithGross: 16 });
  svc.registerPart({ id: 'T', kind: 'tractor', tare: 2, signature: [2, 3] });
  svc.registerPart({ id: 'P', kind: 'plate', tare: 3, signature: [4] });
  svc.registerRig({ id: 'V', tractorId: 'T', plateId: 'P' });
  svc.requestWeigh({ rigId: 'V', workOrderId: 'WO' });
  svc.ingestReading({ id: 'a', rig: 'V', direction: '+', axles: [2, 3], weight: 6 });
  svc.ingestReading({ id: 'c', rig: 'V', direction: '+', axles: [4], weight: 11 }); // 总 17
  const order = svc.getOrder('WO');
  assert.equal(order.gross, 17);
  assert.equal(order.compliance.withinLimit, false);
  assert.ok(order.conflicts.some(c => c.code === ErrorCode.OVER_GROSS));
  assert.throws(() => svc.issueRelease('WO'), e => e.code === ErrorCode.RELEASE_NOT_SUPPORTED);
});

test('装卸登记进入工单货物台账', () => {
  const svc = new WeighbridgeService();
  svc.registerPart({ id: 'T', kind: 'tractor' });
  svc.registerPart({ id: 'P', kind: 'plate' });
  svc.registerRig({ id: 'R', tractorId: 'T', plateId: 'P' });
  svc.requestWeigh({ rigId: 'R', workOrderId: 'WO' });
  svc.registerCargo('WO', { kind: 'load', item: 'A', weight: 10 });
  svc.registerCargo('WO', { kind: 'unload', item: 'A', weight: 4 });
  const order = svc.getOrder('WO');
  assert.equal(order.cargoSummary.loadWeight, 10);
  assert.equal(order.cargoSummary.unloadWeight, 4);
  assert.equal(order.cargoSummary.netCargoWeight, 6);
});

test('镜像 controls.unmeasuredAfterCouple：挂接后只称 front，冲突精确定位 rear 组', () => {
  const svc = new WeighbridgeService({ seedStations: false });
  svc.registerPart({ id: 'T', kind: 'tractor', tare: 2, signature: [2, 3] });
  svc.registerPart({ id: 'Q', kind: 'plate', tare: null, signature: [4] });
  svc.registerRig({ id: 'v2', tractorId: 'T', plateId: 'Q' });
  svc.requestWeigh({ rigId: 'v2', workOrderId: 'WO-V2' });
  // 挂接之后只有前组（牵引头轮组）压秤
  svc.ingestReading({ id: 'f1', rig: 'v2', direction: '+', axles: [2, 3], weight: 6 });
  const order = svc.getOrder('WO-V2');
  assert.deepEqual(order.missingGroups.map(g => g.role), ['rear']);
  const conflict = order.conflicts.find(c => c.code === ErrorCode.MISSING_GROUP && c.role === 'rear');
  assert.ok(conflict, '应生成 rear 缺测冲突');
  assert.equal(conflict.partId, 'Q');
  assert.equal(conflict.action.type, 'reweigh');
  const job = svc.createReweighJob({ orderId: 'WO-V2', groupRole: 'rear', jobId: 'RW-REAR' });
  assert.equal(job.partId, 'Q');
  assert.equal(job.groupRole, 'rear');
});
