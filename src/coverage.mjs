// Coverage analysis: decide which wheel groups a set of scale readings actually
// covers, using axle-order signatures, crossing direction and ordering/interval
// evidence.
//
// Core invariants enforced here:
//   1. Two readings of the same (rig coupling, axle-group role) are repeated
//      pressings of ONE physical wheel group and must be collapsed before the
//      total is summed.  A U-turn reverses the observed signature and the
//      weight usually agrees.
//   2. Distinct roles (front/tractor group vs rear/plate group) are the
//      multi-segment confirmation of one complete rig gross.
//   3. Segments from different coupling epochs are never combined.

import {
  canonicalSignature,
  matchRole,
  signatureKey,
  weightsEqual,
} from './signatures.mjs';
import { ErrorCode } from './errors.mjs';

const DEFAULT_WEIGHT_EPS = 1e-9;

/**
 * @typedef {Object} GroupFinding
 * @property {string} rigId
 * @property {string} role
 * @property {number[]} canonical
 * @property {string|null} partId
 * @property {Array<object>} readings
 * @property {string} status 'confirmed'|'conflict'
 * @property {number|null} confirmedWeight
 * @property {Array<object>} duplicates
 * @property {object|null} conflict
 */

function readingTime(r) {
  if (r.time != null) return Number(r.time);
  if (r.seq != null) return Number(r.seq);
  return r.__index ?? 0;
}

/**
 * Verify a `pair` correlation claim against the sensor signals.
 * @returns {object} verdict
 */
export function verifyPairClaim(claim, byId) {
  const a = byId.get(claim.a);
  const b = byId.get(claim.b);
  if (!a || !b) {
    return {
      kind: 'pair-claim', rigId: claim.rigId, a: claim.a, b: claim.b,
      verdict: 'unknown-reading', valid: false,
      reason: 'pair 事件引用了不存在的读数',
    };
  }
  const ca = canonicalSignature(a);
  const cb = canonicalSignature(b);
  const sameShape = signatureKey(ca) === signatureKey(cb);
  const oppositeDirection = String(a.direction) !== String(b.direction);
  const weightAgree = weightsEqual(a.weight, b.weight);
  const gap = intervalGap(a, b);

  if (sameShape) {
    return {
      kind: 'pair-claim', rigId: claim.rigId, a: claim.a, b: claim.b,
      verdict: 'same-wheel-group', valid: true,
      classification: oppositeDirection ? 'turn-back-duplicate' : 'repeat-pressing',
      evidence: {
        canonicalA: ca, canonicalB: cb,
        directionA: a.direction, directionB: b.direction,
        oppositeDirection, weightA: a.weight, weightB: b.weight, weightAgree, gap,
      },
      reason: oppositeDirection
        ? '两条读数经方向归一后轴距签名相同、方向相反且重量一致：同一组轮掉头后重复压秤'
        : '两条读数归一后签名相同：同一组轮重复压秤',
    };
  }
  return {
    kind: 'pair-claim', rigId: claim.rigId, a: claim.a, b: claim.b,
    verdict: 'distinct-wheel-groups', valid: true,
    classification: 'complementary-segments',
    evidence: {
      canonicalA: ca, canonicalB: cb,
      directionA: a.direction, directionB: b.direction,
      weightA: a.weight, weightB: b.weight, gap,
    },
    reason: '两条读数的归一签名分属不同轴组：它们是同一车组的不同轮组段，可拼接总重',
  };
}

function intervalGap(a, b) {
  const ta = readingTime(a);
  const tb = readingTime(b);
  return Number.isFinite(ta) && Number.isFinite(tb) ? Math.abs(tb - ta) : null;
}

/**
 * Cluster readings of one (rig, role) into a single confirmed group finding.
 */
