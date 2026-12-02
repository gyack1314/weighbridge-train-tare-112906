// Synthetic weighbridge + coupling sensor.
//
// The simulator knows the canonical axle signature of each registered wheel
// group and can emit a scale report for a crossing in either direction
// (reversing the observed signature).  Weights are supplied by the scenario
// (or derived from a deterministic world model) so tests stay exact.

import { observedSignature } from './signatures.mjs';
import { DomainError, ErrorCode } from './errors.mjs';

let readingCounter = 0;

/**
 * A synthetic weighbridge.  It is stateless regarding business state; the
 * WeighbridgeService owns the registry and ingests the reports it produces.
 */
export class SyntheticWeighbridge {
  /**
   * @param {object} [options]
   * @param {Record<string, number[]>} [options.spacing] fleet-level catalog
   *        keyed by role ('front'/'rear').
   * @param {() => number} [options.idFactory]
   */
  constructor(options = {}) {
    this.spacing = options.spacing ?? { front: [2, 3], rear: [4] };
    this.idFactory = options.idFactory ?? (() => `SIM-R${String(++readingCounter).padStart(3, '0')}`);
  }

  /**
   * Canonical signature for a group of a rig configuration.
   * Per-part signatures win over the fleet catalog.
   *
   * @param {object} ctx
   * @param {object} ctx.service WeighbridgeService (or anything with getPart)
   * @param {string} ctx.rigId
   * @param {'front'|'rear'} ctx.group
   */
  canonicalFor({ service, rigId, group }) {
    const rig = service?.getRig?.(rigId);
    if (!rig) {
      if (group in this.spacing) return this.spacing[group].slice();
      throw new DomainError(ErrorCode.UNKNOWN_RIG, `未知车组 ${rigId}`);
    }
    const partId = group === 'front' ? rig.tractorId : rig.plateId;
    const part = service.getPart(partId);
    const own = part?.signatures?.[group] ?? part?.signature ?? null;
    if (Array.isArray(own)) return own.map(Number);
    if (group in this.spacing) return this.spacing[group].slice();
    throw new DomainError(ErrorCode.INVALID_SIGNATURE, `车件 ${partId} 没有 ${group} 轴组签名`);
  }

  /**
   * Produce a reading report for one wheel-group crossing.
   * @param {object} opts
   * @param {string} opts.rigId
   * @param {'front'|'rear'} opts.group
   * @param {string|number} [opts.direction='+']
   * @param {number} opts.weight
   * @param {number[]} [opts.axles] override observed signature (raw)
   * @param {string} [opts.id]
   * @param {number} [opts.time]
   * @param {number} [opts.seq]
   * @param {string} [opts.source]
   */
  emit(opts) {
    const {
      rigId, group, direction = '+', weight, axles, id, time, seq, source = 'synthetic-scale',
    } = opts;
    if (weight == null || !Number.isFinite(Number(weight))) {
      throw new DomainError(ErrorCode.BAD_INPUT, '称量读数必须给出有限重量 weight');
    }
    const canonical = opts.canonical ?? this.canonicalFor(opts);
    const observed = Array.isArray(axles) ? axles.map(Number) : observedSignature(canonical, direction);
    const report = {
      id: id ?? this.idFactory(),
      rig: rigId,
      direction: String(direction),
      axles: observed,
      weight: Number(weight),
      group,
      canonical,
      source,
    };
    if (time != null) report.time = Number(time);
    if (seq != null) report.seq = Number(seq);
    return report;
  }
}

/**
 * Build an action script runner protocol.  Actions are plain JSON objects;
 * the CLI `script` command and the demo scenario use the same runner so an
 * external driver can replay arbitrary simulated operations.
 *
 * Supported ops are documented in README.md.
 */
export async function runScript(service, actions, options = {}) {
  const trace = [];
  const continueOnError = options.continueOnError ?? true;
  for (let i = 0; i < actions.length; i += 1) {
    const action = actions[i];
    const step = { index: i, op: action.op, ...(action.label ? { label: action.label } : {}) };
    try {
      const result = await runAction(service, action);
      step.ok = true;
      step.result = result ?? null;
    } catch (error) {
      step.ok = false;
      step.error = error instanceof DomainError
        ? error.toJSON()
        : { code: ErrorCode.INVALID_ACTION, message: error.message };
      if (!continueOnError) throw error;
    }
    trace.push(step);
  }
  return trace;
}

/** Execute a single JSON action against a service. */
export async function runAction(service, action) {
  switch (action.op) {
    case 'registerPart':
      return service.registerPart(action.part ?? action);
    case 'registerRig':
      return service.registerRig(action.rig ?? action);
    case 'couple': {
      if (action.rig) return service.couple(action.rig);
      return service.couple({ rigId: action.rigId ?? action.rig, tractorId: action.tractorId, plateId: action.plateId });
    }
    case 'ingestReading':
      return service.ingestReading(action.report ?? action.reading);
    case 'weigh': {
      const report = service.scale.emit({
        service,
        rigId: action.rigId,
        group: action.group,
        direction: action.direction ?? '+',
        weight: action.weight,
        axles: action.axles,
        id: action.id,
        time: action.time,
      });
      return service.ingestReading(report);
    }
    case 'pair':
      return service.recordPair({ rigId: action.rigId, a: action.a, b: action.b, source: action.source ?? 'script' });
    case 'request':
      return service.requestWeigh({ rigId: action.rigId, cargo: action.cargo, workOrderId: action.workOrderId });
    case 'presentTare':
      return service.presentTare(action.partId ?? action.part, action.value, { source: action.source ?? 'script' });
    case 'presentCombinationTare':
      return service.presentCombinationTare({
        tractorId: action.tractorId, plateId: action.plateId, value: action.value,
        min: action.min, max: action.max, source: action.source ?? 'script',
      });
    case 'addStation':
      return service.addStation(action.station ?? action);
    case 'createReweigh':
      return service.createReweighJob({
        orderId: action.orderId, rigId: action.rigId, groupRole: action.group,
        stationId: action.stationId, reason: action.reason,
        jobId: action.jobId, partId: action.partId,
      });
    case 'assignReweigh':
      return service.assignReweigh(action.jobId, action.stationId);
    case 'startReweigh':
      return service.startReweigh(action.jobId);
    case 'executeReweigh': {
      const job = service.getJob(action.jobId);
      const reading = action.weight != null
        ? service.scale.emit({
            service,
            rigId: action.rigId ?? job.rigId,
            group: action.group ?? job.groupRole,
            direction: action.direction ?? '+',
            weight: action.weight,
            id: action.readingId,
          })
        : action.report;
      return service.executeReweigh(action.jobId, reading);
    }
    case 'depart':
      return service.departPart(action.partId, { stationId: action.stationId, note: action.note });
    case 'returnPart':
      return service.returnPart(action.partId, { stationId: action.stationId });
    case 'cargo':
      return service.registerCargo(action.orderId, {
        kind: action.kind, item: action.item, weight: action.weight, operator: action.operator,
      });
    case 'release':
      return service.issueRelease(action.orderId, { allowRange: action.allowRange ?? false });
    case 'swapPlate':
      return service.swapPlate(action.rigId, action.plateId, { tractorId: action.tractorId });
    case 'query':
      return service.queryCredentials(action.rigId);
    case 'queryState':
      return service.snapshot();
    default:
      throw new DomainError(ErrorCode.INVALID_ACTION, `未知动作：${action.op}`);
  }
}
