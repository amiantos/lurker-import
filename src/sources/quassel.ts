// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Quassel, from its core's SQLite database (quassel-storage.sqlite). Read
// against Quassel's own source at c63fc1ee (2026-06-27): src/core/SQL/SQLite,
// src/common/message.h, src/common/bufferinfo.h, src/core/eventstringifier.cpp,
// src/core/corenetwork.cpp. A core on PostgreSQL is not read.

import { DatabaseSync } from 'node:sqlite';
import { fold, isChannel, parseModes } from '../irc.ts';
import {
  type ImportBuffer,
  type ImportMessage,
  type ImportNetwork,
  type ImportSource,
  type MessageBody,
  SourceError,
  type SourceReport,
} from '../model.ts';
import { NO_CERT_WITHOUT_TLS } from './thelounge.ts';

type Row = Record<string, unknown>;
const str = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : value instanceof Uint8Array
      ? Buffer.from(value).toString('utf8')
      : value == null
        ? ''
        : String(value);
const num = (value: unknown): number => Number(value ?? 0);

// Message::Type and BufferInfo::Type.
const TYPE = {
  plain: 0x1,
  notice: 0x2,
  action: 0x4,
  nick: 0x8,
  mode: 0x10,
  join: 0x20,
  part: 0x40,
  quit: 0x80,
  kick: 0x100,
  topic: 0x4000,
  netsplitJoin: 0x8000,
  netsplitQuit: 0x10000,
} as const;
const SELF = 0x1;
/** Matched an ignore rule: stored all the same, and hidden by the client. */
const IGNORED = 0x20;
const CHANNEL = 0x2;
const QUERY = 0x4;
/** Times are milliseconds from this schema on, seconds before it. */
const MILLISECONDS_SINCE = 31;

export function openQuassel(file: string): DatabaseSync {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.prepare('SELECT username FROM quasseluser LIMIT 1').get();
    db.prepare('SELECT 1 FROM backlog LIMIT 1').get();
  } catch (err) {
    db?.close();
    throw new SourceError(
      `${file} can't be read as a Quassel database: ${(err as Error).message}. ` +
        "Give it the core's quassel-storage.sqlite",
    );
  }
  try {
    db.prepare('SELECT 1 FROM identity_nick LIMIT 1').get();
    db.prepare('SELECT 1 FROM ircserver LIMIT 1').get();
  } catch {
    db.close();
    throw new SourceError(
      `${file} is from a Quassel too old to read. Start a current core on it once, which ` +
        'brings the database up to date',
    );
  }
  return db;
}

export function listQuasselUsers(db: DatabaseSync): string[] {
  return db
    .prepare('SELECT username FROM quasseluser ORDER BY userid')
    .all()
    .map((row) => str(row.username));
}

