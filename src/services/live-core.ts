import type pg from 'pg';
import type { Db } from '../db.js';
import { BizError, CODE_GONE } from '../errors.js';
import { TAIBAN_USER_ID } from '../ids.js';
import type {
  LiveScoreEntry,
  LiveSnapshot,
  MemberDto,
  ScoreEventDto,
  ScoreEventRow,
  SessionMemberScoredRow,
  SessionMemberRow,
  SessionRow,
} from '../types.js';
import { colorFor, getUserRow, isAdminRole, iso, isoRequired, rolesOf } from './common.js';

export interface EventStats {
  eventCount: number;
  taiBanHadEvent: boolean;
  hasUnrefundedGive: boolean;
}

export function requireSession(session: SessionRow | null): SessionRow {
  if (!session) throw new BizError(CODE_GONE, '对局不存在或已结束');
  return session;
}

export function requireRunningSession(session: SessionRow | null): SessionRow {
  const found = requireSession(session);
  if (found.status !== 1) throw new BizError(CODE_GONE, '对局已结束');
  return found;
}

export async function lockSession(
  client: pg.PoolClient,
  gameId: string,
): Promise<SessionRow | null> {
  const res = await client.query<SessionRow>(
    'SELECT * FROM desk.sessions WHERE id = $1 FOR UPDATE',
    [gameId],
  );
  return res.rows[0] ?? null;
}

export async function incrementSessionRevision(
  client: pg.PoolClient,
  gameId: string,
): Promise<string> {
  const res = await client.query<{ revision: string }>(
    'UPDATE desk.sessions SET revision = revision + 1 WHERE id = $1 RETURNING revision',
    [gameId],
  );
  const revision = res.rows[0]?.revision;
  if (!revision) throw new Error('session revision update failed');
  return revision;
}

export async function currentTimestamp(client: pg.PoolClient): Promise<Date> {
  const res = await client.query<{ now: Date }>('SELECT now() AS now');
  const now = res.rows[0]?.now;
  if (!now) throw new Error('database time is unavailable');
  return now;
}

export async function listMembers(
  db: Db,
  gameId: string,
  activeOnly: boolean,
): Promise<SessionMemberScoredRow[]> {
  const res = await db.query<SessionMemberScoredRow>(
    `SELECT m.*,
            COALESCE((
              SELECT sum(
                CASE WHEN e.to_member_id = m.id THEN e.amount ELSE -e.amount END
              )
              FROM desk.score_events e
              WHERE e.session_id = m.session_id
                AND (e.to_member_id = m.id OR e.from_member_id = m.id)
            ), 0)::text AS total_score
     FROM desk.session_members m
     WHERE m.session_id = $1 ${activeOnly ? "AND m.state = 'active'" : ''}
     ORDER BY CASE WHEN m.user_id = $2 THEN 0 ELSE 1 END,
              m.joined_at ASC, m.id ASC`,
    [gameId, TAIBAN_USER_ID],
  );
  return res.rows;
}

export async function getActiveMembershipByUser(
  db: Db,
  gameId: string,
  userId: string,
): Promise<SessionMemberScoredRow | null> {
  const rows = await listMembers(db, gameId, true);
  return rows.find((row) => row.user_id === userId) ?? null;
}

export async function getMemberById(
  db: Db,
  gameId: string,
  memberId: string,
): Promise<SessionMemberScoredRow | null> {
  const rows = await listMembers(db, gameId, false);
  return rows.find((row) => row.id === memberId) ?? null;
}

export async function getAnyMembershipByUser(
  db: Db,
  gameId: string,
  userId: string,
): Promise<SessionMemberRow | null> {
  const res = await db.query<SessionMemberRow>(
    `SELECT * FROM desk.session_members
     WHERE session_id = $1 AND user_id = $2
     ORDER BY joined_at DESC, id DESC
     LIMIT 1`,
    [gameId, userId],
  );
  return res.rows[0] ?? null;
}

