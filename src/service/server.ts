import { createServer, type IncomingMessage, type Server } from 'node:http';

import { z } from 'zod';

import {
  CONTRACT_ID,
  FUNDING_CASHU_P2PK,
  OPTIONAL_CAPABILITIES,
  PAYOUT_BOLT11,
  PAYOUT_CASHU_P2PK,
  REQUIRED_CAPABILITIES,
} from '../lib/contract/ids.ts';
import {
  ContractError,
  contractErrorBody,
  isContractError,
} from '../lib/contract/errors.ts';
import { isCashuPubkey } from '../lib/cashu/keys.ts';
import { EscrowError, isEscrowError } from '../lib/errors.ts';
import { ESCROW_NETWORKS } from '../lib/pontmore/descriptor.ts';
import type { CoordinationOperator } from '../operator/coordinator.ts';
import type { Nip98Authenticator } from './nip98.ts';
import {
  CoordinationId,
  FundingSubmissionBody,
  PayoutTargetBody,
  QuoteRequestBody,
} from './schemas.ts';

const MAX_BODY_BYTES = 256 * 1024;

type ServiceOperator = Pick<
  CoordinationOperator,
  | 'createQuote'
  | 'fundingInstructions'
  | 'submitFunding'
  | 'putPayout'
  | 'status'
  | 'refund'
  | 'createContractQuote'
  | 'getContractQuoteEnvelope'
  | 'bindContract'
  | 'contractStatus'
  | 'submitContractAction'
  | 'putRefundTarget'
  | 'contractFundingInstructions'
  | 'submitContractFunding'
  | 'putContractPayout'
  | 'getRecovery'
>;

const NostrEventBody = z
  .object({
    id: z.string().regex(/^[0-9a-f]{64}$/),
    pubkey: z.string().regex(/^[0-9a-f]{64}$/),
    created_at: z.number().int().nonnegative(),
    kind: z.number().int(),
    tags: z.array(z.array(z.string())),
    content: z.string(),
    sig: z.string().regex(/^[0-9a-f]{128}$/),
  })
  .strict();

export type ServiceRequest = {
  method: string;
  path: string;
  authorization?: string;
  body?: Uint8Array;
};

export type ServiceResponse = {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: string;
};

export class EscrowHttpService {
  readonly #operator: ServiceOperator;
  readonly #authenticator: Nip98Authenticator;
  readonly #baseUrl: string;
  readonly #openApi: unknown;
  readonly #contractOpenApi: unknown;
  readonly #escrowPubkey: string;
  readonly #clock: () => number;

  constructor(input: {
    operator: ServiceOperator;
    serviceBaseUrl: string;
    openApi: unknown;
    authenticator: Nip98Authenticator;
    clock?: () => number;
    contractOpenApi?: unknown;
    escrowPubkey?: string;
  }) {
    this.#operator = input.operator;
    this.#authenticator = input.authenticator;
    this.#baseUrl = input.serviceBaseUrl.replace(/\/$/, '');
    this.#openApi = input.openApi;
    this.#contractOpenApi = input.contractOpenApi;
    this.#escrowPubkey = input.escrowPubkey ?? '';
    this.#clock = input.clock ?? (() => Math.floor(Date.now() / 1_000));
  }

