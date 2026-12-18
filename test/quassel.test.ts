// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { writeArchive, type WriteOptions } from '../src/archive.ts';
import { chooseOpenDms } from '../src/dms.ts';
import {
  countQuasselMessages,
  listQuasselUsers,
  messagesFromRow,
  openQuassel,
  readQuassel,
} from '../src/sources/quassel.ts';
import { scratchDir, unzip } from './convert.ts';
import { T, writeQuasselFixture } from './quasselFixture.ts';

const dir = scratchDir();
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const NOW = new Date('2026-12-17T12:00:00.000Z');

function fixture(opts: { seconds?: boolean } = {}): string {
  const file = path.join(fs.mkdtempSync(path.join(dir, 'run-')), 'quassel-storage.sqlite');
  writeQuasselFixture(file, opts);
  return file;
}

async function contents(opts: Partial<WriteOptions> = {}, fx: { seconds?: boolean } = {}) {
  const file = fixture(fx);
  const db = openQuassel(file);
  const read = readQuassel(db, 'alice');
  const out = `${file}.lurk`;
  const result = await writeArchive(out, read.source, {
    messages: true,
    keepEvents: true,
    now: NOW,
    ...opts,
  });
  db.close();
  const files = await unzip(out);
  const data = JSON.parse(files.get('data.json')!);
  const messages = (files.get('messages.ndjson') ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((row) => ({ ...row, extra: row.extra ? JSON.parse(row.extra) : null }));
  return { ...read, result, data, messages };
}

describe('Quassel database', () => {
  it('lists the users, and refuses what is not one', () => {
    const db = openQuassel(fixture());
    expect(listQuasselUsers(db)).toEqual(['alice', 'bob']);
    expect(() => readQuassel(db, 'carol')).toThrow('no Quassel user named carol');
    expect(countQuasselMessages(db, 'alice')).toBe(1);
    expect(countQuasselMessages(db, 'nobody')).toBe(0);
    db.close();
    const not = path.join(dir, 'not.sqlite');
    fs.writeFileSync(not, 'hello');
    expect(() => openQuassel(not)).toThrow("can't be read as a Quassel database");
    const old = fixture();
    const edit = new DatabaseSync(old);
    edit.exec('DROP TABLE identity_nick');
    edit.close();
    expect(() => openQuassel(old)).toThrow('from a Quassel too old to read');
  });

  it("takes the user's usable networks and nobody else's", async () => {
    const { data, report } = await contents();
    expect(data.networks).toMatchObject([
      {
        name: 'libera',
        host: 'irc.libera.chat',
        port: 6697,
        tls: 1,
        nick: 'Alice',
        username: 'alice',
        realname: 'Alice A',
        server_password: 'srv pass',
        sasl_account: 'alice',
        sasl_password: 'hunter 2',
        connect_commands:
          'PRIVMSG NickServ :IDENTIFY nickpw\nMODE Alice +g\nPRIVMSG Q :hi there\nCAP REQ :x\n' +
          'WAIT 600\nWAIT 100\nJOIN #late,#later key\nnickserv identify pw\n' +
          'PRIVMSG bot :\u0001VERSION\u0001\nUMODE +x',
        client_cert: null,
        autoconnect: 1,
      },
      {
        name: 'certnet',
        nick: 'acert',
        username: 'acert',
        realname: 'Alice C',
        tls: 1,
        sasl_account: null,
        connect_commands: null,
        client_cert: '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n',
        client_key: '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n',
        autoconnect: 0,
      },
      { name: 'plain', port: 7000, tls: 0, client_cert: null, server_password: null },
    ]);
    expect(data.networks).toHaveLength(3);
    const said = report.warnings.join('\n');
    expect(said).toContain('empty: it has no server');
    expect(said).toContain('libera: it has 2 servers. Lurker takes the first, irc.libera.chat');
    expect(said).toContain(
      'libera: connect commands left out, add them again in Lurker: a line that is not a command, /setkey, /wait',
    );
    expect(JSON.stringify(data)).not.toContain('hunter2');
    expect(said).toContain('certnet: it connected through a proxy');
    expect(said).toContain("certnet: Quassel did not check this server's certificate");
    expect(said).not.toContain('libera: Quassel did not check');
    expect(said).toContain('plain: its client certificate was left out');
    expect(said).not.toContain('bob');
  });

  it('opens joined channels, keeps left ones closed, and carries the read marker', async () => {
    const { data } = await contents();
    expect(data.buffers).toMatchObject([
      { target: '#Lurker', kind: 'channel', state: 'open', autojoin: 1, key: 'sekrit' },
      { target: '#gone', kind: 'channel', state: 'closed', autojoin: 0 },
      { target: 'Carol', kind: 'dm', state: 'open' },
      { target: 'Erin', kind: 'dm', state: 'open' },
      { target: '#plain', kind: 'channel', state: 'open', autojoin: 1 },
    ]);
    expect(data.buffers).toHaveLength(5);
    const db = openQuassel(fixture());
    const { source } = readQuassel(db, 'alice');
    db.close();
    const lurker = source.buffers.find((b) => b.target === '#Lurker')!;
    // Read up to "hi dave", the fourth line.
    expect(lurker.readAt).toBe('2026-12-10T13:00:03.000Z');
    expect(source.buffers.find((b) => b.target === 'Carol')!.readAt).toBeUndefined();
    chooseOpenDms(source.buffers, 'recent', NOW);
    const open = Object.fromEntries(source.buffers.map((b) => [b.target, b.open]));
    expect(open).toMatchObject({ Carol: true, Erin: false });
  });
});

describe('Quassel history', () => {
  it('writes each line as Lurker has it, in the order the core kept them', async () => {
    const { messages, report } = await contents();
    expect(messages.map((m) => [m.target, m.type, m.nick, m.text])).toEqual([
      ['Erin', 'message', 'Erin', 'long ago'],
      ['#Lurker', 'join', 'dave', null],
      ['#Lurker', 'message', 'dave', 'hello'],
      ['#Lurker', 'message', 'Alice', 'hi dave'],
      ['#Lurker', 'action', 'Alice', 'waves'],
      ['#Lurker', 'notice', 'dave', 'a notice'],
      ['#Lurker', 'topic', 'dave', 'the "new" topic'],
      ['#Lurker', 'mode', 'ChanServ', '+o-b dave *!*@x'],
      ['#Lurker', 'kick', 'op', 'bye now'],
      ['#Lurker', 'kick', 'Alice', null],
      ['#Lurker', 'nick', 'dave', null],
      // A change of case alone is still somebody's nick change.
      ['#Lurker', 'nick', 'zed', null],
      ['#Lurker', 'part', 'dave2', null],
      ['#Lurker', 'quit', 'zed', 'gone fishing'],
      ['#Lurker', 'quit', 'ann', 'a.example b.example'],
      ['#Lurker', 'quit', 'ben', 'a.example b.example'],
      ['#Lurker', 'join', 'ann', null],
      ['#Lurker', 'join', 'ben', null],
      ['#gone', 'message', 'dave', 'left this one'],
      ['Carol', 'message', 'Carol', 'hey'],
      ['Carol', 'message', 'Alice', 'yo'],
      ['#plain', 'message', 'dave', 'plain talk'],
    ]);
    expect(Object.fromEntries(report.skipped)).toEqual({
      'own nick change': 1,
      'no time': 1,
      'from someone ignored': 1,
    });
  });

  it('carries who, whose, and the details of each event', async () => {
    const { messages } = await contents();
    const said = (text: string) => messages.find((m) => m.text === text);
    expect(said('hello')).toMatchObject({ userhost: 'dave!d@h', self: 0 });
    expect(said('hi dave')).toMatchObject({ userhost: 'Alice!alice@host', self: 1 });
    expect(said('waves')).toMatchObject({ userhost: null, self: 1 });
    expect(said('yo')).toMatchObject({ self: 1 });
    const kicks = messages.filter((m) => m.type === 'kick');
    expect(kicks[0]).toMatchObject({ self: 0, extra: { kicked: 'Alice_', selfKicked: true } });
    expect(kicks[1]).toMatchObject({ self: 1, extra: { kicked: 'dave', selfKicked: false } });
    expect(messages.find((m) => m.type === 'nick')?.extra).toEqual({ newNick: 'dave2' });
    expect(messages.find((m) => m.type === 'mode')?.extra.modes).toEqual([
      { mode: '+o', param: 'dave', kind: 'prefix' },
      { mode: '-b', param: '*!*@x', kind: 'list' },
    ]);
    expect(messages.find((m) => m.nick === 'ann')).toMatchObject({ userhost: 'ann!a@h' });
  });

  it('reads times as milliseconds, or as seconds from an older core', async () => {
    const now = await contents();
    expect(now.messages[1].time).toBe('2026-12-10T13:00:01.000Z');
    expect(now.messages[0].time).toBe('2026-01-05T12:00:00.000Z');
    const old = await contents({}, { seconds: true });
    expect(old.messages[1].time).toBe('2026-12-10T13:00:01.000Z');
    expect(old.messages).toHaveLength(now.messages.length);
  });

  it('leaves out what was never a line of chat, without counting it', () => {
    const buffer = { networkId: 1, target: '#c', open: true };
    expect(messagesFromRow(T.server, 'srv', 'hello', buffer)).toEqual({ skipped: '' });
    expect(messagesFromRow(T.topic, '', 'Topic for #c is "x"', buffer)).toEqual({ skipped: '' });
    expect(messagesFromRow(T.plain, '', 'hello', buffer)).toEqual({ skipped: 'no sender' });
    expect(messagesFromRow(T.mode, 'a!b@c', 'a +i', buffer)).toEqual({ skipped: 'user mode' });
    expect(messagesFromRow(T.netsplitQuit, '', 'a b', buffer)).toEqual({ skipped: 'unreadable' });
  });
});

describe('Quassel from the command line', () => {
  it('converts', () => {
    const file = fixture();
    const out = `${file}.lurk`;
    const cli = path.join(import.meta.dirname, '../src/cli.ts');
    const run = (...args: string[]): string =>
      execFileSync(process.execPath, [cli, 'quassel', file, '-o', out, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    expect(() => run()).toThrow('say which user with --user: alice, bob');
    const said = run('--user', 'alice');
    expect(said).toContain('3 networks, 5 buffers');
  });
});
