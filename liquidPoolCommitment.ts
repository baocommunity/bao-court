// Copyright © 2026 baocommunity — licenced under AGPL-3.0 (see LICENSE.txt).

/**
 * Canonical Liquid pool commitments — V1 (whole-pool) and V2 (chunked).
 *
 * A BAOLQ pool covenant verifies a BIP-340 signature under its pinned oracle
 * key over a 32-byte digest the covenant recomputes from the spending
 * transaction. This module is the off-chain half of that digest: it must be
 * byte-identical to the covenant's in-script recomputation, or the signature
 * the court produces is rejected on-chain.
 *
 * ## Two schemas, one rail
 *
 * **V1 — `outcomeCommitment` (frozen, whole pool):**
 * ```
 * sha256(domain ‖ 0x00 ‖ genesis ‖ marketId ‖ 0x00 ‖ outcome ‖ 0x00
 *        ‖ assetParam ‖ root)
 * ```
 * `root` is `poolRootBE(payouts)` for the single pool UTXO. This shape is
 * frozen: existing pool signatures must verify forever. It binds **no
 * outpoint**, so one V1 signature can authorize any UTXO the covenant is
 * attached to — acceptable only when the market has exactly one sealed pool.
 *
 * **V2 — `poolChunkCommitment` (chunked pools):**
 * ```
 * sha256(prefix
 *        ‖ txid(32, INTERNAL byte order)
 *        ‖ vout(4, BE)
 *        ‖ fullPlanRoot(32)
 *        ‖ chunkRoot(32)
 *        ‖ collectFee(1)
 *        ‖ networkFee(8, BE))
 * ```
 * where `prefix` is the V1 prefix (with the V2 domain) and `chunkRoot` is
 * `poolRootBE` over **this chunk's** active payout slots. The outpoint is the
 * chunk's previous output (`jet::current_prev_outpoint`), so a signature for
 * chunk A fails chunk B even when both have the same table. See
 * `contracts/BaoPoolEscrowV2.simf` (`recompute_commitment`).
 *
 * ## Byte order — the trap
 *
 * `jet::current_prev_outpoint` returns the raw 32-byte transaction hash in
 * **internal (little-endian) order**, i.e. the reverse of the explorer /
 * RPC display txid. The commitment therefore hashes the REVERSED display
 * txid. A display-order commitment is silently accepted by tests whose txids
 * are palindromic (`'aa' * 32`) and rejected by every real covenant. The
 * 2026-12 `BaoScalarPoolEscrow` lane was fixed for exactly this; V2 must not
 * repeat it. Pass display-order txids (the normal case) and the module
 * reverses them; `txidByteOrder: 'internal'` exists only for callers that
 * already hold internal bytes.
 *
 * ## One signature per chunk, not per market
 *
 * The court signer stores one signature per binding `(kind, target, rail,
 * action, planId)`. A V2 market produces one claim transaction per chunk, all
 * sharing the same planId — so the binding MUST include the chunk id or the
 * second chunk is refused as a `BINDING_CONFLICT`. {@link poolChunkSignBindingKey}
 * is the canonical binding (same JSON tuple shape the signer already uses,
 * plus the chunk id); {@link assertPoolChunkSignRequest} is the wire contract.
 *
 * The FROST attestation message (kind 89 / 39007) is deliberately UNCHANGED:
 * a verdict is per market, not per chunk. The chunk-aware digest is the
 * rail-native settlement message the cohort signs as a second, separate
 * session (docs/SETTLEMENT-BINDING.md §2.1).
 *
 * Purity: pure hashing over explicit inputs; no I/O, no clock, no global
 * state. Browser + Node (no Buffer).
 */

import { CourtArgumentError } from './errors';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { schnorr } from '@noble/curves/secp256k1.js';

/** Legacy (V1) whole-pool commitment domain. Frozen. */
export const BAOLQ_DOMAIN_V1 = 'bao.baolq.v1';
/** Chunked-pool (V2) commitment domain. */
export const BAOLQ_DOMAIN_V2 = 'bao.baolq.v2';

/** Covenant contract that verifies {@link poolChunkCommitment}. */
export const BAO_POOL_ESCROW_V2_CONTRACT = 'BaoPoolEscrowV2.simf';

