import { pool } from '../db.js';
import { isCanonicalDecimal } from '../domain/canonical.js';
import { BizError, CODE_BUSINESS, CODE_GONE } from '../errors.js';
import type {
  AdminHistoryDetail,
  AdminHistoryItem,
  AdminHistoryListResult,
  AdminHistoryMember,
  AdminHistoryUser,
  AdminHistoryUsersResult,
  HistoryGameRow,
  HistoryMemberRow,
} from '../types.js';
import { iso, isoRequired, requireAdmin } from './common.js';
import { loadHistoryDetail } from './history-core.js';

export interface AdminHistoryListInput {
  roomNo?: number | undefined;
  endedFrom?: string | undefined;
  endedTo?: string | undefined;
  userId?: string | undefined;
  minScore?: number | undefined;
  maxScore?: number | undefined;
  beforeCompletionSeq?: string | undefined;
  limit?: number | undefined;
}

export async function adminListHistory(
  viewerId: string,
  input: AdminHistoryListInput,
): Promise<AdminHistoryListResult> {
  await requireAdmin(pool, viewerId);
  const userId = input.userId?.trim() || null;
  const minScore = input.minScore;
  const maxScore = input.maxScore;
  if ((minScore !== undefined || maxScore !== undefined) && !userId) {
    throw new BizError(CODE_BUSINESS, '按最终分数筛选时必须同时指定用户');
  }
  if (minScore !== undefined && maxScore !== undefined && minScore > maxScore) {
    throw new BizError(CODE_BUSINESS, '分数范围无效');
  }
  if (input.endedFrom && input.endedTo) {
    const from = Date.parse(input.endedFrom);
    const to = Date.parse(input.endedTo);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) {
      throw new BizError(CODE_BUSINESS, '结束时间范围无效');
    }
  }
  const before = input.beforeCompletionSeq;
  if (before !== undefined && !isCanonicalDecimal(before)) {
    throw new BizError(CODE_BUSINESS, 'beforeCompletionSeq 格式不正确');
  }
  const limit = input.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new BizError(CODE_BUSINESS, 'limit 须为 1-100 的整数');
  }

  const params: unknown[] = [];
  let where = 'WHERE TRUE';
  if (input.roomNo !== undefined) {
    params.push(input.roomNo);
    where += ` AND g.room_no = $${params.length}`;
  }
  if (input.endedFrom) {
    params.push(input.endedFrom);
    where += ` AND g.ended_at >= $${params.length}::timestamptz`;
  }
  if (input.endedTo) {
    params.push(input.endedTo);
    where += ` AND g.ended_at <= $${params.length}::timestamptz`;
  }
  if (before !== undefined) {
    params.push(before);
    where += ` AND g.completion_seq < $${params.length}::bigint`;
  }
  let userScoreExpr = 'NULL::integer';
  if (userId) {
    params.push(userId);
    const userIndex = params.length;
    where += ` AND EXISTS (
      SELECT 1 FROM desk.history_members m
      WHERE m.game_id = g.game_id AND m.user_id = $${userIndex} AND m.is_participant = true`;
    if (minScore !== undefined) {
      params.push(minScore);
      where += ` AND m.final_score >= $${params.length}`;
    }
    if (maxScore !== undefined) {
      params.push(maxScore);
      where += ` AND m.final_score <= $${params.length}`;
    }
    where += ')';
    userScoreExpr = `(SELECT m.final_score FROM desk.history_members m
      WHERE m.game_id = g.game_id AND m.user_id = $${userIndex}
        AND m.is_participant = true LIMIT 1)`;
  }
  params.push(limit + 1);
  const res = await pool.query<HistoryGameRow & { user_score: number | null; started_at: Date }>(
    `SELECT g.*, ${userScoreExpr} AS user_score,
       COALESCE(
         lg.create_time,
         (SELECT min(hm.joined_at) FROM desk.history_members hm WHERE hm.game_id = g.game_id),
         g.ended_at
       ) AS started_at
     FROM desk.history_games g
     LEFT JOIN desk.live_games lg ON lg.id = g.game_id
     ${where}
     ORDER BY g.completion_seq DESC
     LIMIT $${params.length}`,
    params,
  );
  const hasMore = res.rows.length > limit;
  const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
  const gameIds = rows.map((row) => row.game_id);
  const memberRows =
    gameIds.length > 0
      ? (
          await pool.query<HistoryMemberRow>(
            `SELECT * FROM desk.history_members
             WHERE game_id = ANY($1::text[]) AND is_onlooker = false
             ORDER BY game_id ASC, is_tai_ban DESC, joined_at ASC, user_id ASC`,
            [gameIds],
          )
        ).rows
      : [];
  const membersByGame = new Map<string, AdminHistoryMember[]>();
  for (const row of memberRows) {
    const list = membersByGame.get(row.game_id) ?? [];
    list.push({
      userId: row.user_id,
      name: row.name,
      avatarUrl: row.avatar_url,
      color: row.color,
      finalScore: Number(row.final_score),
      isTaiBan: row.is_tai_ban,
      isVirtual: row.is_virtual,
      isOnlooker: row.is_onlooker,
    });
    membersByGame.set(row.game_id, list);
  }
  const items: AdminHistoryItem[] = rows.map((row) => ({
    gameId: row.game_id,
    completionSeq: row.completion_seq,
    roomNo: row.room_no,
    gameName: row.game_name,
    startedAt: isoRequired(row.started_at),
    endedAt: isoRequired(row.ended_at),
    finalRevision: row.final_revision,
    participantCount: row.participant_count,
    recordCount: row.record_count,
    contentHash: row.content_hash.trim(),
    userScore: row.user_score === null ? null : Number(row.user_score),
    members: membersByGame.get(row.game_id) ?? [],
  }));
  return {
    items,
    hasMore,
    nextBeforeCompletionSeq: items[items.length - 1]?.completionSeq ?? null,
  };
}

