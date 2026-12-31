import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { createFakeCustody, encodeLockToken } from '../support/fake-custody.ts';
import {
  AGENT,
  CUSTOMER,
  OPERATOR,
  RESOLVER,
  STRANGER,
} from '../support/keys.ts';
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
import { quoteCommitment } from '../../../src/lib/cashu/quotes.ts';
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
const stranger = createSigner(STRANGER.nsec);

function setup() {
  const custody = createFakeCustody(MINT);
  const store = createMemoryStore();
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
    store,
    custody,
    relay: null,
    now: () => NOW,
  });
  const app = createHttpApp({
    engine,
    baseUrl: BASE,
    escrowPubkey: operator.pubkey,
    now: () => NOW,
  });
  return { app, custody, store };
}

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
    headers.authorization = nip98(
      input.signer,
      `${BASE}${input.path}`,
      input.method,
      bodyBytes
    );
  }
  return app.handle({
    method: input.method,
    url: input.path,
    headers,
    body: bodyBytes,
  });
}

let nip98Nonce = 0;

function nip98(
  signer: ReturnType<typeof createSigner>,
  url: string,
  method: string,
  body: Uint8Array
) {
  nip98Nonce += 1;
  const tags = [
    ['u', url],
    ['method', method.toUpperCase()],
    ['nonce', String(nip98Nonce)],
  ];
  if (body.byteLength > 0) {
    tags.push(['payload', createHash('sha256').update(body).digest('hex')]);
  }
  return encodeNip98Header(
    signer.sign({
      kind: 27235,
      created_at: NOW,
      tags,
      content: '',
    })
  );
}

