import type pg from 'pg';
import type { Db } from '../db.js';
import { BizError, CODE_GONE } from '../errors.js';
import { TAIBAN_ID } from '../ids.js';
import type {
  LiveGameRow,
  LiveMemberDto,
  LiveMemberRow,
  LiveRecordDto,
  LiveRecordRow,
  LiveScoreEntry,
  LiveSnapshot,
} from '../types.js';
import { colorFor, getUserRow, iso, isoRequired, rolesOf } from './common.js';

export interface LiveRecordStats {
  recordsLength: number;
  taiBanHadRecord: boolean;
  hasUnrefunded: boolean;
}

export function requireLiveGame(game: LiveGameRow | null): LiveGameRow {
  if (!game) throw new BizError(CODE_GONE, '对局不存在或已结束');
  return game;
}

export function requireRunningLiveGame(game: LiveGameRow | null): LiveGameRow {
  const found = requireLiveGame(game);
  if (found.status !== 1) throw new BizError(CODE_GONE, '对局已结束');
  return found;
}

export async function lockLiveGame(
  client: pg.PoolClient,
  gameId: string,
): Promise<LiveGameRow | null> {
  const res = await client.query<LiveGameRow>(
    'SELECT * FROM desk.live_games WHERE id = $1 FOR UPDATE',
    [gameId],
  );
  return res.rows[0] ?? null;
}

export async function incrementLiveRevision(
  client: pg.PoolClient,
  gameId: string,
): Promise<string> {
  const res = await client.query<{ revision: string }>(
    'UPDATE desk.live_games SET revision = revision + 1 WHERE id = $1 RETURNING revision',
    [gameId],
  );
  const revision = res.rows[0]?.revision;
  if (!revision) throw new Error('live game revision update failed');
  return revision;
}

export async function currentTimestamp(client: pg.PoolClient): Promise<Date> {
  const res = await client.query<{ now: Date }>('SELECT now() AS now');
  const now = res.rows[0]?.now;
  if (!now) throw new Error('database time is unavailable');
  return now;
}

export async function listLiveMembers(
  db: Db,
  gameId: string,
  activeOnly: boolean,
): Promise<LiveMemberRow[]> {
  const res = await db.query<LiveMemberRow>(
    `SELECT * FROM desk.live_members
     WHERE game_id = $1 ${activeOnly ? 'AND left_at IS NULL' : ''}
     ORDER BY is_tai_ban DESC, joined_at ASC, user_id ASC`,
    [gameId],
  );
  return res.rows;
}

export async function getLiveMembership(
  db: Db,
  gameId: string,
  userId: string,
): Promise<LiveMemberRow | null> {
  const res = await db.query<LiveMemberRow>(
    'SELECT * FROM desk.live_members WHERE game_id = $1 AND user_id = $2',
    [gameId, userId],
  );
  return res.rows[0] ?? null;
}

export async function activeLiveScores(db: Db, gameId: string): Promise<LiveScoreEntry[]> {
  const res = await db.query<{ user_id: string; total_score: number }>(
    `SELECT user_id, total_score FROM desk.live_members
     WHERE game_id = $1 AND left_at IS NULL
     ORDER BY is_tai_ban DESC, joined_at ASC, user_id ASC`,
    [gameId],
  );
  return res.rows.map((row) => ({ userId: row.user_id, totalScore: Number(row.total_score) }));
}

export async function liveRecordStats(db: Db, gameId: string): Promise<LiveRecordStats> {
  const res = await db.query<{
    records_length: string;
    tai_ban_had_record: boolean;
    has_unrefunded: boolean;
  }>(
    `SELECT
       count(*)::text AS records_length,
       COALESCE(bool_or(sender_id = $2 OR receiver_id = $2), false) AS tai_ban_had_record,
       COALESCE(bool_or(is_refunded = false), false) AS has_unrefunded
     FROM desk.live_records
     WHERE game_id = $1`,
    [gameId, TAIBAN_ID],
  );
  const row = res.rows[0];
  return {
    recordsLength: Number(row?.records_length ?? 0),
    taiBanHadRecord: Boolean(row?.tai_ban_had_record),
    hasUnrefunded: Boolean(row?.has_unrefunded),
  };
}