export function countQuasselMessages(db: DatabaseSync, username: string): number {
  const row = db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM backlog WHERE bufferid IN
         (SELECT bufferid FROM buffer WHERE userid =
           (SELECT userid FROM quasseluser WHERE username = ?))) AS any`,
    )
    .get(username);
  return num(row?.any);
}

export function readQuassel(
  db: DatabaseSync,
  username: string,
): { source: ImportSource; report: SourceReport } {
  const user = db.prepare('SELECT userid FROM quasseluser WHERE username = ?').get(username);
  if (!user) throw new SourceError(`no Quassel user named ${username}`);
  const userId = num(user.userid);
  const version = num(
    db.prepare("SELECT value FROM coreinfo WHERE key = 'schemaversion'").get()?.value,
  );
  const iso = (time: unknown): string | null => {
    const ms = num(time) * (version >= MILLISECONDS_SINCE ? 1 : 1000);
    // Past this a Date is not a date.
    return ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : null;
  };

  const report: SourceReport = { warnings: [], skipped: new Map() };
  const networks: ImportNetwork[] = [];
  const buffers = new Map<number, { buffer: ImportBuffer; own: Set<string> }>();
  const timeOf = db.prepare('SELECT time FROM backlog WHERE messageid = ?');
  // Not the buffer's own lastmsgid, which older cores don't keep.
  const lastOf = db.prepare(
    'SELECT time FROM backlog WHERE bufferid = ? ORDER BY messageid DESC LIMIT 1',
  );

  for (const row of db
    .prepare('SELECT * FROM network WHERE userid = ? ORDER BY networkid')
    .all(userId)) {
    const read = readNetwork(db, row, report.warnings);
    if (!read) continue;
    const { network, own } = read;
    networks.push(network);
    for (const b of db
      .prepare('SELECT * FROM buffer WHERE userid = ? AND networkid = ? ORDER BY bufferid')
      .all(userId, network.id)) {
      const target = str(b.buffername);
      const kind = num(b.buffertype);
      // The status window and Quassel's own group buffers have no place.
      if (!target || (kind !== CHANNEL && kind !== QUERY)) continue;
      const channel = kind === CHANNEL;
      // `joined` is a channel the core rejoins; one with history and no
      // `joined` was left. Which DMs open is for the user's choice to say.
      const joined = channel && Boolean(b.joined);
      const buffer: ImportBuffer = { networkId: network.id, target, open: channel ? joined : true };
      if (channel) {
        buffer.autojoin = joined && Boolean(row.rejoinchannels);
        buffer.key = str(b.key) || null;
      }
      const last = iso(lastOf.get(num(b.bufferid))?.time);
      if (last) buffer.lastAt = last;
      // Never opened is not "read up to nothing": that would be years of unreads.
      const seen = num(b.lastseenmsgid) > 0 ? iso(timeOf.get(num(b.lastseenmsgid))?.time) : null;
      if (seen) buffer.readAt = seen;
      buffers.set(num(b.bufferid), { buffer, own });
    }
  }
  if (networks.length === 0) throw new SourceError(`${username} has no networks Lurker can use`);

  const skip = (why: string): void => {
    report.skipped.set(why, (report.skipped.get(why) ?? 0) + 1);
  };

  function* messages(): Generator<ImportMessage> {
    // In the order the core wrote them, which is the order it showed them in.
    const rows = db
      .prepare(
        `SELECT m.bufferid, m.time, m.type, m.flags, m.message, s.sender
           FROM backlog m JOIN sender s ON s.senderid = m.senderid
          WHERE m.bufferid IN (SELECT bufferid FROM buffer WHERE userid = ?)
          ORDER BY m.messageid`,
      )
      .iterate(userId);
    for (const row of rows as Iterable<Row>) {
      const held = buffers.get(num(row.bufferid));
      if (!held) continue; // the status window, or a network that was left out
      if (num(row.flags) & IGNORED) {
        skip('from someone ignored');
        continue;
      }
      const time = iso(row.time);
      if (!time) {
        skip('no time');
        continue;
      }
      const self = Boolean(num(row.flags) & SELF);
      const bodies = messagesFromRow(
        num(row.type),
        str(row.sender),
        str(row.message),
        held.buffer,
        self,
      );
      if ('skipped' in bodies) {
        if (bodies.skipped) skip(bodies.skipped);
        continue;
      }
      for (const body of bodies) {
        const extra =
          body.type === 'kick' && body.extra
            ? { ...body.extra, selfKicked: held.own.has(fold(String(body.extra.kicked))) }
            : body.extra;
        yield { ...body, self, extra, buffer: held.buffer, time };
      }
    }
  }

  return {
    source: {
      username,
      networks,
      buffers: [...buffers.values()].map((held) => held.buffer),
      messages,
    },
    report,
  };
}

function readNetwork(
  db: DatabaseSync,
  row: Row,
  warnings: string[],
): { network: ImportNetwork; own: Set<string> } | null {
  const id = num(row.networkid);
  const name = str(row.networkname);
  const servers = db
    .prepare('SELECT * FROM ircserver WHERE networkid = ? ORDER BY serverid')
    .all(id);
  const server = servers[0];
  if (!server || !str(server.hostname)) {
    warnings.push(`${name}: it has no server, so it was left out`);
    return null;
  }
  const identity = db
    .prepare('SELECT * FROM identity WHERE identityid = ?')
    .get(num(row.identityid));
  const nicks = db
    .prepare('SELECT nick FROM identity_nick WHERE identityid = ? ORDER BY nickid')
    .all(num(row.identityid))
    .map((n) => str(n.nick))
    .filter(Boolean);
  const nick = nicks[0];
  if (!nick) {
    warnings.push(`${name}: its identity has no nick, so it was left out`);
    return null;
  }
  const host = str(server.hostname);
  const tls = Boolean(server.ssl);
  if (servers.length > 1) {
    warnings.push(`${name}: it has ${servers.length} servers. Lurker takes the first, ${host}`);
  }
  if (server.useproxy) {
    warnings.push(`${name}: it connected through a proxy. Set that up in Lurker`);
  }
  if (tls && 'sslverify' in server && !server.sslverify) {
    warnings.push(
      `${name}: Quassel did not check this server's certificate. If the certificate is ` +
        'self-signed, Lurker will refuse it until you allow that in the network settings',
    );
  }

  // As CoreNetwork::sendPerform has it: identify, then the perform list, typed
  // as into the status window.
  const lines: string[] = [];
  if (row.useautoidentify && str(row.autoidentifyservice) && str(row.autoidentifypassword)) {
    lines.push(`/msg ${str(row.autoidentifyservice)} IDENTIFY ${str(row.autoidentifypassword)}`);
  }
  lines.push(...str(row.perform).split('\n'));

  const network: ImportNetwork = {
    id,
    name,
    host,
    port: num(server.port) || (tls ? 6697 : 6667),
    tls,
    nick,
    username: str(identity?.ident) || nick,
    realname: str(identity?.realname) || nick,
    serverPassword: str(server.password) || null,
    connectCommands: connectCommands(name, nick, lines, warnings),
    // What the core itself goes by on a restart.
    autoconnect: Boolean(row.connected),
  };
  if (row.usesasl && str(row.saslpassword)) {
    network.saslAccount = str(row.saslaccount) || nick;
    network.saslPassword = str(row.saslpassword);
  }
  const cert = str(identity?.sslcert).trim();
  const key = str(identity?.sslkey).trim();
  if (cert && key) {
    if (tls) {
      network.clientCert = `${cert}\n`;
      network.clientKey = `${key}\n`;
      if (network.saslPassword) {
        warnings.push(
          `${name}: it has a certificate and a password. Lurker signs in with the password`,
        );
      }
    } else {
      warnings.push(`${name}: ${NO_CERT_WITHOUT_TLS}`);
    }
  }
  return { network, own: new Set(nicks.map(fold)) };
}

