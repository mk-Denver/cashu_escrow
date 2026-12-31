/**
 * Cashu custody adapter. The HTTP contract never sees proofs, keys, or mint
 * admin details; this module is the only place that talks to a mint.
 */

import {
  Wallet,
  getEncodedToken,
  getSecretKind,
  getTag,
  getTagInt,
  getTokenMetadata,
  type Proof,
} from '@cashu/cashu-ts';

import { sameCashuPubkey } from './keys.ts';

export type InspectedLock = {
  mint: string;
  amount: number;
  operatorPubkey: string | null;
  refundPubkeys: readonly string[];
  locktime: number | null;
};

export type CashuCustody = {
  inspect(token: string): Promise<InspectedLock>;
  receiveLocked(input: {
    token: string;
    operatorPrivkey: string;
  }): Promise<{ proofs: Proof[]; amount: number }>;
  issueP2pk(input: {
    proofs: Proof[];
    amount: number;
    pubkey: string;
    spendPrivkey: string;
  }): Promise<{ token: string; remaining: Proof[] }>;
  meltBolt11(input: {
    proofs: Proof[];
    invoice: string;
    spendPrivkey: string;
  }): Promise<{ remaining: Proof[] }>;
  allUnspent(proofs: Proof[]): Promise<boolean>;
};

export function createMintCustody(mintUrl: string): CashuCustody {
  let walletPromise: Promise<Wallet> | null = null;

  const wallet = async (): Promise<Wallet> => {
    if (walletPromise === null) {
      walletPromise = (async () => {
        const created = new Wallet(mintUrl);
        await created.loadMint();
        return created;
      })();
    }
    return walletPromise;
  };

  return {
    inspect(token) {
      const meta = getTokenMetadata(token);
      const proofs = meta.incompleteProofs;
      if (proofs.length === 0) {
        throw new Error('token contains no proofs');
      }
      const first = proofs[0];
      if (first === undefined) {
        throw new Error('token contains no proofs');
      }
      let operatorPubkey: string | null = null;
      let refundPubkeys: string[] = [];
      let locktime: number | null = null;
      try {
        if (getSecretKind(first.secret) === 'P2PK') {
          const data = JSON.parse(first.secret) as [
            string,
            { data: string; tags?: string[][] },
          ];
          operatorPubkey = data[1]?.data ?? null;
          refundPubkeys = [...(getTag(first.secret, 'refund') ?? [])];
          locktime = getTagInt(first.secret, 'locktime') ?? null;
        }
      } catch {
        operatorPubkey = null;
      }
      return Promise.resolve({
        mint: meta.mint,
        amount: meta.amount.toNumber(),
        operatorPubkey,
        refundPubkeys,
        locktime,
      });
    },

    async receiveLocked(input) {
      const loaded = await wallet();
      const proofs = await loaded.receive(input.token, {
        privkey: input.operatorPrivkey,
      });
      const amount = proofs.reduce(
        (sum, proof) => sum + proof.amount.toNumber(),
        0
      );
      return { proofs, amount };
    },

    async issueP2pk(input) {
      const loaded = await wallet();
      const sent = await loaded.send(
        input.amount,
        input.proofs,
        { privkey: input.spendPrivkey, includeFees: true },
        {
          send: { type: 'p2pk', options: { pubkey: input.pubkey } },
        }
      );
      const token = getEncodedToken({
        mint: mintUrl,
        proofs: sent.send,
      });
      return { token, remaining: sent.keep };
    },

    async meltBolt11(input) {
      const loaded = await wallet();
      const quote = await loaded.createMeltQuoteBolt11(input.invoice);
      const melted = await loaded.meltProofsBolt11(quote, input.proofs, {
        privkey: input.spendPrivkey,
      });
      return { remaining: melted.change };
    },

    async allUnspent(proofs) {
      if (proofs.length === 0) return false;
      const loaded = await wallet();
      const states = await loaded.checkProofsStates(proofs);
      return states.every((state) => state.state === 'UNSPENT');
    },
  };
}

export function lockMatchesInstruction(
  lock: InspectedLock,
  expected: {
    mintUrl: string;
    amount: number;
    operatorPubkey: string;
    refundPubkey: string;
    locktime: number;
  }
): boolean {
  if (normalizeMint(lock.mint) !== normalizeMint(expected.mintUrl))
    return false;
  if (lock.amount < expected.amount) return false;
  if (
    lock.operatorPubkey === null ||
    !sameCashuPubkey(lock.operatorPubkey, expected.operatorPubkey)
  ) {
    return false;
  }
  if (
    !lock.refundPubkeys.some((pubkey) =>
      sameCashuPubkey(pubkey, expected.refundPubkey)
    )
  ) {
    return false;
  }
  return lock.locktime === expected.locktime;
}

function normalizeMint(url: string): string {
  return url.replace(/\/+$/, '').toLowerCase();
}
