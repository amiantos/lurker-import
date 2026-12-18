// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { DatabaseSync } from 'node:sqlite';

// The columns of Quassel's SQLite schema that matter here, under its names.
const SCHEMA = `
CREATE TABLE quasseluser (userid INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL);
CREATE TABLE coreinfo (key TEXT NOT NULL PRIMARY KEY, value TEXT);
CREATE TABLE sender (senderid INTEGER PRIMARY KEY, sender TEXT NOT NULL, realname TEXT, avatarurl TEXT);
CREATE TABLE identity (identityid INTEGER PRIMARY KEY, userid INTEGER NOT NULL, identityname TEXT NOT NULL,
  realname TEXT NOT NULL, ident TEXT, sslcert BLOB, sslkey BLOB);
CREATE TABLE identity_nick (nickid INTEGER PRIMARY KEY, identityid INTEGER NOT NULL, nick TEXT NOT NULL);
CREATE TABLE network (networkid INTEGER PRIMARY KEY, userid INTEGER NOT NULL, networkname TEXT NOT NULL,
  identityid INTEGER NOT NULL DEFAULT 1, perform TEXT, useautoidentify INTEGER NOT NULL DEFAULT 0,
  autoidentifyservice TEXT, autoidentifypassword TEXT, usesasl INTEGER NOT NULL DEFAULT 0, saslaccount TEXT,
  saslpassword TEXT, rejoinchannels INTEGER NOT NULL DEFAULT 0, connected INTEGER NOT NULL DEFAULT 0);
CREATE TABLE ircserver (serverid INTEGER PRIMARY KEY, userid INTEGER NOT NULL, networkid INTEGER NOT NULL,
  hostname TEXT NOT NULL, port INTEGER NOT NULL DEFAULT 6667, password TEXT, ssl INTEGER NOT NULL DEFAULT 0,
  useproxy INTEGER NOT NULL DEFAULT 0, sslverify INTEGER NOT NULL DEFAULT 0);
CREATE TABLE buffer (bufferid INTEGER PRIMARY KEY, userid INTEGER NOT NULL, networkid INTEGER NOT NULL,
  buffername TEXT NOT NULL, buffercname TEXT NOT NULL, buffertype INTEGER NOT NULL DEFAULT 0,
  lastmsgid INTEGER NOT NULL DEFAULT 0, lastseenmsgid INTEGER NOT NULL DEFAULT 0, key TEXT,
  joined INTEGER NOT NULL DEFAULT 0);
CREATE TABLE backlog (messageid INTEGER PRIMARY KEY, time INTEGER NOT NULL, bufferid INTEGER NOT NULL,
  type INTEGER NOT NULL, flags INTEGER NOT NULL, senderid INTEGER NOT NULL, senderprefixes TEXT, message TEXT);
`;

export const T = {
  plain: 0x1,
  notice: 0x2,
  action: 0x4,
  nick: 0x8,
  mode: 0x10,
  join: 0x20,
  part: 0x40,
  quit: 0x80,
  kick: 0x100,
  server: 0x400,
  dayChange: 0x2000,
  topic: 0x4000,
  netsplitJoin: 0x8000,
  netsplitQuit: 0x10000,
};

/** 2026-12-10T13:00:00Z, and a second for each line after it. */
export const START = Date.parse('2026-12-10T13:00:00Z');

/** alice: libera (a channel she is in, one she left, two DMs, a status
 *  window), a second network with a certificate, and one with no server.
 *  bob's must never show in hers. `seconds` writes an old schema's times. */