  async handle(request: ServiceRequest): Promise<ServiceResponse> {
    const method = request.method.toUpperCase();
    const body = request.body ?? new Uint8Array();
    try {
      if (body.length > MAX_BODY_BYTES) {
        throw new EscrowError('content_invalid', 'request body is too large');
      }
      const path = request.path.split('?')[0] ?? request.path;
      if (path === '/v1/openapi.json' && method === 'GET') {
        return json(200, this.#openApi);
      }
      if (path === '/interface' && method === 'GET') {
        return json(200, {
          contract: CONTRACT_ID,
          base_url: this.#baseUrl,
          auth: 'nip98',
          escrow_pubkey: this.#escrowPubkey,
          networks: [...ESCROW_NETWORKS],
          required_capabilities: [...REQUIRED_CAPABILITIES],
          optional_capabilities: [...OPTIONAL_CAPABILITIES],
        });
      }
      if (path === '/openapi.json' && method === 'GET') {
        return json(200, this.#contractOpenApi ?? {});
      }
      const now = this.#clock();
      if (!path.startsWith('/v1/') && path !== '/v1') {
        try {
          const caller = await this.#authenticator.authenticate({
            authorization: request.authorization,
            method,
            url: `${this.#baseUrl}${request.path}`,
            body,
            now,
          });
          return await this.#handleContract({
            method,
            path,
            caller,
            body,
            now,
          });
        } catch (error) {
          return mapContractError(error);
        }
      }
      const caller = await this.#authenticator.authenticate({
        authorization: request.authorization,
        method,
        url: `${this.#baseUrl}${request.path}`,
        body,
        now,
      });

      if (request.path === '/v1/quotes' && method === 'POST') {
        const input = parseBody(QuoteRequestBody, body);
        return json(200, await this.#operator.createQuote(input, now, caller));
      }

      const route = coordinationRoute(request.path);
      if (route === null) return errorResponse(404, undefined);
      const id = CoordinationId.safeParse(route.id);
      if (!id.success) return errorResponse(404, undefined);

      if (route.suffix === '/funding-instructions' && method === 'GET') {
        return json(
          200,
          await this.#operator.fundingInstructions(id.data, caller, now)
        );
      }
      if (route.suffix === '/funding' && method === 'POST') {
        const input = parseBody(FundingSubmissionBody, body);
        return json(
          200,
          await this.#operator.submitFunding({
            coordinationId: id.data,
            caller,
            token: input.token,
            now,
          })
        );
      }
      if (route.suffix === '/payout' && method === 'PUT') {
        const payout = parseBody(PayoutTargetBody, body);
        await this.#operator.putPayout({
          coordinationId: id.data,
          caller,
          payout,
          now,
        });
        return { status: 204, headers: {}, body: '' };
      }
      if (route.suffix === '' && method === 'GET') {
        return json(200, await this.#operator.status(id.data, caller));
      }
      if (route.suffix === '/refund' && method === 'GET') {
        return json(
          200,
          await this.#operator.refund({
            coordinationId: id.data,
            caller,
            now,
          })
        );
      }
      return errorResponse(404, id.data);
    } catch (error) {
      return mapError(error);
    }
  }

  async #handleContract(input: {
    method: string;
    path: string;
    caller: string;
    body: Uint8Array;
    now: number;
  }): Promise<ServiceResponse> {
    try {
      if (input.method === 'POST' && input.path === '/quotes') {
        const envelope = await this.#operator.createContractQuote(
          parseJson(input.body),
          input.now,
          input.caller
        );
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: envelope,
        };
      }
      const quoteDigest = /^\/quotes\/([0-9a-f]{64})$/.exec(input.path);
      if (input.method === 'GET' && quoteDigest?.[1] !== undefined) {
        const envelope = await this.#operator.getContractQuoteEnvelope(
          quoteDigest[1],
          input.now
        );
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: envelope,
        };
      }
      if (input.method === 'POST' && input.path === '/coordinations') {
        const parsed = z
          .object({
            root: NostrEventBody,
            descriptor_event: NostrEventBody,
          })
          .strict()
          .safeParse(parseJson(input.body));
        if (!parsed.success) {
          throw new ContractError('invalid_request', 'bind request is invalid');
        }
        return json(
          200,
          await this.#operator.bindContract({
            root: parsed.data.root,
            descriptor: parsed.data.descriptor_event,
            caller: input.caller,
            now: input.now,
          })
        );
      }

      const coordination = matchContractCoordination(input.path);
      if (coordination === null) {
        throw new ContractError('not_found', 'resource is unknown');
      }
      if (input.method === 'GET' && coordination.rest === '') {
        return json(
          200,
          await this.#operator.contractStatus(
            coordination.id,
            input.caller,
            input.now
          )
        );
      }
      if (input.method === 'POST' && coordination.rest === '/actions') {
        const parsed = z
          .object({ event: NostrEventBody })
          .strict()
          .safeParse(parseJson(input.body));
        if (!parsed.success) {
          throw new ContractError(
            'invalid_request',
            'action request is invalid',
            coordination.id
          );
        }
        return json(
          200,
          await this.#operator.submitContractAction({
            coordinationId: coordination.id,
            caller: input.caller,
            event: parsed.data.event,
            now: input.now,
          })
        );
      }
      if (input.method === 'PUT' && coordination.rest === '/refund-target') {
        const target = parseContractTarget(input.body, coordination.id);
        await this.#operator.putRefundTarget({
          coordinationId: coordination.id,
          caller: input.caller,
          refundTarget: target,
          now: input.now,
        });
        return { status: 204, headers: {}, body: '' };
      }
      if (
        input.method === 'GET' &&
        coordination.rest === '/funding-instructions'
      ) {
        return json(
          200,
          await this.#operator.contractFundingInstructions(
            coordination.id,
            input.caller,
            input.now
          )
        );
      }
      if (input.method === 'POST' && coordination.rest === '/funding') {
        const parsed = z
          .object({
            capability: z.string(),
            material: z.object({ token: z.string().min(1) }).strict(),
          })
          .strict()
          .safeParse(parseJson(input.body));
        if (!parsed.success) {
          throw new ContractError(
            'invalid_request',
            'funding submission is invalid',
            coordination.id
          );
        }
        if (parsed.data.capability !== FUNDING_CASHU_P2PK) {
          throw new ContractError(
            'unsupported_capability',
            'funding capability is not advertised',
            coordination.id
          );
        }
        return json(
          200,
          await this.#operator.submitContractFunding({
            coordinationId: coordination.id,
            caller: input.caller,
            token: parsed.data.material.token,
            now: input.now,
          })
        );
      }
      if (input.method === 'PUT' && coordination.rest === '/payout') {
        const target = parseContractTarget(input.body, coordination.id);
        await this.#operator.putContractPayout({
          coordinationId: coordination.id,
          caller: input.caller,
          capability: target.capability,
          target: target.target,
          now: input.now,
        });
        return { status: 204, headers: {}, body: '' };
      }
      if (input.method === 'GET' && coordination.rest === '/recovery') {
        return json(
          200,
          await this.#operator.getRecovery({
            coordinationId: coordination.id,
            caller: input.caller,
            now: input.now,
          })
        );
      }
      throw new ContractError(
        'not_found',
        'resource is unknown',
        coordination.id
      );
    } catch (error) {
      return mapContractError(error);
    }
  }
}

