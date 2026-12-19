import type pg from 'pg';
import { isCanonicalDecimal } from '../domain/canonical.js';
import { TAIBAN_USER_ID } from '../ids.js';
import { isAdminRole } from '../services/common.js';
import { toMemberDto } from '../services/live-core.js';
import type {
  MemberDto,
  ScoreEventKind,
  SessionMemberScoredRow,
  SessionStatus,
  UserRole,
} from '../types.js';
import { AdminHttpError } from './errors.js';

const MAX_LIST_LIMIT = 100;
const MAX_FLOW_LIMIT = 200;
const MAX_OFFSET = 10_000;

export interface AdminOverviewCounts {
  usersTotal: number;
  usersActive: number;
  adminUsers: number;
  roomsTotal: number;
  roomsEnabled: number;
  sessionsActive: number;
  sessionsEnded: number;
  scoreEventsTotal: number;
  feedEventsTotal: number;
  visibilityTotal: number;
  visibilityHidden: number;
  outboxTotal: number;
  outboxPending: number;
  outboxFailed: number;
  outboxDelivered: number;
  voiceReady: number;
  voiceFailed: number;
}

export interface AdminStreamState {
  lastCompletionSeq: string;
  lastEventSeq: string;
  latestCompletionSeq: string | null;
  latestEventSeq: string | null;
}

export interface AdminSessionSummary {
  gameId: string;
  roomNo: number;
  roomLabel: string;
  status: SessionStatus;
  gameName: string;
  masterId: string;
  masterNickname: string;
  revision: string;
  completionSeq: string | null;
  startedAt: string;
  endedAt: string | null;
  eventCount: number;
  memberCount: number;
  activeMemberCount: number;
  participantCount: number;
  members: MemberDto[];
}

export interface AdminRoom {
  roomNo: number;
  label: string;
  enabled: boolean;
  createdAt: string;
  active: AdminSessionSummary | null;
}

export interface AdminRoomOption {
  roomNo: number;
  label: string;
  enabled: boolean;
}

export interface AdminOverview {
  capturedAt: string;
  schema: { version: number; checksum: string; appliedAt: string } | null;
  counts: AdminOverviewCounts;
  stream: AdminStreamState;
  rooms: AdminRoom[];
}

export interface AdminSessionEventView {
  eventId: string;
  kind: ScoreEventKind;
  fromMemberId: string;
  fromName: string | null;
  toMemberId: string;
  toName: string | null;
  amount: number;
  refundOf: string | null;
  refundedBy: string | null;
  actorUserId: string;
  actorNickname: string | null;
  opId: string;
  createdAt: string;
}

export interface AdminSessionEventStats {
  giveCount: number;
  refundCount: number;
  taiBanHadEvent: boolean;
  unrefundedGiveCount: number;
}

export interface AdminFeedEventView {
  eventSeq: string;
  userId: string;
  nickname: string | null;
  eventType: string;
  sessionId: string;
  sessionName: string | null;
  roomNo: number | null;
  roomLabel: string | null;
  schemaVersion: number;
  payload: unknown;
  dedupeKey: string;
  createdAt: string;
}

export interface AdminVisibilityView {
  ownerUserId: string;
  nickname: string | null;
  sessionId: string;
  sessionName: string | null;
  roomNo: number | null;
  roomLabel: string | null;
  visible: boolean;
  hiddenAt: string | null;
  updatedAt: string;
}

export type AdminOutboxStatus = 'pending' | 'locked' | 'delivered' | 'failed';

