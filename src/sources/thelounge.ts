// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The Lounge, from its home folder: users/<name>.json for networks and
// channels, logs/<name>.sqlite3 for history. Read against The Lounge's own
// source at 70db8bc (2026-10-17): server/models/network.ts (export),
// server/plugins/messageStorage/sqlite.ts, server/plugins/clientCertificate.ts.

import fs from 'node:fs';
import path from 'node:path';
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

type Json = Record<string, unknown>;

/** Lurker presents a client certificate over TLS only, and won't connect otherwise. */
export const NO_CERT_WITHOUT_TLS =
  'its client certificate was left out, because the connection is not encrypted';

export interface LoungeRead {
  source: ImportSource;
  report: SourceReport;
  /** Lines stored for this user's networks. */
  messageCount: number;
  close: () => void;
}

export function listLoungeUsers(dir: string): string[] {
  let files: string[];
  try {
    files = fs.readdirSync(path.join(dir, 'users'));
  } catch {
    throw new SourceError(
      `${dir} has no users folder. Give it The Lounge's own folder, the one with config.js in it`,
    );
  }
  return files
    .filter((file) => file.endsWith('.json'))
    .map((file) => file.slice(0, -'.json'.length))
    .sort();
}

export function readLounge(dir: string, username: string): LoungeRead {
  // A name from --user must not walk out of the users folder.
  if (!listLoungeUsers(dir).includes(username)) {
    throw new SourceError(`no user named ${username} in The Lounge`);
  }
  let user: Json;
  try {
    user = JSON.parse(fs.readFileSync(path.join(dir, 'users', `${username}.json`), 'utf8'));
  } catch (err) {
    throw new SourceError(`users/${username}.json can't be read: ${(err as Error).message}`);
  }

  const report: SourceReport = { warnings: [], skipped: new Map() };
  const networks: ImportNetwork[] = [];
  const buffers = new Map<string, ImportBuffer>();
  const byUuid = new Map<string, ImportNetwork>();
  const notCarried = { muted: [] as string[], ignores: [] as string[] };

  for (const [i, raw] of list(user.networks).entries()) {
    const id = i + 1;
    const network = readNetwork(dir, id, raw, report.warnings);
    if (!network) continue;
    networks.push(network);
    if (str(raw.uuid)) byUuid.set(str(raw.uuid), network);
    for (const ch of list(raw.channels)) {
      const target = str(ch.name);
      if (!target) continue;
      const channel = isChannel(target);
      buffers.set(bufferKey(id, target), {
        networkId: id,
        target,
        open: true,
        ...(channel ? { autojoin: true, key: str(ch.key) || null } : {}),
      });
      if (ch.muted) notCarried.muted.push(`${target} (${network.name})`);
    }
    if (list(raw.ignoreList).length) notCarried.ignores.push(network.name);
  }
  if (networks.length === 0) {
    throw new SourceError(`${username} has no networks Lurker can use`);
  }
  const tell = (names: string[], what: string): void => {
    if (names.length) report.warnings.push(`${what}: ${names.join(', ')}`);
  };
  tell(notCarried.muted, 'Muted in The Lounge, not muted in Lurker until you do it there');
  tell(notCarried.ignores, 'Ignore lists were left out. Set them up again in Lurker for');

  const db = openLog(dir, username, report.warnings);
  let messageCount = 0;
  if (db) messageCount = readTargets(db, byUuid, buffers, report.warnings);

  const skip = (why: string): void => {
    report.skipped.set(why, (report.skipped.get(why) ?? 0) + 1);
  };
  function* messages(): Generator<ImportMessage> {
    if (!db) return;
    const msgid = tableHas(db, 'messages', 'msgid') ? 'msgid' : 'NULL';
    // By time: rows are in the order lines were stored, and a replayed backlog
    // is stored late.
    const rows = db.prepare(
      `SELECT network, channel, time, type, msg, ${msgid} AS msgid FROM messages ORDER BY time, rowid`,
    );
    for (const row of rows.iterate()) {
      const network = byUuid.get(str(row.network));
      if (!network) continue; // counted in readTargets
      const buffer = buffers.get(bufferKey(network.id, str(row.channel)));
      if (!buffer) continue;
      const time = new Date(Number(row.time));
      if (row.time === null || Number.isNaN(time.getTime())) {
        skip('no time');
        continue;
      }
      const body = messageFromRow(str(row.type), str(row.msg), buffer.target);
      if ('skipped' in body) skip(body.skipped);
      else {
        const msgid = str(row.msgid) || body.msgid;
        yield { ...body, msgid, buffer, time: time.toISOString() };
      }
    }
  }

  return {
    source: { username, networks, buffers: [...buffers.values()], messages },
    report,
    messageCount,
    close: () => db?.close(),
  };
}

