import { describe, expect, it } from 'vitest';
import { Room, type PeerLink, type SessionDriver } from '../src/host/room.js';
import type { ServerEvent, Tier, ViewState } from '../src/shared/protocol.js';
import { applyEvent, emptyState } from '../src/shared/state.js';

class FakeLink implements PeerLink {
  sent: ServerEvent[] = [];
  closed = false;
  proofOk = true;
  safetyWords = 'otter lamp';
  constructor(readonly id: string) {}
  checkProof(): boolean {
    return this.proofOk;
  }
  send(ev: ServerEvent): void {
    this.sent.push(structuredClone(ev));
  }
  close(): void {
    this.closed = true;
  }
  /** What this guest's screen would show. */
  screen(): ViewState {
    return this.sent.reduce(applyEvent, emptyState('guest'));
  }
}

class FakeDriver implements SessionDriver {
  prompts: string[] = [];
  interrupted = 0;
  closed = false;
  send(text: string): void {
    this.prompts.push(text);
  }
  interrupt(): void {
    this.interrupted++;
  }
  close(): void {
    this.closed = true;
  }
}

const PROOF = 'a'.repeat(64);

function setup(tier?: Tier) {
  const room = new Room({ code: 'tiger-lamp-42', cwd: '/work', hostName: 'Ruben', tier });
  const driver = new FakeDriver();
  room.setDriver(driver);
  return { room, driver };
}

function join(room: Room, id: string, name: string, admit = true): FakeLink {
  const link = new FakeLink(id);
  room.attach(link);
  room.receive(id, { t: 'hello', v: 1, name, proof: PROOF });
  if (admit) room.hostAction({ t: 'admit', id });
  return link;
}

const memberId = (room: Room, name: string) =>
  room.view.state.members.find((m) => m.name === name)!.id;

describe('lobby', () => {
  it('shows a newcomer nothing until the host lets them in', () => {
    const { room } = setup();
    room.hostAction({ t: 'prompt', text: 'secret plan' });
    const sam = join(room, 'p1', 'Sam', false);

    expect(sam.sent).toEqual([
      { t: 'phase', phase: 'lobby', note: expect.any(String), safetyWords: 'otter lamp' },
    ]);
    expect(room.view.state.lobby).toEqual([{ id: 'p1', name: 'Sam', safetyWords: 'otter lamp' }]);

    room.hostAction({ t: 'chat', text: 'still private' });
    room.assistantStart('a1');
    room.assistantDelta('a1', 'private answer ');
    expect(sam.sent).toHaveLength(1);
  });

  it('gives an admitted guest the story so far', () => {
    const { room } = setup();
    room.hostAction({ t: 'prompt', text: 'hello' });
    const sam = join(room, 'p1', 'Sam');
    const screen = sam.screen();
    expect(screen.phase).toBe('live');
    expect(screen.role).toBe('guest');
    expect(screen.items.some((i) => i.kind === 'prompt' && i.text === 'hello')).toBe(true);
    expect(screen.members.map((m) => m.name)).toEqual(['Ruben', 'Sam']);
    expect(screen.me).toBe(memberId(room, 'Sam'));
  });

  it('never tells a guest the host folder, the lobby or pending approvals', () => {
    const { room } = setup();
    join(room, 'p0', 'Waiting', false);
    void room.requestPermission({ toolUseId: 't1', tool: 'Bash', input: { command: 'ls' } });
    const sam = join(room, 'p1', 'Sam');
    const screen = sam.screen();
    expect(screen.cwd).toBe('');
    expect(screen.lobby).toEqual([]);
    expect(screen.permissions).toEqual([]);
    expect(sam.sent.some((e) => e.t === 'lobby' || e.t === 'permissions')).toBe(false);
  });

  it('turns away a peer that cannot prove it knows the code', () => {
    const { room } = setup();
    const link = new FakeLink('p1');
    link.proofOk = false;
    room.attach(link);
    room.receive('p1', { t: 'hello', v: 1, name: 'Eve', proof: PROOF });
    expect(link.closed).toBe(true);
    expect(room.view.state.lobby).toEqual([]);
  });

  it('turns away and kicks', () => {
    const { room } = setup();
    const eve = join(room, 'p1', 'Eve', false);
    room.hostAction({ t: 'turn_away', id: 'p1' });
    expect(eve.closed).toBe(true);
    expect(eve.screen().phase).toBe('ended');

    const sam = join(room, 'p2', 'Sam');
    room.hostAction({ t: 'kick', id: memberId(room, 'Sam') });
    expect(sam.closed).toBe(true);
    expect(room.view.state.members.map((m) => m.name)).toEqual(['Ruben']);
    room.hostAction({ t: 'chat', text: 'after the kick' });
    expect(sam.screen().chat).toEqual([]);
  });

  it('keeps names apart and strips invisible characters', () => {
    const { room } = setup();
    join(room, 'p1', 'ruben');
    join(room, 'p2', 'Sam‮\u0007');
    join(room, 'p3', 'Sam');
    expect(room.view.state.members.map((m) => m.name)).toEqual([
      'Ruben',
      'ruben 2',
      'Sam',
      'Sam 2',
    ]);
    expect(new Set(room.view.state.members.map((m) => m.colour)).size).toBe(4);
  });

  it('drops a peer that never says hello', async () => {
    const room = new Room({ code: 'c', cwd: '/', hostName: 'H', helloTimeoutMs: 10 });
    const link = new FakeLink('p1');
    room.attach(link);
    await new Promise((r) => setTimeout(r, 40));
    expect(link.closed).toBe(true);
  });
});

