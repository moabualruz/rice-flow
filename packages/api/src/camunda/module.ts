// The Camunda 8.10 compatible `/v2` surface (plan U15), rebuilt clean-room from the public documentation and matched
// byte for byte to golden fixtures recorded on a real Camunda 8.10.12 run (owner ruling 2026-11-30). Reads go to the
// projection store (search and get); commands go to the CamundaRuntime port. Tenants map to the caller's principal: a
// principal limited to some tenants only sees and acts in those.
import type { IncomingMessage } from 'node:http';
import type { ActivateInstruction, AncestorScope, ModificationPlan, MoveInstruction, TerminateInstruction, VariableInstruction } from '@moabualruz/rice-flow-bpmn-runtime';
import {
  createDerivedSearchService,
  createHistoryService,
  createResourceService,
  createStatisticsService,
  type DerivedSearchService,
  type HistoryService,
  type ResourceService,
  type StatisticsService,
} from '@moabualruz/rice-flow-runtime-services';
import { type Entity, entitySpec, isStoreError, MAX_LIMIT, type ProjectionStore, type RiceFlowStore, toCamundaItem } from '@moabualruz/rice-flow-store';
import { GatewayError } from '../errors.js';
import type { GatewayModule, ModuleContext } from '../gateway.js';
import { decodeRequestText, readBody } from '../http.js';
import { ALL, type Principal } from '../principal.js';
import type { HandlerResult, HttpMethod, RouteContext, RouteDefinition } from '../router.js';
import { any, arr, bind, bool, enumOf, filterOf, int, map, obj, parseJson, type Schema, str } from './body.js';
import { type ClusterInfoSource, topologyBody } from './cluster.js';
import { AUDIT_LOG_SPEC, CORRELATED_MESSAGE_SUBSCRIPTION_SPEC, project, RESOURCE_BY_SEGMENT, RESOURCE_SPEC, RESOURCES, type ResourceSpec } from './entities.js';
import { evaluateExpression } from './expression.js';
import inventory from './inventory.json' with { type: 'json' };
import { bindingError, commandRejection, invalidArgument, invalidKey, notFoundProblem, rejection, renderCamundaProblem } from './problem.js';
import { CamundaRejection, type CamundaRuntime, type DeploymentItem, type DeploymentResource } from './runtime.js';

export interface CamundaModuleOptions {
  readonly store: ProjectionStore;
  /** Absent: command endpoints answer 503 UNAVAILABLE. */
  readonly runtime?: CamundaRuntime;
  /** Optional read-side services (defaulted directly over `store` when omitted). */
  readonly services?: {
    readonly resources?: Pick<ResourceService, 'form' | 'startForm' | 'userTaskForm' | 'resource' | 'content'>;
    readonly history?: Pick<HistoryService, 'callHierarchy'> & Partial<Pick<HistoryService, 'sequenceFlows' | 'deleteDecisionInstance' | 'deleteProcessInstance'>>;
    readonly statistics?: StatisticsService;
    readonly derived?: DerivedSearchService;
  };
  /** Maximum multipart deployment size. Defaults to 4 MiB, the documented request limit. */
  readonly maxDeploymentBytes?: number;
  /** Cluster facts for topology and status. Absent: both answer 503. */
  readonly cluster?: ClusterInfoSource;
  /** Clock for FEEL now() in expression evaluation. Default host time. */
  readonly now?: () => Date;
}

const DEFAULT_TENANT = '<default>';
const LONG = /^[+-]?\d{1,19}$/;
const KEY_VALUE = /^-?\d+$/;
const EVALUATION_INSTANCE = /^\d+-\d+$/;

function parseLongParam(name: string, value: string): string {
  const ok = LONG.test(value) && BigInt(value) <= 9223372036854775807n && BigInt(value) >= -9223372036854775808n;
  if (!ok) throw bindingError(`Failed to convert '${name}' with value: '${value}'`);
  return String(BigInt(value));
}

const json = (status: number, body: unknown): HandlerResult => ({ status, body: JSON.stringify(body), contentType: 'application/json' });
/** Camunda 8.10.12 answers every 204 with an empty body and content-type application/json (recorded). */
const noContent: HandlerResult = { status: 204, contentType: 'application/json' };

function tenantsOf(principal: Principal | undefined): readonly string[] | undefined {
  if (!principal || principal.tenants.includes(ALL)) return undefined;
  return principal.tenants;
}

function scalarSchema(entity: Entity, resource: ResourceSpec, field: string): Schema {
  const enumValues = resource.filterEnums?.[field];
  if (enumValues) return enumOf(enumValues);
  const spec = entitySpec(entity).fields[field];
  switch (spec?.type) {
    case 'int':
      return int;
    case 'bool':
      return bool;
    case 'json':
      return map;
    default:
      return str;
  }
}

function searchFilterFields(resource: ResourceSpec): Record<string, Schema> {
  const filterFields: Record<string, Schema> = {};
  for (const field of [...resource.fields, ...(resource.filterExtras ?? [])]) {
    if (resource.filterExcluded?.includes(field)) continue;
    const spec = entitySpec(resource.entity).fields[field];
    filterFields[field] = spec?.type === 'list' ? filterOf(str) : spec?.type === 'json' ? any : filterOf(scalarSchema(resource.entity, resource, field));
  }
  if (resource.entity === 'userTask') {
    filterFields.candidateGroup = filterOf(str);
    filterFields.candidateUser = filterOf(str);
  }
  return filterFields;
}

function searchSchema(resource: ResourceSpec): Schema {
  return obj({
    filter: obj(searchFilterFields(resource)),
    sort: arr(obj({ field: enumOf(resource.sortable), order: enumOf(['ASC', 'DESC']) })),
    page: obj({ from: int, limit: int, after: str, before: str }),
  });
}

const PROCESS_INSTANCE_BATCH_EXTRAS: Readonly<Record<string, Schema>> = {
  variables: arr(obj({ name: str, value: any })),
  elementId: filterOf(str),
  elementInstanceState: filterOf(enumOf(['ACTIVE', 'COMPLETED', 'TERMINATED'])),
  hasElementInstanceIncident: filterOf(bool),
  errorMessage: filterOf(str),
  incidentErrorHashCode: filterOf(int),
  hasRetriesLeft: bool,
  batchOperationId: filterOf(str),
  batchOperationKey: filterOf(str),
};

function batchFilterSchema(resource: ResourceSpec): Schema {
  const base = searchFilterFields(resource);
  if (resource.entity !== 'processInstance') return obj(base);
  const all = { ...base, ...PROCESS_INSTANCE_BATCH_EXTRAS };
  return obj({ ...all, $or: arr(obj(all)) });
}

interface SearchBody {
  filter?: Record<string, unknown>;
  sort?: { field: string; order?: string }[];
  page?: { from?: number; limit?: number; after?: string; before?: string };
}

function validateFilterKeys(resource: ResourceSpec, filter: Record<string, unknown> | undefined): void {
  if (!filter) return;
  for (const [field, value] of Object.entries(filter)) {
    if (field === '$or' && Array.isArray(value)) {
      for (const branch of value) {
        if (branch && typeof branch === 'object') validateFilterKeys(resource, branch as Record<string, unknown>);
      }
      continue;
    }
    if (!resource.keyFields.includes(field)) continue;
    const values =
      typeof value === 'object' && value !== null
        ? Object.entries(value).flatMap(([op, operand]) => (op === '$exists' ? [] : Array.isArray(operand) ? operand : [operand]))
        : [value];
    for (const item of values) if (!KEY_VALUE.test(String(item))) throw invalidKey(field, item);
  }
}

function validateAllowedBatchState(filter: Record<string, unknown>, allowed: readonly string[]): void {
  const raw = filter.state;
  if (raw === undefined) return;
  const reject = (value: unknown) => invalidArgument(`Batch operation filter state '${String(value)}' is invalid; only [${allowed.join(', ')}] may be targeted.`);
  if (typeof raw === 'string') {
    if (!allowed.includes(raw)) throw reject(raw);
    return;
  }
  if (typeof raw === 'object' && raw !== null) {
    const op = raw as Record<string, unknown>;
    if (typeof op.$eq === 'string' && !allowed.includes(op.$eq)) throw reject(op.$eq);
    if (Array.isArray(op.$in)) {
      for (const item of op.$in) if (typeof item !== 'string' || !allowed.includes(item)) throw reject(item);
    }
  }
}

function validateSearch(resource: ResourceSpec, body: SearchBody): void {
  const page = body.page ?? {};
  const present = (['from', 'after', 'before'] as const).filter((name) => page[name] !== undefined);
  if (present.length > 1) throw bindingError('Only one of [from, after, before] is allowed.');
  for (const name of ['limit', 'from'] as const) {
    const value = page[name];
    if (value !== undefined && value < 0) throw invalidArgument(`The value for page.${name} is '${value}' but must be a non-negative number.`);
  }
  validateFilterKeys(resource, body.filter);
}

async function bodyOf(req: IncomingMessage, maxBytes?: number): Promise<unknown> {
  return parseJson(await readBody(req, maxBytes));
}

function translate(error: unknown): never {
  if (error instanceof CamundaRejection) throw commandRejection(error.command, error.code, error.reason);
  if (error instanceof GatewayError) throw error;
  if (isStoreError(error, 'invalid-cursor')) throw error;
  if (isStoreError(error, 'not-found')) throw notFoundProblem(error.message);
  if (isStoreError(error)) throw invalidArgument(error.message);
  throw error;
}

