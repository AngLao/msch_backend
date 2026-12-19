export type UserRole = 'user' | 'admin' | 'boss';
export type SessionStatus = 1 | 2;
export type MemberKind = 'player' | 'onlooker' | 'virtual';
export type MemberState = 'active' | 'left' | 'kicked';
export type ScoreEventKind = 'give' | 'refund';

export interface UserRow {
  id: string;
  openid: string;
  nickname: string;
  avatar_url: string | null;
  role: UserRole;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface RoomRow {
  room_no: number;
  label: string;
  enabled: boolean;
  created_at: Date;
}

export interface SessionRow {
  id: string;
  room_no: number;
  status: SessionStatus;
  name: string;
  master_id: string;
  revision: string;
  completion_seq: string | null;
  started_at: Date;
  ended_at: Date | null;
}

export interface SessionMemberRow {
  id: string;
  session_id: string;
  user_id: string | null;
  kind: MemberKind;
  state: MemberState;
  name: string;
  avatar_url: string | null;
  color: string | null;
  joined_at: Date;
  left_at: Date | null;
}

export interface SessionMemberScoredRow extends SessionMemberRow {
  total_score: string;
}

export interface ScoreEventRow {
  id: string;
  session_id: string;
  kind: ScoreEventKind;
  from_member_id: string;
  to_member_id: string;
  amount: number;
  refund_of: string | null;
  actor_user_id: string;
  op_id: string;
  created_at: Date;
}

export interface SessionFeedEventRow {
  event_seq: string;
  user_id: string;
  event_type: 'game_completed' | 'history_hidden' | 'history_restored';
  session_id: string;
  schema_version: number;
  payload: unknown;
  dedupe_key: string;
  created_at: Date;
}

export type HistoryEventType = 'game_completed' | 'history_hidden' | 'history_restored';

export interface OutboxMessageRow {
  id: string;
  topic: string;
  recipient_user_id: string;
  session_id: string;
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

export interface MemberDto {
  memberId: string;
  userId: string | null;
  name: string;
  avatarUrl: string | null;
  color: string | null;
  kind: MemberKind;
  state: MemberState;
  score: number;
  isMaster: boolean;
  isAdmin: boolean;
  isOnlooker: boolean;
  isVirtual: boolean;
  isTaiBan: boolean;
  isActive: boolean;
  isParticipant: boolean;
  joinedAt: string;
  leftAt: string | null;
}

export interface ScoreEventDto {
  eventId: string;
  kind: ScoreEventKind;
  fromMemberId: string;
  toMemberId: string;
  amount: number;
  refundOf: string | null;
  actorUserId: string;
  opId: string;
  createdAt: string;
}

export interface LiveScoreEntry {
  memberId: string;
  score: number;
}

export interface LiveSnapshot {
  gameId: string;
  roomNo: number;
  status: number;
  gameName: string;
  masterId: string;
  revision: string;
  createTime: string;
  endTime: string | null;
  viewerRole: UserRole;
  isActiveMember: boolean;
  members: MemberDto[];
  adminIds: string[];
  canBeKickOutMemberIds: string[];
  events: ScoreEventDto[];
  eventCount: number;
  taiBanHadEvent: boolean;
  isShowRevokeBtn: boolean;
}

export interface LiveScoresPayload {
  gameId: string;
  revision: string;
  cause: ScoreEventKind;
  scores: LiveScoreEntry[];
  event: ScoreEventDto;
  eventCount: number;
  taiBanHadEvent: boolean;
}

export interface LiveScoreResult extends LiveScoresPayload {
  duplicate: boolean;
  isShowRevokeBtn: boolean;
}

export interface LiveActionResult {
  gameId: string;
  revision: string;
}

export interface LiveJoinResult extends LiveActionResult {
  roomNo: number;
  status: number;
  memberId: string;
}

export interface LiveEndResult extends LiveActionResult {
  completionSeq: string | null;
  endedAt: string;
  alreadyEnded: boolean;
}

export interface LiveRoomSummary {
  gameId: string;
  roomNo: number;
  gameName: string;
  createTime: string;
  memberCount: number;
  eventCount: number;
  revision: string;
  members: MemberDto[];
}

export interface LiveRoom {
  roomNo: number;
  label: string;
  active: LiveRoomSummary | null;
}

export interface LiveRoomsResult {
  rooms: LiveRoom[];
}

export interface LiveMyRoomsResult {
  rooms: LiveSnapshot[];
}

export interface UserVoiceClipRow {
  user_id: string;
  dialect: string;
  voice_variant: string;
  kind: string;
  sanitized_name: string;
  name_hash: string;
  voice_version: string;
  status: 'ready' | 'failed';
  path: string;
  bytes: number;
  updated_at: Date;
}

export interface VoiceScoreClipRow {
  dialect: string;
  voice_variant: string;
  score: number;
  voice_version: string;
  status: 'ready' | 'failed';
  path: string;
  bytes: number;
  updated_at: Date;
}

export interface RoomVoiceMember {
  userId: string;
  nameHash: string;
  giveAvailable: boolean;
  receiveAvailable: boolean;
}

export interface RoomVoicesResult {
  voiceVersion: string;
  voiceVariant: string;
  scores: number[];
  members: RoomVoiceMember[];
}

export interface HistoryDetail {
  schemaVersion: number;
  gameId: string;
  roomNo: number;
  gameName: string;
  startedAt: string;
  completionSeq: string;
  finalRevision: string;
  endedAt: string;
  participantCount: number;
  eventCount: number;
  members: MemberDto[];
  events: ScoreEventDto[];
}

export interface HistoryCompletedPayload {
  gameId: string;
  completionSeq: string;
  roomNo: number;
  gameName: string;
  endedAt: string;
  finalRevision: string;
  participantCount: number;
  eventCount: number;
  myFinalScore: number;
}

export interface HistoryVisibilityPayload {
  gameId: string;
  visible: boolean;
}

export interface HistoryGameCompletedEvent {
  eventSeq: string;
  eventType: 'game_completed';
  gameId: string;
  schemaVersion: number;
  payload: HistoryCompletedPayload;
  createdAt: string;
}

export interface HistoryVisibilityEvent {
  eventSeq: string;
  eventType: 'history_hidden' | 'history_restored';
  gameId: string;
  schemaVersion: number;
  payload: HistoryVisibilityPayload;
  createdAt: string;
}

export type HistoryFeedEvent = HistoryGameCompletedEvent | HistoryVisibilityEvent;

export interface HistorySyncResult {
  schemaVersion: number;
  snapshotCursor: string;
  nextCursor: string;
  hasMore: boolean;
  resetRequired: boolean;
  events: HistoryFeedEvent[];
}

export interface HistoryVisibilityResult {
  gameId: string;
  visible: boolean;
  changed: boolean;
  eventSeq: string | null;
}

export interface AdminHistoryItem {
  gameId: string;
  completionSeq: string;
  roomNo: number;
  gameName: string;
  startedAt: string;
  endedAt: string;
  finalRevision: string;
  participantCount: number;
  eventCount: number;
  userScore: number | null;
  members: MemberDto[];
}

export type AdminHistoryDetail = HistoryDetail;

export interface AdminHistoryListResult {
  items: AdminHistoryItem[];
  hasMore: boolean;
  nextBeforeCompletionSeq: string | null;
}

export interface AdminHistoryUser {
  id: string;
  nickname: string;
  avatarUrl: string | null;
  role: UserRole;
  totalNum: number;
  totalScore: number;
  lastPlayedAt: string | null;
}

export interface AdminHistoryUsersResult {
  items: AdminHistoryUser[];
  hasMore: boolean;
  nextBeforeCreateTime: string | null;
  nextBeforeUserId: string | null;
}