export interface AdminOutboxView {
  id: string;
  status: AdminOutboxStatus;
  topic: string;
  recipientUserId: string;
  nickname: string | null;
  sessionId: string;
  sessionName: string | null;
  completionSeq: string;
  dedupeKey: string;
  payload: unknown;
  attempts: number;
  availableAt: string;
  lockedUntil: string | null;
  deliveredAt: string | null;
  failedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

export interface AdminSessionDetail {
  capturedAt: string;
  session: AdminSessionSummary;
  events: AdminSessionEventView[];
  stats: AdminSessionEventStats;
  feedEvents: AdminFeedEventView[];
  visibility: AdminVisibilityView[];
  outbox: AdminOutboxView[];
}

export interface AdminSessionsList {
  capturedAt: string;
  rooms: AdminRoomOption[];
  active: AdminSessionSummary[];
  history: {
    items: AdminSessionSummary[];
    hasMore: boolean;
    nextBeforeCompletionSeq: string | null;
  };
}

export interface AdminSessionsInput {
  roomNo?: number | undefined;
  userId?: string | undefined;
  search?: string | undefined;
  beforeCompletionSeq?: string | undefined;
  limit?: number | undefined;
}

export interface AdminUserItem {
  id: string;
  nickname: string;
  avatarUrl: string | null;
  role: UserRole;
  version: string;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  totalNum: number;
  totalScore: number;
  lastPlayedAt: string | null;
  activeSessions: number;
  voiceReady: number;
  voiceFailed: number;
  voiceBytes: number;
}

export interface AdminUsersList {
  capturedAt: string;
  items: AdminUserItem[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface AdminUserSessionRow {
  sessionId: string;
  roomNo: number;
  roomLabel: string;
  sessionName: string;
  status: SessionStatus;
  revision: string;
  completionSeq: string | null;
  startedAt: string;
  endedAt: string | null;
  memberId: string;
  memberKind: string;
  memberState: string;
  memberName: string;
  memberScore: number;
  joinedAt: string;
  leftAt: string | null;
}

export interface AdminVoiceClipView {
  dialect: string;
  voice_variant: string;
  kind: string;
  sanitized_name: string;
  name_hash: string;
  voice_version: string;
  status: string;
  path: string;
  bytes: number;
  updated_at: string;
}

export interface AdminUserDetail {
  capturedAt: string;
  user: AdminUserItem;
  sessions: AdminUserSessionRow[];
  voiceClips: AdminVoiceClipView[];
  feedEvents: AdminFeedEventView[];
}

export interface AdminFlowSummary {
  feedEventsTotal: number;
  visibilityRows: number;
  visibilityHidden: number;
  outboxTotal: number;
  outboxDelivered: number;
  outboxPending: number;
  outboxFailed: number;
  scoreEventsTotal: number;
}

export interface AdminRecentEventView extends AdminSessionEventView {
  sessionId: string;
  sessionName: string | null;
  roomNo: number | null;
  roomLabel: string | null;
}

export interface AdminDataFlow {
  capturedAt: string;
  stream: AdminStreamState;
  summary: AdminFlowSummary;
  feedEvents: AdminFeedEventView[];
  visibility: AdminVisibilityView[];
  outbox: AdminOutboxView[];
  recentEvents: AdminRecentEventView[];
}

export interface AdminUsersInput {
  search?: string | undefined;
  includeDeleted?: boolean | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

interface SessionBaseRow {
  id: string;
  room_no: number;
  room_label: string;
  status: SessionStatus;
  game_name: string;
  master_id: string;
  master_nickname: string;
  revision: string;
  completion_seq: string | null;
  started_at: Date;
  ended_at: Date | null;
}

interface AdminMemberRow extends SessionMemberScoredRow {
  user_role: UserRole | null;
  user_deleted_at: Date | null;
}

interface CountsRow {
  users_total: number;
  users_active: number;
  admin_users: number;
  rooms_total: number;
  rooms_enabled: number;
  sessions_active: number;
  sessions_ended: number;
  score_events_total: number;
  feed_events_total: number;
  visibility_total: number;
  visibility_hidden: number;
  outbox_total: number;
  outbox_pending: number;
  outbox_failed: number;
  outbox_delivered: number;
  voice_ready: number;
  voice_failed: number;
}

interface StreamRow {
  last_completion_seq: string;
  last_event_seq: string;
  latest_completion_seq: string | null;
  latest_event_seq: string | null;
}

interface RoomRowWithActive {
  room_no: number;
  label: string;
  enabled: boolean;
  created_at: Date;
  session_id: string | null;
  session_room_no: number | null;
  session_status: SessionStatus | null;
  session_name: string | null;
  master_id: string | null;
  master_nickname: string | null;
  revision: string | null;
  completion_seq: string | null;
  started_at: Date | null;
  ended_at: Date | null;
}

interface EventRow {
  id: string;
  kind: ScoreEventKind;
  from_member_id: string;
  to_member_id: string;
  amount: number;
  refund_of: string | null;
  actor_user_id: string;
  actor_nickname: string | null;
  op_id: string;
  created_at: Date;
}

interface EventRowWithSession extends EventRow {
  session_id: string;
  session_name: string | null;
  room_no: number | null;
  room_label: string | null;
}

interface FeedRow {
  event_seq: string;
  user_id: string;
  nickname: string | null;
  event_type: string;
  session_id: string;
  session_name: string | null;
  room_no: number | null;
  room_label: string | null;
  schema_version: number;
  payload: unknown;
  dedupe_key: string;
  created_at: Date;
}

interface VisibilityRow {
  owner_user_id: string;
  nickname: string | null;
  session_id: string;
  session_name: string | null;
  room_no: number | null;
  room_label: string | null;
  visible: boolean;
  hidden_at: Date | null;
  updated_at: Date;
}

interface OutboxRow {
  id: string;
  topic: string;
  recipient_user_id: string;
  nickname: string | null;
  session_id: string;
  session_name: string | null;
  completion_seq: string;
  dedupe_key: string;
  payload: unknown;
  attempts: number;
  available_at: Date;
  locked_until: Date | null;
  delivered_at: Date | null;
  failed_at: Date | null;
  last_error: string | null;
  created_at: Date;
}

interface UserRow {
  id: string;
  nickname: string;
  avatar_url: string | null;
  role: UserRole;
  version: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  total_num: number;
  total_score: number;
  last_played_at: Date | null;
  active_sessions: number;
  voice_ready: number;
  voice_failed: number;
  voice_bytes: number;
}

interface UserSessionRow {
  session_id: string;
  room_no: number;
  room_label: string;
  session_name: string;
  status: SessionStatus;
  revision: string;
  completion_seq: string | null;
  started_at: Date;
  ended_at: Date | null;
  member_id: string;
  member_kind: string;
  member_state: string;
  member_name: string;
  member_score: number;
  joined_at: Date;
  left_at: Date | null;
}

interface VoiceClipRow {
  dialect: string;
  voice_variant: string;
  kind: string;
  sanitized_name: string;
  name_hash: string;
  voice_version: string;
  status: string;
  path: string;
  bytes: number;
  updated_at: Date;
}

const SESSION_SELECT = `
  SELECT s.id, s.room_no, r.label AS room_label, s.status, s.name AS game_name,
         s.master_id, u.nickname AS master_nickname, s.revision, s.completion_seq,
         s.started_at, s.ended_at
  FROM desk.sessions s
  JOIN desk.rooms r ON r.room_no = s.room_no
  JOIN desk.users u ON u.id = s.master_id
`;

const USER_SELECT = `
  SELECT u.id, u.nickname, u.avatar_url, u.role, xmin::text AS version,
         u.created_at, u.updated_at, u.deleted_at,
         counts.total_num, scores.total_score, counts.last_played_at,
         active.active_sessions,
         voice.ready AS voice_ready, voice.failed AS voice_failed,
         voice.bytes AS voice_bytes
  FROM desk.users u
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS total_num, max(s.ended_at) AS last_played_at
    FROM desk.sessions s
    WHERE s.status = 2
      AND EXISTS (
        SELECT 1 FROM desk.session_members m
        WHERE m.session_id = s.id AND m.user_id = u.id
          AND m.kind IN ('player', 'onlooker')
      )
  ) counts ON true
  LEFT JOIN LATERAL (
    SELECT COALESCE(sum(x.member_score), 0)::int AS total_score
    FROM desk.sessions s
    CROSS JOIN LATERAL (
      SELECT COALESCE((
        SELECT sum(CASE WHEN e.to_member_id = m.id THEN e.amount ELSE -e.amount END)
        FROM desk.score_events e
        WHERE e.session_id = m.session_id
          AND (e.to_member_id = m.id OR e.from_member_id = m.id)
      ), 0)::int AS member_score
      FROM desk.session_members m
      WHERE m.session_id = s.id AND m.user_id = u.id
        AND m.kind IN ('player', 'onlooker')
    ) x
    WHERE s.status = 2
  ) scores ON true
  LEFT JOIN LATERAL (
    SELECT count(DISTINCT s.id)::int AS active_sessions
    FROM desk.sessions s
    JOIN desk.session_members m ON m.session_id = s.id
    WHERE s.status = 1 AND m.user_id = u.id
      AND m.state = 'active' AND m.kind IN ('player', 'onlooker')
  ) active ON true
  LEFT JOIN LATERAL (
    SELECT count(*) FILTER (WHERE status = 'ready')::int AS ready,
           count(*) FILTER (WHERE status = 'failed')::int AS failed,
           COALESCE(sum(bytes), 0)::int AS bytes
    FROM desk.user_voice_clips v
    WHERE v.user_id = u.id
  ) voice ON true
`;

function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isoRequired(value: Date | string): string {
  return iso(value) ?? new Date(0).toISOString();
}

function escapeLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function intOrThrow(value: number, name: string, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new AdminHttpError(422, 'INVALID_QUERY', `${name} 超出允许范围`);
  }
  return value;
}

function limitOrThrow(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  return intOrThrow(value, 'limit', 1, max);
}

function offsetOrThrow(value: number | undefined): number {
  if (value === undefined) return 0;
  return intOrThrow(value, 'offset', 0, MAX_OFFSET);
}

function outboxStatus(row: OutboxRow, now: Date): AdminOutboxStatus {
  if (row.delivered_at) return 'delivered';
  if (row.failed_at) return 'failed';
  if (row.locked_until && row.locked_until.getTime() > now.getTime()) return 'locked';
  return 'pending';
}

function toOutboxView(row: OutboxRow, now: Date): AdminOutboxView {
  return {
    id: row.id,
    status: outboxStatus(row, now),
    topic: row.topic,
    recipientUserId: row.recipient_user_id,
    nickname: row.nickname,
    sessionId: row.session_id,
    sessionName: row.session_name,
    completionSeq: row.completion_seq,
    dedupeKey: row.dedupe_key,
    payload: row.payload,
    attempts: Number(row.attempts),
    availableAt: isoRequired(row.available_at),
    lockedUntil: iso(row.locked_until),
    deliveredAt: iso(row.delivered_at),
    failedAt: iso(row.failed_at),
    lastError: row.last_error,
    createdAt: isoRequired(row.created_at),
  };
}

function toFeedView(row: FeedRow): AdminFeedEventView {
  return {
    eventSeq: row.event_seq,
    userId: row.user_id,
    nickname: row.nickname,
    eventType: row.event_type,
    sessionId: row.session_id,
    sessionName: row.session_name,
    roomNo: row.room_no,
    roomLabel: row.room_label,
    schemaVersion: Number(row.schema_version),
    payload: row.payload,
    dedupeKey: row.dedupe_key,
    createdAt: isoRequired(row.created_at),
  };
}

function toVisibilityView(row: VisibilityRow): AdminVisibilityView {
  return {
    ownerUserId: row.owner_user_id,
    nickname: row.nickname,
    sessionId: row.session_id,
    sessionName: row.session_name,
    roomNo: row.room_no,
    roomLabel: row.room_label,
    visible: row.visible,
    hiddenAt: iso(row.hidden_at),
    updatedAt: isoRequired(row.updated_at),
  };
}

function toUserItem(row: UserRow): AdminUserItem {
  return {
    id: row.id,
    nickname: row.nickname,
    avatarUrl: row.avatar_url,
    role: row.role,
    version: String(row.version),
    createdAt: isoRequired(row.created_at),
    updatedAt: isoRequired(row.updated_at),
    deletedAt: iso(row.deleted_at),
    totalNum: Number(row.total_num),
    totalScore: Number(row.total_score),
    lastPlayedAt: iso(row.last_played_at),
    activeSessions: Number(row.active_sessions),
    voiceReady: Number(row.voice_ready),
    voiceFailed: Number(row.voice_failed),
    voiceBytes: Number(row.voice_bytes),
  };
}

async function withReadOnlySnapshot<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '5000ms'");
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // 保留原始错误
    }
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === '57014') {
      throw new AdminHttpError(504, 'QUERY_TIMEOUT', '数据库查询超时，请缩小查询范围');
    }
    throw error;
  } finally {
    client.release();
  }
}

