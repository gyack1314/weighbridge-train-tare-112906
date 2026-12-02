// Stateful fleet weighing / registration service.
//
// Wires the synthetic scale + coupling sensor to the signal-based coverage
// engine, the tare credential book, re-weigh work orders with scarce stations,
// part presence/departure rules and release issuance.  Everything is
// in-process and deterministic (inject a clock / id factories for tests).

import { CredentialBook, evaluateSwapReuse, serializeTare, intervalToJSON, subtractInterval } from './tare.mjs';
import { analyzeCoverage, verifyPairClaim } from './coverage.mjs';
import { SyntheticWeighbridge, runAction, runScript } from './simulator.mjs';
import { canonicalSignature, signaturesEqual } from './signatures.mjs';
import { DomainError, ErrorCode } from './errors.mjs';

const ACTIVE_JOB_STATUSES = new Set(['queued', 'assigned', 'inProgress', 'blocked']);

function configKey(config) {
  return `${config.tractorId}|${config.plateId}`;
}

export class WeighbridgeService {
  /**
   * @param {object} [options]
   * @param {number|null} [options.maxWithGross]
   * @param {Record<string, number[]>} [options.spacing]
   * @param {Array<{id:string,name?:string,capacity?:number}>} [options.stations]
   * @param {boolean} [options.seedStations=true]
   * @param {() => number} [options.clock]
   * @param {(prefix:string)=>string} [options.idFactory]
   */
  constructor(options = {}) {
    this.parts = new Map();
    this.rigs = new Map();
    this.couplingLog = [];
    this.readings = [];
    this.pairClaims = [];
    this.orders = new Map();
    this.jobs = new Map();
    this.stations = new Map();
    this.departures = [];
    this.releases = new Map();
    this.audit = [];
    this.book = new CredentialBook();
    this.limits = { maxWithGross: options.maxWithGross ?? null };
    this.scale = new SyntheticWeighbridge({ spacing: options.spacing ?? { front: [2, 3], rear: [4] } });
    this.clock = options.clock ?? (() => Date.now());
    this.idFactory = options.idFactory ?? ((prefix, n) => `${prefix}-${String(n).padStart(3, '0')}`);
    this._idSeq = 0;
    this._readingSeq = 0;
    this._auditSeq = 0;

    if (options.seedStations !== false) {
      const stations = options.stations ?? [
        { id: 'RW-1', name: '复称位 1', capacity: 1 },
        { id: 'RW-2', name: '复称位 2', capacity: 1 },
      ];
      for (const station of stations) this.addStation(station, { silent: true });
    }
  }

  // ---------------------------------------------------------------- audit
  _log(action, details = {}) {
    const entry = { seq: ++this._auditSeq, time: this.clock(), action, ...details };
    this.audit.push(entry);
    return entry;
  }

  _newId(prefix) {
    this._idSeq += 1;
    return this.idFactory(prefix, this._idSeq);
  }

  // ---------------------------------------------------------------- parts
  /**
   * Register a new simulated vehicle component (tractor head or plate).
   * @param {object} part
   * @param {string} part.id
   * @param {'tractor'|'plate'|string} [part.kind]
   * @param {number|null} [part.tare] exact standalone empty weight
   * @param {{min?:number,max?:number}} [part.tareRange] bounded credential
   * @param {Record<string, number[]>} [part.signatures] e.g. {front:[2,4]}
   * @param {number[]} [part.signature] single group signature
   * @param {boolean} [part.present=true]
   */
  registerPart(part) {
    if (!part || !part.id) throw new DomainError(ErrorCode.BAD_INPUT, '车件登记需要 id');
    const id = String(part.id);
    if (this.parts.has(id)) {
      throw new DomainError(ErrorCode.DUPLICATE_PART, `车件 ${id} 已登记`, { partId: id });
    }
    const kind = part.kind ?? (part.role === 'plate' ? 'plate' : 'tractor');
    const signatures = {};
    if (part.signatures && typeof part.signatures === 'object') {
      for (const [role, sig] of Object.entries(part.signatures)) {
        if (Array.isArray(sig)) signatures[role] = sig.map(Number);
      }
    }
    if (Array.isArray(part.signature)) {
      const role = kind === 'plate' ? 'rear' : 'front';
      signatures[role] = part.signature.map(Number);
    }
    const record = {
      id,
      kind,
      name: part.name ?? id,
      tare: part.tare === undefined ? null : (part.tare ?? null),
      tareRange: part.tareRange ?? null,
      signatures,
      present: part.present !== false,
      stationId: part.stationId ?? null,
      registeredAt: this.clock(),
    };
    this.parts.set(id, record);

    if (part.tare != null) {
      this.book.add({ scope: 'part', partId: id, value: Number(part.tare), source: 'part-registration' });
    } else if (part.tareRange) {
      this.book.add({
        scope: 'part', partId: id,
        min: part.tareRange.min, max: part.tareRange.max,
        source: 'part-range-registration',
      });
    }
    this._log('registerPart', { part: this.partSnapshot(record) });
    return this.partSnapshot(record);
  }