/**
 * Upper bound of the covenant's `List<u8, 512>` prefix parameter. The prefix
 * is `domain ‖ 0x00 ‖ genesis ‖ marketId ‖ 0x00 ‖ outcome ‖ 0x00 ‖ assetParam`;
 * a longer id would not fit the compiled parameter and must be rejected here,
 * not discovered at settlement time.
 */
export const POOL_COMMIT_PREFIX_MAX_BYTES = 512;

/** Signer-request kind of a chunk settlement. A distinct kind is the schema
 *  version: a pre-chunk signer refuses it (unknown kind) instead of silently
 *  treating a chunk as the legacy whole-pool request. */
export const POOL_CHUNK_SIGN_KIND = 'liquid-chunk-outcome';

const HEX_32 = /^[0-9a-f]{64}$/;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;
const textEncoder = new TextEncoder();

/** One active payout slot: `sha256(scriptPubKey)` + amount in sats. */
export interface PoolPayoutSlot {
  readonly scriptHash: string;
  readonly amountSats: number | bigint;
}

/** The exact previous output a V2 chunk claim/refund spends. */
export interface PoolChunkOutpoint {
  /** Display-order (explorer / RPC) transaction id, 32-byte hex. */
  readonly txid: string;
  readonly vout: number;
}

/** Parameters of the legacy V1 whole-pool commitment. */
export interface PoolOutcomeCommitmentParams {
  readonly genesisBlockHash: string;
  readonly marketId: string;
  readonly outcome: string;
  /** Covenant ASSET parameter (the reversed asset id). */
  readonly assetParam: string;
  /** `poolRootBE(payouts)` for the single pool output. */
  readonly root: string;
  /** Defaults to {@link BAOLQ_DOMAIN_V1}. */
  readonly domain?: string;
}

/** Parameters of the V2 chunk commitment. */
export interface PoolChunkCommitmentParams {
  readonly genesisBlockHash: string;
  readonly marketId: string;
  readonly outcome: string;
  /** Covenant ASSET parameter (the reversed asset id). */
  readonly assetParam: string;
  readonly outpoint: PoolChunkOutpoint;
  /** Root of the FULL settlement plan (global table + every chunk). */
  readonly fullPlanRoot: string;
  /**
   * Root of THIS chunk's active payout table (`poolRootBE(slots)`). The
   * covenant recomputes it from the witness, so a different table yields a
   * digest the court never signed.
   */
  readonly chunkRoot: string;
  readonly collectFee: boolean;
  /** Exact network-fee tail, sats. */
  readonly networkFeeSats: number | bigint;
  /** Defaults to {@link BAOLQ_DOMAIN_V2}. */
  readonly domain?: string;
  /**
   * Byte order of `outpoint.txid`. `'display'` (default) is the explorer/RPC
   * txid and is reversed to the covenant's internal order. `'internal'` is
   * accepted only for a caller that already holds raw internal bytes.
   */
  readonly txidByteOrder?: 'display' | 'internal';
}

// ── Byte helpers (no Buffer: browser-safe) ──────────────────────────────────

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function u32be(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

function u64be(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value, false);
  return out;
}

function hexToBytesN(value: string, bytes: number, field: string): Uint8Array {
  const clean = String(value ?? '').replace(/^0x/i, '').toLowerCase();
  if (clean.length !== bytes * 2 || !/^[0-9a-f]*$/.test(clean)) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must be ${bytes}-byte hex`);
  }
  const out = new Uint8Array(bytes);
  for (let i = 0; i < bytes; i += 1) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function hexToBytes32(value: string, field: string): Uint8Array {
  const clean = String(value ?? '').replace(/^0x/i, '').toLowerCase();
  if (!HEX_32.test(clean)) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must be 32-byte hex`);
  }
  return hexToBytesN(clean, 32, field);
}

/**
 * A text field hashed into the covenant prefix. NUL is the field delimiter in
 * the prefix, so a NUL inside a field would alias another field; reject it
 * (and empty values) rather than produce an ambiguous preimage.
 */
function assertTextField(value: string, field: string): string {
  const text = String(value ?? '');
  if (text.length === 0) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must be a non-empty string`);
  }
  if (text.includes('\u0000')) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must not contain NUL (prefix delimiter)`);
  }
  return text;
}

