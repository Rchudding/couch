// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import { randomUUID } from 'node:crypto';
import type { Room, SessionDriver } from './room.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * A stand-in for Claude that plays a scripted turn: some streamed text, one tool call that needs
 * the host's say-so, and a made-up secret so you can watch it vanish on a guest's screen. For
 * trying the room without spending anything, and for showing people how it works.
 */
export function startDemoSession(room: Room): SessionDriver {
  let queue: Promise<void> = Promise.resolve();
  let stopped = false;
  let turn = 0;

  async function say(text: string): Promise<void> {
    const id = randomUUID();
    room.assistantStart(id);
    for (const word of text.split(/(?<=\s)/)) {
      if (stopped) break;
      room.assistantDelta(id, word);
      await sleep(35);
    }
    room.assistantDone(id);
  }

  async function play(prompt: string): Promise<void> {
    stopped = false;
    const n = ++turn;
    await say(
      `This is the demo stand-in, not Claude. You asked: "${prompt.slice(0, 120)}".\n\n` +
        'I will write a small file, which needs the host to say yes first. ' +
        'Here is a pretend secret to show redaction: `API_KEY=sk-ant-demo-0123456789abcdefghij`.\n',
    );
    if (stopped) return room.turnDone();
    const toolId = randomUUID();
    const input = { file_path: `demo-note-${n}.txt`, content: 'Nothing is really written.' };
    room.toolStart(toolId, 'Write', input);
    const allowed = await room.requestPermission({ toolUseId: toolId, tool: 'Write', input });
    if (allowed) {
      await sleep(400);
      room.toolResult(toolId, 'File created (pretend).', false);
      await say('Done. The host allowed it, so the file is written.');
    } else {
      room.toolResult(toolId, 'The host declined this.', true);
      await say('The host said no, so I left it alone.');
    }
    // Made-up figures, so the spend panel has something to show.
    room.turnDone({
      costUsd: 0.03 + (n % 4) * 0.021,
      inputTokens: 1800 + n * 240,
      outputTokens: 210,
    });
  }

  return {
    send: (text) => {
      queue = queue.then(() => play(text)).catch(() => room.turnDone());
    },
    interrupt: () => {
      stopped = true;
    },
    close: () => {
      stopped = true;
    },
  };
}
