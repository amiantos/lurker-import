#!/usr/bin/env node
// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { EVENT_DAYS, writeArchive } from './archive.ts';
import { DM_CHOICES, type DmChoice, RECENT_DAYS, chooseOpenDms, staleDms } from './dms.ts';
import { type ImportSource, SourceError, type SourceReport } from './model.ts';
import { countSojuMessages, listSojuUsers, openSoju, readSoju } from './sources/soju.ts';
import { HALLOY_USER, readHalloy } from './sources/halloy.ts';
import { listLoungeUsers, readLounge } from './sources/thelounge.ts';
import {
  countQuasselMessages,
  listQuasselUsers,
  openQuassel,
  readQuassel,
} from './sources/quassel.ts';
import { listZncUsers, readZnc } from './sources/znc.ts';

interface Opened {
  users: string[];
  read: (user: string) => { source: ImportSource; report: SourceReport; messageCount: number };
  close: () => void;
}

interface Source {
  /** What the user calls it. */
  label: string;
  /** What to point it at, for the error when that is missing. */
  wants: string;
  open: (file: string, opts: { dataDir?: string; timezone?: string }) => Opened;
  /** Why a user with networks might have no history. */
  noHistory?: string;
}

const SOURCES: Record<string, Source> = {
  soju: {
    label: 'soju',
    wants: "soju's database",
    noHistory:
      'There is no history in this database. If soju uses "message-store fs", it is in log ' +
      "files, which this can't read yet",
    open(file) {
      const db = openSoju(file);
      return {
        users: listSojuUsers(db),
        read: (user) => ({ ...readSoju(db, user), messageCount: countSojuMessages(db, user) }),
        close: () => db.close(),
      };
    },
  },
  halloy: {
    label: 'Halloy',
    wants: "Halloy's config folder",
    open(dir, opts) {
      return { users: [HALLOY_USER], read: () => readHalloy(dir, opts), close: () => {} };
    },
  },
  quassel: {
    label: 'Quassel',
    wants: "the Quassel core's database",
    noHistory: 'There is no history in this database',
    open(file) {
      const db = openQuassel(file);
      return {
        users: listQuasselUsers(db),
        read: (user) => ({
          ...readQuassel(db, user),
          messageCount: countQuasselMessages(db, user),
        }),
        close: () => db.close(),
      };
    },
  },
  znc: {
    label: 'ZNC',
    wants: "ZNC's folder",
    noHistory:
      "There is no history: ZNC only keeps it with the log module loaded, in that module's own layout",
    open(dir, opts) {
      return {
        users: listZncUsers(dir),
        read: (user) => readZnc(dir, user, opts),
        close: () => {},
      };
    },
  },
  thelounge: {
    label: 'The Lounge',
    wants: "The Lounge's folder",
    open(dir) {
      const closers: (() => void)[] = [];
      return {
        users: listLoungeUsers(dir),
        read(user) {
          const { close, ...read } = readLounge(dir, user);
          closers.push(close);
          return read;
        },
        close: () => closers.forEach((close) => close()),
      };
    },
  },
};

const USAGE = `Convert another IRC client's history and settings into a file Lurker can import.

  lurker-import soju <main.db> [--user <name>] [-o <file.lurk>]
  lurker-import thelounge <folder> [--user <name>] [-o <file.lurk>]
  lurker-import halloy <folder> [--data <folder>] [-o <file.lurk>]
  lurker-import quassel <quassel-storage.sqlite> [--user <name>] [-o <file.lurk>]
  lurker-import znc <folder> [--user <name>] [--timezone <zone>] [-o <file.lurk>]

For The Lounge, <folder> is the one with config.js in it: ~/.thelounge, or the
folder mounted at /var/opt/thelounge in Docker.
For Halloy, <folder> is the one with config.toml in it.
For ZNC, <folder> is the one with configs in it: ~/.znc

Options
  --user <name>     Whose data to convert. Needed when there is more than one user.
  --timezone <zone> ZNC only: the time zone its logs were written in, like
                    Europe/Berlin. Default: the ZNC user's, or this computer's.
  --data <folder>   Halloy only: the folder its history folder is in, when that
                    isn't found by itself.
  -o, --output      Where to write it. Default: <user>.lurk
  --no-messages     Networks and channels only, no history.
  --keep-events     Keep all joins, parts, quits, nick and mode changes.
                    Without it, only the last ${EVENT_DAYS} days of them (--no-keep-events).
  --open-dms <which>
                    recent (the default): DMs from the last ${RECENT_DAYS} days, and pinned ones.
                    all, or none. The others come in closed, history included.
  -h, --help

If the other client is running, stop it or convert a copy of its files.`;

/** MAX_IMPORT_BYTES in lurker/server/services/uploadLimits.ts. */
const MAX_IMPORT_BYTES = 500 * 1024 * 1024;

class UsageError extends Error {}

const count = (n: number, thing: string): string =>
  `${n.toLocaleString('en-US')} ${thing}${n === 1 ? '' : 's'}`;

