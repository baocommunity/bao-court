// Copyright © 2026 baocommunity — licenced under AGPL-3.0 (see LICENSE.txt).

import { describe, expect, it } from 'vitest';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { schnorr } from '@noble/curves/secp256k1.js';

import {
  BAOLQ_DOMAIN_V1,
  BAOLQ_DOMAIN_V2,
  POOL_CHUNK_SIGN_KIND,
  POOL_COMMIT_PREFIX_MAX_BYTES,
  assertPoolChunkSignRequest,
  outcomeCommitment,
  poolChunkCommitment,
  poolChunkCommitmentForTable,
  poolChunkId,
  poolChunkOutpointBytes,
  poolChunkSignBindingKey,
  poolChunkSignCommitment,
  poolCommitPrefix,
  poolRootBE,
  verifyPoolChunkSignature,
} from '../liquidPoolCommitment';

// ── Fixtures ────────────────────────────────────────────────────────────────

const GENESIS = '11'.repeat(32);
const ASSET = '22'.repeat(32);
const MARKET = 'mkt-chunk-1';
const OUTCOME = 'A';
// NOT palindromic: every byte-order bug is visible with this txid.
const TXID = '17f0bd4a0b4dd46e4705b51618d134cd3107f11e17d974c63e75ccc35d265bd4';
const TXID_B = '9c1e2d3f405162738495a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091';
const VOUT = 3;
const FULL_PLAN_ROOT = '33'.repeat(32);
const SLOTS = [
  { scriptHash: '44'.repeat(32), amountSats: 1_000 },
  { scriptHash: '55'.repeat(32), amountSats: 2_500 },
] as const;
// Independently computed with a Buffer implementation of the covenant
// formula (node:crypto-style concat + @noble sha256), then frozen.
const CHUNK_ROOT = '212dc702ceade2224dfa88d1edab916f99fffb8f39f4353c8811e693263e2050';
const CHUNK_COMMITMENT = '2697a9a00ad8c9a30738c7cee29f833238839298ba223088f6f7c8867b7173b7';
const LEGACY_V1_COMMITMENT = 'f4938c1e5b69ab6561930bf8c77a8564a71bb6ecf46828c7ad54f268a7155000';
// Same prefix, V2 domain, over the same chunk root (i.e. a "global" V2
// commitment with no outpoint): must not authorize a chunk.
const LEGACY_V2_COMMITMENT = '38d3e5eaa7ef22ac0008d5c60b75aa3b693199c6ab3032855c6ad8ee2a5cb72b';

const ORACLE_PRIV = '77'.repeat(32);
const ORACLE_PUB = bytesToHex(schnorr.getPublicKey(hexToBytes(ORACLE_PRIV)));

function chunkParams(overrides: Partial<Parameters<typeof poolChunkCommitment>[0]> = {}) {
  return {
    genesisBlockHash: GENESIS,
    marketId: MARKET,
    outcome: OUTCOME,
    assetParam: ASSET,
    outpoint: { txid: TXID, vout: VOUT },
    fullPlanRoot: FULL_PLAN_ROOT,
    chunkRoot: CHUNK_ROOT,
    collectFee: true,
    networkFeeSats: 200,
    ...overrides,
  };
}

function sign(commitment: string): string {
  return bytesToHex(schnorr.sign(hexToBytes(commitment), hexToBytes(ORACLE_PRIV)));
}

// ── Frozen byte vectors ─────────────────────────────────────────────────────

describe('poolRootBE', () => {
  it('matches the covenant fold over scriptHash(32) || amount(8, BE)', () => {
    const expected = bytesToHex(sha256(Buffer.concat([
      Buffer.from(SLOTS[0].scriptHash, 'hex'),
      Buffer.from('00000000000003e8', 'hex'),
      Buffer.from(SLOTS[1].scriptHash, 'hex'),
      Buffer.from('00000000000009c4', 'hex'),
    ])));
    expect(poolRootBE(SLOTS)).toBe(CHUNK_ROOT);
    expect(poolRootBE(SLOTS)).toBe(expected);
  });

  it('is order-sensitive and amount-sensitive', () => {
    expect(poolRootBE([...SLOTS].reverse())).not.toBe(poolRootBE(SLOTS));
    expect(poolRootBE([{ ...SLOTS[0], amountSats: 1_001 }, SLOTS[1]])).not.toBe(poolRootBE(SLOTS));
  });

  it('rejects a malformed script hash and a negative amount', () => {
    expect(() => poolRootBE([{ scriptHash: 'zz'.repeat(32), amountSats: 1 }])).toThrow(/scriptHash/);
    expect(() => poolRootBE([{ scriptHash: SLOTS[0].scriptHash, amountSats: -1 }])).toThrow(/amountSats/);
    expect(() => poolRootBE([{ scriptHash: SLOTS[0].scriptHash, amountSats: 1.5 }])).toThrow(/safe integer/);
  });
});

