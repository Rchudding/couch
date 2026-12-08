// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
//
// Hands a buyer their licence key straight after they pay. Stripe sends the buyer here with the
// id of their checkout. This asks Stripe whether that checkout was paid and for which product,
// then signs a key for it. The same checkout always gets the same key, so nothing is stored and
// a buyer who loses their key can open the same address again.
//
// It also starts a checkout for the payment form on the website (POST /checkout) and gives that
// form the key as plain data once the payment is through (GET /key).

const SESSION_RE = /^cs_(?:live|test)_[A-Za-z0-9]{10,200}$/;

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

const hex = (bytes) =>
  [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** Reads the signing key from the text of its .pem file. */
export async function importSigningKey(pem) {
  const body = pem.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
}

/** Makes the key for one paid checkout. Must match what the app checks in src/host/licence.ts. */
export async function issueKey(signingKey, tier, sessionId, createdSeconds) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sessionId));
  const serial = hex(digest).slice(0, 10);
  const day = new Date(createdSeconds * 1000).toISOString().slice(0, 10).replaceAll('-', '');
  const payload = `v1.${tier}.${serial}.${day}`;
  const signature = await crypto.subtle.sign(
    'Ed25519',
    signingKey,
    new TextEncoder().encode(`couch/licence/v1:${payload}`),
  );
  return `COUCH-${b64url(new TextEncoder().encode(payload))}.${b64url(signature)}`;
}

/** Which licence a paid checkout bought, or null if it holds neither product. */
export function tierOf(session, env) {
  const products = (session.line_items?.data ?? []).map((item) =>
    typeof item.price?.product === 'string' ? item.price.product : item.price?.product?.id,
  );
  if (products.includes(env.PRODUCT_BIG)) return 'big';
  if (products.includes(env.PRODUCT_COUCH)) return 'couch';
  return null;
}