function openLog(dir: string, username: string, warnings: string[]): DatabaseSync | null {
  const file = path.join(dir, 'logs', `${username}.sqlite3`);
  if (!fs.existsSync(file)) {
    const text = fs.existsSync(path.join(dir, 'logs', username));
    warnings.push(
      text
        ? "The Lounge kept this user's history only as text logs, which this can't read yet"
        : 'There is no history for this user',
    );
    return null;
  }
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.prepare('SELECT network, channel, time, type, msg FROM messages LIMIT 1').get();
    return db;
  } catch (err) {
    db?.close();
    throw new SourceError(
      `${file} can't be read as The Lounge's history: ${(err as Error).message}`,
    );
  }
}

/** Adds the buffers that only the history knows, and each buffer's last line. */
function readTargets(
  db: DatabaseSync,
  byUuid: Map<string, ImportNetwork>,
  buffers: Map<string, ImportBuffer>,
  warnings: string[],
): number {
  let count = 0;
  let orphaned = 0;
  const targets = db
    .prepare(
      'SELECT network, channel, COUNT(*) AS n, MAX(time) AS last FROM messages GROUP BY 1, 2',
    )
    .all();
  // The Lounge stores history under lowercased names. A DM's real casing is in
  // the lines the other person sent.
  const sender = db.prepare(
    `SELECT json_extract(msg, '$.from.nick') AS nick FROM messages
      WHERE network = ? AND channel = ? AND json_valid(msg)
        AND NOT COALESCE(json_extract(msg, '$.self'), 0)
        AND lower(json_extract(msg, '$.from.nick')) = channel
      LIMIT 1`,
  );
  for (const row of targets) {
    const network = byUuid.get(str(row.network));
    if (!network) {
      orphaned += Number(row.n);
      continue;
    }
    const stored = str(row.channel);
    if (!stored) continue;
    count += Number(row.n);
    const key = bufferKey(network.id, stored);
    if (!buffers.has(key)) {
      // Not in the user's list any more: a channel they left, or a DM they closed,
      // which opens again if it is one the user asks to have open.
      const channel = isChannel(stored);
      const target = channel ? stored : str(sender.get(str(row.network), stored)?.nick) || stored;
      buffers.set(key, { networkId: network.id, target, open: !channel });
    }
    // Two stored names can be one buffer: `nick[` and `nick{`.
    const buffer = buffers.get(key)!;
    const last = new Date(Number(row.last));
    if (!Number.isNaN(last.getTime()) && !(buffer.lastAt! >= last.toISOString())) {
      buffer.lastAt = last.toISOString();
    }
  }
  if (orphaned) {
    warnings.push(
      `${orphaned.toLocaleString('en-US')} lines belong to networks that were removed from ` +
        'The Lounge. They were left out: nothing says what server they were on',
    );
  }
  return count;
}

function readNetwork(dir: string, id: number, row: Json, warnings: string[]): ImportNetwork | null {
  const host = str(row.host);
  const label = str(row.name) || host || `network ${id}`;
  if (!host) {
    warnings.push(`${label}: it has no server address, so this network was left out`);
    return null;
  }
  const tls = Boolean(row.tls);
  const nick = str(row.nick) || str(row.username);
  if (!nick) {
    warnings.push(`${label}: it has no nick, so this network was left out`);
    return null;
  }
  const network: ImportNetwork = {
    id,
    name: label,
    host,
    port: Number(row.port) || (tls ? 6697 : 6667),
    tls,
    nick,
    username: str(row.username) || nick,
    realname: str(row.realname) || nick,
    serverPassword: str(row.password) || null,
    connectCommands: connectCommands(
      label,
      nick,
      Array.isArray(row.commands) ? row.commands : [],
      warnings,
    ),
    autoconnect: !row.userDisconnected,
  };
  const sasl = str(row.sasl);
  if (sasl === 'plain') {
    network.saslAccount = str(row.saslAccount) || null;
    network.saslPassword = str(row.saslPassword) || null;
  } else if (sasl === 'external' && !tls) {
    warnings.push(`${label}: ${NO_CERT_WITHOUT_TLS}`);
  } else if (sasl === 'external' && !/^[0-9a-f-]+$/i.test(str(row.uuid))) {
    // The id names the files; one that isn't an id could name any file.
    warnings.push(`${label}: its client certificate could not be found`);
  } else if (sasl === 'external') {
    const file = (ext: string): string => path.join(dir, 'certificates', `${str(row.uuid)}.${ext}`);
    try {
      network.clientCert = fs.readFileSync(file('crt'), 'utf8');
      network.clientKey = fs.readFileSync(file('pem'), 'utf8');
    } catch {
      delete network.clientCert;
      warnings.push(`${label}: its client certificate is missing from the certificates folder`);
    }
  }
  if (tls && row.rejectUnauthorized === false) {
    warnings.push(
      `${label}: The Lounge accepted any certificate from this server. If the certificate is ` +
        'self-signed, Lurker will refuse it until you allow that in the network settings',
    );
  }
  if (row.proxyEnabled) {
    warnings.push(`${label}: it connected through a proxy. Set that up again in Lurker`);
  }
  return network;
}

