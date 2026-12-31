import { Amount, type Proof } from '@cashu/cashu-ts';

import type {
  CashuCustody,
  InspectedLock,
} from '../../../src/lib/cashu/custody.ts';

export type FakeCustody = CashuCustody & {
  issued: string[];
};

export function createFakeCustody(mintUrl: string): FakeCustody {
  const issued: string[] = [];

  return {
    issued,
    inspect(token) {
      const lock = decode(token, mintUrl);
      return Promise.resolve(lock);
    },
    receiveLocked(input) {
      const lock = decode(input.token, mintUrl);
      return Promise.resolve({
        proofs: [proof(lock.amount)],
        amount: lock.amount,
      });
    },
    issueP2pk(input) {
      const token = `refund:${input.amount}:${input.pubkey}`;
      issued.push(token);
      return Promise.resolve({ token, remaining: [] });
    },
    meltBolt11() {
      return Promise.resolve({ remaining: [] });
    },
    allUnspent() {
      return Promise.resolve(true);
    },
  };
}

export function encodeLockToken(input: {
  mintUrl: string;
  amount: number;
  operatorPubkey: string;
  refundPubkey: string;
  locktime: number;
}): string {
  return [
    'lock',
    input.mintUrl,
    String(input.amount),
    input.operatorPubkey,
    input.refundPubkey,
    String(input.locktime),
  ].join('|');
}

function decode(token: string, mintUrl: string): InspectedLock {
  const parts = token.split('|');
  if (parts[0] !== 'lock' || parts.length !== 6) {
    throw new Error('bad token');
  }
  return {
    mint: parts[1] ?? mintUrl,
    amount: Number(parts[2]),
    operatorPubkey: parts[3] ?? null,
    refundPubkeys: parts[4] === undefined ? [] : [parts[4]],
    locktime: Number(parts[5]),
  };
}

function proof(amount: number): Proof {
  return {
    id: '00'.repeat(8),
    amount: Amount.from(amount),
    secret: 'test-secret',
    C: `02${'11'.repeat(32)}`,
  };
}
