import { createHash } from 'node:crypto';

import { schnorr } from '@noble/curves/secp256k1.js';
import { z } from 'zod';

import { EscrowError } from '../errors.ts';
import {
  CONTRACT_ID,
  FUNDING_CASHU_P2PK,
  PAYOUT_BOLT11,
  PAYOUT_CASHU_P2PK,
  isFundingCapability,
  isPayoutCapability,
} from '../contract/ids.ts';
import {
  CommitmentDigest,
  commitBytes,
  type Commitment,
} from '../pontmore/kinds.ts';
import { HexPubkey, MAX_SATS, UnixSeconds } from '../primitives.ts';
import type { EventSigner } from '../pontmore/signer.ts';
import { DIRECTIONS, PROFILE_ID, type Direction } from '../profiles/swap-v1.ts';
import { computeFees, type RefundFeeMode } from './fees.ts';

const PositiveSatsString = z
  .string()
  .regex(/^[1-9][0-9]*$/)
  .refine((value) => Number(value) <= MAX_SATS);

const NonNegativeSatsString = z
  .string()
  .regex(/^(0|[1-9][0-9]*)$/)
  .refine((value) => Number(value) <= MAX_SATS);

export const SatAmount = z
  .object({
    value: PositiveSatsString,
    unit: z.literal('sat'),
  })
  .strict();
export type SatAmount = z.infer<typeof SatAmount>;

export const SatAmountNonNegative = z
  .object({
    value: NonNegativeSatsString,
    unit: z.literal('sat'),
  })
  .strict();

export const QuoteRequest = z
  .object({
    profile: z.literal(PROFILE_ID),
    network: z.string().min(1),
    amount: SatAmount,
    funding_capability: z.string().min(1),
    payout_capability: z.string().min(1),
    terms_digest: CommitmentDigest.optional(),
    direction: z.enum(DIRECTIONS).optional(),
  })
  .strict();
export type QuoteRequest = z.infer<typeof QuoteRequest>;

export const Quote = z
  .object({
    contract: z.literal(CONTRACT_ID),
    profile: z.literal(PROFILE_ID),
    network: z.string().min(1),
    amount: SatAmount,
    funding_capability: z.string().min(1),
    payout_capability: z.string().min(1),
    gross: SatAmount,
    operator_fee: SatAmountNonNegative,
    network_fee: SatAmountNonNegative,
    payout: SatAmount,
    fee_bearer: z.enum(['funder', 'recipient']),
    expires_at: UnixSeconds,
    terms_digest: CommitmentDigest.optional(),
    direction: z.enum(DIRECTIONS).optional(),
  })
  .strict();
export type Quote = z.infer<typeof Quote>;

export const SignedQuote = z
  .object({
    quote: Quote,
    pubkey: HexPubkey,
    signature: z.string().regex(/^[0-9a-f]{128}$/),
  })
  .strict();
export type SignedQuote = z.infer<typeof SignedQuote>;

export type QuotePolicy = {
  feesEnabled: boolean;
  operatorFeeBps: number;
  operatorMinFeeSats: number;
  minCoordinationSats: number;
  refundFeeMode: RefundFeeMode;
  ttlSeconds: number;
  networks: readonly string[];
  networkFeeSats: number;
};

export function createSignedQuote(input: {
  request: QuoteRequest;
  policy: QuotePolicy;
  signer: EventSigner;
  createdAt: number;
}): SignedQuote {
  const request = parseQuoteRequest(input.request);
  if (request.profile !== PROFILE_ID) {
    throw new EscrowError('content_invalid', 'quote profile is unsupported');
  }
  if (!input.policy.networks.includes(request.network)) {
    throw new EscrowError('content_invalid', 'quote network is not advertised');
  }
  if (!isFundingCapability(request.funding_capability)) {
    throw new EscrowError(
      'content_invalid',
      'funding capability is not advertised'
    );
  }
  if (!isPayoutCapability(request.payout_capability)) {
    throw new EscrowError(
      'content_invalid',
      'payout capability is not advertised'
    );
  }
  if (request.direction === undefined) {
    throw new EscrowError(
      'content_invalid',
      'direction is required for pontmore/swap@1'
    );
  }
  if (request.terms_digest === undefined) {
    throw new EscrowError(
      'content_invalid',
      'terms_digest is required for pontmore/swap@1'
    );
  }

  const amount = Number(request.amount.value);
  if (
    !Number.isSafeInteger(input.policy.minCoordinationSats) ||
    input.policy.minCoordinationSats <= 0 ||
    amount < input.policy.minCoordinationSats
  ) {
    throw new EscrowError(
      'content_invalid',
      'gross amount is below the minimum coordination amount'
    );
  }
  if (
    !Number.isSafeInteger(input.policy.ttlSeconds) ||
    input.policy.ttlSeconds <= 0
  ) {
    throw new EscrowError('config_invalid', 'quote TTL is invalid');
  }
  if (!UnixSeconds.safeParse(input.createdAt).success) {
    throw new EscrowError('content_invalid', 'quote creation time is invalid');
  }

  const networkCost =
    request.payout_capability === PAYOUT_BOLT11
      ? input.policy.networkFeeSats
      : 0;
  const fees = computeFees({
    gross: amount,
    bps: input.policy.operatorFeeBps,
    minFee: input.policy.operatorMinFeeSats,
    enabled: input.policy.feesEnabled,
    networkCost,
    operation: 'settlement',
    refundFeeMode: input.policy.refundFeeMode,
  });

  const quote = parseQuote({
    contract: CONTRACT_ID,
    profile: PROFILE_ID,
    network: request.network,
    amount: request.amount,
    funding_capability: request.funding_capability,
    payout_capability: request.payout_capability,
    gross: sat(fees.gross),
    operator_fee: satNonNegative(fees.operatorFee),
    network_fee: satNonNegative(fees.networkCost),
    payout: sat(fees.payout),
    fee_bearer: 'recipient',
    expires_at: input.createdAt + input.policy.ttlSeconds,
    terms_digest: request.terms_digest,
    direction: request.direction,
  });

  const signature = input.signer.signDigest(hash(canonicalQuoteBytes(quote)));
  return parseSignedQuote({
    quote,
    pubkey: input.signer.pubkey,
    signature,
  });
}

