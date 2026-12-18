// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Halloy, from config.toml and its history folder. Read against Halloy's own
// source at 4bd92008 (2026-06-24): data/src/config/server.rs, history.rs,
// message.rs, message/source.rs, user.rs, command.rs.
//
// Halloy keeps what it drew, not what the server sent: an event is its kind,
// who, and the sentence shown for it. The reason for a quit or the modes that
// were set are read back out of that sentence, and left out when it doesn't
// read the way this expects.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { parse as parseToml } from 'smol-toml';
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

type Json = Record<string, unknown>;

/** Halloy has no accounts: the archive's user is named for the client. */
export const HALLOY_USER = 'halloy';

export interface HalloyRead {
  source: ImportSource;
  report: SourceReport;
  messageCount: number;
}

/** Where config.toml is, from a folder or the file itself. */
function configFile(given: string): string {
  const file = given.endsWith('.toml') ? given : path.join(given, 'config.toml');
  if (!fs.existsSync(file)) {
    throw new SourceError(
      `${file} isn't there. Give it Halloy's config folder, the one with config.toml in it`,
    );
  }
  return file;
}

/** Halloy keeps history in the system's data folder, which is not always where
 *  config.toml is (environment.rs, `data_dir`). */
function historyDir(configDir: string, dataDir: string | undefined): string | null {
  const tried = dataDir
    ? [dataDir]
    : [
        configDir,
        path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'halloy'),
        path.join(os.homedir(), 'Library/Application Support/halloy'),
        path.join(os.homedir(), '.var/app/org.squidowl.halloy/data/halloy'),
        ...(process.env.APPDATA ? [path.join(process.env.APPDATA, 'halloy')] : []),
      ];
  for (const dir of tried) {
    if (fs.existsSync(path.join(dir, 'history'))) return path.join(dir, 'history');
  }
  if (dataDir) throw new SourceError(`${dataDir} has no history folder`);
  return null;
}

export function readHalloy(given: string, opts: { dataDir?: string } = {}): HalloyRead {
  const file = configFile(given);
  const configDir = path.dirname(file);
  let config: Json;
  try {
    config = obj(parseToml(fs.readFileSync(file, 'utf8')));
  } catch (err) {
    throw new SourceError(`${file} can't be read: ${(err as Error).message}`);
  }

  const report: SourceReport = { warnings: [], skipped: new Map() };
  const networks: ImportNetwork[] = [];
  const buffers = new Map<string, ImportBuffer>();
  // By the name Halloy knows the server by, which is what history is filed under.
  const byName = new Map<string, { network: ImportNetwork; own: Set<string> }>();

  const aliases = new Set(
    Object.keys(obj(obj(obj(config.buffer).commands).aliases)).map((alias) => alias.toLowerCase()),
  );
  for (const [name, value] of Object.entries(obj(config.servers))) {
    const row = obj(value);
    const id = networks.length + 1;
    // A server with no proxy of its own uses the one set for all of them.
    const proxied = Boolean(row.proxy ?? config.proxy);
    const network = readServer(
      configDir,
      id,
      name,
      { ...row, proxy: proxied },
      report.warnings,
      aliases,
    );
    if (!network) continue;
    networks.push(network);
    byName.set(name, {
      network,
      own: new Set([network.nick, ...strings(row.alt_nicks)].map(fold)),
    });
    const keys = obj(row.channel_keys);
    for (const target of strings(row.channels)) {
      if (!isChannel(target)) continue;
      buffers.set(bufferKey(id, target), {
        networkId: id,
        target,
        open: true,
        autojoin: true,
        key: str(keys[target]) || null,
      });
    }
    for (const target of strings(row.queries)) {
      if (isChannel(target)) continue;
      buffers.set(bufferKey(id, target), { networkId: id, target, open: true });
    }
  }
  if (networks.length === 0) {
    throw new SourceError(`${file} has no servers Lurker can use`);
  }

  const dir = historyDir(configDir, opts.dataDir);
  if (!dir) report.warnings.push('No history folder was found. --data says where Halloy keeps it');
  const messages = dir ? readHistory(dir, byName, buffers, report) : [];

  return {
    source: {
      username: HALLOY_USER,
      networks,
      buffers: [...buffers.values()],
      messages: () => messages,
    },
    report,
    messageCount: messages.length,
  };
}

