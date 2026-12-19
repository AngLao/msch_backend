import { pool } from '../db.js';
import { isCanonicalDecimal } from '../domain/canonical.js';
import { BizError, CODE_BUSINESS, CODE_GONE } from '../errors.js';
import type {
  AdminHistoryItem,
  AdminHistoryListResult,
  AdminHistoryUser,
  AdminHistoryUsersResult,
  HistoryDetail,
  MemberDto,
  SessionMemberScoredRow,
  SessionRow,
  UserRole,
} from '../types.js';
import { isAdminRole, iso, isoRequired, requireAdmin, rolesOf } from './common.js';
import { listMembers, toMemberDto } from './live-core.js';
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
  let where = 'WHERE s.status = 2';
  if (input.roomNo !== undefined) {
    params.push(input.roomNo);
    where += ` AND s.room_no = $${params.length}`;
  }
  if (input.endedFrom) {
    params.push(input.endedFrom);
    where += ` AND s.ended_at >= $${params.length}::timestamptz`;
  }
  if (input.endedTo) {
    params.push(input.endedTo);
    where += ` AND s.ended_at <= $${params.length}::timestamptz`;
  }
  if (before !== undefined) {
    params.push(before);
    where += ` AND s.completion_seq < $${params.length}::bigint`;
  }

  let userScoreExpr = 'NULL::integer';
  let userExistsClause = '';
  if (userId) {
    params.push(userId);
    const userIndex = params.length;
    userExistsClause = ` AND EXISTS (
      SELECT 1 FROM desk.session_members um
      WHERE um.session_id = s.id AND um.user_id = $${userIndex}
        AND um.kind IN ('player', 'onlooker')
    )`;
    userScoreExpr = `(
      SELECT COALESCE(sum(ms.member_score), 0)::integer
      FROM (
        SELECT COALESCE((
          SELECT sum(CASE WHEN e.to_member_id = m.id THEN e.amount ELSE -e.amount END)
          FROM desk.score_events e
          WHERE e.session_id = m.session_id
            AND (e.to_member_id = m.id OR e.from_member_id = m.id)
        ), 0)::integer AS member_score
        FROM desk.session_members m
        WHERE m.session_id = s.id AND m.user_id = $${userIndex}
          AND m.kind IN ('player', 'onlooker')
      ) ms
    )`;
  }

  const innerSql = `
    SELECT s.*, ${userScoreExpr} AS user_score
    FROM desk.sessions s
    ${where}
    ${userExistsClause}
  `;
  let outerWhere = 'WHERE TRUE';
  if (minScore !== undefined) {
    params.push(minScore);
    outerWhere += ` AND q.user_score >= $${params.length}`;
  }
  if (maxScore !== undefined) {
    params.push(maxScore);
    outerWhere += ` AND q.user_score <= $${params.length}`;
  }
  params.push(limit + 1);
  const res = await pool.query<SessionRow & { user_score: number | null }>(
    `SELECT * FROM (${innerSql}) q
     ${outerWhere}
     ORDER BY q.completion_seq DESC
     LIMIT $${params.length}`,
    params,
  );
  const hasMore = res.rows.length > limit;
  const rows = hasMore ? res.rows.slice(0, limit) : res.rows;
  const sessionIds = rows.map((row) => row.id);

  const membersBySession = new Map<string, SessionMemberScoredRow[]>();
  const userIds = new Set<string>();
  for (const sessionId of sessionIds) {
    const memberRows = await listMembers(pool, sessionId, false);
    membersBySession.set(sessionId, memberRows);
    for (const member of memberRows) {
      if (member.user_id !== null) userIds.add(member.user_id);
    }
  }
  const roleMap = await rolesOf(pool, [...userIds]);
  const adminIds = new Set(
    [...userIds].filter((memberUserId) => {
      const role = roleMap.get(memberUserId);
      return role !== undefined && isAdminRole(role);
    }),
  );
  const eventCounts = new Map<string, number>();
  if (sessionIds.length > 0) {
    const countRes = await pool.query<{ session_id: string; event_count: string }>(
      `SELECT session_id, count(*)::text AS event_count
       FROM desk.score_events
       WHERE session_id = ANY($1::text[])
       GROUP BY session_id`,
      [sessionIds],
    );
    for (const row of countRes.rows) {
      eventCounts.set(row.session_id, Number(row.event_count));
    }
  }

  const items: AdminHistoryItem[] = rows.map((row) => {
    const members: MemberDto[] = (membersBySession.get(row.id) ?? []).map((member) =>
      toMemberDto(member, row.master_id, adminIds),
    );
    return {
      gameId: row.id,
      completionSeq: row.completion_seq as string,
      roomNo: row.room_no,
      gameName: row.name,
      startedAt: isoRequired(row.started_at),
      endedAt: isoRequired(row.ended_at ?? row.started_at),
      finalRevision: row.revision,
      participantCount: members.filter((member) => member.isParticipant).length,
      eventCount: eventCounts.get(row.id) ?? 0,
      userScore: row.user_score === null ? null : Number(row.user_score),
      members,
    };
  });
  return {
    items,
    hasMore,
    nextBeforeCompletionSeq: items[items.length - 1]?.completionSeq ?? null,
  };
}