export async function hasKickedMembershipByUser(
  db: Db,
  gameId: string,
  userId: string,
): Promise<boolean> {
  const res = await db.query(
    `SELECT 1 FROM desk.session_members
     WHERE session_id = $1 AND user_id = $2 AND state = 'kicked'
     LIMIT 1`,
    [gameId, userId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function listEvents(db: Db, gameId: string): Promise<ScoreEventRow[]> {
  const res = await db.query<ScoreEventRow>(
    `SELECT * FROM desk.score_events
     WHERE session_id = $1
     ORDER BY id ASC`,
    [gameId],
  );
  return res.rows;
}

export async function activeScores(
  db: Db,
  gameId: string,
  extraMemberIds: string[] = [],
): Promise<LiveScoreEntry[]> {
  const rows = await listMembers(db, gameId, true);
  const scores = new Map(rows.map((row) => [row.id, Number(row.total_score)]));
  const missing = [...new Set(extraMemberIds)].filter((id) => !scores.has(id));
  if (missing.length > 0) {
    const extraRes = await db.query<{ id: string; total_score: string }>(
      `SELECT m.id,
              COALESCE((
                SELECT sum(
                  CASE WHEN e.to_member_id = m.id THEN e.amount ELSE -e.amount END
                )
                FROM desk.score_events e
                WHERE e.session_id = m.session_id
                  AND (e.to_member_id = m.id OR e.from_member_id = m.id)
              ), 0)::text AS total_score
       FROM desk.session_members m
       WHERE m.session_id = $1 AND m.id = ANY($2::varchar[])`,
      [gameId, missing],
    );
    for (const row of extraRes.rows) {
      scores.set(row.id, Number(row.total_score));
    }
  }
  return [...scores.entries()].map(([memberId, score]) => ({ memberId, score }));
}

export async function eventStats(db: Db, gameId: string): Promise<EventStats> {
  const res = await db.query<{
    event_count: string;
    tai_ban_had_event: boolean;
    has_unrefunded_give: boolean;
  }>(
    `SELECT
       (SELECT count(*)::text FROM desk.score_events WHERE session_id = $1) AS event_count,
       EXISTS (
         SELECT 1
         FROM desk.score_events e
         JOIN desk.session_members m
           ON m.session_id = e.session_id
          AND (m.id = e.from_member_id OR m.id = e.to_member_id)
         WHERE e.session_id = $1 AND m.user_id = $2
       ) AS tai_ban_had_event,
       EXISTS (
         SELECT 1
         FROM desk.score_events e
         WHERE e.session_id = $1
           AND e.kind = 'give'
           AND NOT EXISTS (
             SELECT 1 FROM desk.score_events r WHERE r.refund_of = e.id
           )
       ) AS has_unrefunded_give`,
    [gameId, TAIBAN_USER_ID],
  );
  const row = res.rows[0];
  return {
    eventCount: Number(row?.event_count ?? 0),
    taiBanHadEvent: Boolean(row?.tai_ban_had_event),
    hasUnrefundedGive: Boolean(row?.has_unrefunded_give),
  };
}

export async function countActiveMembers(db: Db, gameId: string): Promise<number> {
  const res = await db.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM desk.session_members
     WHERE session_id = $1
       AND state = 'active'
       AND kind IN ('player', 'onlooker')`,
    [gameId],
  );
  return Number(res.rows[0]?.count ?? 0);
}

export function toMemberDto(
  row: SessionMemberScoredRow,
  masterId: string,
  adminIds: Set<string>,
): MemberDto {
  const isRealMember = row.kind === 'player' || row.kind === 'onlooker';
  const isTaiBan = row.user_id === TAIBAN_USER_ID;
  return {
    memberId: row.id,
    userId: row.user_id,
    name: row.name,
    avatarUrl: row.avatar_url,
    color:
      row.color ||
      (isTaiBan ? '#B7791F' : colorFor(row.user_id ?? row.id)),
    kind: row.kind,
    state: row.state,
    score: Number(row.total_score),
    isMaster: isRealMember && row.user_id === masterId,
    isAdmin: isRealMember && row.user_id !== null && adminIds.has(row.user_id),
    isOnlooker: row.kind === 'onlooker',
    isVirtual: row.kind === 'virtual',
    isTaiBan,
    isActive: row.state === 'active',
    isParticipant: isRealMember && row.user_id !== null,
    joinedAt: isoRequired(row.joined_at),
    leftAt: iso(row.left_at),
  };
}

export function toScoreEventDto(row: ScoreEventRow): ScoreEventDto {
  return {
    eventId: row.id,
    kind: row.kind,
    fromMemberId: row.from_member_id,
    toMemberId: row.to_member_id,
    amount: Number(row.amount),
    refundOf: row.refund_of,
    actorUserId: row.actor_user_id,
    opId: row.op_id,
    createdAt: isoRequired(row.created_at),
  };
}

export async function memberAdminUserIds(
  db: Db,
  members: SessionMemberRow[],
): Promise<Set<string>> {
  const userIds = members
    .filter(
      (member) =>
        member.user_id !== null &&
        (member.kind === 'player' || member.kind === 'onlooker'),
    )
    .map((member) => member.user_id as string);
  const roleMap = await rolesOf(db, userIds);
  return new Set(
    userIds.filter((userId) => {
      const role = roleMap.get(userId);
      return role !== undefined && isAdminRole(role);
    }),
  );
}

export async function activeAdminUserIds(db: Db, members: SessionMemberRow[]): Promise<Set<string>> {
  return memberAdminUserIds(
    db,
    members.filter((member) => member.state === 'active'),
  );
}

export async function kickableMemberIds(
  db: Db,
  gameId: string,
  activeMembers: SessionMemberScoredRow[],
  adminIds: Set<string>,
): Promise<string[]> {
  const candidates = activeMembers.filter(
    (member) =>
      member.state === 'active' &&
      (member.kind === 'player' || member.kind === 'onlooker') &&
      member.user_id !== null &&
      !adminIds.has(member.user_id),
  );
  if (candidates.length === 0) return [];
  const res = await db.query<{ member_id: string }>(
    `SELECT DISTINCT member_id
     FROM (
       SELECT from_member_id AS member_id FROM desk.score_events WHERE session_id = $1
       UNION
       SELECT to_member_id AS member_id FROM desk.score_events WHERE session_id = $1
     ) recorded`,
    [gameId],
  );
  const recorded = new Set(res.rows.map((row) => row.member_id));
  return candidates.filter((member) => !recorded.has(member.id)).map((member) => member.id);
}

/**
 * 必须在同一个读事务（getSnapshot/getMyRooms 使用 REPEATABLE READ READ ONLY）中调用，
 * 避免 revision、成员、事件来自不同 MVCC 快照。
 */
export async function buildLiveSnapshot(
  db: Db,
  gameId: string,
  viewerId: string,
): Promise<LiveSnapshot> {
  const sessionRes = await db.query<SessionRow>(
    'SELECT * FROM desk.sessions WHERE id = $1',
    [gameId],
  );
  const session = requireSession(sessionRes.rows[0] ?? null);
  const viewer = await getUserRow(db, viewerId);
  if (!viewer) throw new BizError(203, '请先完成注册');
  const activeMembership = await getActiveMembershipByUser(db, gameId, viewerId);
  if (!isAdminRole(viewer.role)) {
    if (!activeMembership) {
      const any = await getAnyMembershipByUser(db, gameId, viewerId);
      if (!any || session.status === 1) {
        throw new BizError(CODE_GONE, '对局不存在或无权访问');
      }
    }
  }

  const members = await listMembers(db, gameId, session.status === 1);
  const activeAdminIds = await activeAdminUserIds(db, members);
  const memberAdminIds = await memberAdminUserIds(db, members);
  const canKick =
    isAdminRole(viewer.role) && session.status === 1
      ? await kickableMemberIds(db, gameId, members, activeAdminIds)
      : [];
  const eventRows = await listEvents(db, gameId);
  const events = eventRows.map(toScoreEventDto);
  const stats = await eventStats(db, gameId);
  const viewerIsAdmin = isAdminRole(viewer.role);
  return {
    gameId: session.id,
    roomNo: session.room_no,
    status: session.status,
    gameName: session.name,
    masterId: session.master_id,
    revision: session.revision,
    createTime: isoRequired(session.started_at),
    endTime: iso(session.ended_at),
    viewerRole: viewer.role,
    isActiveMember: activeMembership !== null,
    members: members.map((member) => toMemberDto(member, session.master_id, memberAdminIds)),
    adminIds: [...activeAdminIds],
    canBeKickOutMemberIds: canKick,
    events,
    eventCount: stats.eventCount,
    taiBanHadEvent: stats.taiBanHadEvent,
    isShowRevokeBtn: viewerIsAdmin && session.status === 1 && stats.hasUnrefundedGive,
  };
}