async function loadMembersBySession(
  client: pg.PoolClient,
  sessionIds: string[],
  masterBySession: Map<string, string>,
): Promise<Map<string, MemberDto[]>> {
  const result = new Map<string, MemberDto[]>();
  if (sessionIds.length === 0) return result;
  const memberRes = await client.query<AdminMemberRow>(
    `SELECT m.*, u.role AS user_role, u.deleted_at AS user_deleted_at,
            COALESCE((
              SELECT sum(CASE WHEN e.to_member_id = m.id THEN e.amount ELSE -e.amount END)
              FROM desk.score_events e
              WHERE e.session_id = m.session_id
                AND (e.to_member_id = m.id OR e.from_member_id = m.id)
            ), 0)::text AS total_score
     FROM desk.session_members m
     LEFT JOIN desk.users u ON u.id = m.user_id
     WHERE m.session_id = ANY($1::text[])
     ORDER BY m.session_id ASC,
              CASE WHEN m.user_id = $2 THEN 0 ELSE 1 END,
              m.joined_at ASC, m.id ASC`,
    [sessionIds, TAIBAN_USER_ID],
  );
  const adminIds = new Set(
    memberRes.rows
      .filter(
        (row) =>
          row.user_role !== null &&
          isAdminRole(row.user_role) &&
          row.user_deleted_at === null,
      )
      .map((row) => row.user_id)
      .filter((userId): userId is string => userId !== null),
  );
  for (const row of memberRes.rows) {
    const masterId = masterBySession.get(row.session_id) ?? '';
    const dto = toMemberDto(row, masterId, adminIds);
    const list = result.get(row.session_id) ?? [];
    list.push(dto);
    result.set(row.session_id, list);
  }
  return result;
}

