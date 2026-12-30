# @moabualruz/rice-flow-decision-engine

`@moabualruz/rice-flow-decision-engine` evaluates bounded decision releases of the `rice-flow-bounded-v1` profile for API and ordinary worker activities. It is independent of any framework, provider credentials and domain policy; a host wraps it in its own service layer.

## Surface

- `createDecisionEvaluator({ engine, purpose })` binds one explicit evaluator identity (no default, no fallback) and evaluates `DecisionReleaseRef` plus facts into a typed `DecisionResult` (outcome, status, value, trace with matched and selected rule ids, diagnostics, evaluator and profile identity). Purpose `activation` (default) requires the activatable identity and registers only canonical `rice-flow.decision-model/1` releases pinned to it; `verifyDmnInterchange` accepts DMN XML only when it is exactly the deterministic interchange export of a registered canonical release (same semantic hash). Purpose `evidence` (conformance and differential runs) also takes the differential-oracle identity and `registerDmnXml` imports; nothing registered there is activatable.
- `exportDmnXml` writes the interchange form, or refuses (`export.input-declaration`, `export.money-unsupported`, `export.time-zone`) when the release uses semantics DMN XML cannot carry; it never flattens them.
- `importDmnXml`, `compileDecisionModel` and `validateFacts` are the profile validator: UNIQUE/FIRST only, complete rule rows, typed literals (including local-date and offset instant constants), closed enum sets, fact outputs, eq/ne fact operands, not-in and not-between, decision outputs bound as data along acyclic `requires`, and every profile bound; unsupported content is rejected with a stable code, never dropped. A model pins its evaluator as `{id, kind, version}`; only the activatable identity serves active releases.
- `/editor` exports owned entry diagnostics with the same codes, without an evaluator.

Every evaluation runs in a killable `worker_threads` pool (heap from `decision.evaluation.maxHeapMiB`, evaluation bound `decision.evaluation.maxTimeMs`, no inherited host flags). Facts are sanitized on the caller thread without invoking accessors, proxies or functions; missing or undeclared-null facts take the input's declared non-permissive route and never reach a table as null.

The worker measures release loading and evaluation against the evaluation bound. A separate safety timer starts when a ready worker takes a request, before transfer. If transfer fails, that request gets `boundary.clone` and the same worker takes the next queued request with a fresh timer. If the worker fails to answer in time, the pool terminates and replaces it.

Pool statistics report startup times, time zones and heap limits for live workers that have signaled readiness, in slot order. Counts cover the lifetime of the pool, including workers that have exited.

Documented semantics: `is-null` matches an explicit null only, never an absent optional fact (an absent optional fact satisfies only `-`); a dependent decision that does not test an upstream `outcome` column ignores that upstream disposition by design (only a non-deciding upstream blocks it); a blocked dependent takes the strictest disposition of all its blockers (error, conflict, deny, hold).

## Engines

- `owned`: the bounded table evaluator (`@moabualruz/rice-flow-decision-engine` `bounded-table` 1.0.0). Its evaluation closure loads no third-party module.
- `floken-guarded`: the pinned `@floken-io/dmn` 0.0.3 / `@floken-io/feel` 0.0.4 candidate behind the same guards, loaded only inside its own workers. Kept for differential evidence; it fails the conformance gate.

Conformance tooling lives in `test/tck`: the pinned official DMN TCK subset (`corpus`, verified by `node test/tck/vendor-corpus.mjs --verify`), the owned edge suite, the policy scenarios, `run-gate.mjs` (`node --import tsx test/tck/run-gate.mjs owned`) and `mutation-check.mjs`. `npm test -w @moabualruz/rice-flow-decision-engine` runs the semantics, interchange, boundary, compatibility, identity and conformance suites.
