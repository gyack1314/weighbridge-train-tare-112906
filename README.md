# 港区地磅的车组拼接和回皮凭据

纯合成地磅演练系统（Node.js 22，零外部依赖）。牵引头与可互换载车板组成车组；短秤一次只能看到一组轮，车组在停靠区可以掉头或换板。本项目接入合成地磅与挂接传感器，完成：

- 从**轴顺序签名、触头（过秤）方向、事件/间隔顺序**判断一段读数实际覆盖哪些轴组与车组；
- 识别“同一组轮先后压两次”（掉头反向重复）并在总重中去重，允许多段确认完整总重（同一组轮不重复、挂接关系未改）；
- 皮重凭证按**实际空载的车头+车板组合**使用；只换牵引头时车板皮重必须有**单独凭据**才可复用；部分空载不明时给出皮重/净重**总体范围**；
- 冲突精确定位需要补称的轴组（`front` 牵引头组 / `rear` 车板组）；
- 复称位容量、改派复称、车板离场后禁止改派站点补造旧读数、重新到场后才可新称；
- 称量支持后签发放行；放行后换板则重新评估剩余车件能否沿用原凭据；
- 接受新模拟车件、执行称量、挂接、改派复称、装卸登记与当前凭据查询（CLI / 库 API / JSON HTTP / JSON 动作脚本四种用法）。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试：

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。

常用命令（均输出 JSON）：

```sh
npm test                 # node --test，运行全部 *.test.mjs（含原有资料检查测试）
npm run check:inputs     # 资料目录检查
npm run analyze          # node cli.mjs analyze inputs/case.json
npm run replay           # 装载 case 并回放 events（pair/couple/request/presentTare/lookup）
npm run demo             # 内置“新模拟车件”全流程演练（32 步动作脚本）
npm run serve            # 启动 JSON HTTP API（默认 127.0.0.1:8787，自动装载 inputs/case.json）

node cli.mjs analyze [case.json|目录]
node cli.mjs replay  [case.json|目录]
node cli.mjs script  actions.json      # JSON 动作数组或 JSONL
node cli.mjs serve  [--port 8787] [--no-case] [--case path]
node cli.mjs inspect [资料目录]
node cli.mjs help
```

## 内置案例的判定结果（`inputs/case.json`）

| 车组 | 配置 | 读数覆盖 | 总重 | 皮重依据 | 结论 |
| --- | --- | --- | --- | --- | --- |
| `v1` | T + P | `a`（front `[2,3]` +，6）与 `b`（`[3,2]` −，归一后同为 front，6）是**同一前组掉头重复**；`c`（rear `[4]` +，10）为后组 | **16**（= 6 + 10，`b` 去重） | T 单独凭据 2 + P 单独凭据 3 = **5** | 净重 **11**；`maxWithGross=16` 恰好在上限（含等号）；**可放行** |
| `v2` | T + Q | `d`（rear `[4]` +，11）覆盖后组；挂接改为 T+Q 后**前组 T 无有效读数** | 不完整 | 初始 Q 无凭据；事件 `presentTare Q 4` 后 T2+Q4 = **6** | 冲突定位 `MISSING_GROUP: v2 / front / part T`，需补称前组；`a` 属旧挂接 v1，**不得跨挂接段借用**（借用会得到 17 且违反挂接未变条件） |

`controls` 是案例生成侧的脚本注解，引擎不依赖它下结论：`turnBack=[a,b]` 与 `differentAxle=[a,c]` 均被信号规则独立验证为 `turn-back-duplicate` 与 `complementary-segments`；`unmeasuredAfterCouple=["rear"]` 所描述的“挂接后某轴组未测”场景由动作脚本/工单窗口机制与测试 `镜像 controls.unmeasuredAfterCouple…` 覆盖（挂接后只称 front 时，冲突精确指向 `rear`/Q）。

错误的朴素求和会把 v1 算成 6+6+10=22（超过上限），正是本系统要排除的重复计数。

## 领域规则与实现位置

