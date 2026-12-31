import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { CustodyEngine } from '../../../src/lib/cashu/custody.ts';
import type { InspectedToken } from '../../../src/lib/cashu/mint.ts';
import { quoteCommitment } from '../../../src/lib/cashu/contract-quotes.ts';
import { buildOpenApiDocument } from '../../../src/lib/contract/openapi.ts';
import { buildDescriptorEvent } from '../../../src/lib/pontmore/descriptor.ts';
import {
  ActionContent,
  KIND_COORDINATION_ACTION,
  KIND_COORDINATION_ROOT,
  KIND_ESCROW_DESCRIPTOR,
  ROLE_ESCROW,
  ROLE_RESOLVER,
  RootContent,
  buildActionTags,
  buildEventContent,
  buildRootTags,
  commitBytes,
  formatAddress,
} from '../../../src/lib/pontmore/kinds.ts';
import { createRelayClient } from '../../../src/lib/pontmore/relay.ts';
import { createSigner } from '../../../src/lib/pontmore/signer.ts';
import {
  PROFILE_ID,
  ROLE_AGENT,
  ROLE_CUSTOMER,
} from '../../../src/lib/profiles/swap-v1.ts';
import {
  CoordinationOperator,
  type OperatorPolicy,
} from '../../../src/operator/coordinator.ts';
import {
  KIND_HTTP_AUTH,
  Nip98Authenticator,
} from '../../../src/service/nip98.ts';
import { EscrowHttpService } from '../../../src/service/server.ts';
import {
  FakeCustodyMint,
  MemoryCustodyStore,
} from '../support/fake-custody.ts';
import { MemoryOperatorStore } from '../support/fake-operator.ts';
import { createFakeRelayPool } from '../support/fake-relay-pool.ts';
import { AGENT, CUSTOMER, OPERATOR, STRANGER } from '../support/keys.ts';

const T0 = 1_800_000_000;
const now = T0 + 25;
const baseUrl = 'https://escrow.example.com';
const refundPubkey = `02${'11'.repeat(32)}`;
const operatorSigner = createSigner(OPERATOR.nsec);
const customerSigner = createSigner(CUSTOMER.nsec);
const agentSigner = createSigner(AGENT.nsec);

