import type pg from 'pg';
import type { HistoryDetail } from '../types.js';

export async function insertHistorySnapshot(
  client: pg.PoolClient,
  detail: HistoryDetail,
  masterId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO desk.history_games
       (game_id, completion_seq, room_no, game_name, master_id, schema_version,
        final_revision, participant_count, record_count, ended_at, content_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      detail.gameId,
      detail.completionSeq,
      detail.roomNo,
      detail.gameName,
      masterId,
      detail.schemaVersion,
      detail.finalRevision,
      detail.participantCount,
      detail.recordCount,
      new Date(detail.endedAt),
      detail.contentHash,
    ],
  );

  const memberPayload = detail.members.map((member) => ({
    user_id: member.userId,
    name: member.name,
    avatar_url: member.avatarUrl,
    color: member.color,
    final_score: member.finalScore,
    is_participant: member.isParticipant,
    is_onlooker: member.isOnlooker,
    is_virtual: member.isVirtual,
    is_tai_ban: member.isTaiBan,
    joined_at: member.joinedAt,
    left_at: member.leftAt,
    left_reason: member.leftReason,
  }));
  await client.query(
    `INSERT INTO desk.history_members
       (game_id, user_id, name, avatar_url, color, final_score, is_participant,
        is_onlooker, is_virtual, is_tai_ban, joined_at, left_at, left_reason)
     SELECT $1, x.user_id, x.name, x.avatar_url, x.color, x.final_score, x.is_participant,
            x.is_onlooker, x.is_virtual, x.is_tai_ban,
            x.joined_at::timestamptz, x.left_at::timestamptz, x.left_reason
     FROM jsonb_to_recordset($2::jsonb) AS x(
       user_id varchar(64), name varchar(64), avatar_url text, color varchar(16),
       final_score integer, is_participant boolean, is_onlooker boolean,
       is_virtual boolean, is_tai_ban boolean, joined_at text, left_at text,
       left_reason varchar(16)
     )`,
    [detail.gameId, JSON.stringify(memberPayload)],
  );

  const recordPayload = detail.records.map((record) => ({
    record_id: record.recordId,
    sender_id: record.senderId,
    receiver_id: record.receiverId,
    score: record.score,
    sbs: record.senderScoreBefore,
    sas: record.senderScoreAfter,
    rbs: record.receiverScoreBefore,
    ras: record.receiverScoreAfter,
    created_at: record.createdAt,
    is_refunded: record.isRefunded,
    refunded_at: record.refundedAt,
  }));
  await client.query(
    `INSERT INTO desk.history_records
       (game_id, record_id, sender_id, receiver_id, score, sbs, sas, rbs, ras,
        created_at, is_refunded, refunded_at)
     SELECT $1, x.record_id, x.sender_id, x.receiver_id, x.score, x.sbs, x.sas,
            x.rbs, x.ras, x.created_at::timestamptz, x.is_refunded,
            x.refunded_at::timestamptz
     FROM jsonb_to_recordset($2::jsonb) AS x(
       record_id varchar(64), sender_id varchar(64), receiver_id varchar(64),
       score integer, sbs integer, sas integer, rbs integer, ras integer,
       created_at text, is_refunded boolean, refunded_at text
     )`,
    [detail.gameId, JSON.stringify(recordPayload)],
  );
}
