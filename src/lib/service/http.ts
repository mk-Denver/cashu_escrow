import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  CONTRACT_ID,
  OPTIONAL_CAPABILITIES,
  REQUIRED_CAPABILITIES,
} from '../contract/ids.ts';
import {
  ContractError,
  contractErrorBody,
  isContractError,
} from '../contract/errors.ts';
import { verifyNip98 } from '../contract/nip98.ts';
import { buildOpenApiDocument } from '../contract/openapi.ts';
import { ESCROW_NETWORKS } from '../pontmore/descriptor.ts';
import type { EscrowEngine } from './engine.ts';
import { handleLegacyRequest } from './legacy-http.ts';

export type HttpApp = {
  handle(input: {
    method: string;
    url: string;
    headers: Record<string, string | undefined>;
    body: Uint8Array;
  }): Promise<{
    status: number;
    headers: Record<string, string>;
    body: string;
  }>;
};

export function createHttpApp(input: {
  engine: EscrowEngine;
  baseUrl: string;
  origin?: string;
  escrowPubkey: string;
  now: () => number;
}): HttpApp {
  const seen = new Set<string>();
  const base = new URL(input.baseUrl);
  const origin = input.origin ?? base.origin;
  const prefix = base.pathname === '/' ? '' : base.pathname.replace(/\/+$/, '');

  return {
    async handle(request) {
      try {
        const parsed = new URL(request.url, `${base.origin}/`);
        const method = request.method.toUpperCase();
        const legacy = await handleLegacyRequest({
          engine: input.engine,
          origin,
          method,
          path: parsed.pathname,
          search: parsed.search,
          headers: request.headers,
          body: request.body,
          now: input.now(),
          seen,
        });
        if (legacy !== null) return legacy;

        const path = stripPrefix(parsed.pathname, prefix);
        if (path === null) {
          throw new ContractError('not_found', 'resource is unknown');
        }
        const fullUrl = `${input.baseUrl}${path}${parsed.search}`;

        if (method === 'GET' && path === '/interface') {
          return json(200, {
            contract: CONTRACT_ID,
            base_url: input.baseUrl,
            auth: 'nip98',
            escrow_pubkey: input.escrowPubkey,
            networks: [...ESCROW_NETWORKS],
            required_capabilities: [...REQUIRED_CAPABILITIES],
            optional_capabilities: [...OPTIONAL_CAPABILITIES],
          });
        }
        if (method === 'GET' && path === '/openapi.json') {
          return json(200, buildOpenApiDocument(input.baseUrl));
        }

        const auth = verifyNip98({
          authorization: request.headers.authorization,
          url: fullUrl,
          method,
          body: request.body,
          now: input.now(),
          seen,
        });

        if (method === 'POST' && path === '/quotes') {
          const signed = input.engine.createQuote(
            auth.pubkey,
            parseJson(request.body)
          );
          return rawJson(200, input.engine.quoteEnvelope(signed));
        }
        const quoteDigest = /^\/quotes\/([0-9a-f]{64})$/.exec(path);
        if (method === 'GET' && quoteDigest?.[1] !== undefined) {
          return rawJson(200, input.engine.getQuoteEnvelope(quoteDigest[1]));
        }
        if (method === 'POST' && path === '/coordinations') {
          return json(
            200,
            await input.engine.bind(auth.pubkey, parseJson(request.body))
          );
        }

        const coordination = matchCoordination(path);
        if (coordination === null) {
          throw new ContractError('not_found', 'resource is unknown');
        }

        if (method === 'GET' && coordination.rest === '') {
          return json(
            200,
            input.engine.getStatus(auth.pubkey, coordination.id)
          );
        }
        if (method === 'POST' && coordination.rest === '/actions') {
          return json(
            200,
            await input.engine.submitAction(
              auth.pubkey,
              coordination.id,
              parseJson(request.body)
            )
          );
        }
        if (method === 'GET' && coordination.rest === '/funding-instructions') {
          return json(
            200,
            input.engine.getFundingInstructions(auth.pubkey, coordination.id)
          );
        }
        if (method === 'POST' && coordination.rest === '/funding') {
          return json(
            200,
            await input.engine.submitFunding(
              auth.pubkey,
              coordination.id,
              parseJson(request.body)
            )
          );
        }
        if (method === 'PUT' && coordination.rest === '/payout') {
          await input.engine.putPayout(
            auth.pubkey,
            coordination.id,
            parseJson(request.body)
          );
          return { status: 204, headers: {}, body: '' };
        }
        if (method === 'PUT' && coordination.rest === '/refund-target') {
          input.engine.putRefundTarget(
            auth.pubkey,
            coordination.id,
            parseJson(request.body)
          );
          return { status: 204, headers: {}, body: '' };
        }
        if (method === 'GET' && coordination.rest === '/recovery') {
          return json(
            200,
            await input.engine.getRecovery(auth.pubkey, coordination.id)
          );
        }

        throw new ContractError('not_found', 'resource is unknown');
      } catch (error) {
        if (isContractError(error)) {
          return json(error.status, error.body());
        }
        return json(500, contractErrorBody('internal', 'unexpected failure'));
      }
    },
  };
}

export async function readNodeRequest(
  req: IncomingMessage
): Promise<{ body: Uint8Array; headers: Record<string, string | undefined> }> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const headers: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    headers[key] = Array.isArray(value) ? value[0] : value;
  }
  return { body: Buffer.concat(chunks), headers };
}

export function writeNodeResponse(
  res: ServerResponse,
  response: { status: number; headers: Record<string, string>; body: string }
): void {
  const headers: Record<string, string> = { ...response.headers };
  if (response.status !== 204) {
    headers['content-type'] = 'application/json';
  }
  res.writeHead(response.status, headers);
  res.end(response.body);
}

function parseJson(body: Uint8Array): unknown {
  if (body.byteLength === 0) {
    throw new ContractError('invalid_request', 'request body is required');
  }
  try {
    return JSON.parse(Buffer.from(body).toString('utf8')) as unknown;
  } catch {
    throw new ContractError('invalid_request', 'request body is not JSON');
  }
}

function json(status: number, value: unknown) {
  return rawJson(status, JSON.stringify(value));
}

function rawJson(status: number, body: string) {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body,
  };
}

function stripPrefix(pathname: string, prefix: string): string | null {
  if (prefix === '') return pathname === '' ? '/' : pathname;
  if (pathname === prefix) return '/';
  if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length);
  return null;
}

function matchCoordination(path: string): { id: string; rest: string } | null {
  const match = /^\/coordinations\/([0-9a-f]{64})(\/.*)?$/.exec(path);
  if (match === null || match[1] === undefined) return null;
  return { id: match[1], rest: match[2] ?? '' };
}
