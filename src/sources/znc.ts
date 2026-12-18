// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// ZNC, from its data folder: configs/znc.conf for users, networks and channels,
// each module's .registry for logins, and the log module's files for history.
// Read against ZNC's own source at 512d3523 (2026-07-03): src/IRCNetwork.cpp,
// src/Chan.cpp, src/Server.cpp, src/ZNCString.cpp (MCString), modules/log.cpp,
// sasl.cpp, nickserv.cpp, perform.cpp, cert.cpp.
//
// ZNC keeps no history itself: the buffer it plays back is short and encrypted.
// The log module's text files are the history, and only with it loaded.

import fs from 'node:fs';
import path from 'node:path';
import { decodeText, fold, isChannel, parseModes } from '../irc.ts';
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

/** A block of znc.conf: its own settings, and the blocks inside it. */
export interface Block {
  /** Lowercased names; a setting can be given more than once. */
  values: Map<string, string[]>;
  blocks: { tag: string; name: string; block: Block }[];
}

export function parseConf(text: string): Block {
  const root: Block = { values: new Map(), blocks: [] };
  const stack = [root];
  let commented = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const here = stack.at(-1)!;
    if (commented || line.startsWith('/*')) {
      commented = !line.endsWith('*/');
      continue;
    }
    if (!line || line.startsWith('//')) continue;
    const open = /^<([A-Za-z]+)(?:\s+(.*?))?\s*>$/.exec(line);
    if (open) {
      const block: Block = { values: new Map(), blocks: [] };
      here.blocks.push({ tag: open[1]!.toLowerCase(), name: open[2] ?? '', block });
      stack.push(block);
    } else if (/^<\/[A-Za-z]+>$/.test(line)) {
      if (stack.length > 1) stack.pop();
    } else {
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim().toLowerCase();
      here.values.set(key, [...(here.values.get(key) ?? []), line.slice(eq + 1).trim()]);
    }
  }
  return root;
}

const one = (block: Block, key: string): string => block.values.get(key)?.[0] ?? '';
/** As CString::ToBool has it: anything but nothing, zeroes and these words. */
export const isTrue = (value: string): boolean =>
  value.trim().replace(/^0+|0+$/g, '') !== '' && !/^(false|off|no|n)$/i.test(value.trim());
const inside = (block: Block, tag: string): { name: string; block: Block }[] =>
  block.blocks.filter((child) => child.tag === tag);

function readConf(dir: string): Block {
  const file = path.join(dir, 'configs', 'znc.conf');
  try {
    return parseConf(fs.readFileSync(file, 'utf8'));
  } catch {
    throw new SourceError(
      `${file} can't be read. Give it ZNC's own folder, the one with configs in it: ~/.znc`,
    );
  }
}

export function listZncUsers(dir: string): string[] {
  return inside(readConf(dir), 'user').map((user) => user.name);
}

/** A module's saved settings (MCString::WriteToDisk): `key value`, with every
 *  byte that isn't a letter or digit written as %hh; */
export function readRegistry(file: string): Map<string, string> {
  const out = new Map<string, string>();
  let text: string;
  try {
    text = fs.readFileSync(file, 'latin1');
  } catch {
    return out;
  }
  const decode = (value: string): string =>
    decodeText(
      Buffer.from(
        value.replace(/%([0-9a-fA-F]{2});/g, (_all, hex: string) =>
          String.fromCharCode(parseInt(hex, 16)),
        ),
        'latin1',
      ),
    );
  for (const line of text.split('\n')) {
    if (!line) continue;
    const [key, value = ''] = line.split(' ', 2);
    out.set(decode(key!), decode(value));
  }
  return out;
}

export interface ZncRead {
  source: ImportSource;
  report: SourceReport;
  /** Log files found: none means the log module was never loaded. */
  messageCount: number;
}

interface Window {
  buffer: ImportBuffer;
  /** Its log files, by day: `2026-12-18` to the files. More than one when the
   *  log module was loaded in two places, or two folders are one buffer. */
  days: Map<string, string[]>;
  own: Set<string>;
}

