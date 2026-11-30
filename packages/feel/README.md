# @moabualruz/rice-flow-feel

Complete FEEL (DMN 1.5 chapter 10) for rice-flow, behind the C1 contract of the
[plan](../../docs/plans/full-bpmn-dmn-camunda-plan.md) and
[ADR 0001](../../docs/adr/0001-full-bpmn-dmn-and-camunda-compatible-api-on-temporal.md).

State: contract types (`src/types.ts`) and the upstream baseline of the fork. ADR 0001 rules that FEEL is a fork of
[feelin](https://github.com/nikku/feelin) and its grammar [lezer-feel](https://github.com/nikku/lezer-feel) (both MIT,
by Nico Rehwaldt). `src/feelin` and `src/lezer-feel` hold the upstream files at the commits pinned in `upstream.json`,
imported by `node tools/upstream.mjs import <name> <clone>` (the only change is the repository dash rule: em and en
dashes become hyphens). Later changes modify them in place; `tools/upstream.mjs sync` merges upstream releases.

The package is portable: it runs inside the Temporal workflow sandbox, has no rice-flow dependency, and evaluation never
reads host time, locale or random state.
