# Pseudonymous ballots (v2)

**Status:** implemented in this package since v0.21.0; the v0.22.0 release
passes the dispute context to the host's round-key resolver. v1 ballots remain
supported.

This document describes how the Court's vote events can remove the public link
between a ballot author and a selected roster seat. It covers the wire format,
the host-injected authorisation seam, lifecycle requirements, and the limits of
the privacy claim.

> **Claim boundary.** v2 ballots are **pseudonymous against third parties**.
> They are not anonymous. The host that registers and resolves round keys can
> link a round key to a real juror while the round is active (it must, for bond
> accounting and slashing), and a selection event may still publish the
> selected roster. Never describe the scheme as anonymous.

---

## 1. Threat addressed

In v1, a vote commit (kind 39004) and reveal (kind 39014) are signed by the
juror's long-lived Nostr key and carry a `juror` roster index. Anyone reading
the relay can match a ballot to a named selected juror from the selection
event, and can link all of that juror's ballots across the round.

The v2 wire changes the **signer** and removes the **roster index**:

- the ballot is signed by a per-case, per-round key `pk_round`;
- no `juror` tag or roster index appears in tags or content;
- the commit and reveal are content-addressed by a `d` tag and carry the `v=2`
  marker;
- a reveal names the exact commit event it answers.

The commit hash preimage is unchanged; the signer is the privacy change.

---

## 2. Lifecycle

1. **Key creation (client-side).** Before casting a ballot, the juror client
   generates a fresh secp256k1 key pair for `(disputeId, round)`. The private
   key never leaves the client, and no relay-persisted channel (including a
   NIP-59 gift wrap) carries it.
2. **Registration (host API, out of package scope).** The juror authenticates
   the round-key registration with its real key (for example, a NIP-98 signed
   HTTPS request) and submits `{ disputeId, round, roundPubkey }`. The host
   records the association and refuses registration outside the round's commit
   window, for a terminal case, or for a round key already used elsewhere.
3. **Voting.** The juror publishes kind 39004/39014 events signed by
   `sk_round`.
4. **Authorisation and tally.** The coordinator resolves the selected roster
   to round keys through the host-injected resolver, admits only authors in
   that map, and maps an admitted ballot back to its roster slot before the
   tally and bond accounting. A v2 ballot from an unregistered key is ignored;
   it is not treated as a v1 ballot.
5. **Retention.** The host deletes the mapping row when the case settles,
   is rejected, or is cancelled, and on a bounded TTL after the reveal window.
   The mapping is never published in logs, metrics, or public audit events;
   public audit records keep aggregates only.

---

## 3. Wire format

Builders and parsers live in `events.ts` and `eventsParse.ts`.

### Commit (kind 39004)

```ts
buildVoteCommitEvent({
  disputeId,
  privacy: 'v2',
  attempt: 1,
  round: 1,
  commitHash,
});
```

The template carries `dispute`, `commit`, `round`, `lane`, `v`, and `alt`
tags plus a content-addressed `d` tag; it carries **no** `juror` tag. The
caller finalizes it with the round key's secret key.

### Reveal (kind 39014)

```ts
buildVoteRevealEvent({
  disputeId,
  privacy: 'v2',
  attempt: 1,
  round: 1,
  commitHash,
  commitEventId: commit.id,
  outcome,
  salt,
});
```

A v2 reveal requires both `commitEventId` and `commitHash`, carries no `juror`
tag, and names the commit event in an `e` tag with a `commit` marker.

### Parser rules

`parseVoteCommitEvent` and `parseVoteRevealEvent` return `{ ..., jurorIdx?,
v2 }`. A v2 event that carries a `juror` tag is rejected. A v2 reveal that does
not name a commit event is rejected. v1 parsing is unchanged.

---

## 4. Coordinator authorisation seam

The package performs no networking. A host integrates by supplying
`resolveJurorRoundKeys` on `FrostAppealCoordinator`:

```ts
createFrostAppealCoordinator({
  // ...
  resolveJurorRoundKeys: async ({ disputeId, round, selected }) => {
    // Host lookup: real selected juror pubkey -> registered round pubkey.
    return mapping;
  },
});
```

The resolver receives the dispute id, the round, and the selected roster; a
host with a per-dispute registry needs the full context rather than the roster
alone. The coordinator calls it once per round, keeps the map in memory, and
never publishes it. If the resolver is absent, empty, or fails, v2 ballots
cannot be authorised and v1 ballots still tally. For each ballot, the
coordinator checks the author against the map, resolves the roster slot, and
verifies that a v2 reveal names the same commit event it answers.

`resolveVoteSlot` accepts either form, so a mixed roster tallies. v2-only
enforcement for a round is a host policy choice: the package supports both
v1 and v2 ballots on the same coordinator.

---

## 5. Host responsibilities

This package provides the ballot wire, parsers, and coordinator seam. The host
owns:

- the authenticated registration endpoint and its per-round storage;
- idempotent registration and refusal after the commit deadline;
- mapping retention/deletion and keyed storage (for example, storing a keyed
  HMAC tag of the juror identity rather than the raw public key);
- mapping round keys back to real seats for bond accounting and slashing;
- ensuring public logs and audit events do not republish per-juror ballots.

A lost round key makes the ballot unrewritable; a lost mapping row makes the
ballot untalliable and is treated as a no-show. Neither is recoverable from
the relay.

---

## 6. What not to do

- Never put the round secret or the real-to-round mapping on a relay or in a
  gift wrap; a gift wrap is durable and deletion is advisory.
- Do not claim anonymity: the host can link round keys during the round, and
  the selection event may still name the selected jurors.
- Do not change the vote-commit hash to "fix" linkage; the signer is the
  leak, and changing the hash would break v1/v2 compatibility.
- Do not use bearer/token credentials for vote eligibility; they add an
  external mint or liveness dependency to a money-at-risk process.

---

## 7. Tests

- `__tests__/events.test.ts` — v2 builder/parser shapes and refusal of a
  `juror` tag or missing commit binding.
- `__tests__/appealCoordinator.test.ts` — a v2 round tallies through the
  host-injected resolver, maps round keys back to roster slots, and passes
  the dispute context to the resolver.
