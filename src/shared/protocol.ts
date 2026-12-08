// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import { z } from 'zod';

import { MAX_CHAT, MAX_FRAME, MAX_NAME, MAX_PROMPT, REACTIONS } from './constants.js';

export * from './constants.js';

// ---------------------------------------------------------------------------------------------
// View state: what a screen shows. The host holds the full one and sends guests a redacted copy.
// ---------------------------------------------------------------------------------------------

export interface Member {
  id: string;
  name: string;
  colour: string;
  role: 'host' | 'guest';
  trusted: boolean;
}

export type ToolStatus = 'waiting' | 'running' | 'done' | 'error' | 'denied';

export type Item =
  | { kind: 'prompt'; id: string; authorId: string; name: string; colour: string; text: string }
  | {
      kind: 'assistant';
      id: string;
      text: string;
      done: boolean;
      /** reaction -> member ids */
      reactions: Record<string, string[]>;
    }
  | {
      kind: 'tool';
      id: string;
      name: string;
      summary: string;
      status: ToolStatus;
      result?: string;
    }
  | { kind: 'notice'; id: string; text: string };

export interface Suggestion {
  id: string;
  authorId: string;
  name: string;
  colour: string;
  text: string;
}

export interface ChatMessage {
  id: string;
  authorId: string;
  name: string;
  colour: string;
  text: string;
  ts: number;
}

/** Host only. */
export interface LobbyEntry {
  id: string;
  name: string;
  safetyWords: string;
}

/** Host only. */
export interface PermissionAsk {
  id: string;
  tool: string;
  title: string;
  detail: string;
  /** Who wrote the prompt that led to this call. */
  promptBy: string;
}

export interface SpendPerson {
  id: string;
  name: string;
  colour: string;
  cost: number;
  prompts: number;
}

/** What the session has used so far. Money is an estimate of API value in US dollars. */
export type Tier = 'free' | 'couch' | 'big';

/** Host only. What the host's licence is and whether to nudge them. Guests are never sent it. */
export interface Plan {
  tier: Tier;
  reminder: string | null;
  /** Which licence the reminder points at, if any. */
  offer: 'couch' | 'big' | null;
}

export interface Spend {
  total: number;
  inputTokens: number;
  outputTokens: number;
  people: SpendPerson[];
  /** prompt item id -> cost of the turn it started */
  prompts: Record<string, number>;
  /** Host only. */
  budget: number | null;
  /** True when the per-prompt and per-person figures and the budget need a licence. */
  locked: boolean;
  /** Whether guests are shown the figures. */
  shared: boolean;
}

export type Phase = 'connecting' | 'lobby' | 'live' | 'ended';

export interface ViewState {
  role: 'host' | 'guest';
  me: string;
  phase: Phase;
  /** Why the room ended, or what the guest is waiting for. */
  note: string;
  code: string;
  safetyWords: string;
  cwd: string;
  busy: boolean;
  members: Member[];
  items: Item[];
  suggestions: Suggestion[];
  chat: ChatMessage[];
  lobby: LobbyEntry[];
  permissions: PermissionAsk[];
  /** Null for guests unless the host shares it. */
  spend: Spend | null;
  /** Null for guests, always. */
  plan: Plan | null;
}

// ---------------------------------------------------------------------------------------------
// Events: host -> guest over the wire, and local process -> browser. Same vocabulary for both.
// ---------------------------------------------------------------------------------------------

export type ServerEvent =
  | { t: 'hi'; v: number; proof: string }
  | { t: 'snapshot'; state: ViewState }
  | { t: 'phase'; phase: Phase; note: string; safetyWords?: string }
  | { t: 'members'; members: Member[] }
  | { t: 'item'; item: Item }
  | { t: 'delta'; id: string; text: string }
  | { t: 'suggestion'; suggestion: Suggestion }
  | { t: 'suggestion_gone'; id: string }
  | { t: 'chat'; message: ChatMessage }
  | { t: 'typing'; id: string }
  | { t: 'reaction'; itemId: string; emoji: string; by: string; on: boolean }
  | { t: 'busy'; busy: boolean }
  | { t: 'lobby'; lobby: LobbyEntry[] }
  | { t: 'permissions'; permissions: PermissionAsk[] }
  | { t: 'spend'; spend: Spend | null }
  | { t: 'plan'; plan: Plan };

