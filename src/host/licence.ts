// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import { createPublicKey, verify } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Tier } from '../shared/protocol.js';

/**
 * A licence is a short signed note: which licence, a serial, the day it was made. Only the seller
 * holds the key that signs them, so this app can check one with no server and no internet. The
 * check runs on the host's machine only. Guests never need a licence.
 */
export const PUBLIC_KEY = 'MCowBQYDK2VwAyEAzIYFoZbMMNPLe4KZqJMp3qKjIoLnhc5JT5oyMp/PVC8=';

export interface Licence {
  tier: Exclude<Tier, 'free'>;
  serial: string;
  /** yyyymmdd */
  issued: string;
}

const KEY_RE = /^COUCH-([A-Za-z0-9_-]{8,80})\.([A-Za-z0-9_-]{86})$/;
const PAYLOAD_RE = /^v1\.(couch|big)\.([0-9a-f]{10})\.(\d{8})$/;

/** Returns what a key grants, or null if it is not a real one. */
export function readKey(key: string, publicKey = PUBLIC_KEY): Licence | null {
  const match = KEY_RE.exec(key.trim());
  if (!match) return null;
  try {
    const payload = Buffer.from(match[1], 'base64url').toString('utf8');
    const parts = PAYLOAD_RE.exec(payload);
    if (!parts) return null;
    const ok = verify(
      null,
      Buffer.from(`couch/licence/v1:${payload}`),
      createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' }),
      Buffer.from(match[2], 'base64url'),
    );
    if (!ok) return null;
    return { tier: parts[1] as Licence['tier'], serial: parts[2], issued: parts[3] };
  } catch {
    return null;
  }
}

export function licenceDir(): string {
  return process.env.COUCH_HOME ?? join(homedir(), '.couch');
}

/** Checks a key and, if it is real, keeps it for next time. */
export function activate(key: string, dir = licenceDir(), publicKey = PUBLIC_KEY): Licence | null {
  const licence = readKey(key, publicKey);
  if (!licence) return null;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'licence.json'), JSON.stringify({ key: key.trim() }) + '\n');
  return licence;
}

/** The licence kept on this machine, if any. A missing or damaged file just means free. */
export function loadLicence(dir = licenceDir(), publicKey = PUBLIC_KEY): Licence | null {
  try {
    const saved = JSON.parse(readFileSync(join(dir, 'licence.json'), 'utf8')) as { key?: unknown };
    return typeof saved.key === 'string' ? readKey(saved.key, publicKey) : null;
  } catch {
    return null;
  }
}

export const TIER_NAMES: Record<Tier, string> = {
  free: 'Free',
  couch: 'Couch',
  big: 'Big Couch',
};