describe('pontmore/escrow-http@1', () => {
  it('serves interface and OpenAPI without authentication', async () => {
    const { service } = await setup();
    const iface = await service.handle({ method: 'GET', path: '/interface' });
    const openapi = await service.handle({
      method: 'GET',
      path: '/openapi.json',
    });
    const document = JSON.parse(openapi.body) as {
      servers: { url: string }[];
    };

    expect(iface.status).toBe(200);
    expect(JSON.parse(iface.body)).toMatchObject({
      contract: 'pontmore/escrow-http@1',
      base_url: baseUrl,
      auth: 'nip98',
      escrow_pubkey: OPERATOR.pubkey,
    });
    expect(openapi.status).toBe(200);
    expect(document.servers[0]?.url).toBe(baseUrl);
  });

  it('quotes, binds, requires a refund target, and keeps /v1 available', async () => {
    const ctx = await setup();
    const quoteBody = Buffer.from(
      JSON.stringify({
        profile: PROFILE_ID,
        network: 'cashu',
        amount: { value: '1000', unit: 'sat' },
        funding_capability: 'pontmore/funding-cashu-p2pk@1',
        payout_capability: 'pontmore/payout-cashu-p2pk@1',
        terms_digest: ctx.termsDigest,
        direction: 'btc_to_fiat',
      })
    );
    const quoted = await ctx.service.handle({
      method: 'POST',
      path: '/quotes',
      authorization: authorization(
        customerSigner,
        'POST',
        '/quotes',
        quoteBody
      ),
      body: quoteBody,
    });
    expect(quoted.status).toBe(200);
    const signed = JSON.parse(quoted.body) as {
      quote: unknown;
      pubkey: string;
      signature: string;
    };
    const digest = quoteCommitment(signed).digest.slice('sha256:'.length);

    const retrieved = await ctx.service.handle({
      method: 'GET',
      path: `/quotes/${digest}`,
      authorization: authorization(agentSigner, 'GET', `/quotes/${digest}`),
    });
    expect(retrieved.status).toBe(200);
    expect(retrieved.body).toBe(quoted.body);

    const bindBody = Buffer.from(
      JSON.stringify({
        root: ctx.rootFor(quoteCommitment(signed).digest),
        descriptor_event: ctx.descriptor,
      })
    );
    const bound = await ctx.service.handle({
      method: 'POST',
      path: '/coordinations',
      authorization: authorization(
        customerSigner,
        'POST',
        '/coordinations',
        bindBody
      ),
      body: bindBody,
    });
    expect(bound.status).toBe(200);
    const coordinationId = (
      JSON.parse(bound.body) as { coordination_id: string }
    ).coordination_id;

    const accept = agentSigner.sign({
      kind: KIND_COORDINATION_ACTION,
      created_at: T0 + 20,
      tags: buildActionTags({
        rootId: coordinationId,
        prevId: coordinationId,
      }),
      content: buildEventContent(ActionContent, {
        version: 2,
        action: 'core/accept',
      }),
    });
    const acceptBody = Buffer.from(JSON.stringify({ event: accept }));
    const accepted = await ctx.service.handle({
      method: 'POST',
      path: `/coordinations/${coordinationId}/actions`,
      authorization: authorization(
        agentSigner,
        'POST',
        `/coordinations/${coordinationId}/actions`,
        acceptBody
      ),
      body: acceptBody,
    });
    expect(accepted.status).toBe(200);

    const missingRefund = await ctx.service.handle({
      method: 'GET',
      path: `/coordinations/${coordinationId}/funding-instructions`,
      authorization: authorization(
        customerSigner,
        'GET',
        `/coordinations/${coordinationId}/funding-instructions`
      ),
    });
    expect(missingRefund.status).toBe(409);

    const refundBody = Buffer.from(
      JSON.stringify({
        capability: 'pontmore/payout-cashu-p2pk@1',
        target: { pubkey: refundPubkey },
      })
    );
    const refunded = await ctx.service.handle({
      method: 'PUT',
      path: `/coordinations/${coordinationId}/refund-target`,
      authorization: authorization(
        customerSigner,
        'PUT',
        `/coordinations/${coordinationId}/refund-target`,
        refundBody
      ),
      body: refundBody,
    });
    expect(refunded.status).toBe(204);

    const instructions = await ctx.service.handle({
      method: 'GET',
      path: `/coordinations/${coordinationId}/funding-instructions`,
      authorization: authorization(
        customerSigner,
        'GET',
        `/coordinations/${coordinationId}/funding-instructions`
      ),
    });
    expect(instructions.status).toBe(200);
    expect(JSON.parse(instructions.body)).toMatchObject({
      capability: 'pontmore/funding-cashu-p2pk@1',
      instruction: { refund_pubkey: refundPubkey },
    });

    const fundingBody = Buffer.from(
      JSON.stringify({
        capability: 'pontmore/funding-cashu-p2pk@1',
        material: { token: 'cashu-locked' },
      })
    );
    const funded = await ctx.service.handle({
      method: 'POST',
      path: `/coordinations/${coordinationId}/funding`,
      authorization: authorization(
        customerSigner,
        'POST',
        `/coordinations/${coordinationId}/funding`,
        fundingBody
      ),
      body: fundingBody,
    });
    expect(funded.status).toBe(200);
    expect(JSON.parse(funded.body)).toMatchObject({ funding: 'secured' });

    const legacy = await ctx.service.handle({
      method: 'GET',
      path: '/v1/openapi.json',
    });
    expect(legacy.status).toBe(200);
  });
});

