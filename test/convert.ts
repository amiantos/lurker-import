// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import yauzl from 'yauzl';
import { writeArchive, type WriteOptions, type WriteResult } from '../src/archive.ts';
import type { ImportSource, SourceReport } from '../src/model.ts';
import { openSoju, readSoju } from '../src/sources/soju.ts';
import { readLounge } from '../src/sources/thelounge.ts';
import { writeLoungeFixture } from './loungeFixture.ts';
import { NOW, writeSojuFixture } from './sojuFixture.ts';

export interface Converted {
  file: string;
  result: WriteResult;
  report: SourceReport;
  source: ImportSource;
}

export const scratchDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'lurker-import-'));

export async function convertFixture(
  dir: string,
  opts: Partial<WriteOptions> = {},
): Promise<Converted> {
  const work = fs.mkdtempSync(path.join(dir, 'run-'));
  const dbFile = path.join(work, 'soju.db');
  const file = path.join(work, 'alice.lurk');
  writeSojuFixture(dbFile);
  const db = openSoju(dbFile);
  try {
    const { source, report } = readSoju(db, 'alice');
    const result = await writeArchive(file, source, {
      messages: true,
      keepEvents: false,
      now: NOW,
      ...opts,
    });
    return { file, result, report, source };
  } finally {
    db.close();
  }
}

export async function convertLounge(
  dir: string,
  opts: Partial<WriteOptions> & { msgid?: boolean; noId?: boolean } = {},
): Promise<Converted> {
  const work = fs.mkdtempSync(path.join(dir, 'run-'));
  const home = path.join(work, 'thelounge');
  const file = path.join(work, 'alice.lurk');
  fs.mkdirSync(home);
  const { msgid, noId, ...write } = opts;
  writeLoungeFixture(home, { msgid, noId });
  const { source, report, close } = readLounge(home, 'alice');
  try {
    const result = await writeArchive(file, source, {
      messages: true,
      keepEvents: false,
      now: NOW,
      ...write,
    });
    return { file, result, report, source };
  } finally {
    close();
  }
}

export async function unzip(file: string): Promise<Map<string, string>> {
  const { promise, resolve, reject } = Promise.withResolvers<Map<string, string>>();
  yauzl.open(file, { lazyEntries: true }, (openErr, zip) => {
    if (openErr) return reject(openErr);
    const out = new Map<string, string>();
    zip.on('error', reject);
    zip.on('end', () => resolve(out));
    zip.on('entry', (entry) => {
      zip.openReadStream(entry, async (err, stream) => {
        if (err) return reject(err);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) chunks.push(chunk as Buffer);
        out.set(entry.fileName, Buffer.concat(chunks).toString('utf8'));
        zip.readEntry();
      });
    });
    zip.readEntry();
  });
  return promise;
}
