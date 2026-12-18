// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import { DatabaseSync } from 'node:sqlite';

// The tables the reader uses, as soju declares them (database/sqlite_schema.sql
// at d94ad0d, without its foreign keys and indexes).
const SCHEMA = `
CREATE TABLE User (id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, password TEXT,
  admin INTEGER NOT NULL DEFAULT 0, realname TEXT, nick TEXT, created_at TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, downstream_interacted_at TEXT,
  max_networks INTEGER NOT NULL DEFAULT -1);
CREATE TABLE Network (id INTEGER PRIMARY KEY, name TEXT, user INTEGER NOT NULL, addr TEXT NOT NULL,
  nick TEXT, username TEXT, realname TEXT, certfp TEXT, pass TEXT, connect_commands TEXT,
  sasl_mechanism TEXT, sasl_plain_username TEXT, sasl_plain_password TEXT, sasl_external_cert BLOB,
  sasl_external_key BLOB, auto_away INTEGER NOT NULL DEFAULT 1, enabled INTEGER NOT NULL DEFAULT 1);
CREATE TABLE Channel (id INTEGER PRIMARY KEY, network INTEGER NOT NULL, name TEXT NOT NULL, key TEXT,
  detached INTEGER NOT NULL DEFAULT 0);
CREATE TABLE ReadReceipt (id INTEGER PRIMARY KEY, network INTEGER NOT NULL, target TEXT NOT NULL,
  timestamp TEXT NOT NULL);
CREATE TABLE Message (id INTEGER PRIMARY KEY, target INTEGER NOT NULL, raw TEXT NOT NULL,
  time TEXT NOT NULL, sender TEXT NOT NULL, text TEXT);
CREATE TABLE MessageTarget (id INTEGER PRIMARY KEY, network INTEGER NOT NULL, target TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0, muted INTEGER NOT NULL DEFAULT 0,
  blocked INTEGER NOT NULL DEFAULT 0);
`;

export const NOW = new Date('2026-12-17T12:00:00.000Z');
export const daysAgo = (days: number): string =>
  new Date(NOW.getTime() - days * 86_400_000).toISOString();

/** alice: libera (a channel, a left channel, a DM), a disabled plaintext
 *  network, a unix socket. bob: a network that must never show up in hers. */
export function writeSojuFixture(file: string): void {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.exec(`
    INSERT INTO User (id, username, nick, created_at) VALUES (1, 'alice', 'Alice', ''), (2, 'bob', NULL, '');
    INSERT INTO Network (id, name, user, addr, pass, connect_commands, sasl_mechanism,
        sasl_plain_username, sasl_plain_password, enabled) VALUES
      (3, 'libera', 1, 'irc.libera.chat', 'srvpass', 'PRIVMSG Q :hi' || char(13, 10) || 'MODE Alice +g',
        'PLAIN', 'alice', 'hunter2', 1),
      (4, NULL, 1, 'irc+insecure://irc.example.org:7000', NULL, NULL, NULL, NULL, NULL, 0),
      (5, 'sock', 1, 'irc+unix:///run/irc', NULL, NULL, NULL, NULL, NULL, 1),
      (6, 'bobnet', 2, 'irc.bob.example', NULL, NULL, NULL, NULL, NULL, 1);
    UPDATE Network SET sasl_mechanism = 'EXTERNAL', sasl_external_cert = x'01',
      sasl_external_key = x'02' WHERE id = 4;
    INSERT INTO Channel (network, name, key, detached) VALUES (3, '#Lurker', 'sekrit', 0), (3, '#quiet', NULL, 1);
    INSERT INTO MessageTarget (id, network, target, pinned, muted) VALUES
      (10, 3, '#lurker', 0, 0), (11, 3, '#gone', 0, 0), (12, 3, 'carol{}', 1, 1), (13, 6, '#bob', 0, 0);
    INSERT INTO ReadReceipt (network, target, timestamp) VALUES (3, '#lurker', '${daysAgo(2)}');
  `);
  const insert = db.prepare(
    'INSERT INTO Message (target, raw, time, sender) VALUES (?, CAST(? AS TEXT), ?, ?)',
  );
  const add = (target: number, days: number, raw: string | Uint8Array, sender: string): void => {
    insert.run(target, raw, daysAgo(days), sender);
  };
  // Not in time order: ids must come out in time order anyway.
  add(10, 1, '@msgid=m3;+draft/reply=m1 :dave!d@h PRIVMSG #Lurker :unread', 'dave');
  add(10, 400, ':dave!d@h JOIN #Lurker', 'dave');
  add(10, 399, '@msgid=m1 :dave!d@h PRIVMSG #Lurker :old chat', 'dave');
  add(10, 398, ':dave!d@h KICK #Lurker alice_ :bye', 'dave');
  add(10, 6, ':dave!d@h QUIT :gone fishing', 'dave');
  add(10, 5, ':ChanServ!c@s MODE #Lurker +o-b+l dave *!*@x 50', 'ChanServ');
  add(10, 4, ':Alice_!a@h PRIVMSG #Lurker :\x01ACTION waves\x01', 'Alice_');
  add(10, 3, Buffer.from(':dave!d@h PRIVMSG #Lurker :caf\xe9', 'latin1'), 'dave');
  add(10, 3, ':dave!d@h PRIVMSG #Lurker :\x01VERSION\x01', 'dave');
  add(11, 50, ':dave!d@h PRIVMSG #gone :left this one', 'dave');
  add(12, 20, ':Carol[]!c@h PRIVMSG Alice_ :hey', 'Carol[]');
  add(12, 19, ':Alice_!a@h PRIVMSG Carol[] :hey yourself', 'Alice_');
  add(13, 1, ':eve!e@h PRIVMSG #bob :bob only', 'eve');
  db.close();
}
