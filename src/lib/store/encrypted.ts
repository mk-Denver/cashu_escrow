import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { CoordinationRecord, EscrowStore, QuoteRecord } from './memory.ts';
import { createMemoryStore } from './memory.ts';

type Snapshot = {
  quotes: QuoteRecord[];
  coordinations: CoordinationRecord[];
};

/**
 * File-backed store. Contents are AES-256-GCM encrypted with a key derived
 * from the operator nsec so custody material is not left in plaintext.
 */
export function createEncryptedFileStore(input: {
  path: string;
  secret: string;
}): EscrowStore {
  const memory = createMemoryStore();
  const key = scryptSync(input.secret, 'cashu-escrow-custody', 32);

  const persist = (): void => {
    const snapshot: Snapshot = {
      quotes: memory.listQuotes(),
      coordinations: memory.listCoordinations(),
    };
    const encoded = encrypt(JSON.stringify(snapshot), key);
    mkdirSync(dirname(input.path), { recursive: true });
    writeFileSync(input.path, encoded, { mode: 0o600 });
  };

  try {
    const raw = readFileSync(input.path);
    const snapshot = JSON.parse(decrypt(raw, key)) as Snapshot;
    for (const quote of snapshot.quotes) memory.putQuote(quote);
    for (const coordination of snapshot.coordinations) {
      memory.putCoordination(coordination);
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== 'ENOENT') {
      throw error;
    }
  }

  return {
    getQuote(digest) {
      return memory.getQuote(digest);
    },
    putQuote(record) {
      memory.putQuote(record);
      persist();
    },
    listQuotes() {
      return memory.listQuotes();
    },
    getCoordination(id) {
      return memory.getCoordination(id);
    },
    putCoordination(record) {
      memory.putCoordination(record);
      persist();
    },
    listCoordinations() {
      return memory.listCoordinations();
    },
  };
}

function encrypt(plaintext: string, key: Buffer): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]);
}

function decrypt(payload: Buffer, key: Buffer): string {
  const iv = payload.subarray(0, 12);
  const tag = payload.subarray(12, 28);
  const encrypted = payload.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString(
    'utf8'
  );
}
