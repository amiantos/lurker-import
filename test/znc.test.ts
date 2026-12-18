// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { writeArchive, type WriteOptions } from '../src/archive.ts';
import { chooseOpenDms } from '../src/dms.ts';
import {
  isTrue,
  listZncUsers,
  messageFromLine,
  parseConf,
  readRegistry,
  readZnc,
  zonedToUtc,
} from '../src/sources/znc.ts';
import { scratchDir, unzip } from './convert.ts';
import { writeZncFixture } from './zncFixture.ts';

const dir = scratchDir();
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const NOW = new Date('2026-12-17T12:00:00.000Z');

function home(): string {
  const work = fs.mkdtempSync(path.join(dir, 'run-'));
  writeZncFixture(work);
  return work;
}

async function contents(opts: Partial<WriteOptions> = {}, timezone?: string) {
  const work = home();
  const read = readZnc(work, 'alice', { timezone });
  const file = path.join(work, 'out.lurk');
  const result = await writeArchive(file, read.source, {
    messages: true,
    keepEvents: false,
    now: NOW,
    ...opts,
  });
  const files = await unzip(file);
  const data = JSON.parse(files.get('data.json')!);
  const messages = (files.get('messages.ndjson') ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map((row) => ({ ...row, extra: row.extra ? JSON.parse(row.extra) : null }));
  return { ...read, work, file, result, data, messages };
}

describe('znc.conf and module settings', () => {
  it('reads nested blocks, and a setting given twice', () => {
    const conf = parseConf(
      'A = 1\n<User x>\n  // note\n  Server = a\n  Server = b c\n</User>\nB = 2',
    );
    expect(conf.values.get('b')).toEqual(['2']);
    expect(conf.blocks[0]).toMatchObject({ tag: 'user', name: 'x' });
    expect(conf.blocks[0]!.block.values.get('server')).toEqual(['a', 'b c']);
  });

  it('skips block comments, and reads yes and no as ZNC does', () => {
    const conf = parseConf('/* one line */\nA = 1\n/*\nA = 2\n<User no>\n*/\nB = 3');
    expect([...conf.values]).toEqual([
      ['a', ['1']],
      ['b', ['3']],
    ]);
    expect(conf.blocks).toEqual([]);
    expect(['true', 'on', 'yes', '1', 'x'].map(isTrue)).toEqual([true, true, true, true, true]);
    expect(['false', 'OFF', 'no', 'n', '0', '00', ''].map(isTrue)).toEqual(Array(7).fill(false));
  });

  it('uses the login name where no nick is set, and says when logs may be elsewhere', () => {
    const work = fs.mkdtempSync(path.join(dir, 'bare-'));
    fs.mkdirSync(path.join(work, 'configs'));
    fs.writeFileSync(
      path.join(work, 'configs', 'znc.conf'),
      '<User j.doe@host>\nLoadModule = log -sanitize $NETWORK/%Y.log\n<Network n>\nServer = h 6667\n</Network>\n</User>',
    );
    const { source, report } = readZnc(work, 'j.doe@host');
    expect(source.networks[0]).toMatchObject({ nick: 'jdoe', username: 'jdoe' });
    expect(report.warnings.join('\n')).toContain('a path or a time format of its own');
  });

  it('reads a registry as ZNC encodes it', () => {
    const file = path.join(fs.mkdtempSync(path.join(dir, 'reg-')), '.registry');
    fs.writeFileSync(file, 'Password p%40;ss%20;w%c3;%a9;rd\nPerform a%0a;b\n');
    expect([...readRegistry(file)]).toEqual([
      ['Password', 'p@ss wérd'],
      ['Perform', 'a\nb'],
    ]);
    expect(readRegistry(path.join(dir, 'nothing')).size).toBe(0);
  });

  it('lists the users, and refuses one that is not there', () => {
    const work = home();
    expect(listZncUsers(work)).toEqual(['alice', 'bob']);
    expect(() => readZnc(work, 'carol')).toThrow('no ZNC user named carol');
    expect(() => listZncUsers(dir)).toThrow("can't be read");
    expect(() => readZnc(work, 'alice', { timezone: 'Mars/Olympus' })).toThrow('not a time zone');
  });
});

describe('ZNC networks and buffers', () => {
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
          'NICKSERV IDENTIFY nick$$p$&w\nPRIVMSG Q :hi there\nMODE Alice +g\nPRIVMSG bot :login alice',
        autoconnect: 1,
      },
      {
        name: 'plain',
        port: 7000,
        tls: 0,
        nick: 'alice2',
        sasl_account: null,
        client_cert: null,
        // Its nickserv module was unloaded: what it left behind does nothing.
        connect_commands: null,
        autoconnect: 0,
      },
      {
        name: 'certnet',
        nick: 'Alice',
        tls: 1,
        // ZNC falls back to the password when the certificate is refused.
        sasl_account: 'alice',
        sasl_password: 'fallback',
        client_cert: '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n',
        client_key: '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n',
      },
    ]);
    expect(data.networks).toHaveLength(3);
    const said = report.warnings.join('\n');
    expect(said).toContain('empty: it has no server');
    expect(said).toContain('libera: it has 2 servers. Lurker takes the first, irc.libera.chat');
    expect(said).toContain('plain: its client certificate was left out');
    expect(said).toContain('certnet: ZNC accepted any certificate');
    expect(said).toContain('certnet: it has a certificate and a password');
    expect(said).not.toContain('of its own');
    expect(said).toContain('Detached in ZNC, ordinary open channels in Lurker: #quiet (libera)');
    expect(said).toContain('read as America/New_York time');
    expect(said).not.toContain('bob');
  });

  it('opens joined channels, and keeps left and disabled ones closed', async () => {
    const { data } = await contents();
    expect(data.buffers).toMatchObject([
      { target: '#Lurker', kind: 'channel', state: 'open', autojoin: 1, key: 'sekrit' },
      { target: '#quiet', kind: 'channel', state: 'open', autojoin: 1, key: null },
      { target: '#off', kind: 'channel', state: 'closed', autojoin: 0 },
      { target: '#gone', kind: 'channel', state: 'closed', autojoin: 0 },
      // Their casing comes from the lines they sent: the folders are lowercase.
      { target: 'Carol[]', kind: 'dm', state: 'open' },
      { target: 'Erin', kind: 'dm', state: 'open' },
      { target: 'Fr\\ed', kind: 'dm', state: 'open' },
      // `<Chan plain>`: ZNC gives it the #.
      { target: '#plain', kind: 'channel', state: 'open', autojoin: 1 },
    ]);
    expect(data.buffers).toHaveLength(8);
  });

  it('knows each DM by its last line, for choosing which open', () => {
    const { source } = readZnc(home(), 'alice');
    chooseOpenDms(source.buffers, 'recent', NOW);
    const open = Object.fromEntries(source.buffers.map((b) => [b.target, b.open]));
    expect(open).toMatchObject({ 'Carol[]': true, Erin: false });
    expect(source.buffers.find((b) => b.target === 'Carol[]')!.lastAt).toBe(
      '2026-12-09T17:00:01.000Z',
    );
  });
});

