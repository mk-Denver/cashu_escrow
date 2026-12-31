import { PAYOUT_BOLT11, PAYOUT_CASHU_P2PK } from '../contract/ids.ts';
import type { Direction } from '../profiles/swap-v1.ts';
import type { SignedQuote as ContractSignedQuote } from './quotes.ts';
import type { SignedQuote as LegacySignedQuote } from './legacy-quotes.ts';

/** Normalized quote facts used by custody, independent of wire format. */
export type BoundQuote = {
  format: 'legacy' | 'contract';
  grossSats: number;
  payoutSats: number;
  payoutCapability: typeof PAYOUT_CASHU_P2PK | typeof PAYOUT_BOLT11;
  direction: Direction;
  network: string;
  expiresAt: number;
};

export function boundFromContract(signed: ContractSignedQuote): BoundQuote {
  return {
    format: 'contract',
    grossSats: Number(signed.quote.gross.value),
    payoutSats: Number(signed.quote.payout.value),
    payoutCapability:
      signed.quote.payout_capability === PAYOUT_BOLT11
        ? PAYOUT_BOLT11
        : PAYOUT_CASHU_P2PK,
    direction: signed.quote.direction ?? 'fiat_to_btc',
    network: signed.quote.network,
    expiresAt: signed.quote.expires_at,
  };
}

export function boundFromLegacy(signed: LegacySignedQuote): BoundQuote {
  const payoutSats =
    signed.quote.payout_type === 'cashu_p2pk'
      ? signed.quote.payout_sats
      : signed.quote.payout_min_sats;
  return {
    format: 'legacy',
    grossSats: signed.quote.gross_sats,
    payoutSats,
    payoutCapability:
      signed.quote.payout_type === 'bolt11' ? PAYOUT_BOLT11 : PAYOUT_CASHU_P2PK,
    direction: signed.quote.direction,
    network: 'cashu',
    expiresAt: signed.quote.expires_at,
  };
}
