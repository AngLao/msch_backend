import { pool, withReadOnlySnapshot, withTransaction } from '../db.js';
import { compareDecimal, isCanonicalDecimal } from '../domain/canonical.js';
import { HISTORY_FEED_SCHEMA_VERSION, HISTORY_SCHEMA_VERSION } from '../domain/history.js';
import { BizError, CODE_BUSINESS, CODE_GONE, CODE_UNREGISTERED } from '../errors.js';
import { newId } from '../ids.js';
import type {
  HistoryCompletedPayload,
  HistoryDetail,
  HistoryFeedEvent,
  HistorySyncResult,
  HistoryVisibilityPayload,
  HistoryVisibilityResult,
  SessionFeedEventRow,
} from '../types.js';
import { isoRequired, requireUser } from './common.js';
import { loadHistoryDetail } from './history-core.js';

export interface HistorySyncInput {
  cursor?: string | undefined;
  snapshotCursor?: string | undefined;
  limit?: number | undefined;
}

function assertCursor(value: string, label: string): string {
  if (!isCanonicalDecimal(value)) {
    throw new BizError(CODE_BUSINESS, `${label}格式不正确`);
  }
  return value;
}

function mapFeedEvent(row: SessionFeedEventRow): HistoryFeedEvent {
  if (row.schema_version !== HISTORY_FEED_SCHEMA_VERSION) {
    throw new Error(`unsupported history feed schemaVersion ${row.schema_version}`);
  }
  const payload = row.payload;
  if (typeof payload !== 'object' || payload === null) {
    throw new Error(`history feed event ${row.event_seq} has invalid payload`);
  }
  if (row.event_type === 'game_completed') {
    return {
      eventSeq: row.event_seq,
      eventType: 'game_completed',
      gameId: row.session_id,
      schemaVersion: row.schema_version,
      payload: payload as HistoryCompletedPayload,
      createdAt: isoRequired(row.created_at),
    };
  }
  if (row.event_type === 'history_hidden' || row.event_type === 'history_restored') {
    return {
      eventSeq: row.event_seq,
      eventType: row.event_type,
      gameId: row.session_id,
      schemaVersion: row.schema_version,
      payload: payload as HistoryVisibilityPayload,
      createdAt: isoRequired(row.created_at),
    };
  }
  throw new Error(`unknown history feed event type ${String(row.event_type)}`);
}

export async function syncHistory(
  userId: string,
  input: HistorySyncInput,
): Promise<HistorySyncResult> {
  const cursor = assertCursor(input.cursor ?? '0', 'cursor');
  const requestedSnapshot =
    input.snapshotCursor === undefined
      ? null
      : assertCursor(input.snapshotCursor, 'snapshotCursor');
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new BizError(CODE_BUSINESS, 'limit 须为 1-100 的整数');
  }
  await requireUser(pool, userId);

  return withReadOnlySnapshot(async (client) => {
    const headRes = await client.query<{ last_event_seq: string }>(
      'SELECT last_event_seq FROM desk.session_stream_state WHERE id = 1',
    );
    const head = headRes.rows[0]?.last_event_seq;
    if (head === undefined) throw new Error('session_stream_state is missing');
    const snapshot = requestedSnapshot ?? head;
    const invalid =
      compareDecimal(cursor, head) > 0 ||
      compareDecimal(snapshot, head) > 0 ||
      compareDecimal(snapshot, cursor) < 0;
    if (invalid) {
      return {
        schemaVersion: HISTORY_FEED_SCHEMA_VERSION,
        snapshotCursor: head,
        nextCursor: '0',
        hasMore: false,
        resetRequired: true,
        events: [],
      };
    }

    const res = await client.query<SessionFeedEventRow>(
      `SELECT *
       FROM desk.session_feed_events
       WHERE user_id = $1
         AND event_seq > $2::bigint
         AND event_seq <= $3::bigint
       ORDER BY event_seq ASC
       LIMIT $4`,
      [userId, cursor, snapshot, limit + 1],
    );
    const hasMore = res.rows.length > limit;
    const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
    const events = rows.map(mapFeedEvent);
    const lastEvent = events[events.length - 1];
    return {
      schemaVersion: HISTORY_FEED_SCHEMA_VERSION,
      snapshotCursor: snapshot,
      nextCursor: hasMore && lastEvent ? lastEvent.eventSeq : snapshot,
      hasMore,
      resetRequired: false,
      events,
    };
  });
}

