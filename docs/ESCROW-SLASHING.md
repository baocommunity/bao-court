# BAO Court — Escrow Lifecycle & Slashing

> **Implementation status.** The escrow/slashing design below (§§1–7) is
> implemented in `escrow.ts` and has been stable since v0.2.x. The settlement
> side it feeds includes **WS-A Elements Taproot** support (`taprootSpend.ts`):
> script-tree derivation uses the Elements-flavored tagged-hash domains
> (`TapLeaf/elements`, `TapBranch/elements`, `TapTweak/elements`) and Tapscript
> leaf version `0xc4`, control-block parity is derived from the output key Q,
> and the Elements sighash + witness assembly are provided. The v0.6.2–v0.6.3
> corrections fixed a consensus bug — **every tree/tweak-derived value produced
> by ≤ v0.6.2 is invalid on Elements chains**; correctness is proven by a real
> on-chain Liquid elementsregtest script-path spend (txid
> `59dc4a01d00224a9f19b8dc08326185610b565749a8e7d8f2574cbbdaad2ee34`). See
> the `taprootSpend.ts` vectors and `CHANGELOG.md` v0.6.0–v0.6.3.

**Version:** current package (module introduced in v0.2.3)
**Status:** Implemented in `escrow.ts` (this package); rail execution remains
host-side per ADR-001 (hybrid dual-panel escrow).
**Scope:** Bond ownership proofs, deterministic escrow ledger, slashing and
redistribution computation. No networking, no sats movement, no ledger writes.

---

## 1. Why this exists

An earlier version of `FROST_COURT_ORACLE_PAPER.md` stated that the court
layer "does **not** implement bond escrow or slashing". A claim-by-claim
audit confirmed:

1. Bond **verification** existed (`bondVerification.ts`: unspent UTXO, amount,
   scriptPubKey, confirmations via a Mempool/Esplora verifier) but had **no
   ownership proof** — the coordinator carried an open TODO: *"there is still no
   proof the candidate OWNS the output (a challenge signature over
   bondTxid/bondVout with the UTXO key)"*.
2. There was **no escrow lifecycle** — no deterministic, serializable record of
   `pending → locked → returned | slashed` deposits that hosts could persist
   and apply to their rail.
3. There was **no slashing math** — `tallyVotes` surfaced `invalidReveals` as
   evidence, but the economic consequence (who is slashed by how much, who is
   rewarded, where the bond goes) lived only in host-side code and was not part
   of the shared protocol package.

This module closes all three gaps in the shared, rail-agnostic package so every
consumer derives the **same** escrow and slashing results from the **same**
inputs.

## 2. Design principles

- **Rail-agnostic.** ADR-001 chose a hybrid dual-panel escrow (Panel A:
  Lightning hold invoices; Panel B: Liquid P2WSH M-of-N multisig). Panel B
  has since been extended with Taproot judge/refund script trees (v0.3.0)
  and WS-A Elements taproot script-path spend finalization (v0.6.x — see the
  banner above). This package does not pick a rail; hosts inject the actual
  lock/return/slash execution.
- **Deterministic.** Every function is a pure function of its inputs. Any
  observer can recompute the redistribution plan and verify the ledger.
- **Integer-exact.** All amounts are satoshis as integers; slashing uses
  `Math.floor`, so the plan never fabricates fractional sats.
- **Fail-closed.** Invalid state transitions throw; malformed signatures verify
  to `false` rather than throwing.
- **Serializable.** `EscrowLedger` snapshots are plain JSON-safe records; hosts
  persist them and restore with `EscrowLedger.fromSnapshot`.

## 3. Ownership proofs (closes the coordinator TODO)

A depositor proves control of the bond UTXO by signing a deterministic
challenge:

```
challenge = SHA256("BAO-Court/BondOwnership/v1"
                   ‖ txid ‖ vout ‖ disputeId ‖ jurorPubkey ‖ nonce)
proof     = BIP-340 Schnorr signature over challenge, UTXO seckey
```

where `‖` denotes the Court's canonical UTF-8 **length-prefixed**
concatenation (`CanonicalWriter`). Delimiter-joined encoding is rejected so a
host-supplied `nonce` or `disputeId` containing a delimiter cannot alias
another field.

- `createBondOwnershipChallenge(input)` — deterministic per input; binds
  txid, vout, dispute, juror, and an anti-replay nonce, so a proof cannot be
  replayed across disputes or candidates.
- `signBondOwnershipProof(utxoSeckeyHex, challenge)` — signs with the private
  key of the bond output.
- `verifyBondOwnershipProof(utxoXOnlyPubkeyHex, challenge, sig)` — verifies
  against the UTXO's x-only public key (host derives it from `scriptPubKey`).