  getPart(partId) {
    const part = this.parts.get(String(partId));
    if (!part) throw new DomainError(ErrorCode.UNKNOWN_PART, `未知车件：${partId}`, { partId });
    return part;
  }

  hasPart(partId) {
    return this.parts.has(String(partId));
  }

  partSnapshot(p) {
    return { ...p };
  }

  // ---------------------------------------------------------------- rigs
  registerRig(rig) {
    if (!rig || !rig.id) throw new DomainError(ErrorCode.BAD_INPUT, '车组登记需要 id');
    const id = String(rig.id);
    const tractorId = String(rig.tractorId ?? rig.config?.[0]);
    const plateId = String(rig.plateId ?? rig.config?.[1]);
    if (!tractorId || !plateId) {
      throw new DomainError(ErrorCode.BAD_INPUT, `车组 ${id} 需要牵引头与载车板`, { rigId: id });
    }
    if (!this.parts.has(tractorId)) throw new DomainError(ErrorCode.UNKNOWN_PART, `车组 ${id} 的牵引头未登记：${tractorId}`);
    if (!this.parts.has(plateId)) throw new DomainError(ErrorCode.UNKNOWN_PART, `车组 ${id} 的载车板未登记：${plateId}`);
    if (this.rigs.has(id)) {
      throw new DomainError(ErrorCode.DUPLICATE_PART, `车组 ${id} 已存在；换板请用 swapPlate/couple`, { rigId: id });
    }
    const record = {
      id, tractorId, plateId,
      epoch: 0,
      createdAt: this.clock(),
      updatedAt: this.clock(),
    };
    this.rigs.set(id, record);
    this.couplingLog.push({
      seq: ++this._auditSeq, time: this.clock(), type: 'register', rigId: id,
      tractorId, plateId, epoch: 0,
    });
    this._log('registerRig', { rigId: id, tractorId, plateId });
    return this.rigSnapshot(record);
  }

  getRig(rigId) {
    const rig = this.rigs.get(String(rigId));
    if (!rig) throw new DomainError(ErrorCode.UNKNOWN_RIG, `未知车组：${rigId}`, { rigId });
    return rig;
  }

  rigSnapshot(rig) {
    return { ...rig, config: { tractorId: rig.tractorId, plateId: rig.plateId }, configKey: configKey(rig) };
  }

  /**
   * Coupling sensor event: confirm (or change) the active tractor/plate pair.
   * A different plate/tractor bumps the coupling epoch and changes configKey.
   */
  couple(input) {
    const rigId = String(input.rigId ?? input.id);
    const rig = this.getRig(rigId);
    const tractorId = String(input.tractorId ?? rig.tractorId);
    const plateId = String(input.plateId ?? rig.plateId);
    if (!this.parts.has(tractorId)) throw new DomainError(ErrorCode.UNKNOWN_PART, `牵引头未登记：${tractorId}`);
    if (!this.parts.has(plateId)) throw new DomainError(ErrorCode.UNKNOWN_PART, `载车板未登记：${plateId}`);

    const from = { tractorId: rig.tractorId, plateId: rig.plateId };
    const changed = from.tractorId !== tractorId || from.plateId !== plateId;
    rig.tractorId = tractorId;
    rig.plateId = plateId;
    rig.epoch += 1;
    rig.updatedAt = this.clock();

    const event = {
      seq: ++this._auditSeq, time: this.clock(),
      type: changed ? 'swap' : 'couple',
      rigId, from, to: { tractorId, plateId }, epoch: rig.epoch,
    };
    this.couplingLog.push(event);
    this._log(changed ? 'swap-coupling' : 'couple', event);

    if (changed) this._supersedeOrdersForConfig(rigId, configKey(from));
    return { event, rig: this.rigSnapshot(rig), changed };
  }

  /** Swap only the plate on a rig; returns credential reuse re-evaluation. */
  swapPlate(rigId, plateId, options = {}) {
    const rig = this.getRig(rigId);
    const from = { tractorId: rig.tractorId, plateId: rig.plateId };
    const result = this.couple({ rigId, tractorId: options.tractorId ?? rig.tractorId, plateId });
    const to = { tractorId: result.rig.tractorId, plateId: result.rig.plateId };
    const reuse = evaluateSwapReuse(this.book, { from, to });
    this._log('swapPlate-reevaluate', { rigId, from, to, reusable: reuse.to });
    return { ...result, reuse, credentials: this.queryCredentials(rigId) };
  }

  _supersedeOrdersForConfig(rigId, oldConfigKey) {
    for (const order of this.orders.values()) {
      if (order.rigId === rigId && order.configKey === oldConfigKey && order.status !== 'released') {
        order.superseded = true;
        order.supersededAt = this.clock();
        for (const job of this.jobs.values()) {
          if (job.orderId === order.id && ACTIVE_JOB_STATUSES.has(job.status)) {
            job.status = 'superseded';
            job.blockedReason = ErrorCode.COUPLING_CHANGED;
          }
        }
      }
    }
  }

