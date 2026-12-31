import { describe, expect, it } from 'vitest';

import {
  canonicalQuoteBytes,
  createSignedQuote,
  quoteCommitment,
  verifySignedQuote,
} from '../../../src/lib/cashu/contract-quotes.ts';
import { createSigner } from '../../../src/lib/pontmore/signer.ts';
import { OPERATOR } from '../support/keys.ts';

const signer = createSigner(OPERATOR.nsec);
const createdAt = 1_800_000_000;
const request = {
  profile: 'pontmore/swap@1' as const,
  network: 'cashu',
  amount: { value: '10000', unit: 'sat' as const },
  funding_capability: 'pontmore/funding-cashu-p2pk@1',
  payout_capability: 'pontmore/payout-cashu-p2pk@1',
  terms_digest: `sha256:${'a'.repeat(64)}`,
  direction: 'btc_to_fiat' as const,
};
const policy = {
  feesEnabled: true,
  operatorFeeBps: 100,
  operatorMinFeeSats: 3,
  minCoordinationSats: 100,
  refundFeeMode: 'network_only' as const,
  ttlSeconds: 600,
  networks: ['cashu', 'lightning'],
  networkFeeSats: 2,
};
const createQuote = (
  overrides: Partial<Parameters<typeof createSignedQuote>[0]> = {}
) =>
  createSignedQuote({
    request,
    policy,
    signer,
    createdAt,
    ...overrides,
  });

describe('signed quotes', () => {
  it('signs exact Cashu payout amounts and verifies before expiry', () => {
    const signed = createQuote();

    expect(signed.quote).toEqual({
      contract: 'pontmore/escrow-http@1',
      profile: 'pontmore/swap@1',
      network: 'cashu',
      amount: { value: '10000', unit: 'sat' },
      funding_capability: 'pontmore/funding-cashu-p2pk@1',
      payout_capability: 'pontmore/payout-cashu-p2pk@1',
      gross: { value: '10000', unit: 'sat' },
      operator_fee: { value: '100', unit: 'sat' },
      network_fee: { value: '0', unit: 'sat' },
      payout: { value: '9900', unit: 'sat' },
      fee_bearer: 'recipient',
      expires_at: createdAt + 600,
      terms_digest: request.terms_digest,
      direction: request.direction,
    });
    expect(verifySignedQuote(signed, OPERATOR.pubkey, createdAt + 599)).toBe(
      true
    );
    expect(verifySignedQuote(signed, OPERATOR.pubkey, createdAt + 600)).toBe(
      false
    );
  });

  it('includes a network fee for a Lightning payout quote', () => {
    const signed = createSignedQuote({
      request: {
        ...request,
        payout_capability: 'pontmore/payout-bolt11@1',
      },
      policy: { ...policy, feesEnabled: false },
      signer,
      createdAt,
    });

    expect(signed.quote).toMatchObject({
      payout_capability: 'pontmore/payout-bolt11@1',
      operator_fee: { value: '0', unit: 'sat' },
      network_fee: { value: '2', unit: 'sat' },
      payout: { value: '9998', unit: 'sat' },
    });
  });

  it('rejects amount and signature tampering', () => {
    const signed = createQuote();
    const amountTampered = {
      ...signed,
      quote: { ...signed.quote, gross: { value: '20000', unit: 'sat' } },
    };
    const signatureTampered = {
      ...signed,
      signature: `${signed.signature[0] === '0' ? '1' : '0'}${signed.signature.slice(1)}`,
    };

    expect(verifySignedQuote(amountTampered, OPERATOR.pubkey, createdAt)).toBe(
      false
    );
    expect(
      verifySignedQuote(signatureTampered, OPERATOR.pubkey, createdAt)
    ).toBe(false);
  });

  it('uses stable canonical bytes and binds the signed artifact', () => {
    const signed = createQuote();
    const bytes = canonicalQuoteBytes(signed.quote);
    const commitment = quoteCommitment(signed);

    expect(Buffer.from(bytes).toString('utf8')).toBe(
      `{"contract":"pontmore/escrow-http@1","profile":"pontmore/swap@1","network":"cashu","amount":{"value":"10000","unit":"sat"},"funding_capability":"pontmore/funding-cashu-p2pk@1","payout_capability":"pontmore/payout-cashu-p2pk@1","gross":{"value":"10000","unit":"sat"},"operator_fee":{"value":"100","unit":"sat"},"network_fee":{"value":"0","unit":"sat"},"payout":{"value":"9900","unit":"sat"},"fee_bearer":"recipient","expires_at":1800000600,"terms_digest":"${request.terms_digest}","direction":"btc_to_fiat"}`
    );
    expect(commitment).toMatchObject({
      algorithm: 'sha256-bytes@1',
      digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
    });
  });

  it('refuses uneconomic coordinations before signing', () => {
    expect(() =>
      createSignedQuote({
        request: { ...request, amount: { value: '99', unit: 'sat' } },
        policy,
        signer,
        createdAt,
      })
    ).toThrowError(/below the minimum/);
  });

  it('rejects invalid clocks at creation and verification', () => {
    expect(() => createQuote({ createdAt: Number.NaN })).toThrowError(
      /creation time/
    );

    const signed = createQuote();
    expect(verifySignedQuote(signed, OPERATOR.pubkey, Number.NaN)).toBe(false);
  });
});