async function loadSessionSummaries(
  client: pg.PoolClient,
  rows: SessionBaseRow[],
): Promise<AdminSessionSummary[]> {
  if (rows.length === 0) return [];
  const sessionIds = rows.map((row) => row.id);
  const masterBySession = new Map(rows.map((row) => [row.id, row.master_id]));
  const membersBySession = await loadMembersBySession(client, sessionIds, masterBySession);
  const countRes = await client.query<{ session_id: string; event_count: number }>(
    `SELECT session_id, count(*)::int AS event_count
     FROM desk.score_events
     WHERE session_id = ANY($1::text[])
     GROUP BY session_id`,
    [sessionIds],
  );
  const eventCounts = new Map(countRes.rows.map((row) => [row.session_id, Number(row.event_count)]));
  return rows.map((row) => {
    const members = membersBySession.get(row.id) ?? [];
    return {
      gameId: row.id,
      roomNo: row.room_no,
      roomLabel: row.room_label,
      status: row.status,
      gameName: row.game_name,
      masterId: row.master_id,
      masterNickname: row.master_nickname,
      revision: row.revision,
      completionSeq: row.completion_seq,
      startedAt: isoRequired(row.started_at),
      endedAt: iso(row.ended_at),
      eventCount: eventCounts.get(row.id) ?? 0,
      memberCount: members.length,
      activeMemberCount: members.filter(
        (member) => member.isActive && (member.kind === 'player' || member.kind === 'onlooker'),
      ).length,
      participantCount: members.filter((member) => member.isParticipant).length,
      members,
    } satisfies AdminSessionSummary;
  });
}

async function loadStreamState(client: pg.PoolClient): Promise<AdminStreamState> {
  const res = await client.query<StreamRow>(
    `SELECT st.last_completion_seq::text AS last_completion_seq,
            st.last_event_seq::text AS last_event_seq,
            (SELECT max(completion_seq)::text FROM desk.sessions WHERE status = 2) AS latest_completion_seq,
            (SELECT max(event_seq)::text FROM desk.session_feed_events) AS latest_event_seq
     FROM desk.session_stream_state st
     WHERE st.id = 1`,
  );
  const row = res.rows[0];
  return {
    lastCompletionSeq: row?.last_completion_seq ?? '0',
    lastEventSeq: row?.last_event_seq ?? '0',
    latestCompletionSeq: row?.latest_completion_seq ?? null,
    latestEventSeq: row?.latest_event_seq ?? null,
  };
}

async function loadFeedEvents(
  client: pg.PoolClient,
  where: string,
  params: unknown[],
  limit: number | null,
): Promise<AdminFeedEventView[]> {
  const limitClause = limit === null ? '' : `LIMIT $${params.length + 1}`;
  const queryParams = limit === null ? params : [...params, limit];
  const res = await client.query<FeedRow>(
    `SELECT f.event_seq::text AS event_seq, f.user_id, u.nickname, f.event_type,
            f.session_id, s.name AS session_name, s.room_no, r.label AS room_label,
            f.schema_version, f.payload, f.dedupe_key, f.created_at
     FROM desk.session_feed_events f
     LEFT JOIN desk.users u ON u.id = f.user_id
     LEFT JOIN desk.sessions s ON s.id = f.session_id
     LEFT JOIN desk.rooms r ON r.room_no = s.room_no
     ${where}
     ORDER BY f.event_seq DESC
     ${limitClause}`,
    queryParams,
  );
  return res.rows.map(toFeedView);
}

async function loadVisibility(
  client: pg.PoolClient,
  where: string,
  params: unknown[],
  limit: number | null,
): Promise<AdminVisibilityView[]> {
  const limitClause = limit === null ? '' : `LIMIT $${params.length + 1}`;
  const queryParams = limit === null ? params : [...params, limit];
  const res = await client.query<VisibilityRow>(
    `SELECT v.owner_user_id, u.nickname, v.session_id,
            s.name AS session_name, s.room_no, r.label AS room_label,
            v.visible, v.hidden_at, v.updated_at
     FROM desk.session_visibility v
     LEFT JOIN desk.users u ON u.id = v.owner_user_id
     LEFT JOIN desk.sessions s ON s.id = v.session_id
     LEFT JOIN desk.rooms r ON r.room_no = s.room_no
     ${where}
     ORDER BY v.updated_at DESC, v.owner_user_id ASC, v.session_id ASC
     ${limitClause}`,
    queryParams,
  );
  return res.rows.map(toVisibilityView);
}

async function loadOutbox(
  client: pg.PoolClient,
  where: string,
  params: unknown[],
  limit: number | null,
): Promise<AdminOutboxView[]> {
  const limitClause = limit === null ? '' : `LIMIT $${params.length + 1}`;
  const queryParams = limit === null ? params : [...params, limit];
  const res = await client.query<OutboxRow>(
    `SELECT o.id::text AS id, o.topic, o.recipient_user_id, u.nickname,
            o.session_id, s.name AS session_name, o.completion_seq::text AS completion_seq,
            o.dedupe_key, o.payload, o.attempts, o.available_at, o.locked_until,
            o.delivered_at, o.failed_at, o.last_error, o.created_at
     FROM desk.outbox_messages o
     LEFT JOIN desk.users u ON u.id = o.recipient_user_id
     LEFT JOIN desk.sessions s ON s.id = o.session_id
     ${where}
     ORDER BY o.id DESC
     ${limitClause}`,
    queryParams,
  );
  const now = new Date();
  return res.rows.map((row) => toOutboxView(row, now));
}

