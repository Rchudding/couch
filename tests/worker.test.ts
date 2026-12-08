import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { readKey } from '../src/host/licence.js';
// @ts-expect-error The worker is plain JavaScript with no type file.
import { handle } from '../worker/index.js';

const pair = generateKeyPairSync('ed25519');
const PUB = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const env = {
  STRIPE_KEY: 'rk_test_not_a_real_key',
  SIGNING_KEY: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  PRODUCT_COUCH: 'prod_couch',
  PRODUCT_BIG: 'prod_big',
};
const SESSION = 'cs_test_a1B2c3D4e5F6g7H8';

function stripe(session: object | null, status = 200) {
  const calls: { url: string; auth: string }[] = [];
  const fetchImpl = async (url: string, init: { headers: { authorization: string } }) => {
    calls.push({ url, auth: init.headers.authorization });
    return new Response(JSON.stringify(session ?? { error: {} }), { status });
  };
  return { calls, fetchImpl };
}

const paid = (product: string) => ({
  id: SESSION,
  created: 1796688000,
  payment_status: 'paid',
  line_items: { data: [{ price: { product } }] },
});

const get = (path: string, fetchImpl: unknown): Promise<Response> =>
  handle(new Request(`https://keys.example${path}`), env, fetchImpl);

const keyIn = (html: string) => /COUCH-[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.exec(html)?.[0] ?? '';

describe('key delivery', () => {
  it('gives a paid checkout a key the app accepts, and the same one every time', async () => {
    const { calls, fetchImpl } = stripe(paid('prod_couch'));
    const first = await get(`/thanks?session_id=${SESSION}`, fetchImpl);
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const key = keyIn(await first.text());
    expect(readKey(key, PUB)).toMatchObject({ tier: 'couch' });
    expect(calls[0].url).toContain(`/v1/checkout/sessions/${SESSION}`);
    expect(calls[0].auth).toBe(`Bearer ${env.STRIPE_KEY}`);

    const again = await get(`/thanks?session_id=${SESSION}`, fetchImpl);
    expect(keyIn(await again.text())).toBe(key);
  });

  it('gives Big Couch for the Big Couch product', async () => {
    const res = await get(`/thanks?session_id=${SESSION}`, stripe(paid('prod_big')).fetchImpl);
    expect(readKey(keyIn(await res.text()), PUB)?.tier).toBe('big');
  });

  it('gives no key for an unpaid, unknown or unrelated checkout', async () => {
    const cases: [object | null, number, number][] = [
      [{ ...paid('prod_couch'), payment_status: 'unpaid' }, 200, 402],
      [paid('prod_something_else'), 200, 400],
      [null, 404, 404],
      [null, 500, 502],
    ];
    for (const [session, stripeStatus, want] of cases) {
      const res = await get(
        `/thanks?session_id=${SESSION}`,
        stripe(session, stripeStatus).fetchImpl,
      );
      expect(res.status).toBe(want);
      expect(keyIn(await res.text())).toBe('');
    }
  });

  it('never calls Stripe for a malformed id or another address', async () => {
    const { calls, fetchImpl } = stripe(paid('prod_couch'));
    for (const path of [
      '/thanks',
      '/thanks?session_id=../../v1/charges',
      '/thanks?session_id=cs_live_x',
      '/',
      '/keys',
    ]) {
      const res = await get(path, fetchImpl);
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(keyIn(await res.text())).toBe('');
    }
    expect(calls).toEqual([]);
  });
});

describe('payment form on the website', () => {
  const SITE = 'https://site.example';
  const siteEnv = { ...env, SITE_ORIGINS: SITE };
  const call = (path: string, init: RequestInit, fetchImpl: unknown): Promise<Response> =>
    handle(new Request(`https://keys.example${path}`, init), siteEnv, fetchImpl);

  it('starts a checkout for the right product and price, for the website only', async () => {
    const bodies: string[] = [];
    const fetchImpl = async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
      return new Response(JSON.stringify({ id: SESSION, client_secret: 'cs_secret' }));
    };
    const reply = await call(
      '/checkout',
      { method: 'POST', headers: { origin: SITE }, body: JSON.stringify({ tier: 'big' }) },
      fetchImpl,
    );
    expect(reply.status).toBe(200);
    expect(reply.headers.get('access-control-allow-origin')).toBe(SITE);
    expect(await reply.json()).toEqual({ id: SESSION, clientSecret: 'cs_secret' });
    const sent = new URLSearchParams(bodies[0]);
    expect(sent.get('line_items[0][price_data][product]')).toBe('prod_big');
    expect(sent.get('line_items[0][price_data][unit_amount]')).toBe('1500');
    expect(sent.get('managed_payments[enabled]')).toBe('true');
    expect(sent.get('line_items[0][price_data][tax_behavior]')).toBe('inclusive');
  });

  it('refuses another website, and an unknown licence, without calling Stripe', async () => {
    const { calls, fetchImpl } = stripe(null);
    const other = await call(
      '/checkout',
      { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{"tier":"couch"}' },
      fetchImpl,
    );
    expect(other.status).toBe(403);
    const odd = await call(
      '/checkout',
      { method: 'POST', headers: { origin: SITE }, body: '{"tier":"free"}' },
      fetchImpl,
    );
    expect(odd.status).toBe(400);
    expect(calls.length).toBe(0);
  });

  it('gives the form the same key the thanks page shows', async () => {
    const { fetchImpl } = stripe(paid('prod_couch'));
    const data = await (
      await call(`/key?session_id=${SESSION}`, { headers: { origin: SITE } }, fetchImpl)
    ).json();
    const html = await (await get(`/thanks?session_id=${SESSION}`, fetchImpl)).text();
    expect(data.tier).toBe('couch');
    expect(data.key).toBe(keyIn(html));
    expect(readKey(data.key, PUB)?.tier).toBe('couch');
  });
});