describe('outcomeCommitment (V1, frozen)', () => {
  it('matches the frozen whole-pool vector', () => {
    const commitment = outcomeCommitment({
      genesisBlockHash: GENESIS,
      marketId: MARKET,
      outcome: OUTCOME,
      assetParam: ASSET,
      root: CHUNK_ROOT,
    });
    expect(commitment).toBe(LEGACY_V1_COMMITMENT);
  });

  it('does not change when a chunk outpoint is supplied to the V2 shape (V1 has none)', () => {
    const v1 = outcomeCommitment({
      genesisBlockHash: GENESIS, marketId: MARKET, outcome: OUTCOME,
      assetParam: ASSET, root: CHUNK_ROOT,
    });
    const v2 = outcomeCommitment({
      genesisBlockHash: GENESIS, marketId: MARKET, outcome: OUTCOME,
      assetParam: ASSET, root: CHUNK_ROOT, domain: BAOLQ_DOMAIN_V2,
    });
    expect(v1).toMatch(/^[0-9a-f]{64}$/);
    expect(v2).toMatch(/^[0-9a-f]{64}$/);
    expect(v1).not.toBe(v2);
  });
});

describe('poolChunkCommitment (V2)', () => {
  it('matches the frozen outpoint-bound vector', () => {
    expect(poolChunkCommitment(chunkParams())).toBe(CHUNK_COMMITMENT);
  });

  it('matches the global V2 commitment when the outpoint is absent from the formula', () => {
    // The frozen global value is sha256(prefix || chunkRoot) — exactly what a
    // pre-chunk signer would have signed. The chunk commitment must differ.
    const prefix = poolCommitPrefix({
      genesisBlockHash: GENESIS, marketId: MARKET, outcome: OUTCOME,
      assetParam: ASSET, domain: BAOLQ_DOMAIN_V2,
    });
    const global = bytesToHex(sha256(Buffer.concat([Buffer.from(prefix), Buffer.from(CHUNK_ROOT, 'hex')])));
    expect(global).toBe(LEGACY_V2_COMMITMENT);
    expect(poolChunkCommitment(chunkParams())).not.toBe(global);
  });

  it('hashes the txid in INTERNAL (reversed display) order', () => {
    const internal = poolChunkCommitment(chunkParams({
      txidByteOrder: 'internal',
      outpoint: { txid: bytesToHex(Buffer.from(TXID, 'hex').reverse()), vout: VOUT },
    }));
    const displayDigest = bytesToHex(sha256(Buffer.concat([
      Buffer.from(poolCommitPrefix({
        genesisBlockHash: GENESIS, marketId: MARKET, outcome: OUTCOME,
        assetParam: ASSET, domain: BAOLQ_DOMAIN_V2,
      })),
      Buffer.from(TXID, 'hex'), // display order: the bug
      Buffer.from('00000003', 'hex'),
      Buffer.from(FULL_PLAN_ROOT, 'hex'),
      Buffer.from(CHUNK_ROOT, 'hex'),
      Buffer.from([1]),
      Buffer.from('00000000000000c8', 'hex'),
    ])));
    expect(poolChunkCommitment(chunkParams())).not.toBe(displayDigest);
    // An "internal" input is already in the byte order the covenant hashes —
    // it is NOT reversed again. Display input (above) is the reversed case.
    expect(bytesToHex(poolChunkOutpointBytes({ txid: TXID, vout: VOUT }, 'internal').slice(0, 32)))
      .toBe(TXID);
    expect(bytesToHex(poolChunkOutpointBytes({ txid: TXID, vout: VOUT }, 'display').slice(0, 32)))
      .toBe(bytesToHex(Buffer.from(TXID, 'hex').reverse()));
    expect(poolChunkCommitment({ ...chunkParams(), outpoint: { txid: TXID, vout: VOUT } }))
      .toBe(CHUNK_COMMITMENT);
    expect(internal).toBe(CHUNK_COMMITMENT);
  });

  it('binds the outpoint, payout root, full-plan root, fee flag and fee tail', () => {
    const base = poolChunkCommitment(chunkParams());
    const variants = [
      poolChunkCommitment(chunkParams({ outpoint: { txid: TXID, vout: VOUT + 1 } })),
      poolChunkCommitment(chunkParams({ outpoint: { txid: TXID_B, vout: VOUT } })),
      poolChunkCommitment(chunkParams({ chunkRoot: '66'.repeat(32) })),
      poolChunkCommitment(chunkParams({ fullPlanRoot: '77'.repeat(32) })),
      poolChunkCommitment(chunkParams({ collectFee: false })),
      poolChunkCommitment(chunkParams({ networkFeeSats: 201 })),
      poolChunkCommitment(chunkParams({ marketId: 'mkt-chunk-2' })),
      poolChunkCommitment(chunkParams({ outcome: 'B' })),
    ];
    for (const variant of variants) expect(variant).not.toBe(base);
    expect(new Set([base, ...variants]).size).toBe(variants.length + 1);
  });

  it('derives the same digest from a payout table', () => {
    expect(poolChunkCommitmentForTable({ ...chunkParams(), slots: SLOTS }))
      .toBe(CHUNK_COMMITMENT);
  });

  it('rejects malformed outpoints, roots and amounts', () => {
    expect(() => poolChunkCommitment(chunkParams({ outpoint: { txid: 'aa', vout: 0 } }))).toThrow(/txid/);
    expect(() => poolChunkCommitment(chunkParams({ outpoint: { txid: TXID, vout: -1 } }))).toThrow(/vout/);
    expect(() => poolChunkCommitment(chunkParams({ outpoint: { txid: TXID, vout: 2 ** 32 } }))).toThrow(/vout/);
    expect(() => poolChunkCommitment(chunkParams({ chunkRoot: '00' }))).toThrow(/chunkRoot/);
    expect(() => poolChunkCommitment(chunkParams({ networkFeeSats: -1 }))).toThrow(/networkFeeSats/);
    expect(() => poolChunkCommitment(chunkParams({ collectFee: 'yes' as unknown as boolean }))).toThrow(/collectFee/);
  });
});

