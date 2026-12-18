// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// The converted fixture through Lurker's real importer, on a scratch database.
// Needs a Lurker checkout with its dependencies installed, in LURKER_DIR.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { EVENT_TYPES, writeArchive } from '../src/archive.ts';
import { readHalloy } from '../src/sources/halloy.ts';
import { openQuassel, readQuassel } from '../src/sources/quassel.ts';
import { readZnc } from '../src/sources/znc.ts';
import { convertFixture, convertLounge, scratchDir } from './convert.ts';
import { writeHalloyFixture } from './halloyFixture.ts';
import { NOW } from './sojuFixture.ts';
import { writeQuasselFixture } from './quasselFixture.ts';
import { writeZncFixture } from './zncFixture.ts';

const lurker = process.env.LURKER_DIR && path.resolve(process.env.LURKER_DIR);
const dir = scratchDir();
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function inLurker(archive: string) {
  const out = path.join(path.dirname(archive), 'result.json');
  execFileSync(
    path.join(lurker!, 'node_modules/.bin/tsx'),
    [path.join(import.meta.dirname, 'runLurkerImport.ts'), lurker!, archive, out],
    {
      cwd: lurker,
      env: { ...process.env, DATABASE_PATH: path.join(path.dirname(archive), 'lurker.db') },
      stdio: ['ignore', 'ignore', 'inherit'],
    },
  );
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}

describe.skipIf(!lurker)("Lurker's importer", () => {
  it('takes the archive whole', async () => {
    const { file, result } = await convertFixture(dir);
    const got = inLurker(file);
    expect(got.counts).toMatchObject({ networks: 2, buffers: 4, messages: result.messages });
    // No second copy of a buffer, so every line found the one it belongs to.
    expect(got.buffers).toEqual([
      { target: '#gone', state: 'closed', messages: 1, unread: 0 },
      { target: '#Lurker', state: 'open', messages: 7, unread: 1 },
      { target: '#quiet', state: 'open', messages: 0, unread: 0 },
      { target: 'Carol[]', state: 'open', messages: 2, unread: 0 },
    ]);
    expect(got.eventHours).toBe(168);
  }, 60_000);

  it('takes one from The Lounge, host changes included', async () => {
    const { file, result } = await convertLounge(dir, { keepEvents: true });
    const got = inLurker(file);
    expect(got.counts).toMatchObject({ networks: 2, buffers: 7, messages: result.messages });
    expect(got.buffers).toEqual([
      { target: '#gone', state: 'closed', messages: 1, unread: 0 },
      { target: '#Lurker', state: 'open', messages: 14, unread: 0 },
      { target: '#quiet', state: 'open', messages: 0, unread: 0 },
      { target: 'Carol[]', state: 'open', messages: 2, unread: 0 },
      { target: 'Erin', state: 'open', messages: 1, unread: 0 },
      { target: 'Frank', state: 'open', messages: 0, unread: 0 },
      { target: 'Gus[', state: 'open', messages: 2, unread: 0 },
    ]);
  }, 60_000);

  it('takes one from Halloy', async () => {
    const work = fs.mkdtempSync(path.join(dir, 'halloy-'));
    writeHalloyFixture(work);
    const file = path.join(work, 'out.lurk');
    const { source } = readHalloy(work);
    const result = await writeArchive(file, source, { messages: true, keepEvents: true, now: NOW });
    const got = inLurker(file);
    expect(got.counts).toMatchObject({ networks: 3, buffers: 7, messages: result.messages });
    expect(got.buffers).toEqual([
      { target: '#gone', state: 'closed', messages: 7, unread: 0 },
      // Read up to two days ago.
      { target: '#Lurker', state: 'open', messages: 18, unread: 4 },
      { target: '#ops', state: 'closed', messages: 1, unread: 0 },
      { target: '#quiet', state: 'open', messages: 0, unread: 0 },
      { target: 'Carol[]', state: 'open', messages: 2, unread: 0 },
      { target: 'Erin', state: 'open', messages: 1, unread: 0 },
      { target: 'Frank', state: 'open', messages: 0, unread: 0 },
    ]);
  }, 60_000);

  it('takes one from ZNC', async () => {
    const work = fs.mkdtempSync(path.join(dir, 'znc-'));
    writeZncFixture(work);
    const file = path.join(work, 'out.lurk');
    const { source } = readZnc(work, 'alice');
    const result = await writeArchive(file, source, { messages: true, keepEvents: true, now: NOW });
    const got = inLurker(file);
    expect(got.counts).toMatchObject({ networks: 3, buffers: 8, messages: result.messages });
    expect(got.buffers).toEqual([
      { target: '#gone', state: 'closed', messages: 1, unread: 0 },
      { target: '#Lurker', state: 'open', messages: 17, unread: 0 },
      { target: '#off', state: 'closed', messages: 0, unread: 0 },
      { target: '#plain', state: 'open', messages: 2, unread: 0 },
      { target: '#quiet', state: 'open', messages: 0, unread: 0 },
      { target: 'Carol[]', state: 'open', messages: 2, unread: 0 },
      { target: 'Erin', state: 'open', messages: 1, unread: 0 },
      { target: 'Fr\\ed', state: 'open', messages: 2, unread: 0 },
    ]);
  }, 60_000);

  it('takes one from Quassel', async () => {
    const file = path.join(fs.mkdtempSync(path.join(dir, 'quassel-')), 'q.sqlite');
    writeQuasselFixture(file);
    const db = openQuassel(file);
    const { source } = readQuassel(db, 'alice');
    const out = `${file}.lurk`;
    const result = await writeArchive(out, source, { messages: true, keepEvents: true, now: NOW });
    db.close();
    const got = inLurker(out);
    expect(got.counts).toMatchObject({ networks: 3, buffers: 5, messages: result.messages });
    expect(got.buffers).toEqual([
      { target: '#gone', state: 'closed', messages: 1, unread: 0 },
      // Read up to "hi dave", its third line of seventeen.
      { target: '#Lurker', state: 'open', messages: 17, unread: 14 },
      { target: '#plain', state: 'open', messages: 1, unread: 0 },
      { target: 'Carol', state: 'open', messages: 2, unread: 0 },
      { target: 'Erin', state: 'open', messages: 1, unread: 0 },
    ]);
  }, 60_000);

  it('turns the event limit off with the events kept', async () => {
    const { file } = await convertFixture(dir, { keepEvents: true });
    expect(inLurker(file).eventHours).toBe(0);
  }, 60_000);

  it('drops the same events this tool does', async () => {
    const { file } = await convertFixture(dir);
    const pruned: string[] = inLurker(file).earlyPruneTypes;
    const written = ['message', 'action', 'notice', 'kick', 'topic', ...EVENT_TYPES];
    expect(new Set(written.filter((type) => pruned.includes(type)))).toEqual(EVENT_TYPES);
  }, 60_000);
});