function readServer(
  configDir: string,
  id: number,
  name: string,
  row: Json,
  warnings: string[],
  aliases: ReadonlySet<string>,
): ImportNetwork | null {
  const host = str(row.server);
  const nick = str(row.nickname) || str(row.nick);
  if (!host || !nick) {
    warnings.push(`${name}: it has no ${host ? 'nickname' : 'server'}, so it was left out`);
    return null;
  }
  if (row.use_websocket) {
    warnings.push(`${name}: it connects over a WebSocket, which Lurker can't, so it was left out`);
    return null;
  }
  const tls = row.use_tls !== false;
  const secret = (what: string, from: Json, key = 'password'): string | null => {
    const inline = str(from[key]);
    if (inline) return inline;
    const file = str(from[`${key}_file`]);
    if (file) {
      const text = readText(configDir, file);
      if (text !== null) {
        return from[`${key}_file_first_line_only`] === false ? text : text.split(/\r?\n/, 1)[0]!;
      }
      warnings.push(`${name}: its ${what} is in a file that can't be read. Set it in Lurker`);
    } else if (str(from[`${key}_command`])) {
      warnings.push(`${name}: its ${what} comes from a command. Set it in Lurker`);
    }
    return null;
  };

  const commands: string[] = [];
  const nickPassword = secret('NickServ password', row, 'nick_password');
  if (nickPassword) {
    const syntax = str(row.nick_identify_syntax);
    const words =
      syntax === 'nick-password'
        ? `${nick} ${nickPassword}`
        : syntax === 'password-nick'
          ? `${nickPassword} ${nick}`
          : nickPassword;
    commands.push(`PRIVMSG NickServ :IDENTIFY ${words}`);
  }
  if (str(row.umodes)) commands.push(`MODE ${nick} ${str(row.umodes)}`);
  commands.push(...connectCommands(name, nick, strings(row.on_connect), warnings, aliases));

  const network: ImportNetwork = {
    id,
    name,
    host,
    port: Number(row.port) || (tls ? 6697 : 6667),
    tls,
    nick,
    username: str(row.username) || nick,
    realname: str(row.realname) || nick,
    serverPassword: secret('server password', row),
    connectCommands: commands.join('\n') || null,
    autoconnect: row.autoconnect !== false,
  };

  const sasl = obj(row.sasl);
  if (sasl.plain) {
    const plain = obj(sasl.plain);
    const password = secret('SASL password', plain);
    if (password) {
      network.saslAccount = str(plain.username) || nick;
      network.saslPassword = password;
    }
  } else if (sasl.external && !tls) {
    warnings.push(`${name}: ${NO_CERT_WITHOUT_TLS}`);
  } else if (sasl.external) {
    const external = obj(sasl.external);
    // The key may be in the certificate's own file.
    const cert = readText(configDir, str(external.cert)) ?? '';
    const key = str(external.key) ? (readText(configDir, str(external.key)) ?? '') : cert;
    const certPem = pemBlocks(cert, 'CERTIFICATE');
    const keyPem = pemBlocks(key, 'PRIVATE KEY');
    if (certPem && keyPem) {
      network.clientCert = certPem;
      network.clientKey = keyPem;
    } else {
      warnings.push(`${name}: its client certificate can't be read. Add it in Lurker`);
    }
  }
  if (tls && row.dangerously_accept_invalid_certs) {
    warnings.push(
      `${name}: Halloy accepted any certificate from this server. If the certificate is ` +
        'self-signed, Lurker will refuse it until you allow that in the network settings',
    );
  }
  if (row.proxy)
    warnings.push(`${name}: it connected through a proxy. Set that up again in Lurker`);
  return network;
}

/** A path as Halloy takes one: absolute, from the home folder, or beside config.toml. */
function readText(configDir: string, file: string): string | null {
  if (!file) return null;
  const expanded = file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : file;
  try {
    return fs.readFileSync(path.resolve(configDir, expanded), 'utf8');
  } catch {
    return null;
  }
}

function pemBlocks(text: string, label: string): string | null {
  const blocks = text.match(/-----BEGIN ([A-Z ]+)-----[\s\S]*?-----END \1-----/g) ?? [];
  const wanted = blocks.filter((block) => block.split('\n', 1)[0]!.includes(label));
  return wanted.length ? `${wanted.join('\n')}\n` : null;
}

// Halloy's own commands (command.rs). One it doesn't know goes to the server as
// it stands.
const OWN_COMMANDS = new Set(
  (
    'join j motd nick quit disconnect msg query me describe whois part leave topic t kick mode m ' +
    'format f format-me format-msg format-notice plain p plain-me plain-msg plain-notice away ' +
    'setname notice raw ctcp chathistory monitor invite hop rejoin delay clear list cleartopic ct ' +
    'sysinfo detach connect reconnect upload massmessage mm exec'
  ).split(' '),
);

