import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createFakeCustody, encodeLockToken } from '../support/fake-custody.ts';
import { AGENT, CUSTOMER, OPERATOR, RESOLVER } from '../support/keys.ts';
import { createSigner } from '../../../src/lib/pontmore/signer.ts';
import {
  KIND_COORDINATION_ACTION,
  KIND_COORDINATION_ROOT,
  ROLE_ESCROW,
  ROLE_RESOLVER,
  buildActionTags,
  buildRootTags,
  formatAddress,
} from '../../../src/lib/pontmore/kinds.ts';
import { buildDescriptorEvent } from '../../../src/lib/pontmore/descriptor.ts';
import { quoteCommitment } from '../../../src/lib/cashu/legacy-quotes.ts';
import { createEngine } from '../../../src/lib/service/engine.ts';
import { createHttpApp } from '../../../src/lib/service/http.ts';
import { createMemoryStore } from '../../../src/lib/store/memory.ts';
import {
  ROLE_AGENT,
  ROLE_CUSTOMER,
} from '../../../src/lib/profiles/swap-v1.ts';
import { encodeNip98Header } from '../../../src/lib/contract/nip98.ts';

const BASE = 'http://127.0.0.1:8787';
const MINT = 'http://localhost:3338';
const NOW = 1_800_000_000;

const operator = createSigner(OPERATOR.nsec);
const resolver = createSigner(RESOLVER.nsec);
const customer = createSigner(CUSTOMER.nsec);
const agent = createSigner(AGENT.nsec);

function setup() {
  const engine = createEngine({
    config: {
      operatorSigner: operator,
      resolverSigner: resolver,
      mintUrl: MINT,
      descriptorDTag: 'cashu-main',
      quotePolicy: {
        feesEnabled: true,
        operatorFeeBps: 100,
        operatorMinFeeSats: 3,
        minCoordinationSats: 100,
        refundFeeMode: 'network_only',
        ttlSeconds: 600,
        networks: ['cashu', 'lightning'],
        networkFeeSats: 0,
      },
      minLocktimeSeconds: 1800,
      releaseSafetyMarginSeconds: 600,
      disputeWindowSeconds: 3600,
    },
    store: createMemoryStore(),
    custody: createFakeCustody(MINT),
    relay: null,
    now: () => NOW,
  });
  return createHttpApp({
    engine,
    baseUrl: BASE,
    escrowPubkey: operator.pubkey,
    now: () => NOW,
  });
}

let nonce = 0;

async function call(
  app: ReturnType<typeof createHttpApp>,
  input: {
    method: string;
    path: string;
    body?: unknown;
    signer?: ReturnType<typeof createSigner>;
    auth?: boolean;
  }
) {
  const bodyBytes =
    input.body === undefined
      ? new Uint8Array()
      : Buffer.from(JSON.stringify(input.body), 'utf8');
  const headers: Record<string, string | undefined> = {};
  if (input.auth !== false && input.signer !== undefined) {
    nonce += 1;
    const tags = [
      ['u', `${BASE}${input.path}`],
      ['method', input.method.toUpperCase()],
      ['nonce', String(nonce)],
    ];
    if (bodyBytes.byteLength > 0) {
      tags.push([
        'payload',
        createHash('sha256').update(bodyBytes).digest('hex'),
      ]);
    }
    headers.authorization = encodeNip98Header(
      input.signer.sign({
        kind: 27235,
        created_at: NOW,
        tags,
        content: '',
      })
    );
  }
  return app.handle({
    method: input.method,
    url: input.path,
    headers,
    body: bodyBytes,
  });
}

