// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import { randomUUID } from 'node:crypto';
import {
  COLOURS,
  GuestMessage,
  HOST_ONLY_EVENTS,
  MAX_GUESTS,
  MAX_LOBBY,
  PROTOCOL_VERSION,
  TIER_PEOPLE,
  type HostAction,
  type Item,
  type LobbyEntry,
  type Member,
  type PermissionAsk,
  type ServerEvent,
  type Spend,
  type Suggestion,
  type Tier,
  type ToolStatus,
  type ViewState,
} from '../shared/protocol.js';
import { redact, redactStream, touchesSensitiveFile } from '../shared/redact.js';
import { Store } from '../shared/state.js';

/** One connected peer, as the room sees it. The transport lives behind this. */
export interface PeerLink {
  readonly id: string;
  readonly safetyWords: string;
  /** True when the peer proved it knows the join code. */
  checkProof(proof: string): boolean;
  send(ev: ServerEvent): void;
  close(): void;
}

/** The thing that actually talks to Claude. */
export interface SessionDriver {
  send(text: string): void;
  interrupt(): void;
  close(): void;
}

export interface PermissionRequest {
  toolUseId: string;
  tool: string;
  input: Record<string, unknown>;
  title?: string;
  signal?: AbortSignal;
}

/** What one finished turn used. */
export interface TurnUsage {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
}

export interface RoomOptions {
  code: string;
  cwd: string;
  hostName: string;
  /** The host's licence. Free when left out. */
  tier?: Tier;
  helloTimeoutMs?: number;
}

interface Peer {
  link: PeerLink;
  stage: 'new' | 'lobby' | 'member';
  name: string;
  member?: Member;
  strikes: number;
  windowStart: number;
  windowCount: number;
  timer?: ReturnType<typeof setTimeout>;
}

const HOST_ID = 'host';
const MAX_STRIKES = 5;
const RATE_WINDOW_MS = 10_000;
const RATE_MAX = 80;
const MAX_PENDING_PER_GUEST = 3;
const HIDDEN_RESULT = '[hidden: this file usually holds secrets]';

/**
 * The room. Everything a guest can do arrives through `receive`, and everything the host can do
 * arrives through `hostAction`. Tool permissions are answered only inside `hostAction`, which the
 * network never reaches.
 */
export class Room {
  /** What the host's screen shows. Unredacted. */
  readonly view = new Store('host');
  /** What guests are sent. Redacted. Kept so a late joiner can be given the story so far. */
  private readonly guestView = new Store('guest');
  private readonly peers = new Map<string, Peer>();
  private readonly suggestions = new Map<string, Suggestion>();
  private readonly asks = new Map<string, (allow: boolean) => void>();
  private readonly streams = new Map<string, { full: string; sent: string }>();
  private readonly sensitiveTools = new Set<string>();
  private readonly hostMember: Member;
  private driver?: SessionDriver;
  private promptBy = '';
  private readonly spend: Spend = {
    total: 0,
    inputTokens: 0,
    outputTokens: 0,
    people: [],
    prompts: {},
    budget: null,
    locked: false,
    shared: false,
  };
  private readonly tier: Tier;
  private reminder: string | null | undefined;
  /** Prompts sent to Claude whose turn has not finished, oldest first. */
  private readonly turns: { itemId: string; author: Pick<Member, 'id' | 'name' | 'colour'> }[] = [];
  private budgetWarned = 0;
  private ended = false;
  private readonly helloTimeoutMs: number;

  constructor(opts: RoomOptions) {
    this.helloTimeoutMs = opts.helloTimeoutMs ?? 15_000;
    this.tier = opts.tier ?? 'free';
    this.hostMember = {
      id: HOST_ID,
      name: cleanName(opts.hostName) || 'Host',
      colour: COLOURS[0],
      role: 'host',
      trusted: true,
    };
    const base: Partial<ViewState> = { phase: 'live', code: opts.code, cwd: opts.cwd };
    Object.assign(this.view.state, base, { me: HOST_ID, spend: this.spendFor() });
    // Guests are not told the host's folder path or the join code of record beyond what they typed.
    Object.assign(this.guestView.state, { phase: 'live', code: opts.code });
    this.publishMembers();
  }

