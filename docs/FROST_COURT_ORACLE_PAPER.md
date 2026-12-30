# BAO Court: A Just-in-Time FROST Threshold Oracle for Prediction-Market Disputes

**Pablo Denver**

**Artifact:** this repository — the reference implementation, its proofs, and
its audit record. Provenance (normative documents, finding codes, artifact
inventory, review record) is consolidated in Appendix A, so that the body
reads as a paper rather than as a changelog.

**Status:** the protocol layers described here are specified and implemented in
platform-neutral TypeScript, and the test suite and typecheck are green. That
is an engineering statement, not a verification verdict: §13 separates — claim
by claim — what is proven, what is machine-checked within stated bounds, what
is empirically evaluated, and what remains an open obligation (PO-*). Rail
*execution*, cross-client ceremonies, and on-chain phase enforcement remain
host-side or pre-production.
**Audience:** cryptographers, protocol engineers, researchers. We assume
familiarity with Schnorr signatures, Shamir secret sharing, and Nostr.

---

## Abstract

We present BAO Court, a **just-in-time (JIT) threshold oracle** for
prediction-market settlement, extended by universal confirmation into a
panel-backed evidence layer for *every* outcome. Normal markets resolve through a primary
oracle path; when a participant disputes an outcome, a jury of $N$ stake-backed
jurors is drawn by public, verifiable lottery, runs a Pedersen distributed key
generation (DKG) to produce an aggregate BIP-340 public key
$P_{\mathrm{dispute}}$ — with no party ever holding the corresponding secret —
votes under commit–reveal, and produces a **FROST threshold Schnorr
attestation** over the verdict, published as a Nostr kind-39007 event. The
attestation is a *standard* Schnorr signature: it reveals no threshold
structure and verifies against $P_{\mathrm{dispute}}$ with unmodified BIP-340
verification. **Universal confirmation** extends the same machinery to
undisputed settlements: every market outcome — disputed or not — is confirmed
by a juror panel whose bond-witnessed challenge window opens a ×3-per-round
escalation ladder, and a standing epoch cohort's single FROST signature
certifies an entire epoch's verdict cohort through an RFC-6962 Merkle batch
attestation with in-band finality binding (kind 39018). Juror economics are
enforced by a deterministic escrow ledger
with Kleros-style slashing (coherent jurors share the slashed pool; incoherent
jurors lose 50%; non-reveal and double-voting jurors lose 100%), and settlement
is specified for two rails — Lightning hold invoices (social slashing) and
Liquid P2WSH/Taproot escrow (the *spend* is script-enforced; the *verdict* is
attested-spend bound, i.e. procedurally bound and publicly auditable in v1 —
§9.2) — as pure, host-executed protocol math. The jury forms only when a dispute exists (or, for standing
cohorts, once per epoch), so juror capital is
never locked for the lifetime of a market. The reference implementation is
this repository: platform-neutral TypeScript with a deterministic end-to-end
simulation harness that runs the entire pipeline — selection, DKG, voting,
threshold signing, attestation validation, slashing, and both settlement rails
— in one process with no network. Rail evidence is ranked by the environment
that produced it: a result from the **public** testnet4 or signet-public chain
outranks one from the **private signet** that BAO's hosts run. Both priority
rails now carry evidence from that stronger tier: **court-locked, juror-bound
bonds on public testnet4 (2-of-2 court⊕juror P2WSH) and on public Liquid testnet
(a leaf that commits the juror's key and `OP_DROP`s it, so the court slashes
unilaterally)**, each verified by two independent sources and each
*spend*-validated by a signed slash that was deliberately not broadcast (§8.5,
§9, §11.8) — a bond rail that executes and is slashable, not a settlement rail
that is proven. The private signet is used only
where the public chains do not carry the rail today (Lightning, Cashu), and
every result from it is labelled *private signet* so
that a reviewer can weigh it (§11.8). The evaluation methodology is itself part
of
the design: line-checked proofs of six core properties, exhaustive
*reachability* model checking of three of the four ceremony machines on bounded
instances (rosters $n \le 4$, reduced clock universes; the DKG machine is
invariant-pinned only) with **witness-aware** probing — 15 instances,
3,869,232 states, 60,020,684 illegal escalation witnesses dispatched, none
accepted — in-house differential
parity over every critical pure function, a regenerable performance baseline,
statistical corpora of 1,187,000 seeded cases / 3,745,566 assertions, a
three-day fault-injected soak of the host pipeline at 30,000 settlements, two
continuous programs that ran the rails and the ceremony unattended for ~100 hours,
and a ceremony run across real OS processes — first on one host, then across
three separate hosts (all owned by one operator) — plus a
round-by-round cryptographic literature audit. The program also turns on
itself: every round attacks the fixes the round before shipped, and that
re-attack — not an outside reviewer — found seven of its own shipped defects
(a bond-free escalation; a durable inbox a 65-relay delivery could brick; a
ladder bond that priced *membership* rather than *consumption*; a `finalize`
that minted a canonical verdict from a vote ledger it never re-derived; an
identifier encoding, in the transport that carries a challenge onto the ladder,
that gave two different requests one digest, plus a mapping that bound none of
the three claims it forwarded; and a ceremony harness that accused an honest
juror of equivocation for a byte-identical redelivery because it compared
identities by reference). §11.6 states that methodology and §13
labels what it does and does not establish.

**Keywords:** threshold signatures, FROST, distributed key generation,
prediction markets, dispute resolution, Nostr, Bitcoin, Liquid, Lightning.

---

## 1. Introduction

### 1.1 The status quo

Centralized prediction markets concentrate three powers in one operator:
resolution (deciding outcomes), custody (holding funds), and appeal (overturning
resolutions). Even protocols that decentralize custody typically keep a
single-key oracle for resolution and a server-administered fallback for
disputes. Both are single points of failure and compromise.

### 1.2 Desired properties

| Property | Meaning |
|----------|---------|
| **Threshold attestation** | No single party — including the platform — can *produce* a dispute verdict: the verdict is a threshold signature over a group key born in DKG, never held in one place. |
| **Settlement binding** | *Who can release funds once the threshold has spoken.* Three bindings exist and they are not equivalent; the deployed lane is **host-mediated** (the cohort authorises, the host releases — a documented trust point, PO-15). On-chain verdict enforcement (CHECKSIGFROMSTACK on Liquid) was specified there and is now **prototyped**: `BaoCourtEscrow.simf` verifies a FROST aggregate signature over a canonical settlement message by consensus, with a `TIMEOUT` refund — compiled and tested (9/9 matrix), **not deployed** (the on-chain settlement-binding notes, host repo; App. A, S-30). |
| **Self-custody** | Winners claim payouts with their own keys; the cohort's signature is never sufficient on its own. |
| **Censorship resistance** | A timelock refund path exists if the dispute oracle stalls. |
| **Privacy** | On the Taproot judge path, on-chain artifacts reveal no threshold structure: one x-only key and one ordinary signature. This does **not** hold for the legacy P2WSH `M`-of-`N` multisig escrow, which publishes `M`, `N` and every participating key by construction (§9.2). Ballot privacy is limited: v1 ballots are signed by the juror's real key with a roster index; optional v2 pseudonymous ballots remove the public roster index using per-round keys but remain linkable by the host that holds the round-key mapping (§5). |
| **Verifiability** | Jury selection, voting, and attestations are publicly auditable and recomputable. |
| **Availability** | Up to $N-M$ selected jurors may be offline or malicious without stalling signing. Read together with the secrecy bound: fewer than $M$ corrupted jurors reveal nothing about the group key, while $M$ colluding jurors can produce any verdict (§13). |
| **Capital efficiency** | Juror capital is locked only while a dispute is active (or while a cohort epoch is being served), not for a market's lifetime. |
| **Rail portability** | One attestation format drives settlement on multiple rails. |

### 1.3 Why FROST

FROST (Flexible Round-Optimized Schnorr Threshold signatures [1]) yields a
single, ordinary BIP-340 signature from an $M$-of-$N$ group. Against
script-level multisig it offers: one signature and one public key on-chain
(cost and privacy), native tolerance of absentee signers, Taproot/BIP-341
compatibility, and operation over secp256k1 — the curve shared by Bitcoin,
Liquid, and Lightning. Its two-round signing with per-message binding factors
resists the nonce-reuse and rogue-key attacks that plague naive threshold
Schnorr constructions.

### 1.4 Contributions

1. A complete **JIT dispute-oracle protocol**: verifiable stake-weighted
   lottery selection, fail-closed Pedersen DKG with possession-bound
   complaints, roster-bound commit–reveal voting, frozen-verdict FROST
   signing, and a validated attestation format.
2. A **deterministic economic layer**: bond ownership proofs, an escrow
   ledger state machine, and a redistribution plan with a checkable
   conservation invariant.
3. A **dual-rail settlement specification** (Lightning hold invoices; Liquid
   P2WSH/Taproot escrow) in which every value an observer needs is
   recomputable from public inputs, while key custody and broadcasting stay
   with the host. The **settlement binding** between a threshold verdict and the
   spend that releases funds is analysed separately (the settlement-binding
   note, App. A, S-1): three achievable bindings, one shipped
   (attested-spend), one specified and gated and now **prototyped for Liquid**
   (CHECKSIGFROMSTACK, as the `BaoCourtEscrow` covenant — compiled and tested,
   not deployed; App. A, S-30), and the
   cohort-lifetime constraint that decides whether the key in a judge leaf is
   still alive at resolution.
4. A **reference implementation and whole-court simulation harness** with a
   documented audit record (App. A.5) and an evaluation methodology:
   line-checked proofs, exhaustive model checking, in-house differential
   parity, and a regenerable performance baseline (§11) — with its rail
   evidence ranked by the environment that produced it, public testnet4 and
   signet-public above the private signet (§11.8).
5. **Universal confirmation and the escalation ladder** — every outcome
   (disputed or not) confirmed by a juror panel; bond-witnessed challenges;
   a ×3-per-round mass-vote ladder with flip-flop clawback flags and an
   append-only outcome history (§6).
6. **Epoch cohorts and batch attestations** — one DKG and one threshold
   signature per epoch cohort, certifying a whole verdict cohort through an
   RFC-6962 Merkle batch with in-band finality binding (§7).
7. **A self-attacking assurance case** — the verification program treats its own
   fixes as attack surface. Each round re-derives the threat model against the
   code the previous round shipped, grades a finding `EXPLOITABLE` only when a
   test demonstrates the harm, and re-runs the whole battery on the next head.
   It has found its own exploits (r29-1: the escalation bond was bound to the
   case rather than the challenger; r41-1: `finalize` mints the verdict from a
   vote ledger it never re-derives, reachable through `concede`; r8-2: the
   transport that carries a challenge onto the ladder forwards three claims it
   binds none of), its own operational brick (T-1: a 65-relay
   delivery made a durable inbox unrestorable), its own economic hole
   (r30-1: the ladder bond was a membership test, so escalation was a free
   option), its own **wire-canonicalisation** hole (r8-1: one `TextEncoder`
   preimage, two distinct request hashes for what the host dedupes and audits),
   its own **stale evidence** (SOAK-F8: the soak had been silently
   red on `main` for two protocol rounds), and its own **false accusation**
   (r54-1: a byte-identical redelivery was reported as equivocation and an
   honest juror blamed, because the collapse compared parsed payloads by
   reference — §11.6). §11.6 names the method and its
   limits; §13 keeps it in the evidence taxonomy rather than treating it as a
   verdict.
8. **Bond-gated empanelment** — a seat is a *proven key plus a proven bond*.
   A host-supplied check command (`BAO_COURT_BOND_CHECK_CMD`) is invoked once
   per juror after key publication and before the roster is written, with typed
   refusals for every non-proof; a juror that fails loses its seat, and a roster
   that falls below threshold fails closed with no key and no signature (§8.5).
   Identities are provisioned and never regenerated, because a bond is funded to
   a public key — including the refusal of odd-Y keys, whose bond could never be
   spent (§9.2). The rail half is proven on **public** testnet4 and Liquid
   testnet; the private signet is labelled where it is used.

### 1.5 Related work

BAO Court sits between two families: *oracle designs* that put an outcome on a
Bitcoin-family rail, and *dispute systems* that decide an outcome by a panel.
Table 1 compares the obvious neighbours on the axis that matters for each —
what the neighbouring system already gives you, what this design adds on top of
it, and where the neighbour is simply better than what we have shipped. The
last column is deliberately unflattering: every row names at least one property
the neighbour has and BAO Court does not.

**Table 1. Related systems, and the honest comparison.**

| System | What it provides | What BAO Court adds | Where it is better than BAO Court |
|---|---|---|---|
| **Discreet Log Contracts** (Dryja [13]) | A Bitcoin-native oracle design: the oracle pre-commits a nonce, publishes one signature per outcome, and pre-signed contract-execution transactions are selected by that signature. No on-chain oracle footprint. | The *oracle authority itself* is threshold and ephemeral: an $M$-of-$N$ FROST group born in a per-dispute DKG, no party ever holding the key, with the signed message bound to a public tally commitment. The outcome is decided by a jury, not by a named oracle. | **On-chain verdict enforcement is native to DLC**: the chosen execution transaction is checked by script, so no release step is trusted. v1 here is host-mediated (PO-15), with a Liquid covenant prototype that enforces the verdict on-chain but is not deployed or funded (App. A, S-30). DLC tooling is more mature, and a DLC oracle learns nothing about the contract it serves. |
| **UMA optimistic oracle** [14] | Bond-backed assertion + liveness window + escalation to a token-holder dispute vote. A cheap path for undisputed assertions, deployed in production. | Cryptographic finality: the verdict is one ordinary BIP-340 signature under a group key, verifiable by any Bitcoin/Liquid/Lightning stack, plus verifiable lottery selection of the deciding panel and a verdict commitment over the public vote ledger. | **No panel is needed at all** for an undisputed assertion — a liveness window suffices, so UMA has no ceremony-liveness requirement and no per-outcome signing cost. It is live, and its integration surface is far smaller. |
| **Augur** [15] | Staking-based reporting with dispute rounds, and a fork as the ultimate social backstop. | A threshold signature as the verdict artifact (portable to non-Ethereum rails), deterministic and publicly recomputable escrow/slashing math, and a bounded escalation ladder instead of a global fork. | The **fork is a stronger backstop** than a bounded ladder: it cannot be captured by a minority that the ladder's final round happens to favour. Augur is also a full market stack, not only an oracle. |
| **Chainlink OCR** [16] | Off-chain reporting for a node committee: threshold-signed reports, leader change, and production-level throughput engineering. | An **adversarial** selection and accountability layer around the committee: the panel is drawn per dispute by public lottery, and incoherent members are slashed. OCR's committee is permissioned and assumed honest-majority. | Engineering maturity and operational track record at feed scale; OCR is deployed, monitored, and benchmarked far beyond this work. |
| **ROAST** (Ruffing et al. [17]) | Robustness for FROST *signing*: a coordinator plus retry rounds guarantee a signature whenever any $t$ honest signers are reachable, even under asynchrony. | Accountability around signing — roster-bound votes, slashing, public attestations, and an economic layer — plus a jury semantics. ROAST is a signing protocol only. | ROAST **proves a liveness guarantee we do not have**. Here, signing requires $\ge M$ responses inside the window; otherwise the attempt is reselected or refunded (§5, §10.2 I). A ROAST-style coordinator is the natural next step for that obligation. |
| **Kleros** [9, 18] | A Schelling-point juror court: staked jurors, appeal rounds, coherent-juror rewards, and years of live operation. | A **cryptographic verdict** (threshold Schnorr) instead of an on-chain court contract, so one attestation format settles on Bitcoin, Liquid and Lightning rails; deterministic, integer-only slashing plans; batched epoch attestation. | A published evidence standard, a live appeals market, and a much deeper analysis of juror incentives than the sketch in §8.4. |

Beyond the row-by-row comparison, three combinations are, as far as we know,
not offered by any single system above: **(i) a standing-cohort universal
confirmation** — every outcome, disputed or not, carries panel evidence, with
one epoch cohort amortizing the DKG; **(ii) batched attestation** — one
threshold signature certifying an entire epoch's verdict cohort through an
RFC-6962 Merkle batch with in-band finality binding (§7); and **(iii) the
protocol-and-artifact pairing** — the specification, the machine-checked
reference implementation, and this paper's claims are intended to be checked
against each other, with a provenance appendix (App. A) that says where each
claim's evidence lives. None of those three is a strength in itself if the
verification is taken on trust; §13 states exactly how far each is established.

---

## 2. Cryptographic preliminaries

### 2.1 Notation

Let $\mathbb{G}$ be the secp256k1 group of prime order $q$ with generator $G$.
We write scalar multiplication additively: $[x]G$. Lowercase letters are
scalars in $\mathbb{Z}_q$; uppercase are group elements. $H$ is SHA-256.
A BIP-340 public key is the $x$-coordinate of $P = [p]G$, written $P_x$
("x-only"). $\|$ denotes concatenation of length- or domain-delimited fields;
all cross-party hashes in the implementation use length-prefixed,
domain-separated encodings (no concatenation ambiguity, no JSON dependence).

### 2.2 BIP-340 Schnorr signatures

A signature on $m$ under secret $p$ is $(R, z)$ with
$R = [r]G$ for uniform $r \xleftarrow{\$} \mathbb{Z}_q$,
$c = H(R_x \| P_x \| m)$, and $z = r + c\,p \bmod q$.
Verification checks $[z]G \stackrel{?}{=} R + [c]P$.

### 2.3 FROST signing

The group key $p$ is shared by a degree-$(M-1)$ Shamir polynomial $f$ [2];
participant $i$ holds $s_i = f(i)$ and $P = [f(0)]G$. To sign, $\ge M$
participants run two rounds [1]:

1. **Commit.** Each signer samples a nonce pair $(d_i, e_i)$ and publishes
   $(D_i, E_i) = ([d_i]G, [e_i]G)$.
2. **Sign.** With the full commitment set fixed, each signer forms the bound
   nonce $\rho_i = D_i + [H(i, m, \{(D_j, E_j)\})]\,E_i$ and partial
   signature $\sigma_i = d_i + H(i, m, \{(D_j,E_j)\})\,e_i + \lambda_i c s_i$
   ($\lambda_i$ the Lagrange coefficient of $i$ at 0).

The aggregator outputs $(R, \sigma) = (\sum_i \rho_i,\ \sum_i \sigma_i)$, a
standard BIP-340 signature under $P$. Security reduces to the one-more
discrete-logarithm assumption in the random-oracle model [1]; the binding
factor $H(i, m, \{(D_j,E_j)\})$ is what ties every nonce to the exact
commitment set and message, defeating Drijvers-style forgeries [8].

### 2.4 Distributed key generation with possession-bound complaints

Production shares must come from a DKG — no dealer, and no machine ever holds
$p$. The implementation uses Pedersen's DKG [3] (PedPop variant; suite id
`pedpop-v1-experimental`): each participant deals a Feldman-verifiable [4]
Shamir sharing of a random contribution; the group key is the sum of all
constant terms.

The complaint sub-protocol is **possession-bound and victim-authored** (a
ceremony hardening; the complaint-protocol note, App. A, S-2):

> Only the recipient of an actually-received encrypted share may complain
> about it, and the complaint event must be signed by that recipient and
> anchor the accused's share event.

**What an outsider learns, and why possession binding caps it.** A VSS defense
is public, and it publishes an evaluation point of the accused dealer's
polynomial. An outsider who reads the ceremony transcript therefore accumulates
points of honest dealers' polynomials; $t$ points of one dealer's
degree-$(t-1)$ polynomial interpolate that dealer's secret contribution, and $t$
such extractions recover the group key. The attacker never needs a share — only
the *public* transcript. So the security question is how many defenses one
coalition can force into that transcript. Without possession binding, anyone
may file complaints "on behalf of" arbitrary victims, and $m$ colluding parties
can force $t$ defenses against one honest juror at zero cost — enough for the
outsider to interpolate. With possession binding, a complaint must be signed by
the recipient that actually received the share, and each colluder controls
exactly one recipient index; a coalition of $m$ parties can therefore put at
most $m$ points of any honest dealer's polynomial into the public transcript,
so under the honest-majority condition $m + 1 \le t$ the outsider stays
strictly below the interpolation threshold. The same binding removes the
zero-cost ceremony DoS (forged complaints that disqualify honest jurors at no
cost to the attacker).

### 2.5 Encrypted transport

Private protocol messages (shares, complaints, backups) are carried as
NIP-44 v2 [5] encrypted payloads inside NIP-59 gift wraps [6]; unwrap paths
verify the recipient tag, the seal's Schnorr signature, seal-author equality
with the rumor author, and recompute the rumor id (the strict-unwrap
hardening).

---

## 3. System architecture

### 3.1 Roles

| Role | Function |
|------|----------|
| **Primary oracle** | Resolves the market normally (out of scope here). |
| **Juror candidates** | Stake-backed Nostr identities opting in per dispute. |
| **Selected jury** | $N$ jurors drawn by public lottery after the opt-in window. |
| **FROST dispute oracle** | The aggregate key $P_{\mathrm{dispute}}$ — from the jury's JIT DKG, or from the standing epoch cohort (§7.1). |
| **BAO Court** | The dispute layer: evidence, commit–reveal voting, slashing. |
| **Settlement contract** | Output with normal / dispute / refund spending paths. |
| **Winner** | Trader whose key satisfies the winning condition. |

### 3.2 Settlement contract paths

Every market locks funds with three mutually exclusive paths:

- **Path A — normal.** Primary-oracle attestation **and** winner signature
  (host-mediated: the oracle co-signs the spend against its own resolution
  record).
- **Path B — dispute.** FROST attestation under the cohort's group key, then a
  **second** signing session in which that same key signs the *spending
  transaction*; the script requires the winner's signature as well:

  ```
  judge  : <winner> CHECKSIGVERIFY <group> CHECKSIG      (attested-spend)
  refund : <T> CLTV DROP <funder> CHECKSIG
  ```

  The on-chain signature is over the taproot sighash — **not** over the
  attestation message. Binding the verdict to the spend is therefore
  *procedural* in v1: the cohort contributes a spend signature only against a
  valid published attestation whose plan it can reproduce, and every
  `(attestation, planHash, sighash, txid)` tuple is published so the binding is
  auditable. The platform therefore **is** a trust point for release (never for
  the verdict). On-chain verdict enforcement needs CHECKSIGFROMSTACK and a
  creation-time settlement commitment. It is specified and gated in the
  settlement-binding note §2.2 (App. A, S-1) and is now **prototyped** for this
  rail — `BaoCourtEscrow.simf`, a post-dispute covenant (App. A, S-30) —
  compiled and tested, **not deployed**; the deployed lane described above is
  unchanged. See the settlement-binding note §2 for all three bindings, side by
  side.
- **Path C — refund.** After absolute timelock $T$, the funder reclaims.

The conjunction in Path B still says something important — **the cohort cannot
redirect the money**: a threshold signature without the winner's key spends
nothing, and the cohort's signature commits to one exact transaction. What it
does *not* say is that the verdict is checked by consensus. Whoever validates
the attestation before requesting the spend signature is part of the trust base.

### 3.3 Attestation format

A dispute override is a Nostr kind-39007 event whose `sig` tag carries the
FROST signature and whose `p` tag carries $P_{\mathrm{dispute}}$:

```json
{
  "kind": 39007,
  "tags": [
    ["e", "<market event id>", "", "root"],
    ["m", "<market id>"],
    ["p", "<x-only aggregate pubkey P_dispute>"],
    ["outcome", "YES"],
    ["round", "1"],
    ["nonce", "<x-only aggregate nonce R>"],
    ["sig", "<BIP-340 signature R || z>"],
    ["dispute", "<dispute event id>"],
    ["verdict", "<verdict commitment H(DisputeVerdict/v1, …)>"],
    ["e", "<supporting reveal event id>", "", "mention"],
    ["ver", "FROST-BIP340-v1"]
  ],
  "content": "{\"marketId\":\"…\",\"outcome\":\"YES\",\"round\":\"1\",\"message\":\"<signed digest>\",\"disputeEventId\":\"…\",\"verdictHash\":\"…\",\"supportingEventIds\":[\"…\"]}"
}
```

The signed message is exactly

$$m \;=\; H(\texttt{BAO-Court/AttestationMessage/v1} \;\|\; \texttt{marketId} \;\|\; \texttt{outcome} \;\|\; \texttt{round} \;\|\; \texttt{disputeEventId} \;\|\; \texttt{verdictHash})$$

This is a **Nostr message, not a transaction signature**. It proves the verdict;
it cannot by itself move funds (a tapscript `OP_CHECKSIG` verifies a sighash, and
no shipped script verifies an attestation — settlement-binding note §1). The
spend is authorised by a *second* signing session under the same group key whose
message is the sighash.

Each field is UTF-8 **length-prefixed** under a domain tag
(`CanonicalWriter`; `buildAttestationMessage`). Delimiter-joined
concatenation is deliberately rejected: an attacker-controlled `marketId` or
`outcome` could embed the delimiter and alias another field or the dispute
id, so two distinct verdicts would hash to the same signed message. The
dispute event id binds the signature to one appeal, defeating cross-dispute
and cross-market replay.

The `verdict` tag is the **verdict commitment**

$$\texttt{verdictHash} \;=\; H(\texttt{BAO-Court/DisputeVerdict/v1} \;\|\; \texttt{disputeId} \;\|\; \texttt{outcome} \;\|\; \texttt{count} \;\|\; \texttt{sorted supporting reveal event ids})$$

