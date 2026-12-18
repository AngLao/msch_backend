import { withTransaction } from '../db.js';
import { requireDeskName } from '../domain.js';
import { BizError, CODE_BUSINESS } from '../errors.js';
import { TAIBAN_ID } from '../ids.js';
import { notifyKicked, notifyStructureChanged } from '../realtime/notify.js';
import type { LiveActionResult } from '../types.js';
import { getUserRow, requireAdmin, rolesOf } from './common.js';
import {
  getLiveMembership,
  incrementLiveRevision,
  kickableLiveMemberIds,
  listLiveMembers,
  lockLiveGame,
  requireRunningLiveGame,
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
    const game = requireRunningLiveGame(await lockLiveGame(client, gameId));
    await client.query('UPDATE desk.live_games SET game_name = $2 WHERE id = $1', [
      game.id,
      gameName,
    ]);
    return { gameId: game.id, revision: await incrementLiveRevision(client, game.id) };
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
    const game = requireRunningLiveGame(await lockLiveGame(client, gameId));
    if (newMasterId === game.master_id) {
      throw new BizError(CODE_BUSINESS, '当前用户已是桌主');
    }
    const target = await getLiveMembership(client, game.id, newMasterId);
    if (
      !target ||
      target.left_at !== null ||
      target.is_tai_ban ||
      target.is_virtual ||
      target.is_onlooker
    ) {
      throw new BizError(CODE_BUSINESS, '请选择在座成员作为新桌主');
    }
    const targetUser = await getUserRow(client, newMasterId);
    if (!targetUser || targetUser.role !== 'admin') {
      throw new BizError(CODE_BUSINESS, '仅可转移给房间内的管理员');
    }
    await client.query('UPDATE desk.live_games SET master_id = $2 WHERE id = $1', [
      game.id,
      newMasterId,
    ]);
    return { gameId: game.id, revision: await incrementLiveRevision(client, game.id) };
  });
  await notifyStructure(result.gameId, result.revision);
  return result;
}

export async function setOnlookers(
  userId: string,
  gameId: string,
  isOnlookerRaw: string[],
  notOnlookerRaw: string[],
): Promise<LiveActionResult> {
  const onIds = [...new Set(isOnlookerRaw.map((id) => id.trim()).filter(Boolean))];
  const notIds = [...new Set(notOnlookerRaw.map((id) => id.trim()).filter(Boolean))];
  const overlap = onIds.find((id) => notIds.includes(id));
  if (overlap) throw new BizError(CODE_BUSINESS, '成员旁观设置冲突，请刷新后重试');

  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const game = requireRunningLiveGame(await lockLiveGame(client, gameId));
    const members = await listLiveMembers(client, game.id, true);
    const byId = new Map(members.map((member) => [member.user_id, member]));
    for (const id of [...onIds, ...notIds]) {
      const member = byId.get(id);
      if (!member || member.is_tai_ban || member.is_virtual) {
        throw new BizError(CODE_BUSINESS, '成员不存在或不可设置旁观');
      }
    }
    if (onIds.length > 0) {
      await client.query(
        `UPDATE desk.live_members SET is_onlooker = true
         WHERE game_id = $1 AND user_id = ANY($2::varchar[]) AND left_at IS NULL`,
        [game.id, onIds],
      );
    }
    if (notIds.length > 0) {
      await client.query(
        `UPDATE desk.live_members SET is_onlooker = false
         WHERE game_id = $1 AND user_id = ANY($2::varchar[]) AND left_at IS NULL`,
        [game.id, notIds],
      );
    }
    return { gameId: game.id, revision: await incrementLiveRevision(client, game.id) };
  });
  await notifyStructure(result.gameId, result.revision);
  return result;
}

