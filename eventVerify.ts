/**
 * Event signature verification that cannot be fooled by in-process state.
 *
 * WHY THIS EXISTS. `nostr-tools`' `verifyEvent` memoises its verdict ON the
 * event object under two `Symbol('verified')` properties and short-circuits to
 * that cached boolean on later calls. Object spread copies enumerable
 * symbol-keyed properties, so `{ ...event, sig: '0…' }` still verifies `true`
 * in-process; the same object over the wire (JSON, which drops symbols) fails.
 * A verifier that is handed an in-process object — a host, a test, an RPC
 * caller, a queue — therefore cannot trust `verifyEvent` on an object it did
 * not itself construct.
 *
 * `verifyEventFresh` rebuilds the seven NIP-01 fields into a plain object, so
 * no cached verdict can travel with it, and then verifies. Same bytes, no
 * memory. Over-the-wire events behave identically; in-process clones now
 * behave the way a signature check is supposed to behave.
 */

import type { Event as NostrEvent } from 'nostr-tools/pure';
import { verifyEvent } from 'nostr-tools/pure';

/** The seven NIP-01 fields, with read-only tags so callers may pass frozen shapes. */
export interface VerifiableEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: readonly (readonly string[])[];
  content: string;
  sig: string;
}

/** Verify an event's id + signature from its CURRENT bytes, ignoring any cached verdict. */
export function verifyEventFresh(event: VerifiableEvent): boolean {
  const fresh: NostrEvent = {
    id: event.id,
    pubkey: event.pubkey,
    created_at: event.created_at,
    kind: event.kind,
    // Copied, not shared: a cache or a mutation on the caller's array is not ours.
    tags: event.tags.map((tag) => [...tag]),
    content: event.content,
    sig: event.sig,
  };
  return verifyEvent(fresh);
}