describe('ZNC log lines', () => {
  it('reads each line the log module writes', () => {
    const read = (line: string) => messageFromLine(line, '#c');
    expect(read('<a> hi > there')).toEqual({ type: 'message', nick: 'a', text: 'hi > there' });
    expect(read('* a waves')).toEqual({ type: 'action', nick: 'a', text: 'waves' });
    expect(read('-a- psst')).toEqual({ type: 'notice', nick: 'a', text: 'psst' });
    expect(read('*** Joins: a (i@h)')).toMatchObject({
      type: 'join',
      userhost: 'a!i@h',
      extra: null,
    });
    expect(read('*** Parts: a (i@h) (bye (for now))')).toMatchObject({ text: 'bye (for now)' });
    expect(read('*** Server sets mode: +l 5')).toMatchObject({ type: 'mode', nick: 'Server' });
    expect(messageFromLine('*** a sets mode: +i', 'carol')).toEqual({ skipped: 'user mode' });
    expect(read('Disconnected from IRC')).toEqual({ skipped: 'unreadable' });
  });

  it('turns a wall-clock time in a zone into UTC, across the clock changes', () => {
    const utc = (day: string, clock: string, zone: string) =>
      zonedToUtc(day, clock, zone)?.toISOString();
    expect(utc('2026-12-10', '08:00:00', 'America/New_York')).toBe('2026-12-10T13:00:00.000Z');
    expect(utc('2026-07-01', '09:00:00', 'America/New_York')).toBe('2026-07-01T13:00:00.000Z');
    expect(utc('2026-07-01', '23:30:00', 'Asia/Kolkata')).toBe('2026-07-01T18:00:00.000Z');
    expect(utc('2026-07-01', '09:00:00', 'UTC')).toBe('2026-07-01T09:00:00.000Z');
    expect(utc('2026-07-01', '25:00:00', 'UTC')).toBeUndefined();
    // Half past one happens twice the night the clocks go back.
    const ny = 'America/New_York';
    const first = zonedToUtc('2026-11-01', '01:30:00', ny)!;
    expect(first.toISOString()).toBe('2026-11-01T05:30:00.000Z');
    const again = zonedToUtc('2026-11-01', '01:30:00', ny, Date.parse('2026-11-01T05:59:00Z'));
    expect(again?.toISOString()).toBe('2026-11-01T06:30:00.000Z');
    const earlier = zonedToUtc('2026-12-10', '08:00:00', ny, Date.parse('2026-12-10T13:00:05Z'));
    expect(earlier?.toISOString()).toBe('2026-12-10T13:00:00.000Z');
  });
});

