// High-level offline analysis of a synthetic case bundle.
// Combines signal-based coverage with the credential book and lane limits to
// produce the current-credential / release picture for every rig.

import { analyzeCoverage } from './coverage.mjs';
import { CredentialBook, intervalToJSON, subtractInterval, serializeTare } from './tare.mjs';
import { ErrorCode } from './errors.mjs';

/**
 * Seed a CredentialBook from the case `tows` registry.  Non-null `tare`
 * values are standalone component (part) credentials; `null` means the part's
 * empty weight is not certified yet.
 */
export function credentialBookFromCase(caseData) {
  const book = new CredentialBook();
  for (const [partId, info] of Object.entries(caseData.tows ?? {})) {
    const value = info?.tare;
    if (value != null) {
      book.add({
        scope: 'part',
        partId,
        value,
        source: 'case-registry',
        note: info.note ?? '资料登记的明确空载皮重',
      });
    }
  }
  return book;
}

/**
 * Build the static analysis report for a parsed case.
 * @param {object} caseData
 * @param {object} [options]
 * @param {CredentialBook} [options.credentialBook]
 * @param {number} [options.maxWithGross] override lane limit
 */
export function analyzeCase(caseData, options = {}) {
  const book = options.credentialBook ?? credentialBookFromCase(caseData);
  const maxWithGross = options.maxWithGross ?? caseData.lane?.maxWithGross ?? null;

  const pairClaims = options.pairClaims ?? (caseData.events ?? [])
    .filter(e => Array.isArray(e) && e[0] === 'pair')
    .map(e => ({ rigId: e[1], a: e[2], b: e[3], source: 'case-event' }));

  const coverage = analyzeCoverage({
    reports: caseData.reports ?? [],
    catalog: caseData.spacing ?? { front: [2, 3], rear: [4] },
    pairClaims,
    rigs: caseData.rigs ?? {},
  });

  const rigs = {};
  const credentialQueries = {};
  const globalConflicts = [...coverage.conflicts];

  for (const [rigId, rigView] of Object.entries(coverage.rigCoverage)) {
    const config = rigView.config;
    let tareResolution = null;
    let net = null;
    let compliance = null;
    let releaseEligible = false;
    const extraConflicts = [];

    if (config) {
      tareResolution = book.resolve(config.tractorId, config.plateId);
      credentialQueries[rigId] = serializeTare(tareResolution);

      if (rigView.gross != null) {
        if (tareResolution.exact != null) {
          net = { exact: rigView.gross - tareResolution.exact, interval: null };
        } else {
          net = {
            exact: null,
            interval: intervalToJSON(subtractInterval(rigView.gross, tareResolution.interval)),
          };
        }
        if (maxWithGross != null) {
          compliance = {
            maxWithGross,
            gross: rigView.gross,
            withinLimit: rigView.gross <= maxWithGross,
            margin: maxWithGross - rigView.gross,
          };
          if (rigView.gross > maxWithGross) {
            extraConflicts.push({
              code: ErrorCode.OVER_GROSS,
              rigId,
              gross: rigView.gross,
              maxWithGross,
              message: `车组 ${rigId} 总重 ${rigView.gross} 超过上限 ${maxWithGross}，需定位并复称相关轴组`,
              action: { type: 'reweigh-all', rigId },
            });
          }
        }
        // A release needs complete, duplicate-free coverage and an exact tare
        // for the actual combination.  Partial tare yields a range release
        // instead (handled by the live service).
        releaseEligible =
          rigView.coverage === 'complete' &&
          tareResolution.exact != null &&
          (compliance == null || compliance.withinLimit);
      }
    }

    rigs[rigId] = {
      ...rigView,
      tare: tareResolution ? serializeTare(tareResolution) : null,
      net,
      compliance,
      releaseEligible,
      releaseBlockers: releaseBlockers(rigView, tareResolution, compliance),
    };
    globalConflicts.push(...extraConflicts);
  }

  return {
    schema: 'weighbridge-case-analysis/v1',
    lane: caseData.lane ?? null,
    maxWithGross,
    coverage: {
      groups: coverage.groups.map(g => ({
        rigId: g.rigId, role: g.role, canonical: g.canonical, partId: g.partId,
        status: g.status, confirmedWeight: g.confirmedWeight,
        duplicateReadingIds: g.duplicates.map(d => d.id),
        conflict: g.conflict,
      })),
      pairVerdicts: coverage.pairVerdicts,
      totals: coverage.totals,
    },
    rigs,
    credentials: {
      book: book.list().map(cred => ({
        id: cred.id, scope: cred.scope,
        subject: cred.scope === 'combination' ? `${cred.tractorId}+${cred.plateId}` : cred.partId,
        weight: cred.interval.lo === cred.interval.hi ? cred.interval.lo : null,
        range: intervalToJSON(cred.interval),
        source: cred.source,
      })),
      queries: credentialQueries,
    },
    events: summarizeEvents(caseData.events ?? []),
    controlsCrossCheck: crossCheckControls(caseData.controls, coverage, book),
    conflicts: dedupeConflicts(globalConflicts),
  };
}