function toSats(value: number | bigint, field: string): bigint {
  let sats: bigint;
  if (typeof value === 'bigint') {
    sats = value;
  } else if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must be a safe integer number of sats`);
    }
    sats = BigInt(value);
  } else {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must be a number or bigint of sats`);
  }
  if (sats < 0n || sats > MAX_U64) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must be in [0, 2^64-1] sats`);
  }
  return sats;
}

// ── V1: frozen whole-pool commitment ────────────────────────────────────────

/**
 * The covenant's commit prefix, byte-for-byte:
 * `domain ‖ 0x00 ‖ genesis(32) ‖ marketId ‖ 0x00 ‖ outcome ‖ 0x00 ‖ asset(32)`.
 *
 * NOTE: this is the bundled covenant parameter encoding, NOT the length-
 * prefixed `CanonicalWriter` grammar used elsewhere in this package. Do not
 * "canonicalise" it — the Simplicity script hashes these exact bytes.
 */
export function poolCommitPrefix(params: {
  readonly genesisBlockHash: string;
  readonly marketId: string;
  readonly outcome: string;
  readonly assetParam: string;
  readonly domain?: string;
}): Uint8Array {
  const domain = assertTextField(params.domain ?? BAOLQ_DOMAIN_V1, 'domain');
  const marketId = assertTextField(params.marketId, 'marketId');
  const outcome = assertTextField(params.outcome, 'outcome');
  const prefix = concatBytes(
    textEncoder.encode(domain),
    Uint8Array.of(0x00),
    hexToBytes32(params.genesisBlockHash, 'genesisBlockHash'),
    textEncoder.encode(marketId),
    Uint8Array.of(0x00),
    textEncoder.encode(outcome),
    Uint8Array.of(0x00),
    hexToBytes32(params.assetParam, 'assetParam'),
  );
  if (prefix.length > POOL_COMMIT_PREFIX_MAX_BYTES) {
    throw new CourtArgumentError(
      'LIQUID_ARGUMENT',
      `pool commit prefix is ${prefix.length} bytes, over the covenant's ${POOL_COMMIT_PREFIX_MAX_BYTES}-byte parameter`,
    );
  }
  return prefix;
}

/**
 * `root = sha256(concat(scriptHash(32) ‖ amount(8, BE)))` over `slots`, in
 * order. The covenant's `sha_256_ctx_8_add_32/add_8` fold reproduces this.
 * An empty slot list hashes to `sha256('')`; callers that require a non-empty
 * payout table (claims, refunds) must enforce that themselves.
 */
export function poolRootBE(slots: readonly PoolPayoutSlot[]): string {
  const parts = slots.map((slot, index) => concatBytes(
    hexToBytes32(slot.scriptHash, `slots[${index}].scriptHash`),
    u64be(toSats(slot.amountSats, `slots[${index}].amountSats`)),
  ));
  return bytesToHex(sha256(concatBytes(...parts)));
}

/**
 * V1 whole-pool commitment (frozen):
 * `sha256(prefix ‖ root)`.
 *
 * A V1 signature binds NO outpoint: never use it to authorize a chunk. V2
 * markets must use {@link poolChunkCommitment}, whose digest includes the
 * chunk outpoint. Kept byte-identical so pre-chunk pools keep verifying.
 */
export function outcomeCommitment(params: PoolOutcomeCommitmentParams): string {
  const prefix = poolCommitPrefix({
    genesisBlockHash: params.genesisBlockHash,
    marketId: params.marketId,
    outcome: params.outcome,
    assetParam: params.assetParam,
    domain: params.domain ?? BAOLQ_DOMAIN_V1,
  });
  return bytesToHex(sha256(concatBytes(prefix, hexToBytes32(params.root, 'root'))));
}

/** V1 claim commitment: `outcomeCommitment` over a winner table. */
export function poolClaimCommitment(params: {
  readonly genesisBlockHash: string;
  readonly marketId: string;
  readonly outcome: string;
  readonly assetParam: string;
  readonly winners: readonly PoolPayoutSlot[];
  readonly domain?: string;
}): string {
  return outcomeCommitment({
    genesisBlockHash: params.genesisBlockHash,
    marketId: params.marketId,
    outcome: params.outcome,
    assetParam: params.assetParam,
    root: poolRootBE(params.winners),
    domain: params.domain,
  });
}