function buildGroupFinding({ rigId, role, canonical, partId, readings, weightEps }) {
  const sorted = [...readings].sort((x, y) => readingTime(x) - readingTime(y) || (x.__index ?? 0) - (y.__index ?? 0));
  const weights = sorted.map(r => Number(r.weight));
  const minW = Math.min(...weights);
  const maxW = Math.max(...weights);
  const consistent = maxW - minW <= weightEps;

  const primary = sorted[0];
  const duplicates = [];
  for (let i = 1; i < sorted.length; i += 1) {
    const r = sorted[i];
    const prev = sorted[i - 1];
    const sameCanonical = signatureKey(canonicalSignature(r)) === signatureKey(canonical);
    const reversedPair = String(prev.direction) !== String(r.direction) &&
      signatureKey(canonicalSignature(prev)) === signatureKey(canonicalSignature(r));
    duplicates.push({
      id: r.id,
      direction: r.direction,
      observedAxles: r.axles,
      weight: r.weight,
      mergedInto: primary.id,
      reason: !consistent
        ? '重量不一致，不能作为同一组轮的确认值'
        : reversedPair
          ? '掉头反向重复压秤（签名反转吻合、重量一致）'
          : '同一轴组重复压秤（签名吻合、重量一致）',
      intervalGap: intervalGap(primary, r),
      sameCanonical,
    });
  }

  if (!consistent) {
    return {
      rigId, role, canonical, partId,
      readings: sorted.map(serializeReading),
      status: 'conflict',
      confirmedWeight: null,
      duplicates,
      duplicateReadingIds: duplicates.map(d => d.id),
      conflict: {
        code: ErrorCode.WEIGHT_MISMATCH,
        rigId, role, partId,
        readingIds: sorted.map(r => r.id),
        weights,
        message: `车组 ${rigId} 的 ${role} 轴组多条读数重量不一致（${weights.join(' / ')}），需要对该组补称`,
        action: { type: 'reweigh', rigId, role, partId },
      },
    };
  }

  return {
    rigId, role, canonical, partId,
    readings: sorted.map(serializeReading),
    status: 'confirmed',
    confirmedWeight: primary ? Number(primary.weight) : null,
    duplicates,
    duplicateReadingIds: duplicates.map(d => d.id),
    conflict: null,
  };
}

function serializeReading(r) {
  return {
    id: r.id,
    rig: r.rig,
    direction: r.direction,
    axles: r.axles,
    canonical: canonicalSignature(r),
    weight: r.weight,
    ...(r.seq != null ? { seq: r.seq } : {}),
    ...(r.time != null ? { time: r.time } : {}),
    ...(r.source ? { source: r.source } : {}),
    ...(r.jobId ? { jobId: r.jobId } : {}),
  };
}

/**
 * Analyse a batch of readings.
 *
 * @param {object} input
 * @param {Array<object>} input.reports raw scale reports
 * @param {Record<string, number[]>} [input.catalog] canonical signatures by role
 * @param {Array<{rigId:string,a:string,b:string,source?:string}>} [input.pairClaims]
 * @param {Record<string, [string, string]>} [input.rigs] rigId -> [tractorId, plateId]
 * @param {Record<string, 'front'|'rear'>} [input.rolePart] role -> which config slot
 * @param {string} [input.laneMaxGross] not used here; kept for call symmetry
 * @param {number} [input.weightEpsilon]
 * @returns {CoverageReport}
 */
