import { existsSync } from 'node:fs';
import { mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import type pg from 'pg';
import { config } from '../src/config.js';
import {
  buildHistoryDetail,
  memberFromHistoryRow,
  recordFromHistoryRow,
} from '../src/services/history-core.js';
import { voiceClipPath } from '../src/tts/cache.js';
import { isVoiceDialect } from '../src/tts/voices.js';
import type {
  HistoryGameRow,
  HistoryMemberRow,
  HistoryRecordRow,
} from '../src/types.js';

function isoRequired(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function recomputeHistoryHashes(client: pg.PoolClient): Promise<void> {
  const games = await client.query<HistoryGameRow>(
    'SELECT * FROM desk.history_games ORDER BY game_id ASC',
  );
  for (const game of games.rows) {
    const members = await client.query<HistoryMemberRow>(
      'SELECT * FROM desk.history_members WHERE game_id = $1',
      [game.game_id],
    );
    const records = await client.query<HistoryRecordRow>(
      'SELECT * FROM desk.history_records WHERE game_id = $1',
      [game.game_id],
    );
    const detail = buildHistoryDetail({
      schemaVersion: game.schema_version,
      gameId: game.game_id,
      roomNo: game.room_no,
      gameName: game.game_name,
      completionSeq: game.completion_seq,
      finalRevision: game.final_revision,
      endedAt: isoRequired(game.ended_at),
      members: members.rows.map(memberFromHistoryRow),
      records: records.rows.map(recordFromHistoryRow),
    });
    if (game.content_hash.trim() !== detail.contentHash) {
      await client.query(
        'UPDATE desk.history_games SET content_hash = $2 WHERE game_id = $1',
        [game.game_id, detail.contentHash],
      );
    }
    await client.query(
      `UPDATE desk.history_feed_events
       SET payload = jsonb_set(payload, '{contentHash}', to_jsonb($2::text), true)
       WHERE game_id = $1 AND event_type = 'game_completed'`,
      [game.game_id, detail.contentHash],
    );
  }
}

interface VoiceClipMigrationRow {
  user_id: string;
  dialect: string;
  path: string;
  old_id: string;
}

async function migrateVoiceClipPaths(client: pg.PoolClient): Promise<void> {
  const clips = await client.query<VoiceClipMigrationRow>(
    `SELECT c.user_id, c.dialect, c.path, u.id AS old_id
     FROM desk.user_voice_clips c
     JOIN desk.users u ON u.openid = c.user_id`,
  );
  for (const row of clips.rows) {
    if (!isVoiceDialect(row.dialect)) continue;
    const newPath = voiceClipPath(config.staticDir, row.user_id, row.dialect);
    if (row.path === newPath) continue;
    const oldPath = existsSync(row.path)
      ? row.path
      : voiceClipPath(config.staticDir, row.old_id, row.dialect);
    if (existsSync(oldPath) && !existsSync(newPath)) {
      try {
        await mkdir(dirname(newPath), { recursive: true });
        await rename(oldPath, newPath);
      } catch (error) {
        console.warn(
          '[migrate] 语音缓存文件改名失败，将按需重新生成',
          row.dialect,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    await client.query(
      `UPDATE desk.user_voice_clips SET path = $3
       WHERE user_id = $1 AND dialect = $2`,
      [row.user_id, row.dialect, newPath],
    );
  }
}

/**
 * 迁移 010 的事务内后置步骤：按 openid 重算历史 contentHash，
 * 把事件流 payload 中的 contentHash 同步更新，并重命名昵称语音缓存文件。
 */
export async function migrateOpenidArtifacts(client: pg.PoolClient): Promise<void> {
  await client.query('ALTER TABLE desk.history_games DISABLE TRIGGER history_games_immutable');
  await client.query('ALTER TABLE desk.history_members DISABLE TRIGGER history_members_immutable');
  await client.query('ALTER TABLE desk.history_records DISABLE TRIGGER history_records_immutable');
  await client.query(
    'ALTER TABLE desk.history_feed_events DISABLE TRIGGER history_feed_events_immutable',
  );
  try {
    await recomputeHistoryHashes(client);
    await migrateVoiceClipPaths(client);
  } finally {
    await client.query('ALTER TABLE desk.history_games ENABLE TRIGGER history_games_immutable');
    await client.query('ALTER TABLE desk.history_members ENABLE TRIGGER history_members_immutable');
    await client.query('ALTER TABLE desk.history_records ENABLE TRIGGER history_records_immutable');
    await client.query(
      'ALTER TABLE desk.history_feed_events ENABLE TRIGGER history_feed_events_immutable',
    );
  }
}
