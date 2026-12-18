// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// What a source hands to the archive writer. A source knows its own client's
// files; nothing in here names one, and nothing outside archive.ts knows what a
// .lurk looks like inside.

export interface ImportNetwork {
  /** The source's own id for it, used by buffers and messages to name it. */
  id: number;
  name: string;
  host: string;
  port: number;
  tls: boolean;
  nick: string;
  username?: string | null;
  realname?: string | null;
  serverPassword?: string | null;
  saslAccount?: string | null;
  saslPassword?: string | null;
  /** PEM, as Lurker stores the pair. */
  clientCert?: string | null;
  clientKey?: string | null;
  /** Raw IRC lines, one per line. */
  connectCommands?: string | null;
  autoconnect: boolean;
}

export interface ImportBuffer {
  networkId: number;
  target: string;
  open: boolean;
  /** Join this channel on connect. */
  autojoin?: boolean;
  key?: string | null;
  pinned?: boolean;
  /** Everything up to this time was read (ISO). Leave it out when the source
   *  doesn't say: the history then comes in read, not as thousands of unreads. */
  readAt?: string;
  /** When its last line was (ISO), for choosing which DMs to open. */
  lastAt?: string;
}

export interface ModeChange {
  mode: string;
  param?: string;
  kind: 'prefix' | 'list' | 'chan';
}

export interface MessageBody {
  type:
    | 'message'
    | 'action'
    | 'notice'
    | 'join'
    | 'part'
    | 'quit'
    | 'kick'
    | 'nick'
    | 'topic'
    | 'mode'
    | 'chghost';
  nick: string;
  text?: string | null;
  self?: boolean;
  extra?: Record<string, unknown> | null;
  userhost?: string | null;
  msgid?: string | null;
  replyMsgid?: string | null;
}

export interface ImportMessage extends MessageBody {
  /** The buffer object itself, so a message can't name one that isn't listed. */
  buffer: ImportBuffer;
  /** ISO 8601, UTC, milliseconds: what Date.prototype.toISOString writes. */
  time: string;
}

export interface ImportSource {
  username: string;
  networks: ImportNetwork[];
  buffers: ImportBuffer[];
  /** Oldest first, across every buffer: Lurker orders scrollback by the order
   *  rows are inserted, not by their time. */
  messages: () => Iterable<ImportMessage>;
}

export interface SourceReport {
  warnings: string[];
  /** Stored lines with no Lurker equivalent, by why. Filled as messages() runs. */
  skipped: Map<string, number>;
}

/** Something wrong with what the user pointed at: shown without a stack. */
export class SourceError extends Error {}