- The host's rail adapter combines this with `verifyBond` (UTXO exists, unspent,
  correct amount, correct script, sufficient confirmations) before `lock()`.

## 4. Escrow lifecycle

`EscrowLedger` is a deterministic state machine over deposits. A deposit is
keyed `disputeId|purpose|pubkey` and walks:

```
                    ┌─────────────────────────────┐
                    │          pending            │
                    └─────────────┬───────────────┘
                          proof rejected (lock(_,false))
                                    │
            ┌───────────────────────┼───────────────────────┐
            ▼                       ▼                       ▼
         failed                 locked                  (pending stays
                                │   │                     until proof)
       ┌──────────────┬─────────┴───┴──────────┬───────────────┐
       ▼              ▼                        ▼               ▼
    returned      slashed_50              slashed_100      redistributed
   (coherent)   (incoherent 50%)     (non-reveal /      (after pool
    bond_won                          double-vote,        transfer)
                                       bond_lost)
```

Transitions:

| Method | From | To | Guard |
|---|---|---|---|
| `record` | — | `pending` | unique id |
| `lock(id, proofOk)` | `pending` | `locked` \| `failed` | proof verdict from host |
| `returnDeposit(id, reason)` | `locked` | `returned` | coherent / bond_won |
| `slash(id, reason)` | `locked` | `slashed_50` \| `slashed_100` | incoherent → 50%, non-reveal/double-vote → 100% |
| `forfeitBond(id)` | `locked` | `slashed_100` | bond_lost (dispute rejected) |
| `redistribute(id)` | `slashed_*` | `redistributed` | pool transfer executed |

`snapshot()` / `fromSnapshot()` round-trip the full state.

## 5. Slashing & redistribution

`computeRedistributionPlan(params)` implements the Kleros-style rules:

| Participant | Consequence |
|---|---|
| Coherent juror (voted with majority) | stake back **plus** equal share of slashed pool |
| Incoherent juror (voted against) | −50% stake (keeps floor of half) |
| Non-reveal juror (committed, no reveal) | −100% |
| Double-voting juror (multiple reveals / commit mismatch) | −100% |
| Disputer, dispute upheld | bond returned |
| Disputer, dispute rejected | bond forfeited into pool |
| No coherent jurors | entire pool to `bao-treasury` (dust guard) |

`verifyRedistributionIntegrity(plan)` checks conservation: every deposited sat
is either returned or accounted as dust. Dust bound: with coherent jurors it is
the integer remainder of `slashedPool / coherentCount` (< coherentCount);
without coherent jurors it is the whole pool (treasury absorbs it, `+1` sat
rounding tolerance).

## 6. Integration contract for hosts

1. **Pledge intake:** the host records pledges with `EscrowLedger.record({purpose:
   'juror_stake', ...})` when a pledge event is seen.
2. **Lock:** host runs `verifyBond` + `verifyBondOwnershipProof` (rail adapter
   derives the UTXO x-only pubkey from `scriptPubKey`), then
   `ledger.lock(id, ok)`.
3. **Resolution:** run `tallyVotes` → classify reveals into coherent /
   incoherent / non-reveal / double-vote → `computeRedistributionPlan(params)`
   → persist the plan (slash-evidence event; kind owned by the host protocol
   layer — do not reuse the standing-oracle range 38035–38038; see
   `docs/FROST_COURT_ORACLE_PAPER.md` and `docs/GLOSSARY.md` def. 20) →
   `ledger.applyPlan(plan)`.
4. **Execution:** host moves sats on its rail per plan records and marks
   `redistribute(id)` / `returnDeposit(id)` as funds clear. Treasury records
   go to the platform treasury.
5. **Verification:** any observer can recompute the plan from public inputs and
   run `verifyRedistributionIntegrity` before trusting a slash event.

## 7. Tests

`__tests__/escrow.test.ts` covers: amount calculations (bond/stake/total),
all redistribution branches (coherent reward, incoherent 50%, non-reveal 100%,
double-vote 100%, bond won/lost, treasury fallback), integrity (clean, treasury,
overpayment flagged), ownership proofs (deterministic challenge binding all
fields, valid sign/verify, wrong-challenge and wrong-key rejection, garbage
input safety), and the ledger state machine (record/lock/fail/lock-guard,
return/slash/forfeit/redistribute transitions, double-transition rejection,
snapshot round-trip, `applyPlan` end-to-end for upheld and rejected disputes).

The current test suite and gates are listed in the repository `README.md` §11;
the only skipped test by default is the env-gated live elementsregtest proof
(`npm run test:live`).