/** Null when there is nobody to ask: the caller has a default. */
async function ask(question: string): Promise<string | null> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim().toLowerCase();
  } finally {
    rl.close();
  }
}

async function askUser(users: string[]): Promise<string> {
  const answer = await ask(`Which user? ${users.join(', ')}: `);
  const user = users.find((name) => name.toLowerCase() === answer);
  if (!user) throw new UsageError(`say which user with --user: ${users.join(', ')}`);
  return user;
}

async function askDms(stale: number): Promise<DmChoice> {
  const answer = await ask(
    `${count(stale, 'DM')} had no messages in the last ${RECENT_DAYS} days.\n` +
      'Open them in Lurker too? Closed ones keep their history. [y/N] ',
  );
  return answer !== null && /^y(es)?$/.test(answer) ? 'all' : 'recent';
}

async function askKeepEvents(): Promise<boolean> {
  const answer = await ask(
    `Lurker keeps ${EVENT_DAYS} days of joins, parts, quits, nick and mode changes.\n` +
      'Keep all of yours instead? This also turns that limit off in Lurker. [y/N] ',
  );
  return answer !== null && /^y(es)?$/.test(answer);
}

async function main(): Promise<void> {
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      allowNegative: true,
      options: {
        user: { type: 'string' },
        data: { type: 'string' },
        timezone: { type: 'string' },
        output: { type: 'string', short: 'o' },
        messages: { type: 'boolean', default: true },
        'keep-events': { type: 'boolean' },
        'open-dms': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const { values, positionals } = args;
  if (values.help || positionals.length === 0) {
    console.log(USAGE);
    return;
  }
  const [sourceName, file, ...extra] = positionals;
  const kind = Object.hasOwn(SOURCES, sourceName!) ? SOURCES[sourceName!]! : undefined;
  if (!kind) {
    throw new UsageError(
      `can't import from "${sourceName}" yet, only ${Object.keys(SOURCES).join(', ')}`,
    );
  }
  if (!file || extra.length) throw new UsageError(`give it one path: ${kind.wants}`);

  const openDms = DM_CHOICES.find((choice) => choice === values['open-dms']);
  if (values['open-dms'] !== undefined && !openDms) {
    throw new UsageError(`--open-dms takes ${DM_CHOICES.join(', ')}`);
  }

  const opened = kind.open(file, { dataDir: values.data, timezone: values.timezone });
  try {
    const { users } = opened;
    if (users.length === 0) throw new SourceError(`no users in ${file}`);
    const user = values.user ?? (users.length === 1 ? users[0]! : await askUser(users));

    const { source, report, messageCount } = opened.read(user);
    const output = values.output ?? `${user.replace(/[/\\]/g, '-')}.lurk`;
    if (fs.existsSync(output)) throw new UsageError(`${output} already exists`);
    if (!fs.existsSync(path.dirname(output))) {
      throw new UsageError(`there is no folder ${path.dirname(output)}`);
    }

    if (values.messages && messageCount === 0 && kind.noHistory) {
      report.warnings.push(kind.noHistory);
    }
    const now = new Date();
    const stale = staleDms(source.buffers, now).length;
    chooseOpenDms(source.buffers, openDms ?? (stale ? await askDms(stale) : 'recent'), now);
    const keepEvents = values.messages && (values['keep-events'] ?? (await askKeepEvents()));
    const result = await writeArchive(output, source, {
      messages: values.messages,
      keepEvents,
      onProgress: (n) => console.log(`  ${count(n, 'message')}…`),
    });

    console.log(
      `Wrote ${output}: ${count(result.networks, 'network')}, ${count(result.buffers, 'buffer')}, ` +
        `${count(result.messages, 'message')}.`,
    );
    if (result.oldEventsDropped) {
      console.log(
        `Left out ${count(result.oldEventsDropped, 'event')} older than ${EVENT_DAYS} days. ` +
          '--keep-events keeps them.',
      );
    }
    if (keepEvents) {
      console.log(
        "Lurker's event limit will be off. A server with its own limit still applies it.",
      );
    }
    if (fs.statSync(output).size > MAX_IMPORT_BYTES) {
      report.warnings.push(
        'The file is over 500 MB, the most Lurker accepts. --no-messages leaves the history out',
      );
    }
    const skipped = [...report.skipped].map(([why, n]) => `${why} ${n}`);
    if (skipped.length) console.log(`Lines Lurker has no place for: ${skipped.join(', ')}.`);
    for (const warning of report.warnings) console.log(`! ${warning}.`);
    console.log(
      '\nIn Lurker, sign in to a new account and import it under Settings > data.\n' +
        `Disconnect ${kind.label} first, or the two will fight over your nick.\n` +
        'The file has your network passwords in it, unencrypted. Delete it when you are done.',
    );
  } finally {
    opened.close();
  }
}

try {
  await main();
} catch (err) {
  const known = err instanceof UsageError || err instanceof SourceError;
  console.error(known ? `lurker-import: ${err.message}` : err);
  process.exitCode = 1;
}
