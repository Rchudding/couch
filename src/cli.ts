// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startGuest } from './guest/client.js';
import { startDemoSession } from './host/demo.js';
import { activate, loadLicence, TIER_NAMES } from './host/licence.js';
import { Room } from './host/room.js';
import { startSession } from './host/session.js';
import { serveRoom } from './net/swarm.js';
import { makeCode, normaliseCode } from './shared/code.js';
import { GuestAction, HostAction } from './shared/protocol.js';
import { startUi, type Ui } from './ui/server.js';

declare const __VERSION__: string;

const HELP = `Couch ${__VERSION__}
Share a live AI coding session with friends, peer to peer.

  couch host [--name <you>] [--cwd <folder>] [--model <model>] [--no-open] [--demo]
      Start a room in this folder and print a join code.
      --continue carries on from your last session in this folder.
      --resume <id> carries on from a copy of a given session.
      --demo swaps Claude for a scripted stand-in, to try the room without using Claude.

  couch join <code> [--name <you>] [--no-open]
      Join a friend's room. You need no account and no licence.

  couch activate <key>
      Add a licence key on this computer. Only the host needs one.

  couch licence
      Show which licence this computer has.

The host approves every guest, every guest prompt and every tool Claude uses.`;

interface Args {
  command: string;
  positional: string[];
  flags: Record<string, string | true>;
}

function parseArgs(argv: string[]): Args {
  const [command = 'help', ...rest] = argv;
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
    } else if (
      rest[i + 1] &&
      !rest[i + 1].startsWith('--') &&
      arg !== '--no-open' &&
      arg !== '--demo' &&
      arg !== '--continue'
    ) {
      flags[arg.slice(2)] = rest[++i];
    } else {
      flags[arg.slice(2)] = true;
    }
  }
  return { command, positional, flags };
}

const flag = (args: Args, name: string): string | undefined =>
  typeof args.flags[name] === 'string' ? (args.flags[name] as string) : undefined;

function defaultName(): string {
  try {
    return userInfo().username || 'Player';
  } catch {
    return 'Player';
  }
}

function assetsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), 'ui');
}

function openBrowser(url: string): void {
  const [cmd, args]: [string, string[]] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true }).unref();
  } catch {
    // The address is printed, so the user can open it by hand.
  }
}

function present(ui: Ui, args: Args): void {
  console.log(`  Your screen: ${ui.url}`);
  console.log('  Keep that address to yourself: it controls your side of the room.\n');
  if (!args.flags['no-open']) openBrowser(ui.url);
}

function onExit(fn: () => Promise<void>): void {
  let done = false;
  const stop = () => {
    if (done) return;
    done = true;
    void fn().finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function host(args: Args): Promise<void> {
  const cwd = resolve(flag(args, 'cwd') ?? process.cwd());
  if (!existsSync(cwd)) throw new Error(`No such folder: ${cwd}`);
  const code = makeCode();
  const licence = loadLicence();
  const room = new Room({
    code,
    cwd,
    hostName: flag(args, 'name') ?? defaultName(),
    tier: licence?.tier ?? 'free',
  });
  const demo = args.flags.demo === true;
  room.setDriver(
    demo
      ? startDemoSession(room)
      : startSession(room, {
          cwd,
          model: flag(args, 'model'),
          continueLast: args.flags.continue === true,
          resume: flag(args, 'resume'),
        }),
  );

  const ui = await startUi({
    view: room.view,
    actions: HostAction,
    onAction: (action) => room.hostAction(action),
    assetsDir: assetsDir(),
  });
  console.log('\n  Couch: opening the room…');
  const swarm = await serveRoom(room, code);

  console.log(`\n  Join code:   ${code}`);
  console.log(`  Friends run: couch join ${code}`);
  console.log(`  Folder:      ${cwd}`);
  console.log(`  Licence:     ${TIER_NAMES[licence?.tier ?? 'free']}\n`);
  present(ui, args);
  if (!demo && !process.env.ANTHROPIC_API_KEY) {
    console.log('  Note: Couch is not made or endorsed by Anthropic. You are hosting on your Claude');
    console.log('  sign-in, and its terms may not allow sharing a session. That is at your own risk.');
    console.log('  Hosting with your own API key (ANTHROPIC_API_KEY) is the safer way.
');
  }
  console.log('  Press Ctrl+C to end the room.');

  const shutdown = async () => {
    room.end('The host ended the room.');
    await swarm.close().catch(() => undefined);
    await ui.close();
  };
  onExit(shutdown);
  room.view.subscribe((ev) => {
    if (ev.t === 'phase' && ev.phase === 'ended') {
      // Give the browser a moment to show the last screen.
      setTimeout(() => void shutdown().finally(() => process.exit(0)), 1500);
    }
  });
}

async function join_(args: Args): Promise<void> {
  const code = normaliseCode(args.positional.join('-'));
  if (!code) throw new Error('That is not a join code. They look like tiger-lamp-42.');
  const guest = startGuest(code, flag(args, 'name') ?? defaultName());
  const ui = await startUi({
    view: guest.view,
    actions: GuestAction,
    onAction: (action) => guest.action(action),
    assetsDir: assetsDir(),
  });
  console.log(`\n  Couch: joining ${code}\n`);
  present(ui, args);
  console.log('  Press Ctrl+C to leave.');

  const shutdown = async () => {
    await guest.close().catch(() => undefined);
    await ui.close();
  };
  onExit(shutdown);
  guest.view.subscribe((ev) => {
    if (ev.t === 'phase') console.log(`  ${ev.note}`);
    if (ev.t === 'phase' && ev.phase === 'ended') {
      setTimeout(() => void shutdown().finally(() => process.exit(0)), 1500);
    }
    if (ev.t === 'snapshot') console.log('  You are in.');
  });
}

function activate_(args: Args): void {
  const key = args.positional[0];
  if (!key) throw new Error('Paste your key after the command: couch activate <key>');
  const licence = activate(key);
  if (!licence) throw new Error('That key is not valid. Check it was copied whole.');
  console.log(`\n  ${TIER_NAMES[licence.tier]} is active on this computer. Thank you.\n`);
}

function showLicence(): void {
  const licence = loadLicence();
  console.log(
    licence
      ? `\n  ${TIER_NAMES[licence.tier]}, serial ${licence.serial}.\n`
      : '\n  No licence on this computer. Everything still works.\n  Add one with: couch activate <key>\n',
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  switch (args.command) {
    case 'host':
      return host(args);
    case 'join':
      return join_(args);
    case 'activate':
      return activate_(args);
    case 'licence':
    case 'license':
      return showLicence();
    case '--version':
    case '-v':
    case 'version':
      return void console.log(__VERSION__);
    default:
      console.log(HELP);
  }
}

main().catch((err: unknown) => {
  console.error(`couch: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
