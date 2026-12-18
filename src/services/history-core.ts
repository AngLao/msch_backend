import type { Db } from '../db.js';
import {
  HISTORY_SCHEMA_VERSION,
  hashHistoryContent,
  sortHistoryMembers,
  sortHistoryRecords,
  validateHistoryDetail,
} from '../domain/history.js';
import type {
  HistoryCompletedPayload,
  HistoryDetail,
  HistoryDetailMember,
  HistoryDetailRecord,
  HistoryGameRow,
  HistoryMemberRow,
  HistoryRecordRow,
} from '../types.js';
import { iso, isoRequired } from './common.js';

export interface HistoryDetailInput {
  schemaVersion: number;
  gameId: string;
  roomNo: number;
  gameName: string;
  completionSeq: string;
  finalRevision: string;
  endedAt: string;
  members: HistoryDetailMember[];
  records: HistoryDetailRecord[];
}

export function buildHistoryDetail(input: HistoryDetailInput): HistoryDetail {
  const members = sortHistoryMembers(input.members);
  const records = sortHistoryRecords(input.records);
  const base = {
    schemaVersion: input.schemaVersion,
    gameId: input.gameId,
    roomNo: input.roomNo,
    gameName: input.gameName,
    completionSeq: input.completionSeq,
    finalRevision: input.finalRevision,
    endedAt: input.endedAt,
    participantCount: members.filter((member) => member.isParticipant).length,
    recordCount: records.length,
    members,
    records,
  };
  const detail: HistoryDetail = {
    ...base,
    contentHash: hashHistoryContent(base),
  };
  const issues = validateHistoryDetail(detail);
  if (issues.length > 0) {
    throw new Error(`history integrity check failed: ${issues[0] ?? 'unknown'}`);
  }
  return detail;
}

export function memberFromHistoryRow(row: HistoryMemberRow): HistoryDetailMember {
  return {
    userId: row.user_id,
    name: row.name,
    avatarUrl: row.avatar_url,
    color: row.color,
    finalScore: Number(row.final_score),
    isParticipant: row.is_participant,
    isOnlooker: row.is_onlooker,
    isVirtual: row.is_virtual,
    isTaiBan: row.is_tai_ban,
    joinedAt: isoRequired(row.joined_at),
    leftAt: iso(row.left_at),
    leftReason: row.left_reason,
  };
}

export function recordFromHistoryRow(row: HistoryRecordRow): HistoryDetailRecord {
  return {
    recordId: row.record_id,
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
  };
}

export function historyDetailFromRows(
  game: HistoryGameRow,
  members: HistoryMemberRow[],
  records: HistoryRecordRow[],
): HistoryDetail {
  const detail = buildHistoryDetail({
    schemaVersion: game.schema_version,
    gameId: game.game_id,
    roomNo: game.room_no,
    gameName: game.game_name,
    completionSeq: game.completion_seq,
    finalRevision: game.final_revision,
    endedAt: isoRequired(game.ended_at),
    members: members.map(memberFromHistoryRow),
    records: records.map(recordFromHistoryRow),
  });
  if (detail.contentHash !== game.content_hash.trim()) {
    throw new Error(`history contentHash mismatch for ${game.game_id}`);
  }
  return detail;
}

export async function loadHistoryDetail(db: Db, gameId: string): Promise<HistoryDetail | null> {
  const gameRes = await db.query<HistoryGameRow>(
    'SELECT * FROM desk.history_games WHERE game_id = $1',
    [gameId],
  );
  const game = gameRes.rows[0];
  if (!game) return null;
  const membersRes = await db.query<HistoryMemberRow>(
    'SELECT * FROM desk.history_members WHERE game_id = $1',
    [gameId],
  );
  const recordsRes = await db.query<HistoryRecordRow>(
    'SELECT * FROM desk.history_records WHERE game_id = $1',
    [gameId],
  );
  return historyDetailFromRows(game, membersRes.rows, recordsRes.rows);
}

export function completedPayloadOf(
  detail: HistoryDetail,
  myFinalScore: number,
): HistoryCompletedPayload {
  return {
    gameId: detail.gameId,
    completionSeq: detail.completionSeq,
    roomNo: detail.roomNo,
    gameName: detail.gameName,
    endedAt: detail.endedAt,
    finalRevision: detail.finalRevision,
    participantCount: detail.participantCount,
    recordCount: detail.recordCount,
    contentHash: detail.contentHash,
    myFinalScore,
  };
}

export const HISTORY_DETAIL_SCHEMA_VERSION = HISTORY_SCHEMA_VERSION;
