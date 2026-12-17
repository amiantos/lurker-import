// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Run by lurker.test.ts under Lurker's own tsx, with DATABASE_PATH on a scratch
// file: <lurker dir> <archive> <result file>.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [lurker, archive, out] = process.argv.slice(2) as [string, string, string];
if (!process.env.DATABASE_PATH) throw new Error('DATABASE_PATH must name a scratch database');
const load = (file: string) => import(pathToFileURL(path.join(lurker, file)).href);

const { default: db } = await load('server/db/index.ts');
const { createUser } = await load('server/db/users.ts');
const { importFromZipFile } = await load('server/services/importService.ts');
const { effectiveEventRetentionHours } = await load('server/services/retentionLimits.ts');
const { EARLY_PRUNE_TYPES } = await load('shared/eventFilter.ts');

const user = createUser('imported');
const { counts } = await importFromZipFile(user.id, archive);
const buffers = db
  .prepare(
    `SELECT b.target, b.state, COUNT(m.id) AS messages,
            COALESCE(SUM(m.id > r.last_read_message_id OR r.last_read_message_id IS NULL), 0) AS unread
       FROM buffers b
       LEFT JOIN messages m ON m.buffer_id = b.id
       LEFT JOIN buffer_reads r ON r.buffer_id = b.id
      WHERE b.user_id = ? AND b.network_id IS NOT NULL AND b.target NOT LIKE ':%'
      GROUP BY b.id ORDER BY b.target COLLATE NOCASE`,
  )
  .all(user.id)
  .map((row: Record<string, unknown>) => (row.messages === 0 ? { ...row, unread: 0 } : row));

fs.writeFileSync(
  out,
  JSON.stringify({
    counts,
    buffers,
    eventHours: effectiveEventRetentionHours(user.id),
    earlyPruneTypes: [...EARLY_PRUNE_TYPES],
  }),
);
process.exit(0);
