// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { historyName } from '../src/sources/halloy.ts';
import { daysAgo } from './sojuFixture.ts';

const CONFIG = `
theme = "ferra"

[buffer.commands.aliases]
auth = "msg NickServ identify secret"

[proxy.socks5]
host = "127.0.0.1"
port = 9050

[servers.libera]
nickname = "Alice"
alt_nicks = ["Alice_"]
server = "irc.libera.chat"
channels = ["#Lurker", "#quiet"]
queries = ["Frank"]
password = "srvpass"
nick_password = "nickpw"
nick_identify_syntax = "nick-password"
umodes = "+i"
on_connect = ["/msg Q hi there", "/delay 3", "/raw MODE Alice +g", "/mode +R", "/auth", "/delay 1300", "/hs on", "/me waves", "/sysinfo"]

[servers.libera.channel_keys]
"#Lurker" = "sekrit"

[servers.libera.sasl.plain]
username = "alice"
password_file = "sasl.txt"

[servers.plain]
nick = "alice2"
server = "irc.plain.example"
port = 7000
use_tls = false
autoconnect = false
password_command = "pass show irc"
dangerously_accept_invalid_certs = true

[servers.plain.sasl.external]
cert = "both.pem"

[servers.certnet]
nickname = "alice3"
server = "irc.cert.example"

[servers.certnet.sasl.external]
cert = "both.pem"

[servers.web]
nickname = "alice"
server = "irc.web.example"
use_websocket = true

[servers.nohost]
nickname = "alice"
`;

const BOTH_PEM = `-----BEGIN PRIVATE KEY-----
KEY
-----END PRIVATE KEY-----
-----BEGIN CERTIFICATE-----
CERT
-----END CERTIFICATE-----
`;

type Row = Record<string, unknown>;

const names = (raw: string): Row => ({ normalized: raw.toLowerCase(), raw });
const dave = ' dave!d@h';
const event = (kind: string, nick: string | null, change: unknown = null): Row => ({
  Server: { kind, nick, change },
});

/** One server with history in two channels and three DMs, read markers, and a
 *  file from a server that isn't in the config any more. */
