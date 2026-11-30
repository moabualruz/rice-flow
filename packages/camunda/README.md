# @moabualruz/rice-flow-camunda

Camunda 8 (`zeebe:*`) and Camunda 7 (`camunda:*`) BPMN ingest to the rice-flow BPMN IR (`rice-flow.bpmn-ir/1`) and export
back, per [ADR 0001](../../docs/adr/0001-full-bpmn-dmn-and-camunda-compatible-api-on-temporal.md) section 11 and plan units
U13 and U14. Deploy time only: nothing here runs in a Temporal workflow.

## Surface

- `parseBpmn(xml, dialect?)`, `writeBpmn(definitions, dialect)`, `detectDialect(xml)`, `createModdle(dialect)`: the moddle
  stack. The zeebe and camunda descriptors both extend flow elements with `modelerTemplate`, so each dialect gets its own
  moddle instance.
- FEEL types come from `@moabualruz/rice-flow-feel` (C1). The IR types come from a type-only shim of plan contract C3
  (`src/contract/ir.ts`) until the `bpmn` package lands.

## Dependencies

- `bpmn-moddle` 10.3.1, `zeebe-bpmn-moddle` 2.0.0, `camunda-bpmn-moddle` 8.0.2 (MIT, bpmn-io and Camunda), pinned exactly.
  Sources: https://github.com/bpmn-io/bpmn-moddle , https://github.com/camunda/zeebe-bpmn-moddle ,
  https://github.com/camunda/camunda-bpmn-moddle