describe('ZNC history', () => {
  it('writes messages in time order across windows and folders', async () => {
    const { messages, result, report } = await contents();
    expect(messages.map((m) => m.time)).toEqual(messages.map((m) => m.time).toSorted());
    expect(messages.map((m) => [m.target, m.type, m.text])).toEqual([
      ['Erin', 'message', 'long ago'],
      ['#Lurker', 'message', 'summer chat'],
      ['#plain', 'message', 'not her here'],
      ['#plain', 'message', 'her here'],
      ['Carol[]', 'message', 'hey'],
      ['Carol[]', 'message', 'yo'],
      ['Fr\\ed', 'message', 'hi'],
      ['Fr\\ed', 'message', 'hi fred'],
      ['#Lurker', 'message', 'old chat'],
      ['#Lurker', 'kick', 'bye'],
      ['#Lurker', 'topic', "the 'new' topic"],
      ['#Lurker', 'quit', 'gone fishing'],
      ['#Lurker', 'mode', '+o-b dave *!*@x'],
      ['#Lurker', 'action', 'waves'],
      ['#Lurker', 'message', 'from the other folder'],
      ['#gone', 'message', 'left this one'],
      ['#Lurker', 'part', null],
      ['#Lurker', 'nick', null],
      ['#Lurker', 'notice', 'a notice'],
      ['#Lurker', 'message', 'café'],
      ['#Lurker', 'message', 'late at night'],
      ['#Lurker', 'message', 'newest'],
      ['#Lurker', 'nick', null],
      ['#Lurker', 'message', 'renamed'],
    ]);
    // The join in July.
    expect(result.oldEventsDropped).toBe(1);
    expect(Object.fromEntries(report.skipped)).toEqual({ unreadable: 1, 'no time': 1 });
    expect(messages.some((m) => m.text === 'bob only')).toBe(false);
  });

  it("reads times in the user's time zone, or the one given", async () => {
    const at = (all: { text: string; time: string }[], text: string) =>
      all.find((m) => m.text === text)!.time;
    const { messages } = await contents();
    expect(at(messages, 'old chat')).toBe('2026-12-10T13:00:00.000Z');
    expect(at(messages, 'summer chat')).toBe('2026-07-01T13:00:01.000Z');
    // Half past eleven at night there is the next day in UTC.
    expect(at(messages, 'late at night')).toBe('2026-12-11T04:30:00.000Z');
    const berlin = await contents({}, 'Europe/Berlin');
    expect(at(berlin.messages, 'old chat')).toBe('2026-12-10T07:00:00.000Z');
    expect(berlin.report.warnings.join('\n')).toContain('read as Europe/Berlin time');
  });

  it('carries who, whose, and the details of each event', async () => {
    const { messages } = await contents({ keepEvents: true });
    const one = (type: string) => messages.find((m) => m.type === type);
    expect(one('join')).toMatchObject({
      nick: 'dave',
      userhost: 'dave!d@h',
      extra: { account: 'dave_acct' },
      self: 0,
    });
    expect(one('kick')).toMatchObject({
      nick: 'op',
      extra: { kicked: 'Alice_', selfKicked: true },
    });
    expect(one('nick')?.extra).toEqual({ newNick: 'dave2' });
    expect(one('mode')?.extra.modes).toEqual([
      { mode: '+o', param: 'dave', kind: 'prefix' },
      { mode: '-b', param: '*!*@x', kind: 'list' },
    ]);
    expect(one('action')).toMatchObject({ nick: 'Alice_', self: 1 });
    const said = (text: string) => messages.find((m) => m.text === text);
    expect(said('late at night')).toMatchObject({ self: 1 });
    expect(said('old chat')).toMatchObject({ self: 0 });
    expect(said('not her here')).toMatchObject({ nick: 'Alice', self: 0 });
    expect(said('her here')).toMatchObject({ nick: 'alice2', self: 1 });
    // In a DM, under a nick the config no longer has.
    expect(said('yo')).toMatchObject({ nick: 'AliceOld', self: 1 });
    expect(said('hey')).toMatchObject({ self: 0 });
    expect(said('hi')).toMatchObject({ nick: 'Fr\\ed', self: 0 });
    expect(said('hi fred')).toMatchObject({ self: 1 });
    // After the nick change the log itself records.
    expect(said('renamed')).toMatchObject({ nick: 'Ally', self: 1 });
    expect(messages.filter((m) => m.text === 'old chat')).toHaveLength(1);
  });

  it('says so when the log module was never loaded', () => {
    const work = home();
    fs.rmSync(path.join(work, 'users', 'alice', 'moddata'), { recursive: true });
    fs.rmSync(path.join(work, 'users', 'alice', 'networks', 'libera', 'moddata', 'log'), {
      recursive: true,
    });
    const { source, messageCount } = readZnc(work, 'alice');
    expect(messageCount).toBe(0);
    expect([...source.messages()]).toEqual([]);
    expect(source.buffers.map((b) => b.target)).toEqual(['#Lurker', '#quiet', '#off', '#plain']);
  });
});

describe('ZNC from the command line', () => {
  it('converts', async () => {
    const work = home();
    const out = path.join(work, 'mine.lurk');
    const cli = path.join(import.meta.dirname, '../src/cli.ts');
    const run = (...args: string[]): string =>
      execFileSync(process.execPath, [cli, 'znc', work, '-o', out, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    expect(() => run()).toThrow('say which user with --user: alice, bob');
    const said = run('--user', 'alice', '--timezone', 'UTC');
    expect(said).toContain('3 networks, 8 buffers');
    expect(said).toContain('read as UTC time');
    expect(said).toContain('Disconnect ZNC first');
  });
});
