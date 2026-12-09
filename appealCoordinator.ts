// Copyright © 2026 baocommunity — licenced under AGPL-3.0 (see LICENSE.txt).

/**
 * FrostAppealCoordinator — Just-in-time FROST threshold oracle appeal layer.
 *
 * Runs the JIT appeal protocol for disputed markets:
 *   1. Listen for Kind 38025 disputes tagged `appeal_type: frost`.
 *   2. Collect Kind 39001 juror candidacies during the opt-in window.
 *   3. Publish Kind 39002 selection event.
 *   4. Run DKG (Pedersen adapter by default; swappable adapter).
 *   5. Collect Kind 39004 commit/reveal votes.
 *   6. Run FROST signing round (Kinds 39005/39006).
 *   7. Publish Kind 39007 attestation.
 *
 * This is a single-process, event-driven coordinator intended for demo and
 * integration tests. Production jurors run independent nodes.
 *
 * Transport is host-injected: pass a `relayPool` (a nostr-tools
 * `SimplePool`-compatible object) plus `relayUrls` to publish/fetch events.
 * With no `relayPool` (or empty `relayUrls`) the coordinator still runs the
 * full ceremony in-process — events are signed but not broadcast.
 */

import { AppealError } from './errors';
import type { Event as NostrEvent, Filter } from 'nostr-tools';
import { verifyEventFresh } from './eventVerify.js';
import {
  buildDisputeEvent,
  buildJurorCandidacyEvent,
  buildSelectionEvent,
  buildVoteCommitEvent,
  buildVoteRevealEvent,
  buildFrostCommitEvent,
  buildFrostRevealEvent,
  buildDisputeAttestationEvent,
  validateSelectionEvent,
  parseJurorCandidacyEvent,
  parseVoteCommitEvent,
  parseVoteRevealEvent,
} from './events';
import { selectJuryWithBackups, deriveSelectionSeed } from './selection';
import { generateFrostKeys, type KeygenResult, type KeygenParams } from './dkg';
import { createCommitments, createRevealsAndPartialSigs, aggregateAttestation, createDefaultNonceGuard } from './signing';
import { hashCommit, tallyVotes, deriveSimulatedRevealEventId } from './dispute';
import { hashDisputeVerdict } from './courtVoteMachine';
import { verifyBond, type BondVerifier } from './bondVerification';
import { verifyBondOwnershipForScript } from './escrow';
import { buildAttestationMessage } from './crypto';
import { verifyRawSignature } from './validator';
import { bytesToHex } from '@noble/hashes/utils.js';
import { computePhaseBounds, getActivePhase, TEST_APPEAL_TIMINGS, DEFAULT_APPEAL_TIMINGS } from './appealTiming';
import type { AppealPhase, AppealTimings, DkgRecord, DisputeCase, FrostAttestation, JurorProfile, SelectedJuror, StakeCommitment } from './types';

/**
 * Coordinator deployment environment: `test` (short timings, vote
 * simulation allowed), `demo`, or `prod` (bond verification and full
 * signature checking enforced).
 */
export type FrostEnvironment = 'test' | 'demo' | 'prod';

/**
 * Lifecycle phase of one appeal: `pending` → `opt_in` → `selection` →
 * `dkg` → `vote_commit` → `vote_reveal` → `signing` →
 * `attestation_published` → terminal `settled` / `refund`.
 */
export type FrostAppealPhase =
  | 'pending'
  | 'opt_in'
  | 'selection'
  | 'dkg'
  | 'vote_commit'
  | 'vote_reveal'
  | 'signing'
  | 'attestation_published'
  | 'settled'
  | 'refund';

/**
 * Full in-memory state of one appeal: dispute case, phase, candidacies,
 * selected jury, DKG record, vote ledger, signing artifacts, and settlement
 * bookkeeping. Mutable by design (single-process coordinator); snapshots
 * are the host's responsibility.
 */
export interface FrostAppealState {
  readonly disputeId: string;
  readonly marketId: string;
  readonly disputeCase: DisputeCase;
  readonly resolutionTimestamp: number;
  phase: FrostAppealPhase;
  candidacies: Map<string, JurorProfile>;
  selectedJurors?: SelectedJuror[];
  backupJurors?: SelectedJuror[];
  dkgRecord?: DkgRecord;
  shares?: { idx: number; seckey: string }[];
  /**
   * Signed Kind 39004 commits from selected jurors. The simulation path also
   * fills `outcome`/`salt` directly; the real path stores only the commit
   * hash plus the signed event binding.
   */
  voteCommits: Map<number, {
    outcome: string;
    salt: string;
    commitHash?: string;
    eventId?: string;
    pubkey?: string;
  }>;
  /** Signed Kind 39014 reveals from selected jurors (real path) or the
   *  simulated copy of the commit (test-only). */
  voteReveals: Map<number, { outcome: string; salt: string; eventId?: string; pubkey?: string }>;
  /**
   * v2 pseudonymous ballots: real juror pubkey → registered round pubkey,
   * supplied by the host. Never published; used only to authorise a ballot and
   * map it back to the roster slot for the tally.
   */
  roundKeyByJuror?: Map<string, string>;
  /** v2 reverse map: round pubkey → real juror pubkey. */
  roundKeyByRound?: Map<string, string>;
  /**
   * The tally winner (the Court's verdict) — the ONLY outcome the signing
   * round may attest. The challenger's `proposedOutcome` is a claim, not a
   * decision; signing it instead of the verdict would let the court attest
   * an outcome that lost the vote.
   */
  verdictOutcome?: string;
  /**
   * Dispute verdict commitment bound into the signed attestation message
   * (kind 39007). Computed at tally time and frozen before signing.
   */
  verdictHash?: string;
  /** Supporting reveal event ids of the attested verdict. */
  verdictSupportingEventIds?: readonly string[];
  attestation?: FrostAttestation;
  /** Number of selection attempts made for this appeal (initial selection = 1). */
  selectionAttempts: number;
  /** Pubkeys that have been selected before and must be excluded from reselection. */
  excludedSelectedPubkeys: string[];
  /** Unix seconds after which reselection is no longer allowed. */
  reselectionDeadline: number;
}

