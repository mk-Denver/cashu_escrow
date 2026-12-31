import type { NostrEvent } from 'nostr-tools/pure';

import type {
  BoundAmounts,
  CustodyEngine,
  SettlementPayout,
} from '../lib/cashu/custody.ts';
import {
  FUNDING_CASHU_P2PK,
  PAYOUT_BOLT11,
  PAYOUT_CASHU_P2PK,
} from '../lib/contract/ids.ts';
import { isCashuPubkey, xOnly } from '../lib/cashu/keys.ts';
import {
  createSignedQuote as createContractSignedQuote,
  parseQuoteRequest,
  quoteCommitment as contractQuoteCommitment,
  signedQuoteBytes,
  verifySignedQuote as verifyContractSignedQuote,
  type QuoteRequest as ContractQuoteRequest,
  type SignedQuote as ContractSignedQuote,
} from '../lib/cashu/contract-quotes.ts';
import {
  createSignedQuote,
  quoteCommitment,
  verifySignedQuote,
  type QuotePolicy,
  type SignedQuote,
} from '../lib/cashu/quotes.ts';
import { EscrowError } from '../lib/errors.ts';
import {
  appendAction,
  deriveState,
  validateRoot,
  type DerivedState,
  type ValidatedRoot,
} from '../lib/pontmore/chain.ts';
import { wrapPrivateMessage } from '../lib/pontmore/gift-wrap.ts';
import {
  ActionContent,
  KIND_COORDINATION_ACTION,
  KIND_COORDINATION_ROOT,
  ROLE_ESCROW,
  buildActionTags,
  buildEventContent,
  parseRootTags,
  type KernelAction,
} from '../lib/pontmore/kinds.ts';
import type { RelayClient, RelaySubscription } from '../lib/pontmore/relay.ts';
import type { EventSigner } from '../lib/pontmore/signer.ts';
import {
  deriveRoles,
  ROLE_AGENT,
  ROLE_CUSTOMER,
  swapV1,
  type SwapFacts,
  type SwapTerms,
} from '../lib/profiles/swap-v1.ts';
import type { CustodyRecord, CustodyStore } from '../lib/store/store.ts';
import type {
  OperatorStore,
  PayoutTarget,
  RefundTarget,
} from '../lib/store/operator-store.ts';
import type { QuoteRequestBody } from '../service/schemas.ts';
import { ESCROW_NETWORKS } from '../lib/pontmore/descriptor.ts';

type Custody = Pick<
  CustodyEngine,
  | 'hold'
  | 'reconcile'
  | 'settle'
  | 'refundAuthorized'
  | 'observeExpiry'
  | 'markSettlementUnfulfillable'
>;

export type OperatorPolicy = {
  mintUrl: string;
  disputeWindowSeconds: number;
  releaseSafetyMarginSeconds: number;
  minLocktimeSeconds: number;
  quoteNetworkCostSats: number;
  quote: QuotePolicy;
  networks?: readonly string[];
};

export type BoundCoordinationQuote = {
  format: 'legacy' | 'contract';
  expiresAt: number;
  grossSats: number;
  operatorFeeSats: number;
  networkCostSats: number;
  payoutSats: number;
  payoutType: 'cashu_p2pk' | 'bolt11';
  refundFeeMode: 'network_only' | 'full';
  fundingCapability: string | null;
  payoutCapability: string | null;
};

export type ContractCoordinationStatus = {
  coordination_id: string;
  profile: string;
  state: string;
  funding: 'unfunded' | 'pending' | 'partial' | 'secured';
  payout_set: boolean;
  terminal: boolean;
  forked: boolean;
  escrow_pubkey: string;
};

export type SafeCoordinationStatus = {
  coordination_id: string;
  public_state: string;
  custody_overlay: CustodyRecord['overlay'] | null;
  fork: {
    predecessor: string;
    branches: readonly string[];
  } | null;
};

export type RefundPickup = {
  coordination_id: string;
  kind: 'authorized_refund' | 'expired_recovery_material';
  token: string;
};

type Coordination = {
  rootEvent: NostrEvent;
  root: ValidatedRoot<SwapTerms>;
  quote: BoundCoordinationQuote;
  actions: Map<string, NostrEvent>;
  actionObservedAt: Map<string, number>;
  subscription: RelaySubscription;
};

export class CoordinationOperator {
  readonly #relay: RelayClient;
  readonly #signer: EventSigner;
  readonly #custody: Custody;
  readonly #custodyStore: CustodyStore;
  readonly #store: OperatorStore;
  readonly #policy: OperatorPolicy;
  readonly #onError: (error: unknown) => void;
  readonly #clock: () => number;
  readonly #coordinations = new Map<string, Coordination>();
  readonly #rootLoads = new Map<string, Promise<void>>();
  readonly #queues = new Map<string, Promise<void>>();
  readonly #rootQueue: Promise<void>[] = [];
  #rootSubscription: RelaySubscription | undefined;

  constructor(input: {
    relay: RelayClient;
    signer: EventSigner;
    custody: Custody;
    custodyStore: CustodyStore;
    store: OperatorStore;
    policy: OperatorPolicy;
    onError?: (error: unknown) => void;
    clock?: () => number;
  }) {
    this.#relay = input.relay;
    this.#signer = input.signer;
    this.#custody = input.custody;
    this.#custodyStore = input.custodyStore;
    this.#store = input.store;
    this.#policy = input.policy;
    this.#onError = input.onError ?? ((): void => undefined);
    this.#clock = input.clock ?? (() => Math.floor(Date.now() / 1_000));
  }

