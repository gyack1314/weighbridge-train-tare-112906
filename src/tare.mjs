// Tare credentials and combination tare resolution.
//
// Rules (from the task brief):
//  * A tare voucher may only be used for the actually-empty plate+tractor
//    combination it was issued for.  A combination voucher for (T, P) can
//    never be deducted from (T, Q).
//  * Reusing a plate's tare after swapping the tractor requires a SEPARATE
//    standalone credential for that plate (and symmetrically for a tractor).
//  * When part of the empty weight is unknown / bounded, the overall tare and
//    net weight can still be reported as a supportable interval.

import { DomainError, ErrorCode } from './errors.mjs';

/**
 * A weight interval.  `lo`/`hi` are numbers; `null` means unbounded on that
 * side (used for a part with no credential at all: empty weight is >= 0).
 * @typedef {{lo: number|null, hi: number|null}} Interval
 */

export const UNKNOWN_INTERVAL = Object.freeze({ lo: 0, hi: null });

export function exactInterval(value) {
  const v = Number(value);
  if (!Number.isFinite(v) || v < 0) {
    throw new DomainError(ErrorCode.BAD_INPUT, '皮重必须是不小于 0 的数值', { value });
  }
  return { lo: v, hi: v };
}

export function boundedInterval(min, max) {
  const lo = min == null ? 0 : Number(min);
  const hi = max == null ? null : Number(max);
  if (!Number.isFinite(lo) || (hi != null && (!Number.isFinite(hi) || hi < lo))) {
    throw new DomainError(ErrorCode.BAD_INPUT, '皮重范围无效', { min, max });
  }
  return { lo, hi };
}

/** Add intervals; null upper bounds stay unbounded. */
export function sumIntervals(intervals) {
  let lo = 0;
  let hi = 0;
  let unboundedHi = false;
  for (const interval of intervals) {
    if (!interval) continue;
    lo += interval.lo ?? 0;
    if (interval.hi == null) unboundedHi = true;
    else hi += interval.hi;
  }
  return { lo, hi: unboundedHi ? null : hi };
}

/** Gross minus tare interval -> net interval (order reverses). */
export function subtractInterval(gross, tare) {
  const g = Number(gross);
  const lo = tare.hi == null ? null : g - tare.hi;
  const hi = g - tare.lo;
  return { lo, hi };
}

/** Serialize an interval for JSON (Infinity would become null). */
export function intervalToJSON(interval) {
  return { min: interval.lo, max: interval.hi };
}

function credentialKey(cred) {
  if (cred.scope === 'combination') {
    return `combination:${cred.tractorId}|${cred.plateId}`;
  }
  return `part:${cred.partId}`;
}

/**
 * In-memory credential book.  Credentials are immutable records; adding a
 * conflicting exact credential for the same subject raises.
 */
export class CredentialBook {
  constructor() {
    /** @type {Map<string, object>} */
    this.credentials = new Map();
    this._seq = 0;
  }

  /**
   * Add a tare credential.
   * @param {object} cred
   * @param {'part'|'combination'} cred.scope
   * @param {string} [cred.partId] for scope 'part'
   * @param {string} [cred.tractorId] [cred.plateId] for scope 'combination'
   * @param {number|{min:number,max:number}} cred.value exact weight or bounds
   * @param {string} [cred.source]
   * @param {string} [cred.id]
   */
  add(cred) {
    const record = this._normalize(cred);
    const key = credentialKey(record);
    const existing = this.credentials.get(key);
    if (existing && existing.interval.lo === existing.interval.hi &&
        record.interval.lo === record.interval.hi &&
        existing.interval.lo !== record.interval.lo) {
      throw new DomainError(
        ErrorCode.CREDENTIAL_CONFLICT,
        `同一空载身份存在互相冲突的皮重凭证：${key}（${existing.interval.lo} ≠ ${record.interval.lo}）`,
        { subject: key, existing: existing.interval.lo, incoming: record.interval.lo },
      );
    }
    if (!record.id) record.id = `TARE-${String(++this._seq).padStart(3, '0')}`;
    record.addedAt = record.addedAt ?? null;
    this.credentials.set(key, record);
    return record;
  }