  // ------------------------------------------------------------- readings
  /** Ingest one scale report (raw sensor reading). */
  ingestReading(report) {
    if (!report || !report.id) throw new DomainError(ErrorCode.BAD_INPUT, '读数需要 id');
    const id = String(report.id);
    if (this.readings.some(r => r.id === id)) {
      const existing = this.readings.find(r => r.id === id);
      if (JSON.stringify({ ...existing, seq: undefined }) === JSON.stringify({ ...report, seq: undefined })) {
        return { reading: existing, duplicated: true };
      }
      throw new DomainError(ErrorCode.DUPLICATE_PART, `读数 id 重复且内容不一致：${id}`, { readingId: id });
    }
    const reading = { ...report, id, seq: report.seq ?? ++this._readingSeq };
    const rig = this.rigs.get(String(report.rig));
    if (rig) {
      reading.configKey = configKey(rig);
      reading.epoch = rig.epoch;
    }
    this.readings.push(reading);
    this._log('ingestReading', { readingId: id, rig: reading.rig, axles: reading.axles, weight: reading.weight, source: reading.source ?? 'scale' });

    const affected = [];
    for (const order of this.orders.values()) {
      if (order.rigId === reading.rig && !order.superseded) {
        this._evaluateOrder(order.id);
        affected.push(order.id);
      }
    }
    return { reading, affectedOrders: affected };
  }

  /** Record and verify a pair correlation claim from the controller/event log. */
  recordPair(claim) {
    const entry = {
      rigId: String(claim.rigId), a: String(claim.a), b: String(claim.b),
      source: claim.source ?? 'event', seq: ++this._auditSeq, time: this.clock(),
    };
    const byId = new Map(this.readings.map(r => [r.id, r]));
    entry.verdict = verifyPairClaim(entry, byId);
    this.pairClaims.push(entry);
    this._log('pair', { rigId: entry.rigId, a: entry.a, b: entry.b, verdict: entry.verdict?.verdict });
    for (const order of this.orders.values()) {
      if (order.rigId === entry.rigId && !order.superseded) this._evaluateOrder(order.id);
    }
    return entry;
  }

  // -------------------------------------------------------------- orders
  requestWeigh(input) {
    const rig = this.getRig(input.rigId);
    const id = input.workOrderId ?? this._newId('WO');
    if (this.orders.has(id)) throw new DomainError(ErrorCode.DUPLICATE_PART, `工单已存在：${id}`);
    const order = {
      id,
      rigId: rig.id,
      config: { tractorId: rig.tractorId, plateId: rig.plateId },
      configKey: configKey(rig),
      couplingEpoch: rig.epoch,
      status: 'open',
      cargo: input.cargo ?? null,
      cargoLog: [],
      gross: null,
      missingGroups: [],
      conflicts: [],
      coverage: null,
      tare: null,
      compliance: null,
      releaseId: null,
      superseded: false,
      createdAt: this.clock(),
    };
    this.orders.set(id, order);
    this._log('requestWeigh', { orderId: id, rigId: rig.id, config: order.config });
    this._evaluateOrder(id);
    return this.orderSnapshot(order);
  }

  getOrder(orderId) {
    const order = this.orders.get(String(orderId));
    if (!order) throw new DomainError(ErrorCode.UNKNOWN_ORDER, `未知工单：${orderId}`);
    return order;
  }

