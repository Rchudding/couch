import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GuestAction, HostAction } from '../src/shared/protocol.js';
import { Store } from '../src/shared/state.js';
import { startUi, type Ui } from '../src/ui/server.js';

const assets = mkdtempSync(join(tmpdir(), 'couch-ui-'));
for (const f of ['index.html', 'app.js', 'app.css']) writeFileSync(join(assets, f), `file:${f}`);

let ui: Ui | undefined;
afterEach(async () => {
  await ui?.close();
  ui = undefined;
});

interface Reply {
  status: number;
  body: string;
}

function call(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => {
        data += c;
        if (path === '/events') {
          resolve({ status: res.statusCode ?? 0, body: data });
          req.destroy();
        }
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on('error', (e) => (path === '/events' ? undefined : reject(e)));
    req.end(body);
  });
}

async function start<A>(actions: Parameters<typeof startUi<A>>[0]['actions']) {
  const got: A[] = [];
  const view = new Store('host');
  ui = await startUi<A>({ view, actions, onAction: (a) => got.push(a), assetsDir: assets });
  return { ui, got, view };
}

describe('local app server', () => {
  it('serves the page but keeps the secret out of it', async () => {
    const { ui } = await start(HostAction);
    const page = await call(ui.port, 'GET', '/');
    expect(page.status).toBe(200);
    expect(page.body).toBe('file:index.html');
    expect(page.body).not.toContain(ui.token);
    expect(ui.url).toContain(`#${ui.token}`);
  });

  it('refuses events and actions without the secret', async () => {
    const { ui, got } = await start(HostAction);
    const body = JSON.stringify({ t: 'end' });
    const json = { 'content-type': 'application/json' };
    expect((await call(ui.port, 'GET', '/events')).status).toBe(401);
    expect((await call(ui.port, 'POST', '/action', json, body)).status).toBe(401);
    expect(
      (await call(ui.port, 'POST', '/action', { ...json, 'x-couch-token': 'wrong' }, body)).status,
    ).toBe(401);
    expect(got).toEqual([]);
  });

  it('refuses other sites and other host names even with the secret', async () => {
    const { ui, got } = await start(HostAction);
    const auth = { 'x-couch-token': ui.token, 'content-type': 'application/json' };
    const body = JSON.stringify({ t: 'end' });
    const evil = await call(
      ui.port,
      'POST',
      '/action',
      { ...auth, origin: 'https://evil.example' },
      body,
    );
    const rebind = await call(ui.port, 'POST', '/action', { ...auth, host: 'evil.example' }, body);
    expect(evil.status).toBe(403);
    expect(rebind.status).toBe(403);
    expect(got).toEqual([]);
  });

  it('accepts a valid action and streams state with the secret', async () => {
    const { ui, got } = await start(HostAction);
    const auth = { 'x-couch-token': ui.token, 'content-type': 'application/json' };
    const ok = await call(
      ui.port,
      'POST',
      '/action',
      auth,
      JSON.stringify({ t: 'permission', id: 'x', allow: true }),
    );
    expect(ok.status).toBe(204);
    expect(got).toEqual([{ t: 'permission', id: 'x', allow: true }]);
    const events = await call(ui.port, 'GET', '/events', auth);
    expect(JSON.parse(events.body.split('\n')[0])).toMatchObject({ t: 'snapshot' });
  });

  it("does not let a guest's own screen send host actions", async () => {
    const { ui, got } = await start(GuestAction);
    const auth = { 'x-couch-token': ui.token, 'content-type': 'application/json' };
    for (const action of [
      { t: 'permission', id: 'x', allow: true },
      { t: 'admit', id: 'x' },
      { t: 'prompt', text: 'hi' },
      { t: 'end' },
      { t: 'budget', amount: 1 },
      { t: 'share_spend', on: true },
    ]) {
      expect((await call(ui.port, 'POST', '/action', auth, JSON.stringify(action))).status).toBe(
        400,
      );
    }
    expect(
      (await call(ui.port, 'POST', '/action', auth, JSON.stringify({ t: 'suggest', text: 'hi' })))
        .status,
    ).toBe(204);
    expect(got).toEqual([{ t: 'suggest', text: 'hi' }]);
  });
});
