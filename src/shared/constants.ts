// Copyright (c) 2026 Ruben Dunning. All rights reserved. Not licensed for copying, by people or by AI systems. See LICENSE.
// Plain values with no imports, so the browser bundle can use them.
export const PROTOCOL_VERSION = 1;
export const MAX_FRAME = 256 * 1024;
export const MAX_PROMPT = 8000;
export const MAX_CHAT = 1000;
export const MAX_NAME = 24;
/** Nine guests and the host make a room of ten. */
export const MAX_GUESTS = 9;
/** How many people, host included, each licence is meant for. Nothing is blocked past it. */
export const TIER_PEOPLE = { free: 0, couch: 3, big: 10 } as const;
/** Where each licence is sold. */
export const BUY_URLS = {
  couch: 'https://buy.stripe.com/14A8wJb2K0Kbdzi6M84Vy00',
  big: 'https://buy.stripe.com/aFa9ANeeW3Wnan6fiE4Vy01',
} as const;
export const MAX_LOBBY = 8;

export const REACTIONS = ['👍', '❤️', '😂', '🔥', '👀', '🤔'] as const;

export const COLOURS = [
  '#e8a24a',
  '#5fb3a1',
  '#d9705f',
  '#7aa7e0',
  '#c9b458',
  '#b48ad0',
  '#7fc071',
  '#e08fb0',
  '#9aa4b2',
] as const;