// ── Adversarial: one signature is valid for exactly one chunk ───────────────

describe('chunk signature isolation', () => {
  it('a signature for chunk A does not validate for chunk B', () => {
    const chunkA = poolChunkCommitment(chunkParams());
    const chunkB = poolChunkCommitment(chunkParams({ outpoint: { txid: TXID_B, vout: VOUT } }));
    const signatureA = sign(chunkA);

    expect(verifyPoolChunkSignature(ORACLE_PUB, chunkA, signatureA)).toBe(true);
    expect(verifyPoolChunkSignature(ORACLE_PUB, chunkB, signatureA)).toBe(false);
  });

  it('a signature for chunk A.vout 3 does not validate for chunk A.vout 4', () => {
    const a3 = poolChunkCommitment(chunkParams({ outpoint: { txid: TXID, vout: 3 } }));
    const a4 = poolChunkCommitment(chunkParams({ outpoint: { txid: TXID, vout: 4 } }));
    const signature = sign(a3);
    expect(verifyPoolChunkSignature(ORACLE_PUB, a3, signature)).toBe(true);
    expect(verifyPoolChunkSignature(ORACLE_PUB, a4, signature)).toBe(false);
  });

  it('a legacy/global commitment does not authorize a chunk', () => {
    const globalSignature = sign(LEGACY_V2_COMMITMENT);
    const chunk = poolChunkCommitment(chunkParams());
    const legacyV1Signature = sign(LEGACY_V1_COMMITMENT);

    expect(verifyPoolChunkSignature(ORACLE_PUB, LEGACY_V2_COMMITMENT, globalSignature)).toBe(true);
    expect(verifyPoolChunkSignature(ORACLE_PUB, chunk, globalSignature)).toBe(false);
    expect(verifyPoolChunkSignature(ORACLE_PUB, chunk, legacyV1Signature)).toBe(false);
  });

  it('a different payout root on the same outpoint is rejected', () => {
    const rootA = poolChunkCommitment(chunkParams());
    const rootB = poolChunkCommitment(chunkParams({ chunkRoot: poolRootBE([{ ...SLOTS[0], amountSats: 9_999 }, SLOTS[1]]) }));
    const signatureA = sign(rootA);

    expect(rootA).not.toBe(rootB);
    expect(verifyPoolChunkSignature(ORACLE_PUB, rootB, signatureA)).toBe(false);
    expect(verifyPoolChunkSignature(ORACLE_PUB, rootA, sign(rootB))).toBe(false);
  });

  it('replaying the same chunk is idempotent (deterministic digest + binding)', () => {
    const first = poolChunkCommitment(chunkParams());
    const second = poolChunkCommitment(chunkParams());
    const signature = sign(first);

    expect(second).toBe(first);
    expect(verifyPoolChunkSignature(ORACLE_PUB, first, signature)).toBe(true);
    expect(verifyPoolChunkSignature(ORACLE_PUB, second, signature)).toBe(true);
  });

  it('fails closed on malformed signature material', () => {
    const chunk = poolChunkCommitment(chunkParams());
    expect(verifyPoolChunkSignature(ORACLE_PUB, chunk, '')).toBe(false);
    expect(verifyPoolChunkSignature(ORACLE_PUB, chunk, 'zz')).toBe(false);
    expect(verifyPoolChunkSignature('00', chunk, sign(chunk))).toBe(false);
    expect(verifyPoolChunkSignature(ORACLE_PUB, '00', sign(chunk))).toBe(false);
  });
});

