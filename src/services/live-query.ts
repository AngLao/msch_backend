import { pool, withReadOnlySnapshot, withTransaction } from '../db.js';
import {
  FIXED_ROOM_NUMBERS,
  MAX_DESK_MEMBERS,
  isFixedRoomNo,
  roomLabelOf,
} from '../domain.js';
import { BizError, CODE_BUSINESS, CODE_GONE, CODE_REJECTED } from '../errors.js';
import { newId, TAIBAN_ID } from '../ids.js';
import { notifyStructureChanged } from '../realtime/notify.js';
import { buildRoomQr, roomQrScene } from '../qr.js';
import { getUnlimitedQr } from '../wechat.js';
import type {
  LiveGameRow,
  LiveJoinResult,
  LiveMemberRow,
  LiveMyRoomsResult,
  LiveRoom,
  LiveRoomMember,
  LiveRoomsResult,
  LiveSnapshot,
} from '../types.js';
import { colorFor, requireAdmin, requireUser } from './common.js';
import {
  buildLiveSnapshot,
  countActiveMembers,
  getLiveMembership,
  incrementLiveRevision,
  lockLiveGame,
  requireRunningLiveGame,
} from './live-core.js';

const QR_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const qrCache = new Map<string, { buffer: Buffer; at: number }>();

export interface LiveStartResult {
  roomNo: number;
  gameId: string;
  revision: string;
}

export async function getSnapshot(userId: string, gameId: string): Promise<LiveSnapshot> {
  return withReadOnlySnapshot((client) => buildLiveSnapshot(client, gameId, userId));
}

export async function getCurrentGame(userId: string): Promise<LiveSnapshot | null> {
  return withReadOnlySnapshot(async (client) => {
    await requireUser(client, userId);
    const res = await client.query<{ id: string }>(
      `SELECT g.id
       FROM desk.live_members m
       JOIN desk.live_games g ON g.id = m.game_id
       WHERE m.user_id = $1
         AND m.left_at IS NULL
         AND m.is_tai_ban = false
         AND m.is_virtual = false
         AND g.status = 1
       ORDER BY m.joined_at DESC, g.id DESC
       LIMIT 1`,
      [userId],
    );
    const gameId = res.rows[0]?.id;
    if (!gameId) return null;
    return buildLiveSnapshot(client, gameId, userId);
  });
}

export async function getMyRooms(userId: string): Promise<LiveMyRoomsResult> {
  return withReadOnlySnapshot(async (client) => {
    await requireUser(client, userId);
    const res = await client.query<{ id: string }>(
      `SELECT g.id
       FROM desk.live_members m
       JOIN desk.live_games g ON g.id = m.game_id
       WHERE m.user_id = $1
         AND m.left_at IS NULL
         AND m.is_tai_ban = false
         AND m.is_virtual = false
         AND g.status = 1
       ORDER BY g.room_no ASC, g.id ASC`,
      [userId],
    );
    const rooms: LiveSnapshot[] = [];
    for (const row of res.rows) {
      rooms.push(await buildLiveSnapshot(client, row.id, userId));
    }
    return { rooms };
  });
}

export async function getRooms(userId: string): Promise<LiveRoomsResult> {
  await requireAdmin(pool, userId);
  const res = await pool.query<
    LiveGameRow & { member_count: string; records_length: string }
  >(
    `SELECT g.*,
       (SELECT count(*)::text FROM desk.live_members m
        WHERE m.game_id = g.id AND m.left_at IS NULL
          AND m.is_tai_ban = false AND m.is_virtual = false) AS member_count,
       (SELECT count(*)::text FROM desk.live_records r WHERE r.game_id = g.id) AS records_length
     FROM desk.live_games g
     WHERE g.room_no = ANY($1::smallint[]) AND g.status = 1`,
    [[...FIXED_ROOM_NUMBERS]],
  );
  const activeIds = res.rows.map((row) => row.id);
  const memberRows =
    activeIds.length > 0
      ? (
          await pool.query<LiveMemberRow>(
            `SELECT * FROM desk.live_members
             WHERE game_id = ANY($1::text[])
               AND left_at IS NULL
               AND is_onlooker = false
             ORDER BY is_tai_ban DESC, joined_at ASC, user_id ASC`,
            [activeIds],
          )
        ).rows
      : [];
  const membersByGame = new Map<string, LiveRoomMember[]>();
  for (const row of memberRows) {
    const list = membersByGame.get(row.game_id) ?? [];
    list.push({
      userId: row.user_id,
      name: row.name,
      avatarUrl: row.avatar_url,
      color: row.color,
      totalScore: Number(row.total_score),
      isTaiBan: row.is_tai_ban,
      isVirtual: row.is_virtual,
    });
    membersByGame.set(row.game_id, list);
  }
  const byRoom = new Map(res.rows.map((row) => [row.room_no, row]));
  const rooms: LiveRoom[] = FIXED_ROOM_NUMBERS.map((roomNo) => {
    const active = byRoom.get(roomNo);
    return {
      roomNo,
      label: roomLabelOf(roomNo),
      active: active
        ? {
            gameId: active.id,
            roomNo: active.room_no,
            gameName: active.game_name,
            createTime: active.create_time.toISOString(),
            memberCount: Number(active.member_count),
            recordsLength: Number(active.records_length),
            revision: active.revision,
            members: membersByGame.get(active.id) ?? [],
          }
        : null,
    };
  });
  return { rooms };
}