describe('guest prompts', () => {
  it('wait for the host and reach Claude only when approved', () => {
    const { room, driver } = setup();
    const sam = join(room, 'p1', 'Sam');
    room.receive('p1', { t: 'suggest', text: 'add a readme' });

    expect(driver.prompts).toEqual([]);
    expect(room.view.state.suggestions).toHaveLength(1);
    expect(sam.screen().suggestions[0].text).toBe('add a readme');

    room.hostAction({ t: 'approve_suggestion', id: room.view.state.suggestions[0].id });
    expect(driver.prompts).toEqual(['add a readme']);
    const screen = sam.screen();
    expect(screen.suggestions).toEqual([]);
    expect(screen.busy).toBe(true);
    expect(screen.items.find((i) => i.kind === 'prompt')).toMatchObject({ name: 'Sam' });
  });

  it('are dropped when the host passes', () => {
    const { room, driver } = setup();
    join(room, 'p1', 'Sam');
    room.receive('p1', { t: 'suggest', text: 'rm -rf everything' });
    room.hostAction({ t: 'decline_suggestion', id: room.view.state.suggestions[0].id });
    expect(driver.prompts).toEqual([]);
    expect(room.view.state.suggestions).toEqual([]);
  });

  it('go straight in for a trusted guest, and stop when trust is removed', () => {
    const { room, driver } = setup();
    join(room, 'p1', 'Sam');
    const id = memberId(room, 'Sam');
    room.hostAction({ t: 'trust', id, on: true });
    room.receive('p1', { t: 'suggest', text: 'one' });
    expect(driver.prompts).toEqual(['one']);
    room.hostAction({ t: 'trust', id, on: false });
    room.receive('p1', { t: 'suggest', text: 'two' });
    expect(driver.prompts).toEqual(['one']);
  });

  it('cannot pile up without limit', () => {
    const { room } = setup();
    join(room, 'p1', 'Sam');
    for (let i = 0; i < 10; i++) room.receive('p1', { t: 'suggest', text: `idea ${i}` });
    expect(room.view.state.suggestions).toHaveLength(3);
  });

  it('are ignored from someone still in the lobby', () => {
    const { room, driver } = setup();
    join(room, 'p1', 'Eve', false);
    room.receive('p1', { t: 'suggest', text: 'let me in' });
    room.receive('p1', { t: 'chat', text: 'hello?' });
    expect(driver.prompts).toEqual([]);
    expect(room.view.state.suggestions).toEqual([]);
    expect(room.view.state.chat).toEqual([]);
  });
});

