import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { activate, loadLicence, PUBLIC_KEY, readKey } from '../src/host/licence.js';

const pair = generateKeyPairSync('ed25519');
const PUB = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

function issue(payload: string, key: KeyObject = pair.privateKey): string {
  const sig = sign(null, Buffer.from(`couch/licence/v1:${payload}`), key);
  return `COUCH-${Buffer.from(payload).toString('base64url')}.${sig.toString('base64url')}`;
}

describe('licence keys', () => {
  it('reads a real key', () => {
    expect(readKey(issue('v1.couch.0123456789.20261208'), PUB)).toEqual({
      tier: 'couch',
      serial: '0123456789',
      issued: '20261208',
    });
    expect(readKey(`  ${issue('v1.big.abcdef0123.20261208')}\n`, PUB)?.tier).toBe('big');
  });

  it('turns away forged, altered and malformed keys', () => {
    const real = issue('v1.couch.0123456789.20261208');
    const other = generateKeyPairSync('ed25519').privateKey;
    const [, sig] = real.split('.');
    const upgraded = `COUCH-${Buffer.from('v1.big.0123456789.20261208').toString('base64url')}.${sig}`;
    for (const bad of [
      issue('v1.big.0123456789.20261208', other),
      upgraded,
      issue('v1.gold.0123456789.20261208'),
      issue('v2.couch.0123456789.20261208'),
      real.slice(0, -2) + 'AA',
      'COUCH-nonsense',
      '',
    ]) {
      expect(readKey(bad, PUB)).toBeNull();
    }
    // A key signed by anyone but the seller does not pass the built-in check.
    expect(readKey(real, PUBLIC_KEY)).toBeNull();
  });

  it('keeps a key between runs and treats a missing or damaged file as free', () => {
    const dir = mkdtempSync(join(tmpdir(), 'couch-licence-'));
    expect(loadLicence(dir, PUB)).toBeNull();
    expect(activate('COUCH-nope', dir, PUB)).toBeNull();
    expect(loadLicence(dir, PUB)).toBeNull();
    expect(activate(issue('v1.big.abcdef0123.20261208'), dir, PUB)?.tier).toBe('big');
    expect(loadLicence(dir, PUB)?.tier).toBe('big');
    writeFileSync(join(dir, 'licence.json'), '{not json');
    expect(loadLicence(dir, PUB)).toBeNull();
  });
});