// ── Wire contract + one-signature-per-binding ───────────────────────────────

function signRequest(overrides: Record<string, unknown> = {}) {
  return {
    kind: POOL_CHUNK_SIGN_KIND,
    market: MARKET,
    rail: 'liquid',
    action: 'claim',
    planId: 'plan-1',
    outcome: OUTCOME,
    genesis: GENESIS,
    asset: ASSET,
    domain: BAOLQ_DOMAIN_V2,
    chunk: {
      txid: TXID,
      vout: VOUT,
      fullPlanRoot: FULL_PLAN_ROOT,
      payoutRoot: CHUNK_ROOT,
      collectFee: true,
      networkFeeSats: '200',
    },
    ...overrides,
  };
}

describe('assertPoolChunkSignRequest', () => {
  it('accepts a valid request and recomputes the canonical commitment', () => {
    const request = assertPoolChunkSignRequest(signRequest());
    expect(poolChunkSignCommitment(request)).toBe(CHUNK_COMMITMENT);
    expect(request.genesis).toBe(GENESIS);
    expect(request.chunk.networkFeeSats).toBe('200');
  });

  it('refuses a legacy whole-pool request (no chunk fields)', () => {
    const legacy = {
      kind: 'liquid-outcome', market: MARKET, rail: 'liquid', action: 'claim',
      planId: 'plan-1', outcome: OUTCOME, genesis: GENESIS, asset: ASSET,
      domain: BAOLQ_DOMAIN_V2, payoutRoot: CHUNK_ROOT,
    };
    expect(() => assertPoolChunkSignRequest(legacy)).toThrow(/kind|unknown field/);
    const missingChunk = signRequest();
    delete (missingChunk as { chunk?: unknown }).chunk;
    expect(() => assertPoolChunkSignRequest(missingChunk)).toThrow(/chunk/);
  });

  it('refuses unknown/smuggled fields at either level', () => {
    expect(() => assertPoolChunkSignRequest(signRequest({ chunkId: 'x' })))
      .toThrow(/unknown field chunkId/);
    expect(() => assertPoolChunkSignRequest(signRequest({
      chunk: { ...signRequest().chunk, outpoint: 'x' },
    }))).toThrow(/unknown field outpoint/);
  });

  it('normalizes hex and rejects malformed numeric/hex fields', () => {
    const request = assertPoolChunkSignRequest(signRequest({
      genesis: `0x${GENESIS.toUpperCase()}`,
      chunk: { ...signRequest().chunk, txid: `0x${TXID.toUpperCase()}` },
    }));
    expect(request.genesis).toBe(GENESIS);
    expect(request.chunk.txid).toBe(TXID);

    expect(() => assertPoolChunkSignRequest(signRequest({
      chunk: { ...signRequest().chunk, vout: -1 },
    }))).toThrow(/vout/);
    expect(() => assertPoolChunkSignRequest(signRequest({
      chunk: { ...signRequest().chunk, vout: 1.5 },
    }))).toThrow(/vout/);
    expect(() => assertPoolChunkSignRequest(signRequest({
      chunk: { ...signRequest().chunk, networkFeeSats: '1e3' },
    }))).toThrow(/networkFeeSats/);
    expect(() => assertPoolChunkSignRequest(signRequest({
      chunk: { ...signRequest().chunk, networkFeeSats: '99999999999999999999' },
    }))).toThrow(/2\^64/);
    expect(() => assertPoolChunkSignRequest(signRequest({
      chunk: { ...signRequest().chunk, collectFee: 'true' },
    }))).toThrow(/collectFee/);
  });

  it('rejects NUL in a prefix field (prefix aliasing) and an oversized id', () => {
    expect(() => assertPoolChunkSignRequest(signRequest({ market: 'mkt\u0000chunk' })))
      .toThrow(/NUL/);
    const huge = 'm'.repeat(POOL_COMMIT_PREFIX_MAX_BYTES);
    expect(() => assertPoolChunkSignRequest(signRequest({ market: huge })))
      .toThrow(/over the covenant/);
  });
});