/** Deployment items with every slot Camunda renders, null where absent, in its order. */
function deploymentItem(item: DeploymentItem): Record<string, unknown> {
  const has = (name: string) => (name in item ? (item as Record<string, unknown>)[name] : null);
  const pick = (value: unknown, fields: readonly string[]) =>
    value === null ? null : Object.fromEntries(fields.map((field) => [field, (value as Record<string, unknown>)[field] ?? null]));
  return {
    processDefinition: pick(has('processDefinition'), ['processDefinitionId', 'processDefinitionVersion', 'resourceName', 'tenantId', 'processDefinitionKey']),
    decisionDefinition: pick(has('decisionDefinition'), [
      'decisionDefinitionId',
      'version',
      'name',
      'tenantId',
      'decisionRequirementsId',
      'decisionDefinitionKey',
      'decisionRequirementsKey',
    ]),
    decisionRequirements: pick(has('decisionRequirements'), [
      'decisionRequirementsId',
      'decisionRequirementsName',
      'version',
      'resourceName',
      'tenantId',
      'decisionRequirementsKey',
    ]),
    form: has('form'),
    resource: has('resource'),
  };
}

// Consume one whole parameter at a time so quoted values cannot introduce another parameter.
function headerParameters(header: string): Map<string, string> {
  const values = new Map<string, string>();
  const parameter = /;[ \t]*([!#$%&'*+.^_`|~\w-]+)[ \t]*=[ \t]*(?:"((?:[^"\\\r\n]|\\[^\r\n])*)"|([!#$%&'*+.^_`|~\w-]+))[ \t]*(?=;|$)/y;
  parameter.lastIndex = header.indexOf(';');
  if (parameter.lastIndex < 0) return values;
  while (parameter.lastIndex < header.length) {
    const match = parameter.exec(header);
    if (!match) throw bindingError('Invalid multipart header parameter.');
    const key = match[1].toLowerCase();
    if (values.has(key)) throw bindingError('Duplicate multipart header parameter.');
    values.set(key, match[2] === undefined ? match[3] : match[2].replace(/\\(.)/gs, '$1'));
  }
  return values;
}

/** Splits a multipart/form-data body into parts (RFC 7578). */
export function parseMultipart(body: Buffer, contentType: string | undefined): { name: string; filename?: string; content: Buffer }[] {
  const boundary = headerParameters(contentType ?? '').get('boundary');
  if (!boundary) throw bindingError("Required part 'resources' is not present.");
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: { name: string; filename?: string; content: Buffer }[] = [];
  const crlf = (offset: number) => body[offset] === 13 && body[offset + 1] === 10;
  let start: number | undefined;
  for (let at = body.indexOf(delimiter); at !== -1; at = body.indexOf(delimiter, at + delimiter.length)) {
    if (at !== 0 && !crlf(at - 2)) continue;
    let end = at + delimiter.length;
    const closing = body[end] === 45 && body[end + 1] === 45;
    if (closing) end += 2;
    while (body[end] === 32 || body[end] === 9) end++;
    if (!crlf(end) && !(closing && end === body.length)) continue;
    if (start === undefined) {
      if (closing) break;
      start = end + 2;
      continue;
    }
    const section = body.subarray(start, at - 2);
    const headerEnd = section.indexOf('\r\n\r\n');
    if (headerEnd !== -1) {
      const headers = decodeRequestText(section.subarray(0, headerEnd));
      const disposition = headerParameters(/^content-disposition:[^\r\n]*/im.exec(headers)?.[0] ?? '');
      const name = disposition.get('name');
      const filename = disposition.get('filename');
      const content = section.subarray(headerEnd + 4);
      if (name !== undefined) parts.push({ name, ...(filename !== undefined ? { filename } : {}), content });
    }
    if (closing) break;
    start = end + 2;
  }
  return parts;
}

export function camundaModule(options: CamundaModuleOptions): GatewayModule {
  const { store } = options;
  const readStore = { projections: store } as unknown as RiceFlowStore;
  const resourcesService =
    options.services?.resources ??
    createResourceService({
      store: readStore,
      deployments: { reconcileStarts: async () => undefined },
    });
  const defaultHistory = createHistoryService({ store: readStore });
  const historyService = options.services?.history ? { ...defaultHistory, ...options.services.history } : defaultHistory;
  const statisticsService = options.services?.statistics ?? createStatisticsService({ store: readStore });
  const derivedService = options.services?.derived ?? createDerivedSearchService({ store: readStore });
  const runtime = (): CamundaRuntime => {
    if (!options.runtime) throw rejection('UNAVAILABLE', 'The runtime services are not configured on this gateway.');
    return options.runtime;
  };

  const routes = (context: ModuleContext): RouteDefinition[] => {
    const out: RouteDefinition[] = [];
    const add = (method: HttpMethod, path: string, operationId: string, handler: (c: RouteContext) => Promise<HandlerResult>, role: 'reader' | 'writer' = 'reader') =>
      out.push({
        surface: 'camunda',
        method,
        path: `/v2${path}`,
        operationId: `camunda_${operationId}`,
        auth: 'required',
        role,
        handler: (c) => handler(c).catch(translate),
        openapi: camundaOperation(method, `/v2${path}`),
      });
    const tenantOf = (c: RouteContext, tenantId: unknown): string => {
      const tenant = typeof tenantId === 'string' && tenantId !== '' ? tenantId : DEFAULT_TENANT;
      context.namespaces.authorizeTenant(c.principal as Principal, tenant);
      return tenant;
    };
    const visible = (c: RouteContext, row: Readonly<Record<string, unknown>> | undefined) => {
      const tenants = tenantsOf(c.principal);
      return row !== undefined && (tenants === undefined || tenants.includes(String(row.tenantId ?? DEFAULT_TENANT)));
    };

    const search = (resource: ResourceSpec, path: string, operationId: string, forced?: (c: RouteContext) => Record<string, string>) => {
      const schema = searchSchema(resource);
      add('POST', path, operationId, async (c) => {
        const bound = bind<SearchBody>(schema, await bodyOf(c.req));
        const body = forced ? { ...bound, filter: { ...bound.filter, ...forced(c) } } : bound;
        validateSearch(resource, body);
        const query = resource.entity === 'elementInstance' && body.filter?.type === undefined ? { ...body, filter: { ...body.filter, type: { $neq: 'PROCESS' } } } : body;
        let result: Awaited<ReturnType<ProjectionStore['search']>>;
        try {
          const tenantIds = tenantsOf(c.principal);
          // Camunda accepts any non-negative limit; the store serves at most MAX_LIMIT rows per page.
          const page = query.page?.limit !== undefined && query.page.limit > MAX_LIMIT ? { ...query.page, limit: MAX_LIMIT } : query.page;
          result = await store.search(resource.entity, { ...query, ...(page ? { page } : {}) } as never, tenantIds ? { tenantIds } : {});
        } catch (error) {
          if (isStoreError(error, 'invalid-cursor')) throw invalidArgument(`Cannot decode pagination cursor '${body.page?.after ?? body.page?.before}'`);
          throw error;
        }
        return json(200, {
          items: result.items.map((item) => {
            const projected = project(resource, item, 'search');
            if (resource.entity === 'job') {
              projected.deniedReason ??= '';
              projected.errorCode ??= '';
              projected.errorMessage ??= '';
              projected.isDenied ??= false;
            } else if (resource.entity === 'messageSubscription') {
              projected.processDefinitionName ??= '';
            } else if (resource.entity === 'resource') {
              projected.versionTag ??= '';
            }
            return projected;
          }),
          page: result.page,
        });
      });
    };
    const incidents = RESOURCES.find((resource) => resource.entity === 'incident') as ResourceSpec;
    search(incidents, '/process-instances/{processInstanceKey}/incidents/search', 'searchProcessInstanceIncidents', (c) => ({
      processInstanceKey: parseLongParam('processInstanceKey', c.params.processInstanceKey as string),
    }));
    search(incidents, '/element-instances/{elementInstanceKey}/incidents/search', 'searchElementInstanceIncidents', (c) => ({
      elementInstanceKey: parseLongParam('elementInstanceKey', c.params.elementInstanceKey as string),
    }));

    for (const resource of RESOURCES) {
      search(resource, `/${resource.segment}/search`, `search_${resource.entity}`);
      if (resource.get === false) continue;
      add('GET', `/${resource.segment}/{${resource.keyParam}}`, `get_${resource.entity}`, async (c) => {
        const raw = c.params[resource.keyParam] as string;
        let key: string;
        if (resource.keyKind === 'evaluation-instance') {
          if (!EVALUATION_INSTANCE.test(raw))
            throw invalidArgument(
              `The provided decisionEvaluationInstanceKey '${raw}' is not a valid decision evaluation instance key. Expected a value matching the pattern '^\\d+-\\d+$' (e.g. '2251799813684367-1').`,
            );
          key = raw;
        } else key = parseLongParam(resource.keyParam, raw);
        const row = (await store.get(resource.entity, key)) as Readonly<Record<string, unknown>> | undefined;
        if (!row || !visible(c, row)) throw notFoundProblem(`${resource.label} with key '${key}' not found`);
        const item = { ...toCamundaItem(resource.entity, row as never), ...pickInternal(row, resource) };
        return json(200, project(resource, item, 'get'));
      });
    }

    search(RESOURCE_SPEC, '/resources/search', 'search_resource');
    add('GET', '/resources/{resourceKey}', 'get_resource', async (c) => {
      const key = parseLongParam('resourceKey', c.params.resourceKey as string);
      const row = (await store.get('resource', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`Resource with key '${key}' not found`);
      return json(200, await resourcesService.resource(key));
    });
    add('GET', '/resources/{resourceKey}/content', 'getResourceContent', async (c) => {
      const key = parseLongParam('resourceKey', c.params.resourceKey as string);
      const row = (await store.get('resource', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`Resource with key '${key}' not found`);
      const text = await resourcesService.content(key);
      const trimmed = text.trimStart();
      return { status: 200, body: text, contentType: trimmed.startsWith('{') || trimmed.startsWith('[') ? 'application/json' : 'text/plain;charset=UTF-8' };
    });
    add('GET', '/resources/{resourceKey}/content/binary', 'getResourceContentBinary', async (c) => {
      const key = parseLongParam('resourceKey', c.params.resourceKey as string);
      const row = (await store.get('resource', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`Resource with key '${key}' not found`);
      const text = await resourcesService.content(key);
      return { status: 200, body: Buffer.from(text, 'utf8'), contentType: 'application/octet-stream' };
    });
    add(
      'POST',
      '/resources/{resourceKey}/deletion',
      'deleteResource',
      async (c) => {
        const key = parseLongParam('resourceKey', c.params.resourceKey as string);
        const body = bind<{ deleteHistory?: boolean; operationReference?: number }>(obj({ deleteHistory: bool, operationReference: int }), await bodyOf(c.req));
        const result = await runtime().deleteResource(key, { ...(body.deleteHistory !== undefined ? { deleteHistory: body.deleteHistory } : {}) }, tenantsOf(c.principal));
        return json(200, { resourceKey: result.resourceKey, batchOperation: result.batchOperation });
      },
      'writer',
    );
    add('GET', '/forms/{formKey}', 'getForm', async (c) => {
      const key = parseLongParam('formKey', c.params.formKey as string);
      const row = (await store.get('form', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`Form with key '${key}' not found`);
      return json(200, await resourcesService.form(key));
    });
    add('GET', '/process-definitions/{processDefinitionKey}/form', 'getStartProcessForm', async (c) => {
      const key = parseLongParam('processDefinitionKey', c.params.processDefinitionKey as string);
      const row = (await store.get('processDefinition', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`Process Definition with key '${key}' not found`);
      const form = await resourcesService.startForm(key);
      return form ? json(200, form) : { status: 204 };
    });
    add('GET', '/user-tasks/{userTaskKey}/form', 'getUserTaskForm', async (c) => {
      const key = parseLongParam('userTaskKey', c.params.userTaskKey as string);
      const row = (await store.get('userTask', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`User Task with key '${key}' not found`);
      const form = await resourcesService.userTaskForm(key);
      return form ? json(200, form) : { status: 204 };
    });

    search(CORRELATED_MESSAGE_SUBSCRIPTION_SPEC, '/correlated-message-subscriptions/search', 'searchCorrelatedMessageSubscriptions');
    const waitStateFilter = obj({
      elementInstanceKey: filterOf(str),
      processInstanceKey: filterOf(str),
      rootProcessInstanceKey: filterOf(str),
      elementId: filterOf(str),
      elementType: filterOf(enumOf(RESOURCES.find((r) => r.entity === 'elementInstance')?.filterEnums?.type ?? [])),
      waitStateType: filterOf(enumOf(['JOB', 'MESSAGE', 'USER_TASK', 'TIMER', 'SIGNAL', 'CONDITIONAL'])),
    });
    const waitStateSchema = obj({
      filter: waitStateFilter,
      sort: arr(obj({ field: enumOf(['elementInstanceKey', 'processInstanceKey', 'elementId']), order: enumOf(['ASC', 'DESC']) })),
      page: obj({ from: int, limit: int, after: str, before: str }),
    });
    add('POST', '/element-instances/wait-states/search', 'searchElementInstanceWaitStates', async (c) => {
      const body = bind<SearchBody>(waitStateSchema, await bodyOf(c.req));
      validateSearch(
        {
          ...(RESOURCES.find((r) => r.entity === 'elementInstance') as ResourceSpec),
          keyFields: ['elementInstanceKey', 'processInstanceKey', 'rootProcessInstanceKey'],
        },
        body,
      );
      return json(200, await derivedService.waitStates(body as Readonly<Record<string, unknown>>, { tenantIds: tenantsOf(c.principal) }));
    });
    const nameFilterSchema = obj({ name: filterOf(str) });
    add('POST', '/process-definitions/{processDefinitionKey}/variable-names/search', 'searchProcessDefinitionVariableNames', async (c) => {
      const key = parseLongParam('processDefinitionKey', c.params.processDefinitionKey as string);
      const row = (await store.get('processDefinition', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`Process Definition with key '${key}' not found`);
      const body = bind<SearchBody>(obj({ filter: nameFilterSchema, page: obj({ from: int, limit: int, after: str, before: str }) }), await bodyOf(c.req));
      validateSearch({ ...(RESOURCES.find((r) => r.entity === 'variable') as ResourceSpec), keyFields: [] }, body);
      return json(200, await derivedService.variableNames(key, body as Readonly<Record<string, unknown>>));
    });
    const userTaskVarSchema = obj({
      filter: nameFilterSchema,
      sort: arr(obj({ field: enumOf(['value', 'name', 'tenantId', 'variableKey', 'scopeKey', 'processInstanceKey']), order: enumOf(['ASC', 'DESC']) })),
      page: obj({ from: int, limit: int, after: str, before: str }),
    });
    add('POST', '/user-tasks/{userTaskKey}/variables/search', 'searchUserTaskVariables', async (c) => {
      const key = parseLongParam('userTaskKey', c.params.userTaskKey as string);
      const row = (await store.get('userTask', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`User Task with key '${key}' not found`);
      const body = bind<SearchBody>(userTaskVarSchema, await bodyOf(c.req));
      validateSearch(RESOURCES.find((r) => r.entity === 'variable') as ResourceSpec, body);
      return json(200, await derivedService.userTaskVariables(key, body as Readonly<Record<string, unknown>>));
    });
    add('POST', '/user-tasks/{userTaskKey}/effective-variables/search', 'searchUserTaskEffectiveVariables', async (c) => {
      const key = parseLongParam('userTaskKey', c.params.userTaskKey as string);
      const row = (await store.get('userTask', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`User Task with key '${key}' not found`);
      const body = bind<SearchBody>(userTaskVarSchema, await bodyOf(c.req));
      validateSearch(RESOURCES.find((r) => r.entity === 'variable') as ResourceSpec, body);
      return json(200, await derivedService.userTaskEffectiveVariables(key, body as Readonly<Record<string, unknown>>));
    });
    const userTaskAuditSchema = searchSchema(AUDIT_LOG_SPEC);
    add('POST', '/user-tasks/{userTaskKey}/audit-logs/search', 'searchUserTaskAuditLogs', async (c) => {
      const key = parseLongParam('userTaskKey', c.params.userTaskKey as string);
      const row = (await store.get('userTask', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`User Task with key '${key}' not found`);
      const body = bind<SearchBody>(userTaskAuditSchema, await bodyOf(c.req));
      validateSearch(AUDIT_LOG_SPEC, body);
      const tenantIds = tenantsOf(c.principal);
      const page = body.page?.limit !== undefined && body.page.limit > MAX_LIMIT ? { ...body.page, limit: MAX_LIMIT } : body.page;
      try {
        const result = await derivedService.userTaskAuditLogs(
          key,
          { ...body, ...(page ? { page } : {}) } as Readonly<Record<string, unknown>>,
          tenantIds ? { tenantIds } : undefined,
        );
        return json(200, { items: result.items.map((item) => project(AUDIT_LOG_SPEC, item, 'search')), page: result.page });
      } catch (error) {
        if (isStoreError(error, 'invalid-cursor')) throw invalidArgument(`Cannot decode pagination cursor '${body.page?.after ?? body.page?.before}'`);
        throw error;
      }
    });

    // The definition row decides tenant visibility before the runtime is asked for the XML.
    const xml = (path: string, operationId: string, param: string, label: string, entity: Entity, read: (key: string) => Promise<string | undefined>) =>
      add('GET', path, operationId, async (c) => {
        const key = parseLongParam(param, c.params[param] as string);
        const row = (await store.get(entity, key)) as Readonly<Record<string, unknown>> | undefined;
        if (!visible(c, row)) throw notFoundProblem(`${label} with key '${key}' not found`);
        const text = await read(key);
        if (text === undefined) throw notFoundProblem(`${label} with key '${key}' not found`);
        return { status: 200, body: text, contentType: 'text/xml;charset=UTF-8' };
      });
    xml('/process-definitions/{processDefinitionKey}/xml', 'getProcessDefinitionXml', 'processDefinitionKey', 'Process Definition', 'processDefinition', (key) =>
      runtime().processDefinitionXml(key),
    );
    xml('/decision-definitions/{decisionDefinitionKey}/xml', 'getDecisionDefinitionXml', 'decisionDefinitionKey', 'Decision Definition', 'decisionDefinition', (key) =>
      runtime().decisionDefinitionXml(key),
    );
    xml('/decision-requirements/{decisionRequirementsKey}/xml', 'getDecisionRequirementsXml', 'decisionRequirementsKey', 'Decision Requirements', 'decisionRequirements', (key) =>
      runtime().decisionRequirementsXml(key),
    );

    add(
      'POST',
      '/deployments',
      'createDeployment',
      async (c) => {
        const type = c.req.headers['content-type'] ?? '';
        if (!/^multipart\/form-data/i.test(type))
          throw new GatewayError({ grpcCode: 3, title: 'Unsupported Media Type', detail: `Content-Type '${type.split(';')[0]}' is not supported.`, status: 415 });
        const parts = parseMultipart(await readBody(c.req, options.maxDeploymentBytes ?? 4 * 1024 * 1024), c.req.headers['content-type']);
        const resources: DeploymentResource[] = parts.filter((part) => part.name === 'resources').map((part) => ({ name: part.filename ?? 'resource', content: part.content }));
        if (resources.length === 0) throw bindingError("Required part 'resources' is not present.");
        const tenantPart = parts.find((part) => part.name === 'tenantId')?.content;
        const result = await runtime().deploy(resources, tenantOf(c, tenantPart && decodeRequestText(tenantPart)));
        return json(200, { deploymentKey: result.deploymentKey, tenantId: result.tenantId, deployments: result.deployments.map(deploymentItem) });
      },
      'writer',
    );

    const createSchema = obj({
      processDefinitionId: str,
      processDefinitionKey: str,
      processDefinitionVersion: int,
      variables: map,
      tenantId: str,
      operationReference: int,
      startInstructions: arr(obj({ elementId: str })),
      runtimeInstructions: arr(any),
      awaitCompletion: bool,
      fetchVariables: arr(str),
      requestTimeout: int,
      tags: arr(str),
      businessId: str,
    });
    add(
      'POST',
      '/process-instances',
      'createProcessInstance',
      async (c) => {
        const body = bind<Record<string, unknown>>(createSchema, await bodyOf(c.req));
        const hasId = body.processDefinitionId !== undefined;
        const hasKey = body.processDefinitionKey !== undefined;
        if (!hasId && !hasKey) throw bindingError('At least one of [processDefinitionId, processDefinitionKey] is required');
        if (hasId && hasKey) throw bindingError('Only one of [processDefinitionId, processDefinitionKey] is allowed');
        if (hasKey && !KEY_VALUE.test(String(body.processDefinitionKey))) throw invalidKey('processDefinitionKey', body.processDefinitionKey);
        const created = await runtime().createProcessInstance({ ...(body as object), tenantId: tenantOf(c, body.tenantId) });
        return json(200, {
          processDefinitionId: created.processDefinitionId,
          processDefinitionVersion: created.processDefinitionVersion,
          tenantId: created.tenantId,
          variables: created.variables,
          processDefinitionKey: created.processDefinitionKey,
          processInstanceKey: created.processInstanceKey,
          tags: created.tags,
          businessId: created.businessId,
        });
      },
      'writer',
    );
    add(
      'POST',
      '/process-instances/{processInstanceKey}/cancellation',
      'cancelProcessInstance',
      async (c) => {
        bind(obj({ operationReference: int }), await bodyOf(c.req));
        await runtime().cancelProcessInstance(parseLongParam('processInstanceKey', c.params.processInstanceKey as string), tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );

    const instanceKey = (c: RouteContext) => parseLongParam('processInstanceKey', c.params.processInstanceKey as string);
    /** The instance row must exist and be visible (Camunda answers these two endpoints from secondary storage first). */
    const visibleInstance = async (c: RouteContext, key: string) => {
      const row = (await store.get('processInstance', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`Process Instance with key '${key}' not found`);
    };
    add('GET', '/process-instances/{processInstanceKey}/call-hierarchy', 'getProcessInstanceCallHierarchy', async (c) => {
      const key = instanceKey(c);
      await visibleInstance(c, key);
      return json(200, await historyService.callHierarchy(key));
    });
    add('GET', '/process-instances/{processInstanceKey}/sequence-flows', 'getProcessInstanceSequenceFlows', async (c) => {
      const key = instanceKey(c);
      await visibleInstance(c, key);
      return json(200, await historyService.sequenceFlows(key));
    });
    const adHocActivationSchema = obj({
      elements: arr(obj({ elementId: str, variables: map })),
      cancelRemainingInstances: bool,
    });
    add(
      'POST',
      '/element-instances/ad-hoc-activities/{adHocSubProcessInstanceKey}/activation',
      'activateAdHocSubProcessActivities',
      async (c) => {
        const key = parseLongParam('adHocSubProcessInstanceKey', c.params.adHocSubProcessInstanceKey as string);
        const body =
          bind<{ elements?: { elementId?: string; variables?: Record<string, unknown> }[]; cancelRemainingInstances?: boolean }>(adHocActivationSchema, await bodyOf(c.req)) ?? {};
        if (body.elements === undefined) throw invalidArgument('No elements provided.');
        const elements = body.elements.map((item) => {
          if (!item.elementId) throw invalidArgument('Each element requires elementId.');
          return { elementId: item.elementId, ...(item.variables !== undefined ? { variables: item.variables } : {}) };
        });
        await runtime().activateAdHocActivities(
          key,
          { elements, ...(body.cancelRemainingInstances !== undefined ? { cancelRemainingInstances: body.cancelRemainingInstances } : {}) },
          tenantsOf(c.principal),
        );
        return noContent;
      },
      'writer',
    );
    add('GET', '/process-instances/{processInstanceKey}/statistics/element-instances', 'getProcessInstanceElementStatistics', async (c) => {
      const key = instanceKey(c);
      await visibleInstance(c, key);
      return json(200, await statisticsService.processInstanceElements(key));
    });
    add('GET', '/process-instances/{processInstanceKey}/statistics/wait-states', 'getProcessInstanceWaitStatesStatistics', async (c) => {
      const key = instanceKey(c);
      await visibleInstance(c, key);
      return json(200, await statisticsService.processInstanceWaitStates(key));
    });
    add('POST', '/process-definitions/{processDefinitionKey}/statistics/element-instances', 'getProcessDefinitionElementStatistics', async (c) => {
      const key = parseLongParam('processDefinitionKey', c.params.processDefinitionKey as string);
      const row = (await store.get('processDefinition', key)) as Readonly<Record<string, unknown>> | undefined;
      if (!visible(c, row)) throw notFoundProblem(`Process Definition with key '${key}' not found`);
      const body = bind<{ filter?: Record<string, unknown> }>(obj({ filter: map }), await bodyOf(c.req));
      return json(200, await statisticsService.processDefinitionElements(key, body, { tenantIds: tenantsOf(c.principal) }));
    });
    const offsetStatsSchema = obj({
      filter: map,
      page: obj({ from: int, limit: int }),
      sort: arr(obj({ field: str, order: enumOf(['ASC', 'DESC']) })),
    });
    const cursorStatsSchema = obj({
      filter: map,
      page: obj({ after: str, limit: int }),
    });
    add('POST', '/process-definitions/statistics/process-instances', 'getProcessDefinitionInstanceStatistics', async (c) => {
      const body = bind(obj({ page: obj({ from: int, limit: int }), sort: arr(obj({ field: str, order: enumOf(['ASC', 'DESC']) })) }), await bodyOf(c.req));
      return json(200, await statisticsService.processDefinitionInstances(body, { tenantIds: tenantsOf(c.principal) }));
    });
    add('POST', '/process-definitions/statistics/process-instances-by-version', 'getProcessDefinitionInstanceVersionStatistics', async (c) => {
      const body = bind(offsetStatsSchema, await bodyOf(c.req));
      return json(200, await statisticsService.processDefinitionInstanceVersions(body, { tenantIds: tenantsOf(c.principal) }));
    });
    add('POST', '/process-definitions/statistics/message-subscriptions', 'getProcessDefinitionMessageSubscriptionStatistics', async (c) => {
      const body = bind(cursorStatsSchema, await bodyOf(c.req));
      return json(200, await statisticsService.processDefinitionMessageSubscriptions(body, { tenantIds: tenantsOf(c.principal) }));
    });
    add('POST', '/incidents/statistics/process-instances-by-error', 'getIncidentProcessInstanceStatisticsByError', async (c) => {
      const body = bind(obj({ page: obj({ from: int, limit: int }), sort: arr(obj({ field: str, order: enumOf(['ASC', 'DESC']) })) }), await bodyOf(c.req));
      return json(200, await statisticsService.incidentsByError(body, { tenantIds: tenantsOf(c.principal) }));
    });
    add('POST', '/incidents/statistics/process-instances-by-definition', 'getIncidentProcessInstanceStatisticsByDefinition', async (c) => {
      const body = bind(offsetStatsSchema, await bodyOf(c.req));
      return json(200, await statisticsService.incidentsByDefinition(body, { tenantIds: tenantsOf(c.principal) }));
    });
    add('GET', '/jobs/statistics/global', 'getGlobalJobStatistics', async (c) => {
      const from = c.url.searchParams.get('from') ?? undefined;
      const to = c.url.searchParams.get('to') ?? undefined;
      const jobType = c.url.searchParams.get('jobType') ?? undefined;
      return json(200, await statisticsService.jobsGlobal({ from, to, jobType }, { tenantIds: tenantsOf(c.principal) }));
    });
    add('POST', '/jobs/statistics/by-types', 'getJobStatisticsByTypes', async (c) => {
      const body = bind(cursorStatsSchema, await bodyOf(c.req));
      return json(200, await statisticsService.jobsByTypes(body, { tenantIds: tenantsOf(c.principal) }));
    });
    add('POST', '/jobs/statistics/by-workers', 'getJobStatisticsByWorkers', async (c) => {
      const body = bind(cursorStatsSchema, await bodyOf(c.req));
      return json(200, await statisticsService.jobsByWorkers(body, { tenantIds: tenantsOf(c.principal) }));
    });
    add('POST', '/jobs/statistics/time-series', 'getJobStatisticsTimeSeries', async (c) => {
      const body = bind(cursorStatsSchema, await bodyOf(c.req));
      return json(200, await statisticsService.jobsTimeSeries(body, { tenantIds: tenantsOf(c.principal) }));
    });
    add('POST', '/jobs/statistics/errors', 'getJobStatisticsErrors', async (c) => {
      const body = bind(cursorStatsSchema, await bodyOf(c.req));
      return json(200, await statisticsService.jobsErrors(body, { tenantIds: tenantsOf(c.principal) }));
    });
    add(
      'POST',
      '/process-instances/{processInstanceKey}/suspension',
      'suspendProcessInstance',
      async (c) => {
        bind(obj({ operationReference: int }), await bodyOf(c.req));
        await runtime().suspendProcessInstance(instanceKey(c), tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/process-instances/{processInstanceKey}/resumption',
      'resumeProcessInstance',
      async (c) => {
        bind(obj({ operationReference: int }), await bodyOf(c.req));
        await runtime().resumeProcessInstance(instanceKey(c), tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/process-instances/{processInstanceKey}/deletion',
      'deleteProcessInstance',
      async (c) => {
        bind(obj({ operationReference: int }), await bodyOf(c.req));
        const key = instanceKey(c);
        await visibleInstance(c, key);
        await runtime().deleteProcessInstance(key, tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/decision-instances/{decisionEvaluationKey}/deletion',
      'deleteDecisionInstance',
      async (c) => {
        const key = parseLongParam('decisionEvaluationKey', c.params.decisionEvaluationKey as string);
        bind(obj({ operationReference: int }), await bodyOf(c.req));
        const tenantIds = tenantsOf(c.principal);
        const found = await store.search('decisionInstance', { filter: { decisionEvaluationKey: key }, page: { limit: 1 } }, tenantIds ? { tenantIds } : {});
        if (found.items.length === 0) throw notFoundProblem(`Decision Instance with key '${key}' not found`);
        await historyService.deleteDecisionInstance(key);
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/process-instances/{processInstanceKey}/business-id-assignment',
      'assignProcessInstanceBusinessId',
      async (c) => {
        const body = bind<{ businessId?: string }>(obj({ businessId: str }), await bodyOf(c.req));
        if (body.businessId === undefined || body.businessId === '') throw invalidArgument('No businessId provided.');
        await runtime().assignBusinessId(instanceKey(c), body.businessId, tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/process-instances/{processInstanceKey}/incident-resolution',
      'resolveProcessInstanceIncidents',
      async (c) => {
        // Camunda does not read this body (recorded: unknown properties and malformed JSON are accepted).
        const key = instanceKey(c);
        await visibleInstance(c, key);
        const result = await runtime().resolveProcessInstanceIncidents(key, tenantsOf(c.principal));
        return json(200, { batchOperationKey: result.batchOperationKey, batchOperationType: result.batchOperationType });
      },
      'writer',
    );
    const varInstSchema = obj({ variables: map, scopeId: str });
    const modificationSchema = obj({
      operationReference: int,
      activateInstructions: arr(obj({ elementId: str, ancestorElementInstanceKey: str, variableInstructions: arr(varInstSchema) })),
      moveInstructions: arr(
        obj({
          sourceElementInstruction: obj({ sourceType: enumOf(['byId', 'byKey']), sourceElementId: str, sourceElementInstanceKey: str }),
          targetElementId: str,
          ancestorScopeInstruction: obj({ ancestorScopeType: enumOf(['direct', 'inferred', 'sourceParent']), ancestorElementInstanceKey: str }),
          variableInstructions: arr(varInstSchema),
        }),
      ),
      terminateInstructions: arr(obj({ elementInstanceKey: str, elementId: str })),
    });
    const toVariableInstructions = (list: readonly { variables?: Record<string, unknown>; scopeId?: string }[] | undefined): VariableInstruction[] | undefined =>
      list?.map((v) => {
        if (!v.variables) throw invalidArgument('Each variableInstruction requires variables.');
        return { variables: v.variables as VariableInstruction['variables'], ...(v.scopeId !== undefined ? { scopeId: v.scopeId } : {}) };
      });
    const toAncestorScope = (raw: { ancestorScopeType?: string; ancestorElementInstanceKey?: string } | undefined): AncestorScope | undefined => {
      if (!raw) return undefined;
      if (!raw.ancestorScopeType) throw invalidArgument('ancestorScopeInstruction.ancestorScopeType is required.');
      if (raw.ancestorScopeType === 'direct') {
        if (raw.ancestorElementInstanceKey !== undefined && !KEY_VALUE.test(raw.ancestorElementInstanceKey)) {
          throw invalidKey('ancestorElementInstanceKey', raw.ancestorElementInstanceKey);
        }
        return { kind: 'direct', ancestorElementInstanceKey: raw.ancestorElementInstanceKey ?? '-1' };
      }
      if (raw.ancestorElementInstanceKey !== undefined) {
        throw invalidArgument(`ancestorElementInstanceKey is only allowed when ancestorScopeType is 'direct'.`);
      }
      return { kind: raw.ancestorScopeType as 'inferred' | 'sourceParent' };
    };
    const parseModificationPlan = (raw: {
      activateInstructions?: { elementId?: string; ancestorElementInstanceKey?: string; variableInstructions?: { variables?: Record<string, unknown>; scopeId?: string }[] }[];
      moveInstructions?: {
        sourceElementInstruction?: { sourceType?: string; sourceElementId?: string; sourceElementInstanceKey?: string };
        targetElementId?: string;
        ancestorScopeInstruction?: { ancestorScopeType?: string; ancestorElementInstanceKey?: string };
        variableInstructions?: { variables?: Record<string, unknown>; scopeId?: string }[];
      }[];
      terminateInstructions?: { elementInstanceKey?: string; elementId?: string }[];
    }): ModificationPlan => {
      const activate: ActivateInstruction[] | undefined = raw.activateInstructions?.map((inst) => {
        if (!inst.elementId) throw invalidArgument('activateInstructions.elementId is required.');
        if (inst.ancestorElementInstanceKey !== undefined && !KEY_VALUE.test(inst.ancestorElementInstanceKey)) {
          throw invalidKey('ancestorElementInstanceKey', inst.ancestorElementInstanceKey);
        }
        const variables = toVariableInstructions(inst.variableInstructions);
        return {
          elementId: inst.elementId,
          ...(inst.ancestorElementInstanceKey !== undefined ? { ancestorElementInstanceKey: inst.ancestorElementInstanceKey } : {}),
          ...(variables !== undefined ? { variables } : {}),
        };
      });
      const move: MoveInstruction[] | undefined = raw.moveInstructions?.map((inst) => {
        const src = inst.sourceElementInstruction;
        if (!src) throw invalidArgument('moveInstructions.sourceElementInstruction is required.');
        if (!inst.targetElementId) throw invalidArgument('moveInstructions.targetElementId is required.');
        let source: MoveInstruction['source'];
        if (src.sourceType === 'byId') {
          if (!src.sourceElementId || src.sourceElementInstanceKey !== undefined) {
            throw invalidArgument("sourceElementInstruction with sourceType 'byId' requires sourceElementId.");
          }
          source = { elementId: src.sourceElementId };
        } else if (src.sourceType === 'byKey') {
          if (!src.sourceElementInstanceKey || src.sourceElementId !== undefined) {
            throw invalidArgument("sourceElementInstruction with sourceType 'byKey' requires sourceElementInstanceKey.");
          }
          if (!KEY_VALUE.test(src.sourceElementInstanceKey)) throw invalidKey('sourceElementInstanceKey', src.sourceElementInstanceKey);
          source = { elementInstanceKey: src.sourceElementInstanceKey };
        } else {
          throw invalidArgument('sourceElementInstruction.sourceType is required.');
        }
        const ancestor = toAncestorScope(inst.ancestorScopeInstruction);
        const variables = toVariableInstructions(inst.variableInstructions);
        return {
          source,
          targetElementId: inst.targetElementId,
          ...(ancestor !== undefined ? { ancestor } : {}),
          ...(variables !== undefined ? { variables } : {}),
        };
      });
      const terminate: TerminateInstruction[] | undefined = raw.terminateInstructions?.map((inst) => {
        const hasId = inst.elementId !== undefined && inst.elementId !== '';
        const hasKey = inst.elementInstanceKey !== undefined;
        if (hasId === hasKey) throw invalidArgument('terminateInstructions entries must set exactly one of elementId or elementInstanceKey.');
        if (hasKey) {
          if (!KEY_VALUE.test(inst.elementInstanceKey as string)) throw invalidKey('elementInstanceKey', inst.elementInstanceKey);
          return { elementInstanceKey: inst.elementInstanceKey as string };
        }
        return { elementId: inst.elementId as string };
      });
      return {
        ...(activate !== undefined ? { activate } : {}),
        ...(move !== undefined ? { move } : {}),
        ...(terminate !== undefined ? { terminate } : {}),
      };
    };
    add(
      'POST',
      '/process-instances/{processInstanceKey}/modification',
      'modifyProcessInstance',
      async (c) => {
        const body = bind<Parameters<typeof parseModificationPlan>[0]>(modificationSchema, await bodyOf(c.req)) ?? {};
        await runtime().modifyProcessInstance(instanceKey(c), parseModificationPlan(body), tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    const migrationSchema = obj({
      targetProcessDefinitionKey: str,
      mappingInstructions: arr(obj({ sourceElementId: str, targetElementId: str })),
      operationReference: int,
    });
    const piResource = RESOURCE_BY_SEGMENT.get('process-instances') as ResourceSpec;
    const diResource = RESOURCE_BY_SEGMENT.get('decision-instances') as ResourceSpec;
    const jobResource = RESOURCE_BY_SEGMENT.get('jobs') as ResourceSpec;
    const piBatchFilter = batchFilterSchema(piResource);
    const diBatchFilter = batchFilterSchema(diResource);
    const jobBatchFilter = batchFilterSchema(jobResource);
    const batchActor = (c: RouteContext) => (c.principal ? { actorType: 'CLIENT' as const, actorId: c.principal.subject } : undefined);
    const registerProcessFilterBatch = (
      path: string,
      operationId: string,
      type: 'CANCEL_PROCESS_INSTANCE' | 'DELETE_PROCESS_INSTANCE' | 'RESOLVE_INCIDENT' | 'RESUME_PROCESS_INSTANCE' | 'SUSPEND_PROCESS_INSTANCE',
      allowedStates?: readonly string[],
    ) => {
      const schema = obj({ filter: piBatchFilter, operationReference: int });
      add(
        'POST',
        path,
        operationId,
        async (c) => {
          const body = bind<{ filter?: Record<string, unknown> }>(schema, await bodyOf(c.req));
          if (body.filter === undefined) throw invalidArgument('No filter provided.');
          validateFilterKeys(piResource, body.filter);
          if (allowedStates) validateAllowedBatchState(body.filter, allowedStates);
          return json(200, await runtime().createBatchOperation({ type, filter: body.filter }, tenantsOf(c.principal), batchActor(c)));
        },
        'writer',
      );
    };
    registerProcessFilterBatch('/process-instances/cancellation', 'cancelProcessInstancesBatchOperation', 'CANCEL_PROCESS_INSTANCE', ['ACTIVE', 'SUSPENDED']);
    registerProcessFilterBatch('/process-instances/deletion', 'deleteProcessInstancesBatchOperation', 'DELETE_PROCESS_INSTANCE');
    registerProcessFilterBatch('/process-instances/incident-resolution', 'resolveIncidentsBatchOperation', 'RESOLVE_INCIDENT');
    registerProcessFilterBatch('/process-instances/resumption', 'resumeProcessInstancesBatchOperation', 'RESUME_PROCESS_INSTANCE', ['SUSPENDED']);
    registerProcessFilterBatch('/process-instances/suspension', 'suspendProcessInstancesBatchOperation', 'SUSPEND_PROCESS_INSTANCE', ['ACTIVE']);
    add(
      'POST',
      '/process-instances/migration',
      'migrateProcessInstancesBatchOperation',
      async (c) => {
        const body = bind<{
          filter?: Record<string, unknown>;
          migrationPlan?: { targetProcessDefinitionKey?: string; mappingInstructions?: { sourceElementId?: string; targetElementId?: string }[] };
        }>(
          obj({
            filter: piBatchFilter,
            migrationPlan: obj({ targetProcessDefinitionKey: str, mappingInstructions: arr(obj({ sourceElementId: str, targetElementId: str })) }),
            operationReference: int,
          }),
          await bodyOf(c.req),
        );
        if (body.filter === undefined) throw invalidArgument('No filter provided.');
        validateFilterKeys(piResource, body.filter);
        if (!body.migrationPlan) throw invalidArgument('No migrationPlan provided.');
        if (!body.migrationPlan.targetProcessDefinitionKey) throw invalidArgument('No targetProcessDefinitionKey provided.');
        if (!KEY_VALUE.test(body.migrationPlan.targetProcessDefinitionKey)) throw invalidKey('targetProcessDefinitionKey', body.migrationPlan.targetProcessDefinitionKey);
        if (body.migrationPlan.mappingInstructions === undefined) throw invalidArgument('No mappingInstructions provided.');
        const mappingInstructions = body.migrationPlan.mappingInstructions.map((m) => {
          if (!m.sourceElementId || !m.targetElementId) throw invalidArgument('Each mappingInstruction requires sourceElementId and targetElementId.');
          return { sourceElementId: m.sourceElementId, targetElementId: m.targetElementId };
        });
        return json(
          200,
          await runtime().createBatchOperation(
            {
              type: 'MIGRATE_PROCESS_INSTANCE',
              filter: body.filter,
              migrationPlan: { targetProcessDefinitionKey: body.migrationPlan.targetProcessDefinitionKey, mappingInstructions },
            },
            tenantsOf(c.principal),
            batchActor(c),
          ),
        );
      },
      'writer',
    );
    add(
      'POST',
      '/process-instances/modification',
      'modifyProcessInstancesBatchOperation',
      async (c) => {
        const body = bind<{
          filter?: Record<string, unknown>;
          moveInstructions?: { sourceElementId?: string; targetElementId?: string }[];
        }>(
          obj({
            filter: piBatchFilter,
            moveInstructions: arr(obj({ sourceElementId: str, targetElementId: str })),
            operationReference: int,
          }),
          await bodyOf(c.req),
        );
        if (body.filter === undefined) throw invalidArgument('No filter provided.');
        validateFilterKeys(piResource, body.filter);
        if (!body.moveInstructions?.length) throw invalidArgument('No moveInstructions provided.');
        const moveInstructions = body.moveInstructions.map((m) => {
          if (!m.sourceElementId || !m.targetElementId) throw invalidArgument('Each moveInstruction requires sourceElementId and targetElementId.');
          return { sourceElementId: m.sourceElementId, targetElementId: m.targetElementId };
        });
        return json(200, await runtime().createBatchOperation({ type: 'MODIFY_PROCESS_INSTANCE', filter: body.filter, moveInstructions }, tenantsOf(c.principal), batchActor(c)));
      },
      'writer',
    );
    add(
      'POST',
      '/decision-instances/deletion',
      'deleteDecisionInstancesBatchOperation',
      async (c) => {
        const body = bind<{ filter?: Record<string, unknown> }>(obj({ filter: diBatchFilter, operationReference: int }), await bodyOf(c.req));
        if (body.filter === undefined) throw invalidArgument('No filter provided.');
        validateFilterKeys(diResource, body.filter);
        return json(200, await runtime().createBatchOperation({ type: 'DELETE_DECISION_INSTANCE', filter: body.filter }, tenantsOf(c.principal), batchActor(c)));
      },
      'writer',
    );
    add(
      'POST',
      '/jobs/batch-update',
      'updateJobsBatchOperation',
      async (c) => {
        const body = bind<{ filter?: Record<string, unknown>; changeset?: { retries?: number; timeout?: number; priority?: number } }>(
          obj({ filter: jobBatchFilter, changeset: obj({ retries: int, timeout: int, priority: int }), operationReference: int }),
          await bodyOf(c.req),
        );
        if (body.filter === undefined || Object.keys(body.filter).length === 0) throw invalidArgument('No job filter criteria provided.');
        validateFilterKeys(jobResource, body.filter);
        const changeset = body.changeset ?? {};
        if (changeset.retries === undefined && changeset.timeout === undefined && changeset.priority === undefined)
          throw invalidArgument('At least one of [retries, timeout, priority] is required.');
        return json(200, await runtime().createBatchOperation({ type: 'UPDATE_JOB', filter: body.filter, changeset }, tenantsOf(c.principal), batchActor(c)));
      },
      'writer',
    );

    add(
      'POST',
      '/process-instances/{processInstanceKey}/migration',
      'migrateProcessInstance',
      async (c) => {
        const body =
          bind<{ targetProcessDefinitionKey?: string; mappingInstructions?: { sourceElementId?: string; targetElementId?: string }[] }>(migrationSchema, await bodyOf(c.req)) ?? {};
        if (!body.targetProcessDefinitionKey) throw invalidArgument('No targetProcessDefinitionKey provided.');
        if (!KEY_VALUE.test(body.targetProcessDefinitionKey)) throw invalidKey('targetProcessDefinitionKey', body.targetProcessDefinitionKey);
        if (body.mappingInstructions === undefined) throw invalidArgument('No mappingInstructions provided.');
        const mappingInstructions = body.mappingInstructions.map((m) => {
          if (!m.sourceElementId || !m.targetElementId) throw invalidArgument('Each mappingInstruction requires sourceElementId and targetElementId.');
          return { sourceElementId: m.sourceElementId, targetElementId: m.targetElementId };
        });
        await runtime().migrateProcessInstance(instanceKey(c), { targetProcessDefinitionKey: body.targetProcessDefinitionKey, mappingInstructions }, tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'PUT',
      '/element-instances/{elementInstanceKey}/variables',
      'setElementInstanceVariables',
      async (c) => {
        const body = bind<{ variables?: Record<string, unknown>; local?: boolean }>(obj({ variables: map, local: bool, operationReference: int }), await bodyOf(c.req));
        if (body.variables === undefined) throw invalidArgument('No variables provided.');
        await runtime().setVariables(
          parseLongParam('elementInstanceKey', c.params.elementInstanceKey as string),
          { variables: body.variables, ...(body.local !== undefined ? { local: body.local } : {}) },
          tenantsOf(c.principal),
        );
        return noContent;
      },
      'writer',
    );

    const activationSchema = obj({
      type: str,
      worker: str,
      timeout: int,
      maxJobsToActivate: int,
      fetchVariable: arr(str),
      requestTimeout: int,
      tenantIds: arr(str),
      tenantFilter: str,
    });
    add(
      'POST',
      '/jobs/activation',
      'activateJobs',
      async (c) => {
        const body = bind<Record<string, unknown>>(activationSchema, await bodyOf(c.req));
        // Camunda reports every missing required property at once, space separated (recorded: request-fields).
        const missing = [
          body.type === undefined || body.type === '' ? 'No type provided.' : undefined,
          body.timeout === undefined ? 'No timeout provided.' : undefined,
          body.maxJobsToActivate === undefined ? 'No maxJobsToActivate provided.' : undefined,
        ].filter((text) => text !== undefined);
        if (missing.length) throw invalidArgument(missing.join(' '));
        const max = body.maxJobsToActivate as number;
        // Camunda 8.10.12 reports this bound with its internal default (1000) as the value, whatever was sent.
        if (max < 1) throw invalidArgument("The value for maxJobsToActivate is '1000' but must be greater than 0.");
        const requested = (body.tenantIds as string[] | undefined) ?? [DEFAULT_TENANT];
        const tenantIds = requested.map((tenant) => tenantOf(c, tenant));
        const abort = new AbortController();
        c.res.once('close', () => {
          if (!c.res.writableFinished) abort.abort();
        });
        const jobs = await runtime().activateJobs(
          {
            type: body.type as string,
            ...(body.worker !== undefined ? { worker: body.worker as string } : {}),
            timeout: body.timeout as number,
            maxJobsToActivate: max,
            ...(body.fetchVariable !== undefined ? { fetchVariable: body.fetchVariable as string[] } : {}),
            ...(body.requestTimeout !== undefined ? { requestTimeout: body.requestTimeout as number } : {}),
            tenantIds,
          },
          abort.signal,
        );
        return json(200, {
          jobs: jobs.map((job) => ({
            type: job.type,
            processDefinitionId: job.processDefinitionId,
            processDefinitionVersion: job.processDefinitionVersion,
            elementId: job.elementId,
            customHeaders: job.customHeaders,
            worker: job.worker,
            retries: job.retries,
            deadline: job.deadline,
            variables: job.variables,
            tenantId: job.tenantId,
            physicalTenantId: context.namespaces.namespaceForTenant(job.tenantId),
            jobKey: job.jobKey,
            processInstanceKey: job.processInstanceKey,
            processDefinitionKey: job.processDefinitionKey,
            elementInstanceKey: job.elementInstanceKey,
            kind: job.kind,
            listenerEventType: job.listenerEventType,
            userTask: job.userTask,
            tags: job.tags,
            rootProcessInstanceKey: job.rootProcessInstanceKey,
            businessId: job.businessId,
            priority: job.priority,
            jobLeaseToken: null,
          })),
        });
      },
      'writer',
    );
    const jobKey = (c: RouteContext) => parseLongParam('jobKey', c.params.jobKey as string);
    add(
      'POST',
      '/jobs/{jobKey}/completion',
      'completeJob',
      async (c) => {
        const body = bind<{ variables?: Record<string, unknown>; result?: unknown }>(obj({ variables: map, result: any }), await bodyOf(c.req));
        if (body.result !== undefined) {
          if (typeof body.result !== 'object' || body.result === null || Array.isArray(body.result)) {
            throw bindingError('Request property [result] cannot be parsed');
          }
          const rType = (body.result as { type?: unknown }).type;
          if (rType !== 'userTask' && rType !== 'adHocSubProcess') {
            const shown = typeof rType === 'string' ? rType : 'null';
            throw bindingError(`Cannot map value '${shown}' for type 'result'. Use any of the following values: [userTask, adHocSubProcess]`);
          }
        }
        await runtime().completeJob(jobKey(c), body.variables, tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/jobs/{jobKey}/failure',
      'failJob',
      async (c) => {
        const body = bind<{ retries?: number; errorMessage?: string; retryBackOff?: number; variables?: Record<string, unknown> }>(
          obj({ retries: int, errorMessage: str, retryBackOff: int, variables: map }),
          await bodyOf(c.req),
        );
        await runtime().failJob(jobKey(c), { ...body, retries: body.retries ?? 0 }, tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/jobs/{jobKey}/error',
      'throwJobError',
      async (c) => {
        const body = bind<{ errorCode?: string; errorMessage?: string; variables?: Record<string, unknown> }>(
          obj({ errorCode: str, errorMessage: str, variables: map }),
          await bodyOf(c.req),
        );
        if (body.errorCode === undefined || body.errorCode === '') throw invalidArgument('No errorCode provided.');
        await runtime().throwJobError(jobKey(c), { ...body, errorCode: body.errorCode }, tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'PATCH',
      '/jobs/{jobKey}',
      'updateJob',
      async (c) => {
        const body = bind<{ changeset?: { retries?: number; timeout?: number; priority?: number } }>(
          obj({ changeset: obj({ retries: int, timeout: int, priority: int }), operationReference: int }),
          await bodyOf(c.req),
        );
        const changeset = body.changeset ?? {};
        if (changeset.retries === undefined && changeset.timeout === undefined && changeset.priority === undefined)
          throw invalidArgument('At least one of [retries, timeout, priority] is required.');
        await runtime().updateJob(jobKey(c), changeset, tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );

    add(
      'POST',
      '/messages/publication',
      'publishMessage',
      async (c) => {
        const body = bind<Record<string, unknown>>(obj({ name: str, correlationKey: str, timeToLive: int, messageId: str, variables: map, tenantId: str }), await bodyOf(c.req));
        if (body.name === undefined || body.name === '') throw invalidArgument('No name provided.');
        const result = await runtime().publishMessage({
          name: body.name as string,
          correlationKey: (body.correlationKey as string | undefined) ?? '',
          timeToLive: (body.timeToLive as number | undefined) ?? 0,
          ...(body.messageId !== undefined ? { messageId: body.messageId as string } : {}),
          ...(body.variables !== undefined ? { variables: body.variables as Record<string, unknown> } : {}),
          tenantId: tenantOf(c, body.tenantId),
        });
        return json(200, { tenantId: result.tenantId, messageKey: result.messageKey });
      },
      'writer',
    );
    add(
      'POST',
      '/messages/correlation',
      'correlateMessage',
      async (c) => {
        const body = bind<Record<string, unknown>>(obj({ name: str, correlationKey: str, variables: map, tenantId: str }), await bodyOf(c.req));
        if (body.name === undefined || body.name === '') throw invalidArgument('No messageName provided.');
        const result = await runtime().correlateMessage({
          name: body.name as string,
          correlationKey: (body.correlationKey as string | undefined) ?? '',
          ...(body.variables !== undefined ? { variables: body.variables as Record<string, unknown> } : {}),
          tenantId: tenantOf(c, body.tenantId),
        });
        return json(200, { tenantId: result.tenantId, messageKey: result.messageKey, processInstanceKey: result.processInstanceKey });
      },
      'writer',
    );
    add(
      'POST',
      '/signals/broadcast',
      'broadcastSignal',
      async (c) => {
        const body = bind<Record<string, unknown>>(obj({ signalName: str, variables: map, tenantId: str }), await bodyOf(c.req));
        if (body.signalName === undefined || body.signalName === '') throw invalidArgument('No signalName provided.');
        const result = await runtime().broadcastSignal({
          signalName: body.signalName as string,
          ...(body.variables !== undefined ? { variables: body.variables as Record<string, unknown> } : {}),
          tenantId: tenantOf(c, body.tenantId),
        });
        return json(200, { tenantId: result.tenantId, signalKey: result.signalKey });
      },
      'writer',
    );
    add(
      'POST',
      '/conditionals/evaluation',
      'evaluateConditionals',
      async (c) => {
        const body = bind<{ variables?: Record<string, unknown>; tenantId?: string; processDefinitionKey?: string }>(
          obj({ variables: map, tenantId: str, processDefinitionKey: str }),
          await bodyOf(c.req),
        );
        if (body.variables === undefined) throw invalidArgument('No variables provided.');
        if (body.processDefinitionKey !== undefined && !KEY_VALUE.test(body.processDefinitionKey)) throw invalidKey('processDefinitionKey', body.processDefinitionKey);
        const result = await runtime().evaluateConditionals({
          variables: body.variables,
          tenantId: tenantOf(c, body.tenantId),
          ...(body.processDefinitionKey !== undefined ? { processDefinitionKey: body.processDefinitionKey } : {}),
        });
        return json(200, {
          conditionalEvaluationKey: result.conditionalEvaluationKey,
          tenantId: result.tenantId,
          processInstances: result.processInstances.map((p) => ({
            processDefinitionKey: p.processDefinitionKey,
            processInstanceKey: p.processInstanceKey,
          })),
        });
      },
      'writer',
    );

    const userTaskKey = (c: RouteContext) => parseLongParam('userTaskKey', c.params.userTaskKey as string);
    add(
      'POST',
      '/user-tasks/{userTaskKey}/assignment',
      'assignUserTask',
      async (c) => {
        const body = bind<{ assignee?: string; allowOverride?: boolean; action?: string }>(obj({ assignee: str, allowOverride: bool, action: str }), await bodyOf(c.req));
        if (body.assignee === undefined || body.assignee === '') throw invalidArgument('No assignee provided');
        await runtime().assignUserTask(userTaskKey(c), { ...body, assignee: body.assignee }, tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'DELETE',
      '/user-tasks/{userTaskKey}/assignee',
      'unassignUserTask',
      async (c) => {
        await runtime().unassignUserTask(userTaskKey(c), tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/user-tasks/{userTaskKey}/completion',
      'completeUserTask',
      async (c) => {
        const body = bind<{ variables?: Record<string, unknown>; action?: string }>(obj({ variables: map, action: str }), await bodyOf(c.req));
        await runtime().completeUserTask(userTaskKey(c), body, tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'PATCH',
      '/user-tasks/{userTaskKey}',
      'updateUserTask',
      async (c) => {
        const body = bind<{ changeset?: Record<string, unknown>; action?: string }>(obj({ changeset: map, action: str }), await bodyOf(c.req));
        await runtime().updateUserTask(userTaskKey(c), body, tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/incidents/{incidentKey}/resolution',
      'resolveIncident',
      async (c) => {
        bind(obj({ operationReference: int }), await bodyOf(c.req));
        await runtime().resolveIncident(parseLongParam('incidentKey', c.params.incidentKey as string), tenantsOf(c.principal));
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/decision-definitions/evaluation',
      'evaluateDecision',
      async (c) => {
        const body = bind<Record<string, unknown>>(obj({ decisionDefinitionId: str, decisionDefinitionKey: str, variables: map, tenantId: str }), await bodyOf(c.req));
        const hasId = body.decisionDefinitionId !== undefined;
        const hasKey = body.decisionDefinitionKey !== undefined;
        if (!hasId && !hasKey) throw bindingError('At least one of [decisionDefinitionId, decisionDefinitionKey] is required');
        if (hasId && hasKey) throw bindingError('Only one of [decisionDefinitionId, decisionDefinitionKey] is allowed');
        if (hasKey && !LONG.test(String(body.decisionDefinitionKey))) throw bindingError(`For input string: ${JSON.stringify(String(body.decisionDefinitionKey))}`);
        const result = await runtime().evaluateDecision({
          ...(hasId ? { decisionDefinitionId: body.decisionDefinitionId as string } : {}),
          ...(hasKey ? { decisionDefinitionKey: body.decisionDefinitionKey as string } : {}),
          variables: (body.variables as Record<string, unknown> | undefined) ?? {},
          tenantId: tenantOf(c, body.tenantId),
        });
        return json(200, {
          decisionDefinitionId: result.decisionDefinitionId,
          decisionDefinitionKey: result.decisionDefinitionKey,
          decisionDefinitionName: result.decisionDefinitionName,
          decisionDefinitionVersion: result.decisionDefinitionVersion,
          decisionEvaluationKey: result.decisionEvaluationKey,
          decisionInstanceKey: result.decisionInstanceKey,
          decisionRequirementsId: result.decisionRequirementsId,
          decisionRequirementsKey: result.decisionRequirementsKey,
          evaluatedDecisions: result.evaluatedDecisions.map((decision) => ({
            decisionDefinitionId: decision.decisionDefinitionId,
            decisionDefinitionName: decision.decisionDefinitionName,
            decisionDefinitionVersion: decision.decisionDefinitionVersion,
            decisionDefinitionType: decision.decisionDefinitionType,
            output: decision.output,
            tenantId: decision.tenantId,
            matchedRules: decision.matchedRules.map((rule) => ({
              ruleId: rule.ruleId,
              ruleIndex: rule.ruleIndex,
              evaluatedOutputs: (rule.evaluatedOutputs ?? []).map((o) => ({
                outputId: o.outputId,
                outputName: o.outputName,
                outputValue: o.outputValue,
                ruleId: o.ruleId,
                ruleIndex: o.ruleIndex,
              })),
            })),
            evaluatedInputs: decision.evaluatedInputs.map((i) => ({ inputId: i.inputId, inputName: i.inputName, inputValue: i.inputValue })),
            decisionDefinitionKey: decision.decisionDefinitionKey,
            decisionEvaluationInstanceKey: decision.decisionEvaluationInstanceKey,
          })),
          failedDecisionDefinitionId: result.failedDecisionDefinitionId,
          failureMessage: result.failureMessage,
          output: result.output,
          tenantId: result.tenantId,
        });
      },
      'writer',
    );
    add(
      'POST',
      '/expression/evaluation',
      'evaluateExpression',
      async (c) => {
        const body = bind<{ expression?: string; variables?: Record<string, unknown>; scopeKey?: string; tenantId?: string }>(
          obj({ expression: str, variables: map, scopeKey: str, tenantId: str }),
          await bodyOf(c.req),
        );
        if (body.expression === undefined) throw invalidArgument('No expression provided');
        if (body.scopeKey !== undefined && !KEY_VALUE.test(body.scopeKey)) throw invalidKey('scopeKey', body.scopeKey);
        const result = await evaluateExpression(
          store,
          {
            expression: body.expression,
            tenantId: tenantOf(c, body.tenantId),
            ...(body.variables !== undefined ? { variables: body.variables } : {}),
            ...(body.scopeKey !== undefined ? { scopeKey: body.scopeKey } : {}),
          },
          { now: options.now ?? (() => new Date()), tenants: tenantsOf(c.principal) },
        );
        return json(200, result);
      },
      'reader',
    );
    const cluster = () => {
      if (!options.cluster) throw rejection('UNAVAILABLE', 'The cluster description is not configured on this gateway.');
      return options.cluster;
    };
    out.push({
      surface: 'camunda',
      method: 'GET',
      path: '/v2/topology',
      operationId: 'camunda_getTopology',
      auth: 'required',
      handler: async () => json(200, topologyBody(await cluster().describe(), context.version)),
      openapi: camundaOperation('GET', '/v2/topology'),
    });
    out.push({
      surface: 'camunda',
      method: 'GET',
      path: '/v2/status',
      operationId: 'camunda_getStatus',
      auth: 'required',
      // Unlike the command endpoints, the status 204 carries no content type (recorded: cluster-status).
      handler: async () => ((await cluster().describe()).healthy ? { status: 204 } : { status: 503 }),
      openapi: camundaOperation('GET', '/v2/status'),
    });
    add(
      'PUT',
      '/clock',
      'pinClock',
      async (c) => {
        const body = bind<{ timestamp?: number }>(obj({ timestamp: int }), await bodyOf(c.req));
        if (body.timestamp === undefined) throw invalidArgument('No timestamp provided.');
        await runtime().pinClock(body.timestamp);
        return noContent;
      },
      'writer',
    );
    add(
      'POST',
      '/clock/reset',
      'resetClock',
      async () => {
        await runtime().resetClock();
        return noContent;
      },
      'writer',
    );
    return out;
  };

  return {
    name: 'camunda',
    routes,
    errorRenderer: { surface: 'camunda', render: renderCamundaProblem },
    openapi: () => ({
      components: {
        schemas: {
          CamundaProblemDetail: {
            type: 'object',
            required: ['type', 'title', 'status', 'detail', 'instance'],
            properties: { type: { type: 'string' }, title: { type: 'string' }, status: { type: 'integer' }, detail: { type: 'string' }, instance: { type: 'string' } },
          },
        },
      },
    }),
  };
}

const INVENTORY = inventory as readonly { group: string; operation: string; method: string; path: string; docs: string }[];
const shapeOf = (method: string, path: string) => `${method} ${path.replace(/\{[^}]+\}/g, '{}')}`;
const PROBLEM = { description: 'Problem detail (RFC 9457).', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/CamundaProblemDetail' } } } };

/** The OpenAPI operation of a served route: summary, group tag and documentation link from the clean-room inventory. */
function camundaOperation(method: string, path: string): Record<string, unknown> {
  const documented = INVENTORY.find((entry) => shapeOf(entry.method, entry.path) === shapeOf(method, path));
  const parameters = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => ({ name: match[1], in: 'path', required: true, schema: { type: 'string' } }));
  return {
    tags: [`Camunda ${documented?.group ?? 'orchestration'}`],
    summary: documented?.operation ?? `${method} ${path}`,
    ...(documented ? { externalDocs: { url: documented.docs } } : {}),
    ...(parameters.length ? { parameters } : {}),
    ...(method === 'GET' || method === 'DELETE' ? {} : { requestBody: { required: false, content: { 'application/json': { schema: { type: 'object' } } } } }),
    responses: { '200': { description: 'Success, in the Camunda 8.10 response shape.' }, '204': { description: 'Success without content.' }, '400': PROBLEM, '404': PROBLEM },
  };
}

/** Internal store fields a single-entity GET exposes (decision instance inputs and rules). */
function pickInternal(row: Readonly<Record<string, unknown>>, resource: ResourceSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of resource.getFields ?? []) if (!resource.fields.includes(field) && row[field] !== undefined) out[field] = row[field];
  return out;
}
