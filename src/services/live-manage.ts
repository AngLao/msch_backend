import { withTransaction } from '../db.js';
import { requireDeskName } from '../domain.js';
import { BizError, CODE_BUSINESS } from '../errors.js';
import { newId, TAIBAN_USER_ID } from '../ids.js';
import { notifyKicked, notifyStructureChanged } from '../realtime/notify.js';
import type { LiveActionResult } from '../types.js';
import { voiceStream } from '../voice-stream/manager.js';
import { getUserRow, isAdminRole, requireAdmin } from './common.js';
import {
  activeAdminUserIds,
  getActiveMembershipByUser,
  incrementSessionRevision,
  kickableMemberIds,
  listMembers,
  lockSession,
  requireRunningSession,
} from './live-core.js';

async function notifyStructure(gameId: string, revision: string): Promise<void> {
  await notifyStructureChanged(gameId, revision).catch((error: unknown) => {
    console.error('[notify] structure failed', error);
  });
}

export async function renameGame(
  userId: string,
  gameId: string,
  gameNameRaw: string,
): Promise<LiveActionResult> {
  const gameName = requireDeskName(gameNameRaw);
  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const session = requireRunningSession(await lockSession(client, gameId));
    await client.query('UPDATE desk.sessions SET name = $2 WHERE id = $1', [
      session.id,
      gameName,
    ]);
    return {
      gameId: session.id,
      revision: await incrementSessionRevision(client, session.id),
    };
  });
  await notifyStructure(result.gameId, result.revision);
  return result;
}

export async function shiftMaster(
  userId: string,
  gameId: string,
  newMasterIdRaw: string,
): Promise<LiveActionResult> {
  const newMasterId = newMasterIdRaw.trim();
  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const session = requireRunningSession(await lockSession(client, gameId));
    if (newMasterId === session.master_id) {
      throw new BizError(CODE_BUSINESS, '当前用户已是桌主');
    }
    const target = await getActiveMembershipByUser(client, session.id, newMasterId);
    if (!target || target.kind !== 'player') {
      throw new BizError(CODE_BUSINESS, '请选择在座成员作为新桌主');
    }
    const targetUser = await getUserRow(client, newMasterId);
    if (!targetUser || !isAdminRole(targetUser.role)) {
      throw new BizError(CODE_BUSINESS, '仅可转移给房间内的管理员');
    }
    await client.query('UPDATE desk.sessions SET master_id = $2 WHERE id = $1', [
      session.id,
      newMasterId,
    ]);
    return {
      gameId: session.id,
      revision: await incrementSessionRevision(client, session.id),
    };
  });
  await notifyStructure(result.gameId, result.revision);
  return result;
}

export async function setOnlookers(
  userId: string,
  gameId: string,
  toOnlookerMemberIds: string[],
  toPlayerMemberIds: string[],
): Promise<LiveActionResult> {
  const onIds = [...new Set(toOnlookerMemberIds.map((id) => id.trim()).filter(Boolean))];
  const playerIds = [...new Set(toPlayerMemberIds.map((id) => id.trim()).filter(Boolean))];
  const overlap = onIds.find((id) => playerIds.includes(id));
  if (overlap) throw new BizError(CODE_BUSINESS, '成员旁观设置冲突，请刷新后重试');

  let onlookerUserIds: string[] = [];
  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const session = requireRunningSession(await lockSession(client, gameId));
    const members = await listMembers(client, session.id, true);
    const byId = new Map(members.map((member) => [member.id, member]));
    for (const id of [...onIds, ...playerIds]) {
      const member = byId.get(id);
      if (!member || member.state !== 'active' || member.user_id === null) {
        throw new BizError(CODE_BUSINESS, '成员不存在或不可设置旁观');
      }
    }
    onlookerUserIds = members
      .filter((member) => onIds.includes(member.id) && member.user_id !== null)
      .map((member) => member.user_id as string);
    if (onIds.length > 0) {
      await client.query(
        `UPDATE desk.session_members SET kind = 'onlooker'
         WHERE session_id = $1 AND id = ANY($2::varchar[]) AND state = 'active'`,
        [session.id, onIds],
      );
    }
    if (playerIds.length > 0) {
      await client.query(
        `UPDATE desk.session_members SET kind = 'player'
         WHERE session_id = $1 AND id = ANY($2::varchar[]) AND state = 'active'`,
        [session.id, playerIds],
      );
    }
    return {
      gameId: session.id,
      revision: await incrementSessionRevision(client, session.id),
    };
  });
  if (onlookerUserIds.length > 0) {
    voiceStream.onSessionMembershipChanged(result.gameId, onlookerUserIds);
  }
  await notifyStructure(result.gameId, result.revision);
  return result;
}

