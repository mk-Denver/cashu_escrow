/** Canonical identifiers for pontmore/escrow-http@1. */

export const CONTRACT_ID = 'pontmore/escrow-http@1' as const;
export const QUOTE_CAPABILITY = 'pontmore/quote@1' as const;
export const FUNDING_CASHU_P2PK = 'pontmore/funding-cashu-p2pk@1' as const;
export const PAYOUT_CASHU_P2PK = 'pontmore/payout-cashu-p2pk@1' as const;
export const PAYOUT_BOLT11 = 'pontmore/payout-bolt11@1' as const;
export const COORDINATION_RELAY = 'pontmore/coordination-relay@1' as const;

export const REQUIRED_CAPABILITIES = [
  CONTRACT_ID,
  QUOTE_CAPABILITY,
  FUNDING_CASHU_P2PK,
  PAYOUT_CASHU_P2PK,
] as const;

export const OPTIONAL_CAPABILITIES = [
  PAYOUT_BOLT11,
  COORDINATION_RELAY,
] as const;

export const ADVERTISED_CAPABILITIES = [
  ...REQUIRED_CAPABILITIES,
  ...OPTIONAL_CAPABILITIES,
] as const;

export function isAdvertisedCapability(value: string): boolean {
  return (ADVERTISED_CAPABILITIES as readonly string[]).includes(value);
}

export function isFundingCapability(value: string): boolean {
  return value === FUNDING_CASHU_P2PK;
}

export function isPayoutCapability(value: string): boolean {
  return value === PAYOUT_CASHU_P2PK || value === PAYOUT_BOLT11;
}
