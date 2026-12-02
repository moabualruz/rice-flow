// The rice-flow native surface (`/rice-flow/v1`, ADR 0001 section 10): owned endpoints beside the compatible surfaces.
//
//   GET  /rice-flow/v1/gateway                                       the gateway description
//   POST /rice-flow/v1/ir/validation                                 validate a BPMN IR document and compute its canonical hash
//   GET  /rice-flow/v1/process-definitions/{processDefinitionKey}/ir the deployed IR of a process definition
//   POST /rice-flow/v1/conversions                                   convert a model (Camunda 7 or 8 BPMN, the IR) to another format
//   POST /rice-flow/v1/migration-plans/validation                    validate an instance migration plan against two definitions
//   GET  /rice-flow/v1/conformance                                   the latest conformance gate reports
//
// IR validation runs in-process on rice-flow-bpmn. The other endpoints delegate to ports their owning packages implement
// (definition store, Camunda converter, migration planner, gate reports); an endpoint whose port is not configured
// answers 501 with a problem detail rather than pretending.
import { computeIrHash, validateIr } from '@moabualruz/rice-flow-bpmn';
import { badRequest, notFound, notImplemented } from './errors.js';
import type { GatewayModule, ModuleContext } from './gateway.js';
import { readJson } from './http.js';
import type { Principal } from './principal.js';
import { type RouteDefinition, SURFACE_PREFIXES } from './router.js';

export interface DeployedIr {
  readonly ir: unknown;
  readonly tenantId: string;
}

/** Reads the immutable IR stored for a process definition version (the deployment service owns it). */
export interface IrSource {
  getProcessDefinitionIr(processDefinitionKey: string): Promise<DeployedIr | undefined>;
}

export type ModelFormat = 'bpmn' | 'camunda7' | 'camunda8' | 'ir' | 'bounded';

export interface ConversionRequest {
  readonly source: ModelFormat;
  readonly target: ModelFormat;
  readonly content: string;
}

export interface ConversionLoss {
  readonly code: string;
  readonly element?: string;
  readonly message: string;
}

export interface ConversionResult {
  readonly target: ModelFormat;
  readonly content: string;
  /** Every construct the target cannot express; never dropped silently (ADR 0001 section 11). */
  readonly losses: readonly ConversionLoss[];
}

export interface ModelConverter {
  convert(request: ConversionRequest): Promise<ConversionResult>;
}

export interface MigrationPlanValidation {
  readonly valid: boolean;
  readonly diagnostics: readonly { readonly code: string; readonly message: string; readonly element?: string }[];
}

export interface MigrationPlanner {
  validate(plan: unknown, principal: Principal): Promise<MigrationPlanValidation>;
}

export interface ConformanceReport {
  readonly gate: string;
  readonly status: 'pass' | 'fail';
  readonly passed: number;
  readonly failed: number;
  readonly generatedAt: string;
  readonly revision?: string;
}

export interface ConformanceSource {
  reports(): Promise<readonly ConformanceReport[]>;
}

export interface RiceFlowModuleOptions {
  readonly definitions?: IrSource;
  readonly converter?: ModelConverter;
  readonly migrations?: MigrationPlanner;
  readonly conformance?: ConformanceSource;
}

const FORMATS: readonly ModelFormat[] = ['bpmn', 'camunda7', 'camunda8', 'ir', 'bounded'];
const unconfigured = (what: string) => notImplemented(`${what} is not configured on this gateway`);
const json = (schema: string) => ({ content: { 'application/json': { schema: { $ref: `#/components/schemas/${schema}` } } } });
const problem = { description: 'Problem detail.', content: { 'application/problem+json': { schema: { type: 'object' } } } };

