// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NOW } from './sojuFixture.ts';

const LIBERA = 'aaaaaaaa-0000-4000-8000-000000000001';
const CERTNET = 'aaaaaaaa-0000-4000-8000-000000000002';
const REMOVED = 'aaaaaaaa-0000-4000-8000-000000000003';

const at = (days: number): number => NOW.getTime() - days * 86_400_000;

/** alice: libera (two channels, a left channel, an open DM, a closed DM), a
 *  network with a client certificate that she disconnected, one with no host.
 *  Her history also has a network she removed. bob only has a user file. */
export function writeLoungeFixture(
  dir: string,
  opts: { msgid?: boolean; noId?: boolean } = {},
): void {
  for (const sub of ['users', 'logs', 'certificates']) fs.mkdirSync(path.join(dir, sub));
  const alice = {
    password: '$2a$11$not-a-real-hash',
    log: true,
    networks: [
      {
        uuid: LIBERA,
        nick: 'Alice',
        name: 'Libera.Chat',
        host: 'irc.libera.chat',
        port: 6697,
        tls: true,
        userDisconnected: false,
        rejectUnauthorized: true,
        password: 'srvpass',
        username: 'alice',
        realname: 'Alice A',
        sasl: 'plain',
        saslAccount: 'alice',
        saslPassword: 'hunter2',
        commands: ['/msg Q hi there', '/quote MODE Alice +g', '/ns identify hunter2', '/slap bob'],
        ignoreList: [{ nick: 'troll', ident: '*', hostname: '*', when: 1 }],
        proxyEnabled: false,
        channels: [
          { name: '#Lurker', muted: false, key: 'sekrit' },
          { name: '#quiet', muted: true, key: '' },
          { name: 'Carol[]', muted: false, type: 'query' },
          { name: 'Frank', muted: false, type: 'query' },
        ],
      },
      {
        uuid: CERTNET,
        nick: 'alice2',
        name: 'certnet',
        host: 'irc.cert.example',
        port: 0,
        tls: true,
        userDisconnected: true,
        username: '',
        realname: '',
        sasl: 'external',
        commands: [],
        ignoreList: [],
        channels: [],
      },
      { uuid: 'x', nick: 'alice', name: 'nohost', host: '', channels: [] },
    ],
  };
  fs.writeFileSync(path.join(dir, 'users', 'alice.json'), JSON.stringify(alice));
  fs.writeFileSync(path.join(dir, 'users', 'bob.json'), JSON.stringify({ networks: [] }));
  fs.writeFileSync(path.join(dir, 'certificates', `${CERTNET}.crt`), 'CERT PEM');
  fs.writeFileSync(path.join(dir, 'certificates', `${CERTNET}.pem`), 'KEY PEM');

  const db = new DatabaseSync(path.join(dir, 'logs', 'alice.sqlite3'));
  db.exec(
    `CREATE TABLE messages (${opts.noId ? '' : 'id INTEGER PRIMARY KEY AUTOINCREMENT, '}network TEXT, channel TEXT,
       time INTEGER, type TEXT, msg TEXT${opts.msgid ? ', msgid TEXT' : ''})`,
  );
  const insert = db.prepare(
    `INSERT INTO messages (network, channel, time, type, msg${opts.msgid ? ', msgid' : ''})
     VALUES (?, ?, ?, ?, ?${opts.msgid ? ', ?' : ''})`,
  );
  const add = (
    network: string,
    channel: string,
    days: number,
    type: string,
    msg: Record<string, unknown> | string,
    msgid: string | null = null,
  ): void => {
    const json = typeof msg === 'string' ? msg : JSON.stringify({ text: '', self: false, ...msg });
    insert.run(network, channel, at(days), type, json, ...(opts.msgid ? [msgid] : []));
  };
  const dave = { mode: '', nick: 'dave' };
  // Not in time order: ids must come out in time order anyway.
  add(LIBERA, '#lurker', 1, 'message', { from: dave, text: 'newest' }, 'm3');
  add(LIBERA, '#lurker', 400, 'join', { from: dave, hostmask: 'd@h', account: 'dave_acct' });
  add(LIBERA, '#lurker', 399, 'message', { from: dave, text: 'old chat', msgid: 'j1' }, 'm1');
  add(LIBERA, '#lurker', 398, 'kick', {
    from: { mode: '@', nick: 'op' },
    target: dave,
    text: 'bye',
  });
  add(LIBERA, '#lurker', 397, 'topic', { from: dave, text: 'the topic' });
  add(LIBERA, '#lurker', 6, 'quit', { from: dave, text: 'gone fishing', hostmask: 'd@h' });
  add(LIBERA, '#lurker', 5, 'mode', {
    from: { mode: '', nick: 'ChanServ' },
    text: '+o-b dave *!*@x',
  });
  add(LIBERA, '#lurker', 4, 'action', {
    from: { mode: '', nick: 'Alice_' },
    text: 'waves',
    self: true,
  });
  add(LIBERA, '#lurker', 3.5, 'part', { from: dave, text: '#Lurker', hostmask: 'd@h' });
  add(LIBERA, '#lurker', 3.4, 'part', { from: dave, text: 'later', hostmask: 'd@h' });
  add(LIBERA, '#lurker', 3.3, 'nick', { from: dave, new_nick: 'dave2' });
  add(LIBERA, '#lurker', 3.2, 'chghost', { from: dave, new_ident: '', new_host: 'user/dave' });
  add(LIBERA, '#lurker', 3.1, 'away', { from: dave, text: 'brb' });
  add(LIBERA, '#lurker', 3, 'message', '{not json');
  add(LIBERA, '#lurker', 2.9, 'message', { text: 'nobody said this' });
  add(LIBERA, '#gone', 50, 'message', { from: dave, text: 'left\u2028this\u2029one' });
  add(LIBERA, 'carol[]', 20, 'message', { from: { mode: '', nick: 'Carol[]' }, text: 'hey' });
  add(LIBERA, 'carol[]', 19, 'message', {
    from: { mode: '', nick: 'Alice_' },
    text: 'yo',
    self: true,
  });
  add(LIBERA, 'erin', 2, 'notice', { from: { mode: '', nick: 'Erin' }, text: 'psst' });
  add(LIBERA, '#lurker', 396, 'chghost', { from: dave, new_ident: 'd', new_host: 'old/host' });
  add(LIBERA, '#lurker', 395, 'kick', {
    from: { mode: '@', nick: 'op' },
    target: { mode: '', nick: 'Alice' },
    text: 'out',
    highlight: true,
  });
  // One buffer under two stored names, the older of them read last.
  add(LIBERA, 'gus[', 1, 'message', { from: { mode: '', nick: 'Gus[' }, text: 'new' });
  add(LIBERA, 'gus{', 100, 'message', { from: { mode: '', nick: 'gus{' }, text: 'old' });
  add(REMOVED, '#old', 10, 'message', { from: dave, text: 'a network she removed' });
  db.close();
}
