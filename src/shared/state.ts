// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import type { ServerEvent, ViewState } from './protocol.js';

const MAX_ITEMS = 600;
const MAX_CHAT_KEPT = 300;

export function emptyState(role: 'host' | 'guest'): ViewState {
  return {
    role,
    me: '',
    phase: 'connecting',
    note: '',
    code: '',
    safetyWords: '',
    cwd: '',
    busy: false,
    members: [],
    items: [],
    suggestions: [],
    chat: [],
    lobby: [],
    permissions: [],
    spend: null,
    plan: null,
  };
}

/**
 * Applies one event to a view state, in place. Runs in three places with the same code: the
 * host process, the guest process, and both browsers.
 */
export function applyEvent(state: ViewState, ev: ServerEvent): ViewState {
  switch (ev.t) {
    case 'hi':
      break;
    case 'snapshot':
      Object.assign(state, ev.state);
      break;
    case 'phase':
      state.phase = ev.phase;
      state.note = ev.note;
      if (ev.safetyWords) state.safetyWords = ev.safetyWords;
      if (ev.phase === 'ended') {
        state.busy = false;
        state.suggestions = [];
        state.lobby = [];
        state.permissions = [];
      }
      break;
    case 'members':
      state.members = ev.members;
      break;
    case 'item': {
      const i = state.items.findIndex((x) => x.id === ev.item.id);
      if (i === -1) {
        state.items.push(ev.item);
        if (state.items.length > MAX_ITEMS) state.items.splice(0, state.items.length - MAX_ITEMS);
      } else {
        state.items[i] = ev.item;
      }
      break;
    }
    case 'delta': {
      const item = state.items.find((x) => x.id === ev.id);
      if (item && item.kind === 'assistant') item.text += ev.text;
      break;
    }
    case 'suggestion':
      if (!state.suggestions.some((s) => s.id === ev.suggestion.id)) {
        state.suggestions.push(ev.suggestion);
      }
      break;
    case 'suggestion_gone':
      state.suggestions = state.suggestions.filter((s) => s.id !== ev.id);
      break;
    case 'chat':
      state.chat.push(ev.message);
      if (state.chat.length > MAX_CHAT_KEPT)
        state.chat.splice(0, state.chat.length - MAX_CHAT_KEPT);
      break;
    case 'typing':
      break;
    case 'reaction': {
      const item = state.items.find((x) => x.id === ev.itemId);
      if (!item || item.kind !== 'assistant') break;
      const who = new Set(item.reactions[ev.emoji] ?? []);
      if (ev.on) who.add(ev.by);
      else who.delete(ev.by);
      if (who.size) item.reactions[ev.emoji] = [...who];
      else delete item.reactions[ev.emoji];
      break;
    }
    case 'busy':
      state.busy = ev.busy;
      break;
    case 'lobby':
      state.lobby = ev.lobby;
      break;
    case 'permissions':
      state.permissions = ev.permissions;
      break;
    case 'spend':
      state.spend = ev.spend;
      break;
    case 'plan':
      state.plan = ev.plan;
      break;
  }
  return state;
}

type Listener = (ev: ServerEvent) => void;

/** A view state plus the people watching it. */
export class Store {
  readonly state: ViewState;
  private readonly listeners = new Set<Listener>();

  constructor(role: 'host' | 'guest') {
    this.state = emptyState(role);
  }

  apply(ev: ServerEvent): void {
    applyEvent(this.state, ev);
    for (const fn of this.listeners) fn(ev);
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  snapshot(): ViewState {
    return structuredClone(this.state);
  }
}
