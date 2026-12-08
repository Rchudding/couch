import { describe, expect, it } from 'vitest';
import {
  checkProof,
  deriveKeys,
  makeCode,
  makeProof,
  normaliseCode,
  safetyWords,
} from '../src/shared/code.js';
import { FrameReader, GuestMessage, encodeFrame, MAX_FRAME } from '../src/shared/protocol.js';
import { redact, redactStream, touchesSensitiveFile } from '../src/shared/redact.js';

describe('join codes', () => {
  it('look like tiger-lamp-42 and survive sloppy typing', () => {
    for (let i = 0; i < 50; i++) expect(makeCode()).toMatch(/^[a-z]+-[a-z]+-\d{2}$/);
    expect(normaliseCode('  Tiger Lamp 42 ')).toBe('tiger-lamp-42');
    expect(normaliseCode('tiger')).toBeNull();
    expect(normaliseCode('../../etc')).toBeNull();
  });

  it('give the same topic to both ends and different ones for different codes', () => {
    const a = deriveKeys('tiger-lamp-42');
    const b = deriveKeys('tiger-lamp-42');
    const c = deriveKeys('tiger-lamp-43');
    expect(a.topic.equals(b.topic)).toBe(true);
    expect(a.topic).toHaveLength(32);
    expect(a.topic.equals(c.topic)).toBe(false);
    expect(a.topic.equals(a.auth)).toBe(false);
  });

  it('prove knowledge of the code for one connection and one role only', () => {
    const keys = deriveKeys('tiger-lamp-42');
    const hash = Buffer.alloc(64, 7);
    const proof = makeProof(keys.auth, 'guest', hash);
    expect(checkProof(keys.auth, 'guest', hash, proof)).toBe(true);
    expect(checkProof(keys.auth, 'host', hash, proof)).toBe(false);
    expect(checkProof(keys.auth, 'guest', Buffer.alloc(64, 8), proof)).toBe(false);
    expect(checkProof(deriveKeys('tiger-lamp-43').auth, 'guest', hash, proof)).toBe(false);
    expect(checkProof(keys.auth, 'guest', hash, 'zz')).toBe(false);
  });

  it('make safety words that match on both ends', () => {
    const hash = Buffer.alloc(64, 3);
    expect(safetyWords(hash)).toBe(safetyWords(Buffer.alloc(64, 3)));
    expect(safetyWords(hash)).toMatch(/^[a-z]+ [a-z]+$/);
    expect(safetyWords(hash)).not.toBe(safetyWords(Buffer.alloc(64, 4)));
  });
});

describe('guest message schema', () => {
  it('accepts only the five things a guest may say', () => {
    const ok = [
      { t: 'hello', v: 1, name: 'Sam', proof: 'a'.repeat(64) },
      { t: 'suggest', text: 'hi' },
      { t: 'chat', text: 'hi' },
      { t: 'typing' },
      { t: 'react', itemId: 'x', emoji: '👍' },
    ];
    for (const m of ok) expect(GuestMessage.safeParse(m).success).toBe(true);
    const bad = [
      { t: 'permission', id: 'x', allow: true },
      { t: 'admit', id: 'x' },
      { t: 'suggest', text: '' },
      { t: 'suggest', text: 'x'.repeat(8001) },
      { t: 'suggest', text: 'x', extra: 1 },
      { t: 'react', itemId: 'x', emoji: '<script>' },
      { t: 'hello', v: 1, name: 'x'.repeat(25), proof: 'a'.repeat(64) },
    ];
    for (const m of bad) expect(GuestMessage.safeParse(m).success).toBe(false);
  });
});

describe('framing', () => {
  it('reassembles frames split across chunks', () => {
    const got: unknown[] = [];
    const reader = new FrameReader(
      (f) => got.push(f),
      () => got.push('ERR'),
    );
    const wire = encodeFrame({ a: 1 }) + encodeFrame({ b: 'two\nlines' });
    for (const ch of wire) reader.push(ch);
    expect(got).toEqual([{ a: 1 }, { b: 'two\nlines' }]);
  });

  it('gives up on junk and on oversized frames', () => {
    const errors: string[] = [];
    new FrameReader(
      () => undefined,
      (e) => errors.push(e),
    ).push('not json\n');
    new FrameReader(
      () => undefined,
      (e) => errors.push(e),
    ).push('x'.repeat(MAX_FRAME + 1));
    expect(errors).toEqual(['bad json', 'frame too large']);
  });
});

describe('redaction', () => {
  const secrets = [
    'sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345',
    'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
    'github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz',
    'xoxb-1234567890-abcdefghijkl',
    'AKIAIOSFODNN7EXAMPLE',
    `sk_${'live'}_abcdefghijklmnopqrstuvwx`, // made-up; split so code scanners do not flag it
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
  ];

  it('removes known token shapes', () => {
    for (const s of secrets) {
      const out = redact(`before ${s} after`);
      expect(out).toBe('before [redacted] after');
    }
  });

  it('removes values of secret-looking settings', () => {
    expect(redact('DB_PASSWORD=hunter2')).toBe('DB_PASSWORD=[redacted]');
    expect(redact('`API_KEY=sk-ant-demo-0123456789abcdefghij`.')).toBe('`API_KEY=[redacted]`.');
    expect(redact('export API_KEY="abc 123"')).toBe('export API_KEY=[redacted]');
    expect(redact('{"client_secret": "s3cr3t", "port": 80}')).toBe(
      '{"client_secret": [redacted], "port": 80}',
    );
    expect(redact('postgres://admin:hunter2@db.internal/app')).toBe(
      'postgres://admin:[redacted]@db.internal/app',
    );
    expect(redact('Authorization: Bearer abcdef0123456789xyz')).not.toContain(
      'abcdef0123456789xyz',
    );
  });

  it('leaves ordinary text and code alone', () => {
    const plain = [
      'The token bucket refills every second.',
      'const token = getToken();',
      'password: string;',
      'apiKey = process.env.API_KEY',
      'PORT=3000',
      'See https://example.com/docs for more.',
    ];
    for (const s of plain) expect(redact(s)).toBe(s);
  });

  it('never lets a half-arrived secret out of a stream', () => {
    const full = 'Set API_KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345 and go\n';
    let shown = '';
    for (let i = 1; i <= full.length; i++) {
      shown = redactStream(full.slice(0, i));
      expect(shown).not.toMatch(/sk-ant|abcdef/);
    }
    expect(shown).toBe(redact(full));

    const pem = 'Here:\n-----BEGIN PRIVATE KEY-----\nMIIabc\ndef\n';
    expect(redactStream(pem)).toBe('Here:\n');
  });

  it('knows which files usually hold secrets', () => {
    for (const p of [
      '/app/.env',
      'cat .env.local',
      'C:\\Users\\me\\.ssh\\id_ed25519',
      'server.pem',
      '~/.aws/credentials',
      '.npmrc',
    ]) {
      expect(touchesSensitiveFile(p), p).toBe(true);
    }
    for (const p of ['src/env.ts', '.env.example', 'README.md', 'src/keyboard.ts']) {
      expect(touchesSensitiveFile(p), p).toBe(false);
    }
  });
});
