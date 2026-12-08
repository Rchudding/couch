// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import { BUY_URLS, REACTIONS } from '../shared/constants.js';
import type { Item, Member, ServerEvent, ViewState } from '../shared/protocol.js';
import { applyEvent, emptyState } from '../shared/state.js';

// ---------- tiny DOM helper ----------

type Child = Node | string | null | undefined | false;
type Props = Record<string, string | boolean | ((e: Event) => void) | undefined>;

function h(tag: string, props: Props = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (typeof value === 'function') el.addEventListener(key.slice(2), value);
    else if (key === 'class') el.className = String(value);
    else if (key === 'colour') el.style.color = String(value);
    else if (key === 'fill') el.style.background = String(value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children) if (child) el.append(child);
  return el;
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

// ---------- connection to the local process ----------

const fromHash = location.hash.slice(1);
if (fromHash) {
  sessionStorage.setItem('couch-token', fromHash);
  history.replaceState(null, '', location.pathname);
}
const token = sessionStorage.getItem('couch-token') ?? '';

let state: ViewState = emptyState('guest');
let linked = false;
const typingAt = new Map<string, number>();
const dirty = new Set<string>(['all']);
let frame = 0;

function act(action: Record<string, unknown>): void {
  void fetch('/action', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-couch-token': token },
    body: JSON.stringify(action),
  }).catch(() => undefined);
}

function mark(...regions: string[]): void {
  for (const r of regions) dirty.add(r);
  if (!frame) frame = requestAnimationFrame(render);
}

function regionsFor(ev: ServerEvent): string[] {
  switch (ev.t) {
    case 'item':
    case 'delta':
    case 'reaction':
      return ['transcript'];
    case 'chat':
      return ['chat'];
    case 'typing':
    case 'busy':
      return ['status', 'head'];
    case 'members':
      return ['side', 'status', 'composer', 'transcript'];
    case 'lobby':
      return ['side'];
    case 'suggestion':
    case 'suggestion_gone':
    case 'permissions':
      return ['dock'];
    case 'spend':
      return ['side', 'transcript'];
    case 'plan':
      return ['side'];
    default:
      return ['all'];
  }
}