  /**
   * Re-run coverage + tare + compliance for an order over the readings that
   * belong to its exact coupling configuration.
   */
  _evaluateOrder(orderId) {
    const order = this.getOrder(orderId);
    const window = this.readings.filter(r =>
      r.rig === order.rigId && r.configKey === order.configKey && !r.superseded);
    const catalog = this._catalogFor(order.config);
    const pairClaims = this.pairClaims
      .filter(p => p.rigId === order.rigId)
      .map(p => ({ rigId: p.rigId, a: p.a, b: p.b }));

    const coverage = analyzeCoverage({
      reports: window,
      catalog,
      pairClaims,
      rigs: { [order.rigId]: [order.config.tractorId, order.config.plateId] },
    });
    const view = coverage.rigCoverage[order.rigId];
    order.coverage = view ?? null;
    order.gross = view?.gross ?? null;
    order.missingGroups = (view?.missingGroups ?? []).map(g => ({ ...g }));

    const conflicts = [];
    if (view) {
      for (const role of view.requiredRoles) {
        const group = view.groups[role];
        if (!group) continue;
        if (group.status === 'missing') {
          conflicts.push({
            code: ErrorCode.MISSING_GROUP,
            rigId: order.rigId, orderId: order.id, role,
            partId: group.partId ?? (role === 'front' ? order.config.tractorId : order.config.plateId),
            message: `工单 ${order.id} 的 ${role} 轴组缺少有效称量，需补称该组`,
            action: { type: 'reweigh', orderId: order.id, rigId: order.rigId, role },
          });
        }
        if (group.conflict) conflicts.push({ ...group.conflict, orderId: order.id });
      }
    }
    if (this.limits.maxWithGross != null && order.gross != null && order.gross > this.limits.maxWithGross) {
      conflicts.push({
        code: ErrorCode.OVER_GROSS, rigId: order.rigId, orderId: order.id,
        gross: order.gross, maxWithGross: this.limits.maxWithGross,
        message: `工单 ${order.id} 总重 ${order.gross} 超过上限 ${this.limits.maxWithGross}`,
        action: { type: 'reweigh-all', orderId: order.id, rigId: order.rigId },
      });
    }
    order.conflicts = conflicts;

    const tare = this.book.resolve(order.config.tractorId, order.config.plateId);
    order.tare = serializeTare(tare);
    if (order.gross != null) {
      order.net = tare.exact != null
        ? { exact: order.gross - tare.exact, interval: null }
        : { exact: null, interval: intervalToJSON(subtractInterval(order.gross, tare.interval)) };
    } else {
      order.net = null;
    }
    order.compliance = this.limits.maxWithGross != null && order.gross != null
      ? { maxWithGross: this.limits.maxWithGross, gross: order.gross, withinLimit: order.gross <= this.limits.maxWithGross, margin: this.limits.maxWithGross - order.gross }
      : null;

    if (order.status !== 'released') {
      if (order.superseded) {
        order.status = 'superseded';
      } else if (conflicts.some(c => c.code === ErrorCode.OVER_GROSS || c.code === ErrorCode.WEIGHT_MISMATCH)) {
        order.status = 'conflict';
      } else if (order.gross != null) {
        order.status = 'weighing-complete';
      } else {
        order.status = 'awaiting-groups';
      }
    }
    return order;
  }

  _catalogFor(config) {
    const tractor = this.parts.get(config.tractorId);
    const plate = this.parts.get(config.plateId);
    const front = tractor?.signatures?.front ?? tractor?.signature ?? this.scale.spacing.front;
    const rear = plate?.signatures?.rear ?? plate?.signature ?? this.scale.spacing.rear;
    return { front: Array.from(front), rear: Array.from(rear) };
  }

  orderSnapshot(order) {
    return JSON.parse(JSON.stringify(order));
  }

  listOrders(filter = {}) {
    let orders = Array.from(this.orders.values());
    if (filter.rigId) orders = orders.filter(o => o.rigId === filter.rigId);
    if (filter.status) orders = orders.filter(o => o.status === filter.status);
    return orders.map(o => this.orderSnapshot(o));
  }

  // ------------------------------------------------------------ credentials
  presentTare(partId, value, options = {}) {
    const part = this.getPart(partId);
    const cred = this.book.add({
      scope: 'part', partId: part.id,
      ...(value && typeof value === 'object' ? { min: value.min, max: value.max } : { value }),
      source: options.source ?? 'presentTare',
      note: options.note ?? null,
    });
    if (typeof value === 'number') part.tare = value;
    this._log('presentTare', { partId: part.id, value, credentialId: cred.id });
    const reevaluated = [];
    for (const order of this.orders.values()) {
      if (order.config.tractorId === part.id || order.config.plateId === part.id) {
        this._evaluateOrder(order.id);
        reevaluated.push(order.id);
      }
    }
    return { credential: cred, reevaluatedOrders: reevaluated, credentials: this.queryCredentialsForPart(part.id) };
  }

  presentCombinationTare(input) {
    const { tractorId, plateId } = input;
    if (!this.parts.has(tractorId)) throw new DomainError(ErrorCode.UNKNOWN_PART, `牵引头未登记：${tractorId}`);
    if (!this.parts.has(plateId)) throw new DomainError(ErrorCode.UNKNOWN_PART, `载车板未登记：${plateId}`);
    const cred = this.book.add({
      scope: 'combination', tractorId, plateId,
      ...(input.value != null ? { value: input.value } : { min: input.min, max: input.max }),
      source: input.source ?? 'presentCombinationTare',
      note: input.note ?? null,
    });
    this._log('presentCombinationTare', { tractorId, plateId, credentialId: cred.id });
    const reevaluated = [];
    for (const order of this.orders.values()) {
      if (order.config.tractorId === tractorId && order.config.plateId === plateId) {
        this._evaluateOrder(order.id);
        reevaluated.push(order.id);
      }
    }
    return { credential: cred, reevaluatedOrders: reevaluated };
  }

  queryCredentials(rigId) {
    const rig = this.getRig(rigId);
    const resolution = this.book.resolve(rig.tractorId, rig.plateId);
    const orders = this.listOrders({ rigId });
    return {
      rigId: rig.id,
      config: { tractorId: rig.tractorId, plateId: rig.plateId },
      tare: serializeTare(resolution),
      book: this.book.list().map(c => ({
        id: c.id, scope: c.scope,
        subject: c.scope === 'combination' ? `${c.tractorId}+${c.plateId}` : c.partId,
        weight: c.interval.lo === c.interval.hi ? c.interval.lo : null,
        range: { min: c.interval.lo, max: c.interval.hi },
        source: c.source,
      })),
      orders,
    };
  }