export function readZnc(dir: string, username: string, opts: { timezone?: string } = {}): ZncRead {
  const conf = readConf(dir);
  const user = inside(conf, 'user').find((u) => u.name === username)?.block;
  if (!user) throw new SourceError(`no ZNC user named ${username}`);
  // The name is a folder name from here on.
  if (!/^[\w.@-]+$/.test(username) || username.startsWith('.')) {
    throw new SourceError(`${username} is not a name ZNC would give a user`);
  }
  const userDir = path.join(dir, 'users', username);
  const zone = opts.timezone || one(user, 'timezone') || localZone();
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
  } catch {
    throw new SourceError(`${zone} is not a time zone. --timezone takes one like Europe/Berlin`);
  }

  const report: SourceReport = { warnings: [], skipped: new Map() };
  const networks: ImportNetwork[] = [];
  // `LoadModule = log <a path, a time format>`: files this doesn't know to find.
  const logArgs = (from: Block): boolean =>
    (from.values.get('loadmodule') ?? []).some((line) => /^log\s+\S/.test(line));
  let customLog = logArgs(conf) || logArgs(user);
  const windows: Window[] = [];
  const detached: string[] = [];

  for (const { name, block } of inside(user, 'network')) {
    const id = networks.length + 1;
    const safe = /^[\w.-]+$/.test(name) && !name.startsWith('.');
    const netDir = safe ? path.join(userDir, 'networks', name) : null;
    const network = readNetwork(id, name, username, user, block, userDir, netDir, report.warnings);
    if (!network) continue;
    networks.push(network);
    // Each as ZNC picks it: the network's own, else the user's. Not the user's
    // as well: on a network with another nick, theirs may be somebody else.
    const altnick = one(block, 'altnick') || one(user, 'altnick') || cleanName(username);
    const own = new Set([network.nick, altnick].map(fold));
    customLog ||= logArgs(block);
    const byKey = new Map<string, Window>();
    for (const chan of inside(block, 'chan')) {
      // A name with no prefix is a # channel (CChan's constructor).
      const target = isChannel(chan.name) ? chan.name : `#${chan.name}`;
      // Disabled is a channel ZNC stopped joining: kept, and not joined.
      const joined = !isTrue(one(chan.block, 'disabled'));
      const buffer: ImportBuffer = {
        networkId: id,
        target,
        open: joined,
        autojoin: joined,
        key: one(chan.block, 'key') || null,
      };
      byKey.set(windowKey(target), { buffer, days: new Map(), own });
      if (isTrue(one(chan.block, 'detached'))) detached.push(`${target} (${name})`);
    }
    // The log module can be loaded for everybody, for the user or for the
    // network, and each keeps its files in its own place.
    const logDirs = [
      path.join(dir, 'moddata', 'log', username, name),
      path.join(userDir, 'moddata', 'log', name),
      ...(netDir ? [path.join(netDir, 'moddata', 'log')] : []),
    ];
    for (const logDir of safe ? logDirs : []) {
      for (const stored of subfolders(logDir)) {
        if (stored === 'status') continue; // "Connected to IRC"
        const key = windowKey(stored);
        if (!byKey.has(key)) {
          // A channel that was left, or a DM. Which DMs open is for the
          // user's choice of DMs to say.
          const buffer = { networkId: id, target: stored, open: !isChannel(stored) };
          byKey.set(key, { buffer, days: new Map(), own });
        }
        const window = byKey.get(key)!;
        for (const file of fs.readdirSync(path.join(logDir, stored))) {
          const day = /^(\d{4}-\d{2}-\d{2})\.log$/.exec(file)?.[1];
          if (!day) continue;
          window.days.set(day, [...(window.days.get(day) ?? []), path.join(logDir, stored, file)]);
        }
      }
    }
    windows.push(...byKey.values());
  }
  if (networks.length === 0) throw new SourceError(`${username} has no networks Lurker can use`);
  if (customLog) {
    report.warnings.push(
      'The log module was given a path or a time format of its own. Only logs in its ' +
        'usual layout are read, so history may be missing',
    );
  }
  if (detached.length) {
    report.warnings.push(
      `Detached in ZNC, ordinary open channels in Lurker: ${detached.join(', ')}`,
    );
  }

  const skip = (why: string): void => {
    report.skipped.set(why, (report.skipped.get(why) ?? 0) + 1);
  };
  let files = 0;
  for (const window of windows) {
    for (const day of window.days.values()) files += day.length;
    const lastDay = [...window.days.keys()].toSorted().at(-1);
    if (!lastDay) continue;
    // A DM's real name is in the lines the other person sent: the folder's is
    // lowercased. And when it was last used, for choosing which DMs open.
    const lines = readDay({ ...window, own: new Set(window.own) }, lastDay, zone, () => {});
    const last = lines.at(-1);
    if (last) window.buffer.lastAt = last.time;
    if (!isChannel(window.buffer.target)) {
      const theirs = lines.find((line) => windowKey(line.nick) === windowKey(window.buffer.target));
      if (theirs) window.buffer.target = theirs.nick;
    }
  }
  if (files)
    report.warnings.push(`Times in the logs were read as ${zone} time. --timezone changes that`);

  function* messages(): Generator<ImportMessage> {
    const days = [...new Set(windows.flatMap((window) => [...window.days.keys()]))].toSorted();
    // A day at a time, so years of logs are never all in memory. Oldest first
    // across every buffer; the sort is stable, and the logs are to the second.
    for (const day of days) {
      const lines = windows
        .filter((window) => window.days.has(day))
        .flatMap((window) => readDay(window, day, zone, skip));
      yield* lines.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
    }
  }

  return {
    source: { username, networks, buffers: windows.map((window) => window.buffer), messages },
    report,
    messageCount: files,
  };
}