/**
 * Host-injected event signer: finalizes an event template into a signed
 * Nostr event (NIP-07, NIP-46 bunker, or a local key).
 */
export type NostrEventSigner = (event: {
  kind: number;
  tags: string[][];
  content: string;
  created_at: number;
}) => Promise<NostrEvent>;

/**
 * Host-injected relay transport (a nostr-tools `SimplePool` satisfies this).
 * The package never opens sockets of its own.
 */
export interface FrostRelayPool {
  /** nostr-tools `SimplePool.publish` semantics: one promise per relay. */
  publish(relayUrls: string[], event: NostrEvent): Array<Promise<unknown>>;
  querySync(relayUrls: string[], filter: Filter): Promise<NostrEvent[]>;
}

/**
 * Construction options for the appeal coordinator. Transport (relayPool +
 * relayUrls), signer injection, timings, DKG adapter, eligibility floors,
 * and the bond-verification wiring are all host policy; the coordinator
 * never opens sockets or holds keys itself.
 */
export interface FrostAppealCoordinatorConfig {
  readonly relayUrls: string[];
  /** Host-injected relay transport. Without it the ceremony runs in-process
   *  only: events are signed but never published or fetched. */
  readonly relayPool?: FrostRelayPool;
  readonly environment: FrostEnvironment;
  readonly signer?: NostrEventSigner;
  readonly baoCourtSigner?: (event: { kind: number; tags: string[][]; content: string; created_at: number }) => Promise<NostrEvent>;
  readonly remoteSigner?: { signEvent(event: { kind: number; tags: string[][]; content: string; created_at: number }): Promise<NostrEvent> };
  readonly pollIntervalMs?: number;
  readonly timings?: AppealTimings;
  readonly dkgAdapter?: { readonly run: (params: KeygenParams) => KeygenResult };
  readonly jurySize?: number;
  readonly backupCount?: number;
  readonly minStakeSats?: number;
  /** Optional UTXO verifier used to confirm on-chain bond funding. */
  readonly bondVerifier?: BondVerifier;
  /**
   * Court-derived scriptPubKey the claimed bond UTXO must pay (derived from
   * the configured escrow address). REQUIRED whenever a bondVerifier is wired
   * or environment is 'prod': without it the only available expectation is the
   * candidate's own claim, which makes bond verification circular.
   */
  readonly expectedStakeScriptPubKey?: string;
  /**
   * Require each candidacy to prove control of the bond output's key via a
   * signed challenge (txid/vout/dispute/candidate bound). Defaults to true;
   * set false only for legacy fixtures that predate the proof.
   */
  readonly requireBondOwnership?: boolean;
  /**
   * Optional 32-byte hex block hash used as the jury-selection seed input.
   * Defaults to a CSPRNG draw; deployments with a real confirmed block hash
   * (see AppealTimings.seedBlockConfirmations) should supply it so the
   * published selection event is attributable to a public block.
   */
  readonly selectionBlockHash?: string;
  /** Async check that a stake commitment is valid for this market. */
  readonly verifyStakeCommitment?: (commitment: StakeCommitment) => Promise<boolean>;
  /**
   * TEST-ONLY: fabricate commit/reveal votes from the challenger's
   * proposedOutcome so the in-process ceremony can run without juror nodes.
   * Defaults to `environment === 'test'`. Demo/prod MUST leave this false
   * (or rely on the environment default) so only signed Kind 39004/39014
   * events from the selected roster are tallied.
   */
  readonly simulateVotes?: boolean;
  /**
   * Explicit allow-list of x-only group pubkeys that may settle an appeal for
   * which this coordinator holds no local DKG record (e.g. empaneled keys
   * from an external ceremony). Without a local `dkgRecord` and without a
   * matching allow-list entry, settlement fails closed.
   */
  readonly empaneledGroupKeys?: readonly string[];
  /**
   * v2 ballots: resolve the selected roster's registered round pubkeys as
   * `realJurorPubkey → roundPubkey`. Host-injected and NEVER published; the
   * coordinator uses it only to authorise a vote author and map it back to a
   * roster slot. Absent/empty means v1-only (real-key votes still tally).
   */
  readonly resolveJurorRoundKeys?: (params: {
    disputeId: string;
    round: number;
    selected: readonly SelectedJuror[];
  }) => Promise<ReadonlyMap<string, string> | null>;
}

/**
 * Notification emitted on coordinator lifecycle transitions (phase change,
 * settlement, refund), for host UI/logging hooks.
 */
export interface FrostAppealCoordinatorEvent {
  readonly type: string;
  readonly disputeId: string;
  readonly marketId: string;
  readonly phase: FrostAppealPhase;
  readonly data: Record<string, unknown>;
  readonly timestamp: number;
}

/**
 * The coordinator handle: polling lifecycle, appeal registry, event
 * subscription, and settlement from a validated attestation.
 */
export interface FrostAppealCoordinator {
  start(): void;
  stop(): void;
  tick(): Promise<void>;
  getActiveAppeals(): FrostAppealState[];
  onEvent(callback: (event: FrostAppealCoordinatorEvent) => void): () => void;
  addAppeal(appeal: FrostAppealState): void;
  /**
   * Settle an appeal from a validated Kind 39007 attestation. Any watcher or
   * facilitator can call this once the threshold signature is public, removing
   * the need for a single trusted coordinator to drive the lifecycle.
   */
  settleAppeal(disputeId: string, attestation: FrostAttestation): boolean;
}