// The Lounge runs these as if typed into the network's own window, and sends
// any command it doesn't know to the server as it stands (Client.inputLine).
// These are the ones it handles itself, server/plugins/inputs/*.ts.
const OWN_COMMANDS = new Set(
  (
    'slap me away back ban unban banlist kickban connect server ctcp disconnect ignore unignore ' +
    'ignorelist invite invitelist kick kill list mode umode op deop hop dehop voice devoice query ' +
    'msg say mute unmute nick notice close leave part quit raw send quote cycle rejoin topic ' +
    'cleartopic whois'
  ).split(' '),
);

/** The ones that still mean something with no channel open, as raw lines. */
function ownCommand(name: string, rest: string, nick: string): string | null {
  switch (name) {
    case 'raw':
    case 'send':
    case 'quote':
      return rest || null;
    case 'msg':
      return say('PRIVMSG', rest);
    case 'notice':
      return say('NOTICE', rest);
    case 'nick':
      return rest && !rest.includes(' ') ? `NICK ${rest}` : null;
    case 'away':
      return `AWAY :${rest || ' '}`;
    case 'back':
      return 'AWAY';
    case 'umode':
      return rest ? `MODE ${nick} ${rest}` : null;
    case 'mode':
      // With only modes given, they are the user's own.
      return rest ? `MODE ${/^[+-]/.test(rest) ? `${nick} ` : ''}${rest}` : null;
    default:
      return null;
  }
}

function say(command: string, rest: string): string | null {
  const [, target, text] = /^(\S+) +(.+)$/s.exec(rest) ?? [];
  return target && text ? `${command} ${target} :${text}` : null;
}

export function connectCommands(
  label: string,
  nick: string,
  lines: unknown[],
  warnings: string[],
): string | null {
  const out: string[] = [];
  const left = new Set<string>();
  for (const line of lines) {
    const typed = str(line).trim();
    if (!typed) continue;
    const [, word = '', after = ''] = /^\/(?!\/)(\S+) *(.*)$/s.exec(typed) ?? [];
    const name = word.toLowerCase();
    const rest = after.trim();
    const raw = !name
      ? null
      : OWN_COMMANDS.has(name)
        ? ownCommand(name, rest, nick)
        : `${word.toUpperCase()}${rest ? ` ${rest}` : ''}`;
    if (raw) out.push(raw);
    // Only its name: the rest may be a password.
    else left.add(name ? `/${name}` : 'a line that is not a command');
  }
  if (left.size) {
    warnings.push(
      `${label}: connect commands left out, add them again in Lurker: ${[...left].join(', ')}`,
    );
  }
  return out.join('\n') || null;
}

/** A stored row as a message, or why it isn't one. */
export function messageFromRow(
  type: string,
  json: string,
  target: string,
): MessageBody | { skipped: string } {
  let msg: Json;
  try {
    msg = obj(JSON.parse(json));
  } catch {
    return { skipped: 'unreadable' };
  }
  const nick = str(obj(msg.from).nick);
  if (!nick) return { skipped: 'no sender' };
  const text = str(msg.text);
  const hostmask = str(msg.hostmask);
  const base = {
    nick,
    self: Boolean(msg.self),
    userhost: hostmask ? `${nick}!${hostmask}` : null,
    // In its own column in some versions, in here in others.
    msgid: str(msg.msgid) || null,
  };

  switch (type) {
    case 'message':
    case 'action':
    case 'notice':
    case 'topic':
      return { ...base, type, text };
    case 'join': {
      const account = str(msg.account);
      return { ...base, type, extra: account ? { account } : null };
    }
    case 'part':
      // With no reason given, what The Lounge stores as one is the channel's name.
      return { ...base, type, text: text && fold(text) !== fold(target) ? text : null };
    case 'quit':
      return { ...base, type, text: text || null };
    case 'kick': {
      const kicked = str(obj(msg.target).nick);
      if (!kicked) return { skipped: 'unreadable' };
      // The Lounge highlights a kick only when it is this user's own.
      const extra = { kicked, selfKicked: Boolean(msg.highlight) };
      return { ...base, type, text: text || null, extra };
    }
    case 'nick': {
      const newNick = str(msg.new_nick);
      if (!newNick) return { skipped: 'unreadable' };
      return { ...base, type, extra: { newNick } };
    }
    case 'chghost':
      return { ...base, type, extra: { newIdent: str(msg.new_ident), newHost: str(msg.new_host) } };
    case 'mode': {
      const [modes, ...args] = text.split(' ').filter(Boolean);
      if (!modes || !isChannel(target)) return { skipped: 'user mode' };
      return { ...base, type, text, extra: { modes: parseModes(modes, args) } };
    }
    default:
      return { skipped: type || 'unreadable' };
  }
}

function tableHas(db: DatabaseSync, table: string, column: string): boolean {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

// Lowercased first, as The Lounge stores names; folded so the key matches the
// buffer Lurker will make of it.
const bufferKey = (networkId: number, target: string): string =>
  `${networkId} ${fold(target.toLowerCase())}`;
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const obj = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(obj) : []);