/** Events that must never be sent to a guest. */
export const HOST_ONLY_EVENTS: ReadonlySet<ServerEvent['t']> = new Set([
  'lobby',
  'permissions',
  'plan',
]);

// ---------------------------------------------------------------------------------------------
// Guest -> host. This is the whole list of things a guest can ask for. There is no message for
// answering a tool permission, admitting, kicking or trusting: a guest cannot express them.
// ---------------------------------------------------------------------------------------------

const text = (max: number) => z.string().trim().min(1).max(max);

export const GuestMessage = z.discriminatedUnion('t', [
  z.strictObject({
    t: z.literal('hello'),
    v: z.number().int(),
    name: text(MAX_NAME),
    proof: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({ t: z.literal('suggest'), text: text(MAX_PROMPT) }),
  z.strictObject({ t: z.literal('chat'), text: text(MAX_CHAT) }),
  z.strictObject({ t: z.literal('typing') }),
  z.strictObject({
    t: z.literal('react'),
    itemId: z.string().min(1).max(128),
    emoji: z.enum(REACTIONS),
  }),
]);
export type GuestMessage = z.infer<typeof GuestMessage>;

/** What the guest's own browser may ask its local process to do. */
export const GuestAction = z.discriminatedUnion('t', [
  z.strictObject({ t: z.literal('suggest'), text: text(MAX_PROMPT) }),
  z.strictObject({ t: z.literal('chat'), text: text(MAX_CHAT) }),
  z.strictObject({ t: z.literal('typing') }),
  z.strictObject({
    t: z.literal('react'),
    itemId: z.string().min(1).max(128),
    emoji: z.enum(REACTIONS),
  }),
  z.strictObject({ t: z.literal('leave') }),
]);
export type GuestAction = z.infer<typeof GuestAction>;

const id = z.string().min(1).max(128);

/** What the host's own browser may ask its local process to do. Never accepted from the network. */
export const HostAction = z.discriminatedUnion('t', [
  z.strictObject({ t: z.literal('prompt'), text: text(MAX_PROMPT) }),
  z.strictObject({ t: z.literal('chat'), text: text(MAX_CHAT) }),
  z.strictObject({ t: z.literal('typing') }),
  z.strictObject({ t: z.literal('react'), itemId: id, emoji: z.enum(REACTIONS) }),
  z.strictObject({ t: z.literal('admit'), id }),
  z.strictObject({ t: z.literal('turn_away'), id }),
  z.strictObject({ t: z.literal('kick'), id }),
  z.strictObject({ t: z.literal('trust'), id, on: z.boolean() }),
  z.strictObject({ t: z.literal('approve_suggestion'), id }),
  z.strictObject({ t: z.literal('decline_suggestion'), id }),
  z.strictObject({ t: z.literal('permission'), id, allow: z.boolean() }),
  z.strictObject({ t: z.literal('budget'), amount: z.number().positive().max(100000).nullable() }),
  z.strictObject({ t: z.literal('share_spend'), on: z.boolean() }),
  z.strictObject({ t: z.literal('interrupt') }),
  z.strictObject({ t: z.literal('end') }),
]);
export type HostAction = z.infer<typeof HostAction>;

// ---------------------------------------------------------------------------------------------
// Framing: one JSON object per line.
// ---------------------------------------------------------------------------------------------

export function encodeFrame(message: unknown): string {
  return JSON.stringify(message) + '\n';
}

/** Splits a byte stream into JSON frames. Calls `onError` once and stops if a peer misbehaves. */
export class FrameReader {
  private buffer = '';
  private dead = false;

  constructor(
    private readonly onFrame: (value: unknown) => void,
    private readonly onError: (reason: string) => void,
  ) {}

  push(chunk: string): void {
    if (this.dead) return;
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.length > MAX_FRAME) return this.fail('frame too large');
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        return this.fail('bad json');
      }
      this.onFrame(value);
      if (this.dead) return;
    }
    if (this.buffer.length > MAX_FRAME) this.fail('frame too large');
  }

  private fail(reason: string): void {
    this.dead = true;
    this.buffer = '';
    this.onError(reason);
  }
}