(`hashDisputeVerdict`, canonical length-prefixed, order-independent). It is
computed at tally time — before any nonce is committed — and bound into the
signed message, so the FROST signature certifies **the tally that produced the
outcome**, not just the outcome: an attestation for an outcome that lost the
vote is **publicly detectable** rather than merely suspicious. The signature is
not malformed — it is a valid Schnorr signature over a message that commits to a
tally — so detection is by *recomputation*, and the procedure is public: any
observer re-runs the tally from the published reveal events, recomputes
`verdictHash` under the same domain, recomputes $m$, and compares both against
the `verdict` tag and the signed message. A mismatch means the signers certified
a tally that no honest reveal set produces. What the binding buys is
auditability, not prevention: the signers can still sign a false commitment, and
only the recomputation catches it — which is why the reveal ledger, not the
signature, is the evidence. The supporting reveal event ids ride as
`e`-mention tags, so the recomputation above needs nothing beyond the
attestation itself. The wrapper event
is itself a valid, signed Nostr event from a publisher key; the FROST
signature rides inside, and the consumer-side validator
(`validateAttestationEvent`) checks: event validity, required singleton
tags (including a 64-hex `verdict` tag on kind-39007), `nonce == sig[0:64]`
(the embedded $R$), expected group key / dispute / market, outcome
whitelist, tag↔content agreement, message recomputation against the carried
verdict hash, and the Schnorr signature over $m$ under $P_{\mathrm{dispute}}$.
The v2 extension of this format — in-band finality binding (epoch, tier,
threshold, signer-set root, batch root) and the v1↔v2 dispatch rules — is
specified in §7.3.

### 3.4 Empanelment modes: JIT juries and epoch cohorts

Locking juror capital per market — some markets run for months — is
capital-inefficient and imposes standing-committee liveness requirements.
BAO Court therefore forms the jury and runs the DKG **only after a dispute is
filed**. The dispute event id doubles as the lottery seed input (§4), so the
jury cannot be pre-computed or reused across disputes.

Universal confirmation (§6) adds a second empanelment mode without
reintroducing the standing-committee cost the JIT design avoids: a
*standing epoch cohort* (§7.1) runs the DKG **once per epoch** and reuses
the group key across every confirmation in the cohort's signed validity
window. The cohort key is an oracle key only (§3.2) — it authorises, it never
redirects — cohort members are escrowed and slashed under the same ledger
rules (§8), and rotation is enforced by the signed handoff chain — a stale
cohort cannot outlive its validity window (§7.3).

**The cohort is the only key that can be in a judge leaf.** A JIT dispute key
does not exist at market creation, so a script cannot name it
(settlement-binding note §1.2). That forces a lifetime constraint that is
easy to get wrong: *the market window must fit inside the cohort's epoch* —
formally `resolveBy + settlementSlack ≤ cohort.endsAtSec` — because rotating the
cohort destroys its shares and a script-bound escrow cannot follow the
handoff chain. The market-creation rule and the refusal / shorten /
pre-commit-next-cohort policy ladder are in the settlement-binding note §3.

---

## 4. Jury selection

### 4.1 Seed

$$\mathrm{seed} = H(\texttt{disputeEventId} \;\|\; \texttt{blockHash})$$

where `blockHash` is a confirmed Bitcoin block hash (default: 6
confirmations): publicly observable, unpredictable before mining, and
infeasible to bias without a deep reorg. The selection event publishes the
exact seed and block hash used, so **anyone recompute the draw**
(`verifyJurySelection`) — selection is a proof, not a claim.

Two ordering requirements, and their residual (the economics gap-fills note,
App. A, S-15, §4): **(a)** the seed block **height** must be *derived* from the
candidate-set
freeze height ($h^{*} = h_{\text{freeze}} + \Delta$ with $\Delta \ge 6$), never
selected after a hash is visible — otherwise whoever picks the height picks the
jury; **(b)** the candidate set must be committed before the seed exists. The
irreducible residual is the tip-block option: the miner of block $h^{*}$ can
compute the panel and withhold at the cost of one block reward, so a re-draw is
viable only for disputes above $R_{\text{blk}}/\Pr[X = t-1]$ — in the most
attacker-favourable shipped configuration (45-seat panel, 49 % weight share) that
is $\approx 223$ BTC, i.e. two orders of magnitude above any BAO market. A
$k$-block beacon narrows who can attempt it ($\beta_{\text{mine}}^{\,k}$) but does
not remove the tip's one-block option.

### 4.2 Stake-weighted quadratic lottery

For each eligible candidate $j$ with stake $w_j$:

$$r_j = \frac{\mathrm{uint32BE}\big(H(\mathrm{seed} \| \mathrm{pubkey}_j)\big)}{2^{32}}, \qquad \pi_j = \frac{-\ln r_j}{\sqrt{w_j}}$$

The jury is the $N$ candidates with the **smallest** $\pi_j$; exact ties break
by pubkey ascending (insertion-order independent, fully reproducible).

**Reconciliation with the code — three details the formula hides.** (i) The
stake path evaluates $\pi_j = -\ln(r_j)/\sqrt{\max(1, w_j)}$: the $\max(1,\cdot)$
floor stops a zero-stake candidate from producing an infinite priority, and it
is the only structural difference between the formula above and
`quadraticPriority`. (ii) The optional reputation mode of §4.4 replaces
$\sqrt{w_j}$ with a caller-supplied
weight $w_j$ and evaluates $\pi_j = -\ln(r_j)/w_j$ (`weightedPriority`) — the
same exponential clock, a different rate function; the paper's $\sqrt{w_j}$ is
the *stake default*, not the general case. (iii) $r_j$ is clamped away from the
boundary before the logarithm ($r \le 0 \mapsto$ the smallest positive double,
$r \ge 1 \mapsto 1-\epsilon$), so no priority is ever infinite or NaN.

**The draw is 32 bits wide, and $\ln$ is engine-defined.** Two consequences,
stated because they bound the reproducibility claim. First, with $2^{32}$
values, distinct candidates can share an $r_j$; the deterministic pubkey
ordering of the tie-break is what makes the outcome well defined, and a
collision is visible in the published selection event. Second, $-\ln$ is
evaluated in IEEE-754 double precision, and ECMAScript does not require
bit-identical `Math.log` results across engines, so a near-tie can in principle
be ordered differently by two conforming engines. The first four bytes of each
candidate's SHA-256 digest — the input to $r_j$ — are exactly reproducible, so
such a divergence is *detectable* by recomputation — but bit-exact cross-engine
ordering is not established, and we register it as an open obligation (PO-17)
rather than claim cross-engine determinism.

**Proposition (exponential race).** *For uniform independent $r_j \in (0,1)$,
the first $N$ order statistics of $\{\pi_j\}$ sample candidates without
replacement with per-draw probability proportional to $\sqrt{w_j}$.*

*Proof sketch.* $-\ln r_j \sim \mathrm{Exp}(1)$, so
$\pi_j = (-\ln r_j)/\sqrt{w_j} \sim \mathrm{Exp}(\sqrt{w_j})$. The minimum of
independent exponentials is won by $j$ with probability
$\sqrt{w_j} / \sum_k \sqrt{w_k}$; the race repeats memorylessly for each
subsequent rank — precisely sampling without replacement at rates
$\sqrt{w_j}$. ∎

Quadratic weighting makes a **single identity's** selection probability
concave in its own stake: a juror with $4\times$ stake is only $2\times$ as
likely to serve. That is a real price on *concentrated* capital, but it is not
a price on *partitions* of it. A capital holder who splits $w$ across $k$
eligible identities has aggregate weight $k\sqrt{w/k} = \sqrt{k}\sqrt{w}$ —
exactly a $\sqrt{k}$ gain for the same capital — and because the
$1\%$-of-volume eligibility floor (§4.3) caps $k$ at
$\lfloor w / 0.01V_m \rfloor$, the achievable weight at that ceiling,
$w/\sqrt{0.01V_m}$, is **linear** in stake. Quadratic weighting is therefore
anti-plutocratic only while identities are indivisible; **the Sybil price is
carried by the admission filters of §4.3** (web-of-trust score, account age,
confirmed stake commitment, category match), whose per-identity cost is
non-purchasable, not by the exponent. Exponents are a transaction cost on
splitting; the filters are the defence. Full derivation and the corrected
statement: the economics gap-fills note (App. A, S-15, §5).

### 4.3 Eligibility filters

Minimum web-of-trust score, minimum account age, minimum stake capacity,
market-category match, stake capacity ≥ 1% of market volume, confirmed stake
commitment (a *present* commitment that is not confirmed excludes the
candidate — fail-closed), and exclusion of pubkeys from a previously failed
selected set (reselection hygiene).

### 4.4 Zero-stake reputation mode

Phase-0 deployments may run vetted juror pools without stake: `selection.ts`
accepts an optional pure `weightFn` (reputation weights in place of
$\sqrt{w_j}$) and a `zeroStakeAllowed` gate-waiver that lifts the
stake-capacity floor of §4.3. Both are fail-closed: a negative or
non-finite weight rejects the candidate, a zero weight opts them out
entirely, and the waived gate is an explicit parameter, never a silent
default. The default draw path is byte-identical when no `weightFn` is
supplied, and `verifyJurySelection` round-trips both modes — the draw stays
publicly recomputable either way. Stake-less weights weaken the Sybil price
of §4.2; they are a deployment-phase choice gated by the host, not a
protocol default. The statistical correctness of the weighted draw under
both modes is differentially parity-tested (§11.3).

---

## 5. The dispute pipeline

Steps 1–8 below are the *dispute* path. Universal confirmation (§6) runs the
same panel machinery for undisputed cases too: the proposal under
confirmation is the primary oracle's outcome, confirmations are public
endorsements, and only a bond-witnessed challenge opens the ladder. Both
paths end in the same verdict-hash domain, so one attestation format (§3.3)
serves both.

1. **Dispute.** The challenger posts kind 38025 with evidence and a
   bond-locked stake (ownership proved per §8.1) within the dispute window.
2. **Candidacy.** Stake-backed identities opt in with kind 39001.
3. **Selection.** After the opt-in window, kind 39002 publishes $N$ jurors
   and $K$ backups with the seed (§4).
4. **DKG.** Selected jurors run the Pedersen ceremony of §2.4 (kind 38031
   commitments, kind 39003 encrypted shares, kind 38032 possession-bound
   complaints). Disqualification aborts the attempt; the Court reselects
   from backups rather than degrading the ceremony. A group key is computed
   only over a roster whose *every* member's commitment and share verified —
   a threshold-sized subset would derive a *different* group key and split
   the Court.
5. **Vote.** Jurors commit (kind 39004; `H(outcome \| salt)`) then reveal (kind 39014).
   Exactly one commitment per roster index; a reveal counts only against the
   juror's own earlier session-bound commitment; ties break deterministically
   (lexicographic); the tally reports `invalidReveals` as slashing evidence
   instead of throwing. By default (v1) a ballot is signed by the juror's real
   key and carries its roster index. The optional **v2 pseudonymous ballot**
   form signs the same commit/reveal payload with a per-`(dispute, round)`
   round key and carries no roster index; the coordinator receives the
   real-juror → round-key mapping from a host-injected resolver
   (`resolveJurorRoundKeys({ disputeId, round, selected })`), authorises the
   round-key author, and maps the ballot back to its roster slot for the tally
   and bonds. The mapping is never published. v2 is pseudonymous against
   third parties, not anonymous: the host can link a round key to its juror
   while the round is active, and the selection event may still name the
   selected roster. Mixed rosters tally; a v2 ballot that carries a `juror`
   tag is rejected (`docs/PSEUDONYMOUS_BALLOTS.md`).
6. **Sign.** $\ge M$ coherent jurors run FROST (kind 39005 commitments,
   kind 39006 reveals/partials) over the *frozen* verdict. One nonce
   commitment per signer per attempt; equivocation aborts with blame.
7. **Attest.** Any observer aggregates and publishes kind 39007 (§3.3).
8. **Settle.** Watchers validate the attestation and route the override;
   the winner claims via Path B.

Default phase timings (host-configurable): dispute 1 d · opt-in 1 d ·
selection 2 h · DKG 1 d · vote commit 12 h · reveal 12 h · signing 12 h ·
claim 7 d → refund. *Production hardening item:* these deadlines must also be
enforced by the settlement contract (so a late attestation cannot unlock
funds after the refund locktime), not only by the coordinator.

**What commit–reveal buys, precisely.** It stops *copying*: commitments are
binding, so a juror cannot wait to see the emerging majority and herd into it.
It does not stop *buying*: a briber who pays for a chosen outcome can verify
compliance from the reveal, and no phase structure prevents that. Vote buying is
therefore priced by the slashing layer (§8) and made observable by the public
reveal ledger — not prevented by the commitment scheme.

---

## 6. Universal confirmation

The dispute pipeline of §5 covers the *dispute* path only — the
overwhelming majority of markets, those nobody disputes, would otherwise
rest solely on the platform's primary-oracle attestation. Universal
confirmation (the universal-confirmation design proposal, App. A, S-3) closes
that gap: **every market outcome — disputed or not — is confirmed by a juror
panel**, so the court produces positive evidence for every settlement and the
primary oracle becomes a proposal the panel can uphold or overturn, not an
unappealable fiat.

### 6.1 The confirmation machine

`courtConfirmationMachine.ts` is a pure, fail-closed reducer for one case:

```
confirm_open → confirm_closed → challenge_window
  ├─ (no challenge) → fee_settlement → final
  └─ (challenge)    → ladder_pending → ladder_vote_open →
                       ladder_vote_closed → resolve_round ─┐
         ┌─────────────────────────────────────────────────┤
         ├─ (last permitted round) → fee_settlement → final
         └─ (rounds remain)        → round_resolved
                                      ├─ concede  → fee_settlement → final
                                      └─ escalate → ladder_pending (next round)
```

- **Confirmations are public endorsements.** No commit/reveal — the
  confirmation hash (`hashCourtConfirmation`) binds the session, the
  proposal, and the roster index, so a confirmation is the juror's own
  attributable, non-replayable signed statement.
- **The confirmation quorum defaults to the roster supermajority.** The
  factory's `confirmQuorum` default is $\lceil 2N/3 \rceil$ (4-of-5, 10-of-15,
  30-of-45, 90-of-135) — not 1. A host may configure a smaller quorum (the
  shipped 3-of-5 rollout is such a policy), and the machine then records
  `quorumBelowSupermajority: true` in its state so a policy layer can gate on
  it. The capture cost of both choices is tabulated in App. A, S-15, §1.3: the
  one-confirmation default captured most of the time at every plausible
  adversary weight share, and the shipped 3-of-5 captures several times more
  often than the $\lceil 2N/3\rceil$ standard the threat model names.
- **The challenge window is bond-witnessed.** A challenge must carry a
  verified bond witness: the host verifies the bond *before* dispatching the
  event, and the reducer binds the witness hash so any observer can
  re-verify it. A challenge without economic backing cannot open the ladder.