const MAX_WAIT = 600;
const waits = (seconds: number): string[] =>
  seconds > MAX_WAIT ? [`WAIT ${MAX_WAIT}`, ...waits(seconds - MAX_WAIT)] : [`WAIT ${seconds}`];

function ownCommand(name: string, rest: string, nick: string): string | null {
  const say = (command: string): string | null => {
    const [, target, text] = /^(\S+) +(.+)$/s.exec(rest) ?? [];
    return target && text ? `${command} ${target} :${text}` : null;
  };
  switch (name) {
    case 'raw':
      return rest || null;
    case 'msg':
    case 'plain-msg':
      return say('PRIVMSG');
    case 'notice':
    case 'plain-notice':
      return say('NOTICE');
    case 'join':
    case 'j':
      return rest ? `JOIN ${rest}` : null;
    case 'nick':
      return rest && !rest.includes(' ') ? `NICK ${rest}` : null;
    case 'mode':
    case 'm':
      // With only modes given, they are the user's own.
      return rest ? `MODE ${/^[+-]/.test(rest) ? `${nick} ` : ''}${rest}` : null;
    case 'away':
      return rest ? `AWAY :${rest}` : 'AWAY';
    case 'setname':
      return rest ? `SETNAME :${rest}` : null;
    case 'monitor':
      return rest ? `MONITOR ${rest}` : null;
    case 'delay':
      // Lurker's own word for the same thing, also in seconds.
      // Lurker's longest wait is ten minutes, so a longer one is several.
      if (!/^[1-9]\d{0,6}$/.test(rest)) return null;
      return waits(Number(rest)).join('\n');
    default:
      return null;
  }
}

