# @moabualruz/rice-flow-juel

Jakarta Expression Language 2.2 (JUEL) as Camunda 7 models use it: the shared implementation that the BPMN compiler
(`packages/bpmn`) and the Camunda converters (`packages/camunda`) consume. Plan contract C10 in
[the plan](../../docs/plans/full-bpmn-dmn-camunda-plan.md). Owner decision 2026-12-01: every expression language a BPMN
model uses runs; JUEL is executed as JUEL and never refused. A translation to FEEL is an optimization where it is exact.

Portable: no rice-flow runtime dependency, no Node built-ins, DOM or host globals. Programs are JSON; evaluation is
deterministic and bounded by step, depth and string limits.

This first change holds the types only (`src/types.ts`). Behavior follows: the parser, the evaluator with EL 2.2 section
1.18 coercion and the fixed Java method table, and table-driven conformance tests per EL section plus every JUEL text in
the vendored Camunda 7 fixtures.

Engine objects (`execution`, `task`, `authenticatedUserId`) and beans resolve through an injected `JuelResolver`; an
unknown name is a runtime failure (`juel.unknown-identifier`), which the engine raises as an incident. Java delegate
classes and bean delegate expressions on service tasks still become jobs for external workers (ADR 0001 section 11).

Source: Jakarta Expression Language, https://jakarta.ee/specifications/expression-language/ (EL 2.2 is JSR 245
maintenance release 2), accessed 2026-12-01.