async function loadEvents(
  client: pg.PoolClient,
  where: string,
  params: unknown[],
  limit: number,
  withSession: boolean,
): Promise<Array<AdminSessionEventView & Partial<AdminRecentEventView>>> {
  const sessionColumns = withSession
    ? `e.session_id, s.name AS session_name, s.room_no, r.label AS room_label,`
    : '';
  const sessionJoins = withSession
    ? `LEFT JOIN desk.sessions s ON s.id = e.session_id
       LEFT JOIN desk.rooms r ON r.room_no = s.room_no`
    : '';
  const res = await client.query<EventRow | EventRowWithSession>(
    `SELECT ${sessionColumns}
            e.id::text AS id, e.kind, e.from_member_id, e.to_member_id, e.amount,
            e.refund_of::text AS refund_of, e.actor_user_id, u.nickname AS actor_nickname,
            e.op_id, e.created_at
     FROM desk.score_events e
     LEFT JOIN desk.users u ON u.id = e.actor_user_id
     ${sessionJoins}
     ${where}
     ORDER BY e.id DESC
     LIMIT $${params.length + 1}`,
    [...params, limit],
  );
  // 成员名称由调用方补充；这里只负责事件本身与操作者。
  return res.rows.map((row) => {
    const base: AdminSessionEventView = {
      eventId: row.id,
      kind: row.kind,
      fromMemberId: row.from_member_id,
      fromName: null,
      toMemberId: row.to_member_id,
      toName: null,
      amount: Number(row.amount),
      refundOf: row.refund_of,
      refundedBy: null,
      actorUserId: row.actor_user_id,
      actorNickname: row.actor_nickname,
      opId: row.op_id,
      createdAt: isoRequired(row.created_at),
    };
    if (!withSession || !('session_id' in row)) return base;
    return {
      ...base,
      sessionId: row.session_id,
      sessionName: row.session_name,
      roomNo: row.room_no,
      roomLabel: row.room_label,
    };
  });
}

export class DomainExplorer {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async overview(): Promise<AdminOverview> {
    return withReadOnlySnapshot(this.pool, async (client) => {
      const capturedAt = new Date().toISOString();
      const [countsRes, stream, schemaRes, roomRes] = await Promise.all([
        client.query<CountsRow>(
          `SELECT
             (SELECT count(*)::int FROM desk.users) AS users_total,
             (SELECT count(*)::int FROM desk.users WHERE deleted_at IS NULL) AS users_active,
             (SELECT count(*)::int FROM desk.users WHERE role IN ('admin', 'boss') AND deleted_at IS NULL) AS admin_users,
             (SELECT count(*)::int FROM desk.rooms) AS rooms_total,
             (SELECT count(*)::int FROM desk.rooms WHERE enabled) AS rooms_enabled,
             (SELECT count(*)::int FROM desk.sessions WHERE status = 1) AS sessions_active,
             (SELECT count(*)::int FROM desk.sessions WHERE status = 2) AS sessions_ended,
             (SELECT count(*)::int FROM desk.score_events) AS score_events_total,
             (SELECT count(*)::int FROM desk.session_feed_events) AS feed_events_total,
             (SELECT count(*)::int FROM desk.session_visibility) AS visibility_total,
             (SELECT count(*)::int FROM desk.session_visibility WHERE NOT visible) AS visibility_hidden,
             (SELECT count(*)::int FROM desk.outbox_messages) AS outbox_total,
             (SELECT count(*)::int FROM desk.outbox_messages
               WHERE delivered_at IS NULL AND failed_at IS NULL) AS outbox_pending,
             (SELECT count(*)::int FROM desk.outbox_messages WHERE failed_at IS NOT NULL) AS outbox_failed,
             (SELECT count(*)::int FROM desk.outbox_messages WHERE delivered_at IS NOT NULL) AS outbox_delivered,
             (SELECT count(*)::int FROM desk.user_voice_clips WHERE status = 'ready') AS voice_ready,
             (SELECT count(*)::int FROM desk.user_voice_clips WHERE status = 'failed') AS voice_failed`,
        ),
        loadStreamState(client),
        client.query<{ version: number; checksum: string; applied_at: Date }>(
          'SELECT version, checksum, applied_at FROM desk.schema_meta WHERE id = 1',
        ),
        client.query<RoomRowWithActive>(
          `SELECT r.room_no, r.label, r.enabled, r.created_at,
                  s.id AS session_id, s.room_no AS session_room_no, s.status AS session_status,
                  s.name AS session_name, s.master_id, u.nickname AS master_nickname,
                  s.revision, s.completion_seq, s.started_at, s.ended_at
           FROM desk.rooms r
           LEFT JOIN desk.sessions s ON s.room_no = r.room_no AND s.status = 1
           LEFT JOIN desk.users u ON u.id = s.master_id
           ORDER BY r.room_no ASC`,
        ),
      ]);

      const countRow = countsRes.rows[0];
      const counts: AdminOverviewCounts = {
        usersTotal: Number(countRow?.users_total ?? 0),
        usersActive: Number(countRow?.users_active ?? 0),
        adminUsers: Number(countRow?.admin_users ?? 0),
        roomsTotal: Number(countRow?.rooms_total ?? 0),
        roomsEnabled: Number(countRow?.rooms_enabled ?? 0),
        sessionsActive: Number(countRow?.sessions_active ?? 0),
        sessionsEnded: Number(countRow?.sessions_ended ?? 0),
        scoreEventsTotal: Number(countRow?.score_events_total ?? 0),
        feedEventsTotal: Number(countRow?.feed_events_total ?? 0),
        visibilityTotal: Number(countRow?.visibility_total ?? 0),
        visibilityHidden: Number(countRow?.visibility_hidden ?? 0),
        outboxTotal: Number(countRow?.outbox_total ?? 0),
        outboxPending: Number(countRow?.outbox_pending ?? 0),
        outboxFailed: Number(countRow?.outbox_failed ?? 0),
        outboxDelivered: Number(countRow?.outbox_delivered ?? 0),
        voiceReady: Number(countRow?.voice_ready ?? 0),
        voiceFailed: Number(countRow?.voice_failed ?? 0),
      };
      const schemaRow = schemaRes.rows[0];
      const schema = schemaRow
        ? {
            version: Number(schemaRow.version),
            checksum: schemaRow.checksum,
            appliedAt: isoRequired(schemaRow.applied_at),
          }
        : null;

      const activeRows: SessionBaseRow[] = [];
      const activeKeyByRoom = new Map<number, string>();
      for (const row of roomRes.rows) {
        if (!row.session_id || row.session_status === null || !row.started_at) continue;
        activeRows.push({
          id: row.session_id,
          room_no: row.session_room_no ?? row.room_no,
          room_label: row.label,
          status: row.session_status,
          game_name: row.session_name ?? '',
          master_id: row.master_id ?? '',
          master_nickname: row.master_nickname ?? '',
          revision: row.revision ?? '1',
          completion_seq: row.completion_seq,
          started_at: row.started_at,
          ended_at: row.ended_at,
        });
        activeKeyByRoom.set(row.room_no, row.session_id);
      }
      const summaries = await loadSessionSummaries(client, activeRows);
      const summaryBySession = new Map(summaries.map((item) => [item.gameId, item]));
      const rooms: AdminRoom[] = roomRes.rows.map((row) => {
        const activeId = activeKeyByRoom.get(row.room_no);
        return {
          roomNo: row.room_no,
          label: row.label,
          enabled: row.enabled,
          createdAt: isoRequired(row.created_at),
          active: activeId ? (summaryBySession.get(activeId) ?? null) : null,
        };
      });
      return { capturedAt, schema, counts, stream, rooms };
    });
  }