async function setup() {
  const pool = createFakeRelayPool();
  const relay = createRelayClient(['wss://relay.test'], { pool });
  const operatorStore = new MemoryOperatorStore();
  const custodyStore = new MemoryCustodyStore();
  const mint = new FakeCustodyMint(inspected());
  const custody = new CustodyEngine({
    mint,
    store: custodyStore,
    signer: operatorSigner,
    policy: {
      releaseSafetyMarginSeconds: 50,
      returnLnOverage: true,
      operatorLnAddress: 'operator@example.com',
    },
  });
  const policy: OperatorPolicy = {
    mintUrl: 'http://mint.test',
    disputeWindowSeconds: 100,
    releaseSafetyMarginSeconds: 50,
    minLocktimeSeconds: 60,
    quoteNetworkCostSats: 1,
    networks: ['cashu', 'lightning'],
    quote: {
      feesEnabled: true,
      operatorFeeBps: 100,
      operatorMinFeeSats: 3,
      minCoordinationSats: 100,
      refundFeeMode: 'network_only',
      ttlSeconds: 1_000,
    },
  };
  const operator = new CoordinationOperator({
    relay,
    signer: operatorSigner,
    custody,
    custodyStore,
    store: operatorStore,
    policy,
    clock: () => now,
  });
  await operator.start(now);
  const service = new EscrowHttpService({
    operator,
    authenticator: new Nip98Authenticator(operatorStore),
    serviceBaseUrl: baseUrl,
    openApi: { openapi: '3.1.0' },
    contractOpenApi: buildOpenApiDocument(baseUrl),
    escrowPubkey: OPERATOR.pubkey,
    clock: () => now,
  });
  const terms = {
    direction: 'btc_to_fiat' as const,
    fiat: { currency: 'KES', amount: '15000.00' },
    bitcoin: { amount: '1000', unit: 'sat', network: 'cashu' },
    payment_channel: 'mpesa@1',
    deadlines: {
      fiat_pay_by: T0 + 200,
      fiat_confirm_by: T0 + 300,
    },
  };
  const termsDigest = commitBytes(
    Buffer.from(JSON.stringify(terms), 'utf8')
  ).digest;
  const descriptor = buildDescriptorEvent({
    signer: operatorSigner,
    settings: {
      dTag: 'cashu-main',
      schemaUrl: 'https://escrow.example.com/openapi.json',
    },
    ttlSeconds: 10_000,
    createdAt: T0,
  });
  return {
    service,
    descriptor,
    termsDigest,
    rootFor(digest: string) {
      return customerSigner.sign({
        kind: KIND_COORDINATION_ROOT,
        created_at: T0 + 10,
        tags: buildRootTags({
          participants: [
            { pubkey: AGENT.pubkey, role: ROLE_AGENT },
            { pubkey: CUSTOMER.pubkey, role: ROLE_CUSTOMER },
            { pubkey: OPERATOR.pubkey, role: ROLE_ESCROW },
            { pubkey: STRANGER.pubkey, role: ROLE_RESOLVER },
          ],
          descriptorEventId: descriptor.id,
          descriptorAddress: formatAddress(
            KIND_ESCROW_DESCRIPTOR,
            OPERATOR.pubkey,
            'cashu-main'
          ),
        }),
        content: buildEventContent(RootContent, {
          version: 2,
          profile: PROFILE_ID,
          terms,
          expires_at: T0 + 100,
          commitments: {
            private_terms: {
              algorithm: 'sha256-bytes@1',
              digest: termsDigest,
            },
            quote: {
              algorithm: 'sha256-bytes@1',
              digest,
            },
          },
        }),
      });
    },
  };
}

function inspected(): InspectedToken {
  return {
    mint: 'http://mint.test',
    unit: 'sat',
    amount: 1_000,
    inputFee: 0,
    proofs: [
      {
        amount: 1_000,
        secret: [
          'P2PK',
          {
            nonce: 'nonce',
            data: operatorSigner.pubkey,
            tags: [
              ['locktime', String(T0 + 500)],
              ['refund', refundPubkey],
            ],
          },
        ],
        sigFlag: 'SIG_INPUTS',
        dleqValid: true,
      },
    ],
  };
}

let authNonce = 0;

function authorization(
  signer: ReturnType<typeof createSigner>,
  method: string,
  path: string,
  body?: Uint8Array
): string {
  authNonce += 1;
  const event = signer.sign({
    kind: KIND_HTTP_AUTH,
    created_at: now,
    tags: [
      ['u', `${baseUrl}${path}`],
      ['method', method],
      ...(body === undefined
        ? []
        : [['payload', createHash('sha256').update(body).digest('hex')]]),
      ['nonce', String(authNonce)],
    ],
    content: '',
  });
  return `Nostr ${Buffer.from(JSON.stringify(event)).toString('base64')}`;
}