  _normalize(cred) {
    if (!cred || typeof cred !== 'object') {
      throw new DomainError(ErrorCode.BAD_INPUT, '皮重凭证必须是对象');
    }
    const scope = cred.scope ?? (cred.tractorId && cred.plateId ? 'combination' : 'part');
    let interval;
    if (cred.interval) {
      interval = { lo: cred.interval.lo ?? 0, hi: cred.interval.hi };
    } else if (cred.value && typeof cred.value === 'object') {
      interval = boundedInterval(cred.value.min, cred.value.max);
    } else if (cred.min != null || cred.max != null) {
      interval = boundedInterval(cred.min, cred.max);
    } else if (cred.value != null) {
      interval = exactInterval(cred.value);
    } else {
      throw new DomainError(ErrorCode.BAD_INPUT, '皮重凭证缺少重量 value');
    }

    if (scope === 'combination') {
      if (!cred.tractorId || !cred.plateId) {
        throw new DomainError(ErrorCode.BAD_INPUT, '组合皮重凭证必须给出 tractorId 与 plateId');
      }
      return {
        id: cred.id ?? null,
        scope,
        tractorId: String(cred.tractorId),
        plateId: String(cred.plateId),
        interval,
        source: cred.source ?? 'unknown',
        note: cred.note ?? null,
      };
    }
    if (!cred.partId) {
      throw new DomainError(ErrorCode.BAD_INPUT, '车件皮重凭证必须给出 partId');
    }
    return {
      id: cred.id ?? null,
      scope: 'part',
      partId: String(cred.partId),
      interval,
      source: cred.source ?? 'unknown',
      note: cred.note ?? null,
    };
  }

  partCredential(partId) {
    return this.credentials.get(`part:${partId}`) ?? null;
  }

  combinationCredential(tractorId, plateId) {
    return this.credentials.get(`combination:${tractorId}|${plateId}`) ?? null;
  }

  list() {
    return Array.from(this.credentials.values());
  }

  /**
   * Resolve the tare of an actual (tractor, plate) empty combination.
   * @returns {TareResolution}
   */
  resolve(tractorId, plateId) {
    const combo = this.combinationCredential(tractorId, plateId);
    const tractorCred = this.partCredential(tractorId);
    const plateCred = this.partCredential(plateId);

    const rejected = [];
    // Combination vouchers are identity-locked: any other combination
    // credential (e.g. the previous plate on the same tractor) is not usable.
    for (const cred of this.credentials.values()) {
      if (cred.scope === 'combination' &&
          !(cred.tractorId === String(tractorId) && cred.plateId === String(plateId))) {
        rejected.push({
          id: cred.id,
          subject: `${cred.tractorId}+${cred.plateId}`,
          reason: 'combination-subject-mismatch',
          message: `组合凭证对应实际空载 ${cred.tractorId}+${cred.plateId}，不能用于 ${tractorId}+${plateId}`,
        });
      }
    }

    if (combo) {
      return {
        tractorId: String(tractorId),
        plateId: String(plateId),
        mode: combo.interval.lo === combo.interval.hi ? 'combination-exact' : 'combination-range',
        exact: combo.interval.lo === combo.interval.hi ? combo.interval.lo : null,
        interval: { ...combo.interval },
        sources: [summarizeCred(combo)],
        missing: [],
        standalone: { tractor: Boolean(tractorCred), plate: Boolean(plateCred) },
        rejected,
      };
    }

    const componentIntervals = [
      tractorCred ? tractorCred.interval : UNKNOWN_INTERVAL,
      plateCred ? plateCred.interval : UNKNOWN_INTERVAL,
    ];
    const interval = sumIntervals(componentIntervals);
    const missing = [];
    if (!tractorCred) missing.push(String(tractorId));
    if (!plateCred) missing.push(String(plateId));

    const exact = interval.lo === interval.hi ? interval.lo : null;
    return {
      tractorId: String(tractorId),
      plateId: String(plateId),
      mode: exact != null ? 'components-exact' : 'components-range',
      exact,
      interval,
      sources: [
        tractorCred ? summarizeCred(tractorCred) : { scope: 'part', partId: String(tractorId), status: 'unknown' },
        plateCred ? summarizeCred(plateCred) : { scope: 'part', partId: String(plateId), status: 'unknown' },
      ],
      missing,
      standalone: { tractor: Boolean(tractorCred), plate: Boolean(plateCred) },
      rejected,
      // The plate's tare may only be carried to a new tractor when a
      // standalone plate credential exists.
      plateTareReusableAcrossTractors: Boolean(plateCred),
      tractorTareReusableAcrossPlates: Boolean(tractorCred),
    };
  }
}

