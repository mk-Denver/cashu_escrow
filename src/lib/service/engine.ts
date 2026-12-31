import { createHash } from 'node:crypto';

import type { NostrEvent } from 'nostr-tools/pure';
import { z } from 'zod';

import {
  FUNDING_CASHU_P2PK,
  PAYOUT_BOLT11,
  PAYOUT_CASHU_P2PK,
} from '../contract/ids.ts';
import { ContractError } from '../contract/errors.ts';
import {
  generateCashuKeypair,
  isCashuPubkey,
  sameCashuPubkey,
  xOnly,
} from '../cashu/keys.ts';
import { lockMatchesInstruction, type CashuCustody } from '../cashu/custody.ts';
import { boundFromContract, boundFromLegacy } from '../cashu/bound-quote.ts';
import {
  createSignedQuote as createLegacySignedQuote,
  quoteCommitment as legacyQuoteCommitment,
  verifySignedQuote as verifyLegacySignedQuote,
  type QuotePolicy as LegacyQuotePolicy,
  type SignedQuote as LegacySignedQuote,
} from '../cashu/legacy-quotes.ts';
import {
  createSignedQuote,
  parseQuoteRequest,
  quoteCommitment,
  signedQuoteBytes,
  verifySignedQuote,
  type QuotePolicy,
  type SignedQuote,
} from '../cashu/quotes.ts';
import {
  appendAction,
  deriveState,
  validateRoot,
  type ValidatedRoot,
} from '../pontmore/chain.ts';
import {
  KIND_COORDINATION_ACTION,
  KIND_COORDINATION_ROOT,
  ROLE_ESCROW,
  ROLE_RESOLVER,
  buildActionTags,
} from '../pontmore/kinds.ts';
import {
  isDescriptorSelectableAt,
  parseDescriptorEvent,
} from '../pontmore/descriptor.ts';
import type { EventSigner } from '../pontmore/signer.ts';
import type { RelayClient } from '../pontmore/relay.ts';
import {
  PROFILE_ID,
  deriveRoles,
  swapV1,
  type SwapTerms,
} from '../profiles/swap-v1.ts';
import { HexEventId, HexPubkey } from '../primitives.ts';
import type {
  CoordinationRecord,
  EscrowStore,
  FundingState,
} from '../store/memory.ts';

const NostrEventSchema = z
  .object({
    id: HexEventId,
    pubkey: HexPubkey,
    created_at: z.number().int().nonnegative(),
    kind: z.number().int(),
    tags: z.array(z.array(z.string())),
    content: z.string(),
    sig: z.string().regex(/^[0-9a-f]{128}$/),
  })
  .strict();

export type CoordinationStatus = {
  coordination_id: string;
  profile: string;
  state: string;
  funding: FundingState;
  payout_set: boolean;
  terminal: boolean;
  forked: boolean;
  escrow_pubkey: string;
};

export type EngineConfig = {
  operatorSigner: EventSigner;
  resolverSigner: EventSigner;
  mintUrl: string;
  descriptorDTag: string;
  quotePolicy: QuotePolicy;
  minLocktimeSeconds: number;
  releaseSafetyMarginSeconds: number;
  disputeWindowSeconds: number;
};

export type EngineDeps = {
  config: EngineConfig;
  store: EscrowStore;
  custody: CashuCustody;
  relay: RelayClient | null;
  now: () => number;
};

