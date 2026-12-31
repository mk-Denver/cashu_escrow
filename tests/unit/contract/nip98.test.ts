import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  encodeNip98Header,
  verifyNip98,
} from '../../../src/lib/contract/nip98.ts';
import { isContractError } from '../../../src/lib/contract/errors.ts';
import { createSigner } from '../../../src/lib/pontmore/signer.ts';
import { CUSTOMER } from '../support/keys.ts';

const signer = createSigner(CUSTOMER.nsec);
const now = 1_800_000_000;
const url = 'http://127.0.0.1:8787/quotes';

function header(body: Uint8Array, createdAt = now) {
  const tags = [
    ['u', url],
    ['method', 'POST'],
  ];
  if (body.byteLength > 0) {
    tags.push(['payload', createHash('sha256').update(body).digest('hex')]);
  }
  return encodeNip98Header(
    signer.sign({
      kind: 27235,
      created_at: createdAt,
      tags,
      content: '',
    })
  );
}

describe('NIP-98', () => {
  it('accepts a fresh signed request and rejects replay', () => {
    const body = Buffer.from('{"ok":true}', 'utf8');
    const seen = new Set<string>();
    const authorization = header(body);

    expect(
      verifyNip98({
        authorization,
        url,
        method: 'POST',
        body,
        now,
        seen,
      }).pubkey
    ).toBe(CUSTOMER.pubkey);

    expect(() =>
      verifyNip98({
        authorization,
        url,
        method: 'POST',
        body,
        now,
        seen,
      })
    ).toThrowError(/NIP-98/);
  });

  it('rejects a stale event', () => {
    const body = Buffer.from('{}', 'utf8');
    try {
      verifyNip98({
        authorization: header(body, now - 120),
        url,
        method: 'POST',
        body,
        now,
        seen: new Set(),
      });
      throw new Error('expected failure');
    } catch (error) {
      expect(isContractError(error) && error.code).toBe('unauthorized');
    }
  });
});