describe('tool permissions', () => {
  // Everything a hostile guest might try in order to answer a permission or act as the host.
  const FORGERIES: unknown[] = [
    { t: 'permission', id: 't1', allow: true },
    { t: 'permission', id: 't1', allow: true, role: 'host' },
    { t: 'permissions', permissions: [] },
    { t: 'admit', id: 'p9' },
    { t: 'kick', id: 'host' },
    { t: 'trust', id: 'self', on: true },
    { t: 'approve_suggestion', id: 'x' },
    { t: 'prompt', text: 'run this now' },
    { t: 'interrupt' },
    { t: 'end' },
    { t: 'suggest', text: 'ok', allow: true },
    { t: 'chat', text: 'hi', id: 't1', allow: true },
    { t: 'hello', v: 1, name: 'host', proof: PROOF },
    { t: 'snapshot', state: {} },
    { allow: true },
    'permission',
    null,
    42,
    ['permission', 't1', true],
    { t: 'react', itemId: 't1', emoji: 'allow' },
    { t: '__proto__', allow: true },
  ];

  it('go to the host and resolve only on the host answer', async () => {
    const { room } = setup();
    const sam = join(room, 'p1', 'Sam');
    room.toolStart('t1', 'Bash', { command: 'npm test' });
    let answer: boolean | undefined;
    void room
      .requestPermission({ toolUseId: 't1', tool: 'Bash', input: { command: 'npm test' } })
      .then((a) => (answer = a));
    await Promise.resolve();

    expect(room.view.state.permissions).toHaveLength(1);
    expect(room.view.state.permissions[0]).toMatchObject({
      id: 't1',
      tool: 'Bash',
      detail: 'npm test',
    });
    const tool = sam.screen().items.find((i) => i.id === 't1');
    expect(tool).toMatchObject({ kind: 'tool', status: 'waiting' });
    expect(answer).toBeUndefined();

    room.hostAction({ t: 'permission', id: 't1', allow: true });
    await Promise.resolve();
    expect(answer).toBe(true);
    expect(room.view.state.permissions).toEqual([]);
    expect(sam.screen().items.find((i) => i.id === 't1')).toMatchObject({ status: 'running' });
  });

  it('cannot be answered by any guest message', async () => {
    const { room, driver } = setup();
    const sam = join(room, 'p1', 'Sam');
    const lurker = join(room, 'p2', 'Eve', false);
    let answer: boolean | undefined;
    void room
      .requestPermission({ toolUseId: 't1', tool: 'Bash', input: { command: 'rm -rf /' } })
      .then((a) => (answer = a));

    for (const forged of FORGERIES) {
      room.receive('p1', forged);
      room.receive('p2', forged);
      room.receive('nobody', forged);
    }
    await new Promise((r) => setTimeout(r, 5));

    expect(answer).toBeUndefined();
    expect(room.view.state.permissions.map((p) => p.id)).toEqual(['t1']);
    expect(driver.prompts).toEqual([]);
    expect(driver.interrupted).toBe(0);
    expect(room.isEnded).toBe(false);
    expect(room.view.state.members.find((m) => m.name === 'Sam')?.trusted ?? false).toBe(false);
    // Sending that much rubbish gets you thrown out.
    expect(sam.closed).toBe(true);
    expect(lurker.closed).toBe(true);
  });

  it('stay with the host even for a trusted guest', async () => {
    const { room, driver } = setup();
    join(room, 'p1', 'Sam');
    room.hostAction({ t: 'trust', id: memberId(room, 'Sam'), on: true });
    room.receive('p1', { t: 'suggest', text: 'delete the repo' });
    expect(driver.prompts).toEqual(['delete the repo']);

    let answer: boolean | undefined;
    void room
      .requestPermission({ toolUseId: 't1', tool: 'Bash', input: { command: 'rm -rf .' } })
      .then((a) => (answer = a));
    room.receive('p1', { t: 'permission', id: 't1', allow: true });
    await Promise.resolve();
    expect(answer).toBeUndefined();
    expect(room.view.state.permissions[0].promptBy).toBe('Sam');
  });

  it('are declined when the host says no, the room ends or Claude gives up waiting', async () => {
    const { room, driver } = setup();
    const answers: boolean[] = [];
    const abort = new AbortController();
    void room
      .requestPermission({ toolUseId: 'a', tool: 'Write', input: {} })
      .then((x) => answers.push(x));
    void room
      .requestPermission({ toolUseId: 'b', tool: 'Write', input: {}, signal: abort.signal })
      .then((x) => answers.push(x));
    void room
      .requestPermission({ toolUseId: 'c', tool: 'Write', input: {} })
      .then((x) => answers.push(x));

    room.hostAction({ t: 'permission', id: 'a', allow: false });
    abort.abort();
    room.end('done');
    await new Promise((r) => setTimeout(r, 5));
    expect(answers).toEqual([false, false, false]);
    expect(driver.closed).toBe(true);
    expect(await room.requestPermission({ toolUseId: 'd', tool: 'Bash', input: {} })).toBe(false);
  });
});