export function startHttpServer(input: {
  service: EscrowHttpService;
  host: string;
  port: number;
}): Promise<Server> {
  const server = createServer((request, response) => {
    void readRequestBody(request)
      .then((body) =>
        input.service.handle({
          method: request.method ?? 'GET',
          path: request.url ?? '/',
          ...(request.headers.authorization === undefined
            ? {}
            : { authorization: request.headers.authorization }),
          body,
        })
      )
      .then((result) => {
        response.writeHead(result.status, result.headers);
        response.end(result.body);
      })
      .catch((error: unknown) => {
        const result = mapError(error);
        response.writeHead(result.status, result.headers);
        response.end(result.body);
      });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(input.port, input.host, () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

export async function readRequestBody(
  request: IncomingMessage
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let size = 0;
    let rejected = false;
    request.on('data', (value: unknown) => {
      if (rejected) return;
      const chunk =
        typeof value === 'string'
          ? Buffer.from(value)
          : value instanceof Uint8Array
            ? value
            : null;
      if (chunk === null) {
        rejected = true;
        reject(new EscrowError('content_invalid', 'request body is invalid'));
        request.resume();
        return;
      }
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejected = true;
        reject(new EscrowError('content_invalid', 'request body is too large'));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.once('end', () => {
      if (!rejected) resolve(Buffer.concat(chunks));
    });
    request.once('error', reject);
  });
}

function parseBody<T>(
  schema: {
    safeParse(value: unknown): { success: true; data: T } | { success: false };
  },
  body: Uint8Array
): T {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(body).toString('utf8'));
  } catch {
    throw new EscrowError('content_invalid', 'request body is invalid JSON');
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new EscrowError('content_invalid', 'request body failed its schema');
  }
  return parsed.data;
}

function coordinationRoute(
  path: string
): { id: string; suffix: string } | null {
  const match = /^\/v1\/coordinations\/([^/?]+)(\/[^?]*)?(?:\?.*)?$/.exec(path);
  if (match === null || match[1] === undefined) return null;
  return { id: match[1], suffix: match[2] ?? '' };
}

function mapError(error: unknown): ServiceResponse {
  if (!isEscrowError(error)) return errorResponse(500, undefined);
  const coordinationId = error.swapId;
  if (error.category === 'request_unauthorized') {
    return errorResponse(401, coordinationId);
  }
  if (error.category === 'request_forbidden') {
    return errorResponse(403, coordinationId);
  }
  if (error.category === 'rate_limited') {
    return errorResponse(429, coordinationId);
  }
  if (error.category === 'coordination_not_found') {
    return errorResponse(404, coordinationId);
  }
  if (
    error.category === 'content_invalid' ||
    error.category === 'event_invalid'
  ) {
    return errorResponse(422, coordinationId);
  }
  if (
    error.category === 'custody_invalid' ||
    error.category === 'custody_conflict'
  ) {
    return errorResponse(409, coordinationId);
  }
  return errorResponse(503, coordinationId);
}

function errorResponse(
  status: number,
  coordinationId: string | undefined
): ServiceResponse {
  return json(status, {
    category:
      status === 401
        ? 'request_unauthorized'
        : status === 403
          ? 'request_forbidden'
          : status === 429
            ? 'rate_limited'
            : status === 404
              ? 'coordination_not_found'
              : status === 422
                ? 'content_invalid'
                : status === 409
                  ? 'custody_conflict'
                  : 'service_unavailable',
    coordination_id: coordinationId ?? null,
  });
}

function json(status: number, value: unknown): ServiceResponse {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  };
}

function parseJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(body).toString('utf8')) as unknown;
  } catch {
    throw new ContractError('invalid_request', 'request body is invalid JSON');
  }
}

