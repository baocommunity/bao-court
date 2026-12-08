# Chunked pool commitments (V2)

**Status:** shipped in `@bao/court` **v0.20.0** (`liquidPoolCommitment.ts`).
Normative for hosts that settle `BaoPoolEscrowV2` chunks through the FROST
court lane.

A chunked (V2) Liquid pool seals independent UTXOs — *chunks* — and claims or
refunds each with its own transaction. The court signs the **rail-native**
commitment digest the covenant recomputes. That digest was previously defined
only in the host (bao.markets) and bound no outpoint, so the court signer's
one-signature-per-binding rule could authorize exactly one chunk per plan.
This module is the canonical off-chain half; the host must delegate to it.

---

## 1. What the court signs

Two digests, two schemas. Both are `sha256` over unprefixed, concatenated
bytes — **not** the length-prefixed `CanonicalWriter` grammar used for Nostr
attestations.

### 1.1 V1 — whole-pool (frozen)

```
prefix = domain ‖ 0x00 ‖ genesis(32) ‖ marketId ‖ 0x00 ‖ outcome ‖ 0x00 ‖ assetParam(32)
root   = sha256( scriptHash(32) ‖ amount(8, BE) … )
commit = sha256(prefix ‖ root)
```

`domain` defaults to `bao.baolq.v1`. This shape is **frozen**: pre-chunk
signatures must verify forever. It binds **no outpoint** — it authorizes any
UTXO the covenant is attached to, which is only safe when a market has one
sealed pool. Never accept it for a V2 chunk.

### 1.2 V2 — one chunk (outpoint-bound)

```
prefix = domain ‖ 0x00 ‖ genesis(32) ‖ marketId ‖ 0x00 ‖ outcome ‖ 0x00 ‖ assetParam(32)
commit = sha256(prefix
              ‖ txid(32, INTERNAL byte order)
              ‖ vout(4, BE)
              ‖ fullPlanRoot(32)
              ‖ chunkRoot(32)
              ‖ collectFee(1: 0|1)
              ‖ networkFeeSats(8, BE))
```

`domain` defaults to `bao.baolq.v2`; `chunkRoot` is `poolRootBE` over **this
chunk's** active payout slots. The covenant (`BaoPoolEscrowV2.simf`,
`recompute_commitment`) hashes the same fields from
`jet::current_prev_outpoint`, so a signature is valid for exactly one
`(market, outcome, asset, outpoint, full plan, chunk table, fee flag, fee
tail)` tuple.

## 2. Byte-order trap (read this before porting)

`jet::current_prev_outpoint` returns the transaction hash in **internal
(little-endian) order** — the reverse of the explorer/RPC *display* txid.
`poolChunkCommitment` therefore reverses a display-order `txid` by default.
Passing display bytes through unreversed produces a signature the covenant
rejects, and unit tests whose txids are palindromic (`'aa' * 32`) cannot see
it. The 2026-12 BaoScalarPoolEscrow lane paid for this bug once; the V2 host
implementation carried the same latent defect until this module became
canonical. Use a **non-palindromic** txid in every vector
(`__tests__/liquidPoolCommitment.test.ts` does).

`txidByteOrder: 'internal'` exists only for a caller already holding raw
internal bytes; it must not be used to "fix" a display txid.

## 3. API

```ts
import {
  poolRootBE, poolChunkCommitment, poolChunkCommitmentForTable,
  verifyPoolChunkSignature, assertPoolChunkSignRequest,
  poolChunkSignCommitment, poolChunkSignBindingKey,
} from '@bao/frost-court';
```

