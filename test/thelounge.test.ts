// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { connectCommands, listLoungeUsers, readLounge } from '../src/sources/thelounge.ts';
import { convertLounge, scratchDir, unzip } from './convert.ts';
import { writeLoungeFixture } from './loungeFixture.ts';

const dir = scratchDir();
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

async function contents(opts = {}) {
  const converted = await convertLounge(dir, opts);
  const files = await unzip(converted.file);
  const data = JSON.parse(files.get('data.json')!);
  const messages = (files.get('messages.ndjson') ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => ({ ...JSON.parse(line) }))
    .map((row) => ({ ...row, extra: row.extra ? JSON.parse(row.extra) : null }));
  return { ...converted, files, data, messages };
}

describe('The Lounge networks and buffers', () => {
  it("takes the user's usable networks", async () => {
    const { data, report } = await contents();
    expect(data.networks).toMatchObject([
      {
        name: 'Libera.Chat',
        host: 'irc.libera.chat',
        port: 6697,
        tls: 1,
        nick: 'Alice',
        username: 'alice',
        realname: 'Alice A',
        server_password: 'srvpass',
        sasl_account: 'alice',
        sasl_password: 'hunter2',
        connect_commands: 'PRIVMSG Q :hi there\nMODE Alice +g\nPRIVMSG NickServ :identify hunter2',
        client_cert: null,
        autoconnect: 1,
      },
      {
        name: 'certnet',
        port: 6667,
        tls: 0,
        nick: 'alice2',
        username: 'alice2',
        sasl_account: null,
        client_cert: 'CERT PEM',
        client_key: 'KEY PEM',
        autoconnect: 0,
      },
    ]);
    expect(data.networks).toHaveLength(2);
    expect(report.warnings.join('\n')).toContain('nohost');
  });

  it('opens what was open, and keeps what was left or closed as closed', async () => {
    const { data } = await contents();
    expect(data.buffers).toMatchObject([
      { target: '#Lurker', kind: 'channel', state: 'open', autojoin: 1, key: 'sekrit' },
      { target: '#quiet', kind: 'channel', state: 'open', autojoin: 1, key: null },
      { target: 'Carol[]', kind: 'dm', state: 'open', autojoin: 0 },
      { target: '#gone', kind: 'channel', state: 'closed', autojoin: 0 },
      // Its casing comes from the line Erin sent.
      { target: 'Erin', kind: 'dm', state: 'closed' },
    ]);
    expect(data.buffers).toHaveLength(5);
  });

  it('names what it could not carry over, without the password in a command', async () => {
    const { report } = await contents();
    const said = report.warnings.join('\n');
    expect(said).toContain(
      'Muted in The Lounge, not muted in Lurker until you do it there: #quiet',
    );
    expect(said).toContain('Ignore lists were left out');
    expect(said).toContain('connect commands left out, add them again in Lurker: /slap');
    expect(said).toContain('1 lines belong to networks that were removed');
    expect(said).not.toContain('hunter2');
    expect(said).not.toContain('bob');
  });

  it('says so when a client certificate is gone', async () => {
    const home = path.join(fs.mkdtempSync(path.join(dir, 'cert-')), 'home');
    fs.mkdirSync(home);
    writeLoungeFixture(home);
    fs.rmSync(path.join(home, 'certificates'), { recursive: true });
    const { source, report, close } = readLounge(home, 'alice');
    close();
    expect(source.networks[1]).not.toHaveProperty('clientCert');
    expect(report.warnings.join('\n')).toContain('certnet: its client certificate is missing');
  });
});

describe('The Lounge connect commands', () => {
  it('turns typed commands into raw lines', () => {
    const warnings: string[] = [];
    const lines = [
      '/MSG nickserv identify a b',
      '/raw PING x',
      '/join #a key',
      '',
      '/msg onlytarget',
    ];
    expect(connectCommands('net', lines, warnings)).toBe(
      'PRIVMSG nickserv :identify a b\nPING x\nJOIN #a key',
    );
    expect(warnings).toEqual(['net: connect commands left out, add them again in Lurker: /msg']);
  });

  it('leaves out a line that is not a command', () => {
    const warnings: string[] = [];
    expect(connectCommands('net', ['hello secret', 7], warnings)).toBeNull();
    expect(warnings.join()).toContain('a line that is not a command');
    expect(warnings.join()).not.toContain('secret');
  });
});