const KIND_DISPUTE = 38025;
const KIND_JUROR_CANDIDACY = 39001;
const KIND_SELECTION = 39002;
const KIND_DKG_COMMITMENT = 38031;
const KIND_VOTE = 39004;
const KIND_VOTE_REVEAL = 39014;
const KIND_FROST_COMMIT = 39005;
const KIND_FROST_REVEAL = 39006;
const KIND_ATTESTATION = 39007;

/**
 * Create the single-process appeal coordinator that runs the full JIT
 * ceremony (paper §5): listen for disputes, collect candidacies, publish
 * the selection, run DKG, tally commit/reveal votes, run FROST signing,
 * publish the attestation.
 *
 * Transport and signing are host-injected; without a relayPool the ceremony
 * runs in-process (events signed but never broadcast). Vote simulation is
 * test-environment-only and can never fabricate a prod verdict.
 *
 * Failure modes: {@link AppealError} (code `APPEAL_STATE` and friends) on
 * illegal lifecycle operations; bond/settlement failures fail closed — a
 * settlement without a locally stored DKG record and a matching
 * empaneled-key allow-list entry is rejected.
 *
 * @example
 * ```ts
 * const coord = createFrostAppealCoordinator({
 *   relayUrls: ['wss://relay.example'],
 *   relayPool: new SimplePool(),
 *   environment: 'prod',
 *   signer: nip07Signer,
 * });
 * coord.start();
 * ```
 */
