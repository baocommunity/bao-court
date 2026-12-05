// Copyright © 2026 baocommunity — licenced under AGPL-3.0 (see LICENSE.txt).

/**
 * Signed, hash-chained audit events for BAO Court hosts.
 *
 * The host injects the signer, clock and persistence. This module performs no
 * I/O. Every entry is a kind-39009 Nostr event signed by its auditor and names
 * the previous event id, so deletion, reordering or mutation breaks verification.
 */
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  finalizeEvent,
  type Event as NostrEvent,
  type EventTemplate,
} from 'nostr-tools/pure';
import { CourtError } from './errors';
import { verifyEventFresh } from './eventVerify.js';

export const COURT_AUDIT_KIND = 39009;
export const COURT_AUDIT_VERSION = '1';
export const COURT_AUDIT_GENESIS_HASH = '0'.repeat(64);
export const COURT_AUDIT_DETAILS_DOMAIN = 'BAO-Court/AuditDetails/v1';

const HEX_32 = /^[0-9a-f]{64}$/;
const HEX_64 = /^[0-9a-f]{128}$/;
const MAX_ACTION_BYTES = 128;
const MAX_SUBJECT_BYTES = 256;
const MAX_CONTENT_BYTES = 64 * 1024;
const MAX_CHAIN_ENTRIES = 1_000_000;

const encoder = new TextEncoder();

export type CourtAuditErrorCode =
  | 'malformed'
  | 'invalid_signature'
  | 'broken_link'
  | 'sequence_gap'
  | 'chain_mismatch'
  | 'timestamp_regression'
  | 'signer_not_allowed'
  | 'capacity_exceeded';

export class CourtAuditError extends CourtError {
  declare readonly code: CourtAuditErrorCode;
  constructor(code: CourtAuditErrorCode, message: string) {
    super(code, message);
  }
}

export interface CourtAuditSigner {
  signEvent(template: EventTemplate): Promise<NostrEvent> | NostrEvent;
}

export interface CourtAuditHead {
  readonly chainId: string;
  readonly sequence: number;
  readonly hash: string;
  readonly timestamp: number;
}

export interface CourtAuditInput {
  readonly action: string;
  readonly subject: string;
  readonly details?: unknown;
}

export interface CourtAuditRecord {
  readonly chainId: string;
  readonly sequence: number;
  readonly previousHash: string;
  readonly action: string;
  readonly subject: string;
  readonly details: unknown;
  readonly timestamp: number;
  readonly signerPubkey: string;
  readonly eventId: string;
}

export interface CourtAuditAppendResult {
  readonly event: NostrEvent;
  readonly record: CourtAuditRecord;
  readonly head: CourtAuditHead;
}

export interface CourtAuditVerifyOptions {
  readonly expectedChainId?: string;
  readonly allowedSigners?: ReadonlySet<string>;
}

export interface CourtAuditChainVerification {
  readonly valid: true;
  readonly length: number;
  readonly head: CourtAuditHead | null;
}

function fail(code: CourtAuditErrorCode, message: string): never {
  throw new CourtAuditError(code, message);
}

function assertHex32(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !HEX_32.test(value)) fail('malformed', `${field} must be 32-byte lowercase hex`);
}

function assertText(value: unknown, field: string, maxBytes: number): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || encoder.encode(value).length > maxBytes || value.includes('\0')) {
    fail('malformed', `${field} must be 1..${maxBytes} bytes without NUL`);
  }
}

