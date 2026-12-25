// Copyright (c) 2026 Brad Root
// SPDX-License-Identifier: MPL-2.0

// Writes a .lurk: the zip Lurker's own export makes and its import reads
// (lurker/server/db/exportSchema.ts). test/lurker.test.ts puts what this writes
// through Lurker's real importer.

import fs from 'node:fs';
import { Readable } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import yazl from 'yazl';
import type { ImportBuffer, ImportMessage, ImportSource } from './model.ts';

const EXPORT_FORMAT_VERSION = 2;

/** Lurker deletes these after `data.retention.event_hours` (a week unless the
 *  user changed it): EARLY_PRUNE_TYPES in lurker/shared/eventFilter.ts. */
export const EVENT_TYPES: ReadonlySet<string> = new Set([
  'join',
  'part',
  'quit',
  'nick',
  'mode',
  'chghost',
]);
export const EVENT_DAYS = 7;

export interface WriteOptions {
  /** False writes networks and buffers only. */
  messages: boolean;
  /** Keep joins, parts and the rest past a week, and turn off Lurker's limit on
   *  them so it doesn't delete them after the import. */
  keepEvents: boolean;
  now?: Date;
  onProgress?: (written: number) => void;
}

export interface WriteResult {
  networks: number;
  buffers: number;
  messages: number;
  oldEventsDropped: number;
}

export async function writeArchive(
  outPath: string,
  source: ImportSource,
  opts: WriteOptions,
): Promise<WriteResult> {
  const now = opts.now ?? new Date();
  const stamp = now.toISOString();
  const eventCutoff = new Date(now.getTime() - EVENT_DAYS * 86_400_000).toISOString();

  const networks = networkRows(source, stamp);
  const bufferIds = new Map(source.buffers.map((buffer, i) => [buffer, i + 1]));
  const lastRead = new Map<ImportBuffer, number>();
  let written = 0;
  let oldEventsDropped = 0;

  function* lines(): Generator<string> {
    for (const message of source.messages()) {
      if (!opts.keepEvents && EVENT_TYPES.has(message.type) && message.time < eventCutoff) {
        oldEventsDropped += 1;
        continue;
      }
      const { buffer } = message;
      if (!bufferIds.has(buffer))
        throw new Error(`message for an unlisted buffer: ${buffer.target}`);
      written += 1;
      if (buffer.readAt === undefined || message.time <= buffer.readAt) {
        lastRead.set(buffer, written);
      }
      if (written % 50_000 === 0) opts.onProgress?.(written);
      yield `${ndjsonLine(messageRow(written, message))}\n`;
    }
  }

  // The archive holds passwords in plain text, so only its owner may read it.
  // 'wx': never write over a file that is already there.
  const out = fs.createWriteStream(outPath, { flags: 'wx', mode: 0o600 });
  const zip = new yazl.ZipFile();
  const saved = pipeline(zip.outputStream, out);
  // Awaited below; a failure before that must not count as unhandled.
  saved.catch(() => {});
  let created = false;
  out.once('open', () => (created = true));

  try {
    if (opts.messages) {
      const stream = Readable.from(lines());
      zip.addReadStream(stream, 'messages.ndjson');
      // data.json has the read markers, which the messages decide.
      await Promise.race([finished(stream), saved]);
    }
    const data = {
      users: [{ username: source.username }],
      networks,
      buffers: source.buffers.map((buffer) => ({
        id: bufferIds.get(buffer),
        user_id: 1,
        network_id: buffer.networkId,
        target: buffer.target,
        kind: kindOf(buffer),
        state: buffer.open ? 'open' : 'closed',
        autojoin: buffer.autojoin ? 1 : 0,
        key: buffer.key ?? null,
        created_at: stamp,
        closed_at: buffer.open ? null : stamp,
      })),
      buffer_reads: [...lastRead].map(([buffer, messageId]) => ({
        user_id: 1,
        buffer_id: bufferIds.get(buffer),
        last_read_message_id: messageId,
        updated_at: buffer.readAt ?? stamp,
        cleared_before_message_id: null,
        cleared_at: null,
      })),
      pinned_buffers: source.buffers
        .filter((buffer) => buffer.pinned)
        .map((buffer, position) => ({
          user_id: 1,
          buffer_id: bufferIds.get(buffer),
          network_id: buffer.networkId,
          position,
          created_at: stamp,
        })),
      user_settings:
        opts.messages && opts.keepEvents
          ? [{ user_id: 1, key: 'data.retention.event_hours', value: '0', updated_at: stamp }]
          : [],
    };
    const manifest = {
      export_format_version: EXPORT_FORMAT_VERSION,
      exported_at: stamp,
      generator: 'lurker-import',
      source_user_id: 1,
      sections: opts.messages ? ['data', 'messages'] : ['data'],
      counts: {
        ...Object.fromEntries(Object.entries(data).map(([table, rows]) => [table, rows.length])),
        messages: written,
      },
    };
    zip.addBuffer(Buffer.from(JSON.stringify(data, null, 2)), 'data.json');
    zip.addBuffer(Buffer.from(JSON.stringify(manifest, null, 2)), 'manifest.json');
    zip.end();
    await saved;
  } catch (err) {
    out.destroy();
    if (created) fs.rmSync(outPath, { force: true });
    throw err;
  }

  return {
    networks: networks.length,
    buffers: source.buffers.length,
    messages: written,
    oldEventsDropped,
  };
}