  async listSessions(input: AdminSessionsInput): Promise<AdminSessionsList> {
    const limit = limitOrThrow(input.limit, 20, MAX_LIST_LIMIT);
    if (input.roomNo !== undefined) intOrThrow(input.roomNo, 'roomNo', 1, 32767);
    if (input.userId !== undefined && (input.userId.length === 0 || input.userId.length > 64)) {
      throw new AdminHttpError(422, 'INVALID_QUERY', 'userId 格式无效');
    }
    if (input.search !== undefined && input.search.length > 100) {
      throw new AdminHttpError(422, 'INVALID_QUERY', '搜索条件过长');
    }
    if (input.beforeCompletionSeq !== undefined) {
      if (
        !isCanonicalDecimal(input.beforeCompletionSeq) ||
        input.beforeCompletionSeq === '0'
      ) {
        throw new AdminHttpError(422, 'INVALID_QUERY', 'beforeCompletionSeq 格式无效');
      }
    }
    return withReadOnlySnapshot(this.pool, async (client) => {
      const capturedAt = new Date().toISOString();
      const roomsRes = await client.query<{ room_no: number; label: string; enabled: boolean }>(
        'SELECT room_no, label, enabled FROM desk.rooms ORDER BY room_no ASC',
      );
      const buildWhere = (status: 1 | 2): { where: string; params: unknown[] } => {
        const params: unknown[] = [status];
        let where = 'WHERE s.status = $1';
        if (input.roomNo !== undefined) {
          params.push(input.roomNo);
          where += ` AND s.room_no = $${params.length}`;
        }
        if (input.userId !== undefined) {
          params.push(input.userId);
          where += ` AND EXISTS (
            SELECT 1 FROM desk.session_members m
            WHERE m.session_id = s.id AND m.user_id = $${params.length}
          )`;
        }
        if (input.search !== undefined && input.search.trim() !== '') {
          params.push(`%${escapeLike(input.search.trim())}%`);
          const index = params.length;
          where += ` AND (
            s.id ILIKE $${index} ESCAPE '\\'
            OR s.name ILIKE $${index} ESCAPE '\\'
            OR u.nickname ILIKE $${index} ESCAPE '\\'
          )`;
        }
        return { where, params };
      };

      const activeFilter = buildWhere(1);
      const activeRes = await client.query<SessionBaseRow>(
        `${SESSION_SELECT} ${activeFilter.where}
         ORDER BY s.room_no ASC, s.started_at DESC, s.id ASC`,
        activeFilter.params,
      );
      const historyFilter = buildWhere(2);
      if (input.beforeCompletionSeq !== undefined) {
        historyFilter.params.push(input.beforeCompletionSeq);
        historyFilter.where += ` AND s.completion_seq < $${historyFilter.params.length}::bigint`;
      }
      historyFilter.params.push(limit + 1);
      const limitIndex = historyFilter.params.length;
      const historyRes = await client.query<SessionBaseRow>(
        `${SESSION_SELECT} ${historyFilter.where}
         ORDER BY s.completion_seq DESC
         LIMIT $${limitIndex}`,
        historyFilter.params,
      );
      const hasMore = historyRes.rows.length > limit;
      const historyRows = hasMore ? historyRes.rows.slice(0, limit) : historyRes.rows;
      const allRows = [...activeRes.rows, ...historyRows];
      const summaries = await loadSessionSummaries(client, allRows);
      const summaryBySession = new Map(summaries.map((item) => [item.gameId, item]));
      const active = activeRes.rows
        .map((row) => summaryBySession.get(row.id))
        .filter((item): item is AdminSessionSummary => item !== undefined);
      const historyItems = historyRows
        .map((row) => summaryBySession.get(row.id))
        .filter((item): item is AdminSessionSummary => item !== undefined);
      return {
        capturedAt,
        rooms: roomsRes.rows.map((row) => ({
          roomNo: row.room_no,
          label: row.label,
          enabled: row.enabled,
        })),
        active,
        history: {
          items: historyItems,
          hasMore,
          nextBeforeCompletionSeq:
            hasMore && historyItems.length > 0
              ? (historyItems[historyItems.length - 1]?.completionSeq ?? null)
              : null,
        },
      };
    });
  }