const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function page(status, title, bodyHtml) {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)} · Couch</title>
<style nonce="${nonce}">
  body{margin:0;background:#050507;color:#fff;font:17px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif}
  main{max-width:640px;margin:0 auto;padding:12vh 24px 64px}
  h1{font-size:34px;letter-spacing:-.03em;line-height:1.1;margin:0 0 12px}
  p{color:#c9c9d6;margin:0 0 18px}
  textarea{width:100%;box-sizing:border-box;min-height:120px;padding:14px;background:#0f0f18;color:#fff;border:1px solid #2f3fff;border-radius:4px;font:14px/1.5 ui-monospace,Consolas,monospace;resize:none;word-break:break-all}
  button{margin-top:12px;height:44px;padding:0 20px;background:#2f3fff;color:#fff;border:0;border-radius:3px;font:600 15px system-ui,sans-serif;cursor:pointer}
  button:hover{background:#4656ff}
  code{font:14px ui-monospace,Consolas,monospace;background:#0f0f18;padding:2px 6px;border-radius:3px}
  .small{font-size:14px;color:#8d8da0;margin-top:28px}
</style>
<main>${bodyHtml}</main>
<script nonce="${nonce}">
  const box = document.querySelector('textarea');
  const button = document.querySelector('button');
  if (box && button) {
    box.addEventListener('focus', () => box.select());
    button.addEventListener('click', async () => {
      box.select();
      try { await navigator.clipboard.writeText(box.value); button.textContent = 'Copied'; }
      catch { button.textContent = 'Press Ctrl+C to copy'; }
    });
  }
</script>
</html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-robots-tag': 'noindex',
      'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  });
}

const sorry = (status, title, text) =>
  page(status, title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`);

/** What each licence costs, in US cents. Must match the prices on the website. */
export const PRICES = { couch: 500, big: 1500 };

/** The website's own address, or null if the request came from anywhere else. */
export function allowedOrigin(request, env) {
  const origin = request.headers.get('origin') ?? '';
  const allowed = (env.SITE_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  return allowed.includes(origin) ? origin : null;
}

function json(status, body, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      vary: 'origin',
      ...(origin ? { 'access-control-allow-origin': origin } : {}),
    },
  });
}

/** Looks a checkout up and, if it is paid, makes its key. Returns { key, tier } or { status, title, text }. */
async function keyFor(sessionId, env, fetchImpl) {
  if (!SESSION_RE.test(sessionId)) {
    return { status: 400, title: 'That link is not complete', text: 'Open the link from your payment again.' };
  }
  let session;
  try {
    const reply = await fetchImpl(
      `https://api.stripe.com/v1/checkout/sessions/${sessionId}?expand[]=line_items`,
      { headers: { authorization: `Bearer ${env.STRIPE_KEY}` } },
    );
    if (reply.status === 404) {
      return { status: 404, title: 'We could not find that payment', text: 'Open the link from your payment again.' };
    }
    if (!reply.ok) throw new Error(`stripe ${reply.status}`);
    session = await reply.json();
  } catch {
    return { status: 502, title: 'Something went wrong on our side', text: 'Your payment is safe. Try this page again in a minute.' };
  }
  if (session.payment_status !== 'paid') {
    return { status: 402, title: 'Payment not finished yet', text: 'Once your payment goes through, open this page again for your key.' };
  }
  const tier = tierOf(session, env);
  if (!tier) {
    return { status: 400, title: 'No licence on that payment', text: 'That payment was not for a Couch licence.' };
  }
  const key = await issueKey(await importSigningKey(env.SIGNING_KEY), tier, session.id, session.created);
  return { key, tier };
}

/** Starts a checkout for the payment form on the website. */
async function startCheckout(request, env, fetchImpl, origin) {
  let tier;
  try { tier = (await request.json()).tier; } catch { tier = null; }
  if (tier !== 'couch' && tier !== 'big') return json(400, { error: 'Say which licence: couch or big.' }, origin);
  const thanks = `${new URL(request.url).origin}/thanks?session_id={CHECKOUT_SESSION_ID}`;
  const form = (uiMode) => new URLSearchParams({
    mode: 'payment',
    ui_mode: uiMode,
    redirect_on_completion: 'if_required',
    return_url: thanks,
    'managed_payments[enabled]': 'true',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    // The price on the website is what the buyer pays; tax comes out of it.
    'line_items[0][price_data][tax_behavior]': 'inclusive',
    'line_items[0][price_data][unit_amount]': String(PRICES[tier]),
    'line_items[0][price_data][product]': tier === 'big' ? env.PRODUCT_BIG : env.PRODUCT_COUCH,
  });
  const create = (uiMode) => fetchImpl('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.STRIPE_KEY}`, 'content-type': 'application/x-www-form-urlencoded' },
    body: form(uiMode).toString(),
  });
  try {
    // Stripe renamed this mode; older accounts only know the old name.
    let reply = await create('embedded_page');
    if (reply.status === 400) reply = await create('embedded');
    if (!reply.ok) {
      console.log('checkout failed', reply.status, (await reply.text()).slice(0, 400));
      throw new Error('stripe');
    }
    const session = await reply.json();
    return json(200, { id: session.id, clientSecret: session.client_secret }, origin);
  } catch {
    return json(502, { error: 'The payment form could not start. Try again in a minute.' }, origin);
  }
}

export async function handle(request, env, fetchImpl = fetch) {
  const url = new URL(request.url);
  const origin = allowedOrigin(request, env);

  if (url.pathname === '/checkout' || url.pathname === '/key') {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: origin ? 204 : 403,
        headers: origin
          ? { 'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, POST', 'access-control-allow-headers': 'content-type', 'access-control-max-age': '86400', vary: 'origin' }
          : {},
      });
    }
    if (!origin) return json(403, { error: 'Not from the Couch website.' }, null);
    if (url.pathname === '/checkout' && request.method === 'POST') return startCheckout(request, env, fetchImpl, origin);
    if (url.pathname === '/key' && request.method === 'GET') {
      const found = await keyFor(url.searchParams.get('session_id') ?? '', env, fetchImpl);
      return found.key
        ? json(200, { key: found.key, tier: found.tier }, origin)
        : json(found.status, { error: found.text }, origin);
    }
    return json(405, { error: 'Not allowed.' }, origin);
  }

  if (request.method !== 'GET' || url.pathname !== '/thanks') {
    return sorry(404, 'Nothing here', 'This address only hands out licence keys after a payment.');
  }
  const found = await keyFor(url.searchParams.get('session_id') ?? '', env, fetchImpl);
  if (!found.key) return sorry(found.status, found.title, found.text);
  const { key, tier } = found;
  const name = tier === 'big' ? 'Big Couch' : 'Couch';
  return page(
    200,
    'Your licence key',
    `<h1>Thank you. Here is your ${name} key.</h1>
<p>Copy it, then run <code>couch activate</code> followed by the key on the computer you host from. Your friends never need one.</p>
<textarea readonly aria-label="Your licence key">${escapeHtml(key)}</textarea>
<button type="button">Copy key</button>
<p class="small">Keep this page's address. Opening it again shows the same key.</p>`,
  );
}

export default {
  fetch: (request, env) => handle(request, env),
};