  queryCredentialsForPart(partId) {
    return this.book.partCredential(String(partId)) ?? null;
  }

  // ------------------------------------------------------------- stations
  addStation(station, options = {}) {
    if (!station?.id) throw new DomainError(ErrorCode.BAD_INPUT, '复称站需要 id');
    const id = String(station.id);
    if (this.stations.has(id) && !options.silent) {
      throw new DomainError(ErrorCode.DUPLICATE_PART, `复称站已存在：${id}`);
    }
    const record = {
      id, name: station.name ?? id,
      capacity: Number(station.capacity ?? 1),
      createdAt: this.clock(),
    };
    this.stations.set(id, record);
    if (!options.silent) this._log('addStation', record);
    return this.stationSnapshot(record);
  }

  stationSnapshot(station) {
    const activeJobs = Array.from(this.jobs.values())
      .filter(j => j.stationId === station.id && ACTIVE_JOB_STATUSES.has(j.status))
      .map(j => j.id);
    return { ...station, activeJobs, used: activeJobs.length };
  }

  listStations() {
    return Array.from(this.stations.values()).map(s => this.stationSnapshot(s));
  }

  // ------------------------------------------------------------ reweigh
  createReweighJob(input) {
    let order;
    if (input.orderId) order = this.getOrder(input.orderId);
    else if (input.rigId) {
      const candidates = this.listOrders({ rigId: input.rigId })
        .filter(o => o.status !== 'released' && !o.superseded)
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
      if (!candidates.length) throw new DomainError(ErrorCode.UNKNOWN_ORDER, `车组 ${input.rigId} 没有进行中的工单，无法创建复称`);
      order = this.getOrder(candidates[0].id);
    } else {
      throw new DomainError(ErrorCode.BAD_INPUT, '创建复称需要 orderId 或 rigId');
    }
    const role = input.groupRole ?? input.group;
    if (!role) throw new DomainError(ErrorCode.BAD_INPUT, '复称必须指定需要补称的轴组 groupRole');

    // Idempotent: one open job per order+role.
    const existing = Array.from(this.jobs.values())
      .find(j => j.orderId === order.id && j.groupRole === role && ACTIVE_JOB_STATUSES.has(j.status));
    if (existing) return this.jobSnapshot(existing);

    const partId = input.partId ?? (role === 'front' ? order.config.tractorId : order.config.plateId);
    const part = this.parts.get(partId);
    const departed = part && part.present === false;
    const id = input.jobId ?? this._newId('RW');
    const job = {
      id,
      orderId: order.id,
      rigId: order.rigId,
      groupRole: role,
      partId,
      reason: input.reason ?? `工单 ${order.id} 的 ${role} 轴组需要补称`,
      stationId: null,
      status: departed ? 'blocked' : 'queued',
      blockedReason: departed ? ErrorCode.PART_DEPARTED : null,
      history: [],
      readingId: null,
      createdAt: this.clock(),
      completedAt: null,
    };
    this.jobs.set(id, job);
    this._log('createReweigh', { jobId: id, orderId: order.id, role, partId, status: job.status });
    if (input.stationId) this.assignReweigh(id, input.stationId);
    return this.jobSnapshot(job);
  }

  getJob(jobId) {
    const job = this.jobs.get(String(jobId));
    if (!job) throw new DomainError(ErrorCode.UNKNOWN_JOB, `未知复称工单：${jobId}`);
    return job;
  }

  assignReweigh(jobId, stationId) {
    const job = this.getJob(jobId);
    const station = this.stations.get(String(stationId));
    if (!station) throw new DomainError(ErrorCode.UNKNOWN_STATION, `未知复称站：${stationId}`);
    if (job.status === 'done') {
      throw new DomainError(ErrorCode.JOB_NOT_EXECUTABLE, `复称 ${jobId} 已完成，不能改派`);
    }
    if (job.status === 'superseded') {
      throw new DomainError(ErrorCode.COUPLING_CHANGED, `复称 ${jobId} 所属工单的挂接关系已改变，旧复称不能继续`);
    }

    // Hard rule: a part that has left the staging area cannot be made up by
    // moving the work order to another station and recording an old reading.
    const part = this.parts.get(job.partId);
    if (part && part.present === false) {
      job.status = 'blocked';
      job.blockedReason = ErrorCode.PART_DEPARTED;
      this._log('reweigh-refused-departed', { jobId: job.id, stationId, partId: job.partId });
      throw new DomainError(
        ErrorCode.CANNOT_BACKFILL_OLD_READING,
        `目标车件 ${job.partId} 已离开停靠区；不能把复称工单 ${job.id} 改派到 ${station.id} 补出旧读数。请在车件重新到场后发起新的称量`,
        { jobId: job.id, stationId: station.id, partId: job.partId },
      );
    }

    const occupied = Array.from(this.jobs.values()).filter(j =>
      j.id !== job.id && j.stationId === station.id && ACTIVE_JOB_STATUSES.has(j.status)).length;
    if (occupied >= station.capacity) {
      throw new DomainError(
        ErrorCode.NO_STATION_CAPACITY,
        `复称位 ${station.id} 容量 ${station.capacity} 已占满，请改派其他复称位或等待`,
        { stationId: station.id, capacity: station.capacity, occupied },
      );
    }

    const fromStation = job.stationId;
    job.stationId = station.id;
    job.status = 'assigned';
    job.blockedReason = null;
    job.history.push({ seq: ++this._auditSeq, time: this.clock(), from: fromStation, to: station.id, action: fromStation ? 'reassign' : 'assign' });
    this._log(fromStation ? 'reassignReweigh' : 'assignReweigh', { jobId: job.id, fromStation, toStation: station.id });
    return this.jobSnapshot(job);
  }

