import { pool } from '../db.js';
import type { LiveScoreChange, LiveScoreEntry } from '../types.js';
import { eventStreams } from './events.js';
import { hub } from './hub.js';
import { PROTOCOL_VERSION, nowIso } from './protocol.js';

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

function pushToUser(userId: string, frame: Record<string, unknown>): void {
  eventStreams.append(userId, frame);
  hub.sendToUser(userId, frame);
}

function pushToUsers(userIds: Iterable<string>, frame: Record<string, unknown>): void {
  for (const userId of userIds) pushToUser(userId, frame);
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
    protocolVersion: PROTOCOL_VERSION,
    ...notification,
    serverTime: nowIso(),
  };
  pushToUsers(ids, frame);
}

export async function notifyStructureChanged(gameId: string, revision: string): Promise<void> {
  const ids = await activeRecipientIds(gameId);
  if (ids.length === 0) return;
  pushToUsers(ids, {
    type: 'live.structureChanged',
    protocolVersion: PROTOCOL_VERSION,
    gameId,
    revision,
    serverTime: nowIso(),
  });
}

export async function notifyKicked(
  gameId: string,
  userIds: string[],
  revision: string,
): Promise<void> {
  const frame = {
    type: 'live.kicked',
    protocolVersion: PROTOCOL_VERSION,
    gameId,
    revision,
    serverTime: nowIso(),
  };
  pushToUsers(userIds, frame);
}

export function notifyGameEnded(
  userId: string,
  gameId: string,
  revision: string,
  completionSeq: string,
): void {
  pushToUser(userId, {
    type: 'live.gameEnded',
    protocolVersion: PROTOCOL_VERSION,
    gameId,
    revision,
    completionSeq,
    serverTime: nowIso(),
  });
}