// The core's default aliases (AliasManager::defaults). The user's own are in a
// settings blob this doesn't read.
const ALIASES: Record<string, string> = {
  j: 'join',
  ns: 'quote nickserv',
  nickserv: 'quote nickserv',
  cs: 'quote chanserv',
  chanserv: 'quote chanserv',
  hs: 'quote hostserv',
  hostserv: 'quote hostserv',
  back: 'quote away',
  raw: 'quote',
};

// What the core handles itself (CoreUserInputHandler::handle*) and that means
// nothing as a line sent on connect, or must never reach the server: /setkey
// holds an encryption key.
const NOT_CARRIED = new Set(
  (
    'ban unban delkey deop dehalfop devoice halfop op invite keyx kick kill list me part ping ' +
    'print query quit say setkey setname showkey topic voice who whois whowas exec wii inxi sysinfo'
  ).split(' '),
);

const MAX_WAIT = 600;
const waits = (seconds: number): string[] =>
  seconds > MAX_WAIT ? [`WAIT ${MAX_WAIT}`, ...waits(seconds - MAX_WAIT)] : [`WAIT ${seconds}`];

/** One perform line, typed as into the status window, as raw lines. Null for
 *  one that can't be carried. */
function rawLines(typed: string, nick: string): string[] | null {
  const [, word = '', after = ''] = /^\/(\S+) *(.*)$/s.exec(typed) ?? [];
  if (!word) return null; // said into the status window, which goes nowhere
  const alias = ALIASES[word.toLowerCase()];
  const [name = '', ...lead] = (alias ?? word.toLowerCase()).split(' ');
  const rest = [...lead, after.trim()].filter(Boolean).join(' ');
  const say = (command: string): string[] | null => {
    const [, target, text] = /^(\S+) +(.+)$/s.exec(rest) ?? [];
    return target && text ? [`${command} ${target} :${text}`] : null;
  };
  switch (name) {
    case 'quote':
      return rest ? [rest] : null;
    case 'msg':
      return say('PRIVMSG');
    case 'notice':
      return say('NOTICE');
    case 'ctcp': {
      const [, target, tag, text = ''] = /^(\S+) +(\S+) *(.*)$/s.exec(rest) ?? [];
      const body = [tag?.toUpperCase(), text].filter(Boolean).join(' ');
      return target && tag ? [`PRIVMSG ${target} :\u0001${body}\u0001`] : null;
    }
    case 'join': {
      // `lounge, #b key`: a name with no prefix is a # channel (handleJoin).
      const [chans = '', ...keys] = rest.replace(/, +/g, ',').split(' ').filter(Boolean);
      const named = chans
        .split(',')
        .filter(Boolean)
        .map((chan) => (isChannel(chan) ? chan : `#${chan}`));
      return named.length ? [[`JOIN ${named.join(',')}`, ...keys].join(' ')] : null;
    }
    case 'nick':
      return rest && !rest.includes(' ') ? [`NICK ${rest}`] : null;
    case 'oper':
      return rest ? [`OPER ${rest}`] : null;
    case 'away':
      return [`AWAY :${rest.replace(/^-all ?/, '') || ' '}`];
    case 'mode': {
      // With no channel and no nick given, the modes are the user's own. `+g`
      // is modes, not a + channel.
      const first = rest.split(' ', 1)[0] ?? '';
      if (!rest || rest === '-reset') return null;
      return [
        `MODE ${/^[#&!]/.test(first) || fold(first) === fold(nick) ? '' : `${nick} `}${rest}`,
      ];
    }
    case 'wait': {
      // `/wait 5; /join #x`. The core delays that one command; Lurker waits,
      // then goes on.
      const [, seconds, then] = /^(\d+) *; *(.+)$/s.exec(rest) ?? [];
      const after = then ? rawLines(then, nick) : null;
      // A wait of days is no wait anyone meant.
      if (!after || Number(seconds) > MAX_WAIT * 6) return null;
      return Number(seconds) > 0 ? [...waits(Number(seconds)), ...after] : after;
    }
    default:
      // Anything else the core sends as it stands (defaultHandler).
      return NOT_CARRIED.has(name) ? null : [`${word.toUpperCase()}${rest ? ` ${rest}` : ''}`];
  }
}