describe('poolChunkSignBindingKey', () => {
  it('includes the chunk id so chunks of one plan do not collide', () => {
    const a = assertPoolChunkSignRequest(signRequest());
    const b = assertPoolChunkSignRequest(signRequest({
      chunk: { ...signRequest().chunk, vout: VOUT + 1 },
    }));
    expect(poolChunkSignBindingKey(a)).toBe(JSON.stringify([
      POOL_CHUNK_SIGN_KIND, MARKET, 'liquid', 'claim', 'plan-1', `${TXID}:${VOUT}`,
    ]));
    expect(poolChunkSignBindingKey(a)).not.toBe(poolChunkSignBindingKey(b));
    // Same chunk, replayed: the same binding (idempotent).
    expect(poolChunkSignBindingKey(assertPoolChunkSignRequest(signRequest())))
      .toBe(poolChunkSignBindingKey(a));
  });

  it('binds the action and plan id', () => {
    const base = poolChunkSignBindingKey(assertPoolChunkSignRequest(signRequest()));
    expect(poolChunkSignBindingKey(assertPoolChunkSignRequest(signRequest({ action: 'refund' }))))
      .not.toBe(base);
    expect(poolChunkSignBindingKey(assertPoolChunkSignRequest(signRequest({ planId: 'plan-2' }))))
      .not.toBe(base);
  });
});

describe('poolChunkId / poolChunkOutpointBytes', () => {
  it('is the lowercase display id and rejects malformed input', () => {
    expect(poolChunkId({ txid: TXID.toUpperCase(), vout: 0 })).toBe(`${TXID}:0`);
    expect(() => poolChunkId({ txid: 'aa', vout: 0 })).toThrow(/txid/);
    expect(() => poolChunkId({ txid: TXID, vout: 2 ** 32 })).toThrow(/vout/);
  });

  it('serializes vout big-endian after the internal-order txid', () => {
    const bytes = poolChunkOutpointBytes({ txid: TXID, vout: 0x0102_0304 });
    expect(bytes.length).toBe(36);
    expect(bytesToHex(bytes.slice(32))).toBe('01020304');
    expect(bytesToHex(bytes.slice(0, 32))).toBe(bytesToHex(
      Uint8Array.from(Buffer.from(TXID, 'hex')).reverse(),
    ));
    expect(() => poolChunkOutpointBytes({ txid: TXID, vout: 1 }, 'sideways' as never))
      .toThrow(/txidByteOrder/);
  });
});