  async start(now: number): Promise<void> {
    await Promise.all([this.#store.initialize(), this.#custodyStore.all()]);
    await this.#custody.reconcile(now);
    const rootFilter = {
      kinds: [KIND_COORDINATION_ROOT],
      '#p': [this.#signer.pubkey],
    };
    this.#rootSubscription = this.#relay.subscribe([rootFilter], (event) => {
      const task = this.#ingestRoot(event, this.#clock()).catch(this.#onError);
      this.#rootQueue.push(task);
      void task.finally(() => {
        const index = this.#rootQueue.indexOf(task);
        if (index >= 0) void this.#rootQueue.splice(index, 1);
      });
    });
    const roots = await this.#relay.query([rootFilter]);
    const rootsReceivedAt = this.#clock();
    for (const root of roots) await this.#ingestRoot(root, rootsReceivedAt);
    await Promise.all(this.#rootQueue);
  }

  stop(): void {
    this.#rootSubscription?.close();
    for (const coordination of this.#coordinations.values()) {
      coordination.subscription.close();
    }
    this.#coordinations.clear();
  }

  async tick(now: number): Promise<void> {
    let firstError: Error | undefined;
    for (const id of this.#coordinations.keys()) {
      try {
        await this.#exclusive(id, () => this.#evaluate(id, now));
      } catch (error) {
        firstError ??=
          error instanceof Error
            ? error
            : new EscrowError(
                'storage_unavailable',
                'coordination evaluation failed'
              );
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  async createQuote(
    request: QuoteRequestBody,
    createdAt: number,
    caller: string
  ): Promise<SignedQuote> {
    const signed = createSignedQuote({
      request: {
        termsDigest: request.terms_digest,
        direction: request.direction,
        grossSats: request.gross_sats,
        payoutType: request.payout_type,
      },
      policy: this.#policy.quote,
      signer: this.#signer,
      createdAt,
      networkCostSats: this.#policy.quoteNetworkCostSats,
    });
    await this.#store.putQuote(signed, caller, createdAt);
    return signed;
  }

  async fundingInstructions(
    coordinationId: string,
    caller: string,
    now: number
  ) {
    const coordination = this.#requireCoordination(coordinationId);
    this.#requireCaller(coordination, caller, [
      this.#roles(coordination).bitcoinProvider,
    ]);
    const state = this.#requireAccepted(coordination, now);
    this.#requireLive(state, coordinationId);
    const locktime = await this.#store.getOrCreateFundingLocktime(
      coordinationId,
      Math.max(
        coordination.root.terms.deadlines.fiat_confirm_by +
          this.#policy.disputeWindowSeconds +
          this.#policy.releaseSafetyMarginSeconds,
        now + this.#policy.minLocktimeSeconds
      )
    );
    if (locktime === undefined) {
      throw new EscrowError(
        'storage_unavailable',
        'funding instructions could not be persisted',
        { swapId: coordinationId }
      );
    }
    return {
      coordination_id: coordinationId,
      mint_url: this.#policy.mintUrl,
      amount_sats: coordination.quote.grossSats,
      operator_pubkey: this.#signer.pubkey,
      refund_pubkey: this.#roles(coordination).bitcoinProvider,
      locktime,
    };
  }

  async submitFunding(input: {
    coordinationId: string;
    caller: string;
    token: string;
    now: number;
  }): Promise<SafeCoordinationStatus> {
    return this.#exclusive(input.coordinationId, async () => {
      const coordination = this.#requireCoordination(input.coordinationId);
      const roles = this.#roles(coordination);
      this.#requireCaller(coordination, input.caller, [roles.bitcoinProvider]);
      const state = this.#requireAccepted(coordination, input.now);
      this.#requireLive(state, input.coordinationId);
      const quote = coordination.quote;
      const instructedLocktime = await this.#store.getOrCreateFundingLocktime(
        input.coordinationId
      );
      if (instructedLocktime === undefined) {
        throw new EscrowError(
          'custody_conflict',
          'funding instructions have not been issued',
          { swapId: input.coordinationId }
        );
      }
      await this.#custody.hold({
        token: input.token,
        observedAt: input.now,
        expectation: {
          coordinationId: input.coordinationId,
          mintUrl: this.#policy.mintUrl,
          operatorPubkey: this.#signer.pubkey,
          providerPubkey: roles.bitcoinProvider,
          grossSats: quote.grossSats,
          networkCostSats: quote.networkCostSats,
          payoutType: quote.payoutType,
          fiatConfirmBy: coordination.root.terms.deadlines.fiat_confirm_by,
          disputeWindowSeconds: this.#policy.disputeWindowSeconds,
          releaseSafetyMarginSeconds: this.#policy.releaseSafetyMarginSeconds,
          minimumLocktime: instructedLocktime,
        },
      });
      await this.#evaluate(input.coordinationId, input.now);
      return this.#status(coordination, input.now);
    });
  }

  async putPayout(input: {
    coordinationId: string;
    caller: string;
    payout: PayoutTarget;
    now: number;
  }): Promise<void> {
    await this.#exclusive(input.coordinationId, async () => {
      const coordination = this.#requireCoordination(input.coordinationId);
      const roles = this.#roles(coordination);
      this.#requireCaller(coordination, input.caller, [roles.bitcoinRecipient]);
      const state = this.#requireAccepted(coordination, input.now);
      this.#requireLive(state, input.coordinationId);
      if (input.payout.type !== coordination.quote.payoutType) {
        throw new EscrowError(
          'custody_conflict',
          'payout type does not match the bound quote',
          { swapId: input.coordinationId }
        );
      }
      await this.#store.putPayout(input.coordinationId, input.payout);
      await this.#evaluate(input.coordinationId, input.now);
    });
  }

  async status(
    coordinationId: string,
    caller: string
  ): Promise<SafeCoordinationStatus> {
    const coordination = this.#requireCoordination(coordinationId);
    this.#requireCaller(coordination, caller, [
      ...coordination.root.roleOf.keys(),
    ]);
    return this.#status(coordination);
  }

  async refund(input: {
    coordinationId: string;
    caller: string;
    now: number;
  }): Promise<RefundPickup> {
    return this.#exclusive(input.coordinationId, async () => {
      const coordination = this.#requireCoordination(input.coordinationId);
      const provider = this.#roles(coordination).bitcoinProvider;
      this.#requireCaller(coordination, input.caller, [provider]);
      await this.#evaluate(input.coordinationId, input.now);
      let record = await this.#custodyStore.get(input.coordinationId);
      if (record?.status === 'refunded' && record.payoutToken !== undefined) {
        return {
          coordination_id: input.coordinationId,
          kind: 'authorized_refund',
          token: record.payoutToken,
        };
      }
      if (
        record?.status === 'held' &&
        input.now >= record.locktime &&
        record.overlay === 'expired_recovery_available'
      ) {
        record = await this.#custody.observeExpiry({
          coordinationId: input.coordinationId,
          now: input.now,
        });
        const state = this.#derive(coordination, input.now);
        if (
          record.overlay === 'expired_recovery_available' &&
          expiryRecoveryDeliveryAllowed(state)
        ) {
          return {
            coordination_id: input.coordinationId,
            kind: 'expired_recovery_material',
            token: record.token,
          };
        }
      }
      throw new EscrowError(
        'custody_conflict',
        'refund material is not available',
        { swapId: input.coordinationId }
      );
    });
  }

  async createContractQuote(
    request: unknown,
    createdAt: number,
    caller: string
  ): Promise<string> {
    let parsed: ContractQuoteRequest;
    try {
      parsed = parseQuoteRequest(request);
    } catch {
      throw new EscrowError('content_invalid', 'quote request is invalid');
    }
    const networks = this.#policy.networks ?? ESCROW_NETWORKS;
    if (!networks.includes(parsed.network)) {
      throw new EscrowError(
        'content_invalid',
        'quote network is not advertised'
      );
    }
    if (parsed.funding_capability !== FUNDING_CASHU_P2PK) {
      throw new EscrowError(
        'content_invalid',
        'funding capability is not advertised'
      );
    }
    if (
      parsed.payout_capability !== PAYOUT_CASHU_P2PK &&
      parsed.payout_capability !== PAYOUT_BOLT11
    ) {
      throw new EscrowError(
        'content_invalid',
        'payout capability is not advertised'
      );
    }
    const signed = createContractSignedQuote({
      request: parsed,
      policy: {
        ...this.#policy.quote,
        networks,
        networkFeeSats: this.#policy.quoteNetworkCostSats,
      },
      signer: this.#signer,
      createdAt,
    });
    await this.#store.putContractQuote(signed, caller, createdAt);
    return Buffer.from(signedQuoteBytes(signed)).toString('utf8');
  }

  async getContractQuoteEnvelope(digest: string, now: number): Promise<string> {
    if (!/^[0-9a-f]{64}$/.test(digest)) {
      throw new EscrowError('coordination_not_found', 'quote is unknown');
    }
    const stored = await this.#store.getContractQuote(`sha256:${digest}`);
    if (stored === undefined) {
      throw new EscrowError('coordination_not_found', 'quote is unknown');
    }
    if (now >= stored.quote.quote.expires_at) {
      throw new EscrowError('custody_conflict', 'quote is expired');
    }
    return stored.envelope;
  }

  async bindContract(input: {
    root: NostrEvent;
    descriptor: NostrEvent;
    caller: string;
    now: number;
  }): Promise<ContractCoordinationStatus> {
    if (this.#coordinations.has(input.root.id)) {
      const existing = this.#requireCoordination(input.root.id);
      this.#requireCaller(existing, input.caller, [
        ...existing.root.roleOf.keys(),
      ]);
      return this.#contractStatus(existing, input.now);
    }
    const validated = validateRoot({
      root: input.root,
      descriptor: input.descriptor,
      profile: swapV1,
    });
    if (!validated.ok) {
      throw new EscrowError(
        'content_invalid',
        'coordination root failed validation',
        { swapId: input.root.id }
      );
    }
    if (!validated.value.roleOf.has(input.caller.toLowerCase())) {
      throw new EscrowError(
        'request_forbidden',
        'caller is not bound by the coordination root',
        { swapId: input.root.id }
      );
    }
    await this.#relay.publish(input.descriptor);
    await this.#relay.publish(input.root);
    await this.#ingestRoot(input.root, input.now);
    if (!this.#coordinations.has(input.root.id)) {
      throw new EscrowError(
        'content_invalid',
        'coordination root could not be bound',
        { swapId: input.root.id }
      );
    }
    return this.contractStatus(input.root.id, input.caller, input.now);
  }

  async contractStatus(
    coordinationId: string,
    caller: string,
    now: number
  ): Promise<ContractCoordinationStatus> {
    const coordination = this.#requireCoordination(coordinationId);
    this.#requireCaller(coordination, caller, [
      ...coordination.root.roleOf.keys(),
    ]);
    return this.#contractStatus(coordination, now);
  }

  async submitContractAction(input: {
    coordinationId: string;
    caller: string;
    event: NostrEvent;
    now: number;
  }): Promise<ContractCoordinationStatus> {
    return this.#exclusive(input.coordinationId, async () => {
      const coordination = this.#requireCoordination(input.coordinationId);
      this.#requireCaller(coordination, input.caller, [
        ...coordination.root.roleOf.keys(),
      ]);
      if (coordination.actions.has(input.event.id)) {
        return this.#contractStatus(coordination, input.now);
      }
      if (input.event.kind !== KIND_COORDINATION_ACTION) {
        throw new EscrowError('content_invalid', 'action event is invalid', {
          swapId: input.coordinationId,
        });
      }
      let actionName: string | undefined;
      try {
        const parsed = JSON.parse(input.event.content) as { action?: unknown };
        actionName =
          typeof parsed.action === 'string' ? parsed.action : undefined;
      } catch {
        actionName = undefined;
      }
      if (
        actionName === 'core/secure' ||
        actionName === 'core/settle' ||
        actionName === 'core/refund'
      ) {
        throw new EscrowError(
          'request_forbidden',
          'escrow-only actions are published by the bound escrow',
          { swapId: input.coordinationId }
        );
      }
      const state = this.#derive(coordination, input.now);
      const appended = appendAction({
        root: coordination.root,
        state: chainState(state),
        event: input.event,
        profile: swapV1,
      });
      if (!appended.ok) {
        throw new EscrowError(
          appended.reason === 'unauthorized_signer'
            ? 'request_forbidden'
            : 'custody_conflict',
          'action was rejected',
          { swapId: input.coordinationId }
        );
      }
      await this.#relay.publish(input.event);
      await this.#rememberAction(coordination, input.event, input.now);
      await this.#evaluate(input.coordinationId, input.now);
      return this.#contractStatus(coordination, input.now);
    });
  }

  async putRefundTarget(input: {
    coordinationId: string;
    caller: string;
    refundTarget: RefundTarget;
    now: number;
  }): Promise<void> {
    await this.#exclusive(input.coordinationId, async () => {
      const coordination = this.#requireCoordination(input.coordinationId);
      const roles = this.#roles(coordination);
      this.#requireCaller(coordination, input.caller, [roles.bitcoinProvider]);
      this.#requireAccepted(coordination, input.now);
      if (coordination.quote.format !== 'contract') {
        throw new EscrowError(
          'custody_conflict',
          'refund target is only used by the contract API',
          { swapId: input.coordinationId }
        );
      }
      const locktime = await this.#store.getOrCreateFundingLocktime(
        input.coordinationId
      );
      if (locktime !== undefined) {
        const existing = await this.#store.getRefundTarget(
          input.coordinationId
        );
        if (
          existing !== undefined &&
          JSON.stringify(existing) === JSON.stringify(input.refundTarget)
        ) {
          return;
        }
        throw new EscrowError(
          'custody_conflict',
          'refund target must be set before funding instructions',
          { swapId: input.coordinationId }
        );
      }
      await this.#store.putRefundTarget(
        input.coordinationId,
        input.refundTarget
      );
    });
  }

  async contractFundingInstructions(
    coordinationId: string,
    caller: string,
    now: number
  ) {
    const coordination = this.#requireCoordination(coordinationId);
    this.#requireCaller(coordination, caller, [
      this.#roles(coordination).bitcoinProvider,
    ]);
    const state = this.#requireAccepted(coordination, now);
    this.#requireLive(state, coordinationId);
    if (coordination.quote.format !== 'contract') {
      throw new EscrowError(
        'custody_conflict',
        'contract funding instructions require a contract quote',
        { swapId: coordinationId }
      );
    }
    const refund = await this.#store.getRefundTarget(coordinationId);
    const refundPubkey = refund?.target.pubkey;
    if (refundPubkey === undefined || !isCashuPubkey(refundPubkey)) {
      throw new EscrowError(
        'custody_conflict',
        'refund target must be set before funding instructions',
        { swapId: coordinationId }
      );
    }
    const locktime = await this.#store.getOrCreateFundingLocktime(
      coordinationId,
      Math.max(
        coordination.root.terms.deadlines.fiat_confirm_by +
          this.#policy.disputeWindowSeconds +
          this.#policy.releaseSafetyMarginSeconds,
        now + this.#policy.minLocktimeSeconds
      )
    );
    if (locktime === undefined) {
      throw new EscrowError(
        'storage_unavailable',
        'funding instructions could not be persisted',
        { swapId: coordinationId }
      );
    }
    return {
      coordination_id: coordinationId,
      capability: FUNDING_CASHU_P2PK,
      expires_at: coordination.root.content.expires_at,
      amount: { value: String(coordination.quote.grossSats), unit: 'sat' },
      instruction: {
        mint_url: this.#policy.mintUrl,
        operator_pubkey: this.#signer.pubkey,
        refund_pubkey: refundPubkey.toLowerCase(),
        locktime,
      },
    };
  }

  async submitContractFunding(input: {
    coordinationId: string;
    caller: string;
    token: string;
    now: number;
  }): Promise<ContractCoordinationStatus> {
    return this.#exclusive(input.coordinationId, async () => {
      const coordination = this.#requireCoordination(input.coordinationId);
      const roles = this.#roles(coordination);
      this.#requireCaller(coordination, input.caller, [roles.bitcoinProvider]);
      const state = this.#requireAccepted(coordination, input.now);
      this.#requireLive(state, input.coordinationId);
      const refund = await this.#store.getRefundTarget(input.coordinationId);
      const refundPubkey = refund?.target.pubkey;
      if (refundPubkey === undefined || !isCashuPubkey(refundPubkey)) {
        throw new EscrowError(
          'custody_conflict',
          'refund target must be set before funding',
          { swapId: input.coordinationId }
        );
      }
      const instructedLocktime = await this.#store.getOrCreateFundingLocktime(
        input.coordinationId
      );
      if (instructedLocktime === undefined) {
        throw new EscrowError(
          'custody_conflict',
          'funding instructions have not been issued',
          { swapId: input.coordinationId }
        );
      }
      const quote = coordination.quote;
      await this.#custody.hold({
        token: input.token,
        observedAt: input.now,
        expectation: {
          coordinationId: input.coordinationId,
          mintUrl: this.#policy.mintUrl,
          operatorPubkey: this.#signer.pubkey,
          providerPubkey: xOnly(refundPubkey),
          grossSats: quote.grossSats,
          networkCostSats: quote.networkCostSats,
          payoutType: quote.payoutType,
          fiatConfirmBy: coordination.root.terms.deadlines.fiat_confirm_by,
          disputeWindowSeconds: this.#policy.disputeWindowSeconds,
          releaseSafetyMarginSeconds: this.#policy.releaseSafetyMarginSeconds,
          minimumLocktime: instructedLocktime,
        },
      });
      await this.#evaluate(input.coordinationId, input.now);
      return this.#contractStatus(coordination, input.now);
    });
  }

  async putContractPayout(input: {
    coordinationId: string;
    caller: string;
    capability: string;
    target: Record<string, unknown>;
    now: number;
  }): Promise<void> {
    const payout = contractPayoutTarget(input.capability, input.target);
    await this.putPayout({
      coordinationId: input.coordinationId,
      caller: input.caller,
      payout,
      now: input.now,
    });
  }

  async getRecovery(input: {
    coordinationId: string;
    caller: string;
    now: number;
  }): Promise<{
    coordination_id: string;
    kind: 'authorized_refund' | 'expiry_recovery';
    status: 'pending' | 'available' | 'delivered';
    capability?: string;
    material?: { token: string };
  }> {
    return this.#exclusive(input.coordinationId, async () => {
      const coordination = this.#requireCoordination(input.coordinationId);
      const provider = this.#roles(coordination).bitcoinProvider;
      this.#requireCaller(coordination, input.caller, [provider]);
      await this.#evaluate(input.coordinationId, input.now);
      const state = this.#derive(coordination, input.now);
      if (state.disputed || state.forked !== null) {
        throw new EscrowError(
          'custody_conflict',
          'recovery material is withheld while frozen',
          { swapId: input.coordinationId }
        );
      }
      let record = await this.#custodyStore.get(input.coordinationId);
      if (record?.status === 'refunded' && record.payoutToken !== undefined) {
        return {
          coordination_id: input.coordinationId,
          kind: 'authorized_refund',
          status: 'available',
          capability: FUNDING_CASHU_P2PK,
          material: { token: record.payoutToken },
        };
      }
      if (state.facts.refundAuthorized) {
        return {
          coordination_id: input.coordinationId,
          kind: 'authorized_refund',
          status: 'pending',
        };
      }
      if (
        record?.status === 'held' &&
        input.now >= record.locktime &&
        record.overlay === 'expired_recovery_available'
      ) {
        record = await this.#custody.observeExpiry({
          coordinationId: input.coordinationId,
          now: input.now,
        });
        if (
          record.overlay === 'expired_recovery_available' &&
          expiryRecoveryDeliveryAllowed(state)
        ) {
          return {
            coordination_id: input.coordinationId,
            kind: 'expiry_recovery',
            status: 'available',
            capability: FUNDING_CASHU_P2PK,
            material: { token: record.token },
          };
        }
      }
      throw new EscrowError(
        'custody_conflict',
        'recovery material is not available',
        { swapId: input.coordinationId }
      );
    });
  }

  async #loadBoundQuote(
    digest: string,
    root: ValidatedRoot<SwapTerms>,
    at: number
  ): Promise<BoundCoordinationQuote | undefined> {
    const legacy = await this.#store.getQuote(digest, root.proposer);
    if (
      legacy !== undefined &&
      quoteCommitment(legacy).digest === digest &&
      verifySignedQuote(legacy, this.#signer.pubkey, at) &&
      quoteMatchesRoot(legacy, root)
    ) {
      return bindLegacyQuote(legacy);
    }
    const contract = await this.#store.getContractQuote(digest);
    if (
      contract !== undefined &&
      contractQuoteCommitment(contract.quote).digest === digest &&
      verifyContractSignedQuote(contract.quote, this.#signer.pubkey, at) &&
      contractQuoteMatchesRoot(contract.quote, root)
    ) {
      return bindContractQuote(
        contract.quote,
        this.#policy.quote.refundFeeMode
      );
    }
    return undefined;
  }

  async #contractStatus(
    coordination: Coordination,
    now: number
  ): Promise<ContractCoordinationStatus> {
    const state = this.#derive(coordination, now);
    const record = await this.#custodyStore.get(coordination.root.id);
    const payout = await this.#store.getPayout(coordination.root.id);
    return {
      coordination_id: coordination.root.id,
      profile: coordination.root.content.profile,
      state: state.state,
      funding:
        record === undefined
          ? 'unfunded'
          : record.status === 'held' ||
              record.status === 'settled' ||
              record.status === 'refunded'
            ? 'secured'
            : 'pending',
      payout_set: payout !== undefined,
      terminal: state.terminal,
      forked: state.forked !== null,
      escrow_pubkey: this.#signer.pubkey,
    };
  }

  async #ingestRoot(event: NostrEvent, now: number): Promise<void> {
    if (this.#coordinations.has(event.id)) return;
    const pending = this.#rootLoads.get(event.id);
    if (pending !== undefined) {
      await pending;
      return;
    }
    const load = this.#loadRoot(event, now);
    this.#rootLoads.set(event.id, load);
    try {
      await load;
    } finally {
      this.#rootLoads.delete(event.id);
    }
  }

  async #loadRoot(event: NostrEvent, now: number): Promise<void> {
    const tags = parseRootTags(event.tags);
    if (!tags.ok) return;
    const descriptors = await this.#relay.query([
      { ids: [tags.value.descriptorEventId] },
    ]);
    const descriptor = descriptors.find(
      (candidate) => candidate.id === tags.value.descriptorEventId
    );
    if (descriptor === undefined) return;
    const validated = validateRoot({
      root: event,
      descriptor,
      profile: swapV1,
    });
    if (!validated.ok) return;
    if (
      validated.value.participants.get(ROLE_ESCROW)?.pubkey !==
      this.#signer.pubkey
    ) {
      return;
    }

    const commitment = validated.value.content.commitments?.quote;
    if (commitment === undefined) return;
    const quote = await this.#loadBoundQuote(
      commitment.digest,
      validated.value,
      event.created_at
    );
    if (quote === undefined) return;
    const bindingMode = await this.#store.getQuoteBindingMode(
      commitment.digest,
      event.id
    );
    const custodyEvidence = await this.#custodyStore.get(event.id);
    const migrationComplete =
      await this.#store.isEventObservationMigrationComplete(event.id);
    const migrateLegacyObservations =
      !migrationComplete &&
      (bindingMode === 'legacy' || custodyEvidence !== undefined);
    const rootObservedAt = await this.#store.observeEvent(
      event.id,
      migrateLegacyObservations ? event.created_at : now
    );
    const effectiveRootAt = Math.max(event.created_at, rootObservedAt);
    if (
      effectiveRootAt >= validated.value.descriptorExpiresAt ||
      effectiveRootAt >= quote.expiresAt
    ) {
      return;
    }
    if (
      bindingMode === 'none' &&
      !(await this.#store.bindQuote(commitment.digest, event.id))
    ) {
      return;
    }

    const persistedFork = await this.#store.getFork(event.id);
    const existing = await this.#relay.query([
      { kinds: [KIND_COORDINATION_ACTION], '#e': [event.id] },
    ]);
    const existingReceivedAt = this.#clock();
    const actions = new Map(
      [...(persistedFork?.actions ?? []), ...existing].map(
        (action) => [action.id, action] as const
      )
    );
    const actionObservedAt = new Map<string, number>();
    for (const action of actions.values()) {
      actionObservedAt.set(
        action.id,
        await this.#store.observeEvent(
          action.id,
          migrateLegacyObservations ? action.created_at : existingReceivedAt
        )
      );
    }
    const coordination: Coordination = {
      rootEvent: event,
      root: validated.value,
      quote,
      actions,
      actionObservedAt,
      subscription: { close: (): void => undefined },
    };
    this.#coordinations.set(event.id, coordination);
    coordination.subscription = this.#relay.subscribe(
      [{ kinds: [KIND_COORDINATION_ACTION], '#e': [event.id] }],
      (action) => {
        const observedAt = this.#clock();
        const current = this.#coordinations.get(event.id);
        if (current === undefined) return;
        current.actions.set(action.id, action);
        if (!current.actionObservedAt.has(action.id)) {
          current.actionObservedAt.set(action.id, observedAt);
        }
        void this.#exclusive(event.id, async () => {
          const firstSeen = await this.#store.observeEvent(
            action.id,
            observedAt
          );
          current.actionObservedAt.set(action.id, firstSeen);
          await this.#evaluate(event.id, observedAt);
        }).catch(this.#onError);
      }
    );
    const caughtUp = await this.#relay.query([
      { kinds: [KIND_COORDINATION_ACTION], '#e': [event.id] },
    ]);
    const caughtUpReceivedAt = this.#clock();
    for (const action of caughtUp) {
      await this.#rememberAction(
        coordination,
        action,
        migrateLegacyObservations ? action.created_at : caughtUpReceivedAt
      );
    }
    await this.#store.completeEventObservationMigration(event.id);
    await this.#exclusive(event.id, () =>
      this.#evaluate(event.id, caughtUpReceivedAt)
    );
  }

  async #evaluate(coordinationId: string, now: number): Promise<void> {
    const coordination = this.#requireCoordination(coordinationId);
    let state = this.#derive(coordination, now);
    let record = await this.#custodyStore.get(coordinationId);
    if (state.forked !== null) {
      const evidenceIds = new Set([
        ...state.applied.map((action) => action.id),
        ...state.forked.branches,
      ]);
      await this.#store.putFork({
        coordinationId,
        predecessor: state.forked.predecessor,
        branches: state.forked.branches,
        actions: [...coordination.actions.values()].filter((action) =>
          evidenceIds.has(action.id)
        ),
      });
    }
    const publicChainFrozen =
      state.terminal || state.disputed || state.forked !== null;

    if (record?.status === 'held' && now >= record.locktime) {
      record = await this.#custody.observeExpiry({ coordinationId, now });
      if (record.overlay === 'expired_recovery_available') {
        await this.#notifyParticipants(coordination, 'custody_expired', now);
        if (expiryRecoveryDeliveryAllowed(state)) {
          await this.#deliverExpiryRecovery(coordination, record.token, now);
        }
        state = this.#derive(coordination, now);
        if (
          !state.terminal &&
          !state.disputed &&
          state.forked === null &&
          state.facts.refundAuthorized
        ) {
          await this.#publishAction(coordination, 'core/refund', now);
        }
      }
      return;
    }
    if (publicChainFrozen) return;

    if (
      record?.status === 'held' &&
      state.facts.accepted &&
      !state.facts.secured
    ) {
      await this.#publishAction(coordination, 'core/secure', now);
      state = this.#derive(coordination, now);
    }
    if (state.terminal || record === undefined) return;

    if (record.status === 'refunded') {
      if (!state.facts.refundAuthorized || record.payoutToken === undefined) {
        return;
      }
      await this.#deliver(
        `refund:${coordinationId}`,
        this.#roles(coordination).bitcoinProvider,
        {
          version: 1,
          type: 'authorized_refund',
          coordination_id: coordinationId,
          token: record.payoutToken,
        }
      );
      await this.#publishAction(coordination, 'core/refund', now);
      return;
    }

    if (record.status === 'settled') {
      if (!state.facts.settlementAuthorized) return;
      await this.#deliver(
        `settlement:${coordinationId}`,
        this.#roles(coordination).bitcoinRecipient,
        {
          version: 1,
          type: 'settlement',
          coordination_id: coordinationId,
          ...(record.payoutToken === undefined
            ? {}
            : { token: record.payoutToken }),
          ...(record.overageToken === undefined
            ? {}
            : { overage_token: record.overageToken }),
        }
      );
      await this.#publishAction(coordination, 'core/settle', now);
      return;
    }

    if (state.facts.refundAuthorized) {
      record = await this.#custody.refundAuthorized({
        coordinationId,
        amounts: refundAmounts(record, coordination.quote),
        now,
      });
      if (record.payoutToken === undefined) {
        throw new EscrowError(
          'custody_invalid',
          'refund token is unavailable',
          {
            swapId: coordinationId,
          }
        );
      }
      await this.#deliver(
        `refund:${coordinationId}`,
        this.#roles(coordination).bitcoinProvider,
        {
          version: 1,
          type: 'authorized_refund',
          coordination_id: coordinationId,
          token: record.payoutToken,
        }
      );
      await this.#publishAction(coordination, 'core/refund', now);
      return;
    }

    if (!state.facts.settlementAuthorized) return;
    if (
      record.status === 'held' &&
      now > record.locktime - this.#policy.releaseSafetyMarginSeconds
    ) {
      await this.#custody.markSettlementUnfulfillable({ coordinationId, now });
      await this.#notifyParticipants(
        coordination,
        'settlement_unfulfillable',
        now,
        true
      );
      return;
    }
    const storedPayout = await this.#store.getPayout(coordinationId);
    if (storedPayout === undefined) return;
    const settled = await this.#custody.settle({
      coordinationId,
      payout: settlementPayout(storedPayout),
      amounts: boundAmounts(coordination.quote),
      now,
    });
    await this.#deliver(
      `settlement:${coordinationId}`,
      this.#roles(coordination).bitcoinRecipient,
      {
        version: 1,
        type: 'settlement',
        coordination_id: coordinationId,
        ...(settled.payoutToken === undefined
          ? {}
          : { token: settled.payoutToken }),
        ...(settled.overageToken === undefined
          ? {}
          : { overage_token: settled.overageToken }),
      }
    );
    await this.#publishAction(coordination, 'core/settle', now);
  }

  async #publishAction(
    coordination: Coordination,
    action: Extract<
      KernelAction,
      'core/secure' | 'core/settle' | 'core/refund'
    >,
    createdAt: number
  ): Promise<void> {
    const state = this.#derive(coordination, createdAt);
    const event = this.#signer.sign({
      kind: KIND_COORDINATION_ACTION,
      created_at: createdAt,
      tags: buildActionTags({
        rootId: coordination.root.id,
        prevId: state.tip,
        relay: this.#relay.relays[0] ?? '',
      }),
      content: buildEventContent(
        ActionContent,
        { version: 2, action },
        { label: 'coordination action', coordinationId: coordination.root.id }
      ),
    });
    const key = `action:${coordination.root.id}:${action.replace('/', '_')}:${state.tip}`;
    const staged = await this.#store.stageOutbox(key, event);
    const observedAt = await this.#store.observeEvent(
      staged.event.id,
      createdAt
    );
    const publicationState = this.#derive(coordination, createdAt);
    const permitted = appendAction({
      root: coordination.root,
      state: chainState(publicationState),
      event: staged.event,
      profile: swapV1,
    });
    if (!permitted.ok) {
      throw new EscrowError(
        'event_invalid',
        'operator action is not authorized by the derived chain',
        { swapId: coordination.root.id }
      );
    }
    await this.#relay.publish(staged.event);
    await this.#store.markOutboxPublished(key);
    coordination.actions.set(staged.event.id, staged.event);
    coordination.actionObservedAt.set(staged.event.id, observedAt);
  }

  async #rememberAction(
    coordination: Coordination,
    action: NostrEvent,
    observedAt: number
  ): Promise<void> {
    const firstSeen = await this.#store.observeEvent(action.id, observedAt);
    coordination.actions.set(action.id, action);
    coordination.actionObservedAt.set(action.id, firstSeen);
  }

  async #deliver(
    key: string,
    recipient: string,
    payload: unknown
  ): Promise<void> {
    const staged = await this.#store.stageOutbox(
      key,
      wrapPrivateMessage(this.#signer, recipient, payload)
    );
    if (staged.published) return;
    await this.#relay.publish(staged.event);
    await this.#store.markOutboxPublished(key);
  }

  async #deliverExpiryRecovery(
    coordination: Coordination,
    token: string,
    at: number
  ): Promise<void> {
    const key = `expiry:${coordination.root.id}`;
    const staged = await this.#store.stageOutbox(
      key,
      wrapPrivateMessage(
        this.#signer,
        this.#roles(coordination).bitcoinProvider,
        {
          version: 1,
          type: 'expired_recovery_material',
          coordination_id: coordination.root.id,
          token,
        }
      )
    );
    if (staged.published) return;
    if (!expiryRecoveryDeliveryAllowed(this.#derive(coordination, at))) return;
    await this.#relay.publish(staged.event);
    await this.#store.markOutboxPublished(key);
  }

  async #notifyParticipants(
    coordination: Coordination,
    type: string,
    observedAt: number,
    includeResolver = false
  ): Promise<void> {
    const recipients = [
      coordination.root.participants.get(ROLE_AGENT)?.pubkey,
      coordination.root.participants.get(ROLE_CUSTOMER)?.pubkey,
      ...(includeResolver
        ? [coordination.root.participants.get('core/resolver')?.pubkey]
        : []),
    ].filter((value): value is string => value !== undefined);
    for (const recipient of new Set(recipients)) {
      await this.#deliver(
        `${type}:${coordination.root.id}:${recipient}`,
        recipient,
        {
          version: 1,
          type,
          coordination_id: coordination.root.id,
          observed_at: observedAt,
        }
      );
    }
  }

  async #status(
    coordination: Coordination,
    at = this.#clock()
  ): Promise<SafeCoordinationStatus> {
    const record = await this.#custodyStore.get(coordination.root.id);
    const state = this.#derive(coordination, at);
    return {
      coordination_id: coordination.root.id,
      public_state: state.state,
      custody_overlay: record?.overlay ?? null,
      fork:
        state.forked === null
          ? null
          : {
              predecessor: state.forked.predecessor,
              branches: state.forked.branches,
            },
    };
  }

  #derive(
    coordination: Coordination,
    at = this.#clock()
  ): DerivedState<SwapFacts> {
    return deriveState({
      root: coordination.root,
      actions: [...coordination.actions.values()].filter(
        (action) => action.created_at <= at
      ),
      profile: swapV1,
      observedAt: coordination.actionObservedAt,
    });
  }

  #requireAccepted(
    coordination: Coordination,
    at: number
  ): DerivedState<SwapFacts> {
    const state = this.#derive(coordination, at);
    const accepted = state.applied.find(
      (applied) => applied.action === 'core/accept'
    );
    if (
      !state.facts.accepted ||
      accepted === undefined ||
      accepted.at >= coordination.quote.expiresAt
    ) {
      throw new EscrowError(
        'custody_conflict',
        'coordination is not accepted under the bound quote',
        { swapId: coordination.root.id }
      );
    }
    return state;
  }

  #requireLive(state: DerivedState<SwapFacts>, coordinationId: string): void {
    if (state.terminal || state.disputed || state.forked !== null) {
      throw new EscrowError(
        'custody_conflict',
        'coordination is frozen or terminal',
        { swapId: coordinationId }
      );
    }
  }

  #requireCoordination(coordinationId: string): Coordination {
    const coordination = this.#coordinations.get(coordinationId);
    if (coordination === undefined) {
      throw new EscrowError(
        'coordination_not_found',
        'coordination was not found',
        { swapId: coordinationId }
      );
    }
    return coordination;
  }

  #requireCaller(
    coordination: Coordination,
    caller: string,
    allowed: readonly string[]
  ): void {
    if (!allowed.includes(caller.toLowerCase())) {
      throw new EscrowError(
        'request_forbidden',
        'request signer is not authorized for this coordination',
        { swapId: coordination.root.id }
      );
    }
  }

  #roles(coordination: Coordination) {
    return deriveRoles(
      coordination.root.terms.direction,
      coordination.root.participants.get(ROLE_AGENT)?.pubkey ?? '',
      coordination.root.participants.get(ROLE_CUSTOMER)?.pubkey ?? ''
    );
  }

  async #exclusive<T>(
    coordinationId: string,
    action: () => Promise<T>
  ): Promise<T> {
    const previous = this.#queues.get(coordinationId) ?? Promise.resolve();
    let release = (): void => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.#queues.set(coordinationId, tail);
    await previous;
    try {
      return await action();
    } finally {
      release();
      if (this.#queues.get(coordinationId) === tail) {
        this.#queues.delete(coordinationId);
      }
    }
  }
}

