// Portable root export: canonical workflow and decision model authority plus exact money and time helpers.
// No Node built-ins, DOM, React Native or runtime schema compilation; the same module runs in servers, worker
// activities, the Temporal workflow sandbox, web and Hermes. Profile document helpers live in ./profile.

export {
  AUTHORING_BOUNDS,
  type AuthoringArtifact,
  type AuthoringPoint,
  type DecisionPresentation,
  type SourceMapping,
  validateAuthoringArtifact,
  type WorkflowPresentation,
} from './authoring.js';
export * from './model/index.js';
export { canonicalJson } from './shared/canonical.js';
export { CURRENCY_MINOR_UNITS, type CurrencyCode, type ExactMoney, minorUnitsToMoney, moneyToMinorUnits, SUPPORTED_CURRENCIES, toMinorUnitMoney } from './shared/money.js';
export { sha256BytesHex, sha256Hex } from './shared/sha256.js';
export { isIanaZone, isInstant, isLocalDate, parseInstant } from './shared/time.js';
