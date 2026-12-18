// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Which DMs show in Lurker's sidebar. Bouncers have no closed DMs, only ones
// with history, so years of them would all open at once.

import { isChannel } from './irc.ts';
import type { ImportBuffer } from './model.ts';

export const DM_CHOICES = ['recent', 'all', 'none'] as const;
export type DmChoice = (typeof DM_CHOICES)[number];
export const RECENT_DAYS = 30;

/** Open DMs with nothing said lately. A pinned one stays open whatever. */
export function staleDms(buffers: ImportBuffer[], now: Date): ImportBuffer[] {
  const since = new Date(now.getTime() - RECENT_DAYS * 86_400_000).toISOString();
  // One with no last line known is left as the source had it.
  return unpinnedDms(buffers).filter((b) => b.lastAt !== undefined && b.lastAt < since);
}

export function chooseOpenDms(buffers: ImportBuffer[], choice: DmChoice, now: Date): void {
  if (choice === 'all') return;
  const closing = choice === 'none' ? unpinnedDms(buffers) : staleDms(buffers, now);
  for (const buffer of closing) buffer.open = false;
}

function unpinnedDms(buffers: ImportBuffer[]): ImportBuffer[] {
  return buffers.filter((b) => b.open && !b.pinned && !isChannel(b.target));
}
