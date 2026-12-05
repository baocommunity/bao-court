/**
 * The memo hazard, and the helper that closes it.
 *
 * `nostr-tools` caches `verifyEvent`'s verdict on the event object under two
 * Symbol-keyed properties. Object spread copies symbol keys, so a clone with a
 * zeroed signature still verified `true` in-process (measured). `verifyEventFresh`
 * rebuilds the seven NIP-01 fields first, so the verdict cannot travel with the
 * object. The test that documents the upstream behaviour fails loudly if
 * nostr-tools ever fixes it — then the helper can be retired.
 */
import { describe, expect, it } from 'vitest';
import { finalizeEvent, generateSecretKey, verifyEvent, type Event } from 'nostr-tools/pure';

import { verifyEventFresh } from '../eventVerify.js';

const sign = (content = 'memo probe'): Event =>
  finalizeEvent({ kind: 1, created_at: Math.floor(Date.now() / 1000), tags: [], content }, generateSecretKey());

const zeroSig = (event: Event): Event => ({ ...event, sig: '0'.repeat(128) });

describe('verifyEventFresh', () => {
  it('accepts an untouched event', () => {
    expect(verifyEventFresh(sign())).toBe(true);
  });

  it('rejects a spread copy with a zeroed signature, even after the original was verified', () => {
    const event = sign();
    expect(verifyEvent(event)).toBe(true); // prime nostr-tools' cache ON the object
    expect(verifyEventFresh(zeroSig(event))).toBe(false);
  });

  it('rejects an in-place mutation of a previously verified event', () => {
    const event = sign();
    expect(verifyEvent(event)).toBe(true);
    (event as { sig: string }).sig = '0'.repeat(128);
    expect(verifyEventFresh(event)).toBe(false);
  });

  it('documents the upstream hazard it exists for (nostr-tools 2.x)', () => {
    const event = sign();
    expect(verifyEvent(event)).toBe(true);
    // Spread DOES copy the Symbol(verified) cache: this is the bug.
    expect(verifyEvent(zeroSig(event))).toBe(true);
    // The same bytes over the wire (JSON drops symbols) verify correctly.
    expect(verifyEvent(JSON.parse(JSON.stringify(zeroSig(event))) as Event)).toBe(false);
  });
});
