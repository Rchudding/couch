// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
declare module 'hyperswarm' {
  import type { Duplex } from 'node:stream';
  import type { EventEmitter } from 'node:events';

  export interface SecretSocket extends Duplex {
    remotePublicKey: Buffer;
    publicKey: Buffer;
    handshakeHash: Buffer | null;
    opened: Promise<boolean>;
  }

  export interface Discovery {
    flushed(): Promise<void>;
    destroy(): Promise<void>;
  }

  export default class Hyperswarm extends EventEmitter {
    constructor(opts?: { maxPeers?: number; bootstrap?: unknown[]; dht?: unknown });
    join(topic: Buffer, opts?: { server?: boolean; client?: boolean }): Discovery;
    flush(): Promise<void>;
    destroy(): Promise<void>;
    on(event: 'connection', fn: (socket: SecretSocket, info: unknown) => void): this;
  }
}