function quoteMatchesRoot(
  signed: SignedQuote,
  root: ValidatedRoot<SwapTerms>
): boolean {
  const quote = signed.quote;
  const committedTerms = root.content.commitments?.private_terms?.digest;
  return (
    quote.profile === root.content.profile &&
    quote.direction === root.terms.direction &&
    quote.gross_sats === Number(root.terms.bitcoin.amount) &&
    quote.terms_digest === committedTerms
  );
}

function contractQuoteMatchesRoot(
  signed: ContractSignedQuote,
  root: ValidatedRoot<SwapTerms>
): boolean {
  const quote = signed.quote;
  const committedTerms = root.content.commitments?.private_terms?.digest;
  return (
    quote.profile === root.content.profile &&
    quote.direction === root.terms.direction &&
    Number(quote.gross.value) === Number(root.terms.bitcoin.amount) &&
    quote.terms_digest === committedTerms &&
    quote.network === root.terms.bitcoin.network
  );
}

function bindLegacyQuote(signed: SignedQuote): BoundCoordinationQuote {
  const quote = signed.quote;
  return {
    format: 'legacy',
    expiresAt: quote.expires_at,
    grossSats: quote.gross_sats,
    operatorFeeSats: quote.operator_fee_sats,
    networkCostSats: quote.network_cost_sats,
    payoutSats:
      quote.payout_type === 'cashu_p2pk'
        ? quote.payout_sats
        : quote.payout_min_sats,
    payoutType: quote.payout_type,
    refundFeeMode: quote.refund_fee_mode,
    fundingCapability: null,
    payoutCapability: null,
  };
}

