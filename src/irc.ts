// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Raw IRC lines to Lurker message rows, for the sources that keep raw lines.

import type { MessageBody, ModeChange } from './model.ts';

export interface IrcLine {
  tags: Map<string, string>;
  prefix: string | null;
  command: string;
  params: string[];
}

const CHANNEL_SIGILS = '#&+!';

export function isChannel(target: string): boolean {
  return target !== '' && CHANNEL_SIGILS.includes(target[0]!);
}

/** RFC 1459 case folding: matches names inside one source, never stored. */
export function fold(name: string): string {
  return name.replace(/[A-Z[\]\\^]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
const cp1252 = new TextDecoder('windows-1252');

/** IRC has no declared encoding; old lines are often Latin-1/CP1252. */
export function decodeText(bytes: Uint8Array): string {
  try {
    return utf8.decode(bytes);
  } catch {
    return cp1252.decode(bytes);
  }
}

const TAG_ESCAPES: Record<string, string> = { ':': ';', s: ' ', r: '\r', n: '\n' };

function unescapeTag(value: string): string {
  return value.replace(/\\(.?)/gs, (_all, c: string) => TAG_ESCAPES[c] ?? c);
}

export function parseLine(line: string): IrcLine | null {
  let rest = line.replace(/[\r\n]+$/, '');
  const word = (): string => {
    const end = rest.indexOf(' ');
    const head = end === -1 ? rest : rest.slice(0, end);
    rest = end === -1 ? '' : rest.slice(end).replace(/^ +/, '');
    return head;
  };
  const tags = new Map<string, string>();
  if (rest.startsWith('@')) {
    for (const tag of word().slice(1).split(';')) {
      const eq = tag.indexOf('=');
      if (tag)
        tags.set(eq < 0 ? tag : tag.slice(0, eq), eq < 0 ? '' : unescapeTag(tag.slice(eq + 1)));
    }
  }
  const prefix = rest.startsWith(':') ? word().slice(1) : null;
  const command = word().toUpperCase();
  if (!command) return null;
  const params: string[] = [];
  while (rest !== '') {
    if (rest.startsWith(':')) {
      params.push(rest.slice(1));
      break;
    }
    params.push(word());
  }
  return { tags, prefix, command, params };
}

export function prefixNick(prefix: string | null): string | null {
  return prefix ? prefix.split(/[!@]/, 1)[0]! : null;
}

// Nobody stores the server's ISUPPORT, so modes are sorted by the common
// defaults. It only decides how Lurker folds op/voice churn on screen.
const PREFIX_MODES = 'qaohv';
const LIST_MODES = 'beI';

export function parseModes(modes: string, args: string[]): ModeChange[] {
  const out: ModeChange[] = [];
  const left = [...args];
  let sign = '+';
  for (const c of modes) {
    if (c === '+' || c === '-') {
      sign = c;
      continue;
    }
    const prefix = PREFIX_MODES.includes(c);
    const list = LIST_MODES.includes(c);
    const takesParam = prefix || list || c === 'k' || (c === 'l' && sign === '+');
    const param = takesParam ? left.shift() : undefined;
    out.push({
      mode: sign + c,
      ...(param === undefined ? {} : { param }),
      kind: prefix && param !== undefined ? 'prefix' : list ? 'list' : 'chan',
    });
  }
  return out;
}

/** A stored line as a message, or why it isn't one. */
export function messageFromLine(
  line: string,
  opts: { channel: boolean; ownNick: string; isSelf: (nick: string) => boolean },
): MessageBody | { skipped: string } {
  const parsed = parseLine(line);
  if (!parsed) return { skipped: 'unreadable' };
  const { tags, prefix, command, params } = parsed;
  const nick = prefixNick(prefix) || opts.ownNick;
  const base = {
    nick,
    self: opts.isSelf(nick),
    userhost: prefix?.includes('!') ? prefix : null,
    msgid: tags.get('msgid') || null,
    replyMsgid: tags.get('+draft/reply') || tags.get('+reply') || null,
  };

  switch (command) {
    case 'PRIVMSG':
    case 'NOTICE': {
      const text = params[1] ?? '';
      if (text.startsWith('\x01')) {
        const [verb, ...words] = text.split('\x01')[1]!.split(' ');
        if (verb!.toUpperCase() !== 'ACTION' || command === 'NOTICE') return { skipped: 'ctcp' };
        return { ...base, type: 'action', text: words.join(' ') };
      }
      return { ...base, type: command === 'NOTICE' ? 'notice' : 'message', text };
    }
    case 'JOIN': {
      const account = params.length >= 3 ? params[1] : undefined; // extended-join
      return { ...base, type: 'join', extra: account && account !== '*' ? { account } : null };
    }
    case 'PART':
      return { ...base, type: 'part', text: params[1] ?? null };
    case 'QUIT':
      return { ...base, type: 'quit', text: params[0] ?? null };
    case 'KICK': {
      const kicked = params[1];
      if (!kicked) return { skipped: 'unreadable' };
      const extra = { kicked, selfKicked: opts.isSelf(kicked) };
      return { ...base, type: 'kick', text: params[2] ?? null, extra };
    }
    case 'NICK':
      if (!params[0]) return { skipped: 'unreadable' };
      return { ...base, type: 'nick', extra: { newNick: params[0] } };
    case 'TOPIC':
      return { ...base, type: 'topic', text: params[1] ?? '' };
    case 'MODE': {
      const modes = params[1];
      if (!opts.channel || !modes) return { skipped: 'user mode' };
      return {
        ...base,
        type: 'mode',
        text: params.slice(1).join(' '),
        extra: { modes: parseModes(modes, params.slice(2)) },
      };
    }
    default:
      return { skipped: command.toLowerCase() };
  }
}