  async getSession(sessionId: string): Promise<AdminSessionDetail> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) {
      throw new AdminHttpError(422, 'INVALID_QUERY', '对局 ID 格式无效');
    }
    return withReadOnlySnapshot(this.pool, async (client) => {
      const capturedAt = new Date().toISOString();
      const sessionRes = await client.query<SessionBaseRow>(
        `${SESSION_SELECT} WHERE s.id = $1`,
        [sessionId],
      );
      const sessionRow = sessionRes.rows[0];
      if (!sessionRow) throw new AdminHttpError(404, 'SESSION_NOT_FOUND', '对局不存在');
      const [summary] = await loadSessionSummaries(client, [sessionRow]);
      if (!summary) throw new AdminHttpError(404, 'SESSION_NOT_FOUND', '对局不存在');
      const memberById = new Map(summary.members.map((member) => [member.memberId, member]));

      const eventsRes = await client.query<EventRow>(
        `SELECT e.id::text AS id, e.kind, e.from_member_id, e.to_member_id, e.amount,
                e.refund_of::text AS refund_of, e.actor_user_id, u.nickname AS actor_nickname,
                e.op_id, e.created_at
         FROM desk.score_events e
         LEFT JOIN desk.users u ON u.id = e.actor_user_id
         WHERE e.session_id = $1
         ORDER BY e.id ASC`,
        [sessionId],
      );
      const refundedBy = new Map<string, string>();
      for (const row of eventsRes.rows) {
        if (row.kind === 'refund' && row.refund_of !== null) {
          refundedBy.set(row.refund_of, row.id);
        }
      }
      const events: AdminSessionEventView[] = eventsRes.rows.map((row) => ({
        eventId: row.id,
        kind: row.kind,
        fromMemberId: row.from_member_id,
        fromName: memberById.get(row.from_member_id)?.name ?? null,
        toMemberId: row.to_member_id,
        toName: memberById.get(row.to_member_id)?.name ?? null,
        amount: Number(row.amount),
        refundOf: row.refund_of,
        refundedBy: refundedBy.get(row.id) ?? null,
        actorUserId: row.actor_user_id,
        actorNickname: row.actor_nickname,
        opId: row.op_id,
        createdAt: isoRequired(row.created_at),
      }));
      const gives = events.filter((event) => event.kind === 'give');
      const refunds = events.filter((event) => event.kind === 'refund');
      const stats: AdminSessionEventStats = {
        giveCount: gives.length,
        refundCount: refunds.length,
        taiBanHadEvent: events.some(
          (event) =>
            memberById.get(event.fromMemberId)?.isTaiBan === true ||
            memberById.get(event.toMemberId)?.isTaiBan === true,
        ),
        unrefundedGiveCount: gives.filter((event) => !refundedBy.has(event.eventId)).length,
      };
      const [feedEvents, visibility, outbox] = await Promise.all([
        loadFeedEvents(client, 'WHERE f.session_id = $1', [sessionId], null),
        loadVisibility(client, 'WHERE v.session_id = $1', [sessionId], null),
        loadOutbox(client, 'WHERE o.session_id = $1', [sessionId], null),
      ]);
      return { capturedAt, session: summary, events, stats, feedEvents, visibility, outbox };
    });
  }

  async listUsers(input: AdminUsersInput): Promise<AdminUsersList> {
    const limit = limitOrThrow(input.limit, 25, MAX_LIST_LIMIT);
    const offset = offsetOrThrow(input.offset);
    if (input.search !== undefined && input.search.length > 100) {
      throw new AdminHttpError(422, 'INVALID_QUERY', '搜索条件过长');
    }
    const includeDeleted = input.includeDeleted !== false;
    return withReadOnlySnapshot(this.pool, async (client) => {
      const capturedAt = new Date().toISOString();
      const params: unknown[] = [];
      const conditions: string[] = [];
      if (!includeDeleted) conditions.push('u.deleted_at IS NULL');
      if (input.search !== undefined && input.search.trim() !== '') {
        params.push(`%${escapeLike(input.search.trim())}%`);
        const index = params.length;
        conditions.push(
          `(u.id ILIKE $${index} ESCAPE '\\' OR u.nickname ILIKE $${index} ESCAPE '\\')`,
        );
      }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const countRes = await client.query<{ total: number }>(
        `SELECT count(*)::int AS total FROM desk.users u ${where}`,
        params,
      );
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const limitIndex = listParams.length - 1;
      const offsetIndex = listParams.length;
      const res = await client.query<UserRow>(
        `${USER_SELECT} ${where}
         ORDER BY u.created_at DESC, u.id DESC
         LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
        listParams,
      );
      const items = res.rows.map(toUserItem);
      return {
        capturedAt,
        items,
        total,
        limit,
        offset,
        hasMore: offset + items.length < total,
      };
    });
  }

  async getUser(userId: string): Promise<AdminUserDetail> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(userId)) {
      throw new AdminHttpError(422, 'INVALID_QUERY', '用户 ID 格式无效');
    }
    return withReadOnlySnapshot(this.pool, async (client) => {
      const capturedAt = new Date().toISOString();
      const userRes = await client.query<UserRow>(
        `${USER_SELECT} WHERE u.id = $1`,
        [userId],
      );
      const userRow = userRes.rows[0];
      if (!userRow) throw new AdminHttpError(404, 'USER_NOT_FOUND', '用户不存在');
      const [sessionsRes, voiceRes, feedEvents] = await Promise.all([
        client.query<UserSessionRow>(
          `SELECT s.id AS session_id, s.room_no, r.label AS room_label, s.name AS session_name,
                  s.status, s.revision, s.completion_seq, s.started_at, s.ended_at,
                  m.id AS member_id, m.kind AS member_kind, m.state AS member_state,
                  m.name AS member_name,
                  COALESCE((
                    SELECT sum(CASE WHEN e.to_member_id = m.id THEN e.amount ELSE -e.amount END)
                    FROM desk.score_events e
                    WHERE e.session_id = m.session_id
                      AND (e.to_member_id = m.id OR e.from_member_id = m.id)
                  ), 0)::int AS member_score,
                  m.joined_at, m.left_at
           FROM desk.session_members m
           JOIN desk.sessions s ON s.id = m.session_id
           JOIN desk.rooms r ON r.room_no = s.room_no
           WHERE m.user_id = $1
           ORDER BY s.started_at DESC, m.joined_at DESC, m.id DESC
           LIMIT 100`,
          [userId],
        ),
        client.query<VoiceClipRow>(
          `SELECT dialect, voice_variant, kind, sanitized_name, name_hash,
                  voice_version, status, path, bytes, updated_at
           FROM desk.user_voice_clips
           WHERE user_id = $1
           ORDER BY dialect ASC, voice_variant ASC, kind ASC`,
          [userId],
        ),
        loadFeedEvents(client, 'WHERE f.user_id = $1', [userId], 50),
      ]);
      const sessions: AdminUserSessionRow[] = sessionsRes.rows.map((row) => ({
        sessionId: row.session_id,
        roomNo: row.room_no,
        roomLabel: row.room_label,
        sessionName: row.session_name,
        status: row.status,
        revision: row.revision,
        completionSeq: row.completion_seq,
        startedAt: isoRequired(row.started_at),
        endedAt: iso(row.ended_at),
        memberId: row.member_id,
        memberKind: row.member_kind,
        memberState: row.member_state,
        memberName: row.member_name,
        memberScore: Number(row.member_score),
        joinedAt: isoRequired(row.joined_at),
        leftAt: iso(row.left_at),
      }));
      const voiceClips: AdminVoiceClipView[] = voiceRes.rows.map((row) => ({
        dialect: row.dialect,
        voice_variant: row.voice_variant,
        kind: row.kind,
        sanitized_name: row.sanitized_name,
        name_hash: row.name_hash,
        voice_version: row.voice_version,
        status: row.status,
        path: row.path,
        bytes: Number(row.bytes),
        updated_at: isoRequired(row.updated_at),
      }));
      return {
        capturedAt,
        user: toUserItem(userRow),
        sessions,
        voiceClips,
        feedEvents,
      };
    });
  }

  async dataFlow(limitInput?: number): Promise<AdminDataFlow> {
    const limit = limitOrThrow(limitInput, 100, MAX_FLOW_LIMIT);
    return withReadOnlySnapshot(this.pool, async (client) => {
      const capturedAt = new Date().toISOString();
      const [stream, summaryRes, feedEvents, visibility, outbox, eventViews] = await Promise.all([
        loadStreamState(client),
        client.query<{
          feed_events_total: number;
          visibility_rows: number;
          visibility_hidden: number;
          outbox_total: number;
          outbox_delivered: number;
          outbox_pending: number;
          outbox_failed: number;
          score_events_total: number;
        }>(
          `SELECT
             (SELECT count(*)::int FROM desk.session_feed_events) AS feed_events_total,
             (SELECT count(*)::int FROM desk.session_visibility) AS visibility_rows,
             (SELECT count(*)::int FROM desk.session_visibility WHERE NOT visible) AS visibility_hidden,
             (SELECT count(*)::int FROM desk.outbox_messages) AS outbox_total,
             (SELECT count(*)::int FROM desk.outbox_messages WHERE delivered_at IS NOT NULL) AS outbox_delivered,
             (SELECT count(*)::int FROM desk.outbox_messages
               WHERE delivered_at IS NULL AND failed_at IS NULL) AS outbox_pending,
             (SELECT count(*)::int FROM desk.outbox_messages WHERE failed_at IS NOT NULL) AS outbox_failed,
             (SELECT count(*)::int FROM desk.score_events) AS score_events_total`,
        ),
        loadFeedEvents(client, '', [], limit),
        loadVisibility(client, '', [], limit),
        loadOutbox(client, '', [], limit),
        loadEvents(client, '', [], limit, true),
      ]);
      const summaryRow = summaryRes.rows[0];
      const summary: AdminFlowSummary = {
        feedEventsTotal: Number(summaryRow?.feed_events_total ?? 0),
        visibilityRows: Number(summaryRow?.visibility_rows ?? 0),
        visibilityHidden: Number(summaryRow?.visibility_hidden ?? 0),
        outboxTotal: Number(summaryRow?.outbox_total ?? 0),
        outboxDelivered: Number(summaryRow?.outbox_delivered ?? 0),
        outboxPending: Number(summaryRow?.outbox_pending ?? 0),
        outboxFailed: Number(summaryRow?.outbox_failed ?? 0),
        scoreEventsTotal: Number(summaryRow?.score_events_total ?? 0),
      };

      // 补全全局最近事件的成员名称与退款标记。
      const sessionIds = [
        ...new Set(
          eventViews
            .map((event) => ('sessionId' in event ? event.sessionId : undefined))
            .filter((id): id is string => typeof id === 'string'),
        ),
      ];
      const memberNames = new Map<string, string>();
      const refundedBy = new Map<string, string>();
      if (sessionIds.length > 0) {
        const memberRes = await client.query<{
          session_id: string;
          id: string;
          name: string;
        }>(
          `SELECT session_id, id, name FROM desk.session_members
           WHERE session_id = ANY($1::text[])`,
          [sessionIds],
        );
        for (const row of memberRes.rows) {
          memberNames.set(`${row.session_id}:${row.id}`, row.name);
        }
        const refundRes = await client.query<{ id: string; refund_of: string }>(
          `SELECT id::text AS id, refund_of::text AS refund_of
           FROM desk.score_events
           WHERE session_id = ANY($1::text[]) AND refund_of IS NOT NULL`,
          [sessionIds],
        );
        for (const row of refundRes.rows) {
          refundedBy.set(row.refund_of, row.id);
        }
      }
      const recentEvents: AdminRecentEventView[] = eventViews.map((event) => {
        const sessionId = 'sessionId' in event && typeof event.sessionId === 'string'
          ? event.sessionId
          : '';
        return {
          ...event,
          sessionId,
          sessionName: 'sessionName' in event && typeof event.sessionName === 'string'
            ? event.sessionName
            : null,
          roomNo: 'roomNo' in event && typeof event.roomNo === 'number' ? event.roomNo : null,
          roomLabel: 'roomLabel' in event && typeof event.roomLabel === 'string'
            ? event.roomLabel
            : null,
          fromName: sessionId
            ? (memberNames.get(`${sessionId}:${event.fromMemberId}`) ?? null)
            : null,
          toName: sessionId ? (memberNames.get(`${sessionId}:${event.toMemberId}`) ?? null) : null,
          refundedBy: refundedBy.get(event.eventId) ?? null,
        };
      });
      return { capturedAt, stream, summary, feedEvents, visibility, outbox, recentEvents };
    });
  }
}