function canonicalJson(value: unknown, seen = new Set<object>()): string {
  if (value === null) return 'null';
  const kind = typeof value;
  if (kind === 'string') return JSON.stringify(value);
  if (kind === 'boolean') return value ? 'true' : 'false';
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) fail('malformed', 'audit details contain a non-finite number');
    return JSON.stringify(value);
  }
  if (kind !== 'object') fail('malformed', `audit details contain unsupported ${kind}`);
  const object = value as object;
  if (seen.has(object)) fail('malformed', 'audit details contain a cycle');
  seen.add(object);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((entry) => canonicalJson(entry === undefined ? null : entry, seen)).join(',')}]`;
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry, seen)}`).join(',')}}`;
  } finally {
    seen.delete(object);
  }
}

function exactTag(tags: readonly (readonly string[])[], name: string): string {
  const matches = tags.filter((tag) => tag[0] === name);
  if (matches.length !== 1 || matches[0].length !== 2) fail('malformed', `audit event must carry exactly one ${name} tag`);
  return matches[0][1];
}

function parseSequence(raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) fail('malformed', 'audit sequence must be a positive integer');
  const sequence = Number(raw);
  if (!Number.isSafeInteger(sequence)) fail('malformed', 'audit sequence exceeds safe integer range');
  return sequence;
}

function buildTemplate(input: CourtAuditInput, head: CourtAuditHead | null, chainId: string, nowSec: number): EventTemplate {
  if (!Number.isSafeInteger(nowSec) || nowSec < 0) fail('malformed', 'audit timestamp must be a non-negative Unix second');
  assertHex32(chainId, 'chainId');
  assertText(input.action, 'action', MAX_ACTION_BYTES);
  assertText(input.subject, 'subject', MAX_SUBJECT_BYTES);
  const content = canonicalJson(input.details ?? {});
  if (encoder.encode(content).length > MAX_CONTENT_BYTES) fail('malformed', 'audit details exceed 64 KiB');
  const sequence = head ? head.sequence + 1 : 1;
  if (!Number.isSafeInteger(sequence)) fail('capacity_exceeded', 'audit sequence exhausted');
  if (head && head.chainId !== chainId) fail('chain_mismatch', 'audit head belongs to a different chain');
  if (head && nowSec < head.timestamp) fail('timestamp_regression', 'audit timestamp precedes the chain head');
  return {
    kind: COURT_AUDIT_KIND,
    created_at: nowSec,
    tags: [
      ['v', COURT_AUDIT_VERSION],
      ['chain', chainId],
      ['seq', String(sequence)],
      ['prev', head?.hash ?? COURT_AUDIT_GENESIS_HASH],
      ['action', input.action],
      ['subject', input.subject],
    ],
    content,
  };
}

/** Build an unsigned audit entry. The caller signs and persists it. */
export function buildCourtAuditEventTemplate(
  input: CourtAuditInput,
  chainId: string,
  head: CourtAuditHead | null,
  nowSec: number,
): EventTemplate {
  return buildTemplate(input, head, chainId, nowSec);
}

/** Verify one signed audit event and return its normalized record. */
export function verifyCourtAuditEvent(
  event: NostrEvent,
  options: CourtAuditVerifyOptions = {},
): CourtAuditRecord {
  if (!event || typeof event !== 'object' || event.kind !== COURT_AUDIT_KIND || !Array.isArray(event.tags)) {
    fail('malformed', 'not a kind-39009 Court audit event');
  }
  if (event.tags.length !== 6) fail('malformed', 'audit event must carry exactly six tags');
  // nostr-tools memoizes successful verification with a Symbol on the event
  // object. A shallow-spread tampered event can inherit that marker, so always
  // verify a fresh plain object with no cached verdict.
  const candidate: NostrEvent = {
    kind: event.kind,
    pubkey: event.pubkey,
    id: event.id,
    sig: event.sig,
    tags: event.tags,
    content: event.content,
    created_at: event.created_at,
  };
  if (!verifyEventFresh(candidate)) fail('invalid_signature', 'audit event signature is invalid');
  if (exactTag(event.tags, 'v') !== COURT_AUDIT_VERSION) fail('malformed', 'unsupported audit event version');
  const chainId = exactTag(event.tags, 'chain');
  assertHex32(chainId, 'chain');
  const sequence = parseSequence(exactTag(event.tags, 'seq'));
  const previousHash = exactTag(event.tags, 'prev');
  assertHex32(previousHash, 'prev');
  const action = exactTag(event.tags, 'action');
  const subject = exactTag(event.tags, 'subject');
  assertText(action, 'action', MAX_ACTION_BYTES);
  assertText(subject, 'subject', MAX_SUBJECT_BYTES);
  if (options.expectedChainId !== undefined && chainId !== options.expectedChainId) {
    fail('chain_mismatch', 'audit event belongs to a different chain');
  }
  if (options.allowedSigners && !options.allowedSigners.has(event.pubkey)) {
    fail('signer_not_allowed', 'audit event signer is not allowed');
  }
  if (!Number.isSafeInteger(event.created_at) || event.created_at < 0) fail('malformed', 'audit timestamp is invalid');
  if (typeof event.content !== 'string' || encoder.encode(event.content).length > MAX_CONTENT_BYTES) {
    fail('malformed', 'audit content is invalid or too large');
  }
  let details: unknown;
  try {
    details = JSON.parse(event.content);
  } catch {
    fail('malformed', 'audit content is not JSON');
  }
  if (canonicalJson(details) !== event.content) fail('malformed', 'audit content is not canonical JSON');
  assertHex32(event.id, 'event id');
  assertHex32(event.pubkey, 'signer pubkey');
  return {
    chainId,
    sequence,
    previousHash,
    action,
    subject,
    details,
    timestamp: event.created_at,
    signerPubkey: event.pubkey,
    eventId: event.id,
  };
}

/** Append a signed entry to an in-memory head. Persistence remains host-owned. */
export async function appendCourtAuditEvent(params: {
  readonly input: CourtAuditInput;
  readonly chainId: string;
  readonly head: CourtAuditHead | null;
  readonly nowSec: number;
  readonly signer: CourtAuditSigner;
  readonly allowedSigners?: ReadonlySet<string>;
}): Promise<CourtAuditAppendResult> {
  const template = buildCourtAuditEventTemplate(params.input, params.chainId, params.head, params.nowSec);
  const event = await params.signer.signEvent(template);
  const record = verifyCourtAuditEvent(event, {
    expectedChainId: params.chainId,
    allowedSigners: params.allowedSigners,
  });
  if (record.sequence !== (params.head?.sequence ?? 0) + 1 || record.previousHash !== (params.head?.hash ?? COURT_AUDIT_GENESIS_HASH)) {
    fail('broken_link', 'signer returned an audit event that does not extend the supplied head');
  }
  const head: CourtAuditHead = {
    chainId: record.chainId,
    sequence: record.sequence,
    hash: record.eventId,
    timestamp: record.timestamp,
  };
  return { event, record, head };
}

/** Verify a complete ordered chain, including genesis, links, time and signers. */
export function verifyCourtAuditChain(
  events: readonly NostrEvent[],
  options: CourtAuditVerifyOptions = {},
): CourtAuditChainVerification {
  if (events.length > MAX_CHAIN_ENTRIES) fail('capacity_exceeded', 'audit chain exceeds entry cap');
  if (events.length === 0) return { valid: true, length: 0, head: null };
  let previous: CourtAuditRecord | null = null;
  const chainId = options.expectedChainId;
  for (let index = 0; index < events.length; index++) {
    const record = verifyCourtAuditEvent(events[index], {
      expectedChainId: chainId ?? (index === 0 ? undefined : previous?.chainId),
      allowedSigners: options.allowedSigners,
    });
    const expectedSequence = index + 1;
    if (record.sequence !== expectedSequence) fail('sequence_gap', `audit sequence ${record.sequence} does not match position ${expectedSequence}`);
    const expectedPrevious = previous?.eventId ?? COURT_AUDIT_GENESIS_HASH;
    if (record.previousHash !== expectedPrevious) fail('broken_link', `audit prev hash does not match entry ${expectedSequence - 1}`);
    if (previous && record.timestamp < previous.timestamp) fail('timestamp_regression', 'audit timestamps regress within the chain');
    previous = record;
  }
  const head: CourtAuditHead = {
    chainId: previous!.chainId,
    sequence: previous!.sequence,
    hash: previous!.eventId,
    timestamp: previous!.timestamp,
  };
  return { valid: true, length: events.length, head };
}

/** Convenience signer for hosts that already hold a local Nostr secret key. */
export function localCourtAuditSigner(secretKey: Uint8Array): CourtAuditSigner {
  return {
    signEvent(template) {
      return finalizeEvent(template, secretKey);
    },
  };
}

/** Canonical content hash helper for hosts that mirror entries elsewhere. */
export function hashCourtAuditDetails(details: unknown): string {
  return bytesToHex(sha256(encoder.encode(`${COURT_AUDIT_DETAILS_DOMAIN}\0${canonicalJson(details)}`)));
}