export async function getHistoryGame(userId: string, gameId: string): Promise<HistoryDetail> {
  return withReadOnlySnapshot(async (client) => {
    const user = await requireUser(client, userId);
    if (!user) throw new BizError(CODE_UNREGISTERED, '请先完成注册');
    const allowed = await client.query<{ game_id: string }>(
      `SELECT m.session_id AS game_id
       FROM desk.session_members m
       JOIN desk.sessions s ON s.id = m.session_id AND s.status = 2
       WHERE m.session_id = $1 AND m.user_id = $2
         AND m.kind IN ('player', 'onlooker')`,
      [gameId, userId],
    );
    if (!allowed.rows[0]) throw new BizError(CODE_GONE, '历史对局不存在或无权访问');
    const detail = await loadHistoryDetail(client, gameId);
    if (!detail) throw new BizError(CODE_GONE, '历史对局不存在或无权访问');
    if (detail.schemaVersion !== HISTORY_SCHEMA_VERSION) {
      throw new BizError(CODE_BUSINESS, '历史记录版本暂不支持');
    }
    return detail;
  });
}

export async function setHistoryVisibility(
  userId: string,
  gameId: string,
  visible: boolean,
): Promise<HistoryVisibilityResult> {
  return withTransaction(async (client) => {
    const user = await requireUser(client, userId);
    if (!user) throw new BizError(CODE_UNREGISTERED, '请先完成注册');
    const allowed = await client.query<{ game_id: string }>(
      `SELECT m.session_id AS game_id
       FROM desk.session_members m
       JOIN desk.sessions s ON s.id = m.session_id AND s.status = 2
       WHERE m.session_id = $1 AND m.user_id = $2
         AND m.kind IN ('player', 'onlooker')`,
      [gameId, userId],
    );
    if (!allowed.rows[0]) throw new BizError(CODE_GONE, '历史对局不存在或无权操作');

    await client.query(
      `INSERT INTO desk.session_visibility (owner_user_id, session_id, visible)
       VALUES ($1, $2, true)
       ON CONFLICT (owner_user_id, session_id) DO NOTHING`,
      [userId, gameId],
    );
    const currentRes = await client.query<{ visible: boolean }>(
      `SELECT visible FROM desk.session_visibility
       WHERE owner_user_id = $1 AND session_id = $2
       FOR UPDATE`,
      [userId, gameId],
    );
    const current = currentRes.rows[0];
    if (!current) throw new Error('history visibility row unavailable');
    if (current.visible === visible) {
      return { gameId, visible, changed: false, eventSeq: null };
    }
    await client.query(
      `UPDATE desk.session_visibility
       SET visible = $3,
           hidden_at = CASE WHEN $3 THEN NULL ELSE now() END,
           updated_at = now()
       WHERE owner_user_id = $1 AND session_id = $2`,
      [userId, gameId, visible],
    );
    const eventType = visible ? 'history_restored' : 'history_hidden';
    const payload: HistoryVisibilityPayload = { gameId, visible };
    const eventRes = await client.query<{ event_seq: string }>(
      `INSERT INTO desk.session_feed_events
         (user_id, event_type, session_id, schema_version, payload, dedupe_key)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       RETURNING event_seq`,
      [
        userId,
        eventType,
        gameId,
        HISTORY_FEED_SCHEMA_VERSION,
        JSON.stringify(payload),
        `visibility:${gameId}:${userId}:${newId()}`,
      ],
    );
    const eventSeq = eventRes.rows[0]?.event_seq;
    if (!eventSeq) throw new Error('history visibility event allocation failed');
    return { gameId, visible, changed: true, eventSeq };
  });
}
