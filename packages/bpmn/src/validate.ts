// Full IR validation: the JSON Schema (generated portable validator), canonical ordering, id uniqueness, every cross
// reference and the hash. Producers call it before handing an IR on; loaders call it before interpreting one.

import { validateBpmnIrSchema } from '../generated/ir-validator.js';
import { computeIrHash } from './hash.js';
import type { BpmnIr, IrDiagnostic, IrElement, IrSingleEventDefinition } from './ir.js';

/** Stable codes of IR validation diagnostics. */
export const IR_VALIDATION_CODES = {
  schema: 'ir.schema',
  order: 'ir.order',
  duplicateId: 'ir.duplicate-id',
  reference: 'ir.reference',
  scope: 'ir.scope',
  hash: 'ir.hash',
  json: 'ir.json',
} as const;

const error = (code: string, message: string, element?: string): IrDiagnostic =>
  element === undefined ? { code, severity: 'error', message } : { code, severity: 'error', message, element };

/** Validates an IR; an empty list means valid. */
export function validateIr(value: unknown): IrDiagnostic[] {
  if (!validateBpmnIrSchema(value)) {
    return (validateBpmnIrSchema.errors ?? []).map((entry) =>
      error(IR_VALIDATION_CODES.schema, `${entry.instancePath || '/'} ${entry.message ?? entry.keyword}`, entry.instancePath || '/'),
    );
  }
  const ir = value as BpmnIr;
  const out: IrDiagnostic[] = [];

  const tables: [string, readonly { id: string }[]][] = [
    ['elements', ir.elements],
    ['flows', ir.flows],
    ['scopes', ir.scopes],
    ['messages', ir.messages],
    ['signals', ir.signals],
    ['errors', ir.errors],
    ['escalations', ir.escalations],
    ['dataObjects', ir.dataObjects],
    ['dataStores', ir.dataStores],
  ];
  if (ir.collaboration) tables.push(['collaboration.participants', ir.collaboration.participants], ['collaboration.messageFlows', ir.collaboration.messageFlows]);
  for (const [name, rows] of tables) {
    for (let index = 1; index < rows.length; index++) {
      if (!(rows[index - 1].id < rows[index].id)) out.push(error(IR_VALIDATION_CODES.order, `${name} is not strictly sorted by id at index ${index}`, rows[index].id));
    }
  }
  const shared = new Map<string, string>();
  for (const [name, rows] of tables.filter(([table]) => table !== 'scopes' && !table.startsWith('collaboration'))) {
    for (const row of rows) {
      const previous = shared.get(row.id);
      if (previous !== undefined && previous !== name) out.push(error(IR_VALIDATION_CODES.duplicateId, `id used in ${previous} and ${name}`, row.id));
      shared.set(row.id, name);
    }
  }

  const elements = new Map(ir.elements.map((element) => [element.id, element]));
  const flows = new Map(ir.flows.map((flow) => [flow.id, flow]));
  const scopes = new Map(ir.scopes.map((scope) => [scope.id, scope]));
  const ids = (rows: readonly { id: string }[]) => new Set(rows.map((row) => row.id));
  const messages = ids(ir.messages);
  const signals = ids(ir.signals);
  const errors = ids(ir.errors);
  const escalations = ids(ir.escalations);
  const ref = (ok: boolean, what: string, at: string) => {
    if (!ok) out.push(error(IR_VALIDATION_CODES.reference, `unresolved ${what}`, at));
  };
  const isActivity = (id: string | undefined) => {
    const kind = id === undefined ? undefined : elements.get(id)?.kind;
    return kind === 'task' || kind === 'subProcess' || kind === 'callActivity';
  };

  // Scopes: one root, parents and owners resolve, listed members agree with element scopes.
  const roots = ir.scopes.filter((scope) => scope.parent === undefined);
  if (roots.length !== 1 || roots[0].kind !== 'process' || roots[0].id !== ir.bpmnProcessId) {
    out.push(error(IR_VALIDATION_CODES.scope, 'exactly one root scope of kind process, with the bpmnProcessId as id, is required'));
  }
  for (const scope of ir.scopes) {
    if (scope.parent !== undefined) ref(scopes.has(scope.parent), `parent scope ${scope.parent}`, scope.id);
    if (scope.kind === 'process' ? scope.owner !== undefined : scope.owner === undefined || !elements.has(scope.owner)) {
      out.push(error(IR_VALIDATION_CODES.scope, 'a process scope has no owner; every other scope has an owning element', scope.id));
    }
    for (const list of [scope.elements, scope.startEvents]) {
      for (let index = 1; index < list.length; index++)
        if (!(list[index - 1] < list[index])) out.push(error(IR_VALIDATION_CODES.order, 'scope id list is not strictly sorted', scope.id));
    }
    for (const id of scope.elements) {
      const element = elements.get(id);
      if (element === undefined || element.scope !== scope.id) out.push(error(IR_VALIDATION_CODES.scope, `scope lists ${id}, which is not an element of it`, scope.id));
    }
    for (const id of scope.startEvents) {
      const element = elements.get(id);
      if (element?.kind !== 'startEvent' || element.scope !== scope.id) out.push(error(IR_VALIDATION_CODES.scope, `scope start event ${id} is not a start event of it`, scope.id));
    }
  }
  for (const element of ir.elements) {
    const scope = scopes.get(element.scope);
    if (scope === undefined || !scope.elements.includes(element.id)) out.push(error(IR_VALIDATION_CODES.scope, `element is not listed by its scope ${element.scope}`, element.id));
    if (element.kind === 'startEvent' && scope !== undefined && !scope.startEvents.includes(element.id)) {
      out.push(error(IR_VALIDATION_CODES.scope, 'start event is not listed in its scope startEvents', element.id));
    }
    checkElement(element);
  }

  function checkEvent(definition: IrSingleEventDefinition, at: string) {
    if (definition.type === 'message' && definition.message !== undefined) ref(messages.has(definition.message), `message ${definition.message}`, at);
    if (definition.type === 'signal' && definition.signal !== undefined) ref(signals.has(definition.signal), `signal ${definition.signal}`, at);
    if (definition.type === 'error' && definition.error !== undefined) ref(errors.has(definition.error), `error ${definition.error}`, at);
    if (definition.type === 'escalation' && definition.escalation !== undefined) ref(escalations.has(definition.escalation), `escalation ${definition.escalation}`, at);
    if (definition.type === 'compensation' && definition.activity !== undefined) ref(isActivity(definition.activity), `compensation activity ${definition.activity}`, at);
    if (definition.type === 'link' && definition.target !== undefined) ref(elements.get(definition.target)?.kind === 'intermediateCatch', `link target ${definition.target}`, at);
  }

  function checkElement(element: IrElement) {
    switch (element.kind) {
      case 'task':
      case 'subProcess':
      case 'callActivity': {
        if (element.compensation !== undefined) ref(isActivity(element.compensation), `compensation handler ${element.compensation}`, element.id);
        if (element.loop?.kind === 'multiInstance') {
          const body = scopes.get(element.loop.body);
          if (body?.kind !== 'multiInstanceBody' || body.owner !== element.id)
            out.push(error(IR_VALIDATION_CODES.scope, `multi-instance body ${element.loop.body} is not a body scope owned by the activity`, element.id));
        }
        if (element.kind === 'task' && element.message !== undefined) ref(messages.has(element.message), `message ${element.message}`, element.id);
        if (element.kind === 'subProcess') {
          const inner = scopes.get(element.inner);
          if (inner === undefined || inner.owner !== element.id)
            out.push(error(IR_VALIDATION_CODES.scope, `inner scope ${element.inner} is not owned by the subprocess`, element.id));
        }
        return;
      }
      case 'gateway': {
        if (element.default !== undefined) {
          const flow = flows.get(element.default);
          ref(flow !== undefined && flow.source === element.id && flow.isDefault, `default flow ${element.default}`, element.id);
        }
        return;
      }
      default: {
        if (element.kind === 'boundaryEvent') {
          ref(isActivity(element.attachedTo), `attachedTo ${element.attachedTo ?? '(missing)'}`, element.id);
          const host = element.attachedTo === undefined ? undefined : elements.get(element.attachedTo);
          if (host !== undefined && host.scope !== element.scope) out.push(error(IR_VALIDATION_CODES.scope, 'a boundary event lives in the scope of its activity', element.id));
        } else if (element.attachedTo !== undefined) out.push(error(IR_VALIDATION_CODES.reference, 'only boundary events are attached', element.id));
        const event = element.event;
        if (event.type === 'multiple') for (const definition of event.definitions) checkEvent(definition, element.id);
        else checkEvent(event, element.id);
      }
    }
  }

  for (const flow of ir.flows) {
    const source = elements.get(flow.source);
    const target = elements.get(flow.target);
    ref(source !== undefined, `flow source ${flow.source}`, flow.id);
    ref(target !== undefined, `flow target ${flow.target}`, flow.id);
    ref(scopes.has(flow.scope), `flow scope ${flow.scope}`, flow.id);
    if ((source !== undefined && source.scope !== flow.scope) || (target !== undefined && target.scope !== flow.scope)) {
      out.push(error(IR_VALIDATION_CODES.scope, 'a sequence flow connects elements of its own scope only', flow.id));
    }
  }
  for (const dataObject of ir.dataObjects) ref(scopes.has(dataObject.scope), `data object scope ${dataObject.scope}`, dataObject.id);

  try {
    if (computeIrHash(ir) !== ir.sha256) out.push(error(IR_VALIDATION_CODES.hash, 'sha256 does not match the canonical hash'));
  } catch (cause) {
    out.push(error(IR_VALIDATION_CODES.json, `IR is not plain JSON: ${(cause as Error).message}`));
  }
  return out;
}

/** True when `validateIr` finds nothing. */
export function isValidIr(value: unknown): value is BpmnIr {
  return validateIr(value).length === 0;
}
