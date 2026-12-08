// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import { HOST_ONLY_EVENTS, type GuestAction, type ServerEvent } from '../shared/protocol.js';
import { Store } from '../shared/state.js';
import { joinRoom, type GuestConnection, type SwarmOptions } from '../net/swarm.js';

export interface Guest {
  view: Store;
  action(action: GuestAction): void;
  close(): Promise<void>;
}

/** The guest's side: a mirror of what the host chooses to send, and a way to ask for things. */
export function startGuest(code: string, name: string, opts: SwarmOptions = {}): Guest {
  const view = new Store('guest');
  Object.assign(view.state, { code, note: 'Looking for the room…' });

  const conn: GuestConnection = joinRoom(
    code,
    {
      name,
      onEvent: (ev: ServerEvent) => {
        if (HOST_ONLY_EVENTS.has(ev.t) || ev.t === 'hi') return;
        if (ev.t === 'snapshot') {
          // Never let the host's data change what this screen is allowed to do.
          ev.state.role = 'guest';
          ev.state.lobby = [];
          ev.state.permissions = [];
        }
        view.apply(ev);
      },
      onClose: (note) => {
        if (view.state.phase !== 'ended') view.apply({ t: 'phase', phase: 'ended', note });
      },
    },
    opts,
  );

  return {
    view,
    action(action) {
      if (action.t === 'leave') {
        view.apply({ t: 'phase', phase: 'ended', note: 'You left the room.' });
        void conn.close();
        return;
      }
      if (view.state.phase === 'live') conn.send(action);
    },
    close: () => conn.close(),
  };
}