describe('escrow-http service', () => {
  it('serves the public interface and OpenAPI without auth', async () => {
    const { app } = setup();
    const iface = await call(app, {
      method: 'GET',
      path: '/interface',
      auth: false,
    });
    const openapi = await call(app, {
      method: 'GET',
      path: '/openapi.json',
      auth: false,
    });

    expect(iface.status).toBe(200);
    expect(JSON.parse(iface.body)).toMatchObject({
      contract: 'pontmore/escrow-http@1',
      auth: 'nip98',
      escrow_pubkey: operator.pubkey,
    });
    expect(openapi.status).toBe(200);
    expect(
      (JSON.parse(openapi.body) as { servers: { url: string }[] }).servers[0]
        ?.url
    ).toBe(BASE);
  });

  it('rejects unauthenticated quote requests', async () => {
    const { app } = setup();
    const response = await call(app, {
      method: 'POST',
      path: '/quotes',
      body: { profile: 'pontmore/swap@1' },
      auth: false,
    });
    expect(response.status).toBe(401);
    expect(JSON.parse(response.body)).toMatchObject({
      code: 'unauthorized',
      retryable: false,
    });
  });

  it('quotes, binds, funds, pays out, and refunds a Cashu coordination', async () => {
    const { app, store } = setup();
    const quoteResponse = await call(app, {
      method: 'POST',
      path: '/quotes',
      signer: customer,
      body: {
        profile: 'pontmore/swap@1',
        network: 'cashu',
        amount: { value: '10000', unit: 'sat' },
        funding_capability: 'pontmore/funding-cashu-p2pk@1',
        payout_capability: 'pontmore/payout-cashu-p2pk@1',
        terms_digest: `sha256:${'b'.repeat(64)}`,
        direction: 'fiat_to_btc',
      },
    });
    expect(quoteResponse.status).toBe(200);
    const signed = JSON.parse(quoteResponse.body) as {
      quote: { gross: { value: string } };
    };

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
          private_terms: {
            algorithm: 'sha256-bytes@1',
            digest: `sha256:${'b'.repeat(64)}`,
          },
        },
      }),
    });

    const strangerBind = await call(app, {
      method: 'POST',
      path: '/coordinations',
      signer: stranger,
      body: { root, descriptor_event: descriptor },
    });
    expect(strangerBind.status).toBe(403);

    const bound = await call(app, {
      method: 'POST',
      path: '/coordinations',
      signer: customer,
      body: { root, descriptor_event: descriptor },
    });
    expect(bound.status).toBe(200);
    expect(JSON.parse(bound.body)).toMatchObject({
      coordination_id: root.id,
      state: 'bound',
      funding: 'unfunded',
      payout_set: false,
    });

    const replay = await call(app, {
      method: 'POST',
      path: '/coordinations',
      signer: agent,
      body: { root, descriptor_event: descriptor },
    });
    expect(replay.status).toBe(200);

    const accept = agent.sign({
      kind: KIND_COORDINATION_ACTION,
      created_at: NOW + 1,
      tags: buildActionTags({ rootId: root.id, prevId: root.id }),
      content: JSON.stringify({ version: 2, action: 'core/accept' }),
    });
    const accepted = await call(app, {
      method: 'POST',
      path: `/coordinations/${root.id}/actions`,
      signer: agent,
      body: { event: accept },
    });
    expect(accepted.status).toBe(200);
    expect((JSON.parse(accepted.body) as { state: string }).state).toBe(
      'accepted'
    );

    const digest = quoteCommitment(signed).digest.slice('sha256:'.length);
    const retrieved = await call(app, {
      method: 'GET',
      path: `/quotes/${digest}`,
      signer: agent,
    });
    expect(retrieved.status).toBe(200);
    expect(retrieved.body).toBe(quoteResponse.body);

    const missingRefund = await call(app, {
      method: 'GET',
      path: `/coordinations/${root.id}/funding-instructions`,
      signer: agent,
    });
    expect(missingRefund.status).toBe(409);

    const refundTarget = await call(app, {
      method: 'PUT',
      path: `/coordinations/${root.id}/refund-target`,
      signer: agent,
      body: {
        capability: 'pontmore/payout-cashu-p2pk@1',
        target: { pubkey: `02${agent.pubkey}` },
      },
    });
    expect(refundTarget.status).toBe(204);

    const instructions = await call(app, {
      method: 'GET',
      path: `/coordinations/${root.id}/funding-instructions`,
      signer: agent,
    });
    expect(instructions.status).toBe(200);
    const envelope = JSON.parse(instructions.body) as {
      instruction: {
        operator_pubkey: string;
        refund_pubkey: string;
        locktime: number;
      };
      amount: { value: string };
    };

    const customerFunding = await call(app, {
      method: 'GET',
      path: `/coordinations/${root.id}/funding-instructions`,
      signer: customer,
    });
    expect(customerFunding.status).toBe(403);

    const token = encodeLockToken({
      mintUrl: MINT,
      amount: Number(envelope.amount.value),
      operatorPubkey: envelope.instruction.operator_pubkey,
      refundPubkey: envelope.instruction.refund_pubkey,
      locktime: envelope.instruction.locktime,
    });
    const funded = await call(app, {
      method: 'POST',
      path: `/coordinations/${root.id}/funding`,
      signer: agent,
      body: {
        capability: 'pontmore/funding-cashu-p2pk@1',
        material: { token },
      },
    });
    expect(funded.status).toBe(200);
    expect(JSON.parse(funded.body)).toMatchObject({
      state: 'secured',
      funding: 'secured',
    });

    const fundedAgain = await call(app, {
      method: 'POST',
      path: `/coordinations/${root.id}/funding`,
      signer: agent,
      body: {
        capability: 'pontmore/funding-cashu-p2pk@1',
        material: { token },
      },
    });
    expect(fundedAgain.status).toBe(200);

    const payout = await call(app, {
      method: 'PUT',
      path: `/coordinations/${root.id}/payout`,
      signer: customer,
      body: {
        capability: 'pontmore/payout-cashu-p2pk@1',
        target: { pubkey: customer.pubkey },
      },
    });
    expect(payout.status).toBe(204);

    const payoutConflict = await call(app, {
      method: 'PUT',
      path: `/coordinations/${root.id}/payout`,
      signer: customer,
      body: {
        capability: 'pontmore/payout-cashu-p2pk@1',
        target: { pubkey: agent.pubkey },
      },
    });
    expect(payoutConflict.status).toBe(409);
    expect((JSON.parse(payoutConflict.body) as { code: string }).code).toBe(
      'conflict'
    );

    const tip = (): string => {
      const record = store.getCoordination(root.id);
      const last = record?.actions.at(-1);
      return last?.id ?? root.id;
    };

    const fiatSent = customer.sign({
      kind: KIND_COORDINATION_ACTION,
      created_at: NOW + 10,
      tags: buildActionTags({ rootId: root.id, prevId: tip() }),
      content: JSON.stringify({
        version: 2,
        action: 'swap/fiat_sent',
        data: { payment_reference: 'pay-1' },
      }),
    });
    expect(
      (
        await call(app, {
          method: 'POST',
          path: `/coordinations/${root.id}/actions`,
          signer: customer,
          body: { event: fiatSent },
        })
      ).status
    ).toBe(200);

    const fiatConfirmed = agent.sign({
      kind: KIND_COORDINATION_ACTION,
      created_at: NOW + 11,
      tags: buildActionTags({ rootId: root.id, prevId: tip() }),
      content: JSON.stringify({
        version: 2,
        action: 'swap/fiat_confirmed',
        data: { payment_reference: 'pay-1' },
      }),
    });
    expect(
      (
        await call(app, {
          method: 'POST',
          path: `/coordinations/${root.id}/actions`,
          signer: agent,
          body: { event: fiatConfirmed },
        })
      ).status
    ).toBe(200);

    const authorize = agent.sign({
      kind: KIND_COORDINATION_ACTION,
      created_at: NOW + 12,
      tags: buildActionTags({ rootId: root.id, prevId: tip() }),
      content: JSON.stringify({
        version: 2,
        action: 'core/authorize_settlement',
      }),
    });
    const settled = await call(app, {
      method: 'POST',
      path: `/coordinations/${root.id}/actions`,
      signer: agent,
      body: { event: authorize },
    });
    expect(settled.status).toBe(200);
    expect((JSON.parse(settled.body) as { state: string }).state).toBe(
      'settled'
    );
  });
});