function subfolders(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .toSorted();
  } catch {
    return [];
  }
}

function readNetwork(
  id: number,
  name: string,
  username: string,
  user: Block,
  block: Block,
  userDir: string,
  netDir: string | null,
  warnings: string[],
): ImportNetwork | null {
  const servers = block.values.get('server') ?? [];
  // `host [+]port [password]`; the + is TLS (CServer::Parse).
  const [host = '', port = '', ...pass] = (servers[0] ?? '').split(' ').filter(Boolean);
  if (!host || host.startsWith('unix:')) {
    warnings.push(`${name}: it has no server Lurker can connect to, so it was left out`);
    return null;
  }
  const own = (key: string): string => one(block, key) || one(user, key);
  // With no nick set anywhere ZNC uses the login name (CUser::GetNick).
  const nick = own('nick') || cleanName(username);
  const tls = port.startsWith('+');
  if (servers.length > 1) {
    warnings.push(`${name}: it has ${servers.length} servers. Lurker takes the first, ${host}`);
  }
  // A module that was unloaded leaves its settings behind: only what is loaded
  // still does anything.
  const loaded = (from: Block, module: string): boolean =>
    (from.values.get('loadmodule') ?? []).some((line) => line.split(' ', 1)[0] === module);
  const registry = (module: string): Map<string, string> =>
    netDir && loaded(block, module)
      ? readRegistry(path.join(netDir, 'moddata', module, '.registry'))
      : new Map();
  const words: Record<string, string> = {
    nick,
    defnick: nick,
    altnick: own('altnick') || cleanName(username),
    ident: own('ident') || cleanName(username),
    user: username,
    realname: own('realname'),
    network: name,
  };
  const expand = (line: string): string =>
    line.replace(/%([a-z]+)%/g, (all, word: string) => words[word] ?? all);

  const commands: string[] = [];
  const nickserv = registry('nickserv');
  if (nickserv.get('Password')) {
    const command = nickserv.get('IdentifyCmd') || 'NICKSERV IDENTIFY {password}';
    commands.push(command.replaceAll('{password}', () => nickserv.get('Password')!));
  }
  // Already raw lines: the module turns "/msg" into PRIVMSG when one is added.
  const perform = (registry('perform').get('Perform') ?? '').split('\n').filter(Boolean);
  commands.push(...perform.map(expand));

  const network: ImportNetwork = {
    id,
    name,
    host,
    port: Number(port) || (tls ? 6697 : 6667),
    tls,
    nick,
    username: own('ident') || nick,
    realname: own('realname') || nick,
    serverPassword: pass.join(' ') || null,
    connectCommands: commands.join('\n') || null,
    autoconnect: one(block, 'ircconnectenabled') ? isTrue(one(block, 'ircconnectenabled')) : true,
  };

  const sasl = registry('sasl');
  const mechanisms = (sasl.get('mechanisms') ?? '').toUpperCase().split(/\s+/).filter(Boolean);
  const pem =
    (netDir && loaded(block, 'cert')
      ? readFile(path.join(netDir, 'moddata', 'cert', 'user.pem'))
      : null) ??
    (loaded(user, 'cert') ? readFile(path.join(userDir, 'moddata', 'cert', 'user.pem')) : null);
  if (pem && !tls) {
    warnings.push(`${name}: ${NO_CERT_WITHOUT_TLS}`);
  } else if (pem) {
    const cert = pemBlocks(pem, 'CERTIFICATE');
    const key = pemBlocks(pem, 'PRIVATE KEY');
    if (cert && key) {
      network.clientCert = cert;
      network.clientKey = key;
    } else {
      warnings.push(`${name}: its client certificate can't be read. Add it in Lurker`);
    }
  }
  // With no mechanisms named the module tries EXTERNAL, then PLAIN.
  if (sasl.get('password') && (mechanisms.length === 0 || mechanisms.includes('PLAIN'))) {
    if (network.clientCert) {
      warnings.push(
        `${name}: it has a certificate and a password. ZNC tried the certificate first; ` +
          'Lurker signs in with the password',
      );
    }
    network.saslAccount = sasl.get('username') || nick;
    network.saslPassword = sasl.get('password')!;
  }
  if (tls && isTrue(one(block, 'trustallcerts'))) {
    warnings.push(
      `${name}: ZNC accepted any certificate from this server. If the certificate is ` +
        'self-signed, Lurker will refuse it until you allow that in the network settings',
    );
  }
  return network;
}

