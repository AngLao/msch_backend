import { withTransaction } from '../db.js';
import { WS_PROTOCOL_VERSION } from '../realtime/notify.js';
import type {
  HistoryDetailMember,
  HistoryDetailRecord,
  LiveEndResult,
  LiveMemberRow,
  LiveRecordRow,
} from '../types.js';
import { iso, isoRequired, requireAdmin } from './common.js';
import { completedPayloadOf, buildHistoryDetail } from './history-core.js';
import { insertHistorySnapshot } from './history-write.js';
import {
  currentTimestamp,
  lockLiveGame,
  requireLiveGame,
} from './live-core.js';

export async function endGame(userId: string, gameId: string): Promise<LiveEndResult> {
  return withTransaction(async (client) => {
    await requireAdmin(client, userId);
    const game = requireLiveGame(await lockLiveGame(client, gameId));
    if (game.status === 2) {
      const history = await client.query<{ game_id: string }>(
        'SELECT game_id FROM desk.history_games WHERE game_id = $1',
        [game.id],
      );
      if (!game.completion_seq || !game.end_time || history.rowCount !== 1) {
        throw new Error(`ended live game ${game.id} is missing its history snapshot`);
      }
      return {
        gameId: game.id,
        revision: game.revision,
        completionSeq: game.completion_seq,
        endedAt: isoRequired(game.end_time),
        alreadyEnded: true,
      };
    }

    const memberRes = await client.query<LiveMemberRow>(
      'SELECT * FROM desk.live_members WHERE game_id = $1',
      [game.id],
    );
    const recordRes = await client.query<LiveRecordRow>(
      `SELECT * FROM desk.live_records
       WHERE game_id = $1
       ORDER BY created_at ASC, id ASC`,
      [game.id],
    );
    const members: HistoryDetailMember[] = memberRes.rows.map((row) => ({
      userId: row.user_id,
      name: row.name,
      avatarUrl: row.avatar_url,
      color: row.color,
      finalScore: Number(row.total_score),
      isParticipant: !row.is_tai_ban && !row.is_virtual,
      isOnlooker: row.is_onlooker,
      isVirtual: row.is_virtual,
      isTaiBan: row.is_tai_ban,
      joinedAt: isoRequired(row.joined_at),
      leftAt: iso(row.left_at),
      leftReason: row.left_reason,
    }));
    const records: HistoryDetailRecord[] = recordRes.rows.map((row) => ({
      recordId: row.id,
      senderId: row.sender_id,
      receiverId: row.receiver_id,
      score: Number(row.score),
      senderScoreBefore: Number(row.sbs),
      senderScoreAfter: Number(row.sas),
      receiverScoreBefore: Number(row.rbs),
      receiverScoreAfter: Number(row.ras),
      createdAt: isoRequired(row.created_at),
      isRefunded: row.is_refunded,
      refundedAt: iso(row.refunded_at),
    }));

    const hasRealMember = memberRes.rows.some(
      (row) => !row.is_tai_ban && !row.is_virtual,
    );
    if (!hasRealMember && records.length === 0) {
      const endedAt = isoRequired(await currentTimestamp(client));
      await client.query('DELETE FROM desk.live_games WHERE id = $1', [game.id]);
      return {
        gameId: game.id,
        revision: (BigInt(game.revision) + 1n).toString(),
        completionSeq: null,
        endedAt,
        alreadyEnded: false,
      };
    }

    const seqRes = await client.query<{ last_completion_seq: string }>(
      `UPDATE desk.history_stream_state
       SET last_completion_seq = last_completion_seq + 1
       WHERE id = 1
       RETURNING last_completion_seq`,
    );
    const completionSeq = seqRes.rows[0]?.last_completion_seq;
    if (!completionSeq) throw new Error('history completion sequence allocation failed');
    const endedAtDate = await currentTimestamp(client);
    const endedAt = isoRequired(endedAtDate);
    const finalRevision = (BigInt(game.revision) + 1n).toString();
    const detail = buildHistoryDetail({
      schemaVersion: 1,
      gameId: game.id,
      roomNo: game.room_no,
      gameName: game.game_name,
      completionSeq,
      finalRevision,
      endedAt,
      members,
      records,
    });

    const updatedRes = await client.query<{ revision: string }>(
      `UPDATE desk.live_games
       SET status = 2, end_time = $2, completion_seq = $3, revision = revision + 1
       WHERE id = $1
       RETURNING revision`,
      [game.id, endedAtDate, completionSeq],
    );
    const revision = updatedRes.rows[0]?.revision;
    if (revision !== finalRevision) throw new Error('live game revision changed unexpectedly');

    await insertHistorySnapshot(client, detail, game.master_id);

    const participantEvents = detail.members
      .filter((member) => member.isParticipant)
      .map((member) => ({
        user_id: member.userId,
        payload: completedPayloadOf(detail, member.finalScore),
        dedupe_key: `game_completed:${detail.gameId}:${member.userId}`,
      }));
    if (participantEvents.length > 0) {
      await client.query(
        `INSERT INTO desk.history_feed_events
           (user_id, event_type, game_id, schema_version, payload, dedupe_key)
         SELECT x.user_id, 'game_completed', $1, 1, x.payload, x.dedupe_key
         FROM jsonb_to_recordset($2::jsonb) AS x(
           user_id varchar(32), payload jsonb, dedupe_key text
         )`,
        [detail.gameId, JSON.stringify(participantEvents)],
      );
    }

    const outboxPayload = JSON.stringify({
      gameId: detail.gameId,
      revision: detail.finalRevision,
      completionSeq: detail.completionSeq,
      protocolVersion: WS_PROTOCOL_VERSION,
    });
    const outboxRows = detail.members
      .filter((member) => member.isParticipant)
      .map((member) => ({
        recipient_user_id: member.userId,
        dedupe_key: `game_ended:${detail.gameId}:${member.userId}`,
        payload: outboxPayload,
      }));
    if (outboxRows.length > 0) {
      await client.query(
        `INSERT INTO desk.outbox_messages
           (topic, recipient_user_id, game_id, completion_seq, dedupe_key, payload)
         SELECT 'live.gameEnded', x.recipient_user_id, $1, $2, x.dedupe_key, x.payload::jsonb
         FROM jsonb_to_recordset($3::jsonb) AS x(
           recipient_user_id varchar(64), dedupe_key text, payload text
         )`,
        [detail.gameId, detail.completionSeq, JSON.stringify(outboxRows)],
      );
    }

    return {
      gameId: detail.gameId,
      revision: detail.finalRevision,
      completionSeq: detail.completionSeq,
      endedAt: detail.endedAt,
      alreadyEnded: false,
    };
  });
}