  startReweigh(jobId) {
    const job = this.getJob(jobId);
    if (!job.stationId) throw new DomainError(ErrorCode.JOB_NOT_EXECUTABLE, `复称 ${jobId} 尚未分配复称位`);
    const part = this.parts.get(job.partId);
    if (part && part.present === false) {
      throw new DomainError(ErrorCode.CANNOT_BACKFILL_OLD_READING, `车件 ${job.partId} 已离开，无法执行复称`);
    }
    job.status = 'inProgress';
    this._log('startReweigh', { jobId: job.id, stationId: job.stationId });
    return this.jobSnapshot(job);
  }

  /**
   * Execute a re-weigh: ingest a FRESH reading (current timestamp) tied to the
   * job, resolve the order group and close the job.
   */
  executeReweigh(jobId, reading) {
    const job = this.getJob(jobId);
    if (job.status === 'done') return this.jobSnapshot(job);
    const order = this.getOrder(job.orderId);
    if (order.superseded) {
      throw new DomainError(ErrorCode.COUPLING_CHANGED, `工单 ${order.id} 挂接已变更，不能用旧配置执行复称；请为新挂接开工单`);
    }
    const part = this.parts.get(job.partId);
    if (part && part.present === false) {
      job.status = 'blocked';
      job.blockedReason = ErrorCode.PART_DEPARTED;
      throw new DomainError(
        ErrorCode.CANNOT_BACKFILL_OLD_READING,
        `车件 ${job.partId} 已离开；复称 ${job.id} 不能产生读数，更不能补旧读数`,
        { jobId: job.id, partId: job.partId },
      );
    }
    if (!job.stationId) {
      throw new DomainError(ErrorCode.JOB_NOT_EXECUTABLE, `复称 ${jobId} 还没有分配复称位`);
    }
    if (reading == null || reading.weight == null || !Number.isFinite(Number(reading.weight))) {
      throw new DomainError(ErrorCode.BAD_INPUT, '执行复称需要一条带有限 weight 的读数');
    }

    const report = { ...reading, id: reading.id ?? this._newId('R-REW') };
    if (report.rig !== job.rigId) report.rig = job.rigId;
    if (report.group == null) report.group = job.groupRole;
    report.source = 'reweigh';
    report.jobId = job.id;
    report.time = report.time ?? this.clock();

    // Signature must match the expected group for the order's configuration.
    const catalog = this._catalogFor(order.config);
    const canonical = canonicalSignature(report);
    const expected = catalog[job.groupRole];
    if (!signaturesEqual(canonical, expected)) {
      throw new DomainError(ErrorCode.SIGNATURE_MISMATCH,
        `复称读数签名 [${canonical.join(',')}] 与 ${job.groupRole} 组期望签名 [${expected.join(',')}] 不符`,
        { jobId: job.id, canonical, expected });
    }

    // If the group previously had a weight conflict, the official re-weigh
    // supersedes the contested earlier readings (history is retained).
    const before = this._evaluateOrder(order.id);
    const hadConflict = (before.conflicts ?? []).some(c => c.role === job.groupRole && c.code === ErrorCode.WEIGHT_MISMATCH);
    const ingested = this.ingestReading(report);
    if (hadConflict) {
      for (const r of this.readings) {
        const roleOf = signatureRoleOf(r, catalog);
        if (r.rig === order.rigId && r.configKey === order.configKey &&
            roleOf === job.groupRole && r.id !== report.id && !r.superseded) {
          r.superseded = true;
          r.supersededBy = job.id;
        }
      }
      this._evaluateOrder(order.id);
    }

    job.status = 'done';
    job.readingId = report.id;
    job.completedAt = this.clock();
    this._log('executeReweigh', { jobId: job.id, readingId: report.id, weight: report.weight, stationId: job.stationId });
    return { job: this.jobSnapshot(job), reading: ingested.reading, order: this.orderSnapshot(this.getOrder(order.id)) };
  }

  jobSnapshot(job) {
    return JSON.parse(JSON.stringify(job));
  }

