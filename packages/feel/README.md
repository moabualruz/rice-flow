# @moabualruz/rice-flow-feel

Complete FEEL (DMN 1.5 chapter 10) for rice-flow, behind the C1 contract of the
[plan](../../docs/plans/full-bpmn-dmn-camunda-plan.md) and
[ADR 0001](../../docs/adr/0001-full-bpmn-dmn-and-camunda-compatible-api-on-temporal.md).

State: contract types only (`src/types.ts`). The evaluator follows in later changes.

The package is portable: it runs inside the Temporal workflow sandbox, has no rice-flow dependency, and evaluation never
reads host time, locale or random state.
