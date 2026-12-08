// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
import Hyperswarm, { type SecretSocket } from 'hyperswarm';
import { checkProof, deriveKeys, makeProof, safetyWords, type RoomKeys } from '../shared/code.js';
import {
  encodeFrame,
  FrameReader,
  PROTOCOL_VERSION,
  type GuestMessage,
  type ServerEvent,
} from '../shared/protocol.js';
import type { PeerLink, Room } from '../host/room.js';

export interface SwarmOptions {
  /** For tests: a private DHT to use instead of the public one. */
  bootstrap?: unknown[];
}

export interface Closable {
  close(): Promise<void>;
}

async function ready(socket: SecretSocket): Promise<Buffer | null> {
  if (!socket.handshakeHash) await socket.opened.catch(() => false);
  return socket.handshakeHash;
}

/** Announces the room on the DHT and hands every connection that arrives to the room. */
export async function serveRoom(
  room: Room,
  code: string,
  opts: SwarmOptions = {},
): Promise<Closable> {
  const keys = deriveKeys(code);
  const swarm = new Hyperswarm({ maxPeers: 32, bootstrap: opts.bootstrap });

  swarm.on('connection', (socket) => {
    socket.on('error', () => undefined);
    void ready(socket).then((hash) => {
      if (!hash) return socket.destroy();
      const id = socket.remotePublicKey.toString('hex');
      const link: PeerLink = {
        id,
        safetyWords: safetyWords(hash),
        checkProof: (proof) => checkProof(keys.auth, 'guest', hash, proof),
        send: (ev) => {
          if (!socket.destroyed) socket.write(encodeFrame(ev));
        },
        close: () => {
          if (!socket.destroyed) socket.end();
        },
      };
      const reader = new FrameReader(
        (frame) => room.receive(id, frame),
        () => socket.destroy(),
      );
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => reader.push(chunk));
      socket.on('close', () => room.detach(id));
      room.attach(link);
      // Prove to the guest that this end knows the code too.
      link.send({ t: 'hi', v: PROTOCOL_VERSION, proof: makeProof(keys.auth, 'host', hash) });
    });
  });

  await swarm.join(keys.topic, { server: true, client: false }).flushed();
  return { close: () => swarm.destroy() };
}

export interface GuestConnection extends Closable {
  send(message: GuestMessage): void;
}

export interface GuestHandlers {
  name: string;
  onEvent(ev: ServerEvent): void;
  onClose(note: string): void;
}

/** Finds the room for a code and connects to its host. */
export function joinRoom(
  code: string,
  handlers: GuestHandlers,
  opts: SwarmOptions = {},
): GuestConnection {
  const keys: RoomKeys = deriveKeys(code);
  const swarm = new Hyperswarm({ maxPeers: 4, bootstrap: opts.bootstrap });
  let active: SecretSocket | null = null;
  let closed = false;

  swarm.on('connection', (socket) => {
    socket.on('error', () => undefined);
    if (active || closed) return void socket.destroy();
    active = socket;
    let verified = false;
    void ready(socket).then((hash) => {
      if (!hash) return socket.destroy();
      const reader = new FrameReader(
        (frame) => {
          const ev = frame as ServerEvent;
          if (!ev || typeof ev !== 'object' || typeof ev.t !== 'string') return socket.destroy();
          if (!verified) {
            // The first thing a real host says is proof it knows the code.
            if (ev.t !== 'hi' || !checkProof(keys.auth, 'host', hash, String(ev.proof))) {
              return socket.destroy();
            }
            verified = true;
            socket.write(
              encodeFrame({
                t: 'hello',
                v: PROTOCOL_VERSION,
                name: handlers.name,
                proof: makeProof(keys.auth, 'guest', hash),
              } satisfies GuestMessage),
            );
            return;
          }
          handlers.onEvent(ev);
        },
        () => socket.destroy(),
      );
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => reader.push(chunk));
    });
    socket.on('close', () => {
      if (active !== socket) return;
      active = null;
      if (!verified) return; // not the host: keep looking
      if (!closed) handlers.onClose('The connection to the host closed.');
    });
  });

  swarm.join(keys.topic, { server: false, client: true });
  void swarm.flush();

  return {
    send: (message) => {
      if (active && !active.destroyed) active.write(encodeFrame(message));
    },
    close: async () => {
      closed = true;
      await swarm.destroy();
    },
  };
}
