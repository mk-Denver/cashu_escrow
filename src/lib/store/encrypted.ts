import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
} from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { boundFromContract, boundFromLegacy } from '../cashu/bound-quote.ts';
import { SignedQuote as ContractSignedQuote } from '../cashu/quotes.ts';
import { SignedQuote as LegacySignedQuote } from '../cashu/legacy-quotes.ts';
import type { CoordinationRecord, EscrowStore, QuoteRecord } from './memory.ts';
import { createMemoryStore } from './memory.ts';

type Snapshot = {
  version?: number;
  quotes: unknown[];
  coordinations: unknown[];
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
    const snapshot = {
      version: 2,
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
    for (const quote of snapshot.quotes) {
      const migrated = migrateQuote(quote);
      if (migrated !== null) memory.putQuote(migrated);
    }
    for (const coordination of snapshot.coordinations) {
      const migrated = migrateCoordination(coordination);
      if (migrated !== null) memory.putCoordination(migrated);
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

function migrateQuote(input: unknown): QuoteRecord | null {
  if (typeof input !== 'object' || input === null) return null;
  const record = input as Partial<QuoteRecord> & {
    signed?: unknown;
    digest?: string;
    envelope?: string;
  };
  if (typeof record.digest !== 'string') return null;
  if (record.bound !== undefined && record.format !== undefined) {
    return record as QuoteRecord;
  }
  const contract = ContractSignedQuote.safeParse(record.signed);
  if (contract.success) {
    return {
      digest: record.digest,
      format: 'contract',
      signed: contract.data,
      envelope: record.envelope ?? JSON.stringify(contract.data),
      bound: boundFromContract(contract.data),
    };
  }
  const legacy = LegacySignedQuote.safeParse(record.signed);
  if (legacy.success) {
    return {
      digest: record.digest,
      format: 'legacy',
      signed: legacy.data,
      envelope: record.envelope ?? JSON.stringify(legacy.data),
      bound: boundFromLegacy(legacy.data),
    };
  }
  return null;
}

function migrateCoordination(input: unknown): CoordinationRecord | null {
  if (typeof input !== 'object' || input === null) return null;
  const record = input as CoordinationRecord & { quote?: unknown };
  if (record.quote !== undefined && 'grossSats' in (record.quote as object)) {
    return {
      ...record,
      refundTarget: record.refundTarget ?? null,
    };
  }
  const contract = ContractSignedQuote.safeParse(record.quote);
  if (contract.success) {
    return { ...record, quote: boundFromContract(contract.data) };
  }
  const legacy = LegacySignedQuote.safeParse(record.quote);
  if (legacy.success) {
    return { ...record, quote: boundFromLegacy(legacy.data) };
  }
  return null;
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
