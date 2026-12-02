// Dependency-free JSON HTTP API for the weighbridge service.
//
// Endpoints (all request/response bodies are JSON):
//   GET  /api/health
//   GET  /api/state                 full serializable snapshot
//   GET  /api/analysis             static analysis of the seeded case (if any)
//   GET  /api/credentials?rigId=D1
//   GET  /api/orders[?rigId=]
//   GET  /api/jobs[?orderId=]
//   GET  /api/stations
//   GET  /api/conflicts[?rigId=]
//   POST /api/action                one JSON action from the script protocol
//   POST /api/script                { actions: [...] } -> trace
//   POST /api/parts                 registerPart
//   POST /api/rigs                  registerRig / couple
//   POST /api/readings              ingestReading
//   POST /api/weigh                 synthetic weigh crossing {rigId,group,...}
//   POST /api/orders                requestWeigh
//   POST /api/pair                  recordPair
//   POST /api/tare                  presentTare (part)
//   POST /api/combination-tare      presentCombinationTare
//   POST /api/stations              addStation
//   POST /api/reweigh               createReweighJob
//   POST /api/reweigh/:id/assign    { stationId }
//   POST /api/reweigh/:id/start
//   POST /api/reweigh/:id/execute   { weight|report }
//   POST /api/parts/:id/depart      departPart
//   POST /api/parts/:id/return      returnPart
//   POST /api/orders/:id/cargo      registerCargo
//   POST /api/orders/:id/release    issueRelease { allowRange }
//   POST /api/rigs/:id/swap-plate   { plateId, tractorId? }

import { createServer } from 'node:http';
import { WeighbridgeService } from './service.mjs';
import { analyzeCase } from './analyze.mjs';
import { DomainError } from './errors.mjs';

export function createApiServer(service = new WeighbridgeService(), options = {}) {
  let lastCase = options.caseData ?? null;

  const send = (res, status, body) => {
    const text = JSON.stringify(body, null, 2);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 5 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(new Error('JSON 请求体解析失败：' + error.message));
      }
    });
    req.on('error', reject);
  });

  const withError = (handler) => async (req, res, url) => {
    try {
      await handler(req, res, url);
    } catch (error) {
      if (error instanceof DomainError) {
        send(res, 409, { ok: false, error: error.toJSON() });
      } else {
        send(res, 400, { ok: false, error: { code: 'BAD_REQUEST', message: error.message } });
      }
    }
  };

  const server = createServer(withError(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';
    const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readBody(req) : {};
    const q = Object.fromEntries(url.searchParams);

    if (path === '/api/health' && method === 'GET') {
      return send(res, 200, { ok: true, service: 'weighbridge-train-tare', time: Date.now() });
    }
    if (path === '/api/state' && method === 'GET') return send(res, 200, service.snapshot());
    if (path === '/api/analysis' && method === 'GET') {
      if (!lastCase) return send(res, 404, { ok: false, error: { code: 'NO_CASE', message: '服务未装载 case 资料' } });
      return send(res, 200, analyzeCase(lastCase, { credentialBook: service.book }));
    }
    if (path === '/api/credentials' && method === 'GET') {
      return send(res, 200, service.queryCredentials(q.rigId ?? body.rigId));
    }
    if (path === '/api/orders' && method === 'GET') {
      return send(res, 200, service.listOrders({ rigId: q.rigId, status: q.status }));
    }
    if (path === '/api/jobs' && method === 'GET') {
      return send(res, 200, service.listJobs({ orderId: q.orderId, status: q.status }));
    }
    if (path === '/api/stations' && method === 'GET') return send(res, 200, service.listStations());
    if (path === '/api/conflicts' && method === 'GET') {
      return send(res, 200, service.conflicts({ rigId: q.rigId, orderId: q.orderId }));
    }

    if (path === '/api/action' && method === 'POST') {
      return send(res, 200, { ok: true, result: await service.runAction(body) });
    }
    if (path === '/api/script' && method === 'POST') {
      const actions = Array.isArray(body.actions) ? body.actions : [];
      const trace = await service.runScript(actions, { continueOnError: body.continueOnError !== false });
      return send(res, 200, { trace, snapshot: service.snapshot() });
    }

    if (path === '/api/parts' && method === 'POST') return send(res, 201, service.registerPart(body));
    if (path === '/api/rigs' && method === 'POST') {
      if (body.rigId && body.plateId) return send(res, 201, service.couple(body));
      return send(res, 201, service.registerRig(body));
    }
    if (path === '/api/readings' && method === 'POST') return send(res, 201, service.ingestReading(body));
    if (path === '/api/weigh' && method === 'POST') {
      const report = service.scale.emit({ service, ...body });
      return send(res, 201, service.ingestReading(report));
    }
    if (path === '/api/orders' && method === 'POST') return send(res, 201, service.requestWeigh(body));
    if (path === '/api/pair' && method === 'POST') return send(res, 201, service.recordPair(body));
    if (path === '/api/tare' && method === 'POST') {
      return send(res, 201, service.presentTare(body.partId ?? body.part, body.value, body));
    }
    if (path === '/api/combination-tare' && method === 'POST') {
      return send(res, 201, service.presentCombinationTare(body));
    }
    if (path === '/api/stations' && method === 'POST') return send(res, 201, service.addStation(body));
    if (path === '/api/reweigh' && method === 'POST') return send(res, 201, service.createReweighJob(body));

    let m = path.match(/^\/api\/reweigh\/([^/]+)\/assign$/);
    if (m && method === 'POST') return send(res, 200, service.assignReweigh(decodeURIComponent(m[1]), body.stationId));
    m = path.match(/^\/api\/reweigh\/([^/]+)\/start$/);
    if (m && method === 'POST') return send(res, 200, service.startReweigh(decodeURIComponent(m[1])));
    m = path.match(/^\/api\/reweigh\/([^/]+)\/execute$/);
    if (m && method === 'POST') {
      const reading = body.weight != null
        ? service.scale.emit({ service, rigId: body.rigId, group: body.groupRole, direction: body.direction ?? '+', weight: body.weight })
        : body.report;
      return send(res, 200, service.executeReweigh(decodeURIComponent(m[1]), reading));
    }

    m = path.match(/^\/api\/parts\/([^/]+)\/depart$/);
    if (m && method === 'POST') return send(res, 200, service.departPart(decodeURIComponent(m[1]), body));
    m = path.match(/^\/api\/parts\/([^/]+)\/return$/);
    if (m && method === 'POST') return send(res, 200, service.returnPart(decodeURIComponent(m[1]), body));

    m = path.match(/^\/api\/orders\/([^/]+)\/cargo$/);
    if (m && method === 'POST') return send(res, 201, service.registerCargo(decodeURIComponent(m[1]), body));
    m = path.match(/^\/api\/orders\/([^/]+)\/release$/);
    if (m && method === 'POST') return send(res, 200, service.issueRelease(decodeURIComponent(m[1]), body));

    m = path.match(/^\/api\/rigs\/([^/]+)\/swap-plate$/);
    if (m && method === 'POST') {
      return send(res, 200, service.swapPlate(decodeURIComponent(m[1]), body.plateId, body));
    }

    send(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: `无此路由：${method} ${path}` } });
  }));

  server.weighbridgeService = service;
  server.setCaseData = (data) => { lastCase = data; };
  return server;
}

export async function listen(server, port = 0, host = '127.0.0.1') {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server.address();
}
