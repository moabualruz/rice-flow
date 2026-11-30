// The rice-flow native surface (`/rice-flow/v1`): owned endpoints beside the compatible surfaces. This first module serves
// the gateway description; IR inspection, conformance reports, migration plan validation and conversion join it as their
// owning packages land.
import type { GatewayModule } from './gateway.js';
import { SURFACE_PREFIXES } from './router.js';

export function riceFlowModule(): GatewayModule {
  return {
    name: 'rice-flow',
    routes: (context) => [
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
          responses: {
            '200': {
              description: 'The gateway description.',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/RiceFlowGateway' } } },
            },
          },
        },
      },
    ],
    openapi: () => ({
      tags: [{ name: 'rice-flow', description: 'rice-flow native endpoints.' }],
      components: {
        schemas: {
          RiceFlowGateway: {
            type: 'object',
            required: ['version', 'surfaces'],
            properties: {
              version: { type: 'string' },
              surfaces: {
                type: 'array',
                items: { type: 'object', required: ['surface', 'prefix'], properties: { surface: { type: 'string' }, prefix: { type: 'string' } } },
              },
            },
          },
        },
      },
    }),
  };
}
