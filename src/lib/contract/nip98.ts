import { createHash } from 'node:crypto';

import type { NostrEvent } from 'nostr-tools/pure';

import { verifySignedEvent } from '../pontmore/signer.ts';
import { ContractError } from './errors.ts';

const KIND_HTTP_AUTH = 27235;
const MAX_SKEW_SECONDS = 60;

export type Nip98Result = {
  pubkey: string;
  eventId: string;
};

/**
 * Verify a NIP-98 Authorization header against the exact request.
 * Replay of an auth event id is rejected by the caller via `seen`.
 */
export function verifyNip98(input: {
  authorization: string | undefined;
  url: string;
  method: string;
  body: Uint8Array;
  now: number;
  seen: Set<string>;
}): Nip98Result {
  const header = input.authorization;
  if (header === undefined || !header.startsWith('Nostr ')) {
    throw new ContractError('unauthorized', 'NIP-98 authentication failed');
  }

  let event: NostrEvent;
  try {
    const decoded = Buffer.from(
      header.slice('Nostr '.length),
      'base64'
    ).toString('utf8');
    event = JSON.parse(decoded) as NostrEvent;
  } catch {
    throw new ContractError('unauthorized', 'NIP-98 authentication failed');
  }

  if (event.kind !== KIND_HTTP_AUTH || !verifySignedEvent(event)) {
    throw new ContractError('unauthorized', 'NIP-98 authentication failed');
  }
  if (Math.abs(input.now - event.created_at) > MAX_SKEW_SECONDS) {
    throw new ContractError('unauthorized', 'NIP-98 authentication failed');
  }

  const urls = event.tags.filter((tag) => tag[0] === 'u');
  const methods = event.tags.filter((tag) => tag[0] === 'method');
  if (urls.length !== 1 || urls[0]?.[1] !== input.url) {
    throw new ContractError('unauthorized', 'NIP-98 authentication failed');
  }
  if (methods.length !== 1 || methods[0]?.[1] !== input.method.toUpperCase()) {
    throw new ContractError('unauthorized', 'NIP-98 authentication failed');
  }

  const payloads = event.tags.filter((tag) => tag[0] === 'payload');
  if (input.body.byteLength === 0) {
    if (payloads.length !== 0) {
      throw new ContractError('unauthorized', 'NIP-98 authentication failed');
    }
  } else {
    const digest = createHash('sha256').update(input.body).digest('hex');
    if (payloads.length !== 1 || payloads[0]?.[1] !== digest) {
      throw new ContractError('unauthorized', 'NIP-98 authentication failed');
    }
  }

  if (input.seen.has(event.id)) {
    throw new ContractError('unauthorized', 'NIP-98 authentication failed');
  }
  input.seen.add(event.id);

  return { pubkey: event.pubkey.toLowerCase(), eventId: event.id };
}

export function encodeNip98Header(event: NostrEvent): string {
  return `Nostr ${Buffer.from(JSON.stringify(event), 'utf8').toString('base64')}`;
}
