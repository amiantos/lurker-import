// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { chooseOpenDms } from '../src/dms.ts';
import { connectCommands, listLoungeUsers, readLounge } from '../src/sources/thelounge.ts';
import { convertLounge, scratchDir, unzip } from './convert.ts';
import { writeLoungeFixture } from './loungeFixture.ts';
import { NOW, daysAgo } from './sojuFixture.ts';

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

describe('The Lounge line separators', () => {
  it('keeps a line with U+2028 or U+2029 in it on one line', async () => {
    const { files, messages } = await contents();
    expect(files.get('messages.ndjson')).not.toMatch(/[\u2028\u2029]/);
    expect(messages.some((m) => m.text === 'left\u2028this\u2029one')).toBe(true);
  });
});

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
        connect_commands: 'PRIVMSG Q :hi there\nMODE Alice +g\nNS identify hunter2',
        client_cert: null,
        autoconnect: 1,
      },
      {
        name: 'certnet',
        port: 6697,
        tls: 1,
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
      // Nothing was ever said in it: open, as The Lounge had it.
      { target: 'Frank', kind: 'dm', state: 'open' },
      { target: '#gone', kind: 'channel', state: 'closed', autojoin: 0 },
      // Closed in The Lounge. Its casing comes from the line Erin sent, and
      // whether it opens is for the user's choice of DMs to say.
      { target: 'Erin', kind: 'dm', state: 'open' },
      { target: 'Gus[', kind: 'dm', state: 'open' },
    ]);
    expect(data.buffers).toHaveLength(7);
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

  it('leaves a client certificate out where Lurker would refuse to connect with it', () => {
    const home = path.join(fs.mkdtempSync(path.join(dir, 'tls-')), 'home');
    fs.mkdirSync(home);
    writeLoungeFixture(home);
    const file = path.join(home, 'users', 'alice.json');
    const user = JSON.parse(fs.readFileSync(file, 'utf8'));
    user.networks[1].tls = false;
    user.networks.push({
      ...user.networks[1],
      tls: true,
      name: 'elsewhere',
      uuid: '../users/alice',
    });
    fs.writeFileSync(path.join(home, 'users', 'alice.crt'), 'not a certificate');
    fs.writeFileSync(path.join(home, 'users', 'alice.pem'), 'not a key');
    fs.writeFileSync(file, JSON.stringify(user));
    const { source, report, close } = readLounge(home, 'alice');
    close();
    expect(source.networks.map((n) => [n.name, n.clientCert, n.clientKey])).toEqual([
      ['Libera.Chat', undefined, undefined],
      ['certnet', undefined, undefined],
      ['elsewhere', undefined, undefined],
    ]);
    const said = report.warnings.join('\n');
    expect(said).toContain('certnet: its client certificate was left out');
    expect(said).toContain('elsewhere: its client certificate could not be found');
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
      '/send PING y',
      '/umode +x',
      '/mode +i',
      '/mode #a +m',
      '/away gone',
      '',
      '/msg onlytarget',
      '/part #a',
    ];
    expect(connectCommands('net', 'me', lines, warnings)).toBe(
      'PRIVMSG nickserv :identify a b\nPING x\nPING y\nMODE me +x\nMODE me +i\nMODE #a +m\nAWAY :gone',
    );
    expect(warnings).toEqual([
      'net: connect commands left out, add them again in Lurker: /msg, /part',
    ]);
  });

  it('sends on what The Lounge sent on: a command it does not know', () => {
    const warnings: string[] = [];
    const lines = ['/nickserv identify pw', '/join #a key', '/cap req :x', '/hs on'];
    expect(connectCommands('net', 'me', lines, warnings)).toBe(
      'NICKSERV identify pw\nJOIN #a key\nCAP req :x\nHS on',
    );
    expect(warnings).toEqual([]);
  });

  it('leaves out a line that is not a command', () => {
    const warnings: string[] = [];
    expect(connectCommands('net', 'me', ['hello secret', '//escaped', 7], warnings)).toBeNull();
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
      ['kick', 'out'],
      ['quit', 'gone fishing'],
      ['mode', '+o-b dave *!*@x'],
      ['action', 'waves'],
      ['part', null],
      ['part', 'later'],
      ['nick', null],
      ['chghost', null],
      ['message', 'newest'],
    ]);
    // The join and the host change from a year ago.
    expect(result.oldEventsDropped).toBe(2);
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
    expect(messages.filter((m) => m.type === 'kick').map((m) => m.extra)).toEqual([
      { kicked: 'dave', selfKicked: false },
      { kicked: 'Alice', selfKicked: true },
    ]);
    expect(one('nick')?.extra).toEqual({ newNick: 'dave2' });
    expect(messages.filter((m) => m.type === 'chghost').map((m) => m.extra)).toEqual([
      { newIdent: 'd', newHost: 'old/host' },
      { newIdent: '', newHost: 'user/dave' },
    ]);
    expect(one('mode')?.extra.modes).toEqual([
      { mode: '+o', param: 'dave', kind: 'prefix' },
      { mode: '-b', param: '*!*@x', kind: 'list' },
    ]);
    expect(one('action')).toMatchObject({ nick: 'Alice_', self: 1, kind: 'action' });
    expect(messages.filter((m) => m.target === 'Carol[]').map((m) => m.self)).toEqual([0, 1]);
    expect(one('notice')).toMatchObject({ target: 'Erin', nick: 'Erin', kind: 'notice' });
  });

  it('reads message ids from a database that has them', async () => {
    // Some versions keep it in the line itself, others in a column of its own.
    const without = await contents();
    expect(without.messages.filter((m) => m.msgid).map((m) => [m.text, m.msgid])).toEqual([
      ['old chat', 'j1'],
    ]);
    const { messages } = await contents({ msgid: true });
    expect(messages.filter((m) => m.msgid).map((m) => [m.text, m.msgid])).toEqual([
      ['old chat', 'm1'],
      ['newest', 'm3'],
    ]);
  });

  it('reads a database from before The Lounge numbered its rows', async () => {
    const { messages } = await contents({ noId: true });
    expect(messages.map((m) => m.text)).toEqual((await contents()).messages.map((m) => m.text));
  });

  it("knows a DM's last line when it was stored under two names", async () => {
    const { source } = await convertLounge(dir);
    const gus = source.buffers.find((buffer) => buffer.target === 'Gus[')!;
    expect(gus.lastAt).toBe(daysAgo(1));
    chooseOpenDms(source.buffers, 'recent', NOW);
    expect(gus.open).toBe(true);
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
    expect(source.buffers).toHaveLength(4);
    // With no history to go by, the DMs stay as The Lounge had them.
    chooseOpenDms(source.buffers, 'recent', NOW);
    expect(source.buffers.every((buffer) => buffer.open)).toBe(true);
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
    expect(said).toContain('2 networks, 7 buffers');
    expect(said).toContain('Disconnect The Lounge first');
    const data = JSON.parse((await unzip(out)).get('data.json')!);
    expect(data.users).toEqual([{ username: 'alice' }]);
  });
});
