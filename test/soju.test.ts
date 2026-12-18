// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import fs from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { chooseOpenDms } from '../src/dms.ts';
import type { ImportBuffer } from '../src/model.ts';
import { parseAddr } from '../src/sources/soju.ts';
import { convertFixture, scratchDir, unzip } from './convert.ts';
import { NOW, daysAgo } from './sojuFixture.ts';

const dir = scratchDir();
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

async function contents(opts = {}) {
  const converted = await convertFixture(dir, opts);
  const files = await unzip(converted.file);
  const data = JSON.parse(files.get('data.json')!);
  const messages = (files.get('messages.ndjson') ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { ...converted, files, data, messages };
}

describe('soju networks and buffers', () => {
  it("takes the user's usable networks and nobody else's", async () => {
    const { data, report } = await contents();
    expect(data.networks).toMatchObject([
      {
        name: 'libera',
        host: 'irc.libera.chat',
        port: 6697,
        tls: 1,
        nick: 'Alice',
        server_password: 'srvpass',
        sasl_account: 'alice',
        sasl_password: 'hunter2',
        connect_commands: 'PRIVMSG Q :hi\nMODE Alice +g',
        autoconnect: 1,
      },
      // Lurker won't connect with a client certificate and no TLS.
      { name: 'irc.example.org', port: 7000, tls: 0, autoconnect: 0, client_cert: null },
    ]);
    expect(report.warnings.join('\n')).toContain(
      'irc.example.org:7000: its client certificate was left',
    );
    expect(report.warnings.join('\n')).toContain('sock');
  });

  it('opens joined channels and DMs, and keeps a left channel closed', async () => {
    const { data } = await contents();
    expect(data.buffers).toMatchObject([
      { target: '#Lurker', kind: 'channel', state: 'open', autojoin: 1, key: 'sekrit' },
      { target: '#quiet', state: 'open', autojoin: 1 },
      { target: '#gone', state: 'closed', autojoin: 0 },
      { target: 'Carol[]', kind: 'dm', state: 'open', autojoin: 0 },
    ]);
    expect(data.pinned_buffers).toHaveLength(1);
  });

  it('names what it could not carry over', async () => {
    const { report } = await contents();
    const all = report.warnings.join('\n');
    expect(all).toMatch(/Detached.*#quiet/);
    expect(all).toMatch(/Muted.*Carol\[\]/);
  });

  it.each([
    ['irc.libera.chat', { host: 'irc.libera.chat', port: 6697, tls: true }],
    ['ircs://h:7000', { host: 'h', port: 7000, tls: true }],
    ['irc+insecure://h', { host: 'h', port: 6667, tls: false }],
    ['ircs://[2001:db8::1]:6697', { host: '2001:db8::1', port: 6697, tls: true }],
    ['unix:///run/irc', null],
  ])('reads the address %s', (addr, expected) => {
    expect(parseAddr(addr)).toEqual(expected);
  });
});

describe('which DMs open', () => {
  const dm = (target: string, days: number, pinned = false): ImportBuffer => ({
    networkId: 1,
    target,
    open: true,
    pinned,
    lastAt: daysAgo(days),
  });
  const list = () => [dm('new', 29), dm('old', 31), dm('kept', 400, true), dm('#chan', 400)];

  it.each([
    ['recent', ['new', 'kept', '#chan']],
    ['all', ['new', 'old', 'kept', '#chan']],
    ['none', ['kept', '#chan']],
  ] as const)('%s', (choice, open) => {
    const buffers = list();
    chooseOpenDms(buffers, choice, NOW);
    expect(buffers.filter((b) => b.open).map((b) => b.target)).toEqual(open);
  });

  it("knows a DM's last line from soju", async () => {
    const { source } = await convertFixture(dir);
    expect(source.buffers.find((b) => b.target === 'Carol[]')!.lastAt).toBe(daysAgo(19));
  });
});

describe('soju history', () => {
  it('numbers messages in time order, without old events by default', async () => {
    const { messages, result, report } = await contents();
    expect(messages.map((m) => m.id)).toEqual(messages.map((_, i) => i + 1));
    expect(messages.map((m) => m.time)).toEqual(messages.map((m) => m.time).toSorted());
    // The kick is as old as the join, and isn't one of the events Lurker drops.
    expect(messages.map((m) => m.type)).toEqual([
      'message',
      'kick',
      'message',
      'message',
      'message',
      'quit',
      'mode',
      'action',
      'message',
      'message',
    ]);
    expect(result.oldEventsDropped).toBe(1);
    expect(report.skipped).toEqual(new Map([['ctcp', 1]]));
  });

  it('keeps every event, and turns the limit off, when asked', async () => {
    const kept = await contents({ keepEvents: true });
    expect(kept.result.oldEventsDropped).toBe(0);
    expect(kept.messages[0]).toMatchObject({ type: 'join', nick: 'dave' });
    expect(kept.data.user_settings).toMatchObject([
      { key: 'data.retention.event_hours', value: '0' },
    ]);
    expect((await contents()).data.user_settings).toEqual([]);
  });

  it('knows which lines are yours, under an old nick too', async () => {
    const { messages } = await contents();
    const own = messages.filter((m) => m.self).map((m) => m.text);
    expect(own).toEqual(['hey yourself', 'waves']);
    expect(JSON.parse(messages.find((m) => m.type === 'kick').extra)).toEqual({
      kicked: 'alice_',
      selfKicked: true,
    });
  });

  it('reads text that is not UTF-8, message ids, and modes', async () => {
    const { messages } = await contents();
    expect(messages.map((m) => m.text)).toContain('café');
    expect(messages.at(-1)).toMatchObject({ msgid: 'm3', reply_msgid: 'm1' });
    expect(JSON.parse(messages.find((m) => m.type === 'mode').extra).modes).toEqual([
      { mode: '+o', param: 'dave', kind: 'prefix' },
      { mode: '-b', param: '*!*@x', kind: 'list' },
      { mode: '+l', param: '50', kind: 'chan' },
    ]);
  });

  it('leaves history out when asked', async () => {
    const { files, result } = await contents({ messages: false });
    expect([...files.keys()].toSorted()).toEqual(['data.json', 'manifest.json']);
    expect(result.messages).toBe(0);
  });
});

describe('the file', () => {
  it('is readable by its owner only, and never written over', async () => {
    const { file, report } = await convertFixture(dir);
    expect(report).toBeDefined();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const { writeArchive } = await import('../src/archive.ts');
    const before = fs.readFileSync(file);
    const empty = { username: 'x', networks: [], buffers: [], messages: () => [] };
    await expect(writeArchive(file, empty, { messages: true, keepEvents: false })).rejects.toThrow(
      'EEXIST',
    );
    expect(fs.readFileSync(file).equals(before)).toBe(true);
  });
});
