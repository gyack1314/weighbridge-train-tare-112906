#!/usr/bin/env node
// Command-line entry point for the weighbridge fleet registration project.
//
// Commands:
//   analyze [case.json|dir]   Signal-based coverage + credentials analysis (JSON)
//   replay  [case.json|dir]   Seed a service and replay the case event script
//   demo                       Run the built-in new-parts drill scenario
//   script <actions.json>      Run a JSON action array/JSONL through the service
//   serve  [--port N]          Start the JSON HTTP API
//   inspect [dir]              Run the shipped input inspector
//   help

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectInputs } from './inspect-inputs.mjs';
import { loadCase } from './src/case.mjs';
import { analyzeCase } from './src/analyze.mjs';
import { WeighbridgeService } from './src/service.mjs';
import { buildDemoActions, runDemo, demoSummary } from './src/demo.mjs';
import { createApiServer, listen as listenApi } from './src/server.mjs';
import { DomainError } from './src/errors.mjs';

const HELP = `地磅车组拼接与回皮凭据 — 用法

  node cli.mjs analyze [资料路径]   分析 case.json：轴序/方向/间隔判覆盖、去重、总重、皮重与放行条件
  node cli.mjs replay  [资料路径]  装载资料并按 events 回放 pair/couple/request/presentTare/lookup
  node cli.mjs demo                运行内置“新模拟车件”全流程演练（称量/挂接/改派复称/离场/换板/凭据）
  node cli.mjs script <文件>       执行 JSON 动作数组（或每行一个动作的 JSONL）
  node cli.mjs serve [--port N]    启动无依赖 JSON HTTP API（默认 127.0.0.1:8787）
  node cli.mjs inspect [目录]      检查资料目录文件与 JSON 外层格式
  node cli.mjs help                 显示本帮助

资料路径省略时使用内置 inputs/case.json。所有业务命令输出 JSON；错误以非零退出码和
{"error":...} / stderr 信息报告。
`;

function emit(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = rest[i + 1];
      if (next != null && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command, positional, flags };
}

async function cmdAnalyze(target) {
  const { file, data } = await loadCase(target);
  const report = analyzeCase(data);
  emit({ command: 'analyze', file, caseName: basename(file), report });
}

async function cmdReplay(target) {
  const { file, data } = await loadCase(target);
  const service = new WeighbridgeService();
  service.seedCase(data);
  const eventResults = await service.replayEvents(data.events ?? []);
  const analysis = analyzeCase(data, { credentialBook: service.book });
  emit({
    command: 'replay',
    file,
    eventResults,
    analysis,
    state: service.snapshot(),
  });
}

async function cmdDemo() {
  const { service, trace } = await runDemo();
  emit({ command: 'demo', actions: buildDemoActions().length, summary: demoSummary({ service, trace }), trace });
}

async function cmdScript(file) {
  if (!file) throw new Error('用法：node cli.mjs script <actions.json|actions.jsonl|->');
  const text = file === '-'
    ? await new Promise((resolve, reject) => {
        let data = '';
        process.stdin.setEncoding('utf8');
        process.stdin.on('data', chunk => { data += chunk; });
        process.stdin.on('end', () => resolve(data));
        process.stdin.on('error', reject);
      })
    : await readFile(file, 'utf8');
  let actions;
  const trimmed = text.trim();
  if (!trimmed) actions = [];
  else if (trimmed.startsWith('[')) {
    actions = JSON.parse(trimmed);
  } else {
    actions = trimmed.split(/\r?\n/).map(line => line.trim()).filter(Boolean).map(line => JSON.parse(line));
  }
  const service = new WeighbridgeService();
  const trace = await service.runScript(actions, { continueOnError: true });
  emit({ command: 'script', file: file === '-' ? '<stdin>' : file, trace, snapshot: service.snapshot() });
}

async function cmdServe(flags) {
  const port = Number(flags.port ?? 8787);
  let caseData = null;
  if (!flags['no-case']) {
    try {
      ({ data: caseData } = await loadCase(flags.case ?? undefined));
    } catch {
      caseData = null;
    }
  }
  const service = new WeighbridgeService();
  if (caseData) service.seedCase(caseData);
  const server = createApiServer(service, { caseData });
  const address = await listenApi(server, port, flags.host ?? '127.0.0.1');
  process.stdout.write(JSON.stringify({
    command: 'serve', ok: true, url: `http://${address.address}:${address.port}`,
    endpoints: ['/api/health', '/api/state', '/api/analysis', '/api/action', '/api/script'],
  }, null, 2) + '\n');
  const shutdown = () => server.close(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function main() {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));
  switch (command ?? 'help') {
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return;
    case 'analyze':
      await cmdAnalyze(positional[0]);
      return;
    case 'replay':
      await cmdReplay(positional[0]);
      return;
    case 'demo':
      await cmdDemo();
      return;
    case 'script':
      await cmdScript(positional[0]);
      return;
    case 'serve':
      await cmdServe(flags);
      return;
    case 'inspect': {
      const records = await inspectInputs(positional[0]);
      emit({ files: records });
      return;
    }
    default:
      throw new Error(`未知命令：${command}（运行 node cli.mjs help 查看用法）`);
  }
}

const invokedDirectly = process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error) => {
    if (error instanceof DomainError) {
      console.error(JSON.stringify({ error: error.toJSON() }, null, 2));
    } else {
      console.error(error?.stack ?? error?.message ?? String(error));
    }
    process.exitCode = 1;
  });
}
