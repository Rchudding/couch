// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { ZodType } from 'zod';
import type { Store } from '../shared/state.js';

export interface UiOptions<A> {
  view: Store;
  /** Which actions this screen may send. The host and the guest get different lists. */
  actions: ZodType<A>;
  onAction(action: A): void;
  assetsDir: string;
  port?: number;
}

export interface Ui {
  /** Full address including the secret, for opening in a browser. */
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

const ASSETS: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
};

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'cross-origin-resource-policy': 'same-origin',
};

/**
 * The local app. It listens on 127.0.0.1 only, turns away any request that names another host or
 * comes from another site, and needs a secret made fresh for each run. The secret travels in the
 * page address after the `#`, which browsers never send to a server, and the page itself never
 * hands it out.
 */
export async function startUi<A>(opts: UiOptions<A>): Promise<Ui> {
  const token = randomBytes(24).toString('base64url');
  const streams = new Set<ServerResponse>();

  const server: Server = createServer((req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const origin = req.headers.origin;
    if (!isLocalHost(req.headers.host) || (origin && !isLocalOrigin(origin))) {
      return void send(res, 403, 'forbidden');
    }
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

    if (req.method === 'GET' && ASSETS[path]) {
      const [file, type] = ASSETS[path];
      try {
        res.writeHead(200, { 'content-type': type });
        res.end(readFileSync(join(opts.assetsDir, file)));
      } catch {
        send(res, 500, 'The app files are missing. Run the build first.');
      }
      return;
    }

    if (!hasToken(req, token)) return void send(res, 401, 'unauthorised');

    if (req.method === 'GET' && path === '/events') {
      res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' });
      res.write(JSON.stringify({ t: 'snapshot', state: opts.view.snapshot() }) + '\n');
      const off = opts.view.subscribe((ev) => res.write(JSON.stringify(ev) + '\n'));
      const beat = setInterval(() => res.write('\n'), 20_000);
      streams.add(res);
      res.on('close', () => {
        off();
        clearInterval(beat);
        streams.delete(res);
      });
      return;
    }

    if (req.method === 'POST' && path === '/action') {
      readBody(req, 64 * 1024)
        .then((body) => {
          const parsed = opts.actions.safeParse(JSON.parse(body));
          if (!parsed.success) return send(res, 400, 'bad action');
          opts.onAction(parsed.data);
          send(res, 204, '');
        })
        .catch(() => send(res, 400, 'bad request'));
      return;
    }

    send(res, 404, 'not found');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  return {
    url: `http://127.0.0.1:${port}/#${token}`,
    port,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        for (const res of streams) res.end();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function send(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(body);
}

function hasToken(req: IncomingMessage, token: string): boolean {
  const got = Buffer.from(String(req.headers['x-couch-token'] ?? ''));
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.replace(/:\d+$/, '').toLowerCase();
  return name === '127.0.0.1' || name === 'localhost' || name === '[::1]';
}

function isLocalOrigin(origin: string): boolean {
  try {
    return isLocalHost(new URL(origin).host);
  } catch {
    return false;
  }
}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
