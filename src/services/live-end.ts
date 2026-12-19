import { withTransaction } from '../db.js';
import { HISTORY_FEED_SCHEMA_VERSION } from '../domain/history.js';
import { PROTOCOL_VERSION } from '../realtime/protocol.js';
import type { LiveEndResult } from '../types.js';
import { voiceStream } from '../voice-stream/manager.js';
import { isoRequired, requireAdmin } from './common.js';
import {
  currentTimestamp,
  listEvents,
  listMembers,
  lockSession,
  requireSession,
} from './live-core.js';

/**
 * 结束桌次只冻结 session 并写个人历史事件与 Outbox；历史直接读取同一份
 * sessions/session_members/score_events，不再复制第二套存储。
 */
export async function endGame(userId: string, gameId: string): Promise<LiveEndResult> {
  let endedUserIds: string[] | null = null;
  const result = await withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const session = requireSession(await lockSession(client, gameId));
    if (session.status === 2) {
      if (!session.completion_seq || !session.ended_at) {
        throw new Error(`ended session ${session.id} is missing completion metadata`);
      }
      return {
        gameId: session.id,
        revision: session.revision,
        completionSeq: session.completion_seq,
        endedAt: isoRequired(session.ended_at),
        alreadyEnded: true,
      };
    }

    const members = await listMembers(client, session.id, false);
    const events = await listEvents(client, session.id);
    const participantMembers = members.filter(
      (member) =>
        member.user_id !== null &&
        (member.kind === 'player' || member.kind === 'onlooker'),
    );

    // 无真实用户成员行或没有任何分数事件时，视为空场次：直接删除，不生成历史。
    if (participantMembers.length === 0 || events.length === 0) {
      const endedAt = isoRequired(await currentTimestamp(client));
      await client.query('DELETE FROM desk.session_members WHERE session_id = $1', [
        session.id,
      ]);
      await client.query('DELETE FROM desk.sessions WHERE id = $1', [session.id]);
      endedUserIds = participantMembers.map((member) => member.user_id as string);
      return {
        gameId: session.id,
        revision: (BigInt(session.revision) + 1n).toString(),
        completionSeq: null,
        endedAt,
        alreadyEnded: false,
      };
    }

    const seqRes = await client.query<{ last_completion_seq: string }>(
      `UPDATE desk.session_stream_state
       SET last_completion_seq = last_completion_seq + 1
       WHERE id = 1
       RETURNING last_completion_seq`,
    );
    const completionSeq = seqRes.rows[0]?.last_completion_seq;
    if (!completionSeq) throw new Error('session completion sequence allocation failed');
    const endedAtDate = await currentTimestamp(client);
    const endedAt = isoRequired(endedAtDate);
    const finalRevision = (BigInt(session.revision) + 1n).toString();

    const updatedRes = await client.query<{ revision: string }>(
      `UPDATE desk.sessions
       SET status = 2, ended_at = $2, completion_seq = $3, revision = revision + 1
       WHERE id = $1
       RETURNING revision`,
      [session.id, endedAtDate, completionSeq],
    );
    const revision = updatedRes.rows[0]?.revision;
    if (revision !== finalRevision) throw new Error('session revision changed unexpectedly');

    const participantScores = new Map<string, number>();
    for (const member of participantMembers) {
      const userId = member.user_id as string;
      participantScores.set(
        userId,
        (participantScores.get(userId) ?? 0) + Number(member.total_score),
      );
    }

    const participantEvents = [...participantScores.entries()].map(([memberUserId, score]) => ({
      user_id: memberUserId,
      payload: {
        gameId: session.id,
        completionSeq,
        roomNo: session.room_no,
        gameName: session.name,
        endedAt,
        finalRevision,
        participantCount: participantMembers.length,
        eventCount: events.length,
        myFinalScore: score,
      },
      dedupe_key: `game_completed:${session.id}:${memberUserId}`,
    }));
    endedUserIds = [...participantScores.keys()];
    if (participantEvents.length > 0) {
      await client.query(
        `INSERT INTO desk.session_feed_events
           (user_id, event_type, session_id, schema_version, payload, dedupe_key)
         SELECT x.user_id, 'game_completed', $1, $2, x.payload, x.dedupe_key
         FROM jsonb_to_recordset($3::jsonb) AS x(
           user_id varchar(64), payload jsonb, dedupe_key text
         )`,
        [session.id, HISTORY_FEED_SCHEMA_VERSION, JSON.stringify(participantEvents)],
      );
    }

    const outboxPayload = JSON.stringify({
      gameId: session.id,
      revision: finalRevision,
      completionSeq,
      protocolVersion: PROTOCOL_VERSION,
    });
    const outboxRows = [...participantScores.keys()].map((memberUserId) => ({
      recipient_user_id: memberUserId,
      dedupe_key: `game_ended:${session.id}:${memberUserId}`,
      payload: outboxPayload,
    }));
    if (outboxRows.length > 0) {
      await client.query(
        `INSERT INTO desk.outbox_messages
           (topic, recipient_user_id, session_id, completion_seq, dedupe_key, payload)
         SELECT 'live.gameEnded', x.recipient_user_id, $1, $2, x.dedupe_key, x.payload::jsonb
         FROM jsonb_to_recordset($3::jsonb) AS x(
           recipient_user_id varchar(64), dedupe_key text, payload text
         )`,
        [session.id, completionSeq, JSON.stringify(outboxRows)],
      );
    }

    return {
      gameId: session.id,
      revision: finalRevision,
      completionSeq,
      endedAt,
      alreadyEnded: false,
    };
  });
  if (endedUserIds !== null) {
    voiceStream.onSessionEnded(result.gameId, endedUserIds);
  }
  return result;
}