/** V1 refund commitment: `outcomeCommitment` over a depositor table. */
export function poolRefundCommitment(params: {
  readonly genesisBlockHash: string;
  readonly marketId: string;
  readonly outcome: string;
  readonly assetParam: string;
  readonly depositors: readonly PoolPayoutSlot[];
  readonly domain?: string;
}): string {
  return outcomeCommitment({
    genesisBlockHash: params.genesisBlockHash,
    marketId: params.marketId,
    outcome: params.outcome,
    assetParam: params.assetParam,
    root: poolRootBE(params.depositors),
    domain: params.domain,
  });
}

// ── V2: outpoint-bound chunk commitment ─────────────────────────────────────

/**
 * `txid(32, internal order) ‖ vout(4, BE)` — the bytes
 * `jet::current_prev_outpoint` hashes.
 *
 * @param outpoint `txid` in DISPLAY order (the explorer/RPC id) unless
 *   `txidByteOrder` is `'internal'`.
 */
export function poolChunkOutpointBytes(
  outpoint: PoolChunkOutpoint,
  txidByteOrder: 'display' | 'internal' = 'display',
): Uint8Array {
  if (txidByteOrder !== 'display' && txidByteOrder !== 'internal') {
    throw new CourtArgumentError('LIQUID_ARGUMENT', "txidByteOrder must be 'display' or 'internal'");
  }
  const txid = hexToBytes32(outpoint.txid, 'outpoint.txid');
  if (txidByteOrder === 'display') txid.reverse();
  if (!Number.isSafeInteger(outpoint.vout) || outpoint.vout < 0 || outpoint.vout > 0xffff_ffff) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', 'outpoint.vout must be an integer in [0, 2^32-1]');
  }
  return concatBytes(txid, u32be(outpoint.vout));
}

/** Stable one-chunk identity: `"<displayTxid>:<vout>"` (lowercase). */
export function poolChunkId(outpoint: PoolChunkOutpoint): string {
  const txid = String(outpoint.txid ?? '').replace(/^0x/i, '').toLowerCase();
  if (!HEX_32.test(txid)) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', 'outpoint.txid must be 32-byte hex');
  }
  if (!Number.isSafeInteger(outpoint.vout) || outpoint.vout < 0 || outpoint.vout > 0xffff_ffff) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', 'outpoint.vout must be an integer in [0, 2^32-1]');
  }
  return `${txid}:${outpoint.vout}`;
}

/**
 * V2 chunk commitment — the exact digest `BaoPoolEscrowV2.simf` recomputes:
 * ```
 * sha256(prefix ‖ txidInternal(32) ‖ vout(4) ‖ fullPlanRoot(32)
 *        ‖ chunkRoot(32) ‖ collectFee(1) ‖ networkFeeSats(8))
 * ```
 * All integers are big-endian. A signature over this digest is valid for
 * exactly one `(market, outcome, asset, outpoint, plan, chunk table, fee
 * flag, fee tail)` tuple.
 */
export function poolChunkCommitment(params: PoolChunkCommitmentParams): string {
  const prefix = poolCommitPrefix({
    genesisBlockHash: params.genesisBlockHash,
    marketId: params.marketId,
    outcome: params.outcome,
    assetParam: params.assetParam,
    domain: params.domain ?? BAOLQ_DOMAIN_V2,
  });
  if (typeof params.collectFee !== 'boolean') {
    throw new CourtArgumentError('LIQUID_ARGUMENT', 'collectFee must be a boolean');
  }
  return bytesToHex(sha256(concatBytes(
    prefix,
    poolChunkOutpointBytes(params.outpoint, params.txidByteOrder ?? 'display'),
    hexToBytes32(params.fullPlanRoot, 'fullPlanRoot'),
    hexToBytes32(params.chunkRoot, 'chunkRoot'),
    Uint8Array.of(params.collectFee ? 1 : 0),
    u64be(toSats(params.networkFeeSats, 'networkFeeSats')),
  )));
}