export async function adminGetHistoryGame(
  viewerId: string,
  gameId: string,
): Promise<AdminHistoryDetail> {
  await requireAdmin(pool, viewerId);
  const detail = await loadHistoryDetail(pool, gameId);
  if (!detail) throw new BizError(CODE_GONE, '历史对局不存在');
  const startRes = await pool.query<{ started_at: Date }>(
    `SELECT COALESCE(
       (SELECT create_time FROM desk.live_games WHERE id = $1),
       (SELECT min(joined_at) FROM desk.history_members WHERE game_id = $1),
       $2::timestamptz
     ) AS started_at`,
    [gameId, detail.endedAt],
  );
  return { ...detail, startedAt: isoRequired(startRes.rows[0]?.started_at ?? detail.endedAt) };
}

export interface AdminHistoryUsersInput {
  beforeCreateTime?: string | undefined;
  beforeUserId?: string | undefined;
  limit?: number | undefined;
}

export async function adminListHistoryUsers(
  viewerId: string,
  input: AdminHistoryUsersInput,
): Promise<AdminHistoryUsersResult> {
  await requireAdmin(pool, viewerId);
  if ((input.beforeCreateTime === undefined) !== (input.beforeUserId === undefined)) {
    throw new BizError(CODE_BUSINESS, '用户游标参数不完整');
  }
  const beforeTime = input.beforeCreateTime;
  if (beforeTime !== undefined && !Number.isFinite(Date.parse(beforeTime))) {
    throw new BizError(CODE_BUSINESS, '用户游标格式不正确');
  }
  const limit = input.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new BizError(CODE_BUSINESS, 'limit 须为 1-100 的整数');
  }
  const params: unknown[] = [];
  let cursorClause = '';
  if (beforeTime !== undefined && input.beforeUserId !== undefined) {
    params.push(beforeTime, input.beforeUserId);
    cursorClause = `AND (u.create_time, u.openid) < ($${params.length - 1}::timestamptz, $${params.length}::varchar)`;
  }
  params.push(limit + 1);
  const res = await pool.query<{
    id: string;
    nickname: string;
    avatar_url: string | null;
    role: 'user' | 'admin';
    create_time: Date;
    total_num: string;
    total_score: string;
    last_played_at: Date | null;
  }>(
    `SELECT u.openid AS id, u.nickname, u.avatar_url, u.role, u.create_time,
       stats.total_num::text AS total_num,
       stats.total_score::text AS total_score,
       stats.last_played_at
     FROM desk.users u
     CROSS JOIN LATERAL (
       SELECT count(*) AS total_num,
              COALESCE(sum(m.final_score), 0) AS total_score,
              max(g.ended_at) AS last_played_at
       FROM desk.history_members m
       JOIN desk.history_games g ON g.game_id = m.game_id
       WHERE m.user_id = u.openid AND m.is_participant = true
     ) stats
     WHERE u.deleted_at IS NULL ${cursorClause}
     ORDER BY u.create_time DESC, u.openid DESC
     LIMIT $${params.length}`,
    params,
  );
  const hasMore = res.rows.length > limit;
  const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
  const items: AdminHistoryUser[] = rows.map((row) => ({
    id: row.id,
    nickname: row.nickname,
    avatarUrl: row.avatar_url,
    role: row.role,
    totalNum: Number(row.total_num),
    totalScore: Number(row.total_score),
    lastPlayedAt: iso(row.last_played_at),
  }));
  const last = rows[rows.length - 1];
  return {
    items,
    hasMore,
    nextBeforeCreateTime: last ? isoRequired(last.create_time) : null,
    nextBeforeUserId: last?.id ?? null,
  };
}