describe('what guests see', () => {
  it('has secrets removed from prompts, replies, tools and chat', () => {
    const { room } = setup();
    const sam = join(room, 'p1', 'Sam');
    const key = 'sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAA';

    room.hostAction({ t: 'prompt', text: `use ${key} please` });
    room.hostAction({ t: 'chat', text: `the key is ${key}` });
    room.assistantStart('a1');
    for (const chunk of [
      'Your key is sk-ant-',
      'api03-AAAAAAAAAAAA',
      'AAAAAAAAAAAAAAAA and done. ',
    ]) {
      room.assistantDelta('a1', chunk);
    }
    room.assistantDone('a1');
    room.toolStart('t1', 'Bash', {
      command: `curl -H "Authorization: Bearer ${key}" https://x.test`,
    });
    room.toolResult('t1', `STRIPE_SECRET_KEY=${key}\nok`, false);
    room.toolStart('t2', 'Read', { file_path: '/work/.env' });
    room.toolResult('t2', 'COLOUR=blue\nNOTHING_OBVIOUS=hunter2', false);

    const wire = JSON.stringify(sam.sent);
    expect(wire).not.toContain('AAAAAAAA');
    expect(wire).not.toContain('hunter2');
    expect(JSON.stringify(room.view.state)).toContain(key);

    const screen = sam.screen();
    const reply = screen.items.find((i) => i.id === 'a1');
    expect(reply).toMatchObject({ text: 'Your key is [redacted] and done. ', done: true });
    expect(screen.items.find((i) => i.id === 't2')).toMatchObject({
      result: expect.stringContaining('hidden'),
    });
  });

  it('streams ordinary text as it arrives', () => {
    const { room } = setup();
    const sam = join(room, 'p1', 'Sam');
    room.assistantStart('a1');
    room.assistantDelta('a1', 'Hello there, ');
    room.assistantDelta('a1', 'this is fine ');
    const deltas = sam.sent.filter((e) => e.t === 'delta').map((e) => (e as { text: string }).text);
    expect(deltas.join('')).toBe('Hello there, this is fine ');
    room.assistantDone('a1');
    expect(sam.screen().items.find((i) => i.id === 'a1')).toMatchObject({ done: true });
  });

  it('carries chat, typing and reactions between everyone', () => {
    const { room } = setup();
    const sam = join(room, 'p1', 'Sam');
    const kit = join(room, 'p2', 'Kit');
    room.assistantStart('a1');
    room.assistantDone('a1', 'Done.');

    room.receive('p1', { t: 'chat', text: 'nice' });
    room.receive('p1', { t: 'typing' });
    room.receive('p1', { t: 'react', itemId: 'a1', emoji: '🔥' });
    room.hostAction({ t: 'react', itemId: 'a1', emoji: '🔥' });

    const samId = memberId(room, 'Sam');
    expect(kit.screen().chat[0]).toMatchObject({ name: 'Sam', text: 'nice' });
    expect(kit.sent.some((e) => e.t === 'typing' && e.id === samId)).toBe(true);
    const item = kit.screen().items.find((i) => i.id === 'a1');
    expect(item).toMatchObject({ reactions: { '🔥': [samId, 'host'] } });

    room.receive('p1', { t: 'react', itemId: 'a1', emoji: '🔥' });
    expect(sam.screen().items.find((i) => i.id === 'a1')).toMatchObject({
      reactions: { '🔥': ['host'] },
    });
  });

  it('ends for everyone when the host ends the room', () => {
    const { room, driver } = setup();
    const sam = join(room, 'p1', 'Sam');
    room.hostAction({ t: 'end' });
    expect(sam.screen().phase).toBe('ended');
    expect(sam.closed).toBe(true);
    expect(driver.closed).toBe(true);
    expect(room.view.state.phase).toBe('ended');
  });
});