/** Convenience: build the chunk commitment from the payout table itself. */
export function poolChunkCommitmentForTable(params: Omit<PoolChunkCommitmentParams, 'chunkRoot'> & {
  readonly slots: readonly PoolPayoutSlot[];
}): string {
  const { slots, ...rest } = params;
  return poolChunkCommitment({ ...rest, chunkRoot: poolRootBE(slots) });
}

/**
 * BIP-340 verify a court/oracle signature over a recomputed commitment.
 * Fail-closed: malformed hex or a signature for another digest/chunk returns
 * `false`; it never throws.
 */
export function verifyPoolChunkSignature(
  groupPubkeyXOnly: string,
  commitment: string,
  signature: string,
): boolean {
  try {
    const key = String(groupPubkeyXOnly ?? '').replace(/^0x/i, '').toLowerCase();
    const digest = String(commitment ?? '').replace(/^0x/i, '').toLowerCase();
    const sig = String(signature ?? '').replace(/^0x/i, '').toLowerCase();
    if (!HEX_32.test(key) || !HEX_32.test(digest) || !/^[0-9a-f]{128}$/.test(sig)) return false;
    return schnorr.verify(
      hexToBytesN(sig, 64, 'signature'),
      hexToBytesN(digest, 32, 'commitment'),
      hexToBytesN(key, 32, 'groupPubkeyXOnly'),
    );
  } catch {
    return false;
  }
}

// ── Signer wire contract + binding ──────────────────────────────────────────

/** Fields unique to one chunk of a V2 settlement. */
export interface PoolChunkSignFields {
  /** Display-order seal txid of this chunk. */
  readonly txid: string;
  readonly vout: number;
  /** Root of the whole settlement plan (shared by every chunk). */
  readonly fullPlanRoot: string;
  /** Root of this chunk's payout table. */
  readonly payoutRoot: string;
  readonly collectFee: boolean;
  /** Decimal string so a u64 boundary cannot be lost through JSON floats. */
  readonly networkFeeSats: string;
}

/**
 * The structured request a host sends for a chunk claim/refund. The signer
 * MUST recompute the commitment from these fields (never accept a caller
 * digest), and MUST key its replay record on the chunk id.
 */
export interface PoolChunkSignRequest {
  readonly kind: typeof POOL_CHUNK_SIGN_KIND;
  readonly market: string;
  readonly rail: 'liquid';
  readonly action: 'claim' | 'refund';
  readonly planId: string;
  readonly outcome: string;
  readonly genesis: string;
  /** Covenant ASSET parameter (the reversed asset id). */
  readonly asset: string;
  readonly domain: string;
  readonly chunk: PoolChunkSignFields;
}

const CHUNK_FIELD_KEYS = new Set([
  'txid', 'vout', 'fullPlanRoot', 'payoutRoot', 'collectFee', 'networkFeeSats',
]);
const REQUEST_KEYS = new Set([
  'kind', 'market', 'rail', 'action', 'planId', 'outcome', 'genesis', 'asset', 'domain', 'chunk',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireField(value: unknown, field: string, maxLength = 512): string {
  if (typeof value !== 'string') {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must be a string`);
  }
  const text = value.trim();
  if (text.length === 0 || text.length > maxLength || text.includes('\u0000')) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must be a non-empty string (max ${maxLength}, no NUL)`);
  }
  return text;
}

function requireHex32Field(value: unknown, field: string): string {
  const clean = typeof value === 'string' ? value.replace(/^0x/i, '').toLowerCase() : '';
  if (!HEX_32.test(clean)) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must be 32-byte hex`);
  }
  return clean;
}

function requireU64String(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} must be a decimal u64 string`);
  }
  const parsed = BigInt(value);
  if (parsed > MAX_U64) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `${field} exceeds 2^64-1`);
  }
  return parsed.toString();
}

/**
 * Validate a chunk sign request at the trust boundary, fail-closed on unknown
 * fields. Returns a normalized copy (lowercase hex, canonical decimal).
 */