export function createFrostAppealCoordinator(
  config: FrostAppealCoordinatorConfig,
): FrostAppealCoordinator {
  const appeals = new Map<string, FrostAppealState>();
  const listeners = new Set<(event: FrostAppealCoordinatorEvent) => void>();
  let intervalId: ReturnType<typeof setInterval> | null = null;
  let polling = false;
  const pollMs = config.pollIntervalMs ?? 5000;
  const timings = config.timings ?? (config.environment === 'test' ? TEST_APPEAL_TIMINGS : DEFAULT_APPEAL_TIMINGS);
  const dkgAdapter = config.dkgAdapter;
  const jurySize = config.jurySize ?? 5;
  const backupCount = config.backupCount ?? 2;
  const minStakeSats = config.minStakeSats ?? 10_000;
  // The in-process vote simulation is a TEST-ONLY fixture: the coordinator
  // must never sign a verdict it did not collect as signed commits/reveals
  // from the selected roster.
  const simulateVotes = config.simulateVotes ?? config.environment === 'test';
  const empaneledGroupKeys = config.empaneledGroupKeys ?? [];
  // Ownership is required by default: with a bond verifier wired, an unproven
  // script match only shows SOMEONE paid the court script. Legacy test
  // fixtures can opt out explicitly.
  const requireBondOwnership = config.requireBondOwnership ?? true;
  async function defaultVerifyStakeCommitment(
    commitment: StakeCommitment,
    context: { disputeId: string; jurorPubkey: string },
  ): Promise<{ ok: boolean; verifiedAmountSats: number | null }> {
    if (commitment.amountSats < minStakeSats || commitment.bondAddress.length === 0) {
      return { ok: false, verifiedAmountSats: null };
    }
    const hasEvidence = Boolean(commitment.scriptPubKey && commitment.bondTxid && commitment.bondVout !== undefined);
    if (!hasEvidence) {
      // Fail closed where a bond can actually be verified: an assertion of
      // on-chain funding without evidence must not admit a juror when a bond
      // verifier is wired (or in prod). Demo/test without a verifier has no
      // on-chain claim to assert, so it stays permissive — but never prod.
      if (config.bondVerifier || config.environment === 'prod') return { ok: false, verifiedAmountSats: null };
      return { ok: true, verifiedAmountSats: null };
    }
    if (!config.bondVerifier) return { ok: false, verifiedAmountSats: null };
    // The destination binding MUST be court-derived. Previously the
    // candidate's own claimed scriptPubKey was passed as the expectation,
    // which only ever confirmed the candidate's assertion (circular).
    const expectedScript = config.expectedStakeScriptPubKey;
    if (!expectedScript) return { ok: false, verifiedAmountSats: null };
    const result = await verifyBond({
      commitment,
      expectedScriptPubKey: expectedScript,
      minAmountSats: minStakeSats,
      verifier: config.bondVerifier,
    });
    if (!result.valid) return { ok: false, verifiedAmountSats: null };
    // A script match alone does not prove the candidate CONTROLS the output:
    // without this, a candidate can name any UTXO that happens to pay the
    // court script. The challenge binds txid/vout/dispute/candidate and the
    // signature must come from the key the script pays.
    if (requireBondOwnership) {
      const proof = commitment.ownershipProof;
      if (!proof) return { ok: false, verifiedAmountSats: null };
      const ownership = verifyBondOwnershipForScript(
        expectedScript,
        {
          bondTxid: commitment.bondTxid!,
          bondVout: commitment.bondVout!,
          disputeId: context.disputeId,
          jurorPubkey: context.jurorPubkey,
        },
        proof,
      );
      if (!ownership.valid) return { ok: false, verifiedAmountSats: null };
    }
    return { ok: true, verifiedAmountSats: result.utxo?.amountSats ?? null };
  }

  function emit(
    type: string,
    appeal: FrostAppealState,
    data: Record<string, unknown> = {},
  ): void {
    const event: FrostAppealCoordinatorEvent = {
      type,
      disputeId: appeal.disputeId,
      marketId: appeal.marketId,
      phase: appeal.phase,
      data,
      timestamp: Date.now(),
    };
    for (const cb of listeners) {
      try { cb(event); } catch { /* listener error — don't crash */ }
    }
  }

  async function getSignerFn(): Promise<NostrEventSigner> {
    if (config.signer) return config.signer;
    const nip07 = (globalThis as { nostr?: { signEvent(e: { kind: number; tags: string[][]; content: string; created_at: number }): Promise<NostrEvent> } }).nostr;
    if (nip07?.signEvent) {
      return async (e) => nip07.signEvent(e);
    }
    throw new AppealError('APPEAL_STATE', 'No signer available');
  }

  async function publishEvent(template: { kind: number; tags: string[][]; content: string }): Promise<NostrEvent> {
    const unsigned = { ...template, created_at: Math.floor(Date.now() / 1000) };
    let signed: NostrEvent;

    if (config.remoteSigner) {
      signed = await config.remoteSigner.signEvent(unsigned);
    } else if (config.baoCourtSigner) {
      signed = await config.baoCourtSigner(unsigned);
    } else {
      const sign = await getSignerFn();
      signed = await sign(unsigned);
    }

    if (config.relayUrls.length === 0 || !config.relayPool) {
      if (config.relayUrls.length > 0 && !config.relayPool) {
        console.warn('[FrostAppealCoordinator] relayUrls set but no relayPool injected — event signed, not published:', signed.id);
      }
      return signed;
    }

    const results = await Promise.allSettled(config.relayPool.publish(config.relayUrls, signed));
    const published = results.some((r) => r.status === 'fulfilled');
    if (!published) {
      console.warn('[FrostAppealCoordinator] No relay acknowledged event:', signed.id);
    }
    return signed;
  }

  /**
   * Map a vote author to its selected roster slot.
   *  - v1: the event carries `juror idx` and the author is the real key.
   *  - v2: no idx; the author is the registered round key, mapped by the host.
   */
  function resolveVoteSlot(
    appeal: FrostAppealState,
    parsed: { jurorIdx?: number; pubkey: string },
  ): SelectedJuror | undefined {
    const selected = appeal.selectedJurors;
    if (!selected) return undefined;
    if (parsed.jurorIdx !== undefined) {
      const juror = selected.find((j) => j.idx === parsed.jurorIdx);
      return juror && juror.nostrPubkey === parsed.pubkey ? juror : undefined;
    }
    const real = appeal.roundKeyByRound?.get(parsed.pubkey);
    if (!real) return undefined;
    return selected.find((j) => j.nostrPubkey === real);
  }

  async function fetchRelayEvents(kinds: number[], filters: Partial<Filter> = {}): Promise<NostrEvent[]> {
    if (config.relayUrls.length === 0 || !config.relayPool) {
      return [];
    }
    // strfry indexes single-letter tags. A `#appeal_type` / `#dispute` filter
    // returns ZERO even when matching events exist (measured live 2026-12-07:
    // kind-only = 1, `#appeal_type` = 0). Strip multi-letter tag filters and
    // apply them client-side; never silently return an empty set.
    const serverFilters: Record<string, unknown> = { ...filters };
    const clientPredicates: Array<(event: NostrEvent) => boolean> = [];
    for (const [key, value] of Object.entries(filters)) {
      if (key.startsWith('#') && key.length > 2 && Array.isArray(value)) {
        delete serverFilters[key];
        const tagName = key.slice(1);
        const accepted = value.map((v) => String(v));
        clientPredicates.push((event) =>
          event.tags.some((tag) => tag[0] === tagName && accepted.includes(tag[1] ?? '')),
        );
      }
    }
    const filter = { kinds, limit: 200, ...serverFilters } as Filter;
    try {
      const events = await config.relayPool.querySync(config.relayUrls, filter) as unknown as NostrEvent[];
      return clientPredicates.length === 0
        ? events
        : events.filter((event) => clientPredicates.every((match) => match(event)));
    } catch (err) {
      console.warn('[FrostAppealCoordinator] Relay fetch error:', err);
      return [];
    }
  }

  function computeReselectionDeadline(appeal: FrostAppealState): number {
    return appeal.resolutionTimestamp
      + timings.disputeWindowSeconds
      + timings.optInWindowSeconds
      + timings.reselectionWindowSeconds;
  }

  function releaseBackupStakes(appeal: FrostAppealState): void {
    const backupPubkeys = (appeal.backupJurors ?? []).map((j) => j.nostrPubkey);
    if (backupPubkeys.length > 0) {
      emit('backup_stakes_released', appeal, { backupPubkeys });
    }
  }

  function moveToRefund(appeal: FrostAppealState, reason: string, error: string): void {
    releaseBackupStakes(appeal);
    appeal.phase = 'refund';
    emit('reselection_exhausted', appeal, { reason, error });
  }

  function maybeReselect(appeal: FrostAppealState, failureType: string, error: Error): void {
    const now = Math.floor(Date.now() / 1000);
    if (now < appeal.reselectionDeadline) {
      for (const j of appeal.selectedJurors ?? []) {
        appeal.excludedSelectedPubkeys.push(j.nostrPubkey);
      }
      appeal.selectionAttempts += 1;
      appeal.selectedJurors = undefined;
      // Keep backupJurors — they are the pool for reselection and are released
      // only when the appeal terminates (settled or exhausted).
      appeal.dkgRecord = undefined;
      appeal.shares = undefined;
      appeal.voteCommits = new Map();
      appeal.voteReveals = new Map();
      appeal.attestation = undefined;
      appeal.phase = 'selection';
      emit('reselection_started', appeal, {
        attempt: appeal.selectionAttempts,
        reason: failureType,
        error: error.message,
      });
    } else {
      moveToRefund(appeal, failureType, error.message);
    }
  }

  async function processAppeal(appeal: FrostAppealState): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const phase = getActivePhase(appeal.resolutionTimestamp, now, timings);

    switch (appeal.phase) {
      case 'pending': {
        appeal.phase = 'opt_in';
        emit('opt_in_window_opened', appeal, {
          deadline: appeal.resolutionTimestamp + timings.disputeWindowSeconds + timings.optInWindowSeconds,
        });
        break;
      }

      case 'opt_in': {
        // Fetch candidacies.
        const events = await fetchRelayEvents([KIND_JUROR_CANDIDACY], {
          '#dispute': [appeal.disputeId],
        });
        // One locked bond UTXO backs at most one candidacy per dispute, and
        // an already-admitted pubkey is never re-admitted on a later tick.
        const admittedBondKeys = new Set<string>();
        for (const existing of appeal.candidacies.values()) {
          const c = existing.stakeCommitment;
          if (c.bondTxid && c.bondVout !== undefined) admittedBondKeys.add(`${c.bondTxid}:${c.bondVout}`);
        }
        for (const event of events) {
          if (appeal.candidacies.has(event.pubkey)) continue;
          const profile = parseJurorCandidacyEvent(event);
          if (!profile) {
            continue;
          }
          const bondKey =
            profile.stakeCommitment.bondTxid && profile.stakeCommitment.bondVout !== undefined
              ? `${profile.stakeCommitment.bondTxid}:${profile.stakeCommitment.bondVout}`
              : null;
          if (bondKey && admittedBondKeys.has(bondKey)) continue;
          const check = config.verifyStakeCommitment
            ? { ok: await config.verifyStakeCommitment(profile.stakeCommitment), verifiedAmountSats: null }
            : await defaultVerifyStakeCommitment(profile.stakeCommitment, {
                disputeId: appeal.disputeId,
                jurorPubkey: event.pubkey,
              });
          if (!check.ok) {
            continue;
          }
          if (bondKey) admittedBondKeys.add(bondKey);
          // The coordinator is the admission authority: a candidate whose stake
          // commitment passed verification is admitted with a confirmed status
          // for jury selection (parseJurorCandidacyEvent no longer fabricates
          // confirmation itself). In prod, verification requires on-chain
          // evidence; in demo/test without a verifier it is the configured
          // acceptance policy. Selection weight must come from VERIFIED stake,
          // never the candidate's self-attested capacity.
          appeal.candidacies.set(event.pubkey, {
            ...profile,
            stakeCapacitySats: check.verifiedAmountSats ?? profile.stakeCapacitySats,
            stakeCommitment: {
              ...profile.stakeCommitment,
              status: 'confirmed',
            },
          });
        }

        if (phase === 'selection' || appeal.candidacies.size >= jurySize + backupCount) {
          if (!appeal.reselectionDeadline || appeal.reselectionDeadline <= now) {
            appeal.reselectionDeadline = computeReselectionDeadline(appeal);
          }
          appeal.phase = 'selection';
          emit('candidacies_collected', appeal, { count: appeal.candidacies.size });
        }
        break;
      }

      case 'selection': {
        const pool = Array.from(appeal.candidacies.values());
        try {
          // ONE seed input for both the draw and the published event: the
          // event must reproduce the draw (verifyJurySelection) or the
          // selection is unauditable. Previously each used a separate
          // Math.random hash, so the published event could never verify.
          const seedBlockHash = config.selectionBlockHash ?? randomBlockHash();
          const { selected, backups } = selectJuryWithBackups(pool, {
            disputeEventId: appeal.disputeId,
            blockHash: seedBlockHash,
            marketCategory: 'bitcoin',
            marketVolumeSats: 1_000_000,
            jurySize,
            backupCount,
            minStakeSats,
            excludedPubkeys: appeal.excludedSelectedPubkeys,
          });
          appeal.selectedJurors = selected;
          appeal.backupJurors = backups;

          const coordinatorPubkey = randomBytesHex(32);
          const selectionEvent = buildSelectionEvent({
            disputeId: appeal.disputeId,
            marketId: appeal.marketId,
            selectedJurors: selected.map((j) => ({ idx: j.idx, pubkey: j.nostrPubkey, stake: j.stakeCapacitySats })),
            backupJurors: backups.map((j) => ({ idx: j.idx, pubkey: j.nostrPubkey, stake: j.stakeCapacitySats })),
            // Exact inputs the draw used: the canonical seed (sha256 of
            // disputeEventId || blockHash) and the same blockHash.
            seed: bytesToHex(deriveSelectionSeed(appeal.disputeId, seedBlockHash)),
            blockHash: seedBlockHash,
            publisherPubkey: coordinatorPubkey,
          });
          await publishEvent(selectionEvent);

          appeal.phase = 'dkg';
          emit('jury_selected', appeal, {
            selected: selected.length,
            backups: backups.length,
            attempt: appeal.selectionAttempts + 1,
          });
        } catch (err) {
          const error = err as Error;
          if (appeal.selectionAttempts > 0) {
            moveToRefund(appeal, 'selection_failed', error.message);
          } else {
            emit('selection_failed', appeal, { error: error.message });
          }
        }
        break;
      }

      case 'dkg': {
        if (!appeal.selectedJurors) break;
        const threshold = Math.ceil(appeal.selectedJurors.length * 0.6);
        const keygenParams = {
          marketId: appeal.marketId,
          threshold,
          jurors: appeal.selectedJurors,
        };
        try {
          const result = dkgAdapter ? dkgAdapter.run(keygenParams) : generateFrostKeys(keygenParams);
          appeal.dkgRecord = result.record;
          appeal.shares = result.shares.map((s: { idx: number; seckey: string }) => ({ idx: s.idx, seckey: s.seckey }));
          appeal.phase = 'vote_commit';
          emit('dkg_complete', appeal, { groupPubkey: result.record.groupPubkeyXOnly });
        } catch (err) {
          maybeReselect(appeal, 'dkg_failed', err as Error);
        }
        break;
      }

      case 'vote_commit': {
        if (!appeal.selectedJurors) break;
        if (simulateVotes) {
          // TEST-ONLY fixture: fabricate commits from the challenger's
          // proposed outcome so the in-process ceremony is self-contained.
          const proposedOutcome = appeal.disputeCase.proposedOutcome;
          for (const juror of appeal.selectedJurors) {
            const salt = randomBytesHex(16);
            appeal.voteCommits.set(juror.idx, { outcome: proposedOutcome, salt });
          }
          appeal.phase = 'vote_reveal';
          emit('vote_commits_collected', appeal, { count: appeal.voteCommits.size, simulated: true });
          break;
        }

        // Real path: only signature-verified Kind 39004 commits authored by
        // a selected juror (v1) or its registered round key (v2) for THIS
        // dispute enter the tally.
        if (config.resolveJurorRoundKeys && !appeal.roundKeyByJuror) {
          try {
            const map = await config.resolveJurorRoundKeys({
              disputeId: appeal.disputeId,
              round: 1,
              selected: appeal.selectedJurors,
            });
            appeal.roundKeyByJuror = new Map(map ?? []);
            appeal.roundKeyByRound = new Map(
              [...appeal.roundKeyByJuror].map(([real, round]) => [round, real]),
            );
          } catch {
            // No mapping: v2 ballots cannot be authorised; v1 still tallies.
            appeal.roundKeyByJuror = new Map();
            appeal.roundKeyByRound = new Map();
          }
        }
        const commitEvents = await fetchRelayEvents([KIND_VOTE], {
          '#dispute': [appeal.disputeId],
        });
        for (const event of commitEvents) {
          if (!verifyEventFresh(event)) continue;
          const parsed = parseVoteCommitEvent(event);
          if (!parsed || parsed.disputeId !== appeal.disputeId) continue;
          if (!/^[0-9a-f]{64}$/.test(parsed.commitHash)) continue;
          const juror = resolveVoteSlot(appeal, parsed);
          if (!juror) continue;
          const existing = appeal.voteCommits.get(juror.idx);
          if (existing && existing.commitHash !== parsed.commitHash) {
            // Equivocation: two different commits from the same selected
            // juror. Fail closed — abort the attempt, never pick one.
            maybeReselect(appeal, 'vote_equivocation', new AppealError('conflicting vote commits'));
            break;
          }
          appeal.voteCommits.set(juror.idx, {
            outcome: '',
            salt: '',
            commitHash: parsed.commitHash,
            eventId: event.id,
            pubkey: parsed.pubkey,
          });
        }
        if (appeal.phase !== 'vote_commit') break; // reselection already moved on
        if (appeal.voteCommits.size < appeal.selectedJurors.length) break; // wait for the roster
        appeal.phase = 'vote_reveal';
        emit('vote_commits_collected', appeal, { count: appeal.voteCommits.size, simulated: false });
        break;
      }

      case 'vote_reveal': {
        if (!appeal.selectedJurors) break;
        if (simulateVotes) {
          for (const [idx, commit] of appeal.voteCommits.entries()) {
            appeal.voteReveals.set(idx, commit);
          }
        } else {
          // Real path: only signature-verified Kind 39014 reveals authored by
          // a selected juror whose hash matches that juror's signed commit.
          const revealEvents = await fetchRelayEvents([KIND_VOTE_REVEAL], {
            '#dispute': [appeal.disputeId],
          });
          for (const event of revealEvents) {
            if (!verifyEventFresh(event)) continue;
            const parsed = parseVoteRevealEvent(event);
            if (!parsed || parsed.disputeId !== appeal.disputeId) continue;
            if (!parsed.outcome || !parsed.salt) continue;
            const juror = resolveVoteSlot(appeal, parsed);
            if (!juror) continue;
            const commit = appeal.voteCommits.get(juror.idx);
            if (!commit) continue;
            // v2: the reveal must answer THIS commit event, not another one.
            if (parsed.v2 && parsed.commitEventId !== commit.eventId) continue;
            const expectedCommit = commit.commitHash ?? hashCommit(commit.outcome, commit.salt);
            if (hashCommit(parsed.outcome, parsed.salt) !== expectedCommit) continue;
            appeal.voteReveals.set(juror.idx, {
              outcome: parsed.outcome,
              salt: parsed.salt,
              eventId: event.id,
              pubkey: parsed.pubkey,
            });
          }
          if (appeal.voteReveals.size < appeal.voteCommits.size) break; // wait for the reveals
        }

        const votes = appeal.selectedJurors.map((j) => {
          const commit = appeal.voteCommits.get(j.idx);
          const reveal = appeal.voteReveals.get(j.idx);
          return {
            idx: j.idx,
            pubkey: j.nostrPubkey,
            commit: commit
              ? (commit.commitHash ?? hashCommit(commit.outcome, commit.salt))
              : '',
            reveal,
          };
        });
        const verdict = tallyVotes(votes);
        if (!verdict.outcome) {
          // No valid reveal among the signed commits: never attest a claim
          // or an empty outcome.
          maybeReselect(appeal, 'vote_failed', new AppealError('no_valid_reveals: cannot tally a verdict'));
          break;
        }
        appeal.verdictOutcome = verdict.outcome;
        // Freeze the dispute verdict commitment BEFORE signing. Real reveals
        // contribute their signed event ids; the test-only simulation has no
        // Nostr events, so it derives deterministic synthetic ids (same
        // commitment structure).
        const supportingEventIds = verdict.supportingVotes.map((v) =>
          appeal.voteReveals.get(v.idx)?.eventId
            ?? deriveSimulatedRevealEventId(v.idx, v.reveal!.outcome, v.reveal!.salt),
        );
        appeal.verdictHash = hashDisputeVerdict({
          disputeId: appeal.disputeId,
          outcome: verdict.outcome,
          supportingEventIds,
        });
        appeal.verdictSupportingEventIds = supportingEventIds;
        appeal.phase = 'signing';
        emit('vote_reveals_collected', appeal, {
          verdict: verdict.outcome,
          supportingVotes: verdict.supportingVotes.length,
          simulated: simulateVotes,
        });
        break;
      }

      case 'signing': {
        if (!appeal.dkgRecord || !appeal.shares) break;
        try {
          const signingShares = appeal.shares.slice(0, appeal.dkgRecord.threshold);
          const nonceGuard = createDefaultNonceGuard(`bao-frost-used-nonces|${appeal.disputeId}`);
          // The court attests the TALLY WINNER — never the challenger's
          // proposed outcome. `verdictOutcome` is set when the tally runs;
          // a missing or empty verdict (e.g. every reveal invalid) aborts
          // signing rather than attesting a claim or an empty outcome.
          const outcome = appeal.verdictOutcome;
          if (!outcome) {
            // Same fail-closed path as any other signing failure: reselect
            // from backups or refund — never attest a claim or an empty
            // outcome.
            maybeReselect(appeal, 'signing_failed', new AppealError('no_verdict: cannot sign without a tally winner'));
            break;
          }
          const commitments = createCommitments(signingShares);
          const reveals = createRevealsAndPartialSigs(
            {
              marketId: appeal.marketId,
              outcome,
              round: 1,
              disputeEventId: appeal.disputeId,
              verdictHash: appeal.verdictHash,
              dkg: appeal.dkgRecord,
              shares: signingShares,
              nonceGuard,
            },
            commitments,
          );
          const attestation = aggregateAttestation(
            {
              marketId: appeal.marketId,
              outcome,
              round: 1,
              disputeEventId: appeal.disputeId,
              verdictHash: appeal.verdictHash,
              dkg: appeal.dkgRecord,
              shares: signingShares,
              nonceGuard,
            },
            commitments,
            reveals,
          );
          const disputeAttestation: FrostAttestation = {
            ...attestation,
            kind: 39007,
            disputeEventId: appeal.disputeId,
            verdictHash: appeal.verdictHash,
            supportingEventIds: appeal.verdictSupportingEventIds,
          };
          appeal.attestation = disputeAttestation;

          const attestationEvent = buildDisputeAttestationEvent({
            attestation: disputeAttestation,
            marketEventId: appeal.marketId,
          });
          await publishEvent(attestationEvent);

          appeal.phase = 'attestation_published';
          emit('attestation_published', appeal, {
            attestationEventId: attestationEvent.kind,
            outcome: disputeAttestation.outcome,
          });
        } catch (err) {
          maybeReselect(appeal, 'signing_failed', err as Error);
        }
        break;
      }

      case 'attestation_published': {
        releaseBackupStakes(appeal);
        appeal.phase = 'settled';
        emit('appeal_settled', appeal, {
          outcome: appeal.attestation?.outcome,
          groupPubkey: appeal.dkgRecord?.groupPubkeyXOnly,
        });
        break;
      }

      case 'settled':
        // terminal
        break;

      case 'refund':
        // terminal — backup stakes were released when transitioning here
        break;
    }
  }

  async function pollCycle(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      // Fetch new FROST appeals
      const disputeEvents = await fetchRelayEvents([KIND_DISPUTE], {
        '#appeal_type': ['frost'],
      });
      for (const event of disputeEvents) {
        if (appeals.has(event.id)) continue;

        const marketTag = event.tags.find((t) => t[0] === 'market')?.[1] ?? event.tags.find((t) => t[0] === 'e')?.[1];
        if (!marketTag) continue;

        const proposedTag = event.tags.find((t) => t[0] === 'proposed')?.[1];
        const originalTag = event.tags.find((t) => t[0] === 'original')?.[1];
        const evidenceTags = event.tags.filter((t) => t[0] === 'evidence').map((t) => t[1]);

        let content: Record<string, unknown> = {};
        try { content = JSON.parse(event.content); } catch { /* ignore */ }

        const disputeCase: DisputeCase = {
          disputeId: event.id,
          marketId: marketTag,
          challengerPubkey: event.pubkey,
          respondentPubkey: typeof content.respondentPubkey === 'string' ? content.respondentPubkey : randomBytesHex(32),
          evidenceHashes: evidenceTags,
          proposedOutcome: proposedTag ?? (typeof content.proposedOutcome === 'string' ? content.proposedOutcome : ''),
        };

        const appeal: FrostAppealState = {
          disputeId: event.id,
          marketId: marketTag,
          disputeCase,
          resolutionTimestamp: event.created_at,
          phase: 'pending',
          candidacies: new Map(),
          voteCommits: new Map(),
          voteReveals: new Map(),
          selectionAttempts: 0,
          excludedSelectedPubkeys: [],
          reselectionDeadline: event.created_at + timings.disputeWindowSeconds + timings.optInWindowSeconds + timings.reselectionWindowSeconds,
        };

        appeals.set(event.id, appeal);
        emit('appeal_detected', appeal, { disputerPubkey: event.pubkey });
      }

      for (const appeal of appeals.values()) {
        if (appeal.phase !== 'settled' && appeal.phase !== 'refund') {
          await processAppeal(appeal);
        }
      }
    } catch (err) {
      console.error('[FrostAppealCoordinator] Poll cycle error:', err);
    } finally {
      polling = false;
    }
  }

  function randomBytesHex(n: number): string {
    // CSPRNG, not Math.random: this feeds the jury-selection seed and the
    // sponsorship identity. Math.random output is predictably biased and
    // must never be used for draw inputs. (Node >= 19 and all browsers
    // expose the WebCrypto global.)
    if (typeof globalThis === 'undefined' || typeof globalThis.crypto === 'undefined' || typeof globalThis.crypto.getRandomValues !== 'function') {
      throw new AppealError('APPEAL_STATE', 'No CSPRNG (crypto.getRandomValues) available for Court coordinator');
    }
    const out = new Uint8Array(n);
    globalThis.crypto.getRandomValues(out);
    return Array.from(out, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  function randomBlockHash(): string {
    return randomBytesHex(32);
  }

  return {
    start() {
      if (intervalId) return;
      void pollCycle();
      intervalId = setInterval(() => void pollCycle(), pollMs);
    },
    stop() {
      if (intervalId) {
        clearInterval(intervalId);
        intervalId = null;
      }
      appeals.clear();
      listeners.clear();
    },
    async tick() {
      await pollCycle();
    },
    getActiveAppeals() {
      return Array.from(appeals.values());
    },
    onEvent(callback) {
      listeners.add(callback);
      return () => { listeners.delete(callback); };
    },
    addAppeal(appeal) {
      if (appeal.selectionAttempts === undefined) {
        appeal.selectionAttempts = 0;
      }
      if (appeal.excludedSelectedPubkeys === undefined) {
        appeal.excludedSelectedPubkeys = [];
      }
      if (appeal.reselectionDeadline === undefined) {
        appeal.reselectionDeadline = computeReselectionDeadline(appeal);
      }
      appeals.set(appeal.disputeId, appeal);
    },
    settleAppeal(disputeId, attestation) {
      const appeal = appeals.get(disputeId);
      if (!appeal) return false;
      if (appeal.phase === 'settled' || appeal.phase === 'refund') {
        return false;
      }
      // Validate BEFORE settling — mirror FrostAppealWatcher's checks. An
      // unvalidated attestation here would let any facilitator settle an
      // appeal with forged data (no signature, wrong dispute/market/outcome).
      if (attestation.disputeEventId !== disputeId) {
        emit('settlement_rejected', appeal, { reason: 'dispute_mismatch' });
        return false;
      }
      if (attestation.marketId !== appeal.marketId) {
        emit('settlement_rejected', appeal, { reason: 'market_mismatch' });
        return false;
      }
      // The attestation message must be exactly what a FROST round for this
      // dispute/market/outcome would sign. Pre-#799 attestations do not carry
      // `round` (the codebase convention is round 1); post-#799 they do. Try
      // the carried round first, then the legacy constant.
      // Dispute attestations MUST bind the dispute verdict commitment — the
      // signature certifies the tally, not just an outcome.
      if (!attestation.verdictHash || !/^[0-9a-f]{64}$/.test(attestation.verdictHash)) {
        emit('settlement_rejected', appeal, { reason: 'missing_verdict_hash' });
        return false;
      }
      // For internal attestations (where the coordinator produced the tally),
      // verify that the verdictHash matches our computed tally. External
      // attestations may carry supporting IDs we don't know about, so we only
      // enforce the hash when we have a known verdict.
      if (appeal.verdictHash && appeal.verdictSupportingEventIds) {
        const expectedVerdictHash = hashDisputeVerdict({
          disputeId: appeal.disputeId,
          outcome: attestation.outcome,
          supportingEventIds: appeal.verdictSupportingEventIds,
        });
        if (expectedVerdictHash !== attestation.verdictHash) {
          emit('settlement_rejected', appeal, { reason: 'verdict_hash_mismatch' });
          return false;
        }
      }
      const carriedRound = (attestation as { round?: number | string }).round;
      const roundsToTry =
        carriedRound !== undefined && carriedRound !== null
          ? [String(carriedRound)]
          : ['1'];
      const messageMatches = roundsToTry.some(
        (r) =>
          attestation.message ===
          buildAttestationMessage(
            attestation.marketId,
            attestation.outcome,
            r,
            disputeId,
            attestation.verdictHash,
          ),
      );
      if (!messageMatches) {
        emit('settlement_rejected', appeal, { reason: 'message_does_not_bind_verdict' });
        return false;
      }
      if (
        typeof attestation.signature !== 'string'
        || typeof attestation.groupPubkey !== 'string'
        || !verifyRawSignature(attestation.groupPubkey, attestation.message, attestation.signature)
      ) {
        emit('settlement_rejected', appeal, { reason: 'invalid_signature' });
        return false;
      }
      // Pin the settling group key. When this coordinator ran the DKG itself,
      // the attestation must come from that exact group key. Without a local
      // DKG record, only an explicitly allow-listed empaneled key may settle:
      // an addAppeal-injected appeal must not settle under a self-chosen key.
      const pinnedGroupKey = appeal.dkgRecord?.groupPubkeyXOnly;
      if (pinnedGroupKey) {
        if (attestation.groupPubkey !== pinnedGroupKey) {
          emit('settlement_rejected', appeal, { reason: 'group_key_mismatch' });
          return false;
        }
      } else if (!empaneledGroupKeys.includes(attestation.groupPubkey)) {
        emit('settlement_rejected', appeal, { reason: 'unpinned_group_key' });
        return false;
      }
      releaseBackupStakes(appeal);
      appeal.attestation = attestation;
      appeal.phase = 'settled';
      emit('appeal_settled_from_attestation', appeal, {
        outcome: attestation.outcome,
        groupPubkey: attestation.groupPubkey,
        eventId: attestation.disputeEventId,
      });
      return true;
    },
  };
}