export async function countActiveMembers(db: Db, gameId: string): Promise<number> {
  const res = await db.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM desk.live_members
     WHERE game_id = $1 AND left_at IS NULL AND is_tai_ban = false AND is_virtual = false`,
    [gameId],
  );
  return Number(res.rows[0]?.count ?? 0);
}

export function toLiveMemberDto(
  row: LiveMemberRow,
  masterId: string,
  adminIds: Set<string>,
): LiveMemberDto {
  return {
    userId: row.user_id,
    name: row.name,
    avatarUrl: row.avatar_url,
    color: row.color || (row.is_tai_ban ? '#B7791F' : colorFor(row.user_id)),
    totalScore: Number(row.total_score),
    isMaster: row.user_id === masterId && !row.is_tai_ban,
    isAdmin: adminIds.has(row.user_id),
    isOnlooker: row.is_onlooker,
    isVirtual: row.is_virtual,
    isTaiBan: row.is_tai_ban,
    isActive: row.left_at === null,
    joinedAt: isoRequired(row.joined_at),
    leftAt: iso(row.left_at),
    leftReason: row.left_reason,
  };
}

export function toLiveRecordDto(row: LiveRecordRow): LiveRecordDto {
  return {
    recordId: row.id,
    senderId: row.sender_id,
    receiverId: row.receiver_id,
    score: row.score,
    senderScoreBefore: row.sbs,
    senderScoreAfter: row.sas,
    receiverScoreBefore: row.rbs,
    receiverScoreAfter: row.ras,
    createdAt: isoRequired(row.created_at),
    isRefunded: row.is_refunded,
    refundedAt: iso(row.refunded_at),
  };
}

export async function kickableLiveMemberIds(
  db: Db,
  gameId: string,
  activeMembers: LiveMemberRow[],
  adminIds: Set<string>,
): Promise<string[]> {
  const candidates = activeMembers.filter(
    (member) =>
      !member.is_tai_ban && !member.is_virtual && !adminIds.has(member.user_id),
  );
  if (candidates.length === 0) return [];
  const res = await db.query<{ sender_id: string; receiver_id: string }>(
    'SELECT sender_id, receiver_id FROM desk.live_records WHERE game_id = $1',
    [gameId],
  );
  const recorded = new Set<string>();
  for (const row of res.rows) {
    recorded.add(row.sender_id);
    recorded.add(row.receiver_id);
  }
  return candidates
    .filter((member) => !recorded.has(member.user_id))
    .map((member) => member.user_id);
}

/**
 * 必须在同一个读事务（live/getSnapshot 使用 REPEATABLE READ READ ONLY）中调用，
 * 避免 revision、成员、流水来自不同 MVCC 快照。
 */
export async function buildLiveSnapshot(
  db: Db,
  gameId: string,
  viewerId: string,
): Promise<LiveSnapshot> {
  const gameRes = await db.query<LiveGameRow>(
    'SELECT * FROM desk.live_games WHERE id = $1',
    [gameId],
  );
  const game = requireLiveGame(gameRes.rows[0] ?? null);
  const viewer = await getUserRow(db, viewerId);
  if (!viewer) throw new BizError(203, '请先完成注册');
  const membership = await getLiveMembership(db, gameId, viewerId);
  if (viewer.role !== 'admin') {
    if (!membership) throw new BizError(CODE_GONE, '对局不存在或无权访问');
    if (game.status === 1 && membership.left_at !== null) {
      throw new BizError(CODE_GONE, '你已不在该对局中');
    }
  }

  const members = await listLiveMembers(db, gameId, game.status === 1);
  const roleMap = await rolesOf(db, [...members.map((m) => m.user_id), viewerId]);
  const adminIds = new Set(
    members
      .filter(
        (member) =>
          !member.is_tai_ban && !member.is_virtual && roleMap.get(member.user_id) === 'admin',
      )
      .map((member) => member.user_id),
  );
  const canBeKickOutIds =
    viewer.role === 'admin' && game.status === 1
      ? await kickableLiveMemberIds(db, gameId, members, adminIds)
      : [];
  const recordRes = await db.query<LiveRecordRow>(
    `SELECT * FROM desk.live_records
     WHERE game_id = $1
     ORDER BY created_at ASC, id ASC`,
    [gameId],
  );
  const records = recordRes.rows.map(toLiveRecordDto);
  const stats = await liveRecordStats(db, gameId);
  const viewerIsAdmin = viewer.role === 'admin';
  return {
    gameId: game.id,
    roomNo: game.room_no,
    status: game.status,
    gameName: game.game_name,
    masterId: game.master_id,
    revision: game.revision,
    createTime: isoRequired(game.create_time),
    endTime: iso(game.end_time),
    viewerRole: viewer.role,
    isActiveMember: membership !== null && membership.left_at === null,
    members: members.map((member) => toLiveMemberDto(member, game.master_id, adminIds)),
    adminIds: [...adminIds],
    canBeKickOutIds,
    records,
    recordsLength: stats.recordsLength,
    isTaiBanHadRecord: stats.taiBanHadRecord,
    isShowRevokeBtn: viewerIsAdmin && game.status === 1 && stats.hasUnrefunded,
  };
}
