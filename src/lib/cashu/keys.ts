import { schnorr } from '@noble/curves/secp256k1.js';

/** Generate a Cashu P2PK keypair. Pubkey is 64-char x-only hex. */
export function generateCashuKeypair(): { privkey: string; pubkey: string } {
  const privkey = schnorr.utils.randomSecretKey();
  return {
    privkey: Buffer.from(privkey).toString('hex'),
    pubkey: Buffer.from(schnorr.getPublicKey(privkey)).toString('hex'),
  };
}

export function cashuPubkeyFromPrivkey(privkey: string): string {
  return Buffer.from(
    schnorr.getPublicKey(Buffer.from(privkey, 'hex'))
  ).toString('hex');
}

/** Compare Cashu pubkeys, accepting x-only or 02/03-prefixed encodings. */
export function sameCashuPubkey(left: string, right: string): boolean {
  return xOnly(left) === xOnly(right);
}

export function xOnly(pubkey: string): string {
  const hex = pubkey.toLowerCase();
  if (hex.length === 66 && (hex.startsWith('02') || hex.startsWith('03'))) {
    return hex.slice(2);
  }
  return hex;
}

/** True for a 64-hex x-only key or a 66-hex compressed key. */
export function isCashuPubkey(value: string): boolean {
  return /^([0-9a-f]{64}|0[23][0-9a-f]{64})$/.test(value.toLowerCase());
}