export async function startRoom(userId: string, roomNo: number): Promise<LiveStartResult> {
  if (!isFixedRoomNo(roomNo)) throw new BizError(CODE_BUSINESS, '房间编号无效');
  return withTransaction(async (client) => {
    await requireAdmin(client, userId);
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [74031, roomNo]);
    const active = await client.query<{ id: string }>(
      'SELECT id FROM desk.live_games WHERE room_no = $1 AND status = 1 LIMIT 1',
      [roomNo],
    );
    if (active.rowCount && active.rowCount > 0) {
      throw new BizError(CODE_BUSINESS, `${roomLabelOf(roomNo)}尚未结束，请先结束当前场次`);
    }
    const gameId = newId();
    await client.query(
      `INSERT INTO desk.live_games (id, room_no, status, game_name, master_id, revision)
       VALUES ($1, $2, 1, $3, $4, 1)`,
      [gameId, roomNo, roomLabelOf(roomNo), userId],
    );
    await client.query(
      `INSERT INTO desk.live_members (game_id, user_id, name, color, total_score, is_tai_ban)
       VALUES ($1, $2, '台板', '#B7791F', 0, true)`,
      [gameId, TAIBAN_ID],
    );
    return { roomNo, gameId, revision: '1' };
  });
}

export interface JoinInput {
  gameId?: string | undefined;
  roomNo?: number | undefined;
}

export async function joinGame(userId: string, input: JoinInput): Promise<LiveJoinResult> {
  if (!input.gameId && input.roomNo === undefined) {
    throw new BizError(CODE_BUSINESS, '缺少要加入的房间');
  }
  if (input.roomNo !== undefined && !isFixedRoomNo(input.roomNo)) {
    throw new BizError(CODE_BUSINESS, '房间编号无效');
  }
  const result = await withTransaction(async (client) => {
    const user = await requireUser(client, userId);
    let targetId = input.gameId?.trim() ?? '';
    if (!targetId) {
      const active = await client.query<{ id: string }>(
        'SELECT id FROM desk.live_games WHERE room_no = $1 AND status = 1 LIMIT 1',
        [input.roomNo],
      );
      targetId = active.rows[0]?.id ?? '';
      if (!targetId) {
        throw new BizError(
          CODE_GONE,
          `${roomLabelOf(input.roomNo ?? 0)}尚未开始或已结束，请等管理员开始后再扫码`,
        );
      }
    }
    const game = requireRunningLiveGame(await lockLiveGame(client, targetId));
    if (input.roomNo !== undefined && game.room_no !== input.roomNo) {
      throw new BizError(CODE_BUSINESS, '房间信息已变化，请重新扫码');
    }
    const existing = await getLiveMembership(client, game.id, userId);
    if (existing?.left_at === null) {
      return { result: { gameId: game.id, roomNo: game.room_no, revision: game.revision, status: 1 }, notify: false };
    }
    if (existing?.left_reason === 'kicked') {
      throw new BizError(CODE_GONE, '你已被移出该对局');
    }
    if ((await countActiveMembers(client, game.id)) >= MAX_DESK_MEMBERS) {
      throw new BizError(CODE_REJECTED, '本桌人数已达上限，暂时无法加入');
    }
    const name = user.nickname;
    const avatarUrl = user.avatar_url;
    const color = colorFor(user.openid);
    if (existing) {
      await client.query(
        `UPDATE desk.live_members
         SET left_at = NULL, left_reason = NULL, total_score = 0, is_onlooker = false,
             is_virtual = false, is_tai_ban = false, name = $3, avatar_url = $4,
             color = $5, joined_at = now()
         WHERE game_id = $1 AND user_id = $2`,
        [game.id, userId, name, avatarUrl, color],
      );
    } else {
      await client.query(
        `INSERT INTO desk.live_members
           (game_id, user_id, name, avatar_url, color, total_score)
         VALUES ($1, $2, $3, $4, $5, 0)`,
        [game.id, userId, name, avatarUrl, color],
      );
    }
    const revision = await incrementLiveRevision(client, game.id);
    return {
      result: { gameId: game.id, roomNo: game.room_no, revision, status: 1 } satisfies LiveJoinResult,
      notify: true,
    };
  });
  if (result.notify) {
    await notifyStructureChanged(result.result.gameId, result.result.revision).catch((error: unknown) => {
      console.error('[notify] structure failed', error);
    });
  }
  return result.result;
}

export async function getInviteCode(
  userId: string,
  roomNo: number,
): Promise<{ buffer: Buffer; contentType: string }> {
  await requireAdmin(pool, userId);
  if (!isFixedRoomNo(roomNo)) throw new BizError(CODE_BUSINESS, '房间编号无效');
  const scene = roomQrScene(roomNo);
  const cached = qrCache.get(scene);
  if (cached && Date.now() - cached.at < QR_CACHE_TTL_MS) {
    return { buffer: cached.buffer, contentType: 'image/png' };
  }
  const buffer = await buildRoomQr(roomNo, getUnlimitedQr);
  qrCache.set(scene, { buffer, at: Date.now() });
  return { buffer, contentType: 'image/png' };
}
