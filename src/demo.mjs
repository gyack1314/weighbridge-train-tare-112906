// End-to-end drill scenario with NEW simulated vehicle parts.
//
// The script is plain JSON-action protocol (same protocol accepted by
// `cli.mjs script`), so an external driver can replay or extend it.  It covers:
//   - registering new tractors/plates with signatures and tare credentials
//   - synthetic weighings, U-turn duplicate detection and pair verification
//   - coupling / plate swap and credential reuse re-evaluation
//   - work orders, cargo registration and release
//   - conflict localization to a specific axle group
//   - scarce re-weigh stations, reassignment and capacity refusal
//   - departed plate: reassignment/execution cannot backfill old readings
//   - return-to-yard re-weigh completion and range release
//   - tractor-only swap: standalone plate tare reuse with partial unknown tare

import { WeighbridgeService } from './service.mjs';

export function buildDemoActions() {
  return [
    { op: 'registerPart', label: '登记新牵引头 HT-1（皮重 4，前组签名 [2,4]）',
      part: { id: 'HT-1', kind: 'tractor', name: '演练牵引头 HT-1', tare: 4, signature: [2, 4] } },
    { op: 'registerPart', label: '登记新载车板 PB-1（单独皮重凭证 3，后组签名 [5]）',
      part: { id: 'PB-1', kind: 'plate', name: '载车板 PB-1', tare: 3, signature: [5] } },
    { op: 'registerPart', label: '登记新载车板 PB-2（皮重仅有范围凭证 [4,6]，签名 [6,2]）',
      part: { id: 'PB-2', kind: 'plate', name: '载车板 PB-2', tare: null, tareRange: { min: 4, max: 6 }, signature: [6, 2] } },
    { op: 'addStation', label: '启用复称位 RW-1（容量 1）', station: { id: 'RW-1', name: '复称位 A', capacity: 1 } },
    { op: 'addStation', label: '启用复称位 RW-2（容量 1）', station: { id: 'RW-2', name: '复称位 B', capacity: 1 } },

    { op: 'registerRig', label: '挂接车组 D1 = HT-1 + PB-1', rig: { id: 'D1', tractorId: 'HT-1', plateId: 'PB-1' } },
    { op: 'presentCombinationTare', label: '提交 D1 实际空载组合凭证（HT-1+PB-1=8）',
      tractorId: 'HT-1', plateId: 'PB-1', value: 8, source: 'drill-certificate' },

    { op: 'request', label: '为 D1 开立称量/装卸工单 WO-D1', rigId: 'D1', workOrderId: 'WO-D1' },
    { op: 'weigh', label: '前组正向压秤 9（签名 [2,4]）',
      rigId: 'D1', group: 'front', direction: '+', weight: 9, id: 'D1-F1' },
    { op: 'weigh', label: '掉头后前组反向再压 9（观察签名 [4,2]，同一组轮）',
      rigId: 'D1', group: 'front', direction: '-', weight: 9, id: 'D1-F2' },
    { op: 'pair', label: '登记 a/b 式配对事件并要求信号核验', rigId: 'D1', a: 'D1-F1', b: 'D1-F2' },
    { op: 'weigh', label: '后组 PB-1 正向压秤 12（签名 [5]）',
      rigId: 'D1', group: 'rear', direction: '+', weight: 12, id: 'D1-R1' },
    { op: 'cargo', label: '装卸登记：装入演练集装箱 13', orderId: 'WO-D1', kind: 'load', item: '演练集装箱', weight: 13 },
    { op: 'release', label: '领取 WO-D1 放行（总重 21，组合皮重 8，净 13）', orderId: 'WO-D1' },

    { op: 'swapPlate', label: '放行后运输队换板 PB-1 → PB-2，重新评估凭据', rigId: 'D1', plateId: 'PB-2' },
    { op: 'query', label: '查询换板后 D1 当前凭据（组合凭证失效，HT-1 可沿用，PB-2 为范围皮重）', rigId: 'D1' },

    { op: 'request', label: '为新挂接 D1(HT-1+PB-2) 开立 WO-D2；挂接后两组均未称', rigId: 'D1', workOrderId: 'WO-D2' },
    { op: 'createReweigh', label: '定位缺失的 front 组并建复称 RW-J1', orderId: 'WO-D2', group: 'front', jobId: 'RW-J1' },
    { op: 'assignReweigh', label: 'RW-J1 改派/分配到 RW-1', jobId: 'RW-J1', stationId: 'RW-1' },
    { op: 'createReweigh', label: '定位缺失的 rear 组并建复称 RW-J2', orderId: 'WO-D2', group: 'rear', jobId: 'RW-J2' },
    { op: 'assignReweigh', label: '尝试把 RW-J2 也分到已满的 RW-1（应被容量规则拒绝）', jobId: 'RW-J2', stationId: 'RW-1' },
    { op: 'assignReweigh', label: '改派 RW-J2 到空闲的 RW-2', jobId: 'RW-J2', stationId: 'RW-2' },

    { op: 'depart', label: 'PB-2 载车板离开停靠区', partId: 'PB-2', note: '演练离场' },
    { op: 'assignReweigh', label: '车板已离开仍尝试改派 RW-J2 到 RW-1（应拒绝，禁止补旧读数）', jobId: 'RW-J2', stationId: 'RW-1' },
    { op: 'executeReweigh', label: '车板离场后尝试执行 RW-J2（应拒绝）', jobId: 'RW-J2', weight: 13 },
    { op: 'executeReweigh', label: '牵引头 HT-1 仍在场，执行 RW-J1 前组复称 9', jobId: 'RW-J1', weight: 9 },

    { op: 'returnPart', label: 'PB-2 重新到场，RW-J2 解除阻塞', partId: 'PB-2' },
    { op: 'executeReweigh', label: '执行 RW-J2 后组复称 13（新读数）', jobId: 'RW-J2', weight: 13 },
    { op: 'release', label: '按当前称量与范围皮重签发范围放行 WO-D2（总重 22，净范围 12–14）', orderId: 'WO-D2', allowRange: true },

    { op: 'registerPart', label: '登记备用牵引头 HT-2（皮重不明）', part: { id: 'HT-2', kind: 'tractor', name: '备用牵引头 HT-2' } },
    { op: 'registerRig', label: '只换牵引头：D3 = HT-2 + PB-1', rig: { id: 'D3', tractorId: 'HT-2', plateId: 'PB-1' } },
    { op: 'query', label: '查询 D3：PB-1 有单独皮重凭证可复用，HT-2 不明 → 总体范围 [3,∞)', rigId: 'D3' },
  ];
}

