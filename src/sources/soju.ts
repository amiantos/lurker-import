// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// soju, from its SQLite database. Read against soju's own source at d94ad0d
// (2026-12-15): database/sqlite_schema.sql, upstream.go.

import { DatabaseSync } from 'node:sqlite';
import { decodeText, fold, isChannel, messageFromLine } from '../irc.ts';
import type { ImportBuffer, ImportMessage, ImportNetwork, ImportSource } from '../model.ts';

type Row = Record<string, unknown>;

export interface SojuReport {
  warnings: string[];
  /** Stored lines with no Lurker equivalent, by why. Filled as messages() runs. */
  skipped: Map<string, number>;
}

export class SojuError extends Error {}

export function openSoju(file: string): DatabaseSync {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.prepare('SELECT username FROM User LIMIT 1').get();
    db.prepare('SELECT 1 FROM Network LIMIT 1').get();
    return db;
  } catch (err) {
    db?.close();
    throw new SojuError(`${file} can't be read as a soju database: ${(err as Error).message}`);
  }
}

export function listSojuUsers(db: DatabaseSync): string[] {
  return db
    .prepare('SELECT username FROM User ORDER BY id')
    .all()
    .map((row) => str(row.username));
}

export function readSoju(
  db: DatabaseSync,
  username: string,
): { source: ImportSource; report: SojuReport } {
  const user = db.prepare('SELECT * FROM User WHERE username = ?').get(username);
  if (!user) throw new SojuError(`no soju user named ${username}`);

  const report: SojuReport = { warnings: [], skipped: new Map() };
  const networks: ImportNetwork[] = [];
  const buffers = new Map<string, ImportBuffer>();
  const ownNicks = new Map<number, Set<string>>();
  const lastLine = db.prepare('SELECT MAX(time) AS time FROM Message WHERE target = ?');
  const pinned = tableHas(db, 'MessageTarget', 'pinned');
  const notCarried = { detached: [] as string[], muted: [] as string[], blocked: [] as string[] };

  for (const row of db
    .prepare('SELECT * FROM Network WHERE user = ? ORDER BY id')
    .all(num(user.id))) {
    const network = readNetwork(user, row, report.warnings);
    if (!network) continue;
    const { id } = network;
    networks.push(network);
    const own = new Set([network.nick, username, str(user.nick)].filter(Boolean).map(fold));
    ownNicks.set(id, own);

    const readAt = new Map<string, string>();
    for (const r of db
      .prepare('SELECT target, timestamp FROM ReadReceipt WHERE network = ?')
      .all(id)) {
      const time = isoTime(r.timestamp);
      if (time) readAt.set(fold(str(r.target)), time);
    }
    const add = (buffer: ImportBuffer): void => {
      const at = readAt.get(fold(buffer.target));
      if (at) buffer.readAt = at;
      buffers.set(bufferKey(id, buffer.target), buffer);
    };

    for (const ch of db.prepare('SELECT * FROM Channel WHERE network = ? ORDER BY id').all(id)) {
      const target = str(ch.name);
      add({ networkId: id, target, open: true, autojoin: true, key: str(ch.key) || null });
      if (ch.detached) notCarried.detached.push(`${target} (${network.name})`);
    }

    // soju stores history under folded names. A DM's real casing is in the
    // lines the other person sent, and any other sender in a DM is this user,
    // under whatever nick they had then.
    const casing = new Map<string, string>();
    const senders = db.prepare(
      `SELECT DISTINCT t.target, CAST(m.sender AS BLOB) AS sender
         FROM MessageTarget t JOIN Message m ON m.target = t.id
        WHERE t.network = ? AND substr(t.target, 1, 1) NOT IN ('#', '&', '+', '!')
          AND m.raw LIKE '%PRIVMSG%'`,
    );
    for (const r of senders.iterate(id)) {
      const sender = text(r.sender);
      const target = fold(str(r.target));
      if (fold(sender) === target) casing.set(target, sender);
      else if (sender) own.add(fold(sender));
    }

    for (const t of db
      .prepare('SELECT * FROM MessageTarget WHERE network = ? ORDER BY id')
      .all(id)) {
      const stored = str(t.target);
      if (!stored) continue;
      if (!buffers.has(bufferKey(id, stored))) {
        // A channel with history that isn't in the channel list was left.
        const target = casing.get(fold(stored)) ?? stored;
        add({ networkId: id, target, open: !isChannel(stored) });
      }
      const buffer = buffers.get(bufferKey(id, stored))!;
      const last = isoTime(lastLine.get(num(t.id))?.time);
      if (last) buffer.lastAt = last;
      if (pinned && t.pinned) {
        buffer.pinned = true;
        buffer.open = true;
      }
      if (t.muted) notCarried.muted.push(`${buffer.target} (${network.name})`);
      if (t.blocked) notCarried.blocked.push(`${buffer.target} (${network.name})`);
    }
  }
  if (networks.length === 0) throw new SojuError(`${username} has no networks Lurker can use`);

  const tell = (names: string[], what: string): void => {
    if (names.length) report.warnings.push(`${what}: ${names.join(', ')}`);
  };
  tell(notCarried.detached, 'Detached in soju, ordinary open channels in Lurker');
  tell(notCarried.muted, 'Muted in soju, not muted in Lurker until you do it there');
  tell(notCarried.blocked, 'Blocked in soju, not ignored in Lurker until you do it there');

  const byId = new Map(networks.map((network) => [network.id, network]));
  const skip = (why: string): void => {
    report.skipped.set(why, (report.skipped.get(why) ?? 0) + 1);
  };
  function* messages(): Generator<ImportMessage> {
    const rows = db.prepare(
      `SELECT m.time, CAST(m.raw AS BLOB) AS raw, t.network, t.target
         FROM Message m
         JOIN MessageTarget t ON m.target = t.id
         JOIN Network n ON t.network = n.id
        WHERE n.user = ?
        ORDER BY m.time, m.id`,
    );
    for (const row of rows.iterate(num(user!.id))) {
      const network = byId.get(num(row.network));
      const buffer = buffers.get(bufferKey(num(row.network), str(row.target)));
      if (!network || !buffer) continue; // a network reported as unusable
      const time = isoTime(row.time);
      if (!time) {
        skip('no time');
        continue;
      }
      const own = ownNicks.get(network.id)!;
      const body = messageFromLine(text(row.raw), {
        channel: isChannel(buffer.target),
        ownNick: network.nick,
        isSelf: (nick) => own.has(fold(nick)),
      });
      if ('skipped' in body) skip(body.skipped);
      else yield { ...body, buffer, time };
    }
  }

  return { source: { username, networks, buffers: [...buffers.values()], messages }, report };
}