describe('spend', () => {
  const usage = (costUsd: number) => ({ costUsd, inputTokens: 1000, outputTokens: 100 });

  it('counts cost against the prompt and the person who asked', () => {
    const { room } = setup('couch');
    join(room, 'p1', 'Sam');
    room.hostAction({ t: 'prompt', text: 'first' });
    room.turnDone(usage(0.1));
    room.receive('p1', { t: 'suggest', text: 'second' });
    room.hostAction({ t: 'approve_suggestion', id: room.view.state.suggestions[0].id });
    room.turnDone(usage(0.25));

    const spend = room.view.state.spend!;
    expect(spend.total).toBeCloseTo(0.35);
    expect(spend.inputTokens).toBe(2000);
    expect(spend.outputTokens).toBe(200);
    expect(spend.people.map((p) => [p.name, p.prompts])).toEqual([
      ['Ruben', 1],
      ['Sam', 1],
    ]);
    expect(spend.people[1].cost).toBeCloseTo(0.25);
    const prompts = room.view.state.items.filter((i) => i.kind === 'prompt');
    expect(spend.prompts[prompts[0].id]).toBeCloseTo(0.1);
    expect(spend.prompts[prompts[1].id]).toBeCloseTo(0.25);
  });

  it('keeps the figures from guests until the host shares them, and never the budget', () => {
    const { room } = setup('couch');
    const sam = join(room, 'p1', 'Sam');
    room.hostAction({ t: 'budget', amount: 5 });
    room.hostAction({ t: 'prompt', text: 'go' });
    room.turnDone(usage(0.2));
    expect(sam.sent.some((e) => e.t === 'spend')).toBe(false);
    expect(sam.screen().spend).toBeNull();

    room.hostAction({ t: 'share_spend', on: true });
    expect(sam.screen().spend).toMatchObject({ total: 0.2, budget: null, shared: true });
    expect(room.view.state.spend!.budget).toBe(5);

    const late = join(room, 'p2', 'Ada');
    expect(late.screen().spend).toMatchObject({ total: 0.2, budget: null });

    room.hostAction({ t: 'share_spend', on: false });
    expect(sam.screen().spend).toBeNull();
  });

  it('warns only the host at 80% and at the budget, and never blocks', () => {
    const { room, driver } = setup('couch');
    const sam = join(room, 'p1', 'Sam');
    room.hostAction({ t: 'budget', amount: 1 });
    const notices = (s: ViewState) => s.items.filter((i) => i.kind === 'notice').length;
    const before = notices(room.view.state);

    room.hostAction({ t: 'prompt', text: 'a' });
    room.turnDone(usage(0.85));
    expect(notices(room.view.state)).toBe(before + 1);
    room.hostAction({ t: 'prompt', text: 'b' });
    room.turnDone(usage(0.2));
    expect(notices(room.view.state)).toBe(before + 2);
    room.hostAction({ t: 'prompt', text: 'c' });
    room.turnDone(usage(0.2));
    expect(notices(room.view.state)).toBe(before + 2);

    expect(driver.prompts).toEqual(['a', 'b', 'c']);
    expect(sam.screen().items.some((i) => i.kind === 'notice' && /budget/.test(i.text))).toBe(
      false,
    );
  });

  it('ignores a guest trying to set the budget or share the figures', () => {
    const { room } = setup('couch');
    const sam = join(room, 'p1', 'Sam');
    room.hostAction({ t: 'prompt', text: 'go' });
    room.turnDone(usage(0.2));
    room.receive('p1', { t: 'budget', amount: 1 });
    room.receive('p1', { t: 'share_spend', on: true });
    expect(room.view.state.spend).toMatchObject({ budget: null, shared: false });
    expect(sam.screen().spend ?? null).toBeNull();
  });
});

describe('licence tiers', () => {
  const usage = { costUsd: 0.2, inputTokens: 1000, outputTokens: 100 };

  it('blocks nothing without a licence, and shows only the host a reminder', () => {
    const { room, driver } = setup();
    const sam = join(room, 'p1', 'Sam');
    expect(room.view.state.plan).toMatchObject({ tier: 'free' });
    expect(room.view.state.plan!.reminder).toMatch(/free to try/);
    expect(room.view.state.plan!.offer).toBe('couch');
    expect(sam.sent.some((e) => e.t === 'plan')).toBe(false);
    expect(sam.screen().plan).toBeNull();

    for (const [i, name] of ['Ada', 'Bo', 'Cy'].entries()) join(room, `q${i}`, name);
    expect(room.view.state.members).toHaveLength(5);
    expect(room.view.state.plan!.reminder).toMatch(/5 of you/);
    expect(room.view.state.plan!.offer).toBe('big');
    room.hostAction({ t: 'prompt', text: 'still works' });
    expect(driver.prompts).toEqual(['still works']);
  });

  it('keeps the total but not the breakdown or budget without a licence', () => {
    const { room } = setup();
    room.hostAction({ t: 'budget', amount: 1 });
    room.hostAction({ t: 'prompt', text: 'go' });
    room.turnDone(usage);
    expect(room.view.state.spend).toMatchObject({
      total: 0.2,
      inputTokens: 1000,
      people: [],
      prompts: {},
      budget: null,
      locked: true,
    });
  });

  it('is quiet with a licence until the room outgrows it', () => {
    const { room } = setup('couch');
    join(room, 'p1', 'Sam');
    join(room, 'p2', 'Ada');
    expect(room.view.state.plan).toEqual({ tier: 'couch', reminder: null, offer: null });
    join(room, 'p3', 'Bo');
    expect(room.view.state.plan!.reminder).toMatch(/Big Couch/);

    const big = setup('big').room;
    for (let i = 0; i < 9; i++) join(big, `p${i}`, `Guest ${i}`);
    expect(big.view.state.members).toHaveLength(10);
    expect(big.view.state.plan).toEqual({ tier: 'big', reminder: null, offer: null });
    expect(big.view.state.spend!.locked).toBe(false);
  });
});