function kindOf(buffer: ImportBuffer): 'channel' | 'dm' {
  return /^[#&+!]/.test(buffer.target) ? 'channel' : 'dm';
}

function networkRows(source: ImportSource, stamp: string): Record<string, unknown>[] {
  const taken = new Set<string>();
  return source.networks.map((network, position) => {
    let name = network.name;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${network.name} (${n})`;
    taken.add(name.toLowerCase());
    return {
      id: network.id,
      user_id: 1,
      name,
      host: network.host,
      port: network.port,
      tls: network.tls ? 1 : 0,
      nick: network.nick,
      username: network.username ?? null,
      realname: network.realname ?? null,
      server_password: network.serverPassword ?? null,
      autoconnect: network.autoconnect ? 1 : 0,
      created_at: stamp,
      sasl_account: network.saslAccount ?? null,
      sasl_password: network.saslPassword ?? null,
      connect_commands: network.connectCommands ?? null,
      client_cert: network.clientCert ?? null,
      client_key: network.clientKey ?? null,
      position,
    };
  });
}

const KINDS: Record<string, string> = { message: 'privmsg', action: 'action', notice: 'notice' };

// Every column Lurker's exporter writes: its message import fills in only some
// of the NOT NULL ones itself.
// Lurker reads this file with Node's readline, which also ends a line at
// U+2028 and U+2029. JSON.stringify leaves both raw inside a string.
function ndjsonLine(row: Record<string, unknown>): string {
  return JSON.stringify(row).replace(/[\u2028\u2029]/g, (c) =>
    c === '\u2028' ? '\\u2028' : '\\u2029',
  );
}

function messageRow(id: number, message: ImportMessage): Record<string, unknown> {
  return {
    id,
    network_id: message.buffer.networkId,
    target: message.buffer.target,
    time: message.time,
    type: message.type,
    nick: message.nick,
    text: message.text ?? null,
    kind: KINDS[message.type] ?? null,
    self: message.self ? 1 : 0,
    extra: message.extra ? JSON.stringify(message.extra) : null,
    userhost: message.userhost ?? null,
    matched_rule_id: null,
    alt: 0,
    from_ignored: 0,
    mirrored: 0,
    notable: 1,
    msgid: message.msgid ?? null,
    reply_msgid: message.replyMsgid ?? null,
    reply_to_self: 0,
    reply_root_msgid: null,
    redacted_at: null,
    redacted_by: null,
    redact_reason: null,
    redacted_text: null,
  };
}