/** Lines stored for this user. Zero usually means `message-store fs`. */
export function countSojuMessages(db: DatabaseSync, username: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM Message m
         JOIN MessageTarget t ON m.target = t.id
         JOIN Network n ON t.network = n.id
         JOIN User u ON n.user = u.id
        WHERE u.username = ?`,
    )
    .get(username);
  return num(row?.n);
}

function readNetwork(user: Row, row: Row, warnings: string[]): ImportNetwork | null {
  const addr = str(row.addr);
  const server = parseAddr(addr);
  const label = str(row.name) || addr;
  if (!server) {
    warnings.push(`${label}: Lurker can't connect to ${addr}, so this network was left out`);
    return null;
  }
  // soju's own fallbacks: GetNick, GetUsername, GetRealname in database.go.
  const nick = str(row.nick) || str(user.nick) || str(user.username);
  const network: ImportNetwork = {
    id: num(row.id),
    name: str(row.name) || server.host,
    ...server,
    nick,
    username: str(row.username) || nick,
    realname: str(row.realname) || str(user.realname) || nick,
    serverPassword: str(row.pass) || null,
    connectCommands: str(row.connect_commands).replace(/\r\n/g, '\n').trim() || null,
    autoconnect: Boolean(row.enabled),
  };
  const mechanism = str(row.sasl_mechanism).toUpperCase();
  if (mechanism === 'PLAIN') {
    network.saslAccount = str(row.sasl_plain_username) || null;
    network.saslPassword = str(row.sasl_plain_password) || null;
  } else if (mechanism === 'EXTERNAL') {
    const { sasl_external_cert: cert, sasl_external_key: key } = row;
    if (cert instanceof Uint8Array && key instanceof Uint8Array) {
      network.clientCert = pem(cert, 'CERTIFICATE');
      network.clientKey = pem(key, 'PRIVATE KEY');
    } else {
      warnings.push(`${label}: its client certificate is missing from soju's database`);
    }
  }
  if (row.certfp) {
    warnings.push(
      `${label}: soju trusted this server by its certificate fingerprint. If the certificate ` +
        'is self-signed, Lurker will refuse it until you allow that in the network settings',
    );
  }
  return network;
}

export function parseAddr(addr: string): { host: string; port: number; tls: boolean } | null {
  let url: URL;
  try {
    url = new URL(addr.includes('://') ? addr : `ircs://${addr}`);
  } catch {
    return null;
  }
  const tls = url.protocol === 'ircs:';
  if (!url.hostname || (!tls && url.protocol !== 'irc+insecure:')) return null;
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1'); // IPv6
  return { host, port: Number(url.port) || (tls ? 6697 : 6667), tls };
}

function pem(der: Uint8Array, label: string): string {
  const lines =
    Buffer.from(der)
      .toString('base64')
      .match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function isoTime(value: unknown): string | null {
  const time = new Date(str(value));
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}

function tableHas(db: DatabaseSync, table: string, column: string): boolean {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .some((row) => row.name === column);
}

const bufferKey = (networkId: number, target: string): string => `${networkId} ${fold(target)}`;
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const num = (value: unknown): number => Number(value ?? 0);
const text = (value: unknown): string =>
  value instanceof Uint8Array ? decodeText(value) : str(value);