export function riceFlowModule(options: RiceFlowModuleOptions = {}): GatewayModule {
  const routes = (context: ModuleContext): RouteDefinition[] => [
    {
      surface: 'rice-flow',
      method: 'GET',
      path: '/rice-flow/v1/gateway',
      operationId: 'riceFlowGetGateway',
      auth: 'required',
      handler: () => ({
        status: 200,
        body: { version: context.version, surfaces: SURFACE_PREFIXES.map(([prefix, surface]) => ({ surface, prefix })) },
      }),
      openapi: {
        tags: ['rice-flow'],
        summary: 'Describe the gateway: its release version and the surfaces it serves.',
        responses: { '200': { description: 'The gateway.', ...json('RiceFlowGateway') } },
      },
    },
    {
      surface: 'rice-flow',
      method: 'POST',
      path: '/rice-flow/v1/ir/validation',
      operationId: 'riceFlowValidateIr',
      auth: 'required',
      role: 'reader',
      handler: async ({ req }) => {
        const ir = await readJson(req);
        if (ir === undefined) throw badRequest('request body must be a BPMN IR document');
        const diagnostics = validateIr(ir);
        const record = ir && typeof ir === 'object' ? (ir as Record<string, unknown>) : undefined;
        const sha256 = record ? computeIrHash(record as never) : null;
        return { status: 200, body: { valid: diagnostics.length === 0, sha256, sealed: sha256 !== null && record?.sha256 === sha256, diagnostics } };
      },
      openapi: {
        tags: ['rice-flow'],
        summary: 'Validate a rice-flow.bpmn-ir/1 document and compute its canonical sha256.',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
        responses: { '200': { description: 'The validation result.', ...json('RiceFlowIrValidation') }, '400': problem },
      },
    },
    {
      surface: 'rice-flow',
      method: 'GET',
      path: '/rice-flow/v1/process-definitions/{processDefinitionKey}/ir',
      operationId: 'riceFlowGetProcessDefinitionIr',
      auth: 'required',
      role: 'reader',
      handler: async ({ params, principal }) => {
        if (!options.definitions) throw unconfigured('the definition store');
        const deployed = await options.definitions.getProcessDefinitionIr(params.processDefinitionKey as string);
        if (!deployed) throw notFound('process definition not found');
        context.namespaces.authorizeTenant(principal as Principal, deployed.tenantId);
        return { status: 200, body: deployed.ir };
      },
      openapi: {
        tags: ['rice-flow'],
        summary: 'The immutable compiled IR of a deployed process definition version.',
        parameters: [{ name: 'processDefinitionKey', in: 'path', required: true, schema: { type: 'string', pattern: '^-?[0-9]+$' } }],
        responses: { '200': { description: 'The IR.', content: { 'application/json': { schema: { type: 'object' } } } }, '404': problem, '501': problem },
      },
    },
    {
      surface: 'rice-flow',
      method: 'POST',
      path: '/rice-flow/v1/conversions',
      operationId: 'riceFlowConvert',
      auth: 'required',
      role: 'reader',
      handler: async ({ req }) => {
        if (!options.converter) throw unconfigured('model conversion');
        const body = (await readJson(req)) as Partial<ConversionRequest> | undefined;
        if (!body || !FORMATS.includes(body.source as ModelFormat) || !FORMATS.includes(body.target as ModelFormat) || typeof body.content !== 'string')
          throw badRequest(`a conversion needs source and target (${FORMATS.join(', ')}) and string content`);
        return { status: 200, body: await options.converter.convert(body as ConversionRequest) };
      },
      openapi: {
        tags: ['rice-flow'],
        summary: 'Convert a model between bounded model, Camunda 7 BPMN, Camunda 8 BPMN, plain BPMN and the IR; every lossy construct is reported.',
        requestBody: { required: true, ...json('RiceFlowConversionRequest') },
        responses: { '200': { description: 'The converted model.', ...json('RiceFlowConversionResult') }, '400': problem, '501': problem },
      },
    },
    {
      surface: 'rice-flow',
      method: 'POST',
      path: '/rice-flow/v1/migration-plans/validation',
      operationId: 'riceFlowValidateMigrationPlan',
      auth: 'required',
      role: 'reader',
      handler: async ({ req, principal }) => {
        if (!options.migrations) throw unconfigured('migration planning');
        const plan = await readJson(req);
        if (plan === undefined) throw badRequest('request body must be a migration plan');
        return { status: 200, body: await options.migrations.validate(plan, principal as Principal) };
      },
      openapi: {
        tags: ['rice-flow'],
        summary: 'Validate an instance migration plan (element mapping between two definition versions) without applying it.',
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } },
        responses: { '200': { description: 'The validation result.', ...json('RiceFlowMigrationPlanValidation') }, '400': problem, '501': problem },
      },
    },
    {
      surface: 'rice-flow',
      method: 'GET',
      path: '/rice-flow/v1/conformance',
      operationId: 'riceFlowGetConformance',
      auth: 'required',
      role: 'reader',
      handler: async () => {
        if (!options.conformance) throw unconfigured('conformance reporting');
        return { status: 200, body: { reports: await options.conformance.reports() } };
      },
      openapi: {
        tags: ['rice-flow'],
        summary: 'The latest conformance gate reports (DMN TCK, MIWG, execution corpus, API compatibility).',
        responses: { '200': { description: 'The reports.', ...json('RiceFlowConformance') }, '501': problem },
      },
    },
  ];

  const diagnostic = { type: 'object', required: ['code', 'message'], properties: { code: { type: 'string' }, message: { type: 'string' }, element: { type: 'string' } } };
  return {
    name: 'rice-flow',
    routes,
    openapi: () => ({
      tags: [{ name: 'rice-flow', description: 'rice-flow native endpoints.' }],
      components: {
        schemas: {
          RiceFlowGateway: {
            type: 'object',
            required: ['version', 'surfaces'],
            properties: {
              version: { type: 'string' },
              surfaces: { type: 'array', items: { type: 'object', required: ['surface', 'prefix'], properties: { surface: { type: 'string' }, prefix: { type: 'string' } } } },
            },
          },
          RiceFlowIrValidation: {
            type: 'object',
            required: ['valid', 'sha256', 'sealed', 'diagnostics'],
            properties: { valid: { type: 'boolean' }, sha256: { type: ['string', 'null'] }, sealed: { type: 'boolean' }, diagnostics: { type: 'array', items: diagnostic } },
          },
          RiceFlowConversionRequest: {
            type: 'object',
            required: ['source', 'target', 'content'],
            properties: { source: { enum: [...FORMATS] }, target: { enum: [...FORMATS] }, content: { type: 'string' } },
          },
          RiceFlowConversionResult: {
            type: 'object',
            required: ['target', 'content', 'losses'],
            properties: { target: { enum: [...FORMATS] }, content: { type: 'string' }, losses: { type: 'array', items: diagnostic } },
          },
          RiceFlowMigrationPlanValidation: {
            type: 'object',
            required: ['valid', 'diagnostics'],
            properties: { valid: { type: 'boolean' }, diagnostics: { type: 'array', items: diagnostic } },
          },
          RiceFlowConformance: {
            type: 'object',
            required: ['reports'],
            properties: {
              reports: {
                type: 'array',
                items: {
                  type: 'object',
                  required: ['gate', 'status', 'passed', 'failed', 'generatedAt'],
                  properties: {
                    gate: { type: 'string' },
                    status: { enum: ['pass', 'fail'] },
                    passed: { type: 'integer' },
                    failed: { type: 'integer' },
                    generatedAt: { type: 'string', format: 'date-time' },
                    revision: { type: 'string' },
                  },
                },
              },
            },
          },
        },
      },
    }),
  };
}