async function listen(): Promise<void> {
  for (;;) {
    try {
      const res = await fetch('/events', { headers: { 'x-couch-token': token } });
      if (res.status === 401) return showLocked();
      if (!res.ok || !res.body) throw new Error('no stream');
      linked = true;
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let nl: number;
        while ((nl = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as ServerEvent;
          if (ev.t === 'typing') typingAt.set(ev.id, Date.now());
          if (ev.t === 'chat') typingAt.delete(ev.message.authorId);
          state = applyEvent(state, ev);
          mark(...regionsFor(ev));
        }
      }
    } catch {
      // fall through to retry
    }
    linked = false;
    mark('all');
    if (state.phase === 'ended') return;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

// ---------- rendering ----------

const me = (): Member | undefined => state.members.find((m) => m.id === state.me);
const isHost = (): boolean => state.role === 'host';
const nameOf = (id: string): string => state.members.find((m) => m.id === id)?.name ?? 'Someone';

function render(): void {
  frame = 0;
  const all = dirty.has('all');
  const want = (r: string) => all || dirty.has(r);
  // Stay at the latest message if the reader was already there, whatever changed size.
  const scroll = $('scroll');
  const pinned = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 90;
  if (want('overlay') || all) renderOverlay();
  if (want('side')) renderSide();
  if (want('head')) renderHead();
  if (want('transcript')) renderTranscript();
  if (want('dock')) renderDock();
  if (want('status')) renderStatus();
  if (want('composer')) renderComposer();
  if (want('chat')) renderChat();
  if (pinned) scroll.scrollTop = scroll.scrollHeight;
  dirty.clear();
}

function couchMark(): Element {
  return document.querySelector('.brand .mark')!.cloneNode(true) as Element;
}

function sheet(title: string, ...body: Child[]): void {
  const overlay = $('overlay');
  overlay.replaceChildren(h('div', { class: 'sheet' }, couchMark(), h('h1', {}, title), ...body));
  overlay.hidden = false;
}

function showLocked(): void {
  sheet(
    'This page is locked',
    h('p', {}, 'Open Couch from the address the couch command printed in your terminal.'),
  );
}

function renderOverlay(): void {
  const overlay = $('overlay');
  if (!token) return showLocked();
  if (state.phase === 'ended') {
    return sheet(
      isHost() ? 'Room closed' : 'You are out of the room',
      h('p', {}, state.note || 'The room has ended.'),
      h('p', {}, 'You can close this tab.'),
    );
  }
  if (!linked) {
    return sheet('Reconnecting', h('p', {}, 'Lost contact with Couch on this computer.'));
  }
  if (state.phase === 'connecting') {
    return sheet(
      'Finding the room',
      h('p', {}, `Looking for ${state.code} on the network. This can take a few seconds.`),
    );
  }
  if (state.phase === 'lobby') {
    return sheet(
      'Waiting for the host',
      h('p', {}, 'The host has to let you in before you can see anything.'),
      h(
        'div',
        { class: 'words' },
        h('span', {}, 'Your safety words'),
        h('b', {}, state.safetyWords),
      ),
      h(
        'p',
        {},
        'The host sees the same two words next to your name. If they differ, do not join.',
      ),
    );
  }
  overlay.hidden = true;
}

function person(m: Member): HTMLElement {
  const tools =
    isHost() && m.role === 'guest'
      ? h(
          'span',
          { class: 'person-tools' },
          h(
            'button',
            {
              class: 'btn small',
              title: m.trusted
                ? 'Go back to approving each of their prompts'
                : 'Send their prompts to Claude without asking you first',
              onclick: () => act({ t: 'trust', id: m.id, on: !m.trusted }),
            },
            m.trusted ? 'Untrust' : 'Trust',
          ),
          h(
            'button',
            { class: 'btn small danger', onclick: () => act({ t: 'kick', id: m.id }) },
            'Remove',
          ),
        )
      : null;
  return h(
    'div',
    { class: 'person' },
    h('span', { class: 'dot', fill: m.colour }),
    h('span', { class: 'person-name' }, m.name + (m.id === state.me ? ' (you)' : '')),
    m.role === 'host' && h('span', { class: 'tag' }, 'host'),
    m.role === 'guest' && m.trusted && h('span', { class: 'tag on hideable' }, 'trusted'),
    tools,
  );
}

function money(n: number): string {
  if (n > 0 && n < 0.01) return '<$0.01';
  return `$${n.toFixed(2)}`;
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function promptCost(itemId: string): Child {
  const cost = state.spend?.prompts[itemId];
  return cost === undefined ? null : h('span', { class: 'cost' }, money(cost));
}

const BUDGETS = [0, 1, 5, 10, 25, 50];

function spendPanel(): Child[] {
  const spend = state.spend;
  if (!spend) return [];
  const over = spend.budget !== null && spend.total >= spend.budget;
  const top = Math.max(...spend.people.map((p) => p.cost), 0.000001);
  const nodes: Child[] = [
    h('div', { class: 'label' }, 'Spend'),
    h(
      'div',
      { class: `spend${over ? ' over' : ''}` },
      h(
        'div',
        { class: 'spend-total' },
        money(spend.total),
        spend.budget !== null && h('span', {}, ` of ${money(spend.budget)}`),
      ),
      h(
        'div',
        { class: 'spend-sub' },
        `${compact(spend.inputTokens)} tokens in · ${compact(spend.outputTokens)} out`,
      ),
      spend.budget !== null &&
        h('div', { class: 'meter' }, meterFill(Math.min(1, spend.total / spend.budget))),
      ...spend.people.map((p) =>
        h(
          'div',
          { class: 'spend-row' },
          h('span', { class: 'dot', fill: p.colour }),
          h('span', { class: 'person-name' }, p.name),
          h('span', { class: 'spend-bar' }, meterFill(p.cost / top, p.colour)),
          h('span', { class: 'spend-amount' }, money(p.cost)),
        ),
      ),
      h(
        'div',
        { class: 'spend-note' },
        'Estimated API value. On a subscription you are not billed this.',
      ),
      spend.locked &&
        isHost() &&
        h(
          'div',
          { class: 'spend-note' },
          'A licence adds the cost of each prompt, who spent what, and a budget warning.',
        ),
    ),
  ];
  if (isHost() && !spend.locked) {
    const select = h('select', { class: 'select', 'aria-label': 'Budget for this session' });
    const options =
      spend.budget && !BUDGETS.includes(spend.budget) ? [...BUDGETS, spend.budget] : BUDGETS;
    for (const b of options) {
      const opt = h('option', { value: String(b) }, b ? `Budget $${b}` : 'No budget');
      if ((spend.budget ?? 0) === b) opt.setAttribute('selected', '');
      select.append(opt);
    }
    select.addEventListener('change', () => {
      const amount = Number((select as HTMLSelectElement).value);
      act({ t: 'budget', amount: amount || null });
    });
    nodes.push(
      h(
        'div',
        { class: 'spend-tools' },
        select,
        h(
          'button',
          {
            class: 'btn small',
            title: spend.shared
              ? 'Guests can see these figures. Click to hide them.'
              : 'Only you can see these figures. Click to show them to the room.',
            onclick: () => act({ t: 'share_spend', on: !spend.shared }),
          },
          spend.shared ? 'Hide it' : 'Show room',
        ),
      ),
    );
  }
  return nodes;
}

const TIER_NAMES = { free: 'Free', couch: 'Couch', big: 'Big Couch' } as const;

function planPanel(): Child[] {
  const plan = state.plan;
  if (!plan) return [];
  return [
    h('div', { class: 'label' }, 'Licence'),
    h(
      'div',
      { class: 'plan' },
      h('div', { class: 'plan-tier' }, TIER_NAMES[plan.tier]),
      plan.reminder && h('div', { class: 'plan-text' }, plan.reminder),
      plan.offer &&
        h(
          'a',
          {
            class: 'btn primary wide plan-buy',
            href: BUY_URLS[plan.offer],
            target: '_blank',
            rel: 'noopener noreferrer',
          },
          plan.offer === 'big' ? 'Get Big Couch · $15' : 'Get Couch · $5',
        ),
      plan.reminder &&
        h(
          'div',
          { class: 'plan-how' },
          'Have a key? Run ',
          h('code', {}, 'couch activate <key>'),
          '. Only you need one, your friends never do.',
        ),
    ),
  ];
}

function meterFill(fraction: number, colour?: string): HTMLElement {
  const fill = h('i', {});
  fill.style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
  if (colour) fill.style.background = colour;
  return fill;
}

function renderSide(): void {
  const body = $('side-body');
  const nodes: Child[] = [];

  const copy = h('button', { class: 'btn small ghost' }, 'Copy');
  copy.addEventListener('click', () => {
    void navigator.clipboard.writeText(`couch join ${state.code}`).then(() => {
      copy.textContent = 'Copied';
      setTimeout(() => (copy.textContent = 'Copy'), 1200);
    });
  });
  nodes.push(
    h(
      'div',
      { class: 'code' },
      h('div', { class: 'code-top' }, h('span', {}, 'Join code'), isHost() && copy),
      h('div', { class: 'code-value' }, state.code),
      isHost()
        ? h(
            'div',
            { class: 'code-hint' },
            'Friends run ',
            h('code', {}, `couch join ${state.code}`),
          )
        : h('div', { class: 'code-hint' }, 'Safety words: ', h('code', {}, state.safetyWords)),
    ),
  );

  if (isHost() && state.lobby.length) {
    nodes.push(h('div', { class: 'label' }, 'Wants to join'));
    for (const entry of state.lobby) {
      nodes.push(
        h(
          'div',
          { class: 'request' },
          h('div', { class: 'request-name' }, entry.name),
          h('div', { class: 'request-words' }, 'Safety words: ', h('b', {}, entry.safetyWords)),
          h(
            'div',
            { class: 'row' },
            h(
              'button',
              { class: 'btn small', onclick: () => act({ t: 'turn_away', id: entry.id }) },
              'Turn away',
            ),
            h(
              'button',
              { class: 'btn small primary', onclick: () => act({ t: 'admit', id: entry.id }) },
              'Let in',
            ),
          ),
        ),
      );
    }
  }

  nodes.push(h('div', { class: 'label' }, `On the couch · ${state.members.length}`));
  for (const m of state.members) nodes.push(person(m));
  nodes.push(...spendPanel());
  nodes.push(...planPanel());
  body.replaceChildren(...(nodes.filter(Boolean) as Node[]));

  $('side-foot').replaceChildren(
    isHost()
      ? h(
          'button',
          {
            class: 'btn wide danger',
            onclick: () => {
              if (confirm('End the room for everyone?')) act({ t: 'end' });
            },
          },
          'End room',
        )
      : h('button', { class: 'btn wide', onclick: () => act({ t: 'leave' }) }, 'Leave room'),
  );
}

function renderHead(): void {
  const host = state.members.find((m) => m.role === 'host');
  const nodes: Child[] = [
    ...(isHost()
      ? [h('strong', {}, 'Your session'), h('span', { class: 'path', title: state.cwd }, state.cwd)]
      : [h('span', {}, 'Watching ', h('strong', {}, `${host?.name ?? 'the host'}'s session`))]),
    h('span', { class: 'spacer' }),
    isHost() && state.busy
      ? h('button', { class: 'btn small', onclick: () => act({ t: 'interrupt' }) }, 'Stop Claude')
      : null,
  ];
  $('stage-head').replaceChildren(...(nodes.filter(Boolean) as Node[]));
}

// A small, safe markdown renderer: text goes in as text nodes, never as HTML.
function inline(target: HTMLElement, text: string): void {
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) target.append(text.slice(last, m.index));
    const tok = m[0];
    target.append(
      tok.startsWith('`') ? h('code', {}, tok.slice(1, -1)) : h('strong', {}, tok.slice(2, -2)),
    );
    last = m.index + tok.length;
  }
  if (last < text.length) target.append(text.slice(last));
}

function markdown(text: string): HTMLElement {
  const root = h('div', { class: 'md' });
  const parts = text.split(/^```[^\n]*\n?/m);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      root.append(h('pre', {}, h('code', {}, part.replace(/\n$/, ''))));
      return;
    }
    let list: HTMLElement | null = null;
    let para: string[] = [];
    const flush = () => {
      if (!para.length) return;
      const p = h('p');
      inline(p, para.join('\n'));
      root.append(p);
      para = [];
    };
    for (const line of part.split('\n')) {
      const bullet = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/.exec(line);
      const heading = /^#{1,6}\s+(.*)$/.exec(line);
      if (bullet) {
        flush();
        const ordered = /^\s*\d/.test(line);
        if (!list || (list.tagName === 'OL') !== ordered) {
          list = h(ordered ? 'ol' : 'ul');
          root.append(list);
        }
        const li = h('li');
        inline(li, bullet[1]);
        list.append(li);
        continue;
      }
      list = null;
      if (heading) {
        flush();
        const hd = h('h4');
        inline(hd, heading[1]);
        root.append(hd);
      } else if (!line.trim()) {
        flush();
      } else {
        para.push(line);
      }
    }
    flush();
  });
  return root;
}

const TOOL_STATE: Record<string, string> = {
  waiting: 'waiting for the host',
  running: 'running',
  done: '',
  error: 'failed',
  denied: 'declined by the host',
};

function itemNode(item: Item): HTMLElement {
  switch (item.kind) {
    case 'prompt':
      return h(
        'div',
        { class: 'prompt' },
        h(
          'div',
          { class: 'who', colour: item.colour },
          h('span', { class: 'dot', fill: item.colour }),
          item.name,
          promptCost(item.id),
        ),
        h('div', { class: 'prompt-text' }, item.text),
      );
    case 'assistant': {
      const body = markdown(item.text);
      if (!item.done) (body.lastElementChild ?? body).classList.add('caret');
      const pills = Object.entries(item.reactions).map(([emoji, ids]) =>
        h(
          'button',
          {
            class: `react${ids.includes(state.me) ? ' mine' : ''}`,
            title: ids.map(nameOf).join(', '),
            onclick: () => act({ t: 'react', itemId: item.id, emoji }),
          },
          emoji,
          h('b', {}, String(ids.length)),
        ),
      );
      const add = h(
        'span',
        { class: 'react-add' },
        ...REACTIONS.map((emoji) =>
          h(
            'button',
            {
              'aria-label': `React ${emoji}`,
              onclick: () => act({ t: 'react', itemId: item.id, emoji }),
            },
            emoji,
          ),
        ),
      );
      return h(
        'div',
        { class: 'answer' },
        body,
        item.done ? h('div', { class: 'reacts' }, ...pills, add) : null,
      );
    }
    case 'tool': {
      const open = openTools.has(item.id);
      const details = h(
        'details',
        { class: 'tool', open },
        h(
          'summary',
          {},
          h('span', { class: `pip ${item.status}` }),
          h('span', { class: 'tool-name' }, item.name),
          h('span', { class: 'tool-what', title: item.summary }, item.summary),
          h('span', { class: 'tool-state' }, TOOL_STATE[item.status] ?? ''),
        ),
        item.result ? h('pre', {}, item.result) : h('pre', {}, 'No output yet.'),
      ) as HTMLDetailsElement;
      details.addEventListener('toggle', () => {
        if (details.open) openTools.add(item.id);
        else openTools.delete(item.id);
      });
      return details;
    }
    case 'notice':
      return h('div', { class: 'notice' }, item.text);
  }
}

const openTools = new Set<string>();
const rendered = new Map<string, { el: HTMLElement; sig: string }>();

function signature(item: Item): string {
  switch (item.kind) {
    case 'assistant':
      return `${item.text.length}|${item.done}|${JSON.stringify(item.reactions)}|${state.me}`;
    case 'tool':
      return `${item.status}|${item.summary.length}|${item.result?.length ?? -1}`;
    case 'prompt':
      return String(state.spend?.prompts[item.id] ?? '');
    default:
      return '1';
  }
}

function renderTranscript(): void {
  const list = $('transcript');

  if (!state.items.length) {
    rendered.clear();
    list.replaceChildren(
      h(
        'div',
        { class: 'empty' },
        h('h2', {}, isHost() ? 'The room is open' : 'You are in'),
        h(
          'p',
          {},
          isHost()
            ? 'Share the join code, then ask Claude something. Friends can suggest prompts and you decide what runs.'
            : 'Nothing has happened yet. Suggest a prompt below and the host decides whether it runs.',
        ),
      ),
    );
    return;
  }
  list.querySelector('.empty')?.remove();

  const alive = new Set<string>();
  let previous: HTMLElement | null = null;
  for (const item of state.items) {
    alive.add(item.id);
    const sig = signature(item);
    let entry = rendered.get(item.id);
    if (!entry) {
      entry = { el: itemNode(item), sig };
      rendered.set(item.id, entry);
      if (previous) previous.after(entry.el);
      else list.prepend(entry.el);
    } else if (entry.sig !== sig) {
      const el = itemNode(item);
      entry.el.replaceWith(el);
      entry.el = el;
      entry.sig = sig;
    }
    previous = entry.el;
  }
  for (const [id, entry] of rendered) {
    if (!alive.has(id)) {
      entry.el.remove();
      rendered.delete(id);
    }
  }
}

function renderDock(): void {
  const cards: HTMLElement[] = [];

  for (const ask of state.permissions) {
    cards.push(
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'card-kicker' },
          ask.promptBy ? `Needs your say-so · from ${ask.promptBy}'s prompt` : 'Needs your say-so',
        ),
        h('div', { class: 'card-title' }, ask.title),
        ask.detail ? h('pre', {}, ask.detail) : null,
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            { class: 'btn', onclick: () => act({ t: 'permission', id: ask.id, allow: false }) },
            'Decline',
          ),
          h(
            'button',
            {
              class: 'btn primary',
              onclick: () => act({ t: 'permission', id: ask.id, allow: true }),
            },
            'Allow once',
          ),
        ),
      ),
    );
  }

  for (const s of state.suggestions) {
    const mine = s.authorId === state.me;
    cards.push(
      h(
        'div',
        { class: `card${isHost() ? '' : ' quiet'}` },
        h(
          'div',
          { class: 'card-kicker', colour: s.colour },
          h('span', { class: 'dot', fill: s.colour }),
          isHost()
            ? `${s.name} suggests`
            : mine
              ? 'Your suggestion · waiting for the host'
              : `${s.name} suggests · waiting for the host`,
        ),
        h('div', { class: 'card-body' }, s.text),
        isHost()
          ? h(
              'div',
              { class: 'row' },
              h(
                'button',
                { class: 'btn', onclick: () => act({ t: 'decline_suggestion', id: s.id }) },
                'Pass',
              ),
              h(
                'button',
                {
                  class: 'btn primary',
                  onclick: () => act({ t: 'approve_suggestion', id: s.id }),
                },
                'Send to Claude',
              ),
            )
          : null,
      ),
    );
  }
  $('dock').replaceChildren(...cards);
}