function bindContractQuote(
  signed: ContractSignedQuote,
  refundFeeMode: 'network_only' | 'full'
): BoundCoordinationQuote {
  const quote = signed.quote;
  return {
    format: 'contract',
    expiresAt: quote.expires_at,
    grossSats: Number(quote.gross.value),
    operatorFeeSats: Number(quote.operator_fee.value),
    networkCostSats: Number(quote.network_fee.value),
    payoutSats: Number(quote.payout.value),
    payoutType:
      quote.payout_capability === PAYOUT_BOLT11 ? 'bolt11' : 'cashu_p2pk',
    refundFeeMode,
    fundingCapability: quote.funding_capability,
    payoutCapability: quote.payout_capability,
  };
}

function expiryRecoveryDeliveryAllowed(
  state: DerivedState<SwapFacts>
): boolean {
  if (state.disputed || state.forked !== null) return false;
  if (!state.terminal) return true;
  return state.facts.refunded && state.facts.refundAuthorized;
}

function boundAmounts(quote: BoundCoordinationQuote): BoundAmounts {
  return {
    grossSats: quote.grossSats,
    operatorFeeSats: quote.operatorFeeSats,
    networkCostSats: quote.networkCostSats,
    payoutSats: quote.payoutSats,
  };
}

function refundAmounts(
  record: CustodyRecord,
  quote: BoundCoordinationQuote
): BoundAmounts {
  const operatorFee =
    quote.refundFeeMode === 'full' ? quote.operatorFeeSats : 0;
  return {
    grossSats: record.grossSats,
    operatorFeeSats: operatorFee,
    networkCostSats: record.inputFeeSats,
    payoutSats: record.grossSats - operatorFee - record.inputFeeSats,
  };
}

function settlementPayout(target: PayoutTarget): SettlementPayout {
  return target.type === 'cashu_p2pk'
    ? { type: target.type, recipientPubkey: target.pubkey }
    : { type: target.type, invoice: target.invoice };
}

function contractPayoutTarget(
  capability: string,
  target: Record<string, unknown>
): PayoutTarget {
  if (capability === PAYOUT_CASHU_P2PK) {
    const pubkey = target.pubkey;
    if (typeof pubkey !== 'string' || !isCashuPubkey(pubkey)) {
      throw new EscrowError('content_invalid', 'payout target is invalid');
    }
    return { type: 'cashu_p2pk', pubkey: xOnly(pubkey) };
  }
  if (capability === PAYOUT_BOLT11) {
    const invoice = target.invoice;
    if (typeof invoice !== 'string' || invoice.length === 0) {
      throw new EscrowError('content_invalid', 'payout target is invalid');
    }
    return { type: 'bolt11', invoice };
  }
  throw new EscrowError(
    'content_invalid',
    'payout capability is not advertised'
  );
}

function chainState(state: DerivedState<SwapFacts>) {
  return {
    forked: state.forked,
    tip: state.tip,
    facts: state.facts,
    applied: state.applied,
  };
}
