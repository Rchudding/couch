// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
// Seller only. Makes one licence key to send to a buyer.
//   node scripts/issue-licence.mjs couch
//   node scripts/issue-licence.mjs big
import { createPrivateKey, randomBytes, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const KEY_PATH =
  process.env.COUCH_SIGNING_KEY ?? join(homedir(), '.couch-vendor', 'licence-signing-key.pem');

const tier = process.argv[2];
if (tier !== 'couch' && tier !== 'big') {
  console.error('Say which licence: couch or big.');
  process.exit(1);
}
if (!existsSync(KEY_PATH)) {
  console.error(`No signing key at ${KEY_PATH}. Run scripts/make-signing-key.mjs first.`);
  process.exit(1);
}

const id = randomBytes(5).toString('hex');
const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
const payload = `v1.${tier}.${id}.${day}`;
const signature = sign(
  null,
  Buffer.from(`couch/licence/v1:${payload}`),
  createPrivateKey(readFileSync(KEY_PATH)),
);
console.log(
  `COUCH-${Buffer.from(payload).toString('base64url')}.${signature.toString('base64url')}`,
);
