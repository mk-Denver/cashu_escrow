import { readFileSync } from 'node:fs';

import { ContractError, isContractError } from '../contract/errors.ts';
import { verifyNip98 } from '../contract/nip98.ts';
import type { EscrowEngine } from './engine.ts';

const LEGACY_OPENAPI = JSON.parse(
  readFileSync(
    new URL('../../../openapi/escrow-v1.json', import.meta.url),
    'utf8'
  )
) as Record<string, unknown>;

export async function handleLegacyRequest(input: {
  engine: EscrowEngine;
  origin: string;
  method: string;
  path: string;
  search: string;
  headers: Record<string, string | undefined>;
  body: Uint8Array;
  now: number;
  seen: Set<string>;
}): Promise<{
  status: number;
  headers: Record<string, string>;
  body: string;
} | null> {
  if (!input.path.startsWith('/v1/') && input.path !== '/v1/openapi.json') {
    return null;
  }

  try {
    if (input.method === 'GET' && input.path === '/v1/openapi.json') {
      const document = {
        ...LEGACY_OPENAPI,
        servers: [{ url: input.origin }],
      };
      return json(200, document);
    }

    const auth = verifyNip98({
      authorization: input.headers.authorization,
      url: `${input.origin}${input.path}${input.search}`,
      method: input.method,
      body: input.body,
      now: input.now,
      seen: input.seen,
    });

    if (input.method === 'POST' && input.path === '/v1/quotes') {
      return json(200, input.engine.createLegacyQuote(parseJson(input.body)));
    }

    const match = /^\/v1\/coordinations\/([0-9a-f]{64})(\/.*)?$/.exec(
      input.path
    );
    if (match === null || match[1] === undefined) {
      throw new ContractError('not_found', 'resource is unknown');
    }
    const coordinationId = match[1];
    const rest = match[2] ?? '';
    const record = await input.engine.ensureBound(auth.pubkey, coordinationId);

    if (input.method === 'GET' && rest === '') {
      return json(200, input.engine.legacyStatus(record));
    }
    if (input.method === 'GET' && rest === '/funding-instructions') {
      const envelope = input.engine.getFundingInstructions(
        auth.pubkey,
        coordinationId,
        { requireRefundTarget: false }
      );
      return json(200, {
        coordination_id: envelope.coordination_id,
        mint_url: envelope.instruction.mint_url,
        amount_sats: Number(envelope.amount.value),
        operator_pubkey: envelope.instruction.operator_pubkey,
        refund_pubkey: envelope.instruction.refund_pubkey,
        locktime: envelope.instruction.locktime,
      });
    }
    if (input.method === 'POST' && rest === '/funding') {
      const parsed = parseJson(input.body) as { token?: unknown };
      if (typeof parsed.token !== 'string') {
        throw new ContractError(
          'invalid_request',
          'funding submission is invalid',
          coordinationId
        );
      }
      await input.engine.submitFunding(auth.pubkey, coordinationId, {
        capability: 'pontmore/funding-cashu-p2pk@1',
        material: { token: parsed.token },
      });
      const updated = await input.engine.ensureBound(
        auth.pubkey,
        coordinationId
      );
      return json(200, input.engine.legacyStatus(updated));
    }
    if (input.method === 'PUT' && rest === '/payout') {
      const parsed = parseJson(input.body) as {
        type?: unknown;
        pubkey?: unknown;
        invoice?: unknown;
      };
      if (parsed.type === 'cashu_p2pk') {
        await input.engine.putPayout(auth.pubkey, coordinationId, {
          capability: 'pontmore/payout-cashu-p2pk@1',
          target: { pubkey: parsed.pubkey },
        });
      } else if (parsed.type === 'bolt11') {
        await input.engine.putPayout(auth.pubkey, coordinationId, {
          capability: 'pontmore/payout-bolt11@1',
          target: { invoice: parsed.invoice },
        });
      } else {
        throw new ContractError(
          'invalid_request',
          'payout target is invalid',
          coordinationId
        );
      }
      return { status: 204, headers: {}, body: '' };
    }
    if (input.method === 'GET' && rest === '/refund') {
      const recovery = await input.engine.getRecovery(
        auth.pubkey,
        coordinationId
      );
      if (recovery.status !== 'available' || recovery.material === undefined) {
        throw new ContractError(
          'conflict',
          'recovery material is not available',
          coordinationId
        );
      }
      return json(200, {
        coordination_id: coordinationId,
        kind:
          recovery.kind === 'authorized_refund'
            ? 'authorized_refund'
            : 'expired_recovery_material',
        token: recovery.material.token,
      });
    }

    throw new ContractError('not_found', 'resource is unknown', coordinationId);
  } catch (error) {
    if (isContractError(error)) {
      return json(legacyStatus(error.code), {
        category: legacyCategory(error.code),
        coordination_id: error.coordinationId,
      });
    }
    return json(500, { category: 'internal', coordination_id: null });
  }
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
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  };
}

function legacyStatus(code: string): number {
  if (code === 'unauthorized') return 401;
  if (code === 'forbidden') return 403;
  if (code === 'not_found') return 404;
  if (
    code === 'conflict' ||
    code === 'idempotency_conflict' ||
    code === 'quote_expired' ||
    code === 'descriptor_unselectable'
  ) {
    return 409;
  }
  if (code === 'unavailable') return 503;
  return 422;
}

function legacyCategory(code: string): string {
  if (code === 'unauthorized') return 'unauthorized';
  if (code === 'not_found') return 'not_found';
  if (code === 'forbidden') return 'forbidden';
  if (code === 'funding_invalid') return 'invalid_request';
  return code;
}