export async function adminGetHistoryGame(
  viewerId: string,
  gameId: string,
): Promise<HistoryDetail> {
  await requireAdmin(pool, viewerId);
  const detail = await loadHistoryDetail(pool, gameId);
  if (!detail) throw new BizError(CODE_GONE, '历史对局不存在');
  return detail;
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
    const userIdParam = params.length;
    // JS Date 只有毫秒精度，不能直接用返回的 ISO 时间做微秒键集比较；
    // 在库内按游标用户 id 取回原始 created_at（未删除用户的时间不会变化）。
    params.push(input.beforeUserId);
    const lookupParam = params.length;
    cursorClause = `AND (u.created_at, u.id) < (
      COALESCE(
        (SELECT cu.created_at FROM desk.users cu WHERE cu.id = $${lookupParam}),
        $${userIdParam - 1}::timestamptz
      ),
      $${userIdParam}::varchar
    )`;
  }
  params.push(limit + 1);
  const res = await pool.query<{
    id: string;
    nickname: string;
    avatar_url: string | null;
    role: UserRole;
    created_at: Date;
    total_num: string;
    total_score: string;
    last_played_at: Date | null;
  }>(
    `SELECT u.id, u.nickname, u.avatar_url, u.role, u.created_at,
       counts.total_num,
       scores.total_score,
       counts.last_played_at
     FROM desk.users u
     LEFT JOIN LATERAL (
       SELECT count(*)::text AS total_num,
              max(s.ended_at) AS last_played_at
       FROM desk.sessions s
       WHERE s.status = 2
         AND EXISTS (
           SELECT 1 FROM desk.session_members m
           WHERE m.session_id = s.id AND m.user_id = u.id
             AND m.kind IN ('player', 'onlooker')
         )
     ) counts ON true
     LEFT JOIN LATERAL (
       SELECT COALESCE(sum(x.member_score), 0)::text AS total_score
       FROM desk.sessions s
       CROSS JOIN LATERAL (
         SELECT COALESCE((
           SELECT sum(CASE WHEN e.to_member_id = m.id THEN e.amount ELSE -e.amount END)
           FROM desk.score_events e
           WHERE e.session_id = m.session_id
             AND (e.to_member_id = m.id OR e.from_member_id = m.id)
         ), 0)::integer AS member_score
         FROM desk.session_members m
         WHERE m.session_id = s.id AND m.user_id = u.id
           AND m.kind IN ('player', 'onlooker')
       ) x
       WHERE s.status = 2
     ) scores ON true
     WHERE u.deleted_at IS NULL ${cursorClause}
     ORDER BY u.created_at DESC, u.id DESC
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
    nextBeforeCreateTime: last ? isoRequired(last.created_at) : null,
    nextBeforeUserId: last?.id ?? null,
  };
}
