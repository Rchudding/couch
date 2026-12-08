// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import { createHash, createHmac, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { WORDS } from './words.js';

const CODE_RE = /^[a-z]+-[a-z]+-\d{2}$/;

/** A join code such as `tiger-lamp-42`. */
export function makeCode(): string {
  const w = () => WORDS[randomInt(WORDS.length)];
  return `${w()}-${w()}-${String(randomInt(100)).padStart(2, '0')}`;
}

export function normaliseCode(input: string): string | null {
  const code = input.trim().toLowerCase().replace(/\s+/g, '-');
  return CODE_RE.test(code) ? code : null;
}

export interface RoomKeys {
  /** 32-byte DHT topic. Public: anyone on the DHT can see it. */
  topic: Buffer;
  /** Secret used to prove knowledge of the code. Never leaves the machine. */
  auth: Buffer;
}

/**
 * A short code has little entropy, and the topic is visible on the DHT, so the code is stretched
 * with scrypt. Working a code back from a topic then costs real CPU time per guess.
 */
export function deriveKeys(code: string): RoomKeys {
  const out = scryptSync(code, 'couch/room/v1', 64, { N: 1 << 15, r: 8, p: 1, maxmem: 1 << 26 });
  return { topic: out.subarray(0, 32), auth: out.subarray(32, 64) };
}

export type Role = 'host' | 'guest';

/** Proof of knowing the code, bound to this one encrypted connection. */
export function makeProof(auth: Buffer, role: Role, handshakeHash: Uint8Array): string {
  return createHmac('sha256', auth).update(role).update(handshakeHash).digest('hex');
}

export function checkProof(
  auth: Buffer,
  role: Role,
  handshakeHash: Uint8Array,
  proof: string,
): boolean {
  const want = Buffer.from(makeProof(auth, role, handshakeHash), 'hex');
  const got = Buffer.from(proof, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Two words both ends can read out to check nobody sits in the middle. They come from the
 * connection's handshake hash, which differs for every connection and matches only when both
 * ends talk to each other directly.
 */
export function safetyWords(handshakeHash: Uint8Array): string {
  const h = createHash('sha256').update('couch/safety/v1').update(handshakeHash).digest();
  return `${WORDS[h.readUInt16BE(0) % WORDS.length]} ${WORDS[h.readUInt16BE(2) % WORDS.length]}`;
}