function readFile(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function pemBlocks(text: string, label: string): string | null {
  const blocks = text.match(/-----BEGIN ([A-Z ]+)-----[\s\S]*?-----END \1-----/g) ?? [];
  const wanted = blocks.filter((block) => block.split('\n', 1)[0]!.includes(label));
  return wanted.length ? `${wanted.join('\n')}\n` : null;
}

// --- logs ------------------------------------------------------------------

/** CUser::MakeCleanUserName. */
const cleanName = (username: string): string => username.split('@', 1)[0]!.replaceAll('.', '');

const localZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

const formats = new Map<string, Intl.DateTimeFormat>();
function formatFor(zone: string): Intl.DateTimeFormat {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formats.set(zone, format);
  }
  return format;
}

/** A wall-clock time in a zone, as UTC. An hour that happens twice, when the
 *  clocks go back, is the first of the two unless that is before `after`, the
 *  line above it in the log. */
export function zonedToUtc(day: string, clock: string, zone: string, after?: number): Date | null {
  const wanted = Date.parse(`${day}T${clock}Z`);
  if (Number.isNaN(wanted)) return null;
  const format = formatFor(zone);
  const shown = (at: number): number => {
    const part = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
    return Date.parse(
      `${part.year}-${part.month}-${part.day}T${part.hour}:${part.minute}:${part.second}Z`,
    );
  };
  // What the zone's clock shows at a guess says how far off the guess is.
  let at = wanted;
  for (let i = 0; i < 3; i++) at -= shown(at) - wanted;
  if (after !== undefined && at < after && shown(at + 3_600_000) === wanted) at += 3_600_000;
  return new Date(at);
}