describe('legacy cashu escrow API', () => {
  it('serves the previous OpenAPI document without auth', async () => {
    const app = setup();
    const response = await call(app, {
      method: 'GET',
      path: '/v1/openapi.json',
      auth: false,
    });
    expect(response.status).toBe(200);
    const document = JSON.parse(response.body) as {
      paths: Record<string, unknown>;
    };
    expect(Object.keys(document.paths)).toContain('/v1/quotes');
    expect(Object.keys(document.paths)).toContain(
      '/v1/coordinations/{id}/refund'
    );
  });

  it('quotes, funds, and reports legacy status', async () => {
    const app = setup();
    const quoteResponse = await call(app, {
      method: 'POST',
      path: '/v1/quotes',
      signer: customer,
      body: {
        profile: 'pontmore/swap@1',
        terms_digest: `sha256:${'b'.repeat(64)}`,
        direction: 'fiat_to_btc',
        gross_sats: 10_000,
        payout_type: 'cashu_p2pk',
      },
    });
    expect(quoteResponse.status).toBe(200);
    const signed = JSON.parse(quoteResponse.body) as {
      quote: { payout_sats: number; gross_sats: number };
    };
    expect(signed.quote.gross_sats).toBe(10_000);
    expect(signed.quote.payout_sats).toBe(9_900);

    const descriptor = buildDescriptorEvent({
      signer: operator,
      settings: {
        dTag: 'cashu-main',
        schemaUrl: `${BASE}/openapi.json`,
        baseUrl: BASE,
      },
      ttlSeconds: 86_400,
      createdAt: NOW - 10,
    });
    const root = customer.sign({
      kind: KIND_COORDINATION_ROOT,
      created_at: NOW,
      tags: buildRootTags({
        participants: [
          { pubkey: agent.pubkey, role: ROLE_AGENT },
          { pubkey: customer.pubkey, role: ROLE_CUSTOMER },
          { pubkey: operator.pubkey, role: ROLE_ESCROW },
          { pubkey: resolver.pubkey, role: ROLE_RESOLVER },
        ],
        descriptorEventId: descriptor.id,
        descriptorAddress: formatAddress(30361, operator.pubkey, 'cashu-main'),
      }),
      content: JSON.stringify({
        version: 2,
        profile: 'pontmore/swap@1',
        terms: {
          direction: 'fiat_to_btc',
          fiat: { currency: 'KES', amount: '1000' },
          bitcoin: { amount: '10000', unit: 'sat', network: 'cashu' },
          payment_channel: 'mpesa-ke-kes@1',
          deadlines: {
            fiat_pay_by: NOW + 1800,
            fiat_confirm_by: NOW + 3600,
          },
        },
        expires_at: NOW + 600,
        commitments: {
          quote: quoteCommitment(signed),
        },
      }),
    });

    const bound = await call(app, {
      method: 'POST',
      path: '/coordinations',
      signer: customer,
      body: { root, descriptor_event: descriptor },
    });
    expect(bound.status).toBe(200);

    const accept = agent.sign({
      kind: KIND_COORDINATION_ACTION,
      created_at: NOW + 1,
      tags: buildActionTags({ rootId: root.id, prevId: root.id }),
      content: JSON.stringify({ version: 2, action: 'core/accept' }),
    });
    expect(
      (
        await call(app, {
          method: 'POST',
          path: `/coordinations/${root.id}/actions`,
          signer: agent,
          body: { event: accept },
        })
      ).status
    ).toBe(200);

    const instructions = await call(app, {
      method: 'GET',
      path: `/v1/coordinations/${root.id}/funding-instructions`,
      signer: agent,
    });
    expect(instructions.status).toBe(200);
    const envelope = JSON.parse(instructions.body) as {
      mint_url: string;
      amount_sats: number;
      operator_pubkey: string;
      refund_pubkey: string;
      locktime: number;
    };
    expect(envelope.amount_sats).toBe(10_000);

    const token = encodeLockToken({
      mintUrl: MINT,
      amount: envelope.amount_sats,
      operatorPubkey: envelope.operator_pubkey,
      refundPubkey: envelope.refund_pubkey,
      locktime: envelope.locktime,
    });
    const funded = await call(app, {
      method: 'POST',
      path: `/v1/coordinations/${root.id}/funding`,
      signer: agent,
      body: { token },
    });
    expect(funded.status).toBe(200);
    expect(JSON.parse(funded.body)).toMatchObject({
      coordination_id: root.id,
      public_state: 'secured',
      custody_overlay: null,
    });

    const status = await call(app, {
      method: 'GET',
      path: `/v1/coordinations/${root.id}`,
      signer: customer,
    });
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body)).toMatchObject({
      public_state: 'secured',
    });

    const payout = await call(app, {
      method: 'PUT',
      path: `/v1/coordinations/${root.id}/payout`,
      signer: customer,
      body: { type: 'cashu_p2pk', pubkey: customer.pubkey },
    });
    expect(payout.status).toBe(204);
  });
});
