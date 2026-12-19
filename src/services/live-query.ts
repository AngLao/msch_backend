import { pool, withReadOnlySnapshot, withTransaction, type Db } from '../db.js';
import { MAX_DESK_MEMBERS } from '../domain.js';
import { BizError, CODE_BUSINESS, CODE_GONE, CODE_REJECTED, CODE_UNREGISTERED } from '../errors.js';
import { newId, TAIBAN_USER_ID } from '../ids.js';
import { notifyStructureChanged } from '../realtime/notify.js';
import { buildRoomQr, roomQrScene } from '../qr.js';
import { getUnlimitedQr } from '../wechat.js';
import type {
  LiveJoinResult,
  LiveMyRoomsResult,
  LiveRoom,
  LiveRoomsResult,
  LiveSnapshot,
  RoomRow,
  SessionRow,
} from '../types.js';
import { colorFor, getUserRow, isoRequired, requireAdmin, requireUser } from './common.js';
import {
  activeAdminUserIds,
  buildLiveSnapshot,
  countActiveMembers,
  eventStats,
  getActiveMembershipByUser,
  hasKickedMembershipByUser,
  incrementSessionRevision,
  listMembers,
  lockSession,
  requireRunningSession,
  toMemberDto,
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

export async function getMyRooms(userId: string): Promise<LiveMyRoomsResult> {
  return withReadOnlySnapshot(async (client) => {
    await requireUser(client, userId);
    const res = await client.query<{ id: string }>(
      `SELECT s.id
       FROM desk.session_members m
       JOIN desk.sessions s ON s.id = m.session_id
       WHERE m.user_id = $1
         AND m.state = 'active'
         AND m.kind IN ('player', 'onlooker')
         AND s.status = 1
       ORDER BY s.room_no ASC, s.id ASC`,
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
  const roomRes = await pool.query<RoomRow>(
    'SELECT * FROM desk.rooms WHERE enabled = true ORDER BY room_no ASC',
  );
  const activeRes = await pool.query<SessionRow>(
    `SELECT * FROM desk.sessions WHERE status = 1 ORDER BY room_no ASC, id ASC`,
  );
  const activeByRoom = new Map(activeRes.rows.map((row) => [row.room_no, row]));
  const rooms: LiveRoom[] = [];
  for (const room of roomRes.rows) {
    const active = activeByRoom.get(room.room_no);
    if (!active) {
      rooms.push({ roomNo: room.room_no, label: room.label, active: null });
      continue;
    }
    const members = await listMembers(pool, active.id, true);
    const adminIds = await activeAdminUserIds(pool, members);
    const stats = await eventStats(pool, active.id);
    const summaryMembers = members
      .filter((member) => member.kind !== 'onlooker')
      .sort(
        (left, right) =>
          (left.joined_at instanceof Date
            ? left.joined_at.getTime()
            : Date.parse(String(left.joined_at))) -
            (right.joined_at instanceof Date
              ? right.joined_at.getTime()
              : Date.parse(String(right.joined_at))) ||
          left.id.localeCompare(right.id),
      )
      .map((member) => toMemberDto(member, active.master_id, adminIds));
    rooms.push({
      roomNo: room.room_no,
      label: room.label,
      active: {
        gameId: active.id,
        roomNo: active.room_no,
        gameName: active.name,
        createTime: isoRequired(active.started_at),
        memberCount: await countActiveMembers(pool, active.id),
        eventCount: stats.eventCount,
        revision: active.revision,
        members: summaryMembers,
      },
    });
  }
  return { rooms };
}

async function roomOrNull(db: Db, roomNo: number): Promise<RoomRow | null> {
  const res = await db.query<RoomRow>(
    'SELECT * FROM desk.rooms WHERE room_no = $1',
    [roomNo],
  );
  return res.rows[0] ?? null;
}

export async function startRoom(userId: string, roomNo: number): Promise<LiveStartResult> {
  if (!Number.isInteger(roomNo) || roomNo <= 0 || roomNo > 32767) {
    throw new BizError(CODE_BUSINESS, '房间编号无效');
  }
  return withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const room = await roomOrNull(client, roomNo);
    if (!room) throw new BizError(CODE_BUSINESS, '房间不存在');
    if (!room.enabled) throw new BizError(CODE_BUSINESS, '房间已停用');
    await client.query('SELECT pg_advisory_xact_lock($1, $2)', [74031, roomNo]);
    const active = await client.query<{ id: string }>(
      'SELECT id FROM desk.sessions WHERE room_no = $1 AND status = 1 LIMIT 1',
      [roomNo],
    );
    if (active.rowCount && active.rowCount > 0) {
      throw new BizError(CODE_BUSINESS, `${room.label}尚未结束，请先结束当前场次`);
    }
    const gameId = newId();
    await client.query(
      `INSERT INTO desk.sessions (id, room_no, status, name, master_id, revision)
       VALUES ($1, $2, 1, $3, $4, 1)`,
      [gameId, roomNo, room.label, userId],
    );
    const taibanUser = await getUserRow(client, TAIBAN_USER_ID);
    if (!taibanUser) throw new Error('taiban user is missing');
    await client.query(
      `INSERT INTO desk.session_members
         (id, session_id, user_id, kind, name, avatar_url, color)
       VALUES ($1, $2, $3, 'player', $4, $5, '#B7791F')`,
      [newId(), gameId, taibanUser.id, taibanUser.nickname, taibanUser.avatar_url],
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
  if (
    input.roomNo !== undefined &&
    (!Number.isInteger(input.roomNo) || input.roomNo <= 0 || input.roomNo > 32767)
  ) {
    throw new BizError(CODE_BUSINESS, '房间编号无效');
  }
  const result = await withTransaction(async (client) => {
    const user = await requireUser(client, userId);
    // 与 /user/logOff 的用户行 FOR UPDATE 串行化，避免注销与加入房间并发穿透。
    const activeUser = await client.query<{ id: string }>(
      'SELECT id FROM desk.users WHERE id = $1 AND deleted_at IS NULL FOR SHARE',
      [userId],
    );
    if (!activeUser.rows[0]) throw new BizError(CODE_UNREGISTERED, '请先完成注册');
    let targetId = input.gameId?.trim() ?? '';
    if (!targetId) {
      const roomRes = await client.query<RoomRow>(
        'SELECT * FROM desk.rooms WHERE room_no = $1',
        [input.roomNo],
      );
      const room = roomRes.rows[0];
      if (!room || !room.enabled) {
        throw new BizError(CODE_GONE, '房间不存在或未启用');
      }
      const active = await client.query<{ id: string }>(
        `SELECT s.id FROM desk.sessions s
         WHERE s.room_no = $1 AND s.status = 1
         LIMIT 1`,
        [input.roomNo],
      );
      targetId = active.rows[0]?.id ?? '';
      if (!targetId) {
        throw new BizError(
          CODE_GONE,
          `${room.label}尚未开始或已结束，请等管理员开始后再扫码`,
        );
      }
    }
    const session = requireRunningSession(await lockSession(client, targetId));
    if (input.roomNo !== undefined && session.room_no !== input.roomNo) {
      throw new BizError(CODE_BUSINESS, '房间信息已变化，请重新扫码');
    }
    const sessionRoomRes = await client.query<RoomRow>(
      'SELECT * FROM desk.rooms WHERE room_no = $1',
      [session.room_no],
    );
    const sessionRoom = sessionRoomRes.rows[0];
    if (!sessionRoom || !sessionRoom.enabled) {
      throw new BizError(CODE_GONE, '房间不存在或未启用');
    }
    const existing = await getActiveMembershipByUser(client, session.id, userId);
    if (existing) {
      return {
        result: {
          gameId: session.id,
          roomNo: session.room_no,
          revision: session.revision,
          status: 1,
          memberId: existing.id,
        } satisfies LiveJoinResult,
        notify: false,
      };
    }
    if (await hasKickedMembershipByUser(client, session.id, userId)) {
      throw new BizError(CODE_GONE, '你已被移出该对局');
    }
    if ((await countActiveMembers(client, session.id)) >= MAX_DESK_MEMBERS) {
      throw new BizError(CODE_REJECTED, '本桌人数已达上限，暂时无法加入');
    }
    const memberId = newId();
    await client.query(
      `INSERT INTO desk.session_members
         (id, session_id, user_id, kind, name, avatar_url, color)
       VALUES ($1, $2, $3, 'player', $4, $5, $6)`,
      [memberId, session.id, userId, user.nickname, user.avatar_url, colorFor(user.id)],
    );
    const revision = await incrementSessionRevision(client, session.id);
    return {
      result: {
        gameId: session.id,
        roomNo: session.room_no,
        revision,
        status: 1,
        memberId,
      } satisfies LiveJoinResult,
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
  if (!Number.isInteger(roomNo) || roomNo <= 0 || roomNo > 32767) {
    throw new BizError(CODE_BUSINESS, '房间编号无效');
  }
  const room = await roomOrNull(pool, roomNo);
  if (!room) throw new BizError(CODE_BUSINESS, '房间不存在');
  if (!room.enabled) throw new BizError(CODE_BUSINESS, '房间已停用');
  const scene = roomQrScene(roomNo);
  const cached = qrCache.get(scene);
  if (cached && Date.now() - cached.at < QR_CACHE_TTL_MS) {
    return { buffer: cached.buffer, contentType: 'image/png' };
  }
  const buffer = await buildRoomQr(roomNo, getUnlimitedQr);
  qrCache.set(scene, { buffer, at: Date.now() });
  return { buffer, contentType: 'image/png' };
}