function readDay(
  window: Window,
  day: string,
  zone: string,
  skip: (why: string) => void,
): ImportMessage[] {
  const files = window.days.get(day) ?? [];
  if (files.length === 1) return readFileLines(window, files[0]!, day, zone, skip);
  // Two files for one day are two halves of it, two spellings of one name, or
  // the log module loaded twice and writing every line to both.
  const lines: ImportMessage[] = [];
  const seen = new Map<string, number>();
  for (const file of files) {
    const before = new Map(seen);
    for (const line of readFileLines(window, file, day, zone, skip)) {
      const key = JSON.stringify([line.time, line.type, line.nick, line.text, line.extra]);
      const had = before.get(key) ?? 0;
      if (had > 0) {
        before.set(key, had - 1);
        continue;
      }
      lines.push(line);
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  }
  return lines.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
}

function readFileLines(
  window: Window,
  file: string,
  day: string,
  zone: string,
  skip: (why: string) => void,
): ImportMessage[] {
  const out: ImportMessage[] = [];
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    return out;
  }
  const { buffer, own } = window;
  const dm = !isChannel(buffer.target);
  let last: number | undefined;
  let from = 0;
  while (from < bytes.length) {
    let to = bytes.indexOf(10, from);
    if (to < 0) to = bytes.length;
    // No declared encoding: old lines are often Latin-1.
    const line = decodeText(bytes.subarray(from, to)).replace(/\r$/, '');
    from = to + 1;
    if (!line) continue;
    // The module's own timestamp. A log with another format can't be placed.
    const stamped = /^\[(\d{2}:\d{2}:\d{2})\] (.*)$/s.exec(line);
    const time = stamped && zonedToUtc(day, stamped[1]!, zone, last);
    if (!stamped || !time) {
      skip('no time');
      continue;
    }
    last = time.getTime();
    const body = messageFromLine(stamped[2]!, buffer.target);
    if ('skipped' in body) {
      skip(body.skipped);
      continue;
    }
    // In a DM, whoever isn't the other person is this user, under any nick.
    const self = dm ? windowKey(body.nick) !== windowKey(buffer.target) : own.has(fold(body.nick));
    const extra =
      body.type === 'kick' && body.extra
        ? { ...body.extra, selfKicked: own.has(fold(String(body.extra.kicked))) }
        : body.extra;
    out.push({ ...body, self, extra, buffer, time: time.toISOString() });
    // The user's new nick is theirs from here on.
    if (body.type === 'nick' && own.has(fold(body.nick)) && body.extra?.newNick) {
      own.add(fold(String(body.extra.newNick)));
    }
  }
  return out;
}

/** A line as the log module wrote it (modules/log.cpp), without its time. */
export function messageFromLine(line: string, target: string): MessageBody | { skipped: string } {
  let m: RegExpExecArray | null;
  if ((m = /^<([^>\s]+)> (.*)$/s.exec(line))) return { type: 'message', nick: m[1]!, text: m[2]! };
  if ((m = /^-([^\s]+?)- (.*)$/s.exec(line))) return { type: 'notice', nick: m[1]!, text: m[2]! };
  if ((m = /^\* (\S+) (.*)$/s.exec(line))) return { type: 'action', nick: m[1]!, text: m[2]! };
  if (!line.startsWith('*** ')) return { skipped: 'unreadable' };
  const event = line.slice(4);

  if ((m = /^Joins: (\S+) \((\S*)\)(?: (\S+))?$/.exec(event))) {
    const extra = m[3] ? { account: m[3] } : null;
    return { type: 'join', nick: m[1]!, userhost: `${m[1]}!${m[2]}`, extra };
  }
  if ((m = /^(Parts|Quits): (\S+) \((\S*)\) \((.*)\)$/s.exec(event))) {
    const type = m[1] === 'Parts' ? 'part' : 'quit';
    return { type, nick: m[2]!, userhost: `${m[2]}!${m[3]}`, text: m[4] || null };
  }
  if ((m = /^(\S+) is now known as (\S+)$/.exec(event))) {
    return { type: 'nick', nick: m[1]!, extra: { newNick: m[2]! } };
  }
  if ((m = /^(\S+) was kicked by (\S+) \((.*)\)$/s.exec(event))) {
    return { type: 'kick', nick: m[2]!, text: m[3] || null, extra: { kicked: m[1]! } };
  }
  if ((m = /^(\S+) changes topic to '(.*)'$/s.exec(event))) {
    return { type: 'topic', nick: m[1]!, text: m[2]! };
  }
  if ((m = /^(\S+) sets mode: (.*)$/s.exec(event))) {
    const [modes, ...args] = m[2]!.split(' ').filter(Boolean);
    if (!modes || !isChannel(target)) return { skipped: 'user mode' };
    const text = [modes, ...args].join(' ');
    return { type: 'mode', nick: m[1]!, text, extra: { modes: parseModes(modes, args) } };
  }
  return { skipped: 'unreadable' };
}

// The log module lowercases a window's name and swaps its slashes for dashes.
const windowKey = (target: string): string => fold(target.toLowerCase().replace(/[/\\]/g, '-'));