/**
 * Create a service with the drill world and run the script.
 * @param {object} [options]
 */
export async function runDemo(options = {}) {
  const service = new WeighbridgeService({ maxWithGross: options.maxWithGross ?? 30, seedStations: false });
  // The script adds its own stations with explicit capacities.
  const actions = options.actions ?? buildDemoActions();
  const trace = await service.runScript(actions, { continueOnError: true });
  return { service, trace, actions };
}

/** Compact, assertion-friendly summary of the demo run. */
export function demoSummary({ service, trace }) {
  const byOp = (op) => trace.filter(s => s.op === op);
  return {
    steps: trace.length,
    expectedRefusals: trace
      .filter(s => !s.ok)
      .map(s => ({ index: s.index, op: s.op, code: s.error?.code, message: s.error?.message })),
    orders: service.listOrders().map(o => ({
      id: o.id, rigId: o.rigId, config: o.config, status: o.status,
      gross: o.gross, net: o.net, tareMode: o.tare?.mode,
      releaseId: o.releaseId, missingGroups: o.missingGroups,
    })),
    releases: service.listReleases().map(r => ({
      id: r.id, orderId: r.orderId, status: r.status, gross: r.gross,
      tare: r.tare?.exact ?? r.tare?.interval ?? null, net: r.net,
    })),
    jobs: service.listJobs().map(j => ({
      id: j.id, orderId: j.orderId, groupRole: j.groupRole, partId: j.partId,
      stationId: j.stationId, status: j.status, readingId: j.readingId,
    })),
    stations: service.listStations(),
    conflicts: service.conflicts(),
    credentials: service.book.list().map(c => ({
      id: c.id, scope: c.scope,
      subject: c.scope === 'combination' ? `${c.tractorId}+${c.plateId}` : c.partId,
      weight: c.interval.lo === c.interval.hi ? c.interval.lo : null,
      range: { min: c.interval.lo, max: c.interval.hi },
    })),
  };
}