export function assertPoolChunkSignRequest(input: unknown): PoolChunkSignRequest {
  if (!isRecord(input)) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', 'chunk sign request must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!REQUEST_KEYS.has(key)) {
      throw new CourtArgumentError('LIQUID_ARGUMENT', `chunk sign request has unknown field ${key}`);
    }
  }
  if (input.kind !== POOL_CHUNK_SIGN_KIND) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', `chunk sign request kind must be ${POOL_CHUNK_SIGN_KIND}`);
  }
  if (input.rail !== 'liquid') {
    throw new CourtArgumentError('LIQUID_ARGUMENT', "chunk sign request rail must be 'liquid'");
  }
  if (input.action !== 'claim' && input.action !== 'refund') {
    throw new CourtArgumentError('LIQUID_ARGUMENT', "chunk sign request action must be 'claim' or 'refund'");
  }
  if (!isRecord(input.chunk)) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', 'chunk sign request chunk must be an object');
  }
  for (const key of Object.keys(input.chunk)) {
    if (!CHUNK_FIELD_KEYS.has(key)) {
      throw new CourtArgumentError('LIQUID_ARGUMENT', `chunk sign request chunk has unknown field ${key}`);
    }
  }
  const chunk = input.chunk;
  if (typeof chunk.collectFee !== 'boolean') {
    throw new CourtArgumentError('LIQUID_ARGUMENT', 'chunk.collectFee must be a boolean');
  }
  if (!Number.isSafeInteger(chunk.vout) || (chunk.vout as number) < 0 || (chunk.vout as number) > 0xffff_ffff) {
    throw new CourtArgumentError('LIQUID_ARGUMENT', 'chunk.vout must be an integer in [0, 2^32-1]');
  }
  const normalized: PoolChunkSignRequest = {
    kind: POOL_CHUNK_SIGN_KIND,
    market: requireField(input.market, 'market'),
    rail: 'liquid',
    action: input.action,
    planId: requireField(input.planId, 'planId'),
    outcome: requireField(input.outcome, 'outcome'),
    genesis: requireHex32Field(input.genesis, 'genesis'),
    asset: requireHex32Field(input.asset, 'asset'),
    domain: requireField(input.domain, 'domain'),
    chunk: {
      txid: requireHex32Field(chunk.txid, 'chunk.txid'),
      vout: chunk.vout as number,
      fullPlanRoot: requireHex32Field(chunk.fullPlanRoot, 'chunk.fullPlanRoot'),
      payoutRoot: requireHex32Field(chunk.payoutRoot, 'chunk.payoutRoot'),
      collectFee: chunk.collectFee,
      networkFeeSats: requireU64String(chunk.networkFeeSats, 'chunk.networkFeeSats'),
    },
  };
  // Validate the prefix fits the covenant parameter before hashing a request
  // the covenant could never have been compiled with.
  poolCommitPrefix({
    genesisBlockHash: normalized.genesis,
    marketId: normalized.market,
    outcome: normalized.outcome,
    assetParam: normalized.asset,
    domain: normalized.domain,
  });
  return normalized;
}

/** Recompute the exact chunk commitment for a validated sign request. */
export function poolChunkSignCommitment(request: PoolChunkSignRequest): string {
  return poolChunkCommitment({
    genesisBlockHash: request.genesis,
    marketId: request.market,
    outcome: request.outcome,
    assetParam: request.asset,
    outpoint: { txid: request.chunk.txid, vout: request.chunk.vout },
    fullPlanRoot: request.chunk.fullPlanRoot,
    chunkRoot: request.chunk.payoutRoot,
    collectFee: request.chunk.collectFee,
    networkFeeSats: BigInt(request.chunk.networkFeeSats),
    domain: request.domain,
  });
}

/**
 * Canonical signer binding for a chunk settlement.
 *
 * Same JSON-tuple shape the court signer already uses for `liquid-outcome`
 * (`[kind, escrow, rail, action, planId]`) with the chunk id appended. Without
 * that last element every chunk of one plan collides on one binding and the
 * signer refuses the second chunk (`BINDING_CONFLICT`). A host must also
 * include the chunk id in its settlement-family index for the same reason.
 */
export function poolChunkSignBindingKey(request: Pick<
  PoolChunkSignRequest,
  'market' | 'action' | 'planId' | 'chunk'
>): string {
  return JSON.stringify([
    POOL_CHUNK_SIGN_KIND,
    request.market,
    'liquid',
    request.action,
    request.planId,
    poolChunkId({ txid: request.chunk.txid, vout: request.chunk.vout }),
  ]);
}