export function createEngine(deps: EngineDeps) {
  const { config, store, custody } = deps;

  const now = () => deps.now();

  return {
    createQuote(callerIgnored: string, body: unknown): SignedQuote {
      void callerIgnored;
      let request;
      try {
        request = parseQuoteRequest(body);
      } catch {
        throw new ContractError('invalid_request', 'quote request is invalid');
      }
      if (!config.quotePolicy.networks.includes(request.network)) {
        throw new ContractError(
          'invalid_request',
          'network is not declared by this escrow'
        );
      }
      if (request.funding_capability !== FUNDING_CASHU_P2PK) {
        throw new ContractError(
          'unsupported_capability',
          'funding capability is not advertised'
        );
      }
      if (
        request.payout_capability !== PAYOUT_CASHU_P2PK &&
        request.payout_capability !== PAYOUT_BOLT11
      ) {
        throw new ContractError(
          'unsupported_capability',
          'payout capability is not advertised'
        );
      }
      try {
        const signed = createSignedQuote({
          request,
          policy: config.quotePolicy,
          signer: config.operatorSigner,
          createdAt: now(),
        });
        const envelope = Buffer.from(signedQuoteBytes(signed)).toString('utf8');
        const digest = quoteCommitment(signed).digest;
        store.putQuote({
          digest,
          format: 'contract',
          signed,
          envelope,
          bound: boundFromContract(signed),
        });
        return signed;
      } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError('invalid_request', 'quote request is invalid');
      }
    },

    quoteEnvelope(signed: SignedQuote): string {
      return Buffer.from(signedQuoteBytes(signed)).toString('utf8');
    },

    getQuoteEnvelope(digest: string): string {
      if (!/^[0-9a-f]{64}$/.test(digest)) {
        throw new ContractError('not_found', 'quote is unknown');
      }
      const stored = store.getQuote(`sha256:${digest}`);
      if (stored === undefined || stored.format !== 'contract') {
        throw new ContractError('not_found', 'quote is unknown');
      }
      if (now() >= stored.bound.expiresAt) {
        throw new ContractError('quote_expired', 'quote is expired');
      }
      return stored.envelope;
    },

    createLegacyQuote(body: unknown): LegacySignedQuote {
      const parsed = z
        .object({
          profile: z.literal(PROFILE_ID),
          terms_digest: z.string(),
          direction: z.enum(['fiat_to_btc', 'btc_to_fiat']),
          gross_sats: z.number().int().positive(),
          payout_type: z.enum(['cashu_p2pk', 'bolt11']),
        })
        .strict()
        .safeParse(body);
      if (!parsed.success) {
        throw new ContractError('invalid_request', 'quote request is invalid');
      }
      const policy: LegacyQuotePolicy = {
        feesEnabled: config.quotePolicy.feesEnabled,
        operatorFeeBps: config.quotePolicy.operatorFeeBps,
        operatorMinFeeSats: config.quotePolicy.operatorMinFeeSats,
        minCoordinationSats: config.quotePolicy.minCoordinationSats,
        refundFeeMode: config.quotePolicy.refundFeeMode,
        ttlSeconds: config.quotePolicy.ttlSeconds,
      };
      try {
        const signed = createLegacySignedQuote({
          request: {
            termsDigest: parsed.data.terms_digest,
            direction: parsed.data.direction,
            grossSats: parsed.data.gross_sats,
            payoutType: parsed.data.payout_type,
          },
          policy,
          signer: config.operatorSigner,
          createdAt: now(),
          networkCostSats:
            parsed.data.payout_type === 'bolt11'
              ? config.quotePolicy.networkFeeSats
              : 0,
        });
        const digest = legacyQuoteCommitment(signed).digest;
        store.putQuote({
          digest,
          format: 'legacy',
          signed,
          envelope: JSON.stringify({
            quote: signed.quote,
            pubkey: signed.pubkey,
            signature: signed.signature,
          }),
          bound: boundFromLegacy(signed),
        });
        return signed;
      } catch (error) {
        if (error instanceof ContractError) throw error;
        throw new ContractError('invalid_request', 'quote request is invalid');
      }
    },

    async bind(caller: string, body: unknown): Promise<CoordinationStatus> {
      await Promise.resolve();
      const parsed = z
        .object({
          root: NostrEventSchema,
          descriptor_event: NostrEventSchema,
        })
        .strict()
        .safeParse(body);
      if (!parsed.success) {
        throw new ContractError('invalid_request', 'bind request is invalid');
      }
      const root = parsed.data.root as NostrEvent;
      const descriptor = parsed.data.descriptor_event as NostrEvent;
      if (root.kind !== KIND_COORDINATION_ROOT) {
        throw new ContractError('invalid_request', 'root event is invalid');
      }

      const existing = store.getCoordination(root.id);
      if (existing !== undefined) {
        requireBoundCaller(existing, caller);
        return statusOf(existing);
      }

      const validated = validateRoot({
        root,
        descriptor,
        profile: swapV1,
      });
      if (!validated.ok) {
        throw new ContractError(
          'invalid_request',
          'coordination root failed validation',
          root.id
        );
      }
      if (!validated.value.roleOf.has(caller)) {
        throw new ContractError(
          'forbidden',
          'caller is not bound by the coordination root',
          root.id
        );
      }

      requireThisDescriptor(descriptor, root, validated.value, false);
      const quote = requireBoundQuote(validated.value, root, true);

      const operatorKeys = generateCashuKeypair();
      const refundKeys = generateCashuKeypair();
      const record: CoordinationRecord = {
        coordinationId: root.id,
        root,
        descriptor,
        quote: quote.bound,
        actions: [],
        funding: 'unfunded',
        fundingToken: null,
        fundingTokenHash: null,
        proofs: [],
        operatorPrivkey: operatorKeys.privkey,
        operatorPubkey: operatorKeys.pubkey,
        refundPrivkey: refundKeys.privkey,
        refundPubkey: refundKeys.pubkey,
        locktime: 0,
        instructionExpiresAt: 0,
        payout: null,
        refundTarget: null,
        payoutToken: null,
        refundToken: null,
        recoveryDelivered: false,
      };
      store.putCoordination(record);
      return statusOf(record);
    },

    getStatus(caller: string, coordinationId: string): CoordinationStatus {
      const record = requireCoordination(coordinationId);
      requireBoundCaller(record, caller);
      return statusOf(record);
    },

    async submitAction(
      caller: string,
      coordinationId: string,
      body: unknown
    ): Promise<CoordinationStatus> {
      const record = requireCoordination(coordinationId);
      requireBoundCaller(record, caller);
      const parsed = z
        .object({ event: NostrEventSchema })
        .strict()
        .safeParse(body);
      if (!parsed.success) {
        throw new ContractError(
          'invalid_request',
          'action request is invalid',
          coordinationId
        );
      }
      const event = parsed.data.event as NostrEvent;
      if (record.actions.some((action) => action.id === event.id)) {
        return statusOf(record);
      }
      if (event.kind !== KIND_COORDINATION_ACTION) {
        throw new ContractError(
          'invalid_request',
          'action event is invalid',
          coordinationId
        );
      }
      const content = parseActionName(event);
      if (
        content === 'core/secure' ||
        content === 'core/settle' ||
        content === 'core/refund'
      ) {
        throw new ContractError(
          'forbidden',
          'escrow-only actions are published by the bound escrow',
          coordinationId
        );
      }

      const root = requireValidated(record);
      const derived = deriveState({
        root,
        actions: record.actions,
        profile: swapV1,
      });
      const appended = appendAction({
        root,
        state: {
          tip: derived.tip,
          forked: derived.forked,
          facts: derived.facts,
          applied: derived.applied,
        },
        event,
        profile: swapV1,
      });
      if (!appended.ok) {
        throw new ContractError(
          appended.reason === 'unauthorized_signer' ? 'forbidden' : 'conflict',
          'action was rejected',
          coordinationId
        );
      }
      record.actions.push(event);
      store.putCoordination(record);
      await publish(event);
      await tryProgress(record);
      return statusOf(record);
    },

    getFundingInstructions(
      caller: string,
      coordinationId: string,
      options: { requireRefundTarget?: boolean } = {}
    ) {
      const record = requireCoordination(coordinationId);
      const root = requireValidated(record);
      const roles = rolesOf(root);
      if (caller !== roles.bitcoinProvider) {
        throw new ContractError(
          'forbidden',
          'caller is not the funding participant',
          coordinationId
        );
      }
      const derived = derive(record);
      if (!derived.facts.accepted || derived.terminal || derived.forked) {
        throw new ContractError(
          'conflict',
          'funding instructions are not available',
          coordinationId
        );
      }
      if (now() >= root.terms.deadlines.fiat_pay_by) {
        throw new ContractError(
          'conflict',
          'funding deadline has passed',
          coordinationId
        );
      }
      if (
        options.requireRefundTarget !== false &&
        record.refundTarget === null
      ) {
        throw new ContractError(
          'conflict',
          'refund target must be set before funding instructions',
          coordinationId
        );
      }
      ensureInstructions(record, root);
      return {
        coordination_id: record.coordinationId,
        capability: FUNDING_CASHU_P2PK,
        expires_at: record.instructionExpiresAt,
        amount: { value: String(record.quote.grossSats), unit: 'sat' as const },
        instruction: {
          mint_url: config.mintUrl,
          operator_pubkey: record.operatorPubkey,
          refund_pubkey: record.refundPubkey,
          locktime: record.locktime,
        },
      };
    },

    async submitFunding(
      caller: string,
      coordinationId: string,
      body: unknown
    ): Promise<CoordinationStatus> {
      const record = requireCoordination(coordinationId);
      const root = requireValidated(record);
      const roles = rolesOf(root);
      if (caller !== roles.bitcoinProvider) {
        throw new ContractError(
          'forbidden',
          'caller is not the funding participant',
          coordinationId
        );
      }
      const parsed = z
        .object({
          capability: z.string(),
          material: z.object({ token: z.string().min(1) }).strict(),
        })
        .strict()
        .safeParse(body);
      if (!parsed.success) {
        throw new ContractError(
          'invalid_request',
          'funding submission is invalid',
          coordinationId
        );
      }
      if (parsed.data.capability !== FUNDING_CASHU_P2PK) {
        throw new ContractError(
          'unsupported_capability',
          'funding capability is not advertised',
          coordinationId
        );
      }
      const token = parsed.data.material.token;
      const tokenHash = sha256(token);
      if (record.fundingTokenHash !== null) {
        if (record.fundingTokenHash === tokenHash) {
          await tryProgress(record);
          return statusOf(record);
        }
        throw new ContractError(
          'idempotency_conflict',
          'funding material does not match the accepted token',
          coordinationId
        );
      }

      const derived = derive(record);
      if (
        !derived.facts.accepted ||
        derived.facts.secured ||
        derived.terminal
      ) {
        throw new ContractError(
          'conflict',
          'funding is not open for this coordination',
          coordinationId
        );
      }
      ensureInstructions(record, root);

      let inspected;
      try {
        inspected = await custody.inspect(token);
      } catch {
        throw new ContractError(
          'funding_invalid',
          'funding material could not be decoded',
          coordinationId
        );
      }
      if (
        !lockMatchesInstruction(inspected, {
          mintUrl: config.mintUrl,
          amount: record.quote.grossSats,
          operatorPubkey: record.operatorPubkey,
          refundPubkey: record.refundPubkey,
          locktime: record.locktime,
        })
      ) {
        throw new ContractError(
          'funding_invalid',
          'funding material does not match the issued instructions',
          coordinationId
        );
      }

      record.funding = 'pending';
      store.putCoordination(record);

      try {
        const received = await custody.receiveLocked({
          token,
          operatorPrivkey: record.operatorPrivkey,
        });
        if (received.amount < record.quote.grossSats) {
          throw new ContractError(
            'funding_invalid',
            'received amount is below the quoted gross',
            coordinationId
          );
        }
        record.proofs = received.proofs;
        record.fundingToken = token;
        record.fundingTokenHash = tokenHash;
        record.funding = 'pending';
        store.putCoordination(record);
      } catch (error) {
        if (error instanceof ContractError) throw error;
        record.funding = 'unfunded';
        store.putCoordination(record);
        throw new ContractError(
          'unavailable',
          'mint receive failed',
          coordinationId
        );
      }

      await tryProgress(record);
      return statusOf(record);
    },

    async putPayout(
      caller: string,
      coordinationId: string,
      body: unknown
    ): Promise<void> {
      const record = requireCoordination(coordinationId);
      const root = requireValidated(record);
      const roles = rolesOf(root);
      if (caller !== roles.bitcoinRecipient) {
        throw new ContractError(
          'forbidden',
          'caller is not the settlement recipient',
          coordinationId
        );
      }
      const parsed = z
        .object({
          capability: z.string(),
          target: z.record(z.string(), z.unknown()),
        })
        .strict()
        .safeParse(body);
      if (!parsed.success) {
        throw new ContractError(
          'invalid_request',
          'payout target is invalid',
          coordinationId
        );
      }
      const capability = parsed.data.capability;
      if (capability !== PAYOUT_CASHU_P2PK && capability !== PAYOUT_BOLT11) {
        throw new ContractError(
          'unsupported_capability',
          'payout capability is not advertised',
          coordinationId
        );
      }
      if (capability !== record.quote.payoutCapability) {
        throw new ContractError(
          'conflict',
          'payout capability does not match the accepted quote',
          coordinationId
        );
      }
      validateTarget(capability, parsed.data.target, coordinationId);

      if (record.payout !== null) {
        if (sameTarget(record.payout, capability, parsed.data.target)) {
          await tryProgress(record);
          return;
        }
        throw new ContractError(
          'conflict',
          'payout target is already set',
          coordinationId
        );
      }

      record.payout = { capability, target: parsed.data.target };
      store.putCoordination(record);
      await tryProgress(record);
    },

    putRefundTarget(
      caller: string,
      coordinationId: string,
      body: unknown
    ): void {
      const record = requireCoordination(coordinationId);
      const root = requireValidated(record);
      const roles = rolesOf(root);
      if (caller !== roles.bitcoinProvider) {
        throw new ContractError(
          'forbidden',
          'caller is not the refund participant',
          coordinationId
        );
      }
      const parsed = z
        .object({
          capability: z.string(),
          target: z.record(z.string(), z.unknown()),
        })
        .strict()
        .safeParse(body);
      if (!parsed.success) {
        throw new ContractError(
          'invalid_request',
          'refund target is invalid',
          coordinationId
        );
      }
      const capability = parsed.data.capability;
      if (capability !== PAYOUT_CASHU_P2PK && capability !== PAYOUT_BOLT11) {
        throw new ContractError(
          'unsupported_capability',
          'refund capability is not advertised',
          coordinationId
        );
      }
      validateTarget(capability, parsed.data.target, coordinationId);
      if (record.refundTarget !== null) {
        if (sameTarget(record.refundTarget, capability, parsed.data.target)) {
          return;
        }
        throw new ContractError(
          'conflict',
          'refund target is already set',
          coordinationId
        );
      }
      if (record.locktime > 0) {
        throw new ContractError(
          'conflict',
          'refund target must be set before funding instructions',
          coordinationId
        );
      }
      record.refundTarget = { capability, target: parsed.data.target };
      if (capability === PAYOUT_CASHU_P2PK) {
        record.refundPubkey = xOnly(String(parsed.data.target.pubkey));
        record.refundPrivkey = '';
      }
      store.putCoordination(record);
    },

    async getRecovery(caller: string, coordinationId: string) {
      const record = requireCoordination(coordinationId);
      const root = requireValidated(record);
      const roles = rolesOf(root);
      if (caller !== roles.bitcoinProvider) {
        throw new ContractError(
          'forbidden',
          'caller is not the recovery participant',
          coordinationId
        );
      }
      const derived = derive(record);
      if (derived.facts.disputed || derived.forked !== null) {
        throw new ContractError(
          'conflict',
          'recovery material is withheld while frozen',
          coordinationId
        );
      }

      await tryProgress(record);

      if (derived.facts.refundAuthorized || derived.facts.refunded) {
        if (record.refundToken === null) {
          return {
            coordination_id: record.coordinationId,
            kind: 'authorized_refund' as const,
            status: 'pending' as const,
          };
        }
        return {
          coordination_id: record.coordinationId,
          kind: 'authorized_refund' as const,
          status: 'available' as const,
          capability: FUNDING_CASHU_P2PK,
          material: { token: record.refundToken },
        };
      }

      if (
        (derived.facts.cancelled ||
          derived.facts.declined ||
          derived.facts.expired) &&
        record.refundToken !== null
      ) {
        return {
          coordination_id: record.coordinationId,
          kind: 'expiry_recovery' as const,
          status: 'available' as const,
          capability: FUNDING_CASHU_P2PK,
          material: { token: record.refundToken },
        };
      }

      if (record.locktime > 0 && now() >= record.locktime) {
        if (record.fundingToken !== null && record.proofs.length > 0) {
          const unspent = await custody.allUnspent(record.proofs);
          if (!unspent) {
            throw new ContractError(
              'conflict',
              'locked proofs are no longer unspent',
              coordinationId
            );
          }
        }
        if (record.fundingToken === null) {
          throw new ContractError(
            'conflict',
            'no recovery material is available',
            coordinationId
          );
        }
        return {
          coordination_id: record.coordinationId,
          kind: 'expiry_recovery' as const,
          status: 'available' as const,
          capability: FUNDING_CASHU_P2PK,
          material: { token: record.fundingToken },
        };
      }

      throw new ContractError(
        'conflict',
        'recovery material is not available',
        coordinationId
      );
    },

    async ensureBound(
      caller: string,
      coordinationId: string
    ): Promise<CoordinationRecord> {
      const existing = store.getCoordination(coordinationId);
      if (existing !== undefined) {
        requireBoundCaller(existing, caller);
        return existing;
      }
      if (deps.relay === null) {
        throw new ContractError(
          'not_found',
          'coordination is unknown',
          coordinationId
        );
      }
      const roots = await deps.relay.query([
        { ids: [coordinationId], kinds: [KIND_COORDINATION_ROOT] },
      ]);
      const root = roots[0];
      if (root === undefined) {
        throw new ContractError(
          'not_found',
          'coordination is unknown',
          coordinationId
        );
      }
      const descriptorId = root.tags.find(
        (tag) => tag[0] === 'e' && tag[3] === 'escrow-version'
      )?.[1];
      if (descriptorId === undefined) {
        throw new ContractError(
          'invalid_request',
          'coordination root failed validation',
          coordinationId
        );
      }
      const descriptors = await deps.relay.query([
        { ids: [descriptorId], kinds: [30361] },
      ]);
      const descriptor = descriptors[0];
      if (descriptor === undefined) {
        throw new ContractError(
          'descriptor_unselectable',
          'pinned descriptor is not selectable for this bind',
          coordinationId
        );
      }
      const validated = validateRoot({
        root,
        descriptor,
        profile: swapV1,
      });
      if (!validated.ok) {
        throw new ContractError(
          'invalid_request',
          'coordination root failed validation',
          coordinationId
        );
      }
      if (!validated.value.roleOf.has(caller)) {
        throw new ContractError(
          'forbidden',
          'caller is not bound by the coordination root',
          coordinationId
        );
      }
      requireThisDescriptor(descriptor, root, validated.value, false);
      const quote = requireBoundQuote(validated.value, root, true);
      const operatorKeys = generateCashuKeypair();
      const refundKeys = generateCashuKeypair();
      const record: CoordinationRecord = {
        coordinationId: root.id,
        root,
        descriptor,
        quote: quote.bound,
        actions: [],
        funding: 'unfunded',
        fundingToken: null,
        fundingTokenHash: null,
        proofs: [],
        operatorPrivkey: operatorKeys.privkey,
        operatorPubkey: operatorKeys.pubkey,
        refundPrivkey: refundKeys.privkey,
        refundPubkey: refundKeys.pubkey,
        locktime: 0,
        instructionExpiresAt: 0,
        payout: null,
        refundTarget: null,
        payoutToken: null,
        refundToken: null,
        recoveryDelivered: false,
      };
      store.putCoordination(record);
      return record;
    },

    legacyStatus(record: CoordinationRecord) {
      const derived = derive(record);
      let overlay: string | null = null;
      if (
        record.locktime > 0 &&
        now() >= record.locktime &&
        !derived.facts.settled &&
        !derived.facts.refunded
      ) {
        overlay = 'expired_recovery_available';
      }
      return {
        coordination_id: record.coordinationId,
        public_state: derived.state,
        custody_overlay: overlay,
      };
    },

    async observeAction(event: NostrEvent): Promise<void> {
      if (event.kind !== KIND_COORDINATION_ACTION) return;
      const rootTag = event.tags.find(
        (tag) => tag[0] === 'e' && tag[3] === 'root'
      );
      const coordinationId = rootTag?.[1];
      if (coordinationId === undefined) return;
      const record = store.getCoordination(coordinationId);
      if (record === undefined) return;
      if (record.actions.some((action) => action.id === event.id)) return;
      const root = requireValidated(record);
      const derived = deriveState({
        root,
        actions: record.actions,
        profile: swapV1,
      });
      const appended = appendAction({
        root,
        state: {
          tip: derived.tip,
          forked: derived.forked,
          facts: derived.facts,
          applied: derived.applied,
        },
        event,
        profile: swapV1,
      });
      if (!appended.ok) return;
      record.actions.push(event);
      store.putCoordination(record);
      await tryProgress(record);
    },
  };

  function requireCoordination(id: string): CoordinationRecord {
    if (!HexEventId.safeParse(id).success) {
      throw new ContractError('not_found', 'coordination is unknown');
    }
    const record = store.getCoordination(id);
    if (record === undefined) {
      throw new ContractError('not_found', 'coordination is unknown', id);
    }
    return record;
  }

  function requireBoundCaller(
    record: CoordinationRecord,
    caller: string
  ): void {
    const root = requireValidated(record);
    if (!root.roleOf.has(caller)) {
      throw new ContractError(
        'forbidden',
        'caller is not a bound participant or authority',
        record.coordinationId
      );
    }
  }

  function requireValidated(
    record: CoordinationRecord
  ): ValidatedRoot<SwapTerms> {
    const validated = validateRoot({
      root: record.root,
      descriptor: record.descriptor,
      profile: swapV1,
    });
    if (!validated.ok) {
      throw new ContractError(
        'internal',
        'stored coordination failed validation',
        record.coordinationId
      );
    }
    return validated.value;
  }

  function requireThisDescriptor(
    descriptor: NostrEvent,
    root: NostrEvent,
    validated: ValidatedRoot<SwapTerms>,
    requireContract: boolean
  ): void {
    const parsed = parseDescriptorEvent(descriptor);
    if (
      parsed === null ||
      descriptor.pubkey !== config.operatorSigner.pubkey ||
      parsed.dTag !== config.descriptorDTag ||
      parsed.content.service === undefined ||
      (requireContract && !('contract' in parsed.content.service))
    ) {
      throw new ContractError(
        'descriptor_unselectable',
        'pinned descriptor is not selectable for this bind',
        root.id
      );
    }
    if (!isDescriptorSelectableAt(descriptor, root.created_at)) {
      throw new ContractError(
        'descriptor_unselectable',
        'pinned descriptor is not selectable for this bind',
        root.id
      );
    }
    const escrow = validated.participants.get(ROLE_ESCROW)?.pubkey;
    const resolver = validated.participants.get(ROLE_RESOLVER)?.pubkey;
    if (escrow !== config.operatorSigner.pubkey) {
      throw new ContractError(
        'invalid_request',
        'bound escrow identity does not match this service',
        root.id
      );
    }
    if (resolver !== config.resolverSigner.pubkey) {
      throw new ContractError(
        'invalid_request',
        'bound resolver identity does not match this service',
        root.id
      );
    }
  }

  function requireBoundQuote(
    validated: ValidatedRoot<SwapTerms>,
    root: NostrEvent,
    allowLegacy: boolean
  ) {
    const commitment = validated.content.commitments?.quote;
    if (commitment === undefined) {
      throw new ContractError(
        'quote_expired',
        'coordination root does not bind a quote',
        root.id
      );
    }
    const stored = store.getQuote(commitment.digest);
    if (stored === undefined) {
      throw new ContractError(
        'quote_expired',
        'accepted quote is unknown or expired',
        root.id
      );
    }
    const verified =
      stored.format === 'legacy'
        ? allowLegacy &&
          verifyLegacySignedQuote(
            stored.signed,
            config.operatorSigner.pubkey,
            now()
          )
        : verifySignedQuote(stored.signed, config.operatorSigner.pubkey, now());
    if (!verified) {
      throw new ContractError(
        'quote_expired',
        'accepted quote is unknown or expired',
        root.id
      );
    }
    const bound = stored.bound;
    if (
      bound.direction !== validated.terms.direction ||
      String(bound.grossSats) !== validated.terms.bitcoin.amount ||
      (bound.format === 'contract' &&
        bound.network !== validated.terms.bitcoin.network)
    ) {
      throw new ContractError(
        'quote_expired',
        'accepted quote does not match the coordination',
        root.id
      );
    }
    return stored;
  }

  function derive(record: CoordinationRecord) {
    return deriveState({
      root: requireValidated(record),
      actions: record.actions,
      profile: swapV1,
    });
  }

  function statusOf(record: CoordinationRecord): CoordinationStatus {
    const derived = derive(record);
    const state =
      !derived.facts.accepted && !derived.terminal ? 'bound' : derived.state;
    let funding = record.funding;
    if (derived.facts.secured) funding = 'secured';
    return {
      coordination_id: record.coordinationId,
      profile: PROFILE_ID,
      state,
      funding,
      payout_set: record.payout !== null,
      terminal: derived.terminal,
      forked: derived.forked !== null,
      escrow_pubkey: config.operatorSigner.pubkey,
    };
  }

  function rolesOf(root: ValidatedRoot<SwapTerms>) {
    return deriveRoles(
      root.terms.direction,
      root.participants.get('swap/agent')?.pubkey ?? '',
      root.participants.get('swap/customer')?.pubkey ?? ''
    );
  }

  function ensureInstructions(
    record: CoordinationRecord,
    root: ValidatedRoot<SwapTerms>
  ): void {
    if (record.locktime > 0) return;
    const locktime = Math.max(
      now() + config.minLocktimeSeconds,
      root.terms.deadlines.fiat_confirm_by +
        config.disputeWindowSeconds +
        config.releaseSafetyMarginSeconds
    );
    record.locktime = locktime;
    record.instructionExpiresAt = root.terms.deadlines.fiat_pay_by;
    store.putCoordination(record);
  }

  async function tryProgress(record: CoordinationRecord): Promise<void> {
    const derived = derive(record);
    if (derived.forked !== null || derived.facts.disputed) return;

    if (
      derived.facts.accepted &&
      !derived.facts.secured &&
      !derived.terminal &&
      record.proofs.length > 0
    ) {
      await publishEscrowAction(record, 'core/secure');
      record.funding = 'secured';
      store.putCoordination(record);
    }

    const afterSecure = derive(record);
    if (
      afterSecure.facts.settlementAuthorized &&
      !afterSecure.facts.settled &&
      !afterSecure.facts.refunded &&
      record.payout !== null &&
      record.proofs.length > 0
    ) {
      await executeSettlement(record);
      await publishEscrowAction(record, 'core/settle');
    }

    const afterAuth = derive(record);
    if (
      afterAuth.facts.refundAuthorized &&
      !afterAuth.facts.refunded &&
      !afterAuth.facts.settled &&
      record.proofs.length > 0
    ) {
      await executeRefund(record);
      await publishEscrowAction(record, 'core/refund');
    }

    const afterTerminal = derive(record);
    if (
      (afterTerminal.facts.cancelled ||
        afterTerminal.facts.declined ||
        afterTerminal.facts.expired) &&
      !afterTerminal.facts.secured &&
      record.proofs.length > 0 &&
      record.refundToken === null
    ) {
      await executeRefund(record);
    }
  }

  async function executeSettlement(record: CoordinationRecord): Promise<void> {
    if (record.payout === null) return;
    const amount = record.quote.payoutSats;
    try {
      if (record.payout.capability === PAYOUT_CASHU_P2PK) {
        const pubkey = String(record.payout.target.pubkey);
        const issued = await custody.issueP2pk({
          proofs: record.proofs,
          amount,
          pubkey,
          spendPrivkey: spendKey(record),
        });
        record.payoutToken = issued.token;
        record.proofs = issued.remaining;
      } else {
        const invoice = String(record.payout.target.invoice);
        const melted = await custody.meltBolt11({
          proofs: record.proofs,
          invoice,
          spendPrivkey: spendKey(record),
        });
        record.proofs = melted.remaining;
      }
      store.putCoordination(record);
    } catch {
      throw new ContractError(
        'unavailable',
        'settlement payout failed',
        record.coordinationId
      );
    }
  }

  async function executeRefund(record: CoordinationRecord): Promise<void> {
    const amount = record.proofs.reduce(
      (sum, proof) => sum + proof.amount.toNumber(),
      0
    );
    if (amount <= 0) return;
    const refundPubkey =
      record.refundTarget?.capability === PAYOUT_CASHU_P2PK
        ? xOnly(String(record.refundTarget.target.pubkey))
        : rolesOf(requireValidated(record)).bitcoinProvider;
    try {
      const issued = await custody.issueP2pk({
        proofs: record.proofs,
        amount,
        pubkey: refundPubkey,
        spendPrivkey: spendKey(record),
      });
      record.refundToken = issued.token;
      record.proofs = issued.remaining;
      store.putCoordination(record);
    } catch {
      throw new ContractError(
        'unavailable',
        'refund issuance failed',
        record.coordinationId
      );
    }
  }

  function spendKey(record: CoordinationRecord): string {
    if (now() >= record.locktime && record.refundPrivkey !== '') {
      return record.refundPrivkey;
    }
    return record.operatorPrivkey;
  }

  function validateTarget(
    capability: string,
    target: Record<string, unknown>,
    coordinationId: string
  ): void {
    if (capability === PAYOUT_CASHU_P2PK) {
      const pubkey = target.pubkey;
      if (typeof pubkey !== 'string' || !isCashuPubkey(pubkey)) {
        throw new ContractError(
          'invalid_request',
          'payout target is invalid',
          coordinationId
        );
      }
      return;
    }
    const invoice = target.invoice;
    if (typeof invoice !== 'string' || invoice.length === 0) {
      throw new ContractError(
        'invalid_request',
        'payout target is invalid',
        coordinationId
      );
    }
  }

  function sameTarget(
    existing: { capability: string; target: Record<string, unknown> },
    capability: string,
    target: Record<string, unknown>
  ): boolean {
    if (existing.capability !== capability) return false;
    if (capability === PAYOUT_CASHU_P2PK) {
      return (
        typeof existing.target.pubkey === 'string' &&
        typeof target.pubkey === 'string' &&
        sameCashuPubkey(existing.target.pubkey, target.pubkey)
      );
    }
    return stableJson(existing.target) === stableJson(target);
  }

  async function publishEscrowAction(
    record: CoordinationRecord,
    action: 'core/secure' | 'core/settle' | 'core/refund'
  ): Promise<void> {
    const derived = derive(record);
    const event = config.operatorSigner.sign({
      kind: KIND_COORDINATION_ACTION,
      created_at: now(),
      tags: buildActionTags({
        rootId: record.coordinationId,
        prevId: derived.tip,
      }),
      content: JSON.stringify({ version: 2, action }),
    });
    const root = requireValidated(record);
    const appended = appendAction({
      root,
      state: {
        tip: derived.tip,
        forked: derived.forked,
        facts: derived.facts,
        applied: derived.applied,
      },
      event,
      profile: swapV1,
    });
    if (!appended.ok) {
      throw new ContractError(
        'conflict',
        'escrow action could not be appended',
        record.coordinationId
      );
    }
    record.actions.push(event);
    store.putCoordination(record);
    await publish(event);
  }

  async function publish(event: NostrEvent): Promise<void> {
    if (deps.relay === null) return;
    try {
      await deps.relay.publish(event);
    } catch {
      throw new ContractError(
        'unavailable',
        'relay publish failed',
        event.kind === KIND_COORDINATION_ACTION
          ? (event.tags.find((tag) => tag[3] === 'root')?.[1] ?? null)
          : null
      );
    }
  }
}

function parseActionName(event: NostrEvent): string | null {
  try {
    const parsed: unknown = JSON.parse(event.content);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const action = (parsed as { action?: unknown }).action;
    return typeof action === 'string' ? action : null;
  } catch {
    return null;
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

export type EscrowEngine = ReturnType<typeof createEngine>;