- **The ledger barrier.** Before value moves — at `resolve_round` (which
  steers clawbacks) and at `finalize` — the machine re-derives the
  confirmation and outcome ledgers canonically
  (`assertValidConfirmationLedger`, `assertValidOutcomeHistory`):
  consecutive 1..k round numbering, ballot closure of every recorded
  outcome, unique well-formed winner event ids and winner indices. A
  hand-restored or edited snapshot cannot direct clawbacks at arbitrary
  indices (the barrier is pinned by the ledger-restore finding recorded in
  App. A.3). Since v0.14.0 the barrier at `finalize` is **three** ledgers, and
  the third one is the one the verdict is built from: the **mass-vote ledger**
  (whose winning event ids are the verdict hash's evidence set) is re-derived
  like the other two, and the verdict is no longer read from the pending field
  but **derived** from the deciding round's append-only `outcomeHistory`
  record — round number, majority outcome and the exact winning-id multiset
  must all agree, and `upheld` is derived (`record.outcome ===
  proposedOutcome`) instead of copied. That closes **r41-1** (App. A.3):
  `concede` was a legitimate route into a `finalize` that validated every
  ledger *except* the votes, so a restored snapshot could settle the losing
  side of a case with a canonical, publicly verifying hash — and could even
  finalize on an outcome (`MAYBE`) that no ballot in the case was allowed to
  name. The derivation is a re-derivation, not a new restriction: a 40-flow
  walk (both bond policies × both escalation authorities × depths 1–5 ×
  never-challenged and challenged-to-the-cap) finalizes identically and mints
  identical hashes (App. A, S-23).
- **The residual a state machine cannot close.** A snapshot that rewrites the
  vote ledger, the matching history record *and* the pending verdict together
  is still accepted, because all three are state and the machine's only record
  of what a panel did is that state. Provenance is signatures over the
  ballots, which `accept_mass_vote`'s **caller** checks; the machine's boundary
  is therefore "the host authenticates the event stream before dispatching",
  stated in the module and pinned as a test that asserts the accepted
  consistent forgery *and* the two cheaper forgeries it excludes (r41-2, App.
  A.3). The closure path is a per-round vote commitment carried by a signed
  attestation; until then the host's admission check is the anchor.
- **Fail-closed creation and restore.** Rosters below 3 members are rejected
  at creation (the confirmation quorum and round-panel semantics presuppose
  a panel); every restore re-verifies the same invariants; states are
  deep-frozen and every illegal event throws the machine's own typed error
  (§11.2 — zero raw throws across the model-checked state space).

### 6.2 The escalation ladder

A challenged case runs *mass-vote ladder rounds*: round $r$'s panel votes
publicly with the vote machine's commit–reveal and UTF-8 tie-break
semantics (§5, steps 5–6), and the majority outcome against the proposal
decides. Round panels grow host-side — reference sizes r1 = 15, r2 = 45,
r3 = 135 (×3 per round; FROST-subset selection is host policy, the machine
tracks rounds and votes) — and `maxLadderRounds` (default 2, bounded 1..5)
caps the round count. Escalation is **explicit, and the caller is whoever the
deployment authorises**: after a non-final round resolves, the machine parks in
`round_resolved`, where a caller plays `escalate` (next round) or `concede` (the
current outcome becomes final) — the machine never auto-escalates and never
auto-concedes.
`open_ladder_round` may carry an expanded per-round roster (a superset of
the previous round is *not* required); mass votes validate against the
round panel, and round rosters re-verify at the close/resolve ledger
barrier. **In the host deployment, escalation is not the operator's to
grant.** The confirmation spec makes `escalate` a **bonded
challenger's right** (ESC-RIGHT-1…5): while the challenger's window is open
the host may neither escalate nor concede, and operator discretion is
break-glass only (`BAO_COURT_HOST_ESCALATION`, default off). **The protocol
machine now verifies that authorisation itself** (INV-ESC-1…9,
`docs/FORMAL_INVARIANTS.md` §5.9): `escalate` carries an authority witness
(`authority`, `challengerIdx`, `challengerPubkey`, `requestHash`,
`bondProofHash`, `roundIndex`, and — since v0.13 — `roundBondProofHash`), and
the reducer — not the host API — refuses an unwitnessed escalation, a witness
for any round other than `ladderRound + 1`, a challenger outside the case
roster, a bond hash the case never accepted, a bond hash accepted from a
*different* challenger, a host escalation outside the frozen break-glass
policy, and (on a case created with `requireRoundBond`, default **off** for
compatibility) a rung that arrives without its own consumed bond. The accepted
witness is appended to `escalationLog`, which `finalize` re-verifies
(INV-ESC-8). A host that bypasses its own endpoint therefore no longer holds the
appeal power. **The escalation transport, and what it must bind (v0.14.0).** The witness the
reducer demands has to arrive from a client, and until v0.14.0 the artifact a
challenger could actually *submit* had no field for it: the host's escalate
body was an `additionalProperties: false` object without a round-bond
property, and the request-hash preimage omitted it too — so a strict case's
escalation was refused no matter what the client sent, and two *different*
round bonds would have hashed to one request hash (H-6). `courtEscalationRequest.ts`
is the versioned wire codec that closes the order-of-operations problem:
`build` (validate + normalise), `serialize`/`parse` (canonical JSON, strict
about unknown fields — a silently dropped field *is* the defect), a
**domain-v2** request hash whose preimage binds the round-bond witness
(`'-'` sentinel for its absence), and `escalationRequestToMachineEvent`, which
produces the reducer's `escalate` event field for field. The split it enforces
is the protocol's own: the wire supplies the challenger's claims
(`challengerPubkey`, the membership bond, the per-round bond, the signed event
id and timestamp); **the case supplies everything the challenger must not
choose** — `challengerIdx`, `roundIndex`, and `now`.

That split was the round-8 finding, because forwarding a claim is not binding
it (r8-2). The mapping filled `challengerIdx` from the bond owner and then
passed the wire's `challengerPubkey` through uncompared, so a bonded
challenger could write **another juror's pubkey** into the append-only
`escalationLog` — the audit artifact hosts read to attribute misconduct and
price fees; `roundIndex` is derived from the case, so a request signed to
escalate past round 1 was accepted at round 3 (replayable on every rung of a
legacy case, where nothing is consumed); and `caseId` was in the hash but never
compared with the case being escalated. The mapping now **requires** the host's
binding — `{caseId, authenticatedPubkey}`, the case the host *routed on* and
the pubkey NIP-98 *proved* — and refuses a request that disagrees with either,
or whose `round` is not the round being resolved. Only the adapter can hold
that binding: a case id and an authenticated key are host facts, not
state-machine facts (the reducer has indices, no pubkeys, and no case id at
all). Source-compatible, behaviour-breaking by design: a three-argument call
now throws instead of minting an unbound escalation.

Two properties of the ladder are *economic*, not structural, and
are specified separately: the challenge bond is a **consumption** test per
round, not a membership test (v0.13.0, §8.4), and the ladder depth a deployment
may price is derived from its measured accuracy rather than chosen
(`deriveMaxLadderRounds`, §8.4). What remains open is
the symmetric witness on `concede` (the challenger's own signed concession,
ESC-RIGHT-3), which v1 still leaves to the host API.

### 6.3 Clawbacks, flip-flop flags, and outcome history

Two clawback rules price confirmation errors, both append-only and
idempotent:

- **`overturned_confirmation`** — when a round overturns the proposal,
  every confirming juror is flagged for clawback, exactly once (no
  duplicates on repeated overturns).
- **`round_flip`** — when round $r$'s winner differs from round $r{-}1$'s
  winner, round $r{-}1$'s *majority* voters are flagged: they followed an
  outcome the next panel rejected. Flags dedupe per
  (index, reason, round).

The append-only `outcomeHistory` records every round's
`{round, outcome, winnerEventIds, winnerIndices}` for host-side reputation
scoring (final-round weight 1.0, earlier rounds 0.5 — scoring itself is
host policy, §7.4). **Finality:** the verdict at `finalize` is the *last
resolved round's* winner, backed by that round's winning-vote event ids
(or the confirmation ids when the case was never challenged) — computed
under the same `hashCourtVerdict` domain as the mass-vote and dispute
paths, so kind-89 attestations reference it unchanged. (Attestation kinds:
**kind 89** for normal/confirmation verdicts, **kind 39007** for dispute
overrides — the validator accepts both, §7.3.) The verdict is *derived from
this record*, not read from a pending field (§6.1, r41-1): the history is the
machine's independent commitment to the deciding round — written by
`resolve_round` in the same transition as the tally — so a vote ledger that
disagrees with it is provably not a machine-produced state. Two consequences
worth stating: a tally over a forged ledger is consistent with *itself* (one
forged YES ballot makes YES the majority), which is why the history and not the
tally is the derivation source; and `upheld`, absent from the hash preimage,
can no longer be flipped without changing the outcome it describes.

### 6.4 Monotonic clock ledgers

All four ceremony machines — vote, confirmation, signing, and DKG — keep a
monotonic clock ledger: `latestTimestamp` in state, and every time-bearing
event must satisfy `now ≥ latestTimestamp` (typed rejection otherwise;
`abort` carries no clock and leaves the ledger unchanged). A replay of
stale-timestamped events into a restored snapshot is therefore
inadmissible (the clock-ledger finding recorded in App. A.3), and the property
is checked on *every edge* of the model-checked state space (§11.2).

---

## 7. Epoch cohorts and batch attestations

Universal confirmation creates a volume problem the dispute-only design
never had: one attestation ceremony per case does not scale to thousands of
settlements per day, and a full DKG per case would make ceremony cost the
dominant expense of *normal* operation. Two mechanisms address it: standing
**epoch cohorts** amortize the DKG, and **batch attestations** amortize the
signature.

### 7.1 Standing epoch cohorts

An epoch cohort runs the Pedersen DKG (§2.4) **once per epoch** and reuses
the group key across every confirmation in the cohort's validity window.
The cohort record (`epochCohort.ts`) is the publicly verifiable anchor: it
binds the epoch id, cohort index, group pubkey, threshold, roster size,
validity window, and crypto suite into one canonical hash under
`BAO-Court/EpochCohort/v1`, referenced by session parameters, attestations,
and handoff events. Rotation rules are encoded in the module — the rest is
host policy:

- epochs are sequential (`epochId` increments by one);
- a rotation to the *same* group key is rejected — rotation that does not
  change the key is a no-op, not an epoch;
- the new cohort's window must start strictly after the old cohort's window
  started (time moves forward);
- `hashCourtEpochHandoff` (`BAO-Court/EpochHandoff/v1`) binds old cohort →
  new cohort, so any validator can resolve a historical epoch's key from
  the signed handoff chain.

Standing cohorts are capped at 300 participants (201 recommended): the
unanimous-roster DKG rule of §5 step 4 is preserved — the epoch group key
is computed only over a roster whose *every* member's commitment and share
verified.

### 7.2 Batch attestations (kind 39018)

A kind-39018 batch attestation lets **one cohort signature certify an
entire epoch's verdict cohort** (`batchAttestation.ts`):

- **RFC-6962 Merkle tree** over `hashCourtVerdict` leaves, fully
  domain-separated (`BAO-Court/BatchLeaf/v1` leaves, `BatchNode/v1` internal
  nodes), with the RFC-6962 unbalanced split ($k = 2^{\lfloor \log_2(n-1)\rfloor}$)
  so roots are identical across independent implementations; sorted-leaf
  determinism with duplicate rejection; unbalanced-split shape stability;
  at most 10,000 verdicts per batch (bounds tree/proof recursion).
- **Signed manifest** under `BAO-Court/BatchManifest/v1` binding
  (epoch, cohort, batchIndex, count, root, finalizedAt) — the threshold
  signature covers the manifest, and the manifest covers the tree.
- **Inclusion proofs.** Any observer verifies a single case's inclusion
  with an $O(\log n)$ authentication path (`verifyCaseInBatch`) — the
  Merkle fold is negligible (~14 node hashes) and one Schnorr verification
  (~1.3 ms, §11.4) dominates, so per-case verification cost is *flat* from
  10 to 10,000 leaves. Full proof sets are generated in $O(n)$ node hashes —
  about 450× faster than the naive per-leaf construction at the 10,000 cap
  (§11.4).
- **Fail-closed validation.** The event validator checks the full Nostr
  serialization (event-id recomputation binds the wrapper), the manifest
  hash, and the root, and returns typed `{valid: false, reason}` for
  tampered or malformed protocol data — only malformed *call arguments*
  throw.

### 7.3 The v2 finality binding

Batch attestations only make sense if a *stale* artifact cannot satisfy
*current* policy. The v2 attestation message
(`BAO-Court/AttestationMessage/v2`, version byte `0x02`) extends the v1
signed message of §3.3 with **in-band finality binding**: `epochId`, `tier`,
`threshold`, `signerSetRoot` (a canonical sorted-index commitment under
`BAO-Court/SignerSet/v1`), optional `attempt`, and optional
`batchMerkleRoot` — carried as Nostr tags *mirrored in content* and bound
into the signed message, so a validator recomputes rather than trusts
them. The dispatcher `validateCourtAttestation` routes on the `epoch` tag
(v2) versus the frozen v1 path, and **refuses the downgrade**: v2-only
finality policy (expected epoch, minimum tier/threshold, signer-set root,
batch root, full signer set with `length === threshold`) requested for a
v1-shaped event fails closed — a stale v1 attestation can never satisfy
policy it never met. Consumers pin policy through the validation context
(`expectedEpoch`, `minTier`, `minThreshold`, `expectedSignerSetRoot`,
`expectedBatchMerkleRoot`, and the group pubkey); a present-but-empty pin
is invalid, never silently disabled (the empty-pin finding, App. A.3). The
**caller-pins-not-the-event** rule is a documented trust assumption, not a
mechanism: an unpinned consumer accepts any valid signature from any group
key, so consumers MUST pin the expected group key — for dispute
attestations, the empaneled cohort's key (§7.1).

### 7.4 Retention and SLA are host-side

The court package contains protocol math only — no storage, no clocks of
its own, no business policy. The operational layers around it are
host-side services built on the court's protocol events and are
deliberately *not* part of this specification: summons/ack SLA tracking
(kind-39008 acks), the retainer-grade composite SLA score (ack rate
discounted by observed participation, so an auto-ack farmer tops out at a
0.5 floor), the append-only juror-pool fee ledger, and the nightly
retention service that batch-deletes terminal bookkeeping rows while never
deleting live deadlines, unacked or unparticipated summons, open SLA
incidents, or the money ledger. The paper treats these as deployment
policy; their correctness obligations (append-only money records,
fail-closed over-debit, network-namespaced epoch ids) are pinned by the
host's own adversarial suite (the host-side mechanism audit).

**Consumption obligations for the composite.** The 0.5 farmer floor is a
*cap*, not a pass mark: the soundness of the composite depends on two host-side
obligations that must travel with every deployment that uses it. (i) **The retainer/retention
threshold MUST be set strictly above 0.5** — at a threshold ≤ 0.5 the floor
is decorative and a zero-participation ack farm passes. (ii) **The
"participation" definition is a pinned host duty** — the composite is only
as game-resistant as the event rule that counts a participation, and
because the metric is linear, published, and monotone, a threshold-sitting
juror will optimize participation to exactly the cheapest clearing rate
(Goodhart). The composite prices *attendance*, not coherence: a juror who
acks and votes in everything but votes wrong keeps SLA 1.0, with wrongness
priced only by the slashing layer when an overturn materializes — that
residual is named rather than closed, and its equilibrium analysis is
registered as PO-1 (RS-9 in the review register, App. A, S-6).

---

## 8. Escrow lifecycle and slashing

Full specification: the escrow-and-slashing note (App. A, S-4). All amounts are
integer satoshis; every function is pure; any observer recomputes the same plan.

### 8.1 Bond ownership proofs

A depositor proves control of the claimed bond UTXO with a BIP-340 signature
over a deterministic, domain-separated challenge:

$$\text{challenge} = H(\texttt{"BAO-Court/BondOwnership/v1"} \;\|\; \texttt{txid} \;\|\; \texttt{vout} \;\|\; \texttt{disputeId} \;\|\; \texttt{jurorPubkey} \;\|\; \texttt{nonce})$$

Binding txid, vout, dispute, juror, and an anti-replay nonce makes proofs
non-replayable across disputes and candidates. Combined with on-chain bond
verification (unspent, amount, script, confirmations), this closes the
"self-attested UTXO" gap: a candidate must *own* the output, not merely name
it.

### 8.2 The ledger

`EscrowLedger` is a serializable state machine per deposit
(`disputeId|purpose|pubkey`):

```
pending ──lock(proofOk)──▶ locked ─┬─▶ returned        (coherent, bond won)
    │                              ├─▶ slashed_50      (incoherent)
    └─(proof rejected)──▶ failed   ├─▶ slashed_100     (non-reveal, double-vote, bond lost)
                                   └─▶ redistributed   (pool transfer executed)
```

Invalid transitions throw; snapshots are JSON-safe. **No sats move inside the
package** — rail execution is the host's (§9).

### 8.3 Redistribution

Let $s$ be the per-juror stake, $B$ the dispute bond, $C$ the coherent set,
and define slash fractions $\alpha_I = 1/2$ (incoherent),
$\alpha_N = \alpha_D = 1$ (non-reveal, double-vote). The slashed pool is

$$P = \sum_{j \in I} \big(s - \lfloor s/2 \rfloor\big) \;+\; \sum_{j \in N \cup D} s \;+\; B\cdot\mathbb{1}[\text{dispute rejected}]$$

Each coherent juror receives $s + \lfloor P / |C| \rfloor$; the integer
remainder $P \bmod |C| < |C|$ is dust. If $|C| = 0$ and $P > 0$, the entire
pool routes to the treasury record (a fail-closed dust guard — no plan may
leave value unassigned). The disputer's bond is returned iff the dispute is
upheld. `verifyRedistributionIntegrity` checks conservation — *every
deposited sat is returned or accounted as dust* — so a faulty slash event is
rejected before any host acts on it.

### 8.4 Game-theoretic reading

The design follows the Kleros Schelling-point model [9]: voting with the
eventual majority is the focal strategy, so honesty is incentive-compatible
provided (i) the slash exceeds the bribe a juror can capture, and (ii)
selection is unpredictable (§4). The 50%/100% split distinguishes *wrong*
from *absent or equivocating*: incoherence may be honest error; non-reveal
and double-voting are protocol violations and are priced accordingly.

**The escalation bond is a consumption test, not a membership test.** A witness
is a structural guard; it says nothing about what the ladder *costs*. The
economic re-verify of the post-fix layer found that v0.12's witness admitted any
bond the challenger had ever posted, so one payment authorised every rung
($\Delta C_{r+1} = 0$ for every $r$) — escalation was a **free option** worth
$\sum_{r} 3^r b_0 = 363\,b_0$ at the protocol cap. Measured: the unmerited
challenger's burn fell from −2.40 % to −1.86 % of $V$ at the shipped cap
($R = 2$) and to −0.543 % at the protocol cap ($R = 5$, i.e. 77.4 % of the
deterrence gone), and the venue-cost ÷ griefer-loss ratio rose from 0.86× at
$R = 2$ to 54.1× at $R = 5$ ($c_s = 500$). v0.13.0 makes the bond a **consumption**
test: the witness carries `roundBondProofHash`, the reducer refuses a missing
per-round bond on a strict case (`requireRoundBond`, default off so existing
cases keep v0.12 semantics), a relabelled membership bond, and a hash an earlier
round already consumed, and `assertValidEscalationLog` re-derives all three
rules at `finalize` so a restored snapshot cannot re-open the option
(INV-ESC-9; App. A, S-18). The price curve is the specification's
$\Delta C_R = 3^R b_0$ on top of the challenge bond — cumulative
4 / 13 / 40 / 121 / 364× at $R = 1..5$ — and *the amounts stay host policy*,
which the machine cannot see.

**Uniqueness is not ownership (r40-3).** The consumption rule above makes the
witness *distinct*; it does not make it *unforgeable*, because a witness derived
from public data is first-come-first-served. A non-owner who registers the
payer's derivable hash first holds the only escalation right for that round and
locks the payer out — the mirror image of r38-1 (which stopped one payment
buying N challengers' standing), and the reason the reducer's strongest
available predicate is distinctness over strings, never "paid by this actor".
Binding a witness to its payer is a *signature* check: the host verifier must
bind it to the event author, and the `accept_challenge` pubkey change (v0.14)
is what lets the snapshot carry the actor rather than only the index. Registered
with owner and trigger (App. A.3, r40-3).

**The ladder cap is derived, with a flip-round subtlety.** A deployment's
admissible depth is a function of its measured accuracy, not a preference:
`deriveMaxLadderRounds({a_f, ρ, β})` returns the largest depth with
$E[\pi](d) < 0$ strictly — the integer inequality
$R\cdot D^d < A^d\cdot(R+B)$ (with $a_f = A/D$, $\rho/\beta = R/B$) evaluated
exactly, not the real-valued $\lfloor \ln(\rho/(\rho+\beta)) / \ln a_f \rfloor$,
and clamps it to the machine ceiling (5) — 6 / 4 / 2 at
$a_f = 0.90 / 0.85 / 0.75$, hence 5 / 4 / 2 once clamped (R52: the two agree
everywhere except at an exact-integer boundary, where the log form named the
*break-even* round). **Boundary semantics:** the returned depth is the largest
*strictly* profitable-to-refuse depth; the break-even depth is not included.
`deriveLadderFlipRound` returns the first round that is *not strictly
unprofitable* — profitable, or exactly break-even — (7 / 5 / 3 at the same
accuracies), which is exactly **one above** the safe bound even when the
boundary is an integer, so alerting on the flip round is one round late and the
cap must be derived from the safe bound while the flip round is used only as an
alert. Both functions are pure, published, and pinned to the numbers of the
economics re-verify (App. A, S-21 §1.5) plus an exact-integer property grid
(`__tests__/ladderBoundExact.test.ts`).

**The rule reads the *realised* $\beta$, so a constant-$\beta$ gate drifts
(H-1).** `deriveMaxLadderRounds` is scale-free — the verdict depends only on
$\rho/(\rho+\beta)$ — but the $\beta$ it needs is the bond over the exposure the
ladder is actually used against, *now*, not at creation. A host that prices its
gate with constants ($\rho = \beta = 0.03$ are the shipped values) is
conservative only while $V$ is frozen. At a fixed 10,000-sat bond on a
200,000-sat market $\beta = 0.05$: the package's safe cap is 5 and the gate says
4, i.e. stricter than the rule — safe. Let $V$ reach 1,000,000 through liquidity
additions the host explicitly permits and $\beta = 0.01$: the safe cap is **1**
while the gate still blesses **4**, three rungs that are profitable for an
unmerited challenger. That is r40-4's harm one parameter over, and the ratio is
why it is a drift and not a units bug. The gate must re-price at escalation from
the frozen bond over the *current* exposure, and $\rho$ — which has no
derivation anywhere, only an assumed accuracy that governs a different quantity
— must be exposed or documented with the same standing as the assumed juror
accuracy (App. A.3, H-1).

**A frozen depth is a promise; a clamp is a ceiling (H-3, H-5).** A host that
inherits legacy markets has to bound their depth after the fact; the mechanism
backs it by writing `min(configured, derived)` into the row and clamping again
at *read* time. Three properties of that shape are obligations rather than
details. (i) **Every consumer must read the clamped value** — a capacity or
liquidity gate that reads the row directly prices a rung the ladder will refuse
to seat, and because a deeper `maxLadderRounds` *raises* the derived economic
cap, the asymmetry re-opens r30-2's capital-invariant violation from the other
side: at $a_f = 0.75$ a row frozen at 3 is served as depth 2 (45 seats, 101,250
sats) while the gate still prices depth 3's 135 seats. (ii) **The write should
carry the configured depth** (or an explicit operator action must re-widen it):
writing the clamped value turns a transient environment typo into a durable
freeze that raising the variable does not undo. (iii) $derivedCap = 0$ means *no
depth is safe* — flooring it to depth 1 serves the most profitable rung where
the honest behaviour is to refuse the ladder. All three are host-side, and they
must land with the arithmetic of H-1 rather than after it (App. A.3,
H-3/H-5).

**Two corrections the re-verify forced, in opposite directions.** (i) The review
that prompted it assumed a weaker-than-supermajority confirm quorum *loosens*
the economic cap. It does not: the cap of the gap-fills note is the $\pi = ½$
slice of a family $V_{\max}(\pi)$, and a weaker quorum **tightens** it by
$\kappa_q = 2.75$–$4.64$ — so the correction is slack, not exposure (r30-3,
**SAFE**, premise corrected). (ii) A frozen ladder configuration is a *ceiling*,
not a guarantee: the panel a cohort can actually seat is
$\min(N_{\text{cfg}}, \text{drawable})$, and a 135-seat configuration churned to
45 seats is **2.47× short** of its own invariant, its honest cap falling to
101,250 sats (r30-2). The host closes it by re-deriving the cap at the
effective $N$ and refusing deposits/escalations that breach it while never
blocking a concession (`min(cap at creation, cap effective now)`; the
quorum-aware table tightens a 45-seat cap to 21,838 sats at a 3-of-5 quorum —
host-side changes). Decay pairing (r30-4) is the same shape of correction:
idle decay replaced a reset cliff with a ramp that dominates the cliff's average
at every cycle (+26.0 % at 6-of-6), so idleness is *cheaper*, not free —
`penaltyAging.ts` anchors the decay at the floor and prices recovery with
participation. None of these is a protocol-safety finding; all are the
incentive layer doing its job under measurement rather than assertion.

### 8.5 Bond-gated empanelment — a seat is a proven key plus a proven bond

The escrow ledger of §8.2 starts at `pending` and requires a `proofOk`. That
proof has two halves, and until v0.16.0 the shipped ceremony checked only the
first: a *signature* that the depositor controls the named outpoint (§8.1).
Control is not collateral. A well-formed reference to a bond nobody ever paid
was a free seat, and the roster recorded `bondVerified:false` while seating the
juror anyway.

**The contract.** `bondCheckGate.ts` makes the second half explicit and keeps
this package free of chain clients. The host supplies one command
(`BAO_COURT_BOND_CHECK_CMD`); the harness invokes it once per juror with a
fixed, validated argv (`--rail`, `--network`, `--proof`, `--bond-sats`,
`--juror-pubkey`) and counts exactly one outcome as a proof: exit 0 with a
single JSON object `{"ok":true,"proofRef":…,"sources":[…]}` whose `proofRef`
equals the roster's and whose `sources` are non-empty. Every other outcome is a
typed exclusion — a non-zero exit (the command's own code, e.g. `BOND_SPENT`), a
contradiction (`ok:true` on a non-zero exit), a malformed or missing answer, a
timeout, a proof for a *different* outpoint, a check that never ran, or
`rail:"none"` under strict mode. "I could not check" is never a pass.

**The enforcement point is the property.** The gate runs *after* every box has
published its key and *before* `roster.json` is written, so an excluded juror
never joins a DKG. Survivors are re-seated at sequential indices with the key
each generated on its own box; if they cannot reach the threshold the ceremony
fails closed with `ROSTER_BELOW_THRESHOLD` — no roster, no key, no signature.

**Stable identities are the precondition.** A bond is a UTXO locked to a
2-of-2 court⊕juror P2WSH script, and the script commits to the juror's public
key. A ceremony that generates a fresh key per run can therefore never satisfy
the gate: the funded bond pays a script for a key nobody holds (unspendable —
and un-slashable), and the check refuses the new key with
`BOND_SCRIPT_MISMATCH`. Provisioned keys (`--juror-keys=<dir>`:
`<dir>/juror-<idx>.sec`, 0600, outside the repo, on the juror's own box) are
created **before** the money moves and are never regenerated. A missing file is
a typed `IDENTITY_BLOCKED {"reason":"JUROR_KEY_MISSING"}` and a lost seat, never
a silent replacement — because replacing the key would silently invalidate the
bond and make "who was bonded for this verdict" unanswerable.

**The odd-Y trap, as a rule.** BIP-340 commits 32 bytes per key and lifts
x-only keys by the even-Y convention, so a bond script built from $x$ commits to
the even-Y point. A key whose SEC form is `03‖x` is a *different* point: a bond
funded to the lift of that key cannot be spent by it, and the failure appears at
spend time as `NULLFAIL`, not at funding time. Both ends therefore refuse it
(`BOND_KEY_NOT_XONLY_LIFTABLE`), at creation and at verification — a bond that
cannot be spent cannot be slashed either.

**What the gate does not do.** It does not slash: excluding a juror is a seat
decision, and taking the bond stays the rail's own spender path. It does not
prove future honesty — it prices a seat, and the safety of the verdict still
rests on the DKG and reveal gates and on the threshold. It runs on the
coordinator, so a coordinator that lies about a verdict is not detected by the
ceremony (every command and verdict is recorded, and the host's admission path
re-verifies independently). And the binding is only as strong as the script it
was given: a check that binds the outpoint's *own* script proves existence,
unspent-ness, asset, value and depth but **not** that the coin is court-locked
or slashable by the covenant spender, which is why the artifact records
`scriptBinding` (`chain` versus `configured`) and why production must configure
the court script and refuse everything else.

**The evidence, and its two rails.** On **public testnet4**, three 2-of-2
court⊕juror bonds of 100,000 sat each were funded by a real 0.00563475 tBTC
deposit (block 161026) and verified `BOND_RAIL_PROVEN` with
`scriptBinding:"configured"`, first-party `bitcoind` and `mempool.space/testnet4`
agreeing; a slash spend signed with **both** keys was validated
(`testmempoolaccept allowed, vsize 137`) and deliberately **not broadcast**, so
the bond stays live as evidence. On **public Liquid testnet**, a faucet-funded
bond at `tex1p54n3s42ng7je5kwplpfz05qt3z5xk4lwwxup8ue5k43l2t69qvhs25et48`
(3 × 100,000 sat) verified court-locked with `blockstream` and `liquid.network`
agreeing — after one poll where the two sources disagreed and the verifier
refused (`BOND_ORACLE_DISAGREEMENT`), which is the fail-closed behaviour the
design asks for. The ceremony itself ran across three boxes with three bonds and
produced **one** group key and **one** verified FROST signature; a genuinely
*spent* bond lost its seat and the run ended `ROSTER_BELOW_THRESHOLD` with no key
and no signature. Two honest contrasts belong here rather than in a footnote:
the on-chain 2-of-2 binds the **juror key**, so a bond cannot be re-presented for
another seat (`BOND_SCRIPT_MISMATCH`); and the testnet4 relay node carries no
wallet, so that funding came from a human with an external wallet, not from a
faucet this project controls.

**A Liquid bond commits the juror — committed, not required.** The Liquid lock
used to commit to the *case* only (`<group_xonly> OP_CHECKSIG`), so its script —
and therefore its address — was the same for every seat: a funded bond could be
re-presented for another juror and nothing on chain contradicted it. Closed in
v0.16.2 (LJ-1, App. A.3) by putting the juror's key inside the same leaf:

```
leaf          = <juror_xonly> OP_DROP <group_xonly> OP_CHECKSIG
scriptPubKey  = 5120 <taproot output key of (NUMS internal key, merkleRoot(leaf))>
```

The juror key is **committed, not required**: `OP_DROP` discards it before
`OP_CHECKSIG` reads a signature, so the court still spends the bond with the
FROST group signature **alone** and the slash stays unilateral. Because the leaf
changes per juror, so does the taproot output key and the address — a coin funded
for one seat simply cannot pay another's script. The verifier derives the
expected script per request from `(deployment group key, request.jurorPubkey)`
and never from anything the caller supplies, and the refusals are typed rather
than silent re-assignments: a coin paying a different seat's (or another court's)
lock is `BOND_JUROR_MISMATCH`, a coin paying the pre-2026-11-13 court-only lock is
`BOND_JUROR_UNBOUND` (it must be **re-locked** before it can back a seat), a proof
with no juror key to bind against is `BOND_PROOF_UNPARSEABLE`, and a deployment
with no group key is `BOND_UNVERIFIABLE` — fail closed, never "assume it is
yours". Every proof records `jurorBinding` (`committed` or `none`) and
`bondScriptHex`, and the spender path derives the lock for the row's own
`jurorPubkey` and refuses a stored lock that does not match, so a slash cannot be
built against the wrong seat's script even if a row were mis-written.

**Why not a 2-of-2, and what the choice costs.** The symmetry with the on-chain
rail — `<group> OP_CHECKSIGVERIFY <juror> OP_CHECKSIG` — was rejected deliberately:
a slash must act *against* the juror's interest, so requiring the juror's
signature would hand every hostile juror a veto over its own slashing, and a
pre-signed slash cannot exist because the destination and the txid are not known
at bond time. The Liquid bond therefore takes its security from the
**commitment**, not from a second signature, and the on-chain rail takes the
opposite trade: its 2-of-2 protects the juror from a malicious court at the cost
of needing the juror's cooperation to move the bond at all. The commitment is not
a juror escape hatch either — a signature by the juror's own key does not
validate the leaf (asserted in the host's slash test) — so the juror cannot veto
a slash, and symmetrically is **not protected from one**: protecting the juror
from a malicious court is the release-binding problem (PO-15), not this row. The
binding also covers **seat** bonds; the public dispute (filer) bond a trader posts
when escalating is a separate, still shape-only path.

**The evidence for the commitment, on public Liquid testnet.** Three faucet bonds
of 100,000 sat were funded to per-seat locks and each was `PROVEN` under its own
juror with two full Esplora sources agreeing (`63342daa…:0`, `be0daf85…:0`,
`0bb85a03…:0`, `jurorBinding:"committed"`); the *same* three outpoints presented
under another seat's key answered `BOND_JUROR_MISMATCH` three times, and the
legacy court-only coin `c2f11565…:0` answered `BOND_JUROR_UNBOUND`. The court's
spend of a bound bond was constructed and **not broadcast**, and checked the way a
node would: the output key recomputes from the leaf, the 33-byte control block
carries the NUMS internal key, the BIP-340 signature verifies under the group
key, and the leaf executes `PUSH32 OP_DROP PUSH32 OP_CHECKSIG → TRUE`;
wrong-seat variants are refused by the builder **and** by the validator. A
three-box ceremony then seated every bond in 1.9–2.1 s (DKG + signing, one
verified signature) and excluded a box presenting another seat's bond —
`ROSTER_BELOW_THRESHOLD`, no key, no signature. The host's bond-verification transcript is in its operations notes.

---

## 9. Settlement rails

Full specification: the settlement-rails note (App. A, S-5). The court package
computes *what must happen financially*; hosts execute it. The **secrecy
boundary is
binding**: this public package contains protocol math, script trees, address
derivation, state machines, adapter contracts, and test fakes — and must
never contain keys, node URLs, credentials, or business policy. Hosts
implement the `LnRail` / `LiquidRail` contracts privately.

**The rail plan, in order, and its status.** Liquid on **testnet** is the
primary bond and ceremony rail and is being proven first: the escrow and
covenant path ships here and is test-covered, and the *Liquid bond
verification* that lets a host arm `enforce` is now live host-side — a real
faucet-funded bond on public Liquid testnet verifies court-locked **and
juror-bound** (the leaf commits the juror key) against two independent sources
(§8.5), while the shipped in-package `BondVerifier` remains
format-only by design (the chain read is the host's). On-chain **testnet4 /
signet-public** is next, and now also carries evidence: three court-locked
2-of-2 bonds on public testnet4 with a validated, unbroadcast slash spend
(§8.5). What is proven on both rails is the **bond** — collateral that exists,
is court-locked, is juror-bound, and can be spent by the slash path. What is
*not* proven is settlement release, which remains host-mediated on every
deployed rail (§3.2, PO-15) — a Liquid release covenant now exists as a
compiled, tested prototype (App. A, S-30), but it is not funded or deployed.
**Lightning** and **Cashu** — the latter host-implemented and not specified
here — run only on the *private signet* until the public testnet carries them.
None of the three is claimed as a proven *settlement* rail in this text:
§9.1–9.2 specify the constructions, and §11.8 states which environment would
have to produce the evidence before a rail claim can be weighed.

### 9.1 Panel A — Lightning hold invoices

Lightning cannot script-enforce a penalty, so Panel A implements *social
slashing*: coherent jurors get paid, incoherent jurors get nothing.

- **Deterministic preimage.**
  $\text{preimage} = H_{\text{dom}}(\texttt{disputeId} \| \texttt{role} \| \texttt{pubkey} \| \texttt{outcome} \| \texttt{attestationDigest} \| \texttt{round})$
  under domain `BAO-Court/LnPreimage/v1`. The payment hash is `SHA-256` of the
  **raw preimage bytes** (BOLT semantics).
- **The preimage is not a secret, and we do not claim it is.** Every input to
  the hash is public once the reveal window closes: `disputeId`, `role`,
  `pubkey`, `round`, the outcome, and the attestation digest (itself
  recomputable from public fields, §3.3). There is **no secret input**, so any
  party can derive any hold's preimage. The property this gives is *ordering*,
  not confidentiality: a preimage cannot exist before the verdict it is bound
  to. The property it does **not** give is forfeiture: if a hold is still
  `held` when an incoherent juror's preimage becomes derivable, anyone can
  release it and the juror is paid, whatever the §8.3 plan says. Panel A is
  therefore *social* slashing in the strong sense — the penalty is the host's
  refusal plus the slashing ledger, and a settle contrary to the plan is a
  publicly attributable event (the released preimage matches the published
  witness), not a prevented one. Closing the gap needs either a host-held
  secret in the witness — which makes the host the custodian of every slashing
  claim — or a script-enforced rail (Panel B). Registered as PO-16.
- **Ledger.** `offer → held → settled | cancelled | expired | failed`, with
  guards (only an offer can be held; only a held, unexpired hold can be
  decided; expiry routes to refund).
- **Decisions.** `planDecisionsForHolds` maps the §8.3 plan: coherent /
  bond-won → `settle` (release preimage); incoherent / non-reveal /
  double-vote / bond-lost → `cancel`; unmentioned holds stay `unsettled`
  (host refunds unselected pledgers).
- **Audit.** Settle/cancel audit-event templates never include the preimage —
  only the payment hash.

### 9.2 Panel B — Liquid P2WSH / Taproot escrow

Panel B enforces the **spend** in script (threshold, destination, timelock); the
verdict reaches it through the cohort's attestation and, in v1, the host's
release step:

- `OP_<M> <pk_1> … <pk_N> OP_<N> OP_CHECKMULTISIG` P2WSH escrows (1–15 keys;
  x-only inputs lifted to compressed with correct parity; the standard
  `OP_FALSE` witness bug element). This shape **publishes** `M`, `N`, and every
  participating key in the redeem script; the privacy property of §1.2 is a
  property of the Taproot judge path only, and the two escrow shapes must not
  be described interchangeably.
- Taproot judge/refund trees: a judge leaf
  `<winner> CHECKSIGVERIFY <judge> CHECKSIG` and a CLTV refund leaf. The judge
  slot holds the **standing cohort** key and the signature it verifies is over
  the spend's taproot sighash — an *attested-spend* binding, not an on-chain
  attestation check (§3.2, settlement-binding note). `buildCourtJudgeLeaf`
  serializes this leaf and refuses a shared winner/judge key;
  `buildTaprootLeaves` remains the byte-compatible single-oracle builder.
- **Bond scripts** use the same P2WSH shape in its 2-of-2 form —
  `OP_2 <court> <juror> OP_2 OP_CHECKMULTISIG` — so the court can co-sign a
  slash while the juror holds the only other key, and no third party can move
  the coin. The x-only lift is BIP-340's even-Y convention, which is exactly why
  an odd-Y juror key's bond is unspendable and is refused at both ends (§8.5).
- BIP-173/BIP-350 address derivation (bech32 v0 / bech32m v1; the witness
  version is a 5-bit word prepended to program words — byte-concatenation
  would silently corrupt it, covered by tests), BIP-341 tweaked programs with
  even-Y parity correction, sorted-pairs Taproot merkle trees.
- `buildReleaseSkeleton`: fee-exact, integer-only transaction skeletons with
  dust guards; `assembleMultisigWitness` for the M-of-N spend.

The script does not read the tally — the court's plan decides **which branch
to sign**, and the public builders construct exactly the transaction that
realizes the court's decision. Nor does it read the attestation: a Liquid
`CHECKSIGFROMSTACK` leaf that would verify the verdict on-chain is specified in
the settlement-binding note §2.2 and is **not** shipped on any rail. It is
**prototyped** as `BaoCourtEscrow.simf` (App. A, S-30) — a post-dispute
covenant whose `P_dispute` and dispute id are creation-time constants, compiled
and tested against a 9-case matrix, not deployed.

### 9.3 End-to-end determinism

Both rails consume the same `RedistributionPlan`, so one verdict drives both
panels without drift. The shipped end-to-end test (and the §11 simulation)
runs: court plan → LN decisions → Liquid branch → skeleton → broadcast,
through in-memory rail fakes, with same-seed reproducibility.

---

## 10. Security analysis

### 10.1 Threat model

The adversary may: statically corrupt up to $M-1$ jurors; compromise platform
infrastructure (but not juror keys); bribe jurors; front-run or censor
transactions; Sybil the candidate pool; flood or censor relays during any
window; and grind the selection seed by timing disputes.

**The two bounds, stated together.** Corrupting fewer than $M$ jurors yields no
verdict: fewer than $M$ shares carry no information about $f(0)$ and fewer than
$M$ partial signatures never aggregate (§2.3). Losing up to $N-M$ jurors yields
no stall: any $M$ of the $N$ can sign. The design is $M$-of-$N$ on *both* axes,
and the two numbers are not interchangeable — $M$ is the corruption budget for
soundness, $N-M$ is the fault budget for liveness. Raising $N$ with $M$ fixed
weakens collusion resistance; raising $M$ toward $N$ weakens liveness. §13
restates both bounds, with their evidence, as separate claims.

**Assumptions.** (A1) The one-more discrete-log hardness underlying FROST [1]
and the random-oracle model for $H$; (A2) at least $M$ honest jurors opt in
and participate; (A3) honest jurors share authenticated, encrypted channels
(§2.5); (A4) for the complaint bound of §2.4, an honest majority in the
corruption sense $m+1 \le t$; (A5) the block-hash seed is unbiased at the
required confirmation depth; **(A6) the settlement binding** — the release path
either (a) runs a spend-signing session whose participants enforce the
attestation and the plan (attested-spend, §3.2), or (b) verifies the verdict in
script (CHECKSIGFROMSTACK — specified, and **prototyped** in `BaoCourtEscrow.simf`
but not deployed; App. A, S-30), or (c) is a *named*
trust point whose operator is inside the threat model. A6 is **not** discharged
by the FROST signature itself: a threshold signature over an attestation
message says nothing about what happens to the escrow (the settlement-binding
note §5 keeps the open items, PO-15).

**Prototype deployments satisfy none of A2–A4 by construction** (single-process
ceremonies), and **A6 is discharged by (c) today** (host-mediated release); see
the honest status section of the README.

**The host as an adversary (explicit).** In the shipped v1 the platform is a
release authority, not merely an executor:

| Capability | Cryptographically prevented? | Control |
|---|---|---|
| Fabricate a verdict | yes — needs $M$ shares | threshold |
| Alter an attested outcome | yes — the validator recomputes the tally commitment, market id, outcome whitelist and signature under the pinned group key | validator |
| Move escrow funds to an arbitrary destination | yes — the cohort signature commits to one sighash and the winner must also sign | two-signature leaf |
| **Release with no verdict at all** | **no** | none at the signer; post-hoc audit (§9.2) |
| **Choose among several valid verdicts** | **no** | one attestation per `(market, round)`, monotone round, published trail |
| Refuse to release (censorship) | — | CLTV refund path |

Authority confusion — "the court approved this" when in fact "the host asked for
a signature" — is the failure this table makes impossible to state by accident.

### 10.2 Attack vectors

**A. Single rogue juror.** One Shamir share gives no information about
$f(0)$ (perfect privacy of Shamir sharing [2]); forgery needs $M$ shares.
*Mitigated by the threshold.*

**B. $M$-of-$N$ collusion.** $M$ colluders can sign any outcome. Raised cost:
$M \approx \lceil 2N/3 \rceil$ with unpredictable selection; public
commit–reveal voting makes collusion observable; slashing punishes
overturned attestations; the dual-panel design forces compromise of both
rails' evidence trails. **Honest scope on the economic half:** the slashing
that gives the bribery bound its teeth is the **Liquid escrow panel's**
seizable on-chain stake. The **Lightning panel's** sanction is denial of the
reward plus reputation — *social* slashing — which seizes no capital, so a
bribery bound expressed as "colluders risk their stake" holds on Panel B and
not on Panel A; there the resistance is coordination cost and detection, and
the operator must cap the values it routes to that rail
(the economics gap-fills note, App. A, S-15, §2.2–2.5).

**C. Censorship / oracle stall.** The refund path (Path C) activates after
$T$. *Mitigated by construction.*

**D. Key theft.** No single secret exists; the adversary must steal $M$
independent juror keys. Proactive refresh (share re-randomization) further
bounds the value of stale shares: the independent-DKG session produces a
refresh commitment and encrypted refresh shares per peer, recomputes the
verification shares against the *unchanged* group key and *unchanged*
threshold, and throws if either would move. (Refreshing with a smaller
threshold is a known implementation error class — the ZF-FROST vulnerability
record [20] — so the invariant is asserted, not assumed.) Refresh is a
per-session operation, not part of the epoch rotation of §7.1, which re-runs
the DKG instead.

**E. Front-running.** The attestation alone cannot spend — the winner's key
is required (§3.2), and the cohort's own signature commits to one exact
sighash. The host, however, can *choose* which verge of the flow runs: see
§10.1's host-adversary table.

**F. Sybil / stake concentration.** Quadratic lottery (§4.2) priced against a
*single* identity's stake; the load-bearing Sybil price is the admission
filter set of §4.3 (WoT, account age, confirmed pledge). Honest scope: with
splitting to the $1\%$-of-volume floor the achievable weight is linear in
stake, so the exponent is a transaction cost on splitting, not a plutocracy
bound (the economics gap-fills note, App. A, S-15, §5).

**G. Single-process ceremony (prototype).** The coordinators deployed on the
private signet (§11.8) run the DKG and signing in one process; compromising it
observes all shares in memory.
*Documented; closed only by cross-client deployment (A2–A3), which is a
production gate, not a protocol change.*

**H. Nonce reuse.** A signer reusing a nonce across messages leaks its share
(linear algebra on two partial signatures). The implementation draws fresh
CSPRNG nonces per round, binds them to the full commitment set and message
(§2.3), persists a nonce-guard (a consumed commitment may never sign twice),
and aborts on equivocation.

**I. Phase-timing manipulation.** Rushing/delaying phases is bounded by
absolute windows (§5); production must enforce them in the contract (Path C
locktime), not only in the coordinator.

**J. Backup-juror manipulation.** Backups derive from the same seed (no
substitution); suppressing selected jurors to force backup activation is
bounded by transparent, published reselection, no-show slashing, and a
reselection deadline, after which the appeal refunds rather than degrading.

**K. Complaint forgery / forced share disclosure.** Closed by possession-bound,
victim-authored complaints (§2.4): group-secret extraction via forced defenses
and zero-cost ceremony DoS are both eliminated under $m+1 \le t$.

**L. Stale-artifact replay.** An attestation from an old epoch, an
earlier ladder round, or a round-0 confirmation replayed as final —
satisfying policy it never met. Closed by the v2 in-band finality binding
and the dispatcher's downgrade refusal (§7.3): epoch, tier, threshold, and
signer-set root are inside the signed message, and a v1-shaped event cannot
satisfy v2 policy at all. Pinned by an adversarial validator suite of
reproduction cases (App. A.4).

**M. Release without a verdict (authority confusion).** The host holds the
signer credential and the settlement binding is procedural in v1, so a
compromised or misdeployed host can obtain the cohort's spend signature for a
transaction no verdict authorises — and can select among multiple valid
verdicts. *Not mitigated cryptographically today.* Controls: two-signature
leaves (the winner must also sign), one-signature-per-`(kind, escrow, rail,
action, planId)` at the signer, and the published
`(attestation, planHash, sighash, txid)` tuple that makes every release
re-checkable after the fact. The fix is a signer that requires the attestation
in the signature request (settlement-binding note §4.2), and — for Liquid
binary/escrow rails — the CHECKSIGFROMSTACK covenant (§2.2; prototyped as
`BaoCourtEscrow.simf`, compiled and tested, not deployed).

**N. Hostile relay data.** Kind confusion (filter drift), tag abuse
(duplicate/nested tags, 100k-mention tags, MB-scale values), NIP-59 seal
games (self-wrapped seals, cross-session replay, algorithm confusion), and
inbox dedupe-key poisoning. Closed by the hostile-relay hardening: the
watcher's resolution outcome is read from the validated,
content-mirrored `outcome` tag bound into the signed message — never from an
unvalidated alias tag a hostile re-publisher could append — and inbox
ingest recomputes the NIP-01 event id before accepting a wrap id, so a
same-id different-content wrap can neither poison the record nor dedupe the
real one away.

**O. Lightning preimage release race.** Every input to the Panel A preimage is
public, so a hold's preimage becomes derivable for anyone at reveal close
(§9.1). An entity that releases it can force a settle the slashing plan would
have cancelled. *Not mitigated cryptographically* — Panel A is social
slashing, and the control is that the release is attributable (the published
preimage matches the published witness) plus the host's cancel-before-release
ordering. Registered as PO-16; the script-enforced panel (B) does not have this
exposure.

**P. Bond-free escalation, and the free option.** Two defects in the escalation
path were found by attacking the fix that created it, not by reading it. (i) The
v0.12 witness bound the bond hash to the *case*: a juror holding no bond could
escalate by quoting a bonded juror's accepted hash, and — because the
append-only log is the artifact hosts use to attribute misconduct and price fees
— the log named the wrong challenger against the wrong bond (r29-1,
**EXPLOITABLE**, fixed in the reducer by requiring the challenge's index *and*
hash to be the challenger's own). Its residual is that the witness binds a bond
to an *index*, while `challengerPubkey` stays caller-supplied and unverified
against any registry (r29-5, which needs an idx→pubkey pin in the case state —
registered for the next API change). (ii) The same
witness admitted any bond the challenger had ever posted, so one payment bought
every rung and escalation was a free option worth 363 $b_0$ at the protocol cap
(r30-1, fixed in v0.13.0 by the per-round consumption test, §8.4). The bounded
residual is that amounts are host policy and a case may still be created with
the legacy membership semantics (`requireRoundBond: false`, the compatibility
default). *Both defects are structural-or-economic, both are now pinned by
tests, and neither was visible to the model checker before the witness event
existed — see §11.6 for why that matters.*

**Q. The transport that carries a claim, and the identifier it carries it
under.** The escalation witness only matters if a client can submit it and if
the thing submitted is the thing the reducer acts on. Two defects in that layer
were found by attacking the round-7 transport (r8-2, r8-1; App. A.3, S-24).
(i) **Forwarding is not binding:** the mapper derived the challenger's roster
index from the bond owner and then passed the wire's `challengerPubkey` through
uncompared, so a bonded challenger could write *another juror's* pubkey into the
append-only escalation log — the r29-2 attribution harm at mint time — while the
wire's `round` was inert (a request signed for round 1 opened round 3, and on a
legacy case nothing is consumed, so one signature became an unlimited escalation
mandate) and its `caseId` was hashed but never compared with the case. Fixed by
requiring the adapter's `{caseId, authenticatedPubkey}` binding and
`round === ladderRound` (§6.2); the residual is that a host which builds
`escalate` events by hand instead of through the codec re-opens it. (ii) **A
lossy identifier encoding gives two meanings one digest:** `caseId` entered the
preimage through `TextEncoder`, which maps an unpaired UTF-16 surrogate to
U+FFFD, so two different cases hashed to one request hash — the same class as
the pre-mainnet lone-surrogate collision and H-6, one field over. Fixed by
canonicalising the field (§6.2, §11.6). *The lesson generalises past this
protocol: a codec that validates shape and forwards claims is a canonicaliser
with no opinion about identity, and identity is exactly what a pubkey and a case
id are.*

**R. A bond that is not collateral, or collateral for the wrong seat.** Three
failure modes, all closed at the gate rather than at the chain. (i) *A reference
without a bond*: before v0.16.0 the roster carried a well-formed bond reference
and verified nothing, so an unbonded juror took a seat (§8.5). (ii) *A bond for
another seat*: the on-chain 2-of-2 commits to the juror's key, so re-presenting
the same outpoint under a different key is refused `BOND_SCRIPT_MISMATCH`; on
Liquid the lock used to bind the **case** and not the juror, and v0.16.2 closes
that with a leaf that commits the juror key (`<juror> OP_DROP <group>
OP_CHECKSIG`), so the commitment is per seat while the slash stays unilateral
(LJ-1 closed, App. A.3) — what that leaves is the trade-off, not the gap: the
juror cannot veto a slash, and is not protected from one either (PO-15).
(iii) *Funding an unspendable bond*: an odd-Y key's bond can never be spent, so
it can never be slashed either — refused at creation and at verification
(`BOND_KEY_NOT_XONLY_LIFTABLE`, §8.5). The residuals are stated with the
mechanism: the check runs on the coordinator, and a bond proves collateral at
verification time, not future honesty.

**S. Replay read as equivocation — a false accusation.** A blame protocol has
two failure directions, and only one of them is usually treated as a bug: real
equivocation must be caught, *and* an honest signer must not be accused. In
v0.15.x a byte-identical redelivery was reported as equivocation
(`equivocatingJurors:[2]`, `duplicatesIgnored:0`) because the collapse compared
parsed payloads **by reference** — false for two parses of one signed event — so
the "identical duplicate" branch could never fire and every re-delivery fell
through to blame. A false accusation in a blame protocol is a correctness bug,
not a cosmetic one: it disqualifies an honest juror, and in a bonded deployment
it is the input to a slash. Identity is now the **signed event id** (payload
hash as fallback, never arrival position), collapsed per
`(phase, round, jurorIdx)` before any blame reasoning, with unparseable records
counted rather than blamed; the collapse lives in `courtCeremonyCore.ts` so the
harness cannot re-implement it. Both directions are pinned by the captured
failing trace and a constructed genuine equivocation (§11.6, App. A.3 r54-1).

### 10.3 Fail-closed invariants (implementation-level)

- **Unanimous-roster DKG** — any disqualification aborts; subset keys are
  forbidden (they would split the Court).
- **Private blame, never secret evidence** — verification failures carry
  indices and reasons, never decrypted shares (complaint paths must not be
  share-oracles).
- **Decrypt-before-gate** — shares are verified before readiness checks
  (avoids deadlock).
- **One commit, one reveal, roster-bound** — conflicting redeliveries throw;
  tallies only from verified reveals.
- **Frozen-verdict signing** — the signing-session hash binds verdict,
  signer set, threshold, and attempt; a changed verdict aborts, never
  silently re-signs.
- **Nonce-equivocation aborts** — partials only from the finalized signer
  set; aggregation requires ≥ threshold partials and a 64-byte signature.
- **Ledger barriers before value moves** — confirmation/outcome ledgers
  re-verified at `resolve_round` and `finalize`; reveal ledgers
  re-verified before `close_reveals`/`finalize_tally`; signing records
  re-verified on every dispatch, with the signing-session hash re-derived
  (restored snapshots cannot edit outcome/threshold/roster post-hoc).
- **Monotonic clock ledgers** — every time-bearing event satisfies
  `now ≥ latestTimestamp` in all four machines (§6.4).
- **v2 policy downgrade refused** — v2-only finality policy on a v1-shaped
  event fails closed; an empty policy pin is invalid, never silently
  disabled (§7.3).

The per-invariant security argument — the formal invariant, its property,
and the literature anchor it rests on — is maintained as the
security-argument skeleton in the cryptographic-literature audit §7
(App. A, S-7); §11.5 describes how the audit program that produced it works as
the evaluation methodology, and §13 states how far each invariant is
established.

---

## 11. Reference implementation and verification

This repository *is* the reference implementation: platform-neutral
TypeScript (browser and Node), no UI, no networking of its own, no
persistence — hosts inject clocks, storage, signers, relay pools, and rail
adapters. The module map is in App. A.2. Which environment establishes which
result — and what a result from the private signet is worth beside one from the
public testnet — is §11.8's business; read it before weighing any rail claim.

### 11.1 Suite, simulation, and review record

- **Suite:** the full test suite is green and the typecheck is clean (source,
  scripts, and tests are all typechecked) — **2,150 passing, 1
  environment-gated live test skipped, 99 files**, measured at `4124790` — the
  `v0.17.2` tag plus four commits, the last adding `siteDiscovery.test.ts`
  (2026-11-17; App. A.4; per-round record in App. A.1, S-12 §1). The tag itself
  has 98 files / 2,132 passing; the figure above is the commit it names.
  Coverage includes:
  BIP-350 official address vectors, FROST round-trips and
  partial-signature rejection, DKG complaint binding (forged/unattributable
  complaints rejected, genuine grievances disqualify, false complaints
  exonerate), poisoned-backup and negated-share rejection, strict NIP-59
  unwrap, escrow redistribution branches and integrity, LN ledger decisions,
  Liquid script/witness/skeleton correctness, adversarial parser fuzzing,
  the universal-confirmation pipeline and multi-round ladder, batch
  attestation trees/proofs/validators, v2 finality binding, the escalation
  witness and its per-round bond consumption, the derived ladder economics and
  penalty ageing, the escalation request wire codec (canonical round-trip, the
  strict refusal matrix, the required host binding), the finality re-derivation
  attacked along all four paths to `final`, the NIP-59 seal-layer and
  MLS-transport games, inbox/outbox
  provenance bounds under a 10k-event flood, the **bond gate's argv contract and
  every roster decision** (proven, refused, missing verdict, proof mismatch,
  `rail:"none"`, below-threshold, impossible input), the **replay-versus-
  equivocation** pair in both directions, the **over-strictness matrix** that
  keeps a lane projection legal, the static **determinism guard** that polices
  every timeout in the suite, and the
  adversarial machine/relay/validator suites (§10.2). What the suite does and
  does not establish is §13's business, not this list's.
- **Whole-court simulation:** deterministic, hermetic execution of the
  *entire* pipeline — lottery selection, Pedersen DKG, commit–reveal vote with
  one incoherent juror, FROST signing, production-path attestation validation
  (kind 39007 with full context), escrow slashing plan with integrity check, LN
  hold settle/cancel via the `LnRail` contract, Liquid escrow address + release
  skeleton + broadcast via the `LiquidRail` fake. Same seed ⇒ same group key,
  same Liquid address, same decisions. The wall-clock gate is a
  **deterministic budget** (`SIM_BUDGET_MS`, default 30 s) preceded by
  behavioural assertions, and the helper itself is pinned — a mutant returning
  an infinite ceiling had survived all 23 budgeted tests, which is how the gap
  was found (r29-10, §11.6). This is the executable backing for every
  claim above: each section maps to running, tested behaviour.
- **Review record:** the repository's findings documents, the normative
  invariant reference, the complaint-protocol note, the three review-round
  audits (`docs/REVIEW_ROUND_2.md`, `docs/REVIEW_ROUND_3.md`), the per-round
  bond note, the multi-process ceremony note, and the cryptographic-literature
  audit — consolidated, with their file locations, in App. A.1 and A.5.

### 11.2 Exhaustive model checking

Beyond pinning tests, the three ceremony phase machines — vote,
confirmation, and signing — are verified by **exhaustive finite-state-space
exploration**: every reachable state × every event application, asserting
at every step:

- **P1 phase legality** — the phase is always in the machine's declared set;
- **P2 data invariants** — ledger ⊆ roster with unique indices, reveals ⊆
  commits, ballot closure, real SHA-256 commit–reveal / confirmation-hash /
  signing-session-hash re-derivation, real secp256k1 nonce points,
  signer-set freeze == distinct commitment set, partials ⊆ finalized
  signer set, verdict⇔phase coherence, failure⇔expired/aborted,
  configuration immutability, deep-frozen states, the monotonic clock on
  every edge, and tally re-derivation at terminal phases;
- **P3 no dead ends** — a non-terminal state can reach a non-aborted
  terminal iff it is not one of the machine's own probe-derived parking
  states (biconditional);
- **P4 termination** — the progress graph of legal, state-changing,
  non-abort edges is acyclic (Kahn); idempotent re-applications are counted
  self-loops, not cycles;
- **P5 determinism** — 200 sampled paths per instance replayed from
  creation, twice, byte-identical states;
- **typed-error discipline** — every illegal event application throws the
  machine's *own* error class; any raw `TypeError`/`RangeError` fails the
  instance;
- **P6 illegal-witness immunity** — since v0.12 the confirmation machines have a
  witness-gated `escalate`, so the explorer dispatches an **illegal escalation
  witness matrix at every reachable state** (wrong authority, foreign
  challenger, non-roster challenger, malformed hash, bond the case never
  accepted, another challenger's bond, wrong round, replay of a consumed
  per-round bond, host authority without the frozen policy, oversized values).
  Any acceptance fails the instance outright;
- **P7 witness-log bound** — `escalationLog` never exceeds
  `min(maxLadderRounds, MAX_LADDER_ROUNDS)` at any state, and every terminal
  phase refuses a *perfect* witness (the terminal-absorption case).

The committed sweep fixture — regenerable from one command (App. A.4) —
covers **15 instances**:

| Metric | Value |
|---|---|
| Concrete states explored | **3,869,232** |
| Event applications | **213,521,172** |
| Illegal-event checks (typed rejection exercised) | 145,907,861 |
| Typed throws | 195,033,132 |
| **Illegal escalation witnesses dispatched** | **60,020,684** |
| **Illegal witnesses accepted** | **0** |
| Max observed `escalationLog` depth | 2 |
| **Raw throws (`TypeError`/`RangeError`)** | **0** |
| Progress edges / idempotent self-loops | 12,796,460 / 5,691,580 |
| Determinism paths replayed | 3,000 (all byte-identical) |

The two instances the witness surface added are
`confirm n=3 q=1 r=2 escalate-witness challengers=1,2` (537,825 states,
18,271,978 witness probes) and `confirm n=3 q=1 r=3 host-escalation` (182,265
states, 6,188,788 probes); all six confirmation instances together account for
60,020,684 probes, and probing — not exploration — is now the sweep's dominant
cost (2,525 s full-mode versus 1,196 s for the pre-witness sweep).

Abstraction limits are stated honestly: explored rosters are small
(n ≤ 3–4, reduced clocks), because the state space grows combinatorially —
but the explored transitions are the machines' *own* reducer code paths, so
the properties are checked on the production guards, not on a model of
them. Two findings about the *checker* belong here rather than in a changelog,
because they are what a bounded explorer can and cannot claim:
**MC-F7** — a variant instance whose state space equals its base's is not
exercising what it claims (the partial-equivocation instance was repaired from a
vacuous 19,822 to 116,906 states), and **MC-F8** — the same class one level down:
the witness fixtures were all-digit hex, so the "uppercase hex" probe was a
no-op until the illegal-witness assertion caught it. Both are recorded in App.
A.3, and both say the same thing: *a sweep is only as good as the fixtures it
dispatches.* The complementary lesson is §11.6's: an independent property that
mirrors the implementation cannot catch the mirror — this explorer's own
escalation-bond property had codified the same weak predicate that r29-1
exploited, and it agreed with the bug until the attack rewrote the property.
**Scope note:** the DKG machine (`courtDkgMachine.ts`, INV-DKG-1…12) is
*not* in the exhaustive sweep, by design: its peer events carry cryptographic
payloads (encrypted shares, PoKs) whose validity is decided outside the
reducer, so state-space exploration would mostly exercise typed rejection of
material the machine cannot inspect internally; its structural invariants
(unanimity, single-transcript certification, clock ledger, terminal
absorption) are pinned by the invariant/adversarial suites instead, and
extending the explorer to the DKG's structural event space is a registered
follow-up (RS-1 in the review register). Methodology and abstraction limits are
recorded with the sweep itself (App. A.4).

### 11.3 Differential parity — the spec-pinning methodology

Every critical pure function of the Court is reimplemented a second time —
different algorithm, different library, same contract — and asserted to agree
with the production implementation across exhaustive inputs. This is an
**in-house differential**, not an independent reimplementation: the same
authors wrote both sides, so a shared misreading of the specification would
survive it. What it does establish is regression pressure — a disagreement is
*always* a finding, either an implementation bug or an under-specified
contract, and drift in either side fails the suite. The five areas:

1. **CanonicalWriter** — a reference byte-accumulator writer plus an
   independent *parser*: byte-identity, round-trip, prefix-freeness,
   injectivity, boundary + unicode cases, fail-closed ranges.
2. **Batch Merkle tree** — a reference array-slice RFC-6962 builder and a
   record-and-replay proof verifier: exhaustive for n = 1..128, every proof
   verifies, tampered paths reject; the O(n) full-set generator is pinned to
   the same reference verifier for n = 1..128, 333, 1000.
3. **Verdict / manifest / attestation-v2 hashes** — `node:crypto` SHA-256
   vs `@noble/hashes`: randomized + boundary agreement.
4. **Selection lottery** — an exact differential on the u32 draw and the
   end-to-end ranking, and a *statistical* differential (chi-square,
   moments, winner law over 100k draws) between the production exponential
   clock — $-\ln(r)/\sqrt{w}$ on the stake path, $-\ln(r)/w$ in weight mode,
   §4.2 — and a second inverse-CDF clock. Exact-equal and statistically-equal
   assertions are documented separately.
5. **Plurality + tie-break** — a reduce-based reference tally vs the
   machine's map loop: exhaustive $3^n$ assignments (n ≤ 4), random big
   tallies, and the UTF-8 (not UTF-16) tie-break divergence pin.

All randomness is seeded, so every assertion is reproducible. The methodology's
name is deliberate: the second implementation is a readable restatement of the
*specification*, so this suite pins the spec — not the code — and a future
rewrite that changes observable behaviour fails here first. What it cannot pin
is a specification both sides misread; only the third-party FROST
cross-implementation differential of §12.5 (still open) can do that. The same
limitation applies with more force to the model checker (§11.2): a property that
restates the guard it checks inherits that guard's misreading — r29-1 is the
case where it did, and §11.6 is the method that caught it.

### 11.4 Performance baseline

Every number below is regenerable by one command (App. A.4). Measurements:
`process.hrtime.bigint` (no wall clock anywhere in a measured path), 3 warmup
passes, 9 timed samples, median/p95/**min** reported — `min` is the noise-floor
estimator. **Environment:** a shared 16-thread AMD Ryzen 7 PRO 8840HS box,
Node v22.23.2 on linux x64, moderate concurrent load; no network, no
persistent storage, fixed-seed fixtures.

**Reproducibility, including what failed.** Two independent full runs on the
same commit and host agree within ±20% on 27 of 29 timed benchmarks (median
deviation 5.8%). The two outliers are both µs-scale micro-benchmarks —
`buildBatchMerkleTree` (10 leaves) at 30% and `buildAttestationMessageV2`
(6 extensions) at 26% — i.e. rows whose total runtime is small enough that
scheduler noise dominates. A third run, taken while the box was saturated
(load ≥ 20), reproduced *none* of the figures (deviations up to ×18) and is
excluded as an environment artifact, not treated as a code change. These are
baseline numbers for one class of machine, not a performance guarantee; CI
budgets must be set against `min` on a quiet box.

| Benchmark | Params | median | note |
|---|---|---|---|
| `verifyCaseInBatch` | 10 … 10,000 leaves | ~1.3 ms **flat** | O(log n) tree + one Schnorr verify |
| `buildBatchMerkleTree` | 10,000 leaves (cap) | 132.6 ms | linear; max batch cost bounded |
| `buildBatchMerkleProofs` (full set) | 10,000 leaves | ~71 ms total | ~450× vs naïve per-leaf (~O(n²)) |
| `validateAttestationEvent` (v1) | kind-39007, supporting=6 | 1.39 ms | Schnorr-verify floor ~1.3 ms |
| `validateAttestationEventV2` | kind-89, ext=6, supporting=6 | 1.31 ms | same floor |
| `reduceCourtSigningMachine` | 10k transitions, roster=threshold=21 | 110 µs | 30× vs the pre-optimisation implementation (point-validity memo) |
| `reduceCourtVoteMachine` | 10k transitions, roster=21 | 17.8 µs | |
| `reduceCourtConfirmationMachine` | 10k transitions, roster=3 | 9.5 µs | |
| `selectJury` | roster=10,000 | 32.5 ms | 2.7× vs the pre-optimisation implementation |
| `canonicalWriter.encodeHash` | 1,000 field groups | 1.48 ms | 4.4× vs the pre-optimisation implementation |

**End-to-end, not just per-call.** Composing the rows: verifying one case out
of a 10,000-verdict epoch costs ~1.4 ms (a ~14-hash Merkle fold plus one
signature verification), i.e. roughly 700 case verifications per second on one
core, and it is the *same* cost as verifying one case out of ten — so
verification of a settlement does not degrade as the epoch grows. Constructing
that epoch's batch costs ~133 ms for the tree plus ~71 ms for the full proof
set (~204 ms total, ~23 MB of retained heap), and drawing a jury from a
10,000-candidate roster costs 32.5 ms. The signing and confirmation reducers
are far below the signature floor (110 µs and 9.5 µs per transition), so the
end-to-end cost of an epoch is dominated by Schnorr verification, not by the
protocol machinery.

The measured facts the design relies on: **verification scales flat,
batching scales linear** — per-case batch verification is $O(\log n)$ in
the tree plus one signature check, so a 10k-verdict epoch batch costs the
same to verify per case as a 10-verdict one, and the 10k tree build is
bounded and modest. Optimizations never change byte output: the performance
work behind these rows was pinned byte-identical by the differential-parity
suite before landing.

### 11.5 The review record: who reviewed what, and what it is not

The paper's claims were checked more than once, and by more than one kind of
reviewer. This subsection names them and states each one's limits, because
"reviewed" without those qualifiers is precisely the kind of word this paper
should not use.

**1. In-house audit and review program.** Rounds of work conducted *inside
this repository*: adversarial rounds (validator and finality scope,
cross-module state-shape and canonicalization attacks, and the property sweep
that found a mid-ladder dead end); a formal invariant pass that produced the
normative invariant reference from the actual guards; the exhaustive model
checking of §11.2; a cryptographic literature audit that anchors every
mechanism to its source (FROST and Drijvers-style two-round attacks, RFC 9591,
Crites et al. at CRYPTO 2025 for adaptive security, ChillDKG/BIP-445, the
ZF-FROST refresh vulnerability record [20], RFC 6962); a differential-parity
round; a performance round that also records the optimizations it *refused*;
a host-side mechanism audit; a quantitative gap-fills round (capture
probability, per-rail cost of corruption, the P+ε argument, the seed-grinding
bound, and √k stake splitting — App. A, S-15); and a proofs round producing
six line-checked theorems (App. A.2 — T1–T5 on the core protocol, T6 on
attribution under its two named premises). The reviewers were AI agents working in
the repository,
directed by the project. They are not disinterested — they wrote the code they
audited — and that is why §13 labels the evidence by kind rather than treating
it as a single verdict.

**2. Three-round multi-agent editorial audit (2026-11-10).** This document was
then reviewed by a three-round multi-agent program — parallel review agents,
each assigned a section — whose verdicts are applied here: assurance framing
and rank language; related work; provenance hygiene; statement corrections;
disclosure; scope. The output is editorial — wording, structure, and the
statement corrections listed in App. A.3. It found no new cryptographic result
and established none.

**3. Three external AI reviews (three independent external reviewers; 2026-11-10).** Independent
models reviewed *this paper text*. Their scope limits are exact and should be
read as the boundary of what their verdicts mean: **paper-only, no access to
the repository code, no execution of the suite or the benchmarks, no
cryptographic analysis of the implementation, no formal verification.** They
caught overclaims, unstated assumptions, missing related work, and imprecise
statements — which is what a careful reader of a text can do — and they are
not a security audit of the system the text describes.

**4. Fix-and-re-attack rounds (review rounds 2–8 with instrument rounds 29–37,
2026-11-11).** The program then
turned on itself: each round took the *fixes* the previous round shipped and
attacked them as an adversary holding the reducer, the HTTP route, or the env
var. This tier found: a **bond-free escalation** (r29-1, `EXPLOITABLE` — a juror
with no bond quoting a bonded juror's hash, with the audit log naming the wrong
challenger), a **durable inbox that a 65-relay delivery could brick** (T-1), a
**ladder bond that priced membership instead of consumption** (r30-1 — escalation
as a free option worth 363 $b_0$), one payment buying several challengers'
standing (r38-1) and a restored challenge ledger buying a free rung (r40-1), a
**finalize that minted a canonical verdict from a vote ledger it never
re-derived** (r41-1 — reachable through `concede`, and able to settle the losing
side of a case, or an outcome no ballot could name), a **transport that bound
none of the three claims it forwarded** (r8-2 — an attribution forgery into the
append-only escalation log, a stale request opening an unauthorised rung, and a
cross-case replay), a **wire encoding that gave two different case ids one
digest** (r8-1), a **vacuous test ceiling** that had survived
all 23 budgeted tests (r29-10), and — against its own instrumentation — a soak
that had been **red on `main` for two protocol rounds** without anyone noticing
(SOAK-F8). §11.6 states the method, what it is worth, and what it is not; it is
the strongest contributory evidence in this paper in the specific sense that it
is the only tier whose findings were *unknown to the authors until the tier
looked*.

**What none of this is.** No independent human cryptographer has reviewed this
design. No third-party security audit, side-channel analysis, or supply-chain
audit has been performed. Nothing here has been peer-reviewed, and this
document has not been submitted anywhere. Those absences are why §12 gates
deployment engineering and why §13 marks each claim with the *kind* of evidence
behind it instead of asserting that the system "has been verified".

The methodology a reviewer should apply is therefore: not "the authors
assert", but "this claim is anchored to a proof, a machine-checked bound, a
measurement, or a named open obligation — and here is the artifact that says
which".

### 11.6 The review verifies itself

The fourth tier above is not a review of the paper. It is a review of the
**fixes**, and it is the part of the program that produced this paper's most
uncomfortable results — so its method and its limits are stated here rather than
implied.

**Method.** Round $n+1$ takes the artifacts round $n$ shipped as its attack
surface. The attacker is not a reader but a caller: it holds the reducer, the
HTTP route, or the environment variable, and it is bound by one grading rule —
a finding is **`EXPLOITABLE` only when a test in the repository (or a cited host
code path) demonstrates the harm**; otherwise it is **`PARTIAL`** (the guard
exists but is incomplete) or **`BLOCKED`**, with the guard cited by file and
line. Two instruments make the grade auditable rather than rhetorical: the new
tests must *fail before* the fix and pass after (round 29: 15 targeted tests, 4
of them red on the pre-fix head; round 8: 34 tests, **13 red on the released
v0.14.0 head**), and **mutation probes** ask whether the
existing suite notices when a guard is removed (a mutant returning an infinite
simulation ceiling survived all 23 budgeted tests — the ceiling was decorative).

**Why it is stronger than it sounds.** It is the only tier whose findings were
*unknown to the authors until the tier looked*, and it caught four classes that
a reading review does not reach: a **binding asserted in prose but not in the
reducer** (r29-1: the bond was bound to the case, not to the challenger, so a
non-bonded juror could escalate and the audit log named the wrong person); an
**operational brick reachable without a key** (T-1: an inbox that a 65-relay
delivery made unrestorable, i.e. every message lost on the next restart); an
**economic hole inside a structural guard** (r30-1: the witness proved *a bond
exists*, not that *this rung was paid for*, so one bond bought the whole ladder);
and a **value-locking entry that reads a ledger no barrier covers** (r41-1: a
verdict re-derived from votes the machine never validated, because the barrier
for that ledger ran at a transition a restore skips), and a **false accusation
inside a blame protocol** (r54-1: an honest juror blamed for a byte-identical
redelivery, because identity was compared by reference — the failure direction a
blame protocol is least likely to be tested for).

**The canonicalisation class, stated as a rule.** Three of this program's
findings are now the same defect in three different fields: a lone-surrogate
collision in the original machine fuzz (two distinct outcomes hashed
identically), H-6 (two different round bonds hashed to one escalation request
hash, because the preimage omitted the field), and r8-1 (two different `caseId`s
produced one digest, because `TextEncoder` is lossy outside canonical UTF-8).
The pattern is not "hash more fields": it is that **attacker-controlled
identifier encodings must be canonicalised once, with an injectivity pin, per
FIELD** — each field independently restricted to a domain on which its encoding
is injective (canonical UTF-8, no unpaired surrogates, no separator character,
a byte bound), pinned by a collision probe over that field, and hashed with a
domain tag and an explicit absence sentinel. A field that is only *validated*
(a shape check, a hex regex) rather than *canonicalised* remains a member of this
class, and every round since the first has found at least one more field — which
is why the rule is stated per field rather than per schema. The failure is
silent by construction: the hash verifies, the signature is valid, and two
meanings share one digest. It is the class the campaign's taxonomy ranks second
by count (App. A.3; `REVIEWS_INDEX.md` §2).
The two findings are also the reason this paper does not treat its own model
checker as an independent witness: the explorer's escalation-bond property
**mirrored the weak predicate** and agreed with the bug (r29-1). A mirror cannot
catch a mirror; the attack — re-deriving the binding from the threat model,
per-actor — is a genuinely different method, and that is the taxonomy claim
being made here.

| Self-found defect | How it survived | Fix and pin |
|---|---|---|
| **r29-1** — bond bound to the case, not the challenger (`EXPLOITABLE`) | the witness proved *some* accepted bond existed; the factory helper checked the challenger, but the hostile-host threat model speaks the reducer directly; the model-check property restated the same weak check | reducer requires `challenge.idx === challengerIdx` ∧ hash match; INV-ESC-5 restated, model-check property corrected, 2 failing tests now green; residual r29-5 (idx→pubkey pin) |
| **T-1** — 65-relay provenance overflow bricks the durable inbox | `ingest` appended one URL per relay without a cap; `fromSnapshot` rejects > 64 relays as `corrupt_snapshot`, so *one* wrap delivered by 65+ relays made the whole inbox unrestorable — no key required | cap provenance at the first 64 distinct sources (delivery order), keep advancing `lastSeen`, keep restore strict; regression in the load suite |
| **r30-1** — the ladder bond was a membership test | the witness admitted any bond the challenger had ever posted, so $\Delta C_{r+1} = 0$; the structural invariant held while the price was zero | v0.13.0 per-round consumption (INV-ESC-9) + `assertValidEscalationLog` re-derivation at `finalize`; compatibility matrix and 12 tests |
| **r41-1** — `finalize` minted a verdict from a vote ledger it never re-derived (`EXPLOITABLE`) | the round-6 entry matrix asked *which entries read the challenge pool* and answered correctly; nobody asked **which pool each value-locking entry reads**. `finalize` builds the verdict's evidence set from `state.ladder.votes`, and the barrier for that ledger ran at `resolve_round` — which a restore skips. `concede` was the free entry, and `upheld` was not in the hash preimage at all | `finalize` runs `assertValidMassVoteLedger` and **derives** the verdict from the deciding round's `outcomeHistory` record (round, majority, exact winning-id multiset), with `upheld` derived; 4 closures red on the pre-fix head, 40/40 legal flows unchanged (S-23) |
| **r8-1** — one `TextEncoder` preimage, two different `caseId`s (`EXPLOITABLE`) | the wire codec hashed `caseId` through `TextEncoder`, which maps an unpaired UTF-16 surrogate to U+FFFD; two ids that are different strings, different wire documents and different *cases* produced one request hash — the r7 H-6 collision one field over, on the value the host dedupes and the auditor reads | `caseId` normalised once: canonical UTF-8 (no unpaired surrogate), `U+0000`-free, ≤ 256 bytes, so the encoding is injective over the accepted domain; pinned by the collision probe and a 2,000-id sweep (S-24) |
| **r8-2** — the transport bound none of its three claims (`EXPLOITABLE`) | the mapper filled `challengerIdx` from the bond owner and then *forwarded* the wire's `challengerPubkey` without comparing them, deriving `roundIndex` from the case (so the wire's `round` was inert) and never comparing `caseId` with the case. Forwarding a claim is not binding it | `escalationRequestToMachineEvent` requires the host's `{caseId, authenticatedPubkey}` binding — the case it routed on and the key NIP-98 proved — and refuses a mismatch or `round ≠ ladderRound`; ambiguous bond ledgers refused rather than resolved (S-24) |
| **r29-10** — a vacuous test ceiling | the budget helper was unpinned, so a mutant returning `Infinity` passed every budgeted assertion | the helper's default, junk fallback, override and ordering are asserted (3 tests) |
| **r54-1** — a byte-identical replay blamed as equivocation | the collapse compared parsed payloads by **reference** (`existing.parsed.pok === parsed.pok`), which is false for two parses of one signed event, so the "identical duplicate" branch could never fire and every re-delivery fell through to blame — and the same block indexed a *filtered* parse list against an *unfiltered* record list, so blame could land on the wrong juror. The harness owned the comparison, so no protocol test could see it | `signedRecordIdentity` + `collapseSignedRecords` in `courtCeremonyCore.ts`: identity is the signed event id (payload hash as fallback, never arrival position), keyed by `(phase, round, jurorIdx)`, run before any blame reasoning; unparseable records counted, never blamed; both directions pinned on the captured failing trace (§10.2 S) |
| **SOAK-F8** — the soak was red on `main` | nothing re-ran the soak on protocol changes; vendored v0.12.0 required an authority witness while the reference handler played an unwitnessed `escalate` | soak drives the real §9.2 path; unmodified `main` re-measured at 11/17 assertions, 289 stuck cases, 48,089 retries |

**What it is not.** It is still self-review: the same authors choose the targets,
hold both the attack and the defence, and work from the same threat model — so a
specification-level misreading shared by both sides survives it exactly as it
survives the differential parity of §11.3. It has no incentive asymmetry (an
outside reviewer is rewarded for finding something; the author is rewarded for
the release being green). And a fix that nobody attacks is not evidence of
anything. That is why this tier is *added to* the taxonomy of §13, not
substituted for the independent audit that section still lists as absent.

**The full record.** Every round this method has produced — the improvement
rounds 1–4, review rounds 5–21, the 2026-11-10 external reviews
(the external review reports), review rounds 2–8, and the instrument rounds 29–37 that
supply the measurements quoted here — is mapped in
[`REVIEWS_INDEX.md`](REVIEWS_INDEX.md): per round, the attack surface, the
findings by severity, where the fix landed (PR and release), and how each
residual was dispositioned; plus the **nine-class failure taxonomy** the
campaign has actually found (trust-boundary pinning, state-restore divergence and
its over-strictness mirror, bond/economics binding, report-vs-decision mismatch,
vacuity, flood/eviction, attribution, and — added at round 8 — **identifier
canonicalisation**, whose three instances are the pre-mainnet lone-surrogate
collision, H-6 and r8-1) and every headline number with the artifact
that produced it. The `REVIEW_ROUND_*.md` documents remain the authoritative
statements; the index is the map, and it names the source for each number.

### 11.7 Evidence at scale, across processes, and over time

Three artifacts extend the evidence beyond single-process, single-instance
checks. Each is stated with the scope it actually has, because all three are
easy to over-read.

**Statistical corpora.** Nine seeded campaigns — confirmation sequences, tallies,
Merkle batches, signed attestation events, jury draws, encodings, escalation
witnesses, epoch rotations and whole finality chains — run **1,187,000 units and
3,745,566 assertions with zero failures in 10.1 minutes** of corpus time on the
reference host; the three round-29 campaigns are the v0.12 surface (10,000
witness events over a 27-row matrix through the real reducer: 740 accepted,
9,260 typed refusals, 0 raw errors; 1,000 kind-39018 batches across 39 cohort
rotations; 5,000 verdict chains with witnessed escalations and terminal-witness
refusals). CI runs a bounded fast subset of every campaign, so the corpus is
enforced continuously rather than quoted. **Scope:** these are *statistical*
sweeps over generated inputs — the exhaustive counterpart is §11.2, and neither
subsumes the other (App. A, S-20).

**A three-day fault-injected soak of the host pipeline.** 30,000 settlements
(10,000/day over 3 virtual days plus a 38 h drain = 110 virtual hours) in 5.7
minutes of wall clock, **32/32 assertions green**: the 19 pre-existing
invariants now measured *across* epoch boundaries, plus 13 for rotation,
retention, faults and the bonded-witness path. Zero lost deadlines, zero
double-publishes, zero re-applications, sat-exact ledger parity per day and
cumulatively (150,180,128 sats), zero unattributed spurious redeliveries, zero
unaccounted acks, one machine feed per accepted escalation request. The faults
are seeded and deterministic: relay partitions that hold writes and deliver them
late or out of order, 10 % mid-day juror churn, coordinator restarts with all
volatile state dropped, 100 witness-storm events per day (replays, wrong round,
forged bond, case mismatch), and a PITR-style ack-cursor rollback of −2 h. The
§9.2 witness path ran at volume through the real escalation service (1,627
requests, 1,393 machine feeds, 0 duplicate feeds, ≤ 2 escalations per case).
**It found three real defects, one of them about itself:** SOAK-F8 — the older
soak had been **red on `main` for two protocol rounds** (the reference handler
emitted an unwitnessed `escalate`, which vendored v0.12.0 refuses), measured on
unmodified `main` at 11/17 assertions, 289 stuck cases, 48,089 handler retries;
SOAK-F7 — the reconcile replay overlap is a re-*serve* window, not a
delivery-delay bound, so a partition longer than the overlap walked the cursor
past unserved acks (8 of 184,620 silently lost), fixed by lagging the watermark
one overlap behind `now`; and SOAK-F11 — a ladder rung that re-draws an
already-served juror inserts nothing against the `(case, juror, kind)` unique
key, so that juror's ack bound to no row and no error was raised. **Scope:** the
soak runs unmodified services against an in-memory Postgres and a virtual clock,
so it validates logic, ordering and event volume — not real-Postgres
serialization, fsync latency or relay RTTs. It is a host-repository artifact
(App. A, S-22).

**Transport: one operational brick, and the ceremony across real processes.**
The round-30 transport campaign attacked the durable inbox and the NIP-59 seal
layer, and found T-1 (§11.6): a single wrap delivered by 65 or more relays
produced a snapshot the restore path must reject, so **the entire inbox —
every message, not just that one — was unrestorable on the next restart**, and a
hostile relay set could trigger it for a legitimate recipient without any key.
The fix caps a record's provenance at the first 64 distinct sources (delivery
order, so it is deterministic), keeps advancing `lastSeen`, and leaves the
restore check strict so a tampered store is still rejected; the seal-layer
suites pin the attacks each layer catches, including the honest boundary that a
*consistent* forgery is stopped by the roster gate rather than the wrap. The
same round ran the ceremony as **N = 3…7 real OS processes** — separate PIDs,
heaps, identities, state directories and poll cursors, exchanging signed Nostr
events through a loopback relay that assigns the total message order, with the
production parsers and the real Pedersen DKG and FROST rounds, and a coordinator
that re-derives the group key from the published commitments and verifies the
aggregate itself. `SIGKILL` mid-DKG makes every survivor fail closed with
`DKG_MISSING_PARTICIPANT` and accept **no** group key (the attempt is never
shrunk to a threshold subset); `SIGKILL` mid-signing still completes the DKG and
then fails closed with `SIGN_MISSING_REVEAL` and no signature; a cross-round wire
replay is detected as equivocation, the replayer is disqualified, and no
signature is produced. **Scope, stated because it is the standing objection
this harness answers:** the harness itself is still *localhost* — one kernel,
one clock, no packet loss, partitions, clock skew or congestion; the relay is
honest and always available; custody (HSMs, disk encryption, backup/restore) is
not simulated; and Byzantine liveness is unchanged (one dead juror stalls the
attempt). The *coordination* structure is real, and the same ceremony was then
run **across three separate hosts** — three kernels, three clocks, three network
paths, one juror per box, a relay on a fourth and a coordinator on a fifth, with
a real `SIGKILL` delivered over ssh mid-signing — which answers the "one
machine" objection while leaving the *distribution* gap for **independent
operators** open: every box, key and bond in that run belongs to one person
(PO-14, App. A, S-19, S-26).

**The continuous programs: ~100 hours of rails and ceremony.** A single run is
a point; the property that matters is that the thing keeps working. Two
unattended programs produce that evidence, both writing append-only JSONL and
both accounting for downtime rather than hiding it. The **rail soak** runs every
five minutes in a light mode, hourly in a full adversarial mode and every six
hours in a deep mode, exercising the bond and settlement verification paths
against multiple independent sources with per-source health and a quorum rule
(an absent configured source can never satisfy quorum alone); it records a
`gap` when the kernel boot id changes or the elapsed time exceeds the cadence,
so a reboot is a hole in the series and never a failure. The **ceremony soak**
runs the three-box ceremony every six hours, rotating `happy-k2`, `happy-kn`,
`kill`, `replay` and `reorder` (with `silence` opt-in), and its status block
reports the verified-signature rate for honest scenarios — which must be 100 % —
and the signed rate for fault scenarios, which must be 0 %. The discipline that
makes the series usable is a **classification rule**: every red run is either a
*rail bug* or a *harness bug*, decided by evidence, and the two are counted
separately. At the time of writing the running tally is **one genuine rail bug**
(the verifier checked value readability *before* spend state, so a confidential
Liquid output — which has no plaintext value — reported `VALUE_UNVERIFIABLE`
where the correct answer was `SPENT`; fixed by checking spend state first, while
an *unspent* confidential output still refuses) and **eight harness bugs**, each
regression-locked (a cached depth snapshot, a source-layer refusal counted as a
failure, a tip-skew comparison, a status block that reported arithmetic instead
of the armed timer, and four of the same family). The rail soak was at 22.7 of
100 hours when this text was assembled (371 cycles, ETA recorded in the series),
so the number is a *running* tally rather than a completed programme — and the
ceremony half is running on the same discipline: two back-to-back unattended
runs at the time of writing, one `pass` with a verified signature and one `kill`
with none.

**Determinism of the harness itself.** A verification programme that reports
flakes as findings has to be deterministic, and this one was not: the suite
shipped no `vitest.config.ts`, so 1,383 tests inherited vitest's absolute 5 s
default (49 more declared their own literals — 1,432 latency sites in total),
three assertions compared elapsed time, and eight sites passed fixed subprocess
deadlines. The evidence that this was a *measurement* defect and not a
correctness one is that the failing set differed in every loaded run: 7 red,
6 red, then green over 1,873 tests, sharing only two test ids. The fix is by
construction rather than by budget — no test asserts a duration, the harness
ceiling is derived from a load measurement taken on the box that runs the tests,
and a static guard in `__tests__/determinism.test.ts` re-checks the rules on
every run — with the result that the ten flaking targets went from up to 4/20
to **0/20** (18 failing test-runs of 1,340 before, 0 of 1,280 after), and the
one genuinely clock-dependent mechanism that remained (a juror child's absolute
phase deadline) was fixed at the source: the deadline now bounds **silence**,
not elapsed time, so a loaded box is no longer indistinguishable from an absent
juror — the honest phase that used to abort as `DKG_MISSING_PARTICIPANT` while
the juror was alive and working (App. A, S-27).

### 11.8 Which environment establishes what — the evidence hierarchy

**Terminology: this text names the network, not the product mode.** The chain
BAO's hosts run today is a **private signet**: a custom signet — Bitcoin Core
with an operator-supplied challenge, so the consensus rules are Bitcoin's, but
the only miner is BAO. *Demo* is a **product mode** (the play-money `demo`
route in the app), not a second chain, and it runs on the private signet.
Code and configuration keep the identifier `demo` — environment variables,
`/demo/*` routes, package and module names, and the `demo` member of the
session-parameter enum `COURT_ENVIRONMENTS` (which carries `demo`, `signet`,
`mainnet`) — so a reader grepping the implementation finds `demo` wherever this
paper says *private signet*; the two names are one environment, not two.

**The hierarchy.** Rail evidence is ranked by who else could have produced it.

1. **Public testnet4 / public Liquid testnet / public signet (`signet-public`) —
   strongest.** A public chain: external miners, an independent validator set, no
   BAO control of block production, and a fee market and mempool we do not own.
   Evidence from here is the evidence a reviewer should weigh first, and it is
   the only evidence that speaks to liveness under parties who are not us.
   **Both priority rails now have evidence at this tier.** On public **testnet4**,
   three court-locked 2-of-2 court⊕juror bonds of 100,000 sat each were funded by
   a real 0.00563475 tBTC deposit (block 161026), verified `BOND_RAIL_PROVEN`
   with `scriptBinding:"configured"` — court-locked, not merely owned — by
   **two independent sources**, the project's own `bitcoind` and the third-party
   `mempool.space/testnet4`, agreeing on script, value, spent-ness and height;
   and a slash spend signed with both keys passed `testmempoolaccept`
   (`allowed`, vsize 137) and was deliberately not broadcast. On public **Liquid
   testnet**, three faucet-funded per-seat bonds (100,000 sat each; the legacy
   court-only lock
   `tex1p54n3s42ng7je5kwplpfz05qt3z5xk4lwwxup8ue5k43l2t69qvhs25et48` is now
   refused `BOND_JUROR_UNBOUND`) verified court-locked **and juror-bound** — the
   leaf commits the juror key and `OP_DROP`s it — with `blockstream` and
   `liquid.network` agreeing; the same outpoints under another seat's key were
   refused `BOND_JUROR_MISMATCH`, and a court slash spend was constructed and
   validated without being broadcast. The Liquid run also refused once, when the
   two sources disagreed,
   which is the fail-closed behaviour the design asks for. The ceremony that
   spends a seat on those proofs ran across three separate boxes and produced one
   group key and one verified signature; a genuinely spent bond lost its seat
   with no key and no signature (§8.5, App. A, S-26).
2. **Private signet — used only where the public testnet does not carry the
   rail** (today: **Lightning** hold invoices and **Cashu** ecash). Every result
   from it is labelled *private signet*, and a reviewer should read that label as
   "executes and settles under real consensus rules, with no external
   counterparty". The bond results this programme first obtained on the private
   signet (three funded 2-of-2 bonds, one group key, one verified signature, a
   spent bond losing its seat) are labelled that way and are now **superseded**
   as evidence by the public-testnet runs above — they remain in the record
   because they are what made the public runs cheap to attempt.
3. **No chain at all.** Everything in §11.1–§11.7 that involves no network —
   the suite, the model checker, the differential, the corpora, the
   performance baseline, the soak, the multi-process ceremony — is property
   evidence about *this package's* code, labelled by what it is rather than by
   where it ran, and it is not upgraded or downgraded by the list above.

**What the public-testnet bond evidence buys, and what it does not.** It buys
four things the private signet cannot: **an independent verifier** (one of the
two agreeing sources is a third party, so the result is not a self-report);
**a mempool and fee market we do not operate** (the funding transaction, the
bond outputs and the validated slash spend are visible to, and reproducible by,
anyone); **block production we do not control**, so depth and reorg
assumptions are tested against someone else's miner; and **a per-seat
commitment, not merely a court lock** — on testnet4 the 2-of-2 embeds the juror
key, and on Liquid the leaf commits it (`<juror> OP_DROP <group> OP_CHECKSIG`),
so a bond presented under the wrong seat is refused rather than silently
accepted (LJ-1, closed in v0.16.2; App. A.3). It does **not** buy the three
things that would make a rail *claim*: (i) **settlement release** — what is proven
is the bond, not the spend that pays a winner, which stays host-mediated on
every deployed rail (PO-15; a Liquid release covenant is a compiled, tested
prototype — App. A, S-30 — not funded, not deployed);
(ii) **independent funding** — the testnet4 relay node carries no wallet at all,
so that deposit came from a human with an external wallet, and the Liquid bond
came from a public faucet: neither is a counterparty who chose to transact with
us; and (iii) **an adversary who is not us** — every box, key and
bond in the ceremony belongs to one operator, so the ceremony evidence remains a
coordination demonstration (PO-14). A public-testnet bond result therefore
establishes that a court-locked, juror-bound bond *exists, is verifiable by a
stranger, and is slashable*; it does not establish that the surrounding
settlement system is decentralised or adversarially tested.

**What the private signet buys, and what it does not.** It buys full control of
block production and of the funded wallets; **real Bitcoin consensus rules** —
the same script, sighash and standardness semantics as mainnet, unlike a
`regtest` chain that will accept what mainnet refuses, which is why a Taproot or
covenant construction can be exercised against a real interpreter here at all;
and **deterministic funding** — a faucet we operate, so a test is re-run rather
than waited for, which is what makes a bond, a premium or a slash reproducible
at all. It does **not** buy the three things that make a rail result externally
credible: **no external parties** (every counterparty in the flow is ours, so
nothing is tested against an independent signer, payer or relay), **no public
validator set** (one operator mines, so reorg, censorship and depth assumptions
are untested), and **no adversarial liveness** (no competing mempool, no fee
market we do not set, no third party who can decline to propagate). A
private-signet result therefore establishes that a construction *executes and
settles*; it does not establish that it *survives an adversary who is not us*.
That is the sentence to apply to every `private signet` label in this text and
in the repository's rail notes, and it is why the public chains outrank it.

---

## 12. Production gates (honest status)

Implemented and test-covered **in the protocol package**: selection lottery
and verification (stake-weighted and zero-stake reputation modes); Pedersen
DKG with possession-bound complaints; vote, signing, DKG, and
universal-confirmation state machines with the multi-round ladder; monotonic
clock ledgers; attestation formats (v1 frozen, v2 finality binding) and
validation with the fail-closed dispatcher; bond ownership proofs and the
**bond gate** (host-supplied verification command, typed refusals, roster
enforcement before the DKG); escrow
ledger and slashing plan; LN and Liquid settlement-rail math; kind-39018
batch attestations and epoch-cohort records; appeal
coordinator/watcher/timing with host-injected transport; NIP-44/NIP-59
private transport; host-key lifecycle, outbox, inbox, recovery.

Remains **host-side or pre-production** (engineering, not design):

1. Rail *execution* — real LN/Liquid node adapters that lock, settle,
   cancel, slash, and broadcast (private per the secrecy boundary). The rail
   order and the environment that can prove each rung are §9's; the ranking of
   those environments' evidence is §11.8's. The **bond** rung is now proven on
   public testnet4 and Liquid testnet (§8.5); the **release** rung is not, and no
   rung is claimed as proven until its evidence comes from a public chain *and*
   covers the spend that pays a winner.
2. Cross-client ceremonies — DKG/signing across independent juror devices
   over encrypted channels (the package ships the machinery; production
   consumers must run it distributed). The *coordination* half is exercised
   across N = 3…7 real OS processes with independent identities, crash and
   replay fault injection, third-party message ordering and independent
   verification (§11.7, App. A, S-19) — first on one host, then across three
   separate hosts and a separate relay (App. A, S-26). What remains is the part
   the boxes cannot supply: **independent operators**, network asynchrony, real
   relay failure modes, key custody (every key in the run is a 0600 file on one
   person's machine) and machine-independent timing — PO-14, stated in the same
   words in the harness note.
3. Contract-enforced phase deadlines on-chain (currently coordinator-level).
4. ChillDKG suite upgrade (planned; `pedpop-v1-experimental` is the active
   suite and must never be *labelled* ChillDKG; ChillDKG shares must never
   feed `@vbyte/frost` signing until BIP-445 vectors and cross-implementation
   parity pass).
5. Independent side-channel audit, supply-chain pinning, and a public
   testnet bounty. Differential parity against a *third-party* FROST
   implementation remains open — the differential-parity suite (§11.3) covers
   the Court's own pure functions against in-house restatements, so a
   cross-implementation FROST differential is the remaining half of this gate.
   The upgrade triggers that gate the pinned `@vbyte/frost` version are in the
   literature audit §6 (App. A, S-7).
6. **Settlement binding (A6).** The deployed lane is host-mediated: the cohort
   authorises, the host releases. Three pieces are open. Two are still
   specified and not shipped — the spend-session binding (the signing-session
   hash extended with `marketId ‖ attestationDigest ‖ planHash ‖ sighash`, and
   a signer that refuses a spend partial without a valid attestation) and the
   market-creation coverage rule that a market must not outlive its cohort —
   and both, with the settlement-binding note's §2 and §4, are unchanged. The
   third has moved: the `CHECKSIGFROMSTACK` judge leaf for Liquid
   binary/escrow rails is **prototyped** as `BaoCourtEscrow.simf` (App. A,
   S-30) — a real FROST 2-of-3 aggregate over a canonical settlement message is
   verified by consensus over a payout plan the covenant itself recomputes, and
   the 9-case matrix rejects the wrong outcome, a foreign group key, a
   different plan, a malformed signature, a redirected winner, a replay against
   another dispute's covenant, and a non-funder refund. It is **compiled and
   tested, not deployed**: there is no funding or PSET flow, no post-dispute
   transfer into the covenant, `P_dispute` is still issued by the host's DKG
   (the script consumes the key, it cannot verify the ceremony), the host still
   assembles and broadcasts, the constants are fixed at creation, settlement
   under it is fully public, and its evidence is `pset run`, not a regtest
   consensus spend. Until those land, the correct description of every deployed
   rail is "threshold attestation + host-mediated release", never "no single
   party can release".
7. **Lightning forfeiture (PO-16).** Panel A's preimage is derivable by anyone
   (§9.1), so refusing to pay an incoherent juror is a host policy plus an
   attributable race, not a cryptographic forfeiture. Either a settlement
   construction with a secret witness or migration of the economic layer to
   the script-enforced panel closes it.
8. **The economic layer is host policy, and part of it lives outside this
   package.** The package enforces the *shape* — the per-round bond must be
   distinct, consumed once, present when the case demands it (INV-ESC-9) — but
   not the *amounts*, the cap, or the bond registry: `deriveCourtEconomicCap()`
   is a host function (r29-9), the per-round price `ΔC_R = 3^R b_0` is host
   policy, and one on-chain bond accepted as the challenge bond of two cases is
   a host-registry dedupe duty with a chain verifier, not a reducer predicate
   (r29-4; the escalation route currently checks the hex shape only). The
   residuals are registered with their closure paths in the round documents
   (App. A, S-17, S-18, S-21); the two that were reachable in the host
   deployment — the cap measured on a client-declared number (r29-7) and the
   ladder read live from the environment after the cap froze (r29-8) — are
   closed there (server-side exposure basis, per-market ladder freeze, effective
   cohort size, `min(cap)`), which is precisely why they are listed here as a
   gate rather than as shipped evidence.
9. **The escalation transport must be wired before the strict policy is
   enforced (H-6, r8-2).** The package ships the codec (§6.2) and the reducer
   demands the witness; the *host* still has to adopt the v2 body schema and the
   domain-v2 request hash (or the field is dropped the moment it is parsed), and
   to pass the required binding — the case id it routed on and the pubkey
   NIP-98 authenticated. Two orders are mandatory rather than cosmetic: the
   transport lands **before** any case is created with `requireRoundBond`, or
   every escalation on that case is refused and the ladder parks at its last
   resolved round forever; and a host that builds `escalate` events by hand
   instead of through the codec re-opens r8-2 by construction. The one
   `challengerPubkey` a reducer accepts is an index-derived claim, never an
   identity, so the attribution duty stays with the adapter (App. A.3, H-6;
   `PER_ROUND_BOND.md` carries the five-point upgrade checklist).

---

## 13. Scope of verification

A single sentence such as "the court is secure" would hide five different
claims with five different kinds of evidence. Table 2 separates them. The
column "Status" uses four labels and nothing else: **proven** (a written
argument with its premises stated — line-checked for T1–T6 in App. A.2, and a
reduction to a cited theorem elsewhere); **machine-checked** (exhaustive or
bounded exploration of the implementation itself, within declared abstraction
limits); **empirically evaluated** (measured or differentially tested, with the
method named); and **open obligation** (a named gap, PO-* in the obligation
register, with its closure path). A claim that carries more than one label is
listed with the weakest link named.

The four labels say *what kind* of evidence stands behind a claim. They do not
say how the evidence stays honest as the code moves under it, and that is a
distinct question with a distinct answer, so the taxonomy has a fifth axis: the
**review that verifies itself** (§11.6). A status is a snapshot; the property
this paper actually relies on is that each round re-attacks the previous round's
fixes with the reducer, the route or the env in hand, requires a failing-before
test to call something `EXPLOITABLE`, and re-runs the whole battery on the new
head. Seven of this paper's own defects were found that way and not by a
reviewer: a bond-free escalation (r29-1), an inbox a 65-relay delivery could
brick (T-1), a ladder bond that priced membership rather than consumption
(r30-1), a verdict minted from an unvalidated vote ledger (r41-1), a wire
identifier that gave two cases one digest (r8-1), a transport that bound
none of the claims it forwarded (r8-2), and a ceremony harness that accused an
honest juror of equivocation (r54-1) — plus a soak that was red on `main`
without anyone noticing (SOAK-F8).
The axis is listed here because it *earns* the labels above over time; it is
also the weakest defence in the table by authorship, since the attacker and the
author are the same people — which is exactly why the independent audit remains
the one absent tier (§11.5) and nothing below is labelled *independently
verified*.

**Table 2. What is guaranteed, under which assumptions, by what evidence.**

| Claim class | The claim, precisely | Assumptions | Evidence | Status |
|---|---|---|---|---|
| **Cryptographic security** — attestation unforgeability | No attestation validates under the pinned group key unless $\ge M$ distinct certified shares signed that exact message triple (session, outcome, round, signer set). | Schnorr EUF-CMA; FROST binding-factor soundness (KG20/RFC 9591, adaptive form under LDVR [19]); honest-key generation; the pinned library implements those semantics (probe- and differential-pinned, not verified from source — GAP-5a). | Theorem T5 (App. A.2), proved; the verification direction is conditional on the crypto premises; the pipeline direction (valid attestation ⇒ distinct partials) is unconditional. Who signed a given attestation is Theorem T6: the bare aggregate names no one, and the session journal is what attributes it (conditional on the certified-share pin P1 and authenticated entries P2). | **Proven** (conditional) + **open obligation** PO-13 (assumption watch), GAP-5a (dependency fidelity) and PO-18 (attribution is detective; the journal is host-side in v0.11) |
| **Cryptographic security** — secrecy of the group key | Fewer than $M$ corrupted jurors learn nothing about $f(0)$, and the public ceremony transcript yields at most $m$ interpolation points to a coalition of size $m$ under possession-bound complaints. | Shamir perfect privacy [2]; honest majority $m+1 \le t$ for the complaint bound; the DKG never has a dealer. | Shamir privacy (§2.3) and the transcript-counting argument (§2.4), both with premises stated; the complaint-binding suite pins the mechanism the argument relies on. The transcript bound is *not* a line-checked theorem. | **Proven** (reduction to Shamir privacy + counting argument) + **empirically evaluated** (forged- and unattributable-complaint rejection) |
| **Protocol safety** — state machines | Every reachable state of the vote, confirmation, signing and DKG machines satisfies the INV-* bundle; no illegal transition is accepted; no illegal escalation witness opens a round; no raw `TypeError`/`RangeError` escapes; and — in the *opposite* direction — a legal host state is not refused. | ECMAScript semantics (premise J1), canonical UTF-8/hex inputs, monotone host clock. | Theorem T4 (structural induction over event sequences, all roster sizes) plus exhaustive model checking of three machines (15 instances, 3.87M states, 60,020,684 illegal-witness probes with 0 accepted, 0 raw throws) within n ≤ 3–4 and reduced clocks; 159 stated invariants, each with an enforcement pointer. The over-strictness direction is pinned by a shape × reader matrix over 12 legal host shapes plus a sweep that requires every exported barrier to accept a declared lane projection unless an allow-list names why not (r12-1: 42 of 185 host court tests were red before the fix; `docs/LANE-PROJECTION.md`). | **Proven** (T4) + **machine-checked** (three machines; DKG machine is invariant-pinned only, RS-1) + **empirically evaluated** (over-strictness matrix) |
| **Protocol safety** — tally and encoding | The verdict is a function of the reveal multiset; the tie-break is a strict total order; canonical encodings are injective and prefix-free per schema, and **per field**: every attacker-controlled identifier is normalised into a domain on which its encoding is injective (canonical UTF-8, no unpaired surrogate, no separator, byte-bounded) before it enters a preimage. | J1; SHA-256 collision resistance for the hash bindings. | Theorems T1 and T3 (proved); exhaustive differential over small domains; the UTF-8-vs-UTF-16 divergence pinned; the per-field rule pinned by collision probes on the `caseId` (r8-1) and the round-bond slot (H-6). | **Proven** + **empirically evaluated** (in-house differential, §11.3); the per-field generalisation is an *engineering rule* with three instances of evidence, not a theorem over future fields |
| **Protocol safety** — batch inclusion | Accepting an inclusion proof implies the recomputed leaf is in the committed set; domain separation blocks leaf/node confusion. | SHA-256 collision resistance; Schnorr EUF-CMA for the manifest signature. | Theorem T2 (proved; soundness conditional, completeness unconditional); exhaustive proof verification for n ≤ 128 plus the cap. | **Proven** (conditional) |
| **Protocol safety** — finality | A stale artifact cannot satisfy current policy: v2 binds epoch, tier, threshold, signer-set root and batch root in-band, and v1-shaped events fail v2-only policy. Within a case, the verdict at `finalize` is re-derived from the deciding round's append-only history record and must agree with the re-validated vote ledger. | Consumers pin the expected group key — *caller pins, not the event* (an unpinned consumer accepts any group's signature); for the in-case verdict, a **consistent** forgery of votes + history + pending verdict is undetectable at this layer and must be excluded by the host's ballot admission check. | §7.3 design + adversarial validator reproduction suite; §6.1's three-ledger barrier, attacked along all four paths to `final`; T5 covers the signature, not the pinning duty. | **Machine-checked** (within the suite) + **open obligation**: the pinning duty is a trust assumption, not a mechanism (PO-10 for the unbounded v1 path); the consistent-forgery residual is host-owned (r41-2) |
| **Protocol safety** — selection | The draw is publicly recomputable from the published seed and block hash, samples without replacement with probability ∝ $\sqrt{w}$ on the stake path, and fails closed on invalid weights. | Uniform 32-bit draws from SHA-256; the seed is unbiased at the required depth (A5). | Exponential-race proposition (§4.2, proof sketch); statistical differential (chi-square, moments, winner law over 100k draws); property tests for fail-closed behaviour. | **Empirically evaluated** + **open obligations** PO-2 (seed anchoring / grinding) and PO-17 (cross-engine ordering) |
| **Operational resilience** | Up to $N-M$ jurors may be absent without preventing a signature; an unresponsive or censoring oracle cannot block the refund path; no wedged state exists in the three model-checked machines; and the ceremony and the rails keep working over time, not once. | A2 (≥ M honest jurors participate); relay delivery liveness L1; absolute deadlines enforced (contract-level enforcement still open); a bonded seat requires a host-verifiable bond. | Model-checked no-dead-ends and termination (P3/P4) for three machines; refund path by construction; the end-to-end simulation; a three-day fault-injected soak at 30,000 settlements (32/32 assertions, faults: partitions, churn, restarts, witness storms, cursor rollback) on the host side; the ceremony across N = 3…7 real OS processes with crash/replay injection, then across three separate hosts (§11.7); and two **continuous programs** — a rail soak (5-min light / hourly adversarial / 6-hourly deep, boot-gap accounting, per-source health, a running tally of **1 rail bug** to **8 harness bugs**, all regression-locked) and a 6-hourly ceremony soak whose honest-signature rate must stay 100 % and whose fault-scenario signed rate must stay 0 % (§11.7, App. A, S-28). | **Machine-checked** (bounded) + **empirically evaluated** (soak, ceremony, continuous programs — one operator, virtual clock or owned boxes) + **open obligations** PO-3 (partition/eclipse liveness — no availability proof) and the on-chain deadline gate (§12.3) |
| **Operational resilience** — prototype gap | A single-process ceremony reveals all shares to whoever compromises the process. | — | Stated as a production gate (§12.2); the *coordination* half (separate processes, identities, ordering, independent verification) is exercised on one host and then across three separate hosts, all owned by one operator (§11.7). | **Open obligation** PO-14 (cross-client deployment; independent operators, network asynchrony, key custody) |
| **Economic robustness** | Coherent jurors strictly prefer revealing; non-reveal and double-voting are dominated by honest play *given* coherent-majority focal behaviour, slashing exceeds any capturable bribe, escalation is priced per rung (a consumption test, not a membership test), and selection is unpredictable. | The Schelling-point focal strategy (Kleros model [9, 18]); a bribe market that prices below the slash; unpredictable selection (§4); per-round bond amounts posted by the host at `ΔC_R = 3^R b_0`. | Integer-exact redistribution with a conservation check; the 50/100% split; clawback idempotence; the per-round consumption invariant (INV-ESC-9) and its restored-snapshot re-derivation; the measured ladder arithmetic (free-option cost 363 $b_0$, deterrence −2.40 %→−1.86 % of $V$, venue/griefer 0.86×→54.1×, derived cap and flip round, churn 2.47× short, κ slack) — App. A, S-21. | **Empirically evaluated** (arithmetic, invariants, and a re-verified incentive model) + **open obligation** PO-1: the bribe equilibrium for a $\lceil 2N/3\rceil$-of-$N$ jury is *not* modelled; the composite-SLA residual (attendance vs coherence) is named in §7.4; the ladder *amounts* and the bond registry stay host duties (§12.8) |
| **Economic robustness** — Lightning panel | Panel A orders settlement after the verdict, but does not enforce forfeiture. | Honest host behaviour + attributable release. | §9.1 analysis. | **Open obligation** PO-16 |
| **Bond integrity** — a seat costs a proven bond | A juror keeps its seat only if a host-supplied check proves an unspent bond of at least the required value, bound to the key that will actually sit — on testnet4 by the 2-of-2's second key, on Liquid by a leaf that commits the juror's key — and locked to the court script. Every other outcome excludes the juror, and a roster that falls below threshold produces no roster, no key and no signature. | The host's verifier is honest and reads the chain (this package holds no chain client); the bond is court-locked when `scriptBinding:"configured"`; the check runs on the coordinator, so a lying coordinator is not detected by the ceremony. | `bondCheckGate.ts` + `__tests__/bondCheckGate.test.ts` (the argv contract, the strict output parser, every roster decision); live runs across three boxes — three bonds `PROVEN`, one group key, one **verified** signature, and a genuinely spent bond → `ROSTER_BELOW_THRESHOLD` with no key and no signature; public testnet4 (3 × 100,000 sat court-locked 2-of-2, two agreeing sources, slash spend validated and not broadcast) and public Liquid testnet (3 × 100,000 sat per-seat locks, `jurorBinding:"committed"`, two agreeing sources; the same outpoints under another juror → `BOND_JUROR_MISMATCH` ×3, the legacy coin → `BOND_JUROR_UNBOUND`, a court spend constructed and validated but not broadcast, a ceremony where one box presented another seat's bond → `ROSTER_BELOW_THRESHOLD`) — §8.5, App. A, S-26. | **Empirically evaluated** (public testnet4 + Liquid testnet, and a live three-box ceremony) + **closed**: LJ-1 (the Liquid lock now commits the juror key while the slash stays unilateral, App. A.3); **open limit**: a bond proves collateral at verification time, never future honesty, and the commitment protects the *court* from a re-presented bond, not the juror from a malicious court (PO-15) |
| **Rail validity** — the bond rail | A court-locked bond exists on a **public** chain, is verifiable by a party who is not us, is bound to the seat that presents it, and is spendable by the slash path (testnet4: court key ∧ juror key; Liquid: the FROST group key alone, with the juror key committed in the leaf). | Two independent sources agree on script, value, spent-ness and depth; the court key is honest (and held by one operator); depth meets policy. | The two public-testnet runs (§8.5); the slash spends — testnet4 signed with both keys and accepted by `testmempoolaccept` (vsize 137), Liquid constructed and validated leaf-by-leaf (output key, NUMS control block, BIP-340 under the group key, `PUSH32 OP_DROP PUSH32 OP_CHECKSIG → TRUE`) — neither broadcast; the negative cases that must refuse — `BOND_SCRIPT_MISMATCH`, `BOND_JUROR_MISMATCH`, `BOND_JUROR_UNBOUND`, `BOND_PROOF_UNPARSEABLE`, `BOND_SPENT`, `BOND_KEY_NOT_XONLY_LIFTABLE`, `BOND_ORACLE_DISAGREEMENT`; and the rail soak's single genuine verifier bug (spend state must be checked *before* value readability, because confidential Liquid outputs carry no plaintext value) — §11.7, §11.8, App. A, S-26/S-28. | **Empirically evaluated** (public testnet4 and Liquid testnet) + **open obligations**: settlement *release* on those rails (PO-15), and the honest note that both fundings came from a human deposit and a public faucet, not from an independent counterparty |
| **Settlement binding** — on-chain verdict enforcement (Liquid, prototype) | Given a disputed value locked under the court-verdict release covenant, a release requires a FROST aggregate signature under the per-dispute group key $P_{\mathrm{dispute}}$ over `settle(d, o) = sha256(prefix_o ‖ DISPUTE_ID ‖ plan_root(o))`, where `plan_root(o)` is recomputed **in-covenant** from the same winner array the script enforces; the wrong outcome, a foreign group key, a different plan, a malformed signature, a redirected winner, a cross-dispute replay and a non-funder refund all fail; after `TIMEOUT` the funder reclaims unilaterally, and a valid verdict stays spendable (no revocation). | Schnorr EUF-CMA under $P_{\mathrm{dispute}}$; SHA-256 collision resistance; the Simplicity/Elements interpreter implements `bip_0340_verify` and introspection as documented; $P_{\mathrm{dispute}}$ is a genuine threshold group — the script cannot tell, so threshold-ness is a property of the ceremony and the published attestation, not of the covenant. | `BaoCourtEscrow.simf` + builder + the 9-case matrix (host-side changes, App. A, S-30): a **real Pedersen-DKG 2-of-3 FROST aggregate** over `settle(d,"A")` accepted by `pset run`; the other outcome's verdict, a foreign group key, a different payout plan, an all-zero signature, a redirected winner, a replay against **another dispute's** covenant (with a positive control on its own) and a non-funder refund rejected; refund accepted at `TIMEOUT` and rejected one block early; a verdict accepted *after* `TIMEOUT`; the message format pinned (dispute id, outcome, plan and plan **order** each change it). | **Prototype — compiled and tested, not deployed**; **open**: no funding/PSET flow, no post-dispute transfer into the covenant, $P_{\mathrm{dispute}}$ still host-issued (the ceremony is not verifiable in-script), the host still assembles and broadcasts, confidentiality forfeited, MAX 8 winners, `pset run` is not a regtest consensus spend, and the paper's other PO-15 surfaces (filer/dispute bond, appeal lane, L1 where no CHECKSIGFROMSTACK exists) are untouched |
| **Real-world validity** | The design's assumptions hold on live infrastructure: honest juror mass, encrypted channels between independent devices, relay liveness, Bitcoin seed freshness, bonded seats that are real collateral, and a release path that enforces the attestation. | A2, A3, A5, A6. | The protocol package is unit- and simulation-tested; the ceremony runs across real OS processes, then across three separate hosts with a real bond gate armed; the host pipeline has been soaked at 30,000 settlements with injected faults; bonds are proven court-locked **and juror-bound** on public testnet4 and Liquid testnet; *no* live multi-operator ceremony has been run at the scale the design targets, the release path is host-mediated on every **deployed** rail (the Liquid covenant is a compiled, tested prototype, not deployed), and every box, key and bond in the ceremony belongs to one operator. | **Open obligations** PO-14, PO-15 (prototype landed; funding and deployment open), plus the §12 engineering gates (settlement release, independent operators, third-party audit); LJ-1 is closed (App. A.3) |

Two readings of Table 2 matter. First, the rows marked **proven** are proofs
*of the specified protocol* under stated premises — not proofs that the
implementation refines the specification; that link is the differential and
model-checking evidence, which is in-house. Second, every row carries at least
one open obligation, and those obligations are the paper's honest perimeter:
they are the difference between "designed and checked" and "deployed and
independently audited".

A third reading follows from §11.6 and matters for the rows that moved in
the fix-and-re-attack rounds: three of the entries above are weaker than they were two rounds
ago *and say so*. The escalation authority row gained a consumption invariant
because the previous row was a membership test (r30-1); the operational row
gained a soak and a ceremony because neither existed; and the economic row went
from "arithmetic and invariants" to a re-derived incentive model with two
premises corrected — one of which (r30-3) says the paper's own prompt was wrong
in our favour, which is the kind of correction a self-review is *least* likely
to make and therefore the one worth publishing. None of that upgrades a status
label. A fix that survived an attack is still a fix that only its authors have
attacked.

A fourth reading is the opposite direction, and it is new in this revision: two
rows changed *tier* rather than wording. The bond rows are the first in this
paper whose evidence comes from **public** chains — an independent verifier, a
mempool we do not own, block production we do not control — and §11.8's
hierarchy is what makes that a different kind of claim rather than a louder one.
The same two rows say what the public tier still does not buy: the release step
(PO-15) — the covenant row above is a prototype on no chain, so the deployed
release step is still the host's — and a counterparty who is not the operator. What they no longer carry is
the Liquid juror binding: v0.16.2 closed it (LJ-1, App. A.3) with a leaf that
commits the juror key, and the residual that remains is the trade-off the closure
chose — the juror cannot veto the court's slash and is not protected from one
(PO-15). That is the shape every rail claim in this text will have to take: a
named environment, a named verifier, and a named gap.

---

## 14. Conclusion

BAO Court replaces the single-key dispute fallback with a just-in-time FROST
threshold oracle — and, in its current form, with a *universal* one:
juries form only when needed (or once per epoch for standing cohorts), no
party ever holds the group secret, every verdict rests on panel evidence
rather than the platform's word — though release is host-mediated on every
deployed rail and can proceed without one (PO-15), with the on-chain
enforcement of the verdict now built as a compiled, tested Liquid covenant that
is not yet deployed (App. A, S-30) — and a verdict is a single ordinary Schnorr
signature — or one signature covering an entire epoch's verdict cohort via
a Merkle batch — that any observer can verify with an $O(\log n)$ inclusion
proof. The economic layer (ownership proofs, escrow ledger, Kleros-style
slashing, flip-flop clawbacks, and a bond gate that makes a seat cost a proven
bond) and the dual-rail settlement specification
(Lightning hold invoices, Liquid script escrow) are deterministic and
publicly recomputable; custody, execution, retention, and SLA policy stay
with hosts. The design is backed by an evaluation methodology rather than an
assertion: six line-checked theorems, 159 stated invariants, exhaustive
reachability model checking of three of the four ceremony machines on bounded
instances (the DKG machine is invariant-pinned only) with 60,020,684 illegal
escalation witnesses dispatched and none accepted, in-house
differential parity, a regenerable performance baseline, statistical corpora of
1,187,000 cases and 3,745,566 assertions, a three-day fault-injected soak at
30,000 settlements, a ceremony across real OS processes — on one host, then
across three separate hosts — two continuous programs that ran the rails and the
ceremony unattended for ~100 hours, and **court-locked, juror-bound bonds proven
on public testnet4 and Liquid testnet**, and a
literature-anchored audit record (§11), with §13 stating which claim rests on
which kind of evidence — and §11.6 stating why the program's habit of attacking
its own last release is the reason those numbers are worth citing at all. What
remains is not only deployment
engineering: the distributed ceremony with independent operators (PO-14), the
concession half of the escalation authority (§6.2), and the settlement-binding
constructions
(§9.2, PO-15/PO-16) are protocol work, alongside the independent auditing and
external replication this paper cannot supply. Three obligations are newly
registered here (PO-16, PO-17, PO-18 — attribution is detective), and the
settlement binding that the deployed rails leave to the host is PO-15 — now
part-built: a Liquid covenant that enforces the verdict by consensus is
compiled and tested (App. A, S-30), with funding, deployment and a regtest
consensus spend still open. Review rounds 2–8
registered no new obligation codes: they re-attacked, they shipped the fixes
those attacks required (a challenger-bound bond, a bounded inbox provenance, a
per-round consumption rule, a re-derived verdict, a canonical identifier and a
transport that binds what it forwards), and they
left their residuals where residuals belong — named, graded, and owned, in the
round documents (App. A, S-17, S-18, S-21, S-23, S-24). The rounds after them
followed the same rule: a bond gate, a stable identity, a replay that is no
longer blamed as equivocation, and a harness that no longer decides verdicts by
the clock — each shipped with the test that was red before it (App. A, S-26 to
S-28).

---

## References

1. C. Komlo, I. Goldberg. *FROST: Flexible Round-Optimized Schnorr Threshold
   Signatures.* **SAC 2020** (Selected Areas in Cryptography, LNCS 12804);
   IACR ePrint 2020/852. (The standardized form is RFC 9591 [11].)
2. A. Shamir. *How to Share a Secret.* CACM 22(11), 1979.
3. T. P. Pedersen. *A Threshold Cryptosystem without a Trusted Party.*
   EUROCRYPT 1991.
4. P. Feldman. *A Practical Scheme for Non-interactive Verifiable Secret
   Sharing.* FOCS 1987.
5. NIP-44 — *Encrypted Payloads (Versioned).* Nostr Implementation
   Possibilities.
6. NIP-59 — *Gift Wrap.* Nostr Implementation Possibilities.
7. BIP-340 — *Schnorr Signatures for secp256k1*; BIP-341 — *Taproot*;
   BIP-350 — *Bech32m*.
8. M. Drijvers et al. *On the Security of Two-Round Multi-Signatures.*
   IEEE S&P 2019.
9. C. Lesaege, F. Ast, W. George. *Kleros: Short Paper v1.0.* 2018.
10. FROST-BIP340 DKG draft (Blockstream Research); BIP-445 (ChillDKG) —
    planned suite upgrade, not the active suite.
11. RFC 9591 — *Threshold Schnorr Signatures (FROST).* IETF, June 2024.
12. RFC 6962 — *Certificate Transparency.* IETF, June 2013 (the unbalanced
    Merkle-tree construction §7.2 follows).
13. T. Dryja. *Discreet Log Contracts.* 2017 (the DLC oracle construction:
    pre-committed nonce, one signature per outcome, pre-signed execution
    transactions).
14. UMA Protocol (Risk Labs). *Optimistic Oracle* and *Optimistic Oracle v3*
    specifications, 2020–2023.
15. J. Peterson, J. Krug, M. Zoltu, A. Williams, S. Alexander. *Augur: A
    Decentralized Oracle and Prediction Market Platform.* 2015
    (arXiv:1501.01042).
16. Chainlink Labs. *Off-Chain Reporting (OCR2) Protocol Specification*, 2021;
    L. Breidenbach et al. *Chainlink 2.0: Next Steps in the Evolution of
    Decentralized Oracle Networks*, 2021.
17. T. Ruffing, V. Ronge, E. Jin, J. Schneider-Bensch, D. Schröder.
    *ROAST: Robust Asynchronous Schnorr Threshold Signatures.* ACM CCS 2022.
18. Kleros. *Yellow Paper* (juror incentives, appeal fees, and the ERC-1497
    evidence standard), 2019.
19. E. Crites, J. Katz, C. Komlo, S. Tessaro, C. Zhu. *On the Adaptive Security
    of FROST.* CRYPTO 2025 (IACR ePrint 2025/1061) — FROST's fully adaptive
    security under the low-dimensional vector representation (LDVR) assumption.
20. CVE-2025-58359 — ZF FROST: the `frost_core::keys::refresh` path accepted a
    reduced `min_signers` without validation, which did **not** lower the
    threshold (signing at the smaller threshold still failed) but did reduce the
    security of participants' shares; fixed in 2.2.0 (2025), which validates the
    parameter. The refresh invariant of §10.2 D exists because of this failure
    class, not because the group threshold silently moved.

---

## Appendix A. Artifact provenance and audit record

This appendix carries everything that is *about* the artifact rather than
about the protocol: where each normative document lives, which proof backs
which theorem, what the reviewers' finding codes referred to, how to regenerate
each number, and what the review record does and does not include. The body
cites these entries as `(App. A, S-n)`, `T-n`, or `A.n`.

### A.1 Normative documents

| ID | Document | Path |
|---|---|---|
| S-1 | Settlement binding (three bindings, cohort-lifetime rule; §2.2's (ii-b) now has a compiled prototype, S-30) | `docs/SETTLEMENT-BINDING.md` |
| S-2 | Complaint protocol (possession-bound, victim-authored) | `docs/COMPLAINT-PROTOCOL.md` |
| S-3 | Universal-confirmation design proposal | host repository design proposal |
| S-4 | Escrow and slashing | `docs/ESCROW-SLASHING.md` |
| S-5 | Settlement rails (Lightning, Liquid) | `docs/SETTLEMENT-RAILS.md` |
| S-6 | Review register and open-obligation register (PO-1…PO-18) | `docs/REVIEW_SIMULATION.md`; `docs/THREAT_MODEL.md` §6 |
| S-7 | Cryptographic literature audit (mechanisms as used) | `docs/CRYPTO_AUDIT.md` |
| S-8 | Invariant reference (INV-*, extracted from the guards) | `docs/FORMAL_INVARIANTS.md` |
| S-9 | Threat model (adversary classes, attack tree, residuals) | `docs/THREAT_MODEL.md` |
| S-10 | Evaluation chapter | `docs/EVALUATION.md` |
| S-11 | Reproducibility contract | `docs/REPRODUCIBILITY.md` |
| S-12 | Claim-to-evidence cross-check ledger | `docs/CROSS_CHECK.md` |
| S-13 | Performance baseline (methodology, full tables, repro log) | `docs/benchmarks/BASELINE.md`, `baseline-medians.json`, `repro-log-2026-11-10.txt` |
| S-14 | Module map | `README.md` §10 |
| S-15 | Economics gap-fills (capture probability, per-rail cost of corruption, P+ε, seed-grinding bound, √k stake splitting — the external reviews' quantitative asks, each with derivation and residual) | `docs/proofs/economics/05-review-gapfills.tex.md`; numbers reproducible from `scripts/review-quant/economics.mjs` |
| S-16 | Attributable signing (session journal, RFC 9162 log, batch-signing duty) | `docs/ATTRIBUTABLE_SIGNING.md` |
| S-17 | Review round 3 — attacking the fixes that round 2 shipped (r29-1…r29-10, grading rule, residuals) | `docs/REVIEW_ROUND_3.md` |
| S-18 | Per-round escalation bonds (v0.13.0 consumption test, compatibility matrix, derived cap and flip round) | `docs/PER_ROUND_BOND.md` |
| S-19 | Multi-process ceremony (N real OS processes, chaos kill/replay, Byzantine-relay modes incl. split-view, and the honest scope of what it proves) | `docs/MULTI_PROCESS_CEREMONY.md` |
| S-20 | Statistical corpora (nine campaigns) + the witness-aware model-check tables | `docs/benchmarks/SCALE_CAMPAIGN.md`; `docs/benchmarks/campaign-2026-11-11.json` |
| S-21 | Economic expert re-verify of the post-fix layer (r30-1…r30-5: bond consumption, churn cap, κ slack, decay pairing) | `docs/proofs/economics/06-expert-verify.tex.md`; numbers reproduced by `scripts/review-quant/economics.mjs` §6 |
| S-22 | Three-day fault-injected soak (30,000 settlements, 32/32 assertions, SOAK-F7/F8/F11) | host repository soak notes and artifact |
| S-23 | Review round 7 — attacking v0.13.2 and the R41 host fixes (r41-1, r41-2, r41-T1-doc, H-1…H-7; the sign-rule grid, the legacy clamp's readers, the strict-policy upgrade order) | `docs/REVIEW_ROUND_7.md` |
| S-24 | Review round 8 — attacking the v0.14.0 escalation transport and the r41-1 barrier (r8-1…r8-6; the wire-refusal matrix, the required host binding, the four paths to `final`, the consistent-forgery boundary) | `docs/REVIEW_ROUND_8.md` |
| S-25 | Campaign report (what was run, found and shipped; the residuals with their owners and triggers) | `docs/CAMPAIGN_REPORT.md` |
| S-26 | Bond gate, stable juror identities, and the funded-bond evidence (public testnet4 + Liquid testnet court-locked **and juror-bound** bonds, the validated unbroadcast slash on each rail, the per-seat `BOND_JUROR_MISMATCH`/`BOND_JUROR_UNBOUND` negatives, the spent-bond negative, the odd-Y rule, the distributed ceremony across three boxes) | `docs/MULTI_PROCESS_CEREMONY.md` §"The bond gate" and §"Stable identities and funded bonds"; `docs/DISTRIBUTED_CEREMONY.md`; `bondCheckGate.ts`; `__tests__/bondCheckGate.test.ts`; host-side changes, **#2669** and the bond verifier / the Liquid bond-binding verifier |
| S-27 | Test determinism — load-insensitivity by construction (the inventory, the reproduction, the derived watchdog, the static guard, the measured before/after) | `docs/TEST_DETERMINISM.md`; `__tests__/helpers/watchdog.ts`, `__tests__/helpers/determinism.setup.ts`, `vitest.config.ts`, `__tests__/determinism.test.ts` |
| S-28 | Continuous programs — the ~100-hour rail soak (cadence, boot-gap accounting, per-source health, the rail-bug/harness-bug tally) and the 6-hourly ceremony soak (JSONL series, scenario rotation, status rates) | `docs/MULTI_PROCESS_CEREMONY.md` §"The continuous program (distributed soak)"; `scripts/court/distributed-ceremony-soak.mjs`, `ceremony-soakctl.sh`, `scripts/court/systemd/` |
| S-29 | Over-strictness in the round-counter barrier and the `projection:'lane'` fix (r12-1; the reader-aware rule, the shape × reader matrix, the host migration, the 42/185 → 189/189 measurement) | `docs/LANE-PROJECTION.md`; `__tests__/overStrictness.test.ts`; host-side changes |
| S-30 | On-chain settlement binding — the court-verdict release covenant (`BaoCourtEscrow.simf`): the two message commitments, the branch logic, the timeout trade-off, the 9-case matrix with a real FROST 2-of-3 aggregate, and the full residual list (PO-15, prototype) | host repository: the on-chain settlement-binding notes and implementation |

### A.2 Proofs and machine-checked artifacts

| ID | Result | Artifact |
|---|---|---|
| T1 | Encoding injectivity and per-schema prefix-freeness | `docs/proofs/01-encoding.tex.md` |
| T2 | Merkle soundness (completeness unconditional; soundness under SHA-256 CR + Schnorr EUF-CMA) | `docs/proofs/02-merkle-soundness.tex.md` |
| T3 | Tally well-definedness (verdict as a function of the reveal multiset; strict total tie-break) | `docs/proofs/03-tally.tex.md` |
| T4 | Machine safety for all roster sizes (structural induction over event sequences) | `docs/proofs/04-machine-safety.tex.md` |
| T5 | Attestation soundness (pipeline direction unconditional; verification direction under Schnorr/FROST premises) | `docs/proofs/05-threshold-soundness.tex.md` |
| T6 | Signing-session attribution (the bare aggregate is unlinkable; the journal reconstructs and attributes it) — conditional on the certified-share pin (P1) and authenticated append-only entries (P2) | `docs/proofs/attribution.tex.md` |
| — | Premise registry (J1, E1–E2, H-JS1/2, S1–S5), lemma gaps (GAP-5a: dependency fidelity, probe-pinned not source-verified) | `docs/proofs/README.md` |
| — | Protocol-level games: DEF-1…DEF-4 (`ATTFORGE`, `VERDICTCONS`, `CHAINFORGE`, `CONFLIVE`), THE-1…THE-4, residuals and GAP-20a/b | `docs/proofs/security/` |
| — | Economics layer proofs | `docs/proofs/economics/` |
| — | Independent second model of the vote/confirmation machines (Quint 0.33.1 + Apalache): 42 scenario tests, 10 000 seeded simulation runs per machine with all invariants checked per state, and a bounded symbolic check to depth 10 — no violation; committed run log. **Outside the one-command reproduce contract** (needs `quint` + Java 21) | `proofs/mechanized/court.qnt`, `run.sh`, `quint-run.log`, `README.md` |
| — | Lean 4 mechanisation of single finality (`oracle_single_finality`, `machine_final_certified_unique`, `finalize_barrier`, `machine_alone_insufficient`): build clean with no `sorry`, axiom audit limited to `propext`/`Quot.sound`; the signature scheme is *abstracted* (`Signed` is uninterpreted), so this checks the finality machine, not the cryptography. **Outside the reproduce contract** (needs `lean`/`elan`) | `proofs/lean4/SingleFinality.lean`, `Axioms.lean`, `run.sh`, `lean-run.log`, `README.md` |
| — | Exhaustive model-check fixture (15 instances, 3,869,232 states, 60,020,684 illegal-witness probes, 0 accepted) and its generator | `__fixtures__/model-check-summary.json`; `scripts/model-check.mjs` |
| — | Witness-aware model-check tables and the nine-campaign statistical corpora | `docs/benchmarks/SCALE_CAMPAIGN.md`; `docs/benchmarks/campaign-2026-11-11.json`; `scripts/campaign/run-campaign.mjs` |
| — | Multi-process ceremony (N = 3…7 OS processes, kill/replay chaos, Byzantine-relay split-view/loss/reorder/replay/silence matrix) | `scripts/court/multi-process-ceremony.mjs`, `scripts/court/juror-child.ts`; gated by `__tests__/r30MultiProcessCeremony.test.ts`, `__tests__/r33ByzantineRelay.test.ts` |
| — | Escalation-witness and per-round-bond pins | `__tests__/reviewRound3.test.ts`, `__tests__/escalationWitness.test.ts`, `__tests__/perRoundBond.test.ts`, `__tests__/ladderEconomics.test.ts`, `__tests__/penaltyAging.test.ts` |
| — | Escalation request wire codec (canonical round-trip, strict refusal matrix, the required host binding, a pinned known-answer digest) | `__tests__/escalationRequestWire.test.ts`, `__tests__/reviewRound8.test.ts`; `courtEscalationRequest.ts` |
| — | Review-round 7 closures (the finality re-derivation, the non-reader entry matrix, the 40-flow over-strictness walk, the sign-rule edges and grid) | `__tests__/reviewRound7.test.ts`; `docs/REVIEW_ROUND_7.md` |
| — | Transport/seal/MLS suite | `__tests__/r30SealGames.test.ts`, `__tests__/r30MarmotTransport.test.ts`, `__tests__/r30InboxOutboxLoad.test.ts` |
| — | Differential-parity suite and its restatements | `__tests__/differentialParity.test.ts`; `__tests__/reference/` |
| — | Whole-court simulation | `__tests__/simulateCourt.test.ts` (`npm run simulate:court`) |

### A.3 Finding codes referenced by this text

The body names each finding in prose; this table is the mapping to the codes
used in the repository, so that a reader can follow the trail without the codes
cluttering the argument.

| Code | Finding | Disposition |
|---|---|---|
| F-2 | A present-but-empty policy pin was silently accepted | Fail-closed: empty pin invalid (§7.3); `docs/FORMAL_INVARIANTS.md` |
| F-3 | A restored confirmation/outcome ledger could direct clawbacks at arbitrary indices | Ledger barrier re-derived at `resolve_round` and `finalize` (§6.1); `docs/FORMAL_INVARIANTS.md` |
| F-12 | Stale-timestamped events could be replayed into a restored snapshot | Monotonic clock ledger in all four machines (§6.4) |
| F-13 | "No single party can release" did not describe the shipped host-mediated rail | Corrected statement of the binding (§1.2, §3.2, §12.6); `docs/SETTLEMENT-BINDING.md` |
| F-14 | **The paper's premise for PO-15 was wrong in a way that flattered the gap.** It implied CHECKSIGFROMSTACK was the blocker, and that no shipped script verified a program-chosen message. In fact `BaoOracleEscrow`, `BaoOracleEscrowV2` and `BaoDepositEscrowV3` already use `bip_0340_verify((pk, msg), sig)` — which *is* the CSFS primitive — over a message the spender never supplies. The real gaps were three: a single key instead of the per-dispute FROST group $P_{\mathrm{dispute}}$; a message that binds a *market*, never a *dispute*; and no covenant that **recomputes** the payout set (`BaoOracleEscrow` bakes a `payout_root` the script never checks against the winner arrays it enforces) | Premise corrected here and in `docs/SETTLEMENT-BINDING.md` §2.2; the correct construction is built as `BaoCourtEscrow.simf` — `plan_root(o)` over active slots, `settle(d,o) = sha256(prefix_o ‖ DISPUTE_ID ‖ plan_root(o))`, both recomputed in-covenant — and proven by a 9-case matrix. **Prototype, not deployed** (App. A, S-30) |
| A-1 | Signer-set freeze vs distinct commitment set in the signing machine | Invariant in the model-checked bundle (§11.2) |
| C-2 | Composite-SLA consumption obligations (threshold above the 0.5 floor; participation definition) | Stated as host duties (§7.4) |
| A-3 | "Formalized adversaries" family was described as exhaustive | Wording corrected in `docs/EVALUATION.md` |
| r29-1 | The escalation bond was bound to the **case**, not the **challenger**: a juror holding no bond could escalate on a bonded juror's accepted hash, and the audit log named the wrong person (§10.2 P) | Challenger binding in the reducer (`challenge.idx === challengerIdx` ∧ hash); INV-ESC-5 restated; the model-check property corrected — it had mirrored the weak check (S-17) |
| r29-2 | The escalation witness log had no tamper barrier: a restored snapshot could append a fabricated record and finalize on it | `assertValidEscalationLog` re-derived at `finalize`; INV-ESC-8 (S-17) |
| r29-3 | One accepted challenge bond funded **every** round of the same case | Re-graded MAJOR economically by r30-1 and closed by per-round consumption in v0.13.0; the legacy membership semantics remain the compatibility default (S-18, S-21 §1) |
| r29-10 | A vacuous test ceiling: a mutant returning `Number.POSITIVE_INFINITY` passed all 23 budgeted tests | The budget helper is pinned — default, junk fallback, override, and ordering (§11.1) |
| r29-7 / r29-8 | The economic cap measured a client-declared creation liquidity and was never re-assessed; the ladder depth was read live from env after the cap froze | Closed host-side: server-side exposure basis and per-market ladder freeze; what the fix leaves is r30-2 (S-17, S-21 §2) |
| r30-1 | The ladder bond was a **membership** test, not a consumption test: $\Delta C_{r+1} = 0$, so escalation was a free option worth 363 $b_0$ | Per-round bond witness + consumption rules, v0.13.0; INV-ESC-9; restored-snapshot re-derivation (S-18, S-21 §1) |
| r30-2 | A frozen ladder configuration is a *ceiling*: the panel a cohort can actually seat is $\min(N_{\text{cfg}}, \text{drawable})$, so 135→45 seats is 2.47× short of its own invariant | Host: cap re-derived at the effective $N$, `min(cap at creation, cap now)`, `cap_degraded` flag; a concession is never blocked (S-21 §2) |
| r30-3 | The prompt's premise was wrong: a weaker-than-supermajority quorum **tightens** the cap ($\kappa_q = 2.75$–$4.64$), so the correction is slack, not exposure | Premise corrected in the paper; no code change; **SAFE** (S-21 §3) |
| r38-1 | The challenge pool had **no uniqueness**: one paid bond bought two challengers' standing (a two-step r29-1 bypass) | `accept_challenge` dedupes by `(idx, bondProofHash)` and one hash → one index per case; the ledger barrier re-derives it (S-19, `REVIEW_ROUND_5.md`) |
| r40-1 | `escalate` re-derived the log but not the challenge pool it reads, so a restored ledger bought a free rung | Challenge-ledger barrier before the witness is used (S-18; `REVIEW_ROUND_6.md`) |
| r40-3 | The bond witness is unique but not **owned**: a derivable witness is preemptable, so a non-owner registers it first and holds the only escalation right | Registered; host verifier must bind the witness to the event author; the `accept_challenge` pubkey change (v0.14) is the snapshot-side closure (§8.4) |
| r40-4 | The retired composed predicate (`cap ≤ derivedCap`) disagreed with the sign rule at the break-even rung | `ladderCapWithinBound.ok` is sign-based (`cap < flipRound`); the retired composition regression-locked (§8.4) |
| r41-1 | `finalize` minted a canonical verdict from a vote ledger it never re-derived; reachable through `concede`; `upheld` was caller-supplied and absent from the hash preimage | Mass-vote barrier + verdict **derived** from the deciding round's `outcomeHistory` record, `upheld` derived; 4 closures red on the pre-fix head, 40/40 legal flows unchanged (§6.1, §6.3; S-23) |
| r41-2 | A **consistent** forgery (vote ledger + history record + pending verdict rewritten to agree) is undetectable in a pure state machine | Registered, **host-owned**: the ballot admission check is the anchor; closure path is a per-round vote commitment in a signed attestation (§6.1, §13) |
| r41-T1-doc | `deriveMaxLadderRounds`' monotonicity sentence said "non-increasing in $a_f$" — the direction is the opposite | Docstring corrected; both text and behaviour pinned (§8.4; S-23) |
| r8-1 | `caseId` was encoded lossily: an unpaired UTF-16 surrogate and U+FFFD are different ids with one `TextEncoder` preimage, hence **one request hash for two requests** (H-6 one field over) | `caseId` canonicalised once — canonical UTF-8, NUL-free, ≤ 256 bytes — so the encoding is injective over the accepted domain; collision probe + 2,000-id sweep (§6.2; S-24) |
| r8-2 | The transport **bound nothing**: an unverified `challengerPubkey` wrote a non-escalator into the append-only log, a stale wire `round` opened a rung nobody authorised, and a `caseId` crossed cases | `escalationRequestToMachineEvent` requires the host's `{caseId, authenticatedPubkey}` binding and `round === ladderRound`; ambiguous bond ledgers refused (§6.2; S-24) |
| r8-6 | `resolve_round` appended onto a history that outran nothing, producing `[1,4]` — a history no later barrier accepts, so the case bricked with value locked | `onResolveRound` requires `outcomeHistory.length === ladder.round − 1`; a legal two-round ladder still resolves `[1,2]` (S-24) |
| r12-1 | The round-counter barrier required `ladderRound = 0` whenever no `ladder` object was present. That is true of every state the machine produces and **false of the state a host persists**: the host's lane projection carries `ladderRound ≥ 1` with no `ladder`, so the barrier refused a legal host state — **42 of 185** host court tests red across 8 suites | Declared provenance instead of shape: `projection:'lane'` (absent ⇒ the machine produced it), an explicit reader argument on `assertRoundCountersAgree`, and a shape × reader matrix over 12 legal host shapes with a sweep that refuses a new barrier silently re-stricting a legal state — `docs/LANE-PROJECTION.md` (S-29); host 189/189 green |
| r54-1 | A **byte-identical redelivery was reported as equivocation** and an honest juror blamed (`equivocatingJurors:[2]`, `duplicatesIgnored:0`): the collapse compared parsed payloads **by reference**, which is false for two parses of one signed event, so the identical-duplicate branch could never fire. A false accusation in a blame protocol is a correctness bug — in a bonded deployment it is the input to a slash | Identity is the **signed event id** (payload hash as fallback, never arrival position), collapsed per `(phase, round, jurorIdx)` in `courtCeremonyCore.ts` (`signedRecordIdentity`, `collapseSignedRecords`) before any blame reasoning; unparseable records are counted, never blamed; both directions pinned by the captured failing trace and a constructed genuine equivocation (§10.2 S, §11.6) |
| LJ-1 | **The Liquid covenant bound the case, not the juror.** The on-chain 2-of-2 committed to the juror's key, so a bond could not be re-presented for another seat; the Liquid bond lock committed to the case only (`<group> OP_CHECKSIG`), so the same outpoint could in principle be presented under a different juror key | **CLOSED in v0.16.2 (host-side changes).** The lock's leaf is now `<juror_xonly> OP_DROP <group_xonly> OP_CHECKSIG`: the juror key is **committed, not required** — `OP_DROP` discards it before `OP_CHECKSIG`, so the court still slashes with the FROST group signature alone and the slash stays **unilateral** (a 2-of-2 was rejected because it would give a hostile juror a veto over its own slashing, and a pre-signed slash is impossible: destination and txid are unknown at bond time). The verifier derives the expected per-seat script from `(group key, request.jurorPubkey)` and refuses with `BOND_JUROR_MISMATCH` (another seat's or court's lock), `BOND_JUROR_UNBOUND` (the legacy court-only lock — re-lock required), `BOND_PROOF_UNPARSEABLE` (no juror key to bind against) or `BOND_UNVERIFIABLE` (no group key); proofs record `jurorBinding: committed\|none` + `bondScriptHex`, and the spender refuses a lock that does not match the row's juror. **Proof (public Liquid testnet, 100,000 sat, two agreeing full Esploras):** three bonds `PROVEN` under their own jurors (`63342daa…:0`, `be0daf85…:0`, `0bb85a03…:0`); the same outpoints under another juror → `BOND_JUROR_MISMATCH` ×3; legacy `c2f11565…:0` → `BOND_JUROR_UNBOUND`; the court's spend constructed, validated (output key from the leaf, 33-byte NUMS control block, BIP-340 signature under the group key, leaf executes `PUSH32 OP_DROP PUSH32 OP_CHECKSIG → TRUE`) and **not broadcast**, with wrong-seat variants refused by builder **and** validator; ceremony positive — every seat `PROVEN` in 1.9–2.1 s, DKG + signing, one verified signature — negative — a box presenting another seat's bond excluded → `ROSTER_BELOW_THRESHOLD`, no key, no signature (§8.5). **What it does not buy:** the juror cannot veto the court's slash — and, conversely, the leaf does **not** protect the juror from a malicious court, which is PO-15's territory; the on-chain 2-of-2 takes the opposite trade (protects the juror, needs cooperation), and the binding covers seat bonds (the public filer/dispute bond remains shape-only) |
| RAIL-1 | The rail soak found a genuine **verifier** bug: the Liquid bond verifier checked value readability **before** spend state, so a confidential output — which has no plaintext value (`value: None`, both sources agreeing it was spent) — reported `VALUE_UNVERIFIABLE` instead of `SPENT` | Spend state is checked first; an **unspent** confidential output still refuses `VALUE_UNVERIFIABLE`; the fix is the first genuine rail-side bug the ~100-hour soak caught (§11.7, S-28) |
| H-1 | A gate priced at constant $\rho = \beta$ assesses a ladder whose rule needs the **realised** `bond/V`: a 5× growth in $V$ drifts the safe cap from 5 to 1 while the gate still blesses 4 | **Host fix**: re-price at escalation from the frozen bond over current exposure; expose $\rho$ as a stated assumption (§8.4; S-23) |
| H-2 | `a_f = 1` (and $\rho+\beta$ overflow) yields an infinite bound, i.e. every depth is "safe" — legal in the package, refused by the host's env resolver | Documented + pinned in both layers; the host must keep `assumedAccuracy` off any env-sourced path (S-23) |
| H-3 / H-5 | The legacy depth clamp is read by some consumers unclamped (a deeper row *raises* the derived cap), and the backfill **writes** the clamped depth so a transient env value freezes legacy rows permanently; $derivedCap = 0$ is floored to the most profitable rung instead of refusing the ladder | **Host fix**: route every reader through the clamped value, write the configured depth (or add a re-widening action), and make `derivedCap = 0` a refusal (§8.4; S-23) |
| H-4 | The clamp metric increments per **read** with no market label, so juror-controlled retries inflate it; the "missing" counter is used as a gauge | **Host fix** (metrics hygiene): emit once per (market, source) per boot, label by market, expose depth as a gauge (S-23) |
| H-6 | The escalate body schema cannot carry `roundBondProofHash` and the request hash omits it, so a strict case's escalation cannot be submitted at all — and the transport must land **before** the policy is enforced | **Package half shipped** (v0.14.0 codec, domain v2); host must adopt the body + hash and pass the binding before enforcing (§6.2, §12.9; S-23/S-24) |
| H-7 | `resolveMaxLadderRounds(env)` has no caller while the freeze module's header says escalation reads it | **Host fix**: delete or re-wire, and correct the header (S-23) |
| T-1 | Provenance overflow: a wrap delivered by 65+ relays produced a snapshot the restore path must reject, so the **whole** durable inbox was unrestorable — triggerable by a hostile relay set without any key | Provenance capped at the first 64 distinct sources by delivery order; `lastSeen` still advances; restore stays strict (§11.7) |
| MC-F7 | A variant instance whose state space equals its base's is not exercising what it claims | Instance repaired (19,822 → 116,906 states) (§11.2) |
| MC-F8 | All-digit witness fixtures made the "uppercase hex" probe a no-op | Fixtures carry hex letters; the illegal-witness assertion catches the class (§11.2) |
| SOAK-F7 | The reconcile replay overlap is a re-*serve* window, not a delivery-delay bound: 8 of 184,620 acks were silently lost across a long partition | Lagged cursor watermark (one overlap behind `now`) (S-22) |
| SOAK-F8 | The one-day soak had been **red on `main` for two protocol rounds** (an unwitnessed `escalate` against the v0.12 vendor); nothing re-ran it on protocol changes | Soak drives the real §9.2 witness path; unmodified `main` re-measured at 11/17 assertions, 289 stuck cases (S-22) |
| SOAK-F11 | A ladder rung that re-draws an already-served juror inserts nothing against the `(case, juror, kind)` unique key — no error, no alert | Fresh-draw tracking + the `ack_no_silent_loss` assertion (S-22) |

**Finding codes are namespaced per artifact**, deliberately: `F-2`, `F-3`,
`F-12`, `F-13` and `A-1`/`A-3` are the formal-invariant and editorial rounds;
`MC-F7`/`MC-F8` are the model checker's own fixture defects; `SOAK-F7`/`F8`/`F11`
are the soak's; `r29-*`, `r30-*`, `r33-*`, `r38-*`, `r40-*`, `r41-*` and `r8-*`
are review-round findings (each round numbers its own; round 8's namespace is
`r8-*`, not a continuation of the campaign counter, and the two systems are
never mixed inside a document); `r12-*` is review round 12's and `r54-*` is the
campaign round that produced the replay/equivocation fix (the campaign counter
and the review-round counter are separate series, so `r54-1` is not "review round
54"); `LJ-1` is a **cross-repository residual namespace** for the Liquid
juror-binding gap — closed in v0.16.2, kept as a code so the closure and its
trade-off stay citable, and `RAIL-1` is the rail soak's own verifier finding — a
namespace that exists because a continuous program is a reviewer too; `H-n` is
the **host-disposition** namespace and
it is *per round* — `H-2` in round 4 is not `H-2` in round 7, a collision the
index records rather than hides, and round 7 folded its predecessor's `H-2` into
`H-1`; `T-1` is the transport
campaign. The paper names each with its namespace so that two unrelated `F7`s
never read as one finding — a provenance defect the round-23 paper check did
find in an earlier draft.

Statement corrections applied to this text in the 2026-11-10 editorial round,
recorded here rather than in the body: "structurally invalid" → "publicly
detectable, with the detection procedure" (§3.3); "independent reimplementations"
→ "in-house differential" (§11.3, §12.5); the privacy claim reconciled with the
`OP_CHECKMULTISIG` `M`,`N` disclosure (§1.2, §9.2); commit–reveal described as
stopping copying but not buying (§5); the $M-1$ / $N-M$ bounds stated together
(§1.2, §10.1); the complaint argument rewritten around what an outsider learns
from the public transcript (§2.4); the Lightning preimage's public
computability stated as an exposure (§9.1, §10.2 O); the selection formula
reconciled with the code, including 32-bit collisions, boundary clamping, and
cross-engine `Math.log` (§4.2); proactive refresh specified rather than
asserted (§10.2 D); the duplicate attack-vector label corrected (two vectors
were both "M"; the relay vector is now N). Version numbers, test counts,
finding codes and file paths were moved here from the body; the version
history itself is `CHANGELOG.md`.

### A.4 Artifact inventory and regeneration

| Artifact | Command / location | Count (2026-11-17, at `v0.17.2`) |
|---|---|---|
| Test suite | `npm test` | 2,150 passing, 1 environment-gated live test skipped, 99 files (measured at `4124790`, the `v0.17.2` tag + 4 commits; the tag alone is 2,132 / 98 files. Per-round pinned count: App. A.1, S-12 §1) |
| Typecheck | `npm run typecheck` (`tsc --noEmit`, source + scripts + tests) | clean |
| Model-check sweep | `npx tsx scripts/model-check.mjs` | 15 instances, 3,869,232 states, 60,020,684 illegal-witness probes (0 accepted), 0 raw throws |
| Statistical corpora | `npm run campaign:full` | 9 campaigns, 1,187,000 units, 3,745,566 assertions, 0 failures (CI runs a fast subset) |
| Multi-process ceremony | `npm run simulate:multiprocess` | N = 3…7 OS processes; happy path + 2 kill points + replay (gated in CI) |
| Distributed ceremony (three boxes) | `npm run simulate:distributed`; artifacts in `docs/benchmarks/distributed-ceremony/` | three hosts + relay + coordinator; k = 2, k = 3, a real `SIGKILL` over ssh (S-26) |
| Ceremony soak (unattended) | `npm run soak:distributed`, `npm run soak:status`; `scripts/court/ceremony-soakctl.sh install` | one JSONL record per run, 6-hourly systemd timer, gap accounting (S-28) |
| Juror provisioning | `npm run jurors:provision`, `npm run jurors:check` | creates 0600 even-Y keys on each box; prints only x-only pubkeys |
| Bond gate | `npx vitest run __tests__/bondCheckGate.test.ts` | argv contract, strict parser, every roster decision (S-26) |
| Replay vs equivocation | `npx vitest run __tests__/replayEquivocation.test.ts` | captured failing trace + a genuine equivocation, both directions (r54-1) |
| Determinism guard | `npx vitest run __tests__/determinism.test.ts` | the static half re-runs on every `npm test` (S-27) |
| Differential parity | `npx vitest run __tests__/differentialParity.test.ts` | 5 areas, seeded |
| Whole-court simulation | `npm run simulate:court` | deterministic, same-seed reproducible |
| Benchmarks | `npm run bench` / `-- --json` | 29 timed rows; two-run reproducibility pair |
| Reproducibility sweep | `scripts/reproduce.sh` | stages per `docs/REPRODUCIBILITY.md` |
| Claim ledger | `docs/CROSS_CHECK.md` | every paper claim → evidence |

Counts are point-in-time and are re-recorded per round in `docs/CROSS_CHECK.md`
§1; none of them is a correctness claim on its own.

### A.5 Review record

| Tier | Who | Scope | Record |
|---|---|---|---|
| In-house audit and review rounds | AI agents working in this repository, directed by the project | The implementation and its documents; findings landed as fixes, specs, or registered obligations | `docs/FIXES-2026-08-15.md`, `docs/FIXES-2026-08-18.md`, `docs/FIXES-2026-08-21.md`, `docs/REVIEW_SIMULATION.md`, `docs/CROSS_CHECK.md`, `docs/DRESS_REHEARSAL.md`, `docs/proofs/` |
| **Fix-and-re-attack rounds (review rounds 2–8; instrument rounds 29–37; 2026-11-11)** | AI agents working in this repository, attacking the *previous* round's shipped fixes with the reducer/route/env in hand | Escalation witness and its bond binding, per-round consumption, budget vacuity, transport provenance, inbox/seal/MLS games, the economic layer, the soak's own staleness, the finality derivation and the escalation wire codec | `docs/REVIEW_ROUND_3.md` (S-17), `docs/PER_ROUND_BOND.md` (S-18), `docs/MULTI_PROCESS_CEREMONY.md` (S-19), `docs/proofs/economics/06-expert-verify.tex.md` (S-21), `docs/REVIEW_ROUND_4.md`, `REVIEW_ROUND_5.md`, `REVIEW_ROUND_6.md`, `docs/REVIEW_ROUND_7.md` (S-23), `docs/REVIEW_ROUND_8.md` (S-24), §11.6 |
| Multi-agent editorial audit, three rounds (2026-11-10) | Parallel review agents, each assigned a section | Assurance framing, related work, provenance hygiene, statement corrections, disclosure, scope | This document (§11.5) and App. A.3 |
| **Continuous programs (~100 h, 2026-11-12 → )** | Unattended systemd timers on the operator's own boxes, reviewed by classification rule (rail bug vs harness bug) | The rail soak (bond/settlement verification against multiple sources) and the 6-hourly ceremony soak (three boxes, scenario rotation, crash and Byzantine *delivery*) | `docs/MULTI_PROCESS_CEREMONY.md` §"The continuous program", host rail-soak series (S-28); §11.7 |
| External AI reviews (2026-11-10) | three independent external reviewers | **Paper text only** — no code access, no execution, no cryptographic analysis, no formal verification | Verdicts applied in this revision |
| Independent human / third-party audit | — | Not performed | §12.5 remains open |

### A.6 Open obligations newly registered by this paper

| ID | Obligation | Why it is open | Closure path |
|---|---|---|---|
| PO-16 | Lightning panel has no secret input: any party can derive a hold's preimage once the verdict is public, so an incoherent juror's payment can be forced if the hold is still open (§9.1) | Panel A is social slashing by design; the release is attributable but not preventable | Host-held secret witness (makes the host a custodian of slashing claims) or migrate the economic layer to the script-enforced panel |
| PO-17 | Cross-engine selection ordering: `Math.log` is not required to be bit-identical across ECMAScript engines, so near-ties in $-\ln(r)/\sqrt{w}$ can in principle order differently on two conforming verifiers (§4.2) | The 32-bit draws are reproducible and a divergence is detectable, but bit-exact ordering is not established | Compare priorities with a documented exact/rational method (or publish the computed priorities and pin a tolerance + tie-break), or replace the transcendental with a fixed-point transform |

Both rows are registered in the obligation register (App. A.1, S-6) and
restated here with their closure paths, so that the paper never cites an
obligation it has not registered.

**Review rounds 2–8 registered no new obligation codes**, and that is a deliberate
choice rather than an omission: what those rounds produced are *engineering*
residuals with named owners and closure points, not paper-level proof
obligations. They are graded and recorded in the round documents — r29-3…r29-8
and r29-10 in S-17, r30-1…r30-5 in S-21, T-1 in §11.7, SOAK-F7/F8/F11 in S-22,
r41-1/r41-2/H-1…H-7 in S-23, r8-1…r8-6 in S-24 —
because an obligation code that never closes is worse than a residual with a
date on it. Two of them were reachable in the host deployment and are already
closed there (r29-7/r29-8 → server-side exposure basis and per-market ladder
freeze; r30-2/r30-5 → effective cohort size, `min(cap)`, quorum-aware κ), which
is also why §12.8 lists the economic layer as a *gate* on the host rather than
as evidence shipped here.