| Export | Purpose |
|---|---|
| `poolCommitPrefix` | the exact covenant prefix bytes |
| `poolRootBE(slots)` | `sha256(scriptHash(32) ‖ amount(8, BE) …)`, ordered |
| `outcomeCommitment`, `poolClaimCommitment`, `poolRefundCommitment` | frozen V1 |
| `poolChunkOutpointBytes` | `txidInternal(32) ‖ vout(4)` |
| `poolChunkId` | `"<displayTxid>:<vout>"` — stable chunk identity |
| `poolChunkCommitment` | the V2 digest (canonical) |
| `poolChunkCommitmentForTable` | same, computing `chunkRoot` from slots |
| `verifyPoolChunkSignature` | fail-closed BIP-340 check over a recomputed digest |
| `assertPoolChunkSignRequest` | validate/normalize the wire request, reject unknown fields |
| `poolChunkSignCommitment` | recompute the digest from a validated request |
| `poolChunkSignBindingKey` | canonical signer binding **including the chunk id** |

## 4. Signer wire contract

The chunk request is a **distinct kind** so a pre-chunk signer fails closed
(unknown kind) rather than treating a chunk as the legacy whole-pool request:

```json
{
  "kind": "liquid-chunk-outcome",
  "market": "<market id>",
  "rail": "liquid",
  "action": "claim" | "refund",
  "planId": "<global plan id>",
  "outcome": "A" | "B" | "ABORT",
  "genesis": "<32-byte hex>",
  "asset": "<32-byte hex covenant ASSET param>",
  "domain": "bao.baolq.v2",
  "chunk": {
    "txid": "<display txid>",
    "vout": 0,
    "fullPlanRoot": "<32-byte hex>",
    "payoutRoot": "<32-byte hex chunk root>",
    "collectFee": true,
    "networkFeeSats": "1234"
  }
}
```

The signer **recomputes** the digest from these fields — it must never accept a
caller-supplied digest — and returns
`{ signature, groupPubkeyXOnly, digest }`.

### 4.1 One signature per chunk, not per market

The existing replay record is keyed by `(kind, escrow, rail, action, planId)`.
Every chunk of one claim plan shares `planId`, so the second chunk would be
refused as `BINDING_CONFLICT`. The binding MUST append the chunk id:

```
[ "liquid-chunk-outcome", market, "liquid", action, planId, "<txid>:<vout>" ]
```

`poolChunkSignBindingKey(request)` is that tuple. The host's
`settlementFamilyKey` / settlement index must include the chunk id for the same
reason. Replaying the **same** chunk is idempotent: identical fields produce an
identical digest and binding, and the stored signature is returned.

## 5. Host changes (bao.markets, after vendor sync)

1. `scripts/court/courtSignerService.ts`
   - allow `kind: 'liquid-chunk-outcome'` with the exact key allowlist above;
   - `recomputeLiquidCommitment` equivalent → `poolChunkSignCommitment`;
   - `bindingKey` and `settlementFamilyKey` append `chunkId`;
   - reject the legacy `liquid-outcome` shape when a chunk is required.
2. `scripts/court/multiHostSignerDaemon.ts` — no digest logic; it forwards the
   parsed request. It inherits the new kind through the service.
3. `packages/api/src/services/courtSignerClient.ts` — add the chunk request
   variant; `expectedCourtSignDigest` delegates to `poolChunkSignCommitment`.
4. `packages/markets/services/liquid/BaoPoolEscrowV2.ts` — delete the local
   `poolChunkCommitment` / `poolChunkOutpointBytes` and re-export the vendored
   functions. **Behaviour change:** the display txid is now reversed to
   internal order, matching the covenant (fixes the latent bug above).
5. `BAO_LIQUID_POOL_V2=1` can drop its "single-key-only" warning once the court
   signer accepts chunk requests.

## 6. Invariants (adversarial suite)

`__tests__/liquidPoolCommitment.test.ts` locks:

- a signature for chunk A never verifies for chunk B (different txid or vout);
- a legacy/global V1 or V2 commitment never authorizes a chunk;
- a different payout root on the same outpoint is rejected;
- the same chunk replays idempotently (same digest, same binding, same verdict);
- `fullPlanRoot`, `collectFee`, `networkFeeSats`, market and outcome are all
  bound;
- display-order txids are reversed exactly once (non-palindromic vector);
- NUL injection in a prefix field and an oversized prefix are rejected;
- unknown request fields are rejected at both levels.
