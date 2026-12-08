// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
// Seller only. Makes the key that signs licences, once, and prints the public half that goes in
// src/host/licence.ts. The private half stays outside the project and must never be shared.
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const KEY_PATH =
  process.env.COUCH_SIGNING_KEY ?? join(homedir(), '.couch-vendor', 'licence-signing-key.pem');

if (existsSync(KEY_PATH)) {
  console.log(`Using the signing key at ${KEY_PATH}`);
} else {
  const { privateKey } = generateKeyPairSync('ed25519');
  mkdirSync(dirname(KEY_PATH), { recursive: true });
  writeFileSync(KEY_PATH, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  console.log(`Made a new signing key at ${KEY_PATH}`);
}
const pub = createPublicKey(readFileSync(KEY_PATH)).export({ type: 'spki', format: 'der' });
console.log(`Public key: ${pub.toString('base64')}`);
