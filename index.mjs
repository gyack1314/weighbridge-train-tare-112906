// Public API for the weighbridge train/tare project.
//
// Example:
//   import { loadCase, analyzeCase, WeighbridgeService, runDemo } from './index.mjs';
//   const { data } = await loadCase('inputs/case.json');
//   const report = analyzeCase(data);
//   const { trace } = await runDemo();

export { inspectInputs } from './inspect-inputs.mjs';

export { ErrorCode, DomainError } from './src/errors.mjs';

export {
  directionSign,
  reverseSignature,
  signatureKey,
  canonicalSignature,
  buildRoleIndex,
  matchRole,
  observedSignature,
  weightsEqual,
  signaturesEqual,
} from './src/signatures.mjs';

export {
  CredentialBook,
  exactInterval,
  boundedInterval,
  sumIntervals,
  subtractInterval,
  intervalToJSON,
  serializeTare,
  evaluateSwapReuse,
  UNKNOWN_INTERVAL,
} from './src/tare.mjs';

export { analyzeCoverage, verifyPairClaim } from './src/coverage.mjs';

export { loadCase, resolveCaseFile, validateCaseShape, CaseFormatError } from './src/case.mjs';
export { analyzeCase, credentialBookFromCase, crossCheckControls } from './src/analyze.mjs';

export { WeighbridgeService } from './src/service.mjs';
export { SyntheticWeighbridge, runScript, runAction } from './src/simulator.mjs';
export { buildDemoActions, runDemo, demoSummary } from './src/demo.mjs';
export { createApiServer, listen as listenApi } from './src/server.mjs';