export function verifySignedQuote(
  input: unknown,
  expectedPubkey: string,
  at: number
): input is SignedQuote {
  const signed = SignedQuote.safeParse(input);
  const expected = HexPubkey.safeParse(expectedPubkey);
  if (
    !signed.success ||
    !expected.success ||
    !UnixSeconds.safeParse(at).success
  ) {
    return false;
  }
  if (
    signed.data.pubkey !== expected.data ||
    at >= signed.data.quote.expires_at
  ) {
    return false;
  }

  try {
    return schnorr.verify(
      Buffer.from(signed.data.signature, 'hex'),
      hash(canonicalQuoteBytes(signed.data.quote)),
      Buffer.from(signed.data.pubkey, 'hex')
    );
  } catch {
    return false;
  }
}

/** Exact bytes covered by the quote signature. */
export function canonicalQuoteBytes(input: unknown): Uint8Array {
  const quote = parseQuote(input);
  return Buffer.from(JSON.stringify(canonicalQuoteObject(quote)), 'utf8');
}

/** Exact UTF-8 signed-quote envelope bytes returned by POST /quotes. */
export function signedQuoteBytes(input: unknown): Uint8Array {
  const signed = parseSignedQuote(input);
  return Buffer.from(
    JSON.stringify({
      quote: canonicalQuoteObject(signed.quote),
      pubkey: signed.pubkey,
      signature: signed.signature,
    }),
    'utf8'
  );
}

/** Commitment placed in the coordination root as `commitments.quote`. */
export function quoteCommitment(input: unknown): Commitment {
  return commitBytes(signedQuoteBytes(input));
}

export function parseQuoteRequest(input: unknown): QuoteRequest {
  const request = QuoteRequest.safeParse(input);
  if (!request.success) {
    throw new EscrowError('content_invalid', 'quote request failed its schema');
  }
  return request.data;
}

function canonicalQuoteObject(quote: Quote): Record<string, unknown> {
  const object: Record<string, unknown> = {
    contract: quote.contract,
    profile: quote.profile,
    network: quote.network,
    amount: { value: quote.amount.value, unit: quote.amount.unit },
    funding_capability: quote.funding_capability,
    payout_capability: quote.payout_capability,
    gross: { value: quote.gross.value, unit: quote.gross.unit },
    operator_fee: {
      value: quote.operator_fee.value,
      unit: quote.operator_fee.unit,
    },
    network_fee: {
      value: quote.network_fee.value,
      unit: quote.network_fee.unit,
    },
    payout: { value: quote.payout.value, unit: quote.payout.unit },
    fee_bearer: quote.fee_bearer,
    expires_at: quote.expires_at,
  };
  if (quote.terms_digest !== undefined) {
    object.terms_digest = quote.terms_digest;
  }
  if (quote.direction !== undefined) {
    object.direction = quote.direction;
  }
  return object;
}

function sat(value: number): SatAmount {
  return { value: String(value), unit: 'sat' };
}

function satNonNegative(value: number): { value: string; unit: 'sat' } {
  return { value: String(value), unit: 'sat' };
}

function hash(bytes: Uint8Array): Uint8Array {
  return createHash('sha256').update(bytes).digest();
}

function parseQuote(input: unknown): Quote {
  const quote = Quote.safeParse(input);
  if (!quote.success) {
    throw new EscrowError('content_invalid', 'quote failed its schema');
  }
  return quote.data;
}

function parseSignedQuote(input: unknown): SignedQuote {
  const signed = SignedQuote.safeParse(input);
  if (!signed.success) {
    throw new EscrowError('content_invalid', 'signed quote failed its schema');
  }
  return signed.data;
}

export { FUNDING_CASHU_P2PK, PAYOUT_CASHU_P2PK, PAYOUT_BOLT11 };
export type { Direction };
