import { describe, expect, it } from 'vitest';
import { hexToBytes } from '@noble/hashes/utils.js';
import type { Event as NostrEvent } from 'nostr-tools/pure';
import {
  COURT_AUDIT_GENESIS_HASH,
  COURT_AUDIT_KIND,
  CourtAuditError,
  appendCourtAuditEvent,
  buildCourtAuditEventTemplate,
  hashCourtAuditDetails,
  localCourtAuditSigner,
  verifyCourtAuditChain,
  verifyCourtAuditEvent,
  type CourtAuditHead,
} from '../courtAudit';

const CHAIN = 'a'.repeat(64);
const SK1 = hexToBytes('01'.repeat(32));
const SK2 = hexToBytes('02'.repeat(32));
const signer1 = localCourtAuditSigner(SK1);
const signer2 = localCourtAuditSigner(SK2);

async function makeChain() {
  const first = await appendCourtAuditEvent({
    input: { action: 'appeal.opened', subject: 'dispute-1', details: { market: 'm1', round: 1 } },
    chainId: CHAIN, head: null, nowSec: 1_700_000_000, signer: signer1,
  });
  const second = await appendCourtAuditEvent({
    input: { action: 'jury.selected', subject: 'dispute-1', details: { jurors: [1, 2, 3] } },
    chainId: CHAIN, head: first.head, nowSec: 1_700_000_001, signer: signer2,
  });
  const third = await appendCourtAuditEvent({
    input: { action: 'verdict.attested', subject: 'dispute-1', details: { outcome: 'YES', hash: 'b'.repeat(64) } },
    chainId: CHAIN, head: second.head, nowSec: 1_700_000_002, signer: signer1,
  });
  return { first, second, third, events: [first.event, second.event, third.event] };
}

describe('Court audit chain', () => {
  it('builds, signs and verifies a three-entry chain', async () => {
    const { events } = await makeChain();
    const result = verifyCourtAuditChain(events, { expectedChainId: CHAIN });
    expect(result.valid).toBe(true);
    expect(result.length).toBe(3);
    expect(result.head?.sequence).toBe(3);
    expect(result.head?.hash).toBe(events[2].id);
    expect(verifyCourtAuditEvent(events[0]).previousHash).toBe(COURT_AUDIT_GENESIS_HASH);
    expect(events.every((event) => event.kind === COURT_AUDIT_KIND)).toBe(true);
  });

  it('canonicalizes detail key order', () => {
    const a = buildCourtAuditEventTemplate({ action: 'x', subject: 'y', details: { b: 2, a: 1 } }, CHAIN, null, 1);
    const b = buildCourtAuditEventTemplate({ action: 'x', subject: 'y', details: { a: 1, b: 2 } }, CHAIN, null, 1);
    expect(a.content).toBe(b.content);
    expect(hashCourtAuditDetails({ b: 2, a: 1 })).toBe(hashCourtAuditDetails({ a: 1, b: 2 }));
  });

  it('rejects content mutation and signature forgery', async () => {
    const { events } = await makeChain();
    const mutated = { ...events[1], content: JSON.stringify({ jurors: [1, 2, 4] }) };
    expect(() => verifyCourtAuditEvent(mutated)).toThrowError(CourtAuditError);
    const forged = { ...events[1], pubkey: 'f'.repeat(64) };
    expect(() => verifyCourtAuditEvent(forged)).toThrowError(/signature/i);
  });

  it('rejects sequence gaps, broken links, mixed chains and time regression', async () => {
    const { events } = await makeChain();
    expect(() => verifyCourtAuditChain([events[0], events[2]])).toThrowError(/sequence/i);
    const broken = { ...events[1], tags: events[1].tags.map((tag) => tag[0] === 'prev' ? ['prev', 'c'.repeat(64)] : tag) };
    expect(() => verifyCourtAuditChain([events[0], broken])).toThrowError(/signature|broken link|does not match/i);
    const other = buildCourtAuditEventTemplate({ action: 'x', subject: 'y' }, 'd'.repeat(64), null, 1_700_000_003);
    const signedOther = await signer1.signEvent(other);
    expect(() => verifyCourtAuditChain([...events, signedOther])).toThrowError(/sequence|chain/i);
    expect(() => buildCourtAuditEventTemplate({ action: 'x', subject: 'y' }, CHAIN, {
      chainId: CHAIN, sequence: 1, hash: events[0].id, timestamp: 1_700_000_000,
    }, 1_699_999_999)).toThrowError(/timestamp/i);
  });

  it('enforces exact tags and canonical JSON', async () => {
    const { events } = await makeChain();
    const extra = { ...events[0], tags: [...events[0].tags, ['extra', 'x']] };
    expect(() => verifyCourtAuditEvent(extra)).toThrowError(/six tags/i);
    const duplicate = { ...events[0], tags: [
      ...events[0].tags.filter((t) => t[0] !== 'action' && t[0] !== 'subject'),
      ['action', 'a'], ['action', 'b'],
    ] };
    expect(() => verifyCourtAuditEvent(duplicate)).toThrowError(/signature|exactly one action/i);
    const nonCanonical = { ...events[0], content: '{"b":2,"a":1}' };
    expect(() => verifyCourtAuditEvent(nonCanonical)).toThrowError(/canonical|signature/i);
  });

  it('rejects unsupported or cyclic details before signing', () => {
    expect(() => buildCourtAuditEventTemplate({ action: 'x', subject: 'y', details: { n: Number.NaN } }, CHAIN, null, 1)).toThrowError(/non-finite/i);
    expect(() => buildCourtAuditEventTemplate({ action: 'x', subject: 'y', details: { f: () => 1 } }, CHAIN, null, 1)).toThrowError(/unsupported/i);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => buildCourtAuditEventTemplate({ action: 'x', subject: 'y', details: cyclic }, CHAIN, null, 1)).toThrowError(/cycle/i);
  });

  it('enforces optional signer allowlists', async () => {
    const { events } = await makeChain();
    const signer1Pub = events[0].pubkey;
    const signer2Pub = events[1].pubkey;
    expect(verifyCourtAuditChain(events, { allowedSigners: new Set([signer1Pub, signer2Pub]) }).valid).toBe(true);
    expect(() => verifyCourtAuditChain(events, { allowedSigners: new Set([signer1Pub]) })).toThrowError(/not allowed/i);
  });

  it('refuses a signer that does not extend the supplied head', async () => {
    const { first } = await makeChain();
    const foreignHead: CourtAuditHead = { ...first.head, hash: 'e'.repeat(64) };
    const maliciousSigner = {
      signEvent(template: Parameters<typeof signer1.signEvent>[0]) {
        return signer1.signEvent({
          ...template,
          tags: template.tags.map((tag) => tag[0] === 'prev' ? ['prev', 'f'.repeat(64)] : tag),
        });
      },
    };
    await expect(appendCourtAuditEvent({
      input: { action: 'x', subject: 'y' }, chainId: CHAIN, head: foreignHead, nowSec: 1_700_000_003, signer: maliciousSigner,
    })).rejects.toThrow(/does not extend/i);
  });
});