export function writeQuasselFixture(file: string, opts: { seconds?: boolean } = {}): void {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  const run = (sql: string, ...args: (string | number | null)[]): void => {
    db.prepare(sql).run(...args);
  };
  run("INSERT INTO coreinfo VALUES ('schemaversion', ?)", opts.seconds ? '30' : '32');
  run("INSERT INTO quasseluser VALUES (1, 'alice', 'x'), (2, 'bob', 'x')");
  run(
    `INSERT INTO identity VALUES (1, 1, 'main', 'Alice A', 'alice', NULL, NULL),
       (2, 1, 'cert', 'Alice C', '', ?, ?), (3, 2, 'bob', 'Bob', 'bob', NULL, NULL)`,
    '-----BEGIN CERTIFICATE-----\nCERT\n-----END CERTIFICATE-----\n',
    '-----BEGIN PRIVATE KEY-----\nKEY\n-----END PRIVATE KEY-----\n',
  );
  run(
    "INSERT INTO identity_nick VALUES (1, 1, 'Alice'), (2, 1, 'Alice_'), (3, 2, 'acert'), (4, 3, 'bob')",
  );
  run(
    `INSERT INTO network (networkid, userid, networkname, identityid, perform, useautoidentify,
       autoidentifyservice, autoidentifypassword, usesasl, saslaccount, saslpassword, rejoinchannels, connected)
     VALUES (1, 1, 'libera', 1, ?, 1, 'NickServ', 'nickpw', 1, 'alice', 'hunter 2', 1, 1),
            (2, 1, 'certnet', 2, '', 0, '', '', 0, '', '', 0, 0),
            (3, 1, 'plain', 2, NULL, 0, NULL, NULL, 0, NULL, NULL, 1, 0),
            (4, 1, 'empty', 1, NULL, 0, NULL, NULL, 0, NULL, NULL, 0, 0),
            (5, 2, 'bobnet', 3, NULL, 0, NULL, NULL, 0, NULL, NULL, 0, 1)`,
    [
      '/mode +g',
      '',
      '/msg Q hi there',
      '/quote CAP REQ :x',
      'not a command',
      '/setkey #secret hunter2',
      '/wait 700; /j #late, later key',
      '/wait 99999999999999999999; /join #never',
      '/ns identify pw',
      '/ctcp bot version',
      '/umode +x',
    ].join('\n'),
  );
  run(
    `INSERT INTO ircserver (serverid, userid, networkid, hostname, port, password, ssl, useproxy, sslverify)
     VALUES (1, 1, 1, 'irc.libera.chat', 6697, 'srv pass', 1, 0, 1),
            (2, 1, 1, 'irc.eu.libera.chat', 6697, NULL, 1, 0, 1),
            (3, 1, 2, 'irc.cert.example', 6697, NULL, 1, 1, 0),
            (4, 1, 3, 'irc.plain.example', 7000, '', 0, 0, 0),
            (5, 2, 5, 'irc.bob.example', 6667, NULL, 0, 0, 0)`,
  );
  // type 1 = status, 2 = channel, 4 = query.
  run(
    `INSERT INTO buffer (bufferid, userid, networkid, buffername, buffercname, buffertype, key, joined)
     VALUES (1, 1, 1, '', '', 1, NULL, 0),
            (2, 1, 1, '#Lurker', '#lurker', 2, 'sekrit', 1),
            (3, 1, 1, '#gone', '#gone', 2, NULL, 0),
            (4, 1, 1, 'Carol', 'carol', 4, NULL, 0),
            (5, 1, 1, 'Erin', 'erin', 4, NULL, 0),
            (6, 1, 3, '#plain', '#plain', 2, NULL, 1),
            (7, 2, 5, '#bob', '#bob', 2, NULL, 1),
            (8, 1, 4, '#nowhere', '#nowhere', 2, NULL, 1)`,
  );

  const senders = new Map<string, number>();
  const sender = (who: string): number => {
    if (!senders.has(who)) {
      senders.set(who, senders.size + 1);
      run('INSERT INTO sender (senderid, sender) VALUES (?, ?)', senders.size, who);
    }
    return senders.get(who)!;
  };
  let id = 0;
  const line = (
    buffer: number,
    type: number,
    who: string,
    text: string,
    flags = 0,
    at?: number,
  ): void => {
    id += 1;
    const ms = at ?? START + (id - 1) * 1000;
    run(
      'INSERT INTO backlog (messageid, time, bufferid, type, flags, senderid, message) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      opts.seconds ? Math.floor(ms / 1000) : ms,
      buffer,
      type,
      flags,
      sender(who),
      text,
    );
    run('UPDATE buffer SET lastmsgid = ? WHERE bufferid = ?', id, buffer);
  };
  const dave = 'dave!d@h';
  line(5, T.plain, 'Erin!e@h', 'long ago', 0, Date.parse('2026-01-05T12:00:00Z'));
  line(2, T.join, dave, '#Lurker');
  line(2, T.plain, dave, 'hello');
  line(2, T.plain, 'Alice!alice@host', 'hi dave', 1);
  line(2, T.action, 'Alice', 'waves', 1);
  line(2, T.notice, dave, 'a notice');
  line(2, T.topic, '', 'dave has changed topic for #Lurker to: "the "new" topic"');
  line(2, T.topic, '', 'Topic set by dave on 2026-12-01 10:00:00 UTC');
  line(2, T.mode, 'ChanServ!c@services', '#Lurker +o-b dave *!*@x');
  line(2, T.kick, 'op!o@h', 'Alice_ bye now');
  line(2, T.kick, 'Alice!alice@host', 'dave', 1);
  line(2, T.nick, dave, 'dave2');
  line(2, T.nick, 'Ally', 'Ally', 1);
  line(2, T.nick, 'zed!z@h', 'ZED');
  line(2, T.plain, dave, 'from the year 287396', 0, 9e15);
  line(2, T.part, 'dave2!d@h', '');
  line(2, T.quit, 'zed!z@h', 'gone fishing');
  line(2, T.netsplitQuit, '', 'ann!a@h#:#ben!b@h#:#a.example b.example');
  line(2, T.netsplitJoin, '', 'ann!a@h#:#ben!b@h#:#a.example b.example');
  line(2, T.dayChange, '', '');
  line(2, T.server, 'irc.libera.chat', 'something the server said');
  line(1, T.server, 'irc.libera.chat', 'Welcome');
  line(1, T.mode, 'Alice', 'Alice +i', 1);
  line(3, T.plain, dave, 'left this one');
  line(4, T.plain, 'Carol!c@h', 'hey');
  line(4, T.plain, 'Alice', 'yo', 1);
  // Flags 0x20: matched an ignore rule, kept by the core and hidden.
  line(2, T.plain, 'troll!t@h', 'you never saw this', 0x20);
  line(6, T.plain, dave, 'plain talk');
  line(7, T.plain, 'eve!e@h', 'bob only');
  line(8, T.plain, dave, 'on a network with no server');
  // Read up to "hi dave" in the channel; Carol's DM was never opened.
  run('UPDATE buffer SET lastseenmsgid = 4 WHERE bufferid = 2');
  db.close();
}