export async function kickMembers(
  userId: string,
  gameId: string,
  memberIdsRaw: string[],
): Promise<LiveActionResult> {
  const memberIds = [...new Set(memberIdsRaw.map((id) => id.trim()).filter(Boolean))];
  if (memberIds.length === 0) throw new BizError(CODE_BUSINESS, '请选择要踢出的玩家');
  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const session = requireRunningSession(await lockSession(client, gameId));
    const members = await listMembers(client, session.id, true);
    const adminIds = await activeAdminUserIds(client, members);
    const kickable = new Set(
      await kickableMemberIds(client, session.id, members, adminIds),
    );
    for (const id of memberIds) {
      if (!kickable.has(id)) {
        throw new BizError(CODE_BUSINESS, '包含不可踢出的成员，请刷新后重试');
      }
    }
    const kickedUserIds = members
      .filter((member) => memberIds.includes(member.id) && member.user_id !== null)
      .map((member) => member.user_id as string);
    const updated = await client.query(
      `UPDATE desk.session_members
       SET state = 'kicked', left_at = now()
       WHERE session_id = $1 AND id = ANY($2::varchar[]) AND state = 'active'`,
      [session.id, memberIds],
    );
    if (updated.rowCount !== memberIds.length) {
      throw new BizError(CODE_BUSINESS, '成员状态已变化，请刷新后重试');
    }
    return {
      gameId: session.id,
      revision: await incrementSessionRevision(client, session.id),
      kickedUserIds,
    };
  });
  voiceStream.onSessionMembershipChanged(result.gameId, result.kickedUserIds);
  await notifyKicked(result.gameId, result.kickedUserIds, result.revision).catch(
    (error: unknown) => {
      console.error('[notify] kicked failed', error);
    },
  );
  await notifyStructure(result.gameId, result.revision);
  return { gameId: result.gameId, revision: result.revision };
}

export async function addTaiBan(userId: string, gameId: string): Promise<LiveActionResult> {
  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const session = requireRunningSession(await lockSession(client, gameId));
    const members = await listMembers(client, session.id, true);
    if (members.some((member) => member.user_id === TAIBAN_USER_ID)) {
      throw new BizError(CODE_BUSINESS, '台板已开启');
    }
    const taibanUser = await getUserRow(client, TAIBAN_USER_ID);
    if (!taibanUser) throw new Error('taiban user is missing');
    await client.query(
      `INSERT INTO desk.session_members
         (id, session_id, user_id, kind, name, avatar_url, color)
       VALUES ($1, $2, $3, 'player', $4, $5, '#B7791F')`,
      [newId(), session.id, taibanUser.id, taibanUser.nickname, taibanUser.avatar_url],
    );
    return {
      gameId: session.id,
      revision: await incrementSessionRevision(client, session.id),
    };
  });
  await notifyStructure(result.gameId, result.revision);
  return result;
}

export async function closeTaiBan(userId: string, gameId: string): Promise<LiveActionResult> {
  let removedUserIds: string[] = [];
  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const session = requireRunningSession(await lockSession(client, gameId));
    const members = await listMembers(client, session.id, true);
    const taiBan = members.find((member) => member.user_id === TAIBAN_USER_ID);
    if (!taiBan) throw new BizError(CODE_BUSINESS, '台板未开启');
    removedUserIds = taiBan.user_id ? [taiBan.user_id] : [];
    await client.query(
      `UPDATE desk.session_members
       SET state = 'left', left_at = now()
       WHERE session_id = $1 AND id = $2 AND state = 'active'`,
      [session.id, taiBan.id],
    );
    return {
      gameId: session.id,
      revision: await incrementSessionRevision(client, session.id),
    };
  });
  if (removedUserIds.length > 0) {
    voiceStream.onSessionMembershipChanged(result.gameId, removedUserIds);
  }
  await notifyStructure(result.gameId, result.revision);
  return result;
}
