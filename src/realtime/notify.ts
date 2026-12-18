import { pool } from '../db.js';
import type { LiveScoreChange, LiveScoreEntry } from '../types.js';
import { hub } from './hub.js';

export const WS_PROTOCOL_VERSION = 3;

export async function activeRecipientIds(gameId: string): Promise<string[]> {
  const res = await pool.query<{ user_id: string }>(
    `SELECT user_id FROM desk.live_members
     WHERE game_id = $1
       AND left_at IS NULL
       AND is_tai_ban = false
       AND is_virtual = false`,
    [gameId],
  );
  return res.rows.map((row) => row.user_id);
}

export interface LiveScoresNotification {
  gameId: string;
  revision: string;
  cause: 'give' | 'refund';
  scores: LiveScoreEntry[];
  senderId: string;
  receiverId: string;
  score: number;
  recordsLength: number;
  isTaiBanHadRecord: boolean;
  change: LiveScoreChange;
}

export async function notifyLiveScores(notification: LiveScoresNotification): Promise<void> {
  const ids = await activeRecipientIds(notification.gameId);
  if (ids.length === 0) return;
  const frame = {
    type: 'live.scores',
    protocolVersion: WS_PROTOCOL_VERSION,
    ...notification,
    serverTime: new Date().toISOString(),
  };
  hub.sendToUsers(ids, frame);
}

export async function notifyStructureChanged(gameId: string, revision: string): Promise<void> {
  const ids = await activeRecipientIds(gameId);
  if (ids.length === 0) return;
  hub.sendToUsers(ids, {
    type: 'live.structureChanged',
    protocolVersion: WS_PROTOCOL_VERSION,
    gameId,
    revision,
    serverTime: new Date().toISOString(),
  });
}

export async function notifyKicked(
  gameId: string,
  userIds: string[],
  revision: string,
): Promise<void> {
  const frame = {
    type: 'live.kicked',
    protocolVersion: WS_PROTOCOL_VERSION,
    gameId,
    revision,
    serverTime: new Date().toISOString(),
  };
  hub.sendToUsers(userIds, frame);
}

export function notifyGameEnded(
  userId: string,
  gameId: string,
  revision: string,
  completionSeq: string,
): void {
  hub.sendToUser(userId, {
    type: 'live.gameEnded',
    protocolVersion: WS_PROTOCOL_VERSION,
    gameId,
    revision,
    completionSeq,
    serverTime: new Date().toISOString(),
  });
}