- `src/signatures.mjs`：签名归一（反向方向反转）、角色匹配、方向/重量比较。
- `src/coverage.mjs`：`analyzeCoverage()` 把读数按 `(rig, role)` 分簇；同簇多读数即同一物理轴组的重复压秤（方向反转吻合 + 重量一致 → 掉头重复），重量不一致生成 `WEIGHT_MISMATCH` 并要求复称；按目录角色拼车组总重，缺组生成带 `role/partId/action` 的 `MISSING_GROUP`；`verifyPairClaim()` 只把 `pair` 事件当**待核验证据**。
- `src/tare.mjs`：`CredentialBook` 管理 `part`（车件单独凭据，可为精确值或 `{min,max}` 范围）与 `combination`（实际空载组合凭据）；组合凭据身份锁定，换组合即列入 `rejected`；组件凭据可相加，未知车件贡献无界区间；`evaluateSwapReuse()` 给出换挂后的携带/丢弃清单与范围。
- `src/service.mjs`：`WeighbridgeService` 有状态办理内核——车件登记、车组/挂接 epoch（换板改变 `configKey` 并把未完成旧工单标记 `superseded`）、读数接入与工单重算、`requestWeigh`、`presentTare/presentCombinationTare`、装卸台账 `registerCargo`、`issueRelease`（精确放行 / `allowRange` 范围放行）、复称工单 `createReweighJob/assignReweigh/startReweigh/executeReweigh`、站点容量、`departPart/returnPart`、`conflicts()`、`seedCase()` 与 `replayEvents()`。
- `src/simulator.mjs`：`SyntheticWeighbridge` 按车件签名生成正/反向过秤报告；`runScript/runAction` 定义与 CLI `script`、HTTP `/api/script` 共用的 JSON 动作协议。
- `src/analyze.mjs`：`analyzeCase(caseData)` 离线综合报告（覆盖、配对核验、车组/凭据/净重/合规/放行阻断、冲突、controls 交叉核对）。
- `src/server.mjs`：`node:http` JSON API（见下）。
- `index.mjs`：库入口，导出上述全部公共 API。
- `test/` 与根目录 `inspect-inputs.test.mjs`：全套 41 个 `node:test` 用例（原有资料检查 3 个；`test/` 下 38 个：签名、皮重范围与复用、案例 canonical 结论、服务工作流、CLI 子进程、HTTP API、demo 脚本）。`npm test` 全部通过。

## 库 API 示例

```js
import { loadCase, analyzeCase, WeighbridgeService, runDemo } from './index.mjs';

const { data } = await loadCase('inputs/case.json');
const report = analyzeCase(data);
console.log(report.rigs.v1.gross, report.rigs.v1.releaseEligible); // 16 true

const service = new WeighbridgeService({ maxWithGross: 30 });
service.registerPart({ id: 'HT-1', kind: 'tractor', tare: 4, signature: [2, 4] });
service.registerPart({ id: 'PB-1', kind: 'plate', tare: 3, signature: [5] });
service.registerRig({ id: 'D1', tractorId: 'HT-1', plateId: 'PB-1' });
service.requestWeigh({ rigId: 'D1', workOrderId: 'WO-1' });
service.scale.emit({ service, rigId: 'D1', group: 'front', direction: '+', weight: 9 }); // 经 ingest 接入
service.ingestReading(service.scale.emit({ service, rigId: 'D1', group: 'rear', weight: 12 }));
service.issueRelease('WO-1');

const { trace } = await runDemo(); // 32 步新车件全流程
```

## HTTP API

```sh
node cli.mjs serve --port 8787
curl -s localhost:8787/api/health
curl -s 'localhost:8787/api/credentials?rigId=v1'
curl -s localhost:8787/api/conflicts
curl -s -X POST localhost:8787/api/script -H 'content-type: application/json' \
  -d '{"actions":[{"op":"registerPart","part":{"id":"X","kind":"tractor","tare":1,"signature":[1]}}]}'
```

路由：`GET /api/health|state|analysis|credentials|orders|jobs|stations|conflicts`；
`POST /api/action|script|parts|rigs|readings|weigh|orders|pair|tare|combination-tare|stations|reweigh`，
以及 `/api/reweigh/:id/assign|start|execute`、`/api/parts/:id/depart|return`、
`/api/orders/:id/cargo|release`、`/api/rigs/:id/swap-plate`。
业务冲突返回 HTTP 409 与 `{ok:false,error:{code,message,details}}`，错误码见 `src/errors.mjs`。

## JSON 动作协议（可接新模拟车件）

每个动作是一个 JSON 对象，可用数组文件（CLI `script`）、JSONL、`POST /api/script` 或 `service.runScript()` 驱动；单步失败会被记录为 `{ok:false,error:{code,message}}` 而不中断整脚本（`continueOnError` 可关）。主要 `op`：

`registerPart`、`registerRig`、`couple`、`weigh`、`ingestReading`、`pair`、`request`、
`presentTare`、`presentCombinationTare`、`addStation`、`createReweigh`、`assignReweigh`、
`startReweigh`、`executeReweigh`、`depart`、`returnPart`、`cargo`、`release`、`swapPlate`、`query`、`queryState`。

## 关键业务不变量

1. 总重只累加**每个物理轴组一次**的确认重量；同簇重复读数合并，重量冲突必须复称。
2. 拼段要求同一 `(rig, 配置 configKey)` 挂接 epoch；换板/换头后旧读数不进新工单，旧组合凭证不适用新组合。
3. 皮重精确值需所有参与车件凭据齐备（或有组合凭证）；否则返回区间与缺失车件，范围放行需显式 `allowRange`。
4. 复称作业必须有站点容量；目标车件离场后，改派/执行一律 `CANNOT_BACKFILL_OLD_READING`，只能等车件重新到场后产生**当前时间戳**的新读数。
5. 所有结论带证据（归一签名、方向、重量、间隔、配对核验、凭证来源），冲突可直接定位到 `rig + role + partId` 与建议动作。
