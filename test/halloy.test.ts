// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { writeArchive, type WriteOptions } from '../src/archive.ts';
import { chooseOpenDms } from '../src/dms.ts';
import { connectCommands, historyName, readHalloy, seahash } from '../src/sources/halloy.ts';
import { scratchDir, unzip } from './convert.ts';
import { writeHalloyFixture } from './halloyFixture.ts';
import { NOW, daysAgo } from './sojuFixture.ts';

const dir = scratchDir();
/** Lines in the fixture that become messages. */
const COUNT = 29;
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function home(): string {
  const work = fs.mkdtempSync(path.join(dir, 'run-'));
  writeHalloyFixture(work);
  return work;
}

async function contents(opts: Partial<WriteOptions> = {}) {
  const work = home();
  const read = readHalloy(work);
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
  return { ...read, file, result, data, messages };
}

describe('Halloy file names', () => {
  it('hashes as SeaHash does', () => {
    // From the seahash crate's own tests, and a real Halloy history file.
    expect(seahash(new TextEncoder().encode('to be or not to be'))).toBe(1988685042348123509n);
    expect(historyName('local', '#lurker', true)).toMatch(/^\d+$/);
  });
});

describe('Halloy servers and buffers', () => {
  it('takes the servers Lurker can use', async () => {
    const { data, report } = await contents();
    expect(data.networks).toMatchObject([
      {
        name: 'libera',
        host: 'irc.libera.chat',
        port: 6697,
        tls: 1,
        nick: 'Alice',
        username: 'Alice',
        server_password: 'srvpass',
        sasl_account: 'alice',
        sasl_password: 'hunter2',
        connect_commands:
          'PRIVMSG NickServ :IDENTIFY Alice nickpw\nMODE Alice +i\nPRIVMSG Q :hi there\nWAIT 3\n' +
          'MODE Alice +g\nMODE Alice +R\nWAIT 600\nWAIT 600\nWAIT 100\nHS on',
        autoconnect: 1,
      },
      {
        name: 'plain',
        host: 'irc.plain.example',
        port: 7000,
        tls: 0,
        nick: 'alice2',
        server_password: null,
        client_cert: null,
        autoconnect: 0,
      },
      {
        name: 'certnet',
        port: 6697,
        tls: 1,
        client_cert: '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n',
        client_key: '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n',
      },
    ]);
    expect(data.networks).toHaveLength(3);
    const said = report.warnings.join('\n');
    expect(said).toContain('web: it connects over a WebSocket');
    expect(said).toContain('nohost: it has no server');
    expect(said).toContain('plain: its server password comes from a command');
    expect(said).toContain('plain: its client certificate was left out');
    expect(said).toContain(
      'libera: connect commands left out, add them again in Lurker: /auth, /me, /sysinfo',
    );
    expect(said).not.toContain('nickpw');
    // The proxy is set once for every server.
    expect(said).toContain('libera: it connected through a proxy');
    expect(said).toContain('certnet: it connected through a proxy');
    // That only matters where there is a certificate to check: over TLS.
    expect(said).not.toContain('accepted any certificate');
  });

  it('opens what the config lists, and keeps a channel joined by hand closed', async () => {
    const { data } = await contents();
    // Those from the config first; the rest in the order of Halloy's file names.
    expect(data.buffers.slice(0, 3)).toMatchObject([
      { target: '#Lurker', kind: 'channel', state: 'open', autojoin: 1, key: 'sekrit' },
      { target: '#quiet', kind: 'channel', state: 'open', autojoin: 1, key: null },
      { target: 'Frank', kind: 'dm', state: 'open' },
    ]);
    const rest = data.buffers
      .slice(3)
      .map((b: Record<string, unknown>) => [b.target, b.kind, b.state]);
    expect(rest.toSorted()).toEqual([
      ['#gone', 'channel', 'closed'],
      // Not "@#ops", a DM: its first line went to the channel's ops.
      ['#ops', 'channel', 'closed'],
      ['Carol[]', 'dm', 'open'],
      ['Erin', 'dm', 'open'],
    ]);
    expect(data.buffers).toHaveLength(7);
  });

  it('knows each DM by its last line, for choosing which open', () => {
    const { source } = readHalloy(home());
    chooseOpenDms(source.buffers, 'recent', NOW);
    const open = Object.fromEntries(source.buffers.map((b) => [b.target, b.open]));
    expect(open).toMatchObject({ 'Carol[]': true, Erin: false, Frank: true });
    expect(source.buffers.find((b) => b.target === 'Carol[]')!.lastAt).toBe(daysAgo(19));
  });

  it('says what history it left out', async () => {
    const { report } = await contents();
    const said = report.warnings.join('\n');
    expect(said).toContain('1 lines in 1 history files were left out');
    expect(said).toContain('1 history files could not be read');
  });
});

