import type { Db } from '../db.js';
import {
  assertHistoryDetail,
  HISTORY_SCHEMA_VERSION,
  sortHistoryEvents,
  sortHistoryMembers,
} from '../domain/history.js';
import type {
  HistoryDetail,
  MemberDto,
  ScoreEventDto,
  SessionMemberScoredRow,
  SessionRow,
} from '../types.js';
import { isAdminRole, isoRequired, rolesOf } from './common.js';
import {
  listEvents,
  listMembers,
  toMemberDto,
  toScoreEventDto,
} from './live-core.js';

export interface HistoryDetailInput {
  schemaVersion: number;
  gameId: string;
  roomNo: number;
  gameName: string;
  startedAt: string;
  completionSeq: string;
  finalRevision: string;
  endedAt: string;
  members: MemberDto[];
  events: ScoreEventDto[];
}

export function buildHistoryDetail(input: HistoryDetailInput): HistoryDetail {
  const members = sortHistoryMembers(input.members);
  const events = sortHistoryEvents(input.events);
  const detail: HistoryDetail = {
    schemaVersion: input.schemaVersion,
    gameId: input.gameId,
    roomNo: input.roomNo,
    gameName: input.gameName,
    startedAt: input.startedAt,
    completionSeq: input.completionSeq,
    finalRevision: input.finalRevision,
    endedAt: input.endedAt,
    participantCount: members.filter((member) => member.isParticipant).length,
    eventCount: events.length,
    members,
    events,
  };
  return assertHistoryDetail(detail);
}

export async function loadHistoryDetail(
  db: Db,
  gameId: string,
): Promise<HistoryDetail | null> {
  const sessionRes = await db.query<SessionRow>(
    'SELECT * FROM desk.sessions WHERE id = $1 AND status = 2',
    [gameId],
  );
  const session = sessionRes.rows[0];
  if (!session || !session.completion_seq || !session.ended_at) return null;

  const memberRows = await listMembers(db, gameId, false);
  const members = await buildMemberDtos(db, session, memberRows);
  const events = (await listEvents(db, gameId)).map(toScoreEventDto);
  return buildHistoryDetail({
    schemaVersion: HISTORY_SCHEMA_VERSION,
    gameId: session.id,
    roomNo: session.room_no,
    gameName: session.name,
    startedAt: isoRequired(session.started_at),
    completionSeq: session.completion_seq,
    finalRevision: session.revision,
    endedAt: isoRequired(session.ended_at),
    members,
    events,
  });
}

export async function buildMemberDtos(
  db: Db,
  session: SessionRow,
  memberRows: SessionMemberScoredRow[],
): Promise<MemberDto[]> {
  const userIds = [
    ...new Set(
      memberRows
        .map((row) => row.user_id)
        .filter((userId): userId is string => userId !== null),
    ),
  ];
  const roleMap = await rolesOf(db, userIds);
  const adminIds = new Set(
    userIds.filter((userId) => {
      const role = roleMap.get(userId);
      return role !== undefined && isAdminRole(role);
    }),
  );
  return memberRows.map((row) =>
    toMemberDto(row, session.master_id, adminIds),
  );
}