export function connectCommands(
  label: string,
  nick: string,
  lines: string[],
  warnings: string[],
  aliases: ReadonlySet<string> = new Set(),
): string[] {
  const out: string[] = [];
  const left = new Set<string>();
  for (const line of lines) {
    const typed = line.trim();
    if (!typed) continue;
    const [, word = '', after = ''] = /^\/(\S+) *(.*)$/s.exec(typed) ?? [];
    const name = word.toLowerCase();
    const rest = after.trim();
    // An alias stands for whatever the user made it: not for this to guess.
    const raw =
      !name || aliases.has(name)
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
  return out;
}

// --- history ---------------------------------------------------------------

const MASK = (1n << 64n) - 1n;
const PRIME = 0x6eed0e9da4d94a4fn;
const diffuse = (x: bigint): bigint => {
  let v = (x * PRIME) & MASK;
  v ^= (v >> 32n) >> (v >> 60n);
  return (v * PRIME) & MASK;
};

/** SeaHash, which names Halloy's history files (history.rs, `path`). */
export function seahash(bytes: Uint8Array): bigint {
  const lanes = [
    0x16f11fe89b0d677cn,
    0xb480a793d8e6c86cn,
    0x6fe2e5aaf078ebc9n,
    0x14f994a4c5259381n,
  ];
  for (let at = 0, lane = 0; at < bytes.length; at += 8, lane = (lane + 1) % 4) {
    let word = 0n;
    for (let i = 0; i < 8 && at + i < bytes.length; i++) {
      word |= BigInt(bytes[at + i]!) << BigInt(8 * i);
    }
    lanes[lane] = diffuse(lanes[lane]! ^ word);
  }
  return diffuse(lanes[0]! ^ lanes[1]! ^ lanes[2]! ^ lanes[3]! ^ BigInt(bytes.length));
}

/** The name of the file Halloy keeps a channel's or a DM's history in. */
export function historyName(
  server: string,
  normalized: string,
  channel: boolean,
  metadata = false,
): string {
  // The read marker is in a file of its own, named the same way (metadata.rs).
  const name = `${server}${channel ? 'channel' : 'nickname'}${normalized}${metadata ? '-metadata' : ''}`;
  return String(seahash(new TextEncoder().encode(name)));
}

function readHistory(
  dir: string,
  byName: Map<string, { network: ImportNetwork; own: Set<string> }>,
  buffers: Map<string, ImportBuffer>,
  report: SourceReport,
): ImportMessage[] {
  const out: ImportMessage[] = [];
  const skip = (why: string): void => {
    report.skipped.set(why, (report.skipped.get(why) ?? 0) + 1);
  };
  const orphans = { files: 0, lines: 0 };
  let unreadable = 0;

  for (const file of fs.readdirSync(dir).toSorted()) {
    if (!file.endsWith('.json.gz')) continue;
    const hash = file.slice(0, -'.json.gz'.length);
    let rows: Json[];
    try {
      const parsed: unknown = JSON.parse(
        zlib.gunzipSync(fs.readFileSync(path.join(dir, file))).toString('utf8'),
      );
      rows = Array.isArray(parsed) ? parsed.map(obj) : [];
    } catch {
      unreadable += 1;
      continue;
    }
    // Every line in a file has the file's own target; the server it was on is
    // only in the file's name, hashed.
    const first = rows.map((row) => targetOf(row)).find(Boolean);
    if (!first) continue; // the server's own window, the logs, the highlights
    const owner = [...byName].find(
      ([name]) => historyName(name, first.normalized, first.channel) === hash,
    );
    if (!owner) {
      orphans.files += 1;
      orphans.lines += rows.length;
      continue;
    }
    const { network } = owner[1];
    const own = { nick: network.nick, all: owner[1].own };
    const key = bufferKey(network.id, first.normalized);
    if (!buffers.has(key)) {
      // Not in config.toml: a channel joined by hand, or a DM. Which DMs open
      // is for the user's choice of DMs to say.
      buffers.set(key, { networkId: network.id, target: first.raw, open: !first.channel });
    }
    const buffer = buffers.get(key)!;
    const marker = historyName(owner[0], first.normalized, first.channel, true);
    const readAt = readMarker(path.join(dir, `${marker}.json`));
    if (readAt) buffer.readAt = readAt;

    for (const row of rows) {
      const time = new Date(str(row.server_time));
      if (Number.isNaN(time.getTime())) {
        skip('no time');
        continue;
      }
      const body = messageFromRow(row, buffer.target, own);
      if ('skipped' in body) {
        if (body.skipped) skip(body.skipped);
        continue;
      }
      const iso = time.toISOString();
      if (!(buffer.lastAt! >= iso)) buffer.lastAt = iso;
      out.push({ ...body, buffer, time: iso });
    }
  }

  if (orphans.files) {
    report.warnings.push(
      `${orphans.lines.toLocaleString('en-US')} lines in ${orphans.files} history files were ` +
        "left out: they belong to servers that aren't in config.toml under the same name, or " +
        'to networks reached through a bouncer',
    );
  }
  if (unreadable) report.warnings.push(`${unreadable} history files could not be read`);
  // Oldest first across every buffer. The sort is stable, so lines with the
  // same time keep the order Halloy had them in.
  return out.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
}

function readMarker(file: string): string | null {
  try {
    const time = new Date(str(obj(JSON.parse(fs.readFileSync(file, 'utf8'))).read_marker));
    return Number.isNaN(time.getTime()) ? null : time.toISOString();
  } catch {
    return null;
  }
}

function targetOf(row: Json): { normalized: string; raw: string; channel: boolean } | null {
  const target = obj(row.target);
  const channel = obj(obj(target.Channel).channel);
  const query = obj(obj(target.Query).query);
  const names = target.Channel ? channel : target.Query ? query : null;
  if (!names || !str(names.normalized)) return null;
  // A line sent to the channel's ops has their prefix on the name: @#chan.
  const prefixes = Array.isArray(names.prefixes) ? names.prefixes.length : 0;
  return {
    normalized: str(names.normalized),
    raw: str(names.raw).slice(prefixes) || str(names.normalized),
    channel: Boolean(target.Channel),
  };
}

/** `<prefixes> nick!user@host`, as Halloy writes a user (user.rs). */
function userOf(value: unknown): { nick: string; userhost: string | null } | null {
  const text = str(value);
  // Before 2025.12 there was no space, and the prefixes ran into the nick.
  const mask = text.includes(' ')
    ? text.slice(text.indexOf(' ') + 1)
    : text.replace(/^[~&!@%+]+/, '');
  const nick = mask.split(/[!@]/, 1)[0]!;
  return nick ? { nick, userhost: mask.includes('!') ? mask : null } : null;
}

const CTCP = '\u0001';

const nickOf = (value: unknown): string => str(value) || str(obj(value).raw);

/** A stored line as a message, or why it isn't one. An empty why is not counted. */
export function messageFromRow(
  row: Json,
  target: string,
  own: { nick: string; all: ReadonlySet<string> },
): MessageBody | { skipped: string } {
  // Halloy keeps the words of a message somebody took back.
  if (row.redaction) return { skipped: 'redacted' };
  const kind = Object.values(obj(row.target))[0];
  const source = obj(obj(kind).source);
  const text = str(row.text);
  const isSelf = (nick: string): boolean => own.all.has(fold(nick));
  const ids = { msgid: str(row.id) || null, replyMsgid: str(row.reply_to) || null };

  if ('User' in source || 'Action' in source) {
    const user = userOf(source.User ?? source.Action);
    if (!user) return { skipped: 'no sender' };
    // Halloy says which lines were this user's. Their nick then is anyone's now.
    const self = row.direction === 'Sent' || row.is_echo === true;
    // What was sent, where Halloy kept it: the drawn text has lost its colours.
    const command = obj(row.command);
    const args = command.Msg ?? command.Notice;
    const sent = Array.isArray(args) ? str(args[1]) : '';
    const action = sent.startsWith(`${CTCP}ACTION`)
      ? sent.slice(7).replace(/^ /, '').split(CTCP, 1)[0]!
      : null;
    if ('Action' in source) {
      const drawn = text.startsWith(`${user.nick} `) ? text.slice(user.nick.length + 1) : text;
      return { ...user, ...ids, self, type: 'action', text: action ?? drawn };
    }
    const type = 'Notice' in command ? 'notice' : 'message';
    return { ...user, ...ids, self, type, text: sent && action === null ? sent : text };
  }

  if ('Internal' in source) return { skipped: '' }; // "connection to server lost"
  // Long ago the kind was all there was, and who it was is only in the sentence.
  const details = obj(source.Server);
  const event = str(source.Server) || str(details.kind);
  const nick = nickOf(details.nick) || (/^(?:[→←] )?(\S+) /.exec(text)?.[1] ?? '');
  if (!event || !nick) return { skipped: event || 'server notes' };
  const base = { nick, self: isSelf(nick), userhost: null as string | null };
  const change = obj(details.change);

  switch (event) {
    case 'join': {
      const host = /^\S+ \S+ \((\S+)\) /.exec(text)?.[1];
      return { ...base, type: 'join', userhost: host ? `${nick}!${host}` : null };
    }
    case 'part': {
      const reason = /has left the channel \((.*)\)$/s.exec(text)?.[1];
      return {
        ...base,
        type: 'part',
        text: reason && fold(reason) !== fold(target) ? reason : null,
      };
    }
    case 'quit':
      return { ...base, type: 'quit', text: /has quit \((.*)\)$/s.exec(text)?.[1] ?? null };
    case 'changenick': {
      const newNick = nickOf(change.Nick) || (/now known as (\S+)$/.exec(text)?.[1] ?? '');
      return newNick ? { ...base, type: 'nick', extra: { newNick } } : { skipped: 'unreadable' };
    }
    case 'changehost': {
      // `change` came with 2025.12, and is empty when the old host wasn't known.
      const drawn = /changed host to (?:(\S+)@)?(\S+)$/.exec(text);
      const newHost = (Array.isArray(change.Host) ? str(change.Host[1]) : '') || (drawn?.[2] ?? '');
      const newIdent = drawn?.[1] ?? '';
      return newHost
        ? { ...base, type: 'chghost', extra: { newIdent, newHost } }
        : { skipped: 'unreadable' };
    }
    case 'kick': {
      const drawn = /(\S+) ha(?:s|ve) been kicked by /.exec(text)?.[1] ?? '';
      const kicked = nickOf(change.Nick) || (drawn === 'You' ? own.nick : drawn);
      if (!kicked) return { skipped: 'unreadable' };
      const extra = { kicked, selfKicked: isSelf(kicked) };
      return { ...base, type: 'kick', text: /\((.*)\)$/s.exec(text)?.[1] ?? null, extra };
    }
    case 'changetopic': {
      const topic = text.endsWith(' cleared the topic')
        ? ''
        : /changed the topic to (.*)$/s.exec(text)?.[1];
      return topic === undefined
        ? { skipped: 'unreadable' }
        : { ...base, type: 'topic', text: topic };
    }
    case 'changemode': {
      const [modes, ...args] = (/sets mode (.+)$/s.exec(text)?.[1] ?? '')
        .split(' ')
        .filter(Boolean);
      if (!modes || !isChannel(target)) return { skipped: 'unreadable' };
      const said = [modes, ...args].join(' ');
      return { ...base, type: 'mode', text: said, extra: { modes: parseModes(modes, args) } };
    }
    default:
      return { skipped: event };
  }
}

const bufferKey = (networkId: number, target: string): string =>
  `${networkId} ${fold(target.toLowerCase())}`;
const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const obj = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v) => typeof v === 'string') : [];