  listJobs(filter = {}) {
    let jobs = Array.from(this.jobs.values());
    if (filter.orderId) jobs = jobs.filter(j => j.orderId === filter.orderId);
    if (filter.status) jobs = jobs.filter(j => j.status === filter.status);
    return jobs.map(j => this.jobSnapshot(j));
  }

  // ------------------------------------------------------------ presence
  departPart(partId, details = {}) {
    const part = this.getPart(partId);
    part.present = false;
    part.stationId = details.stationId ?? null;
    const record = { seq: ++this._auditSeq, time: this.clock(), partId: part.id, note: details.note ?? null, stationId: part.stationId };
    this.departures.push(record);
    const blockedJobs = [];
    for (const job of this.jobs.values()) {
      if (job.partId === part.id && ACTIVE_JOB_STATUSES.has(job.status)) {
        job.status = 'blocked';
        job.blockedReason = ErrorCode.PART_DEPARTED;
        blockedJobs.push(job.id);
      }
    }
    this._log('departPart', record);
    return { departure: record, blockedJobs: blockedJobs.map(id => this.jobSnapshot(this.jobs.get(id))) };
  }

  returnPart(partId, details = {}) {
    const part = this.getPart(partId);
    part.present = true;
    part.stationId = details.stationId ?? null;
    const reactivated = [];
    for (const job of this.jobs.values()) {
      if (job.partId === part.id && job.status === 'blocked' && job.blockedReason === ErrorCode.PART_DEPARTED) {
        job.status = job.stationId ? 'assigned' : 'queued';
        job.blockedReason = null;
        reactivated.push(job.id);
      }
    }
    this._log('returnPart', { partId: part.id, reactivated });
    return { part: this.partSnapshot(part), reactivatedJobs: reactivated };
  }

  // -------------------------------------------------------------- cargo
  registerCargo(orderId, entry) {
    const order = this.getOrder(orderId);
    const record = {
      seq: ++this._auditSeq, time: this.clock(),
      kind: entry.kind === 'unload' ? 'unload' : 'load',
      item: entry.item ?? '未登记货物',
      weight: Number(entry.weight ?? 0),
      operator: entry.operator ?? null,
    };
    order.cargoLog.push(record);
    order.cargoSummary = (() => {
      const summary = { loadWeight: 0, unloadWeight: 0, entries: order.cargoLog.length };
      for (const e of order.cargoLog) {
        if (e.kind === 'load') summary.loadWeight += e.weight;
        else summary.unloadWeight += e.weight;
      }
      summary.netCargoWeight = summary.loadWeight - summary.unloadWeight;
      return summary;
    })();
    this._log('registerCargo', { orderId, ...record });
    return { entry: record, order: this.orderSnapshot(order) };
  }

  // ------------------------------------------------------------ release
  issueRelease(orderId, options = {}) {
    const order = this.getOrder(orderId);
    this._evaluateOrder(orderId);
    if (order.releaseId) {
      return { release: this.releases.get(order.releaseId), order: this.orderSnapshot(order) };
    }
    if (order.superseded) {
      throw new DomainError(ErrorCode.COUPLING_CHANGED, `工单 ${order.id} 的挂接已变更，不能按原凭据放行；请重新称量并确认凭据`);
    }
    const blockers = order.conflicts.map(c => c.message);
    const tareUnknown = order.tare?.exact == null;
    if (order.gross == null) blockers.push('称量段不完整，缺少轴组读数');
    if (tareUnknown && !options.allowRange) {
      blockers.push(`皮重未完全明确（${order.tare?.missing?.join('、') || '未知'}）；可查询总体范围或补凭证后放行`);
    }
    if (blockers.length && !(options.allowRange && order.gross != null && !order.conflicts.some(c => [ErrorCode.MISSING_GROUP, ErrorCode.WEIGHT_MISMATCH, ErrorCode.OVER_GROSS].includes(c.code)))) {
      throw new DomainError(ErrorCode.RELEASE_NOT_SUPPORTED,
        `当前称量与凭据不足以签发放行：${blockers.join('；')}`,
        { orderId, blockers, conflicts: order.conflicts });
    }

    const rangeRelease = tareUnknown && options.allowRange;
    const release = {
      id: this._newId('REL'),
      orderId: order.id,
      rigId: order.rigId,
      config: { ...order.config },
      gross: order.gross,
      tare: order.tare,
      net: order.net,
      compliance: order.compliance,
      cargoSummary: order.cargoSummary ?? null,
      status: rangeRelease ? 'released-range' : 'released',
      issuedAt: this.clock(),
    };
    this.releases.set(release.id, release);
    order.releaseId = release.id;
    order.status = 'released';
    this._log('issueRelease', { releaseId: release.id, orderId, status: release.status, gross: release.gross });
    return { release, order: this.orderSnapshot(order) };
  }

  listReleases() {
    return Array.from(this.releases.values());
  }

