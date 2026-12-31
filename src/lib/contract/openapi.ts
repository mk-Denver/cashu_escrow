import { CONTRACT_ID } from './ids.ts';

/** OpenAPI 3.1 binding served at GET /openapi.json. servers[0].url is rewritten. */
export function buildOpenApiDocument(baseUrl: string): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Pontmore escrow HTTP service contract',
      version: '1.0.0',
      description:
        'HTTPS binding for pontmore/escrow-http@1 implemented by this Cashu escrow.',
    },
    servers: [
      {
        url: baseUrl,
        description:
          'Operation prefix from SERVICE_BASE_URL. Clients MUST call this prefix.',
      },
    ],
    'x-pontmore-contract': CONTRACT_ID,
    paths: {
      '/interface': {
        get: {
          operationId: 'getInterface',
          summary: 'Get the live contract advertisement',
          security: [],
          responses: {
            '200': {
              description: 'Live interface document',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/InterfaceDocument' },
                },
              },
            },
          },
        },
      },
      '/openapi.json': {
        get: {
          operationId: 'getOpenApi',
          summary: 'Get this OpenAPI document',
          security: [],
          responses: {
            '200': {
              description: 'OpenAPI 3.1 document',
              content: {
                'application/json': { schema: { type: 'object' } },
              },
            },
          },
        },
      },
      '/quotes': {
        post: secured('createQuote', 'Create a signed exact quote', {
          request: '#/components/schemas/QuoteRequest',
          response: '#/components/schemas/SignedQuote',
        }),
      },
      '/quotes/{digest}': {
        get: {
          operationId: 'getQuote',
          summary: 'Retrieve a previously issued signed quote envelope',
          security: [{ nip98: [] }],
          parameters: [
            {
              name: 'digest',
              in: 'path',
              required: true,
              schema: { type: 'string', pattern: '^[0-9a-f]{64}$' },
            },
          ],
          responses: {
            '200': jsonResponse(
              'Exact signed quote envelope',
              '#/components/schemas/SignedQuote'
            ),
            '401': { $ref: '#/components/responses/Unauthorized' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
          },
        },
      },
      '/coordinations': {
        post: secured('bindCoordination', 'Bind a signed PIP-02 root', {
          request: '#/components/schemas/BindRequest',
          response: '#/components/schemas/CoordinationStatus',
        }),
      },
      '/coordinations/{coordination_id}': {
        get: {
          operationId: 'getCoordination',
          summary: 'Get safe coordination status',
          security: [{ nip98: [] }],
          parameters: [{ $ref: '#/components/parameters/CoordinationId' }],
          responses: {
            '200': jsonResponse(
              'Safe status without private funding or payout material',
              '#/components/schemas/CoordinationStatus'
            ),
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
          },
        },
      },
      '/coordinations/{coordination_id}/actions': {
        post: {
          ...secured('submitAction', 'Submit a signed PIP-02 action', {
            request: '#/components/schemas/ActionRequest',
            response: '#/components/schemas/CoordinationStatus',
          }),
          parameters: [{ $ref: '#/components/parameters/CoordinationId' }],
        },
      },
      '/coordinations/{coordination_id}/funding-instructions': {
        get: {
          operationId: 'getFundingInstructions',
          summary: 'Get the private funding-instruction envelope',
          security: [{ nip98: [] }],
          parameters: [{ $ref: '#/components/parameters/CoordinationId' }],
          responses: {
            '200': jsonResponse(
              'Capability-typed funding instructions',
              '#/components/schemas/FundingInstructions'
            ),
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
          },
        },
      },
      '/coordinations/{coordination_id}/funding': {
        post: {
          ...secured('submitFunding', 'Submit client-held funding material', {
            request: '#/components/schemas/FundingSubmission',
            response: '#/components/schemas/CoordinationStatus',
          }),
          parameters: [{ $ref: '#/components/parameters/CoordinationId' }],
        },
      },
      '/coordinations/{coordination_id}/payout': {
        put: {
          operationId: 'putPayout',
          summary: 'Set the settlement payout target',
          security: [{ nip98: [] }],
          parameters: [{ $ref: '#/components/parameters/CoordinationId' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PayoutTarget' },
              },
            },
          },
          responses: {
            '204': { description: 'Payout target accepted' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
            '422': { $ref: '#/components/responses/InvalidRequest' },
          },
        },
      },
      '/coordinations/{coordination_id}/refund-target': {
        put: {
          operationId: 'putRefundTarget',
          summary: 'Set the refund or recovery destination',
          security: [{ nip98: [] }],
          parameters: [{ $ref: '#/components/parameters/CoordinationId' }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PayoutTarget' },
              },
            },
          },
          responses: {
            '204': { description: 'Refund target accepted' },
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
            '422': { $ref: '#/components/responses/InvalidRequest' },
          },
        },
      },
      '/coordinations/{coordination_id}/recovery': {
        get: {
          operationId: 'getRecovery',
          summary: 'Pick up private refund or recovery material',
          security: [{ nip98: [] }],
          parameters: [{ $ref: '#/components/parameters/CoordinationId' }],
          responses: {
            '200': jsonResponse(
              'Recovery status and optional private material',
              '#/components/schemas/Recovery'
            ),
            '401': { $ref: '#/components/responses/Unauthorized' },
            '403': { $ref: '#/components/responses/Forbidden' },
            '404': { $ref: '#/components/responses/NotFound' },
            '409': { $ref: '#/components/responses/Conflict' },
          },
        },
      },
    },
    components: {
      securitySchemes: {
        nip98: {
          type: 'apiKey',
          in: 'header',
          name: 'Authorization',
          description:
            'Authorization: Nostr <base64 kind-27235 event>. The service verifies URL, method, payload hash when a body is present, freshness, signature, and replay.',
        },
      },
      parameters: {
        CoordinationId: {
          name: 'coordination_id',
          in: 'path',
          required: true,
          schema: { $ref: '#/components/schemas/EventId' },
          description: 'Kind 7300 root event id',
        },
      },
      responses: {
        Unauthorized: errorResponse('NIP-98 authentication failed'),
        Forbidden: errorResponse('Authenticated caller is not authorized'),
        NotFound: errorResponse('Coordination not found'),
        Conflict: errorResponse('Operation conflicts with current state'),
        InvalidRequest: errorResponse('Request validation failed'),
      },
      schemas: {
        Error: {
          type: 'object',
          additionalProperties: false,
          required: ['code', 'message', 'coordination_id', 'retryable'],
          properties: {
            code: {
              type: 'string',
              enum: [
                'unauthorized',
                'forbidden',
                'not_found',
                'conflict',
                'idempotency_conflict',
                'quote_expired',
                'descriptor_unselectable',
                'invalid_request',
                'unsupported_capability',
                'funding_invalid',
                'rate_limited',
                'unavailable',
                'internal',
              ],
            },
            message: { type: 'string', minLength: 1 },
            coordination_id: {
              oneOf: [
                { $ref: '#/components/schemas/EventId' },
                { type: 'null' },
              ],
            },
            retryable: { type: 'boolean' },
          },
        },
        InterfaceDocument: {
          type: 'object',
          additionalProperties: false,
          required: [
            'contract',
            'base_url',
            'auth',
            'escrow_pubkey',
            'networks',
            'required_capabilities',
            'optional_capabilities',
          ],
          properties: {
            contract: { const: CONTRACT_ID },
            base_url: { type: 'string', format: 'uri' },
            auth: { const: 'nip98' },
            escrow_pubkey: { $ref: '#/components/schemas/Pubkey' },
            networks: {
              type: 'array',
              minItems: 1,
              items: { type: 'string', minLength: 1 },
            },
            required_capabilities: {
              type: 'array',
              minItems: 1,
              items: { $ref: '#/components/schemas/CapabilityId' },
            },
            optional_capabilities: {
              type: 'array',
              items: { $ref: '#/components/schemas/CapabilityId' },
            },
          },
        },
        QuoteRequest: { type: 'object' },
        Quote: { type: 'object' },
        SignedQuote: { type: 'object' },
        BindRequest: { type: 'object' },
        ActionRequest: { type: 'object' },
        CoordinationStatus: { type: 'object' },
        FundingInstructions: { type: 'object' },
        FundingSubmission: { type: 'object' },
        PayoutTarget: { type: 'object' },
        Recovery: { type: 'object' },
        Pubkey: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        EventId: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        CapabilityId: {
          type: 'string',
          pattern: '^[a-z0-9]+/[a-z0-9-]+@[1-9][0-9]*$',
        },
      },
    },
  };
}

function secured(
  operationId: string,
  summary: string,
  refs: { request: string; response: string }
) {
  return {
    operationId,
    summary,
    security: [{ nip98: [] }],
    requestBody: {
      required: true,
      content: {
        'application/json': { schema: { $ref: refs.request } },
      },
    },
    responses: {
      '200': jsonResponse('Success', refs.response),
      '401': { $ref: '#/components/responses/Unauthorized' },
      '403': { $ref: '#/components/responses/Forbidden' },
      '409': { $ref: '#/components/responses/Conflict' },
      '422': { $ref: '#/components/responses/InvalidRequest' },
    },
  };
}

function jsonResponse(description: string, schema: string) {
  return {
    description,
    content: {
      'application/json': { schema: { $ref: schema } },
    },
  };
}

function errorResponse(description: string) {
  return {
    description,
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/Error' },
      },
    },
  };
}