describe('Halloy connect commands', () => {
  it('sends on what Halloy sent on: a command it does not know', () => {
    const warnings: string[] = [];
    const lines = ['/nickserv identify pw', '/JOIN #a key', '/delay 0', 'hello secret', '/away'];
    expect(connectCommands('net', 'me', lines, warnings)).toEqual([
      'NICKSERV identify pw',
      'JOIN #a key',
      'AWAY',
    ]);
    expect(warnings).toEqual([
      'net: connect commands left out, add them again in Lurker: /delay, a line that is not a command',
    ]);
  });
});

describe('Halloy history', () => {
  it('writes messages in time order, without old events by default', async () => {
    const { messages, result, report, messageCount } = await contents();
    expect(messages.map((m) => m.time)).toEqual(messages.map((m) => m.time).toSorted());
    expect(messages.filter((m) => m.target === '#Lurker').map((m) => [m.type, m.text])).toEqual([
      ['message', 'old chat'],
      ['kick', 'bye'],
      ['topic', 'the topic'],
      ['quit', 'gone fishing'],
      ['mode', '+o-b dave *!*@x'],
      ['action', 'waves'],
      ['action', 'shrugs'],
      ['part', null],
      ['part', 'later'],
      ['nick', null],
      ['chghost', null],
      ['message', '\u000304red\u0003 text'],
      ['message', 'typed here'],
      ['message', 'somebody else with her other nick'],
      ['topic', ''],
      ['message', 'newest'],
      ['notice', 'a notice'],
    ]);
    // The join, and the quit and the nick and host changes in #gone.
    expect(result.oldEventsDropped).toBe(4);
    expect(messageCount).toBe(result.messages + result.oldEventsDropped);
    expect(messageCount).toBe(COUNT);
    expect(Object.fromEntries(report.skipped)).toEqual({
      replytopic: 1,
      'no time': 1,
      redacted: 1,
    });
    expect(messages.some((m) => m.text === 'taken back')).toBe(false);
    expect(messages.some((m) => m.text === 'a server she removed')).toBe(false);
  });

  it('carries who, whose, and the details of each event', async () => {
    const { messages } = await contents({ keepEvents: true });
    const one = (type: string) => messages.find((m) => m.type === type);
    expect(one('join')).toMatchObject({ nick: 'dave', userhost: 'dave!d@h', self: 0 });
    expect(one('kick')).toMatchObject({
      nick: 'op',
      extra: { kicked: 'Alice_', selfKicked: true },
    });
    const last = (type: string) => messages.findLast((m) => m.type === type);
    expect(last('nick')?.extra).toEqual({ newNick: 'dave2' });
    expect(last('chghost')?.extra).toEqual({ newIdent: 'd2', newHost: 'user/dave' });
    expect(one('mode')?.extra.modes).toEqual([
      { mode: '+o', param: 'dave', kind: 'prefix' },
      { mode: '-b', param: '*!*@x', kind: 'list' },
    ]);
    const said = (text: string) => messages.find((m) => m.text === text);
    expect(one('action')).toMatchObject({ nick: 'Alice_', self: 1 });
    expect(said('shrugs')).toMatchObject({ nick: 'dave', userhost: 'dave!d@h', self: 0 });
    expect(said('typed here')).toMatchObject({ nick: 'Alice', self: 1 });
    expect(said('somebody else with her other nick')).toMatchObject({ nick: 'Alice_', self: 0 });
    expect(said('yo')).toMatchObject({ target: 'Carol[]', self: 1 });
    expect(said('\u000304red\u0003 text')).toMatchObject({ msgid: 'm2', reply_msgid: 'm1' });
  });

  it('reads history written before Halloy 2025.12', async () => {
    const { messages } = await contents({ keepEvents: true });
    const gone = messages.filter((m) => m.target === '#gone');
    expect(gone.map((m) => [m.type, m.nick, m.text, m.extra])).toEqual([
      ['message', 'dave', 'from an op', null],
      ['message', 'erin', 'from a voice', null],
      ['quit', 'erin', 'old style', null],
      ['nick', 'dave', null, { newNick: 'dave9' }],
      ['kick', 'op', 'out', { kicked: 'Alice', selfKicked: true }],
      ['chghost', 'dave', null, { newIdent: 'd', newHost: 'new/host' }],
      ['message', 'dave', 'left this one', null],
    ]);
    expect(gone[0].userhost).toBe('dave!d@h');
  });

  it('carries how far each buffer was read', async () => {
    const { data, messages } = await contents();
    const lurker = data.buffers.find((b: { target: string }) => b.target === '#Lurker');
    const read = data.buffer_reads.find((r: { buffer_id: number }) => r.buffer_id === lurker.id);
    // Read up to two days ago: the two lines since are unread.
    expect(messages.find((m) => m.id === read.last_read_message_id).text).toBe('typed here');
  });

  it('finds history kept apart from the config, as on Linux', () => {
    const config = fs.mkdtempSync(path.join(dir, 'config-'));
    const data = fs.mkdtempSync(path.join(dir, 'data-'));
    writeHalloyFixture(config, data);
    expect(() => readHalloy(config, { dataDir: config })).toThrow('has no history folder');
    expect(readHalloy(config, { dataDir: data }).messageCount).toBe(COUNT);
    expect(readHalloy(path.join(config, 'config.toml'), { dataDir: data }).messageCount).toBe(
      COUNT,
    );
    // Found without being told, where the system keeps application data.
    vi.stubEnv('HOME', fs.mkdtempSync(path.join(dir, 'home-')));
    vi.stubEnv('XDG_DATA_HOME', '');
    vi.stubEnv('APPDATA', '');
    expect(readHalloy(config).report.warnings.join('\n')).toContain('No history folder was found');
    const xdg = fs.mkdtempSync(path.join(dir, 'xdg-'));
    fs.renameSync(data, path.join(xdg, 'halloy'));
    vi.stubEnv('XDG_DATA_HOME', xdg);
    expect(readHalloy(config).messageCount).toBe(COUNT);
    vi.unstubAllEnvs();
  });

  it('refuses a folder with no config in it', () => {
    expect(() => readHalloy(dir)).toThrow("config.toml isn't there");
  });
});

describe('Halloy from the command line', () => {
  it('converts', async () => {
    const work = home();
    const out = path.join(work, 'mine.lurk');
    const cli = path.join(import.meta.dirname, '../src/cli.ts');
    const said = execFileSync(process.execPath, [cli, 'halloy', work, '-o', out], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(said).toContain('3 networks, 7 buffers');
    expect(said).toContain('Disconnect Halloy first');
    expect(JSON.parse((await unzip(out)).get('data.json')!).users).toEqual([
      { username: 'halloy' },
    ]);
  });
});