describe('The Lounge history', () => {
  it('writes messages in time order, without old events by default', async () => {
    const { messages, result, report } = await contents();
    expect(messages.map((m) => m.id)).toEqual(messages.map((_m, i) => i + 1));
    expect(messages.map((m) => m.time)).toEqual(messages.map((m) => m.time).toSorted());
    expect(messages.filter((m) => m.target === '#Lurker').map((m) => [m.type, m.text])).toEqual([
      ['message', 'old chat'],
      ['kick', 'bye'],
      ['topic', 'the topic'],
      ['quit', 'gone fishing'],
      ['mode', '+o-b dave *!*@x'],
      ['action', 'waves'],
      ['part', null],
      ['part', 'later'],
      ['nick', null],
      ['chghost', null],
      ['message', 'newest'],
    ]);
    expect(result.oldEventsDropped).toBe(1);
    expect(Object.fromEntries(report.skipped)).toEqual({
      away: 1,
      unreadable: 1,
      'no sender': 1,
    });
    expect(messages.some((m) => m.text === 'a network she removed')).toBe(false);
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
    expect(one('kick')).toMatchObject({ nick: 'op', extra: { kicked: 'dave', selfKicked: false } });
    expect(one('nick')?.extra).toEqual({ newNick: 'dave2' });
    expect(one('chghost')?.extra).toEqual({ newIdent: '', newHost: 'user/dave' });
    expect(one('mode')?.extra.modes).toEqual([
      { mode: '+o', param: 'dave', kind: 'prefix' },
      { mode: '-b', param: '*!*@x', kind: 'list' },
    ]);
    expect(one('action')).toMatchObject({ nick: 'Alice_', self: 1, kind: 'action' });
    expect(messages.filter((m) => m.target === 'Carol[]').map((m) => m.self)).toEqual([0, 1]);
    expect(one('notice')).toMatchObject({ target: 'Erin', nick: 'Erin', kind: 'notice' });
  });

  it('reads message ids from a database that has them', async () => {
    const without = await contents();
    expect(without.messages.every((m) => m.msgid === null)).toBe(true);
    const { messages } = await contents({ msgid: true });
    expect(messages.filter((m) => m.msgid).map((m) => [m.text, m.msgid])).toEqual([
      ['old chat', 'm1'],
      ['newest', 'm3'],
    ]);
  });

  it('works with no history database, and says why', async () => {
    const home = path.join(fs.mkdtempSync(path.join(dir, 'text-')), 'home');
    fs.mkdirSync(home);
    writeLoungeFixture(home);
    fs.rmSync(path.join(home, 'logs', 'alice.sqlite3'));
    fs.mkdirSync(path.join(home, 'logs', 'alice'));
    const { source, report, messageCount, close } = readLounge(home, 'alice');
    close();
    expect(messageCount).toBe(0);
    expect([...source.messages()]).toEqual([]);
    expect(source.buffers).toHaveLength(3);
    expect(report.warnings.join('\n')).toContain('only as text logs');
  });
});

describe('The Lounge folder', () => {
  it('lists its users, and refuses a name that is not one', () => {
    const home = path.join(fs.mkdtempSync(path.join(dir, 'users-')), 'home');
    fs.mkdirSync(home);
    writeLoungeFixture(home);
    fs.writeFileSync(path.join(home, 'outside.json'), '{"networks":[]}');
    expect(listLoungeUsers(home)).toEqual(['alice', 'bob']);
    expect(() => readLounge(home, '../outside')).toThrow('no user named');
    expect(() => readLounge(home, 'bob')).toThrow('no networks');
    expect(() => listLoungeUsers(path.join(home, 'logs'))).toThrow('no users folder');
  });

  it('converts from the command line', async () => {
    const work = fs.mkdtempSync(path.join(dir, 'cli-'));
    const home = path.join(work, 'home');
    fs.mkdirSync(home);
    writeLoungeFixture(home);
    const out = path.join(work, 'out.lurk');
    const cli = path.join(import.meta.dirname, '../src/cli.ts');
    const run = (...args: string[]): string =>
      execFileSync(process.execPath, [cli, 'thelounge', home, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    expect(() => run('-o', out)).toThrow('say which user with --user: alice, bob');
    const said = run('--user', 'alice', '-o', out);
    expect(said).toContain('2 networks, 5 buffers');
    expect(said).toContain('Disconnect The Lounge first');
    const data = JSON.parse((await unzip(out)).get('data.json')!);
    expect(data.users).toEqual([{ username: 'alice' }]);
  });
});