/** Serialize a resolved tare for JSON output. */
export function serializeTare(tare) {
  return {
    mode: tare.mode,
    exact: tare.exact,
    interval: intervalToJSON(tare.interval),
    sources: tare.sources,
    missing: tare.missing,
    standalone: tare.standalone,
    plateTareReusableAcrossTractors: tare.plateTareReusableAcrossTractors ?? null,
    rejected: tare.rejected.map(r => ({ id: r.id, subject: r.subject, reason: r.reason })),
  };
}

function summarizeCred(cred) {
  if (cred.scope === 'combination') {
    return {
      id: cred.id,
      scope: 'combination',
      subject: `${cred.tractorId}+${cred.plateId}`,
      weight: cred.interval.lo === cred.interval.hi ? cred.interval.lo : null,
      range: intervalToJSON(cred.interval),
      source: cred.source,
    };
  }
  return {
    id: cred.id,
    scope: 'part',
    partId: cred.partId,
    weight: cred.interval.lo === cred.interval.hi ? cred.interval.lo : null,
    range: intervalToJSON(cred.interval),
    source: cred.source,
  };
}

/**
 * Re-evaluate credential reuse after a coupling swap.
 * @param {CredentialBook} book
 * @param {{from:{tractorId:string,plateId:string}, to:{tractorId:string,plateId:string}}} swap
 */
export function evaluateSwapReuse(book, swap) {
  const before = book.resolve(swap.from.tractorId, swap.from.plateId);
  const after = book.resolve(swap.to.tractorId, swap.to.plateId);
  const carried = [];
  const dropped = [];

  if (swap.from.tractorId === swap.to.tractorId) {
    const cred = book.partCredential(swap.to.tractorId);
    carried.push({
      kind: 'tractor-part-tare',
      partId: swap.to.tractorId,
      reusable: Boolean(cred),
      basis: cred ? 'standalone-tractor-credential' : 'no-standalone-credential',
      resolution: cred ? summarizeCred(cred) : null,
    });
  }
  if (swap.from.plateId === swap.to.plateId) {
    const cred = book.partCredential(swap.to.plateId);
    carried.push({
      kind: 'plate-part-tare',
      partId: swap.to.plateId,
      reusable: Boolean(cred),
      basis: cred ? 'standalone-plate-credential' : 'no-standalone-credential',
      resolution: cred ? summarizeCred(cred) : null,
    });
  }
  for (const source of before.sources) {
    if (source.scope === 'combination') {
      dropped.push({
        credentialId: source.id,
        subject: source.subject,
        reason: 'combination-voucher-locked-to-old-empty-pair',
      });
    }
  }
  for (const rejected of after.rejected) {
    if (rejected.subject === `${swap.from.tractorId}+${swap.from.plateId}`) {
      dropped.push({ credentialId: rejected.id, subject: rejected.subject, reason: rejected.message });
    }
  }
  return { from: before, to: after, carried, dropped };
}