function matchContractCoordination(
  path: string
): { id: string; rest: string } | null {
  const match = /^\/coordinations\/([0-9a-f]{64})(\/.*)?$/.exec(path);
  if (match === null || match[1] === undefined) return null;
  return { id: match[1], rest: match[2] ?? '' };
}

function parseContractTarget(
  body: Uint8Array,
  coordinationId: string
): { capability: string; target: { pubkey?: string; invoice?: string } } {
  const parsed = z
    .object({
      capability: z.string().min(1),
      target: z.record(z.string(), z.unknown()),
    })
    .strict()
    .safeParse(parseJson(body));
  if (!parsed.success) {
    throw new ContractError(
      'invalid_request',
      'target is invalid',
      coordinationId
    );
  }
  if (
    parsed.data.capability !== PAYOUT_CASHU_P2PK &&
    parsed.data.capability !== PAYOUT_BOLT11
  ) {
    throw new ContractError(
      'unsupported_capability',
      'capability is not advertised',
      coordinationId
    );
  }
  if (parsed.data.capability === PAYOUT_CASHU_P2PK) {
    const pubkey = parsed.data.target.pubkey;
    if (typeof pubkey !== 'string' || !isCashuPubkey(pubkey)) {
      throw new ContractError(
        'invalid_request',
        'Cashu payout key is invalid',
        coordinationId
      );
    }
    return {
      capability: parsed.data.capability,
      target: { pubkey: pubkey.toLowerCase() },
    };
  }
  const invoice = parsed.data.target.invoice;
  if (typeof invoice !== 'string' || invoice.length === 0) {
    throw new ContractError(
      'invalid_request',
      'Lightning invoice is invalid',
      coordinationId
    );
  }
  return { capability: parsed.data.capability, target: { invoice } };
}

function mapContractError(error: unknown): ServiceResponse {
  if (isContractError(error)) {
    return json(error.status, error.body());
  }
  if (!isEscrowError(error)) {
    return json(500, contractErrorBody('internal', 'unexpected failure'));
  }
  const coordinationId = error.swapId ?? null;
  if (error.category === 'request_unauthorized') {
    return json(
      401,
      contractErrorBody('unauthorized', 'authentication failed', coordinationId)
    );
  }
  if (error.category === 'request_forbidden') {
    return json(
      403,
      contractErrorBody('forbidden', 'caller is not authorized', coordinationId)
    );
  }
  if (error.category === 'rate_limited') {
    return json(
      429,
      contractErrorBody(
        'rate_limited',
        'request quota exceeded',
        coordinationId
      )
    );
  }
  if (error.category === 'coordination_not_found') {
    return json(
      404,
      contractErrorBody('not_found', 'resource is unknown', coordinationId)
    );
  }
  if (
    error.category === 'content_invalid' ||
    error.category === 'event_invalid'
  ) {
    return json(
      422,
      contractErrorBody('invalid_request', 'request is invalid', coordinationId)
    );
  }
  if (error.category === 'custody_invalid') {
    return json(
      422,
      contractErrorBody(
        'funding_invalid',
        'funding material is invalid',
        coordinationId
      )
    );
  }
  if (error.category === 'custody_conflict') {
    const code =
      error.message === 'quote is expired' ? 'quote_expired' : 'conflict';
    return json(409, contractErrorBody(code, error.message, coordinationId));
  }
  return json(
    503,
    contractErrorBody('unavailable', 'service is unavailable', coordinationId)
  );
}