export function analyzeCoverage(input) {
  const {
    reports = [],
    catalog = { front: [2, 3], rear: [4] },
    pairClaims = [],
    rigs = {},
    rolePart = { front: 'tractor', rear: 'plate' },
    weightEpsilon = DEFAULT_WEIGHT_EPS,
  } = input;

  const byId = new Map();
  const issues = [];
  const indexed = reports.map((report, index) => {
    const r = { ...report, __index: index };
    byId.set(r.id, r);
    return r;
  });

  // Resolve every reading to a canonical role.
  const resolved = indexed.map((r) => {
    let canonical;
    try {
      canonical = canonicalSignature(r);
    } catch (error) {
      issues.push({
        code: ErrorCode.INVALID_SIGNATURE,
        readingId: r.id,
        message: error.message,
      });
      return { reading: r, canonical: null, match: null };
    }
    const match = matchRole(canonical, catalog);
    if (!match) {
      issues.push({
        code: ErrorCode.SIGNATURE_MISMATCH,
        readingId: r.id,
        rigId: r.rig,
        canonical,
        message: `读数 ${r.id} 的归一签名 [${canonical.join(',')}] 不属于已知轴组签名，无法判断覆盖哪一组轮`,
        action: { type: 'manual-inspect', readingId: r.id },
      });
    }
    return { reading: r, canonical, match };
  });

  // Group by (rig, role).
  const buckets = new Map();
  for (const item of resolved) {
    if (!item.match) continue;
    const role = item.match.role;
    const key = `${item.reading.rig}::${role}`;
    if (!buckets.has(key)) {
      const config = rigs[item.reading.rig];
      const slot = rolePart[role] ?? null;
      const partId = config && slot ? config[slot === 'tractor' ? 0 : 1] : null;
      buckets.set(key, { rigId: item.reading.rig, role, canonical: item.match.signature, partId, readings: [] });
    }
    buckets.get(key).readings.push(item.reading);
  }

  const groups = [];
  for (const bucket of buckets.values()) {
    groups.push(buildGroupFinding({ ...bucket, weightEps: weightEpsilon }));
  }
  groups.sort((a, b) => (a.rigId < b.rigId ? -1 : a.rigId > b.rigId ? 1 : a.role < b.role ? -1 : 1));

  // Verify pair claims against signals.
  const pairVerdicts = pairClaims.map(claim => verifyPairClaim(claim, byId));

  // Assemble per-rig coverage.  Required roles are the catalog roles; a rig
  // config supplies the concrete part id for each role slot.
  const rigIds = new Set([...Object.keys(rigs), ...groups.map(g => g.rigId), ...pairClaims.map(p => p.rigId)]);
  const rigCoverage = {};
  const conflicts = [...issues.map(issue => ({ ...issue }))];

  for (const rigId of rigIds) {
    const config = rigs[rigId] ?? null;
    const rigGroups = groups.filter(g => g.rigId === rigId);
    const byRole = new Map(rigGroups.map(g => [g.role, g]));
    const requiredRoles = Object.keys(catalog);
    const groupLedger = {};
    const missingGroups = [];

    for (const role of requiredRoles) {
      const finding = byRole.get(role) ?? null;
      const slot = rolePart[role] ?? null;
      const partId = config && slot ? config[slot === 'tractor' ? 0 : 1] : null;
      if (!finding || finding.status !== 'confirmed') {
        if (!finding) {
          missingGroups.push({ role, partId, reason: '该轴组在当前挂接数据中没有任何读数' });
        } else if (finding.conflict) {
          conflicts.push(finding.conflict);
        }
        groupLedger[role] = finding ?? {
          rigId, role, canonical: catalog[role], partId,
          readings: [], status: 'missing', confirmedWeight: null, duplicates: [], conflict: null,
        };
        if (!finding) {
          conflicts.push({
            code: ErrorCode.MISSING_GROUP,
            rigId, role, partId,
            message: `车组 ${rigId}（${config ? config.join('+') : '配置未知'}）缺少 ${role} 轴组${partId ? `（车件 ${partId}）` : ''} 的有效称量，需要补称该组`,
            action: { type: 'reweigh', rigId, role, partId },
          });
        }
        continue;
      }
      groupLedger[role] = finding;
      if (finding.conflict) conflicts.push(finding.conflict);
    }

    const complete = missingGroups.length === 0 &&
      requiredRoles.every(role => byRole.get(role)?.status === 'confirmed');
    const gross = complete
      ? requiredRoles.reduce((sum, role) => sum + (byRole.get(role)?.confirmedWeight ?? 0), 0)
      : null;

    // Cross-epoch reuse warning: a reading of the same physical role under a
    // different rig/coupling must not be borrowed.
    const crossEpoch = [];
    if (!complete) {
      for (const role of requiredRoles) {
        if (byRole.has(role)) continue; // only for genuinely missing roles
        for (const other of groups) {
          if (other.role !== role || other.rigId === rigId || other.status !== 'confirmed') continue;
          const otherConfig = rigs[other.rigId];
          crossEpoch.push({
            role,
            candidateReadingId: other.readings[0]?.id ?? null,
            candidateRig: other.rigId,
            candidateWeight: other.confirmedWeight,
            candidateConfig: otherConfig ?? null,
            usable: false,
            reason: `读数属于挂接 ${other.rigId}${otherConfig ? `（${otherConfig.join('+')}）` : ''}；挂接关系已变化，不能跨挂接段拼入 ${rigId}`,
          });
        }
      }
    }

    rigCoverage[rigId] = {
      rigId,
      config: config ? { tractorId: config[0], plateId: config[1] } : null,
      coverage: complete ? 'complete' : 'incomplete',
      requiredRoles,
      groups: groupLedger,
      missingGroups: missingGroups.map(m => ({ role: m.role, partId: m.partId })),
      gross,
      crossEpochCandidates: crossEpoch,
      pairVerdicts: pairVerdicts.filter(v => v.rigId === rigId),
    };
  }

  // Duplicate/weight conflicts already pushed per group; dedupe conflict list.
  const seen = new Set();
  const uniqueConflicts = conflicts.filter((c) => {
    const key = [c.code, c.rigId ?? '', c.role ?? '', c.readingIds?.join('|') ?? c.readingId ?? ''].join(':');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return {
    catalog,
    groups,
    pairVerdicts,
    rigCoverage,
    conflicts: uniqueConflicts,
    totals: {
      readingCount: reports.length,
      resolvedCount: resolved.filter(r => r.match).length,
      duplicateReadingIds: groups.flatMap(g => g.duplicates.map(d => d.id)),
    },
  };
}
