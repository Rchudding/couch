// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import { query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Room, SessionDriver } from './room.js';

export interface SessionOptions {
  cwd: string;
  model?: string;
  /** Carry on from the most recent session in this folder. */
  continueLast?: boolean;
  /** Carry on from a given session, as a copy, so the original is left alone. */
  resume?: string;
}

/** A queue that can be read as an async stream. Prompts go in, the SDK reads them out. */
class PromptQueue implements AsyncIterable<SDKUserMessage> {
  private readonly items: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(text: string): void {
    this.items.push({
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    } as SDKUserMessage);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (!this.closed) {
      const next = this.items.shift();
      if (next) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = null;
    }
  }
}

/**
 * Runs Claude on the host's machine, on the host's own login, and feeds what happens into the
 * room. Every tool permission question goes to `room.requestPermission`, which only the host can
 * answer.
 */
export function startSession(room: Room, opts: SessionOptions): SessionDriver {
  const prompts = new PromptQueue();
  const abort = new AbortController();

  const q = query({
    prompt: prompts,
    options: {
      cwd: opts.cwd,
      model: opts.model,
      continue: opts.continueLast || undefined,
      resume: opts.resume,
      forkSession: opts.resume ? true : undefined,
      abortController: abort,
      includePartialMessages: true,
      // Guests are in the room, so never inherit a looser mode from the host's settings.
      permissionMode: 'default',
      // A multiple-choice question has no sensible answer through an approve button.
      disallowedTools: ['AskUserQuestion'],
      canUseTool: async (toolName, input, ctx) => {
        const allow = await room.requestPermission({
          toolUseId: ctx.toolUseID,
          tool: toolName,
          input,
          title: ctx.title,
          signal: ctx.signal,
        });
        return allow
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'The host declined this.' };
      },
    },
  });

  void pump(q, room).catch((err: unknown) => {
    if (abort.signal.aborted) return;
    room.notice(`Claude stopped: ${err instanceof Error ? err.message : String(err)}`);
    room.turnDone();
  });

  return {
    send: (text) => prompts.push(text),
    interrupt: () => void q.interrupt().catch(() => undefined),
    close: () => {
      prompts.close();
      abort.abort();
    },
  };
}

async function pump(q: AsyncIterable<SDKMessage>, room: Room): Promise<void> {
  // Text arrives as stream events. Each text block of each message becomes one bubble.
  let messageId = '';
  const open = new Map<number, string>();
  const streamed = new Set<string>();
  // The SDK reports running totals, so keep the last ones to work out each turn's share.
  const last = { cost: 0, input: 0, output: 0 };

  for await (const m of q) {
    if (m.type === 'stream_event') {
      if (m.parent_tool_use_id) continue; // a subagent's inner chatter
      const ev = m.event;
      if (ev.type === 'message_start') {
        messageId = ev.message.id;
        open.clear();
      } else if (ev.type === 'content_block_start' && ev.content_block.type === 'text') {
        const id = `${messageId}:${ev.index}`;
        open.set(ev.index, id);
        streamed.add(messageId);
        room.assistantStart(id);
      } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
        const id = open.get(ev.index);
        if (id) room.assistantDelta(id, ev.delta.text);
      } else if (ev.type === 'content_block_stop') {
        const id = open.get(ev.index);
        if (id) room.assistantDone(id);
        open.delete(ev.index);
      }
      continue;
    }

    if (m.type === 'assistant') {
      if (m.parent_tool_use_id) continue;
      for (const block of m.message.content) {
        if (block.type === 'tool_use') {
          room.toolStart(block.id, block.name, (block.input ?? {}) as Record<string, unknown>);
        } else if (block.type === 'text' && !streamed.has(m.message.id) && block.text) {
          // No stream events came for this message, so show it whole.
          const id = `${m.message.id}:${m.uuid}`;
          room.assistantStart(id);
          room.assistantDone(id, block.text);
        }
      }
      if (m.error) room.notice(`Claude reported a problem: ${m.error}`);
      continue;
    }

    if (m.type === 'user') {
      if (m.parent_tool_use_id) continue;
      const content = m.message.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (block.type !== 'tool_result') continue;
        room.toolResult(block.tool_use_id, flatten(block.content), block.is_error === true);
      }
      continue;
    }

    if (m.type === 'result') {
      if (m.subtype !== 'success') room.notice(`The turn ended early (${m.subtype}).`);
      let input = 0;
      let output = 0;
      for (const u of Object.values(m.modelUsage ?? {})) {
        input += u.inputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens;
        output += u.outputTokens;
      }
      const cost = m.total_cost_usd ?? last.cost;
      room.turnDone({
        costUsd: cost - last.cost,
        inputTokens: input - last.input,
        outputTokens: output - last.output,
      });
      last.cost = cost;
      last.input = input;
      last.output = output;
    }
  }
}

function flatten(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part: { type?: string; text?: string }) =>
      part.type === 'text' ? (part.text ?? '') : `[${part.type ?? 'data'}]`,
    )
    .join('\n');
}