export function writeHalloyFixture(dir: string, dataDir = dir): void {
  fs.writeFileSync(path.join(dir, 'config.toml'), CONFIG);
  fs.writeFileSync(path.join(dir, 'sasl.txt'), 'hunter2\nsecond line\n');
  fs.writeFileSync(path.join(dir, 'both.pem'), BOTH_PEM);
  const history = path.join(dataDir, 'history');
  fs.mkdirSync(history, { recursive: true });

  const write = (server: string, raw: string, rows: Row[], readDays?: number): void => {
    const channel = raw.startsWith('#');
    const target = (source: Row): Row =>
      channel
        ? { Channel: { channel: { prefixes: [], ...names(raw) }, source } }
        : { Query: { query: names(raw), source } };
    const full = rows.map(({ days, source, ...rest }) => ({
      received_at: 0,
      server_time: daysAgo(days as number),
      direction: 'Received',
      target: target(source as Row),
      content: { Plain: rest.text },
      id: null,
      hidden_urls: [],
      is_echo: false,
      command: null,
      rerouted_from: null,
      ...rest,
    }));
    const name = historyName(server, raw.toLowerCase(), channel);
    const marker = historyName(server, raw.toLowerCase(), channel, true);
    fs.writeFileSync(path.join(history, `${name}.json.gz`), zlib.gzipSync(JSON.stringify(full)));
    if (readDays !== undefined) {
      const meta = { read_marker: daysAgo(readDays), last_triggers_unread: null };
      fs.writeFileSync(path.join(history, `${marker}.json`), JSON.stringify(meta));
    }
  };

  write(
    'libera',
    '#Lurker',
    [
      { days: 400, source: event('join', 'dave'), text: '→ dave (d@h) has joined the channel' },
      { days: 399, source: { User: dave }, text: 'old chat', id: 'm1' },
      {
        days: 398,
        source: event('kick', 'op', { Nick: 'Alice_' }),
        text: '← Alice_ has been kicked by op (bye)',
      },
      {
        days: 397,
        source: event('changetopic', 'dave'),
        text: 'dave changed the topic to the topic',
      },
      { days: 396, source: event('replytopic', null), text: 'topic is the topic' },
      { days: 395, source: { Internal: { Status: 'Error' } }, text: 'connection to server lost' },
      { days: 6, source: event('quit', 'dave'), text: '← dave (d@h) has quit (gone fishing)' },
      {
        days: 5,
        source: event('changemode', 'ChanServ'),
        text: 'ChanServ sets mode +o-b dave *!*@x',
      },
      {
        days: 4,
        source: { Action: ' Alice_' },
        text: 'Alice_ waves',
        is_echo: true,
        command: { Msg: ['#Lurker', '\u0001ACTION waves\u0001'] },
      },
      { days: 3.9, source: { Action: '@ dave!d@h' }, text: 'dave shrugs' },
      {
        days: 3.5,
        source: event('part', 'dave'),
        text: '← dave (d@h) has left the channel (#Lurker)',
      },
      {
        days: 3.4,
        source: event('part', 'dave'),
        text: '← dave (d@h) has left the channel (later)',
      },
      {
        days: 3.3,
        source: event('changenick', 'dave', { Nick: 'dave2' }),
        text: 'dave is now known as dave2',
      },
      {
        days: 3.2,
        source: event('changehost', 'dave', { Host: ['h', 'user/dave'] }),
        text: 'dave (d@h) changed host to d2@user/dave',
      },
      {
        days: 3,
        source: { User: '@ dave!d@h' },
        text: 'red text',
        command: { Msg: ['#Lurker', '\u000304red\u0003 text'] },
        reply_to: 'm1',
        id: 'm2',
      },
      { days: 2.5, source: { User: ' Alice' }, text: 'typed here', direction: 'Sent' },
      { days: 1.5, source: { User: ' Alice_!x@y' }, text: 'somebody else with her other nick' },
      { days: 1.4, source: event('changetopic', 'dave'), text: 'dave cleared the topic' },
      { days: 1, source: { User: dave }, text: 'newest', id: 'm3' },
      {
        days: 0.5,
        source: { User: dave },
        text: 'a notice',
        command: { Notice: ['#Lurker', 'a notice'] },
      },
      { days: 0.4, source: { User: dave }, text: 'no time', server_time: 'never' },
    ],
    2,
  );
  // As Halloy wrote these before 2025.12: no space after the prefixes, and
  // nothing but the sentence to say who an event was about.
  write('libera', '#gone', [
    { days: 60, source: { User: '@dave!d@h' }, text: 'from an op' },
    { days: 59, source: { User: '+erin' }, text: 'from a voice' },
    { days: 58.5, source: { Server: 'quit' }, text: '← erin (e@h) has quit (old style)' },
    {
      days: 58,
      source: { Server: { kind: 'changenick', nick: 'dave' } },
      text: 'dave is now known as dave9',
    },
    {
      days: 57,
      source: { Server: { kind: 'kick', nick: 'op' } },
      text: '← You have been kicked by op (out)',
    },
    { days: 56, source: event('changehost', 'dave'), text: 'dave changed host to d@new/host' },
    {
      days: 55,
      source: { User: dave },
      text: 'taken back',
      redaction: { from: 'dave', reason: null },
    },
    { days: 50, source: { User: dave }, text: 'left this one' },
  ]);
  // Its oldest line went to the ops alone, and is filed under the channel.
  const ops = { prefixes: ['@'], normalized: '#ops', raw: '@#ops' };
  fs.writeFileSync(
    path.join(history, `${historyName('libera', '#ops', true)}.json.gz`),
    zlib.gzipSync(
      JSON.stringify([
        {
          server_time: daysAgo(40),
          direction: 'Received',
          target: { Channel: { channel: ops, source: { User: dave } } },
          text: 'ops only',
        },
      ]),
    ),
  );
  write('libera', 'Carol[]', [
    { days: 20, source: { User: ' Carol[]!c@h' }, text: 'hey' },
    { days: 19, source: { User: ' Alice' }, text: 'yo', is_echo: true },
  ]);
  write('libera', 'Erin', [{ days: 200, source: { User: ' Erin!e@h' }, text: 'long ago' }]);
  write('gone-server', '#old', [
    { days: 10, source: { User: dave }, text: 'a server she removed' },
  ]);
  // The server's own window, which is not a buffer.
  fs.writeFileSync(
    path.join(history, `${historyName('libera', '', true).slice(0, 5)}1.json.gz`),
    zlib.gzipSync(
      JSON.stringify([{ target: { Server: { source: { Server: null } } }, text: 'x' }]),
    ),
  );
  fs.writeFileSync(path.join(history, '12345.json.gz'), 'not gzip');
}