  // ---------------------------------------------------------- conflicts
  conflicts(filter = {}) {
    const out = [];
    for (const order of this.orders.values()) {
      if (filter.rigId && order.rigId !== filter.rigId) continue;
      if (filter.orderId && order.id !== filter.orderId) continue;
      for (const c of order.conflicts ?? []) out.push({ scope: 'order', orderId: order.id, ...c });
    }
    for (const job of this.jobs.values()) {
      if (filter.rigId && job.rigId !== filter.rigId) continue;
      if (filter.orderId && job.orderId !== filter.orderId) continue;
      if (job.status === 'blocked') {
        out.push({
          scope: 'reweigh-job', code: job.blockedReason ?? ErrorCode.PART_DEPARTED,
          jobId: job.id, orderId: job.orderId, rigId: job.rigId, role: job.groupRole, partId: job.partId,
          message: `复称 ${job.id}（${job.groupRole} 组 / ${job.partId}）被阻塞：车件已离开`,
          action: { type: 'return-part-or-new-order', jobId: job.id },
        });
      }
    }
    return out;
  }

  // ------------------------------------------------------------- case io
  /** Seed registry/rigs/limit/stations/reports from a parsed case.json. */
  seedCase(caseData) {
    if (caseData.lane?.maxWithGross != null) this.limits.maxWithGross = Number(caseData.lane.maxWithGross);
    if (caseData.spacing) this.scale.spacing = { ...caseData.spacing };

    // Infer component kinds from rig configurations.
    const kindOf = new Map();
    for (const config of Object.values(caseData.rigs ?? {})) {
      if (Array.isArray(config) && config.length === 2) {
        kindOf.set(String(config[0]), 'tractor');
        kindOf.set(String(config[1]), 'plate');
      }
    }
    for (const [partId, info] of Object.entries(caseData.tows ?? {})) {
      this.registerPart({
        id: partId,
        kind: kindOf.get(partId) ?? 'part',
        tare: info?.tare ?? null,
      });
    }
    for (const [rigId, config] of Object.entries(caseData.rigs ?? {})) {
      this.registerRig({ id: rigId, tractorId: String(config[0]), plateId: String(config[1]) });
    }
    for (const report of caseData.reports ?? []) {
      this.ingestReading({ ...report });
    }
    this._log('seedCase', { reports: (caseData.reports ?? []).length, rigs: Object.keys(caseData.rigs ?? {}).length });
    return this;
  }

  /** Replay the ordered `events` script of a case bundle. */
  async replayEvents(events) {
    const results = [];
    for (let i = 0; i < events.length; i += 1) {
      const event = events[i];
      const [type, ...args] = event;
      const entry = { index: i, event, type };
      try {
        let result;
        switch (type) {
          case 'pair':
            result = this.recordPair({ rigId: args[0], a: args[1], b: args[2], source: 'case-event' });
            break;
          case 'couple': {
            const rig = this.getRig(args[0]);
            result = this.couple({ rigId: args[0], tractorId: rig.tractorId, plateId: rig.plateId });
            break;
          }
          case 'request':
            result = this.requestWeigh({ rigId: args[0] });
            break;
          case 'presentTare':
            result = this.presentTare(args[0], args[1], { source: 'case-event' });
            break;
          case 'lookup':
            result = this.queryCredentials(args[0]);
            break;
          default:
            result = { unsupported: true };
        }
        entry.ok = true;
        entry.result = result && typeof result === 'object' ? JSON.parse(JSON.stringify(result)) : result;
      } catch (error) {
        entry.ok = false;
        entry.error = error instanceof DomainError ? error.toJSON() : { code: ErrorCode.INVALID_ACTION, message: error.message };
      }
      results.push(entry);
    }
    return results;
  }

  /** Run a JSON action script through the shared simulator protocol. */
  async runScript(actions, options = {}) {
    return runScript(this, actions, options);
  }

  async runAction(action) {
    return runAction(this, action);
  }

  snapshot() {
    return {
      parts: Array.from(this.parts.values()).map(p => this.partSnapshot(p)),
      rigs: Array.from(this.rigs.values()).map(r => this.rigSnapshot(r)),
      couplingLog: this.couplingLog,
      readings: this.readings.map(r => ({ ...r })),
      pairClaims: this.pairClaims.map(p => JSON.parse(JSON.stringify(p))),
      orders: this.listOrders(),
      jobs: this.listJobs(),
      stations: this.listStations(),
      departures: this.departures,
      releases: this.listReleases(),
      credentials: this.book.list().map(c => ({
        id: c.id, scope: c.scope,
        subject: c.scope === 'combination' ? `${c.tractorId}+${c.plateId}` : c.partId,
        weight: c.interval.lo === c.interval.hi ? c.interval.lo : null,
        range: { min: c.interval.lo, max: c.interval.hi }, source: c.source,
      })),
      conflicts: this.conflicts(),
      limits: this.limits,
      audit: this.audit,
    };
  }
}

function signatureRoleOf(report, catalog) {
  const canonical = canonicalSignature(report);
  for (const [role, sig] of Object.entries(catalog)) {
    if (signaturesEqual(canonical, sig)) return role;
  }
  return null;
}
