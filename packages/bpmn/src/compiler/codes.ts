// Stable diagnostic codes of the BPMN compiler. Codes are identity: tests, manifests and consumers match on them, so a
// code is never renamed or reused. Message text is not stable.

/** Each code with its class: `expression` (an expression or literal value the engine cannot execute), `value` (a
 * missing value the element needs to run), `structure` (a construct or reference the IR cannot represent), all errors that
 * withhold the IR; or `warning` (reported beside a compiled IR, ADR 0001 rulings of 2026-12-01). */
export const BPMN_COMPILE_CODES = {
  /** An expression is in a language no injected compiler handles (for example JUEL with no JUEL compiler). */
  expressionLanguage: { code: 'bpmn.expression.language', class: 'expression' },
  /** An expression does not compile and the producer chose `onInvalidExpression: 'error'`. */
  expressionSyntax: { code: 'bpmn.expression.syntax', class: 'expression' },
  /** A data assignment has an empty target. (Empty expressions are now `expressionEmptyIgnored` warnings.) */
  expressionEmpty: { code: 'bpmn.expression.empty', class: 'expression' },
  /** Not emitted since 2026-12-01: an empty or missing timer value is the `timerNeverFires` warning. */
  timerMissing: { code: 'bpmn.timer.missing', class: 'value' },
  /** A timer value is not an ISO 8601 date, duration or cycle literal and compiles in no supported language. */
  timerValue: { code: 'bpmn.timer.value', class: 'expression' },
  /** A conditional event definition has no condition. */
  conditionMissing: { code: 'bpmn.condition.missing', class: 'value' },
  /** A call activity names no called element. */
  calledElementMissing: { code: 'bpmn.call.called-element-missing', class: 'value' },
  /** A script task has a script body but no script format. */
  scriptFormatMissing: { code: 'bpmn.script.format-missing', class: 'value' },
  /** An element type the compiler does not handle and does not knowingly ignore. */
  elementUnsupported: { code: 'bpmn.element.unsupported', class: 'structure' },
  /** An event definition type the compiler does not handle. */
  eventDefinitionUnsupported: { code: 'bpmn.event-definition.unsupported', class: 'structure' },
  /** A semantic attribute with no IR representation (multi-instance behavior event definitions) or an invalid value
   * (a start or completion quantity that is not a positive integer). */
  attributeUnsupported: { code: 'bpmn.attribute.unsupported', class: 'structure' },
  /** A reference that does not resolve (sequence flow ends, attachedTo, default flow, data references). */
  referenceUnresolved: { code: 'bpmn.reference.unresolved', class: 'structure' },
  /** A sequence flow crosses a scope boundary. */
  flowCrossScope: { code: 'bpmn.flow.cross-scope', class: 'structure' },
  /** A link throw event has no matching catch event in its scope, or more than one. */
  linkUnresolved: { code: 'bpmn.link.unresolved', class: 'structure' },
  /** The compiled IR failed `validateIr` (a compiler defect; the IR is withheld). */
  irInvalid: { code: 'bpmn.ir.invalid', class: 'structure' },
  /** An empty expression: compiled as absent (an empty condition is no condition, so the flow is always taken). */
  expressionEmptyIgnored: { code: 'bpmn.expression.empty-ignored', class: 'warning' },
  /** A timer event definition with an empty or missing value: it compiles and never fires. */
  timerNeverFires: { code: 'bpmn.timer.never-fires', class: 'warning' },
  /** An expression read in another language than its declared or default one: a Camunda 8 `=` body as FEEL, a `${...}`
   * body as JUEL, a DMN MODEL literal expression as its own language, or an undeclared non-XPath body as FEEL. */
  expressionLanguageInferred: { code: 'bpmn.expression.language-inferred', class: 'warning' },
  /** An expression valid in no supported language: it compiles to an unevaluable program that raises an incident when evaluated. */
  expressionUnevaluable: { code: 'bpmn.expression.unevaluable', class: 'warning' },
} as const;

export type BpmnCompileCode = (typeof BPMN_COMPILE_CODES)[keyof typeof BPMN_COMPILE_CODES]['code'];
export type BpmnCompileCodeClass = (typeof BPMN_COMPILE_CODES)[keyof typeof BPMN_COMPILE_CODES]['class'];

/** The class of a compiler code, or undefined for a code the compiler does not emit. */
export function compileCodeClass(code: string): BpmnCompileCodeClass | undefined {
  return Object.values(BPMN_COMPILE_CODES).find((entry) => entry.code === code)?.class;
}