export function connectCommands(
  label: string,
  nick: string,
  lines: string[],
  warnings: string[],
): string | null {
  const out: string[] = [];
  const left = new Set<string>();
  for (const line of lines) {
    const typed = line.trim();
    if (!typed) continue;
    const raw = rawLines(typed, nick);
    if (raw) out.push(...raw);
    // Only its name: the rest may be a password.
    else left.add(/^\/\S+/.exec(typed)?.[0].toLowerCase() ?? 'a line that is not a command');
  }
  if (left.size) {
    warnings.push(
      `${label}: connect commands left out, add them again in Lurker: ${[...left].join(', ')}`,
    );
  }
  return out.join('\n') || null;
}

const nickOf = (sender: string): string => sender.split('!', 1)[0]!;

/** A stored row as messages: one, or one for each person in a netsplit. Or why
 *  it is none, which is '' for what was never a line of chat. */
export function messagesFromRow(
  type: number,
  sender: string,
  text: string,
  buffer: ImportBuffer,
  self = false,
): MessageBody[] | { skipped: string } {
  const nick = nickOf(sender);
  const userhost = sender.includes('!') ? sender : null;
  const from = { nick, userhost };
  const needsNick = (body: MessageBody): MessageBody[] | { skipped: string } =>
    nick ? [body] : { skipped: 'no sender' };

  switch (type) {
    case TYPE.plain:
      return needsNick({ ...from, type: 'message', text });
    case TYPE.notice:
      return needsNick({ ...from, type: 'notice', text });
    case TYPE.action:
      return needsNick({ ...from, type: 'action', text });
    case TYPE.join:
      return needsNick({ ...from, type: 'join' });
    case TYPE.part:
      return needsNick({ ...from, type: 'part', text: text || null });
    case TYPE.quit:
      return needsNick({ ...from, type: 'quit', text: text || null });
    case TYPE.nick:
      // The user's own are stored under the new nick alone: the old one is gone.
      if (!nick || self) return { skipped: 'own nick change' };
      return [{ ...from, type: 'nick', extra: { newNick: text } }];
    case TYPE.kick: {
      const [, kicked = '', reason = ''] = /^(\S+) ?(.*)$/s.exec(text) ?? [];
      if (!kicked) return { skipped: 'unreadable' };
      return needsNick({ ...from, type: 'kick', text: reason || null, extra: { kicked } });
    }
    case TYPE.mode: {
      // `#channel +o nick`; the user's own modes are in the status window.
      const [target = '', modes = '', ...args] = text.split(' ').filter(Boolean);
      if (!isChannel(target) || !modes || !isChannel(buffer.target))
        return { skipped: 'user mode' };
      const shown = [modes, ...args].join(' ');
      return needsNick({
        ...from,
        type: 'mode',
        text: shown,
        extra: { modes: parseModes(modes, args) },
      });
    }
    case TYPE.topic: {
      // Stored as the sentence the core drew, in the core's language. The
      // English one is read; "Topic set by" and the like were never events.
      const m = /^(\S+) has changed topic for \S+ to: "(.*)"$/s.exec(text);
      return m ? [{ type: 'topic', nick: m[1]!, text: m[2]! }] : { skipped: '' };
    }
    case TYPE.netsplitJoin:
    case TYPE.netsplitQuit: {
      // `nick!user@host#:#nick!user@host#:#the two servers`.
      const parts = text.split('#:#');
      const servers = parts.pop() ?? '';
      const people = parts.filter(Boolean);
      if (people.length === 0) return { skipped: 'unreadable' };
      return people.map((who) =>
        type === TYPE.netsplitJoin
          ? { type: 'join', nick: nickOf(who), userhost: who }
          : { type: 'quit', nick: nickOf(who), userhost: who, text: servers || null },
      );
    }
    default:
      // Server replies, errors, day changes, invites: the core's own notes.
      return { skipped: '' };
  }
}