export async function kickMembers(
  userId: string,
  gameId: string,
  kickIdArrRaw: string[],
): Promise<LiveActionResult> {
  const ids = [...new Set(kickIdArrRaw.map((id) => id.trim()).filter(Boolean))];
  if (ids.length === 0) throw new BizError(CODE_BUSINESS, '请选择要踢出的玩家');
  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const game = requireRunningLiveGame(await lockLiveGame(client, gameId));
    const members = await listLiveMembers(client, game.id, true);
    const roleMap = await rolesOf(
      client,
      members.map((member) => member.user_id),
    );
    const adminIds = new Set(
      members
        .filter(
          (member) =>
            !member.is_tai_ban && !member.is_virtual && roleMap.get(member.user_id) === 'admin',
        )
        .map((member) => member.user_id),
    );
    const kickable = new Set(
      await kickableLiveMemberIds(client, game.id, members, adminIds),
    );
    for (const id of ids) {
      if (!kickable.has(id)) {
        throw new BizError(CODE_BUSINESS, '包含不可踢出的成员，请刷新后重试');
      }
    }
    const updated = await client.query(
      `UPDATE desk.live_members
       SET left_at = now(), left_reason = 'kicked'
       WHERE game_id = $1 AND user_id = ANY($2::varchar[]) AND left_at IS NULL`,
      [game.id, ids],
    );
    if (updated.rowCount !== ids.length) {
      throw new BizError(CODE_BUSINESS, '成员状态已变化，请刷新后重试');
    }
    return {
      gameId: game.id,
      revision: await incrementLiveRevision(client, game.id),
      kickedIds: ids,
    };
  });
  await notifyKicked(result.gameId, result.kickedIds, result.revision).catch((error: unknown) => {
    console.error('[notify] kicked failed', error);
  });
  await notifyStructure(result.gameId, result.revision);
  return { gameId: result.gameId, revision: result.revision };
}

export async function addTaiBan(userId: string, gameId: string): Promise<LiveActionResult> {
  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const game = requireRunningLiveGame(await lockLiveGame(client, gameId));
    const existing = await getLiveMembership(client, game.id, TAIBAN_ID);
    if (existing && existing.left_at === null) {
      throw new BizError(CODE_BUSINESS, '台板已开启');
    }
    if (existing) {
      await client.query(
        `UPDATE desk.live_members
         SET left_at = NULL, left_reason = NULL, total_score = 0, is_onlooker = false,
             is_virtual = false, is_tai_ban = true, name = '台板', avatar_url = NULL,
             color = '#B7791F', joined_at = now()
         WHERE game_id = $1 AND user_id = $2`,
        [game.id, TAIBAN_ID],
      );
    } else {
      await client.query(
        `INSERT INTO desk.live_members
           (game_id, user_id, name, color, total_score, is_tai_ban)
         VALUES ($1, $2, '台板', '#B7791F', 0, true)`,
        [game.id, TAIBAN_ID],
      );
    }
    return { gameId: game.id, revision: await incrementLiveRevision(client, game.id) };
  });
  await notifyStructure(result.gameId, result.revision);
  return result;
}

export async function closeTaiBan(userId: string, gameId: string): Promise<LiveActionResult> {
  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const game = requireRunningLiveGame(await lockLiveGame(client, gameId));
    const taiBan = await getLiveMembership(client, game.id, TAIBAN_ID);
    if (!taiBan || taiBan.left_at !== null) throw new BizError(CODE_BUSINESS, '台板未开启');
    if (Number(taiBan.total_score) !== 0) {
      throw new BizError(CODE_BUSINESS, '台板已有分数，不可关闭');
    }
    const had = await client.query(
      `SELECT 1 FROM desk.live_records
       WHERE game_id = $1 AND (sender_id = $2 OR receiver_id = $2)
       LIMIT 1`,
      [game.id, TAIBAN_ID],
    );
    if (had.rowCount && had.rowCount > 0) {
      throw new BizError(CODE_BUSINESS, '台板已有分数记录，不可关闭');
    }
    await client.query(
      'DELETE FROM desk.live_members WHERE game_id = $1 AND user_id = $2',
      [game.id, TAIBAN_ID],
    );
    return { gameId: game.id, revision: await incrementLiveRevision(client, game.id) };
  });
  await notifyStructure(result.gameId, result.revision);
  return result;
}