let typingTimer = 0;

function renderStatus(): void {
  const now = Date.now();
  const typers = [...typingAt]
    .filter(([id, at]) => id !== state.me && now - at < 4000)
    .map(([id]) => nameOf(id));
  const nodes: Child[] = [];
  if (state.busy) {
    nodes.push(
      h(
        'span',
        { class: 'working' },
        h('span', { class: 'bars' }, h('i'), h('i'), h('i')),
        'Claude is working',
      ),
    );
  }
  if (typers.length) {
    nodes.push(h('span', {}, `${typers.join(', ')} ${typers.length === 1 ? 'is' : 'are'} typing`));
    clearTimeout(typingTimer);
    typingTimer = window.setTimeout(() => mark('status'), 1200);
  }
  $('status').replaceChildren(...(nodes.filter(Boolean) as Node[]));
}

function renderComposer(): void {
  const trusted = isHost() || me()?.trusted === true;
  $<HTMLTextAreaElement>('prompt').placeholder = isHost()
    ? 'Ask Claude'
    : trusted
      ? 'Ask Claude. The host trusts you, so this goes straight in'
      : 'Suggest a prompt. The host decides whether it runs';
  $('send').textContent = trusted ? 'Send' : 'Suggest';
}

function clock(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function renderChat(): void {
  const scroll = $('chat-scroll');
  const pinned = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
  const nodes: HTMLElement[] = [];
  if (!state.chat.length) {
    nodes.push(h('div', { class: 'chat-empty' }, 'Talk here without bothering Claude.'));
  }
  let last = '';
  let lastTs = 0;
  for (const m of state.chat) {
    const follow = m.authorId === last && m.ts - lastTs < 120_000;
    nodes.push(
      h(
        'div',
        { class: `msg${follow ? ' follow' : ''}` },
        follow
          ? null
          : h(
              'div',
              { class: 'msg-name', colour: m.colour },
              m.name,
              h('span', { class: 'msg-time' }, clock(m.ts)),
            ),
        h('div', {}, m.text),
      ),
    );
    last = m.authorId;
    lastTs = m.ts;
  }
  $('chat-list').replaceChildren(...nodes);
  if (pinned) scroll.scrollTop = scroll.scrollHeight;
}

// ---------- input ----------

let lastTyping = 0;
function typingPulse(): void {
  const now = Date.now();
  if (now - lastTyping < 2500) return;
  lastTyping = now;
  act({ t: 'typing' });
}

const promptBox = $<HTMLTextAreaElement>('prompt');
function grow(): void {
  promptBox.style.height = 'auto';
  promptBox.style.height = `${Math.min(promptBox.scrollHeight + 2, 180)}px`;
}

function sendPrompt(): void {
  const text = promptBox.value.trim();
  if (!text) return;
  act({ t: isHost() ? 'prompt' : 'suggest', text });
  promptBox.value = '';
  grow();
}

promptBox.addEventListener('input', () => {
  grow();
  typingPulse();
});
promptBox.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendPrompt();
  }
});
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  sendPrompt();
});

const chatInput = $<HTMLInputElement>('chat-input');
chatInput.addEventListener('input', typingPulse);
$('chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = chatInput.value.trim();
  if (!text) return;
  act({ t: 'chat', text });
  chatInput.value = '';
});

render();
if (token) void listen();
