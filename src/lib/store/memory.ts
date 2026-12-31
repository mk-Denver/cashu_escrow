import type { NostrEvent } from 'nostr-tools/pure';
import type { Proof } from '@cashu/cashu-ts';

import type { BoundQuote } from '../cashu/bound-quote.ts';

export type FundingState = 'unfunded' | 'pending' | 'partial' | 'secured';

export type PayoutRecord = {
  capability: string;
  target: Record<string, unknown>;
};

export type CoordinationRecord = {
  coordinationId: string;
  root: NostrEvent;
  descriptor: NostrEvent;
  quote: BoundQuote;
  actions: NostrEvent[];
  funding: FundingState;
  fundingToken: string | null;
  fundingTokenHash: string | null;
  proofs: Proof[];
  operatorPrivkey: string;
  operatorPubkey: string;
  refundPrivkey: string;
  refundPubkey: string;
  locktime: number;
  instructionExpiresAt: number;
  payout: PayoutRecord | null;
  refundTarget: PayoutRecord | null;
  payoutToken: string | null;
  refundToken: string | null;
  recoveryDelivered: boolean;
};

export type QuoteRecord = {
  digest: string;
  format: 'legacy' | 'contract';
  signed: unknown;
  envelope: string;
  bound: BoundQuote;
};

export interface EscrowStore {
  getQuote(digest: string): QuoteRecord | undefined;
  putQuote(record: QuoteRecord): void;
  listQuotes(): QuoteRecord[];
  getCoordination(id: string): CoordinationRecord | undefined;
  putCoordination(record: CoordinationRecord): void;
  listCoordinations(): CoordinationRecord[];
}

export function createMemoryStore(): EscrowStore {
  const quotes = new Map<string, QuoteRecord>();
  const coordinations = new Map<string, CoordinationRecord>();

  return {
    getQuote(digest) {
      return quotes.get(digest);
    },
    putQuote(record) {
      quotes.set(record.digest, record);
    },
    listQuotes() {
      return [...quotes.values()];
    },
    getCoordination(id) {
      return coordinations.get(id);
    },
    putCoordination(record) {
      coordinations.set(record.coordinationId, record);
    },
    listCoordinations() {
      return [...coordinations.values()];
    },
  };
}