  setDriver(driver: SessionDriver): void {
    this.driver = driver;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  // -------------------------------------------------------------------------------------------
  // Network side. Nothing in this section can answer a permission, admit, kick or trust.
  // -------------------------------------------------------------------------------------------

  attach(link: PeerLink): void {
    if (this.ended || this.peers.has(link.id) || this.peers.size >= MAX_GUESTS + MAX_LOBBY) {
      link.close();
      return;
    }
    const peer: Peer = {
      link,
      stage: 'new',
      name: '',
      strikes: 0,
      windowStart: Date.now(),
      windowCount: 0,
    };
    peer.timer = setTimeout(() => this.drop(link.id), this.helloTimeoutMs);
    peer.timer.unref?.();
    this.peers.set(link.id, peer);
  }

  detach(linkId: string): void {
    const peer = this.peers.get(linkId);
    if (!peer) return;
    clearTimeout(peer.timer);
    this.peers.delete(linkId);
    if (peer.stage === 'lobby') this.publishLobby();
    if (peer.member) {
      this.publishMembers();
      this.notice(`${peer.member.name} left`);
    }
  }

  /** A frame from a guest. Untrusted. */
  receive(linkId: string, raw: unknown): void {
    const peer = this.peers.get(linkId);
    if (!peer || this.ended) return;

    const now = Date.now();
    if (now - peer.windowStart > RATE_WINDOW_MS) {
      peer.windowStart = now;
      peer.windowCount = 0;
    }
    if (++peer.windowCount > RATE_MAX) return this.strike(peer);

    const parsed = GuestMessage.safeParse(raw);
    if (!parsed.success) return this.strike(peer);
    const msg = parsed.data;

    if (msg.t === 'hello') {
      if (peer.stage !== 'new') return this.strike(peer);
      clearTimeout(peer.timer);
      if (msg.v !== PROTOCOL_VERSION) {
        return this.dismiss(peer, 'This room runs a different version of Couch.');
      }
      if (!peer.link.checkProof(msg.proof)) return this.drop(linkId);
      if (this.count('lobby') >= MAX_LOBBY) return this.dismiss(peer, 'The lobby is full.');
      peer.stage = 'lobby';
      peer.name = this.uniqueName(cleanName(msg.name) || 'Guest');
      peer.link.send({
        t: 'phase',
        phase: 'lobby',
        note: 'Waiting for the host to let you in.',
        safetyWords: peer.link.safetyWords,
      });
      this.publishLobby();
      return;
    }

    const member = peer.member;
    if (peer.stage !== 'member' || !member) return this.strike(peer);

    switch (msg.t) {
      case 'suggest': {
        if (member.trusted) {
          this.runPrompt(member, msg.text);
          return;
        }
        const mine = [...this.suggestions.values()].filter((s) => s.authorId === member.id);
        if (mine.length >= MAX_PENDING_PER_GUEST) return;
        const suggestion: Suggestion = {
          id: randomUUID(),
          authorId: member.id,
          name: member.name,
          colour: member.colour,
          text: msg.text,
        };
        this.suggestions.set(suggestion.id, suggestion);
        this.emit(
          { t: 'suggestion', suggestion },
          { t: 'suggestion', suggestion: { ...suggestion, text: redact(suggestion.text) } },
        );
        return;
      }
      case 'chat':
        this.chat(member, msg.text);
        return;
      case 'typing':
        this.emit({ t: 'typing', id: member.id });
        return;
      case 'react':
        this.react(member, msg.itemId, msg.emoji);
        return;
    }
  }

  private strike(peer: Peer): void {
    if (++peer.strikes >= MAX_STRIKES) this.dismiss(peer, 'Disconnected for sending bad messages.');
  }

  /** Tells a peer why, then closes and forgets it. */
  private dismiss(peer: Peer, note: string): void {
    peer.link.send({ t: 'phase', phase: 'ended', note });
    this.drop(peer.link.id);
  }

  private drop(linkId: string): void {
    const peer = this.peers.get(linkId);
    if (!peer) return;
    this.detach(linkId);
    peer.link.close();
  }

  // -------------------------------------------------------------------------------------------
  // Host side. Called only by the host's own local app.
  // -------------------------------------------------------------------------------------------

  hostAction(action: HostAction): void {
    if (this.ended) return;
    switch (action.t) {
      case 'prompt':
        this.runPrompt(this.hostMember, action.text);
        return;
      case 'chat':
        this.chat(this.hostMember, action.text);
        return;
      case 'typing':
        this.emit({ t: 'typing', id: HOST_ID });
        return;
      case 'react':
        this.react(this.hostMember, action.itemId, action.emoji);
        return;
      case 'admit': {
        const peer = this.peers.get(action.id);
        if (!peer || peer.stage !== 'lobby') return;
        if (this.count('member') >= MAX_GUESTS) return this.dismiss(peer, 'The room is full.');
        peer.stage = 'member';
        peer.member = {
          id: randomUUID().slice(0, 8),
          name: peer.name,
          colour: this.freeColour(),
          role: 'guest',
          trusted: false,
        };
        this.publishLobby();
        this.publishMembers();
        const state = this.guestView.snapshot();
        state.me = peer.member.id;
        state.safetyWords = peer.link.safetyWords;
        peer.link.send({ t: 'snapshot', state });
        this.notice(`${peer.member.name} joined`);
        return;
      }
      case 'turn_away': {
        const peer = this.peers.get(action.id);
        if (peer?.stage === 'lobby') this.dismiss(peer, 'The host did not let you in.');
        return;
      }
      case 'kick': {
        const peer = this.peerOf(action.id);
        if (peer) this.dismiss(peer, 'The host removed you from the room.');
        return;
      }
      case 'trust': {
        const peer = this.peerOf(action.id);
        if (!peer?.member) return;
        peer.member.trusted = action.on;
        this.publishMembers();
        return;
      }
      case 'approve_suggestion':
      case 'decline_suggestion': {
        const s = this.suggestions.get(action.id);
        if (!s) return;
        this.suggestions.delete(s.id);
        this.emit({ t: 'suggestion_gone', id: s.id });
        if (action.t === 'approve_suggestion') {
          this.runPrompt({ id: s.authorId, name: s.name, colour: s.colour }, s.text);
        } else {
          this.notice(`The host passed on a suggestion from ${s.name}`);
        }
        return;
      }
      case 'permission':
        this.answer(action.id, action.allow);
        return;
      case 'budget':
        if (this.tier === 'free') return;
        this.spend.budget = action.amount;
        this.budgetWarned = 0;
        this.publishSpend();
        this.checkBudget();
        return;
      case 'share_spend':
        this.spend.shared = action.on;
        this.publishSpend();
        return;
      case 'interrupt':
        this.driver?.interrupt();
        return;
      case 'end':
        this.end('The host ended the room.');
        return;
    }
  }

  end(note: string): void {
    if (this.ended) return;
    this.ended = true;
    for (const id of [...this.asks.keys()]) this.answer(id, false);
    for (const peer of [...this.peers.values()]) {
      clearTimeout(peer.timer);
      peer.link.send({ t: 'phase', phase: 'ended', note });
      peer.link.close();
    }
    this.peers.clear();
    this.suggestions.clear();
    this.view.apply({ t: 'phase', phase: 'ended', note });
    this.driver?.close();
  }

  // -------------------------------------------------------------------------------------------
  // Claude side. Called by the session driver.
  // -------------------------------------------------------------------------------------------

  /**
   * Claude wants to use a tool. Resolves only when the host answers. There is no path from a
   * guest message to this promise.
   */
  requestPermission(req: PermissionRequest): Promise<boolean> {
    if (this.ended) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const id = req.toolUseId || randomUUID();
      const summary = summarise(req.tool, req.input);
      this.asks.set(id, resolve);
      req.signal?.addEventListener('abort', () => this.answer(id, false), { once: true });
      this.upsertTool(id, req.tool, summary, 'waiting');
      const ask: PermissionAsk = {
        id,
        tool: req.tool,
        title: req.title || `Claude wants to use ${req.tool}`,
        detail: clip(detail(req.tool, req.input), 6000),
        promptBy: this.promptBy,
      };
      this.view.apply({ t: 'permissions', permissions: [...this.view.state.permissions, ask] });
    });
  }

  private answer(id: string, allow: boolean): void {
    const resolve = this.asks.get(id);
    if (!resolve) return;
    this.asks.delete(id);
    this.view.apply({
      t: 'permissions',
      permissions: this.view.state.permissions.filter((p) => p.id !== id),
    });
    this.patchTool(id, allow ? 'running' : 'denied');
    resolve(allow);
  }

  assistantStart(id: string): void {
    this.streams.set(id, { full: '', sent: '' });
    this.emit({ t: 'item', item: { kind: 'assistant', id, text: '', done: false, reactions: {} } });
  }

  assistantDelta(id: string, text: string): void {
    const stream = this.streams.get(id);
    if (!stream || !text) return;
    stream.full += text;
    this.view.apply({ t: 'delta', id, text });
    const safe = redactStream(stream.full);
    if (safe === stream.sent) return;
    if (safe.startsWith(stream.sent)) {
      this.toGuests({ t: 'delta', id, text: safe.slice(stream.sent.length) });
    } else {
      this.toGuests({ t: 'item', item: this.guestAssistant(id, safe, false) });
    }
    stream.sent = safe;
  }

  assistantDone(id: string, fullText?: string): void {
    const stream = this.streams.get(id);
    if (!stream) return;
    this.streams.delete(id);
    const full = fullText ?? stream.full;
    const mine = this.view.state.items.find((x) => x.id === id);
    const reactions = mine?.kind === 'assistant' ? mine.reactions : {};
    this.view.apply({
      t: 'item',
      item: { kind: 'assistant', id, text: full, done: true, reactions },
    });
    this.toGuests({ t: 'item', item: this.guestAssistant(id, redact(full), true) });
  }

  private guestAssistant(id: string, text: string, done: boolean): Item {
    const theirs = this.guestView.state.items.find((x) => x.id === id);
    const reactions = theirs?.kind === 'assistant' ? theirs.reactions : {};
    return { kind: 'assistant', id, text, done, reactions };
  }

  toolStart(id: string, name: string, input: Record<string, unknown>): void {
    const existing = this.view.state.items.find((x) => x.id === id);
    const status = existing?.kind === 'tool' ? existing.status : 'running';
    this.upsertTool(id, name, summarise(name, input), status);
  }

  toolResult(id: string, text: string, isError: boolean): void {
    const mine = this.view.state.items.find((x) => x.id === id);
    if (!mine || mine.kind !== 'tool') return;
    const status = mine.status === 'denied' ? 'denied' : isError ? 'error' : 'done';
    this.view.apply({ t: 'item', item: { ...mine, status, result: clip(text, 4000) } });
    const theirs = this.guestView.state.items.find((x) => x.id === id);
    if (theirs?.kind !== 'tool') return;
    const result = this.sensitiveTools.has(id) ? HIDDEN_RESULT : redact(clip(text, 1500));
    this.toGuests({ t: 'item', item: { ...theirs, status, result } });
  }

  turnDone(usage?: TurnUsage): void {
    for (const id of [...this.streams.keys()]) this.assistantDone(id);
    const turn = this.turns.shift();
    if (usage && !this.ended) this.recordSpend(usage, turn);
    this.emit({ t: 'busy', busy: false });
  }

  notice(text: string): void {
    if (this.ended) return;
    const id = randomUUID();
    this.emit(
      { t: 'item', item: { kind: 'notice', id, text } },
      { t: 'item', item: { kind: 'notice', id, text: redact(text) } },
    );
  }

  // -------------------------------------------------------------------------------------------
  // Shared plumbing
  // -------------------------------------------------------------------------------------------

  private recordSpend(
    usage: TurnUsage,
    turn?: { itemId: string; author: Pick<Member, 'id' | 'name' | 'colour'> },
  ): void {
    const cost = Math.max(0, usage.costUsd);
    this.spend.total += cost;
    this.spend.inputTokens += Math.max(0, usage.inputTokens);
    this.spend.outputTokens += Math.max(0, usage.outputTokens);
    if (turn) {
      this.spend.prompts[turn.itemId] = (this.spend.prompts[turn.itemId] ?? 0) + cost;
      let person = this.spend.people.find((p) => p.id === turn.author.id);
      if (!person) {
        person = { ...turn.author, cost: 0, prompts: 0 };
        this.spend.people.push(person);
      }
      person.cost += cost;
      person.prompts += 1;
    }
    this.publishSpend();
    this.checkBudget();
  }

  /** The host always sees the figures. Guests see them only if the host shares them. */
  private publishSpend(): void {
    const spend = this.spendFor();
    this.view.apply({ t: 'spend', spend });
    if (spend.shared) this.toGuests({ t: 'spend', spend: { ...spend, budget: null } });
    else if (this.guestView.state.spend) this.toGuests({ t: 'spend', spend: null });
  }

  /** Without a licence the total and token counts still show. The breakdown and budget do not. */
  private spendFor(): Spend {
    const spend = structuredClone(this.spend);
    if (this.tier !== 'free') return spend;
    return { ...spend, people: [], prompts: {}, budget: null, locked: true };
  }

  /**
   * The nudge, in the style of software that asks nicely and never locks the door. Only the host
   * sees it, it blocks nothing, and it only changes with the size of the room.
   */
  private publishPlan(people: number): void {
    const fits = TIER_PEOPLE[this.tier];
    let reminder: string | null = null;
    let offer: 'couch' | 'big' | null = null;
    if (this.tier === 'free') {
      offer = people > TIER_PEOPLE.couch ? 'big' : 'couch';
      reminder =
        people > TIER_PEOPLE.couch
          ? `${people} of you on the couch. Big Couch is made for rooms this size: $15, once.`
          : 'Couch is free to try. If you keep using it, a licence is $5, once.';
    } else if (people > fits) {
      offer = 'big';
      reminder = `Your licence is for rooms of ${fits}. Big Couch covers up to ${TIER_PEOPLE.big}: $15, once.`;
    }
    if (reminder === this.reminder) return;
    this.reminder = reminder;
    this.view.apply({ t: 'plan', plan: { tier: this.tier, reminder, offer } });
  }

  /** Warns the host, and only the host. It never stops a prompt. */
  private checkBudget(): void {
    const { budget, total } = this.spend;
    if (!budget) return;
    const level = total >= budget ? 2 : total >= budget * 0.8 ? 1 : 0;
    if (level <= this.budgetWarned) return;
    this.budgetWarned = level;
    const text =
      level === 2
        ? `This session has passed your budget of $${budget.toFixed(2)}.`
        : `This session has used 80% of your $${budget.toFixed(2)} budget.`;
    this.view.apply({ t: 'item', item: { kind: 'notice', id: randomUUID(), text } });
  }

  private runPrompt(author: Pick<Member, 'id' | 'name' | 'colour'>, text: string): void {
    const item = {
      kind: 'prompt' as const,
      id: randomUUID(),
      authorId: author.id,
      name: author.name,
      colour: author.colour,
      text,
    };
    this.promptBy = author.name;
    this.turns.push({ itemId: item.id, author });
    this.emit({ t: 'item', item }, { t: 'item', item: { ...item, text: redact(text) } });
    this.emit({ t: 'busy', busy: true });
    this.driver?.send(text);
  }

  private chat(author: Member, text: string): void {
    const message = {
      id: randomUUID(),
      authorId: author.id,
      name: author.name,
      colour: author.colour,
      text,
      ts: Date.now(),
    };
    this.emit({ t: 'chat', message }, { t: 'chat', message: { ...message, text: redact(text) } });
  }

  private react(member: Member, itemId: string, emoji: string): void {
    const item = this.view.state.items.find((x) => x.id === itemId);
    if (!item || item.kind !== 'assistant') return;
    const on = !(item.reactions[emoji] ?? []).includes(member.id);
    this.emit({ t: 'reaction', itemId, emoji, by: member.id, on });
  }

  private upsertTool(id: string, name: string, summary: string, status: ToolStatus): void {
    if (touchesSensitiveFile(summary)) this.sensitiveTools.add(id);
    const item = { kind: 'tool' as const, id, name, summary: clip(summary, 600), status };
    this.emit(
      { t: 'item', item },
      { t: 'item', item: { ...item, summary: redact(clip(summary, 300)) } },
    );
  }

  private patchTool(id: string, status: 'running' | 'denied'): void {
    for (const store of [this.view, this.guestView]) {
      const item = store.state.items.find((x) => x.id === id);
      if (item?.kind !== 'tool') continue;
      const ev: ServerEvent = { t: 'item', item: { ...item, status } };
      if (store === this.view) this.view.apply(ev);
      else this.toGuests(ev);
    }
  }

  /** Sends to the host's screen and to every guest. `forGuests` is the redacted version. */
  private emit(ev: ServerEvent, forGuests: ServerEvent = ev): void {
    this.view.apply(ev);
    this.toGuests(forGuests);
  }

  private toGuests(ev: ServerEvent): void {
    if (HOST_ONLY_EVENTS.has(ev.t)) throw new Error(`refusing to send ${ev.t} to guests`);
    this.guestView.apply(ev);
    for (const peer of this.peers.values()) {
      if (peer.stage === 'member') peer.link.send(ev);
    }
  }

  private publishMembers(): void {
    const members = [this.hostMember];
    for (const peer of this.peers.values()) if (peer.member) members.push(peer.member);
    this.emit({ t: 'members', members: members.map((m) => ({ ...m })) });
    this.publishPlan(members.length);
  }

  private publishLobby(): void {
    const lobby: LobbyEntry[] = [];
    for (const peer of this.peers.values()) {
      if (peer.stage === 'lobby') {
        lobby.push({ id: peer.link.id, name: peer.name, safetyWords: peer.link.safetyWords });
      }
    }
    this.view.apply({ t: 'lobby', lobby });
  }

  private peerOf(memberId: string): Peer | undefined {
    for (const peer of this.peers.values()) if (peer.member?.id === memberId) return peer;
    return undefined;
  }

  private count(stage: Peer['stage']): number {
    let n = 0;
    for (const peer of this.peers.values()) if (peer.stage === stage) n++;
    return n;
  }

  private uniqueName(name: string): string {
    const taken = new Set([this.hostMember.name.toLowerCase()]);
    for (const peer of this.peers.values()) if (peer.name) taken.add(peer.name.toLowerCase());
    if (!taken.has(name.toLowerCase())) return name;
    for (let n = 2; ; n++) {
      const candidate = `${name} ${n}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }

  private freeColour(): string {
    const used = new Set([this.hostMember.colour]);
    for (const peer of this.peers.values()) if (peer.member) used.add(peer.member.colour);
    return COLOURS.find((c) => !used.has(c)) ?? COLOURS[COLOURS.length - 1];
  }
}

function cleanName(name: string): string {
  return name
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 24);
}

function clip(text: string, max: number): string {
  return text.length > max
    ? `${text.slice(0, max)}\n… (${text.length - max} more characters)`
    : text;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** One line saying what a tool call does. */
export function summarise(tool: string, input: Record<string, unknown>): string {
  switch (tool) {
    case 'Bash':
    case 'PowerShell':
      return str(input.command);
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
    case 'NotebookEdit':
      return str(input.file_path) || str(input.notebook_path);
    case 'Glob':
    case 'Grep':
      return [str(input.pattern), str(input.path)].filter(Boolean).join('  in  ');
    case 'WebFetch':
      return str(input.url);
    case 'WebSearch':
      return str(input.query);
    case 'Agent':
    case 'Task':
      return str(input.description);
    default: {
      const json = JSON.stringify(input);
      return json === '{}' ? '' : json;
    }
  }
}

/** The full picture for the host's approval card. */
function detail(tool: string, input: Record<string, unknown>): string {
  if (tool === 'Bash' || tool === 'PowerShell') return str(input.command);
  if (tool === 'Write') return `${str(input.file_path)}\n\n${str(input.content)}`;
  if (tool === 'Edit') {
    return `${str(input.file_path)}\n\n- ${str(input.old_string)}\n\n+ ${str(input.new_string)}`;
  }
  return JSON.stringify(input, null, 2);
}