function releaseBlockers(rigView, tare, compliance) {
  const blockers = [];
  if (rigView.coverage !== 'complete') {
    blockers.push({
      code: ErrorCode.MISSING_GROUP,
      message: '称量段不完整，缺少轴组：' + rigView.missingGroups.map(g => `${g.role}(${g.partId ?? '?'})`).join('、'),
      missingGroups: rigView.missingGroups,
    });
  }
  if (tare && tare.exact == null) {
    blockers.push({
      code: ErrorCode.TARE_UNKNOWN,
      message: '实际空载组合的皮重尚未完全明确：' + tare.missing.join('、') + '（可先查总体范围）',
      missingParts: tare.missing,
      interval: intervalToJSON(tare.interval),
    });
  }
  if (compliance && !compliance.withinLimit) {
    blockers.push({ code: ErrorCode.OVER_GROSS, message: `总重 ${compliance.gross} 超过上限 ${compliance.maxWithGross}` });
  }
  const unresolved = (rigView.groups ? Object.values(rigView.groups) : [])
    .filter(g => g.status === 'conflict');
  for (const g of unresolved) {
    blockers.push({ code: ErrorCode.WEIGHT_MISMATCH, role: g.role, message: g.conflict?.message });
  }
  return blockers;
}

function summarizeEvents(events) {
  return events.map((event, index) => {
    const [type, ...args] = event;
    return { index, type, args };
  });
}

function dedupeConflicts(conflicts) {
  const seen = new Set();
  const out = [];
  for (const c of conflicts) {
    const key = [c.code, c.rigId ?? '', c.role ?? '', c.readingIds?.join('|') ?? c.readingId ?? '', c.gross ?? ''].join(':');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/**
 * Cross-check the generator-side `controls` annotations against what the
 * signal rules actually derive.  The engine never trusts controls for its
 * verdicts; this section makes the correspondence auditable.
 */
export function crossCheckControls(controls, coverage, book) {
  if (!controls || typeof controls !== 'object') return null;
  const result = {};

  if (Array.isArray(controls.turnBack)) {
    const [a, b] = controls.turnBack;
    const verdict = coverage.pairVerdicts.find(v =>
      (v.a === a && v.b === b) || (v.a === b && v.b === a));
    result.turnBack = {
      declared: controls.turnBack,
      derived: verdict ? { verdict: verdict.verdict, classification: verdict.classification, valid: verdict.valid } : null,
      matches: verdict?.verdict === 'same-wheel-group' && verdict.classification === 'turn-back-duplicate',
    };
  }

  if (Array.isArray(controls.differentAxle)) {
    const [a, c] = controls.differentAxle;
    const verdict = coverage.pairVerdicts.find(v =>
      (v.a === a && v.b === c) || (v.a === c && v.b === a));
    result.differentAxle = {
      declared: controls.differentAxle,
      derived: verdict ? { verdict: verdict.verdict, classification: verdict.classification, valid: verdict.valid } : null,
      matches: verdict?.verdict === 'distinct-wheel-groups',
    };
  }

  if (Array.isArray(controls.unmeasuredAfterCouple)) {
    // For each declared unmeasured role after a coupling, report which rigs
    // actually lack a confirmed group of that role in the data.  Live scripted
    // scenarios (cli demo / script) exercise the same gap with a fresh order
    // window where no post-couple reading exists.
    const gaps = [];
    for (const role of controls.unmeasuredAfterCouple) {
      for (const [rigId, view] of Object.entries(coverage.rigCoverage)) {
        const group = view.groups?.[role];
        if (!group || group.status !== 'confirmed') {
          gaps.push({
            role,
            rigId,
            status: group?.status ?? 'missing',
            partId: group?.partId ?? view.config?.[role === 'front' ? 'tractorId' : 'plateId'] ?? null,
            conflictCode: coverage.conflicts.find(c => c.rigId === rigId && c.role === role)?.code ?? null,
          });
        }
      }
    }
    result.unmeasuredAfterCouple = { declared: controls.unmeasuredAfterCouple, observedGaps: gaps };
  }

  return result;
}
