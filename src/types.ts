export type UserRole = 'user' | 'admin';

export interface UserRow {
  id: string;
  openid: string;
  nickname: string;
  avatar_url: string | null;
  province: string | null;
  city: string | null;
  role: UserRole;
  is_disable_recover: boolean;
  profile_updated_at: Date;
  deleted_at: Date | null;
  create_time: Date;
  update_time: Date;
}

export interface UserProfile {
  openid: string;
  nickname: string;
  avatarUrl: string | null;
  profileUpdatedAt: string;
}

export interface UserInfo extends UserProfile {
  province: string | null;
  city: string | null;
  role: UserRole;
  isDisableRecover: boolean;
}

export interface LiveGameRow {
  id: string;
  room_no: number;
  status: number;
  game_name: string;
  master_id: string;
  revision: string;
  completion_seq: string | null;
  create_time: Date;
  end_time: Date | null;
}

export interface LiveMemberRow {
  game_id: string;
  user_id: string;
  name: string;
  avatar_url: string | null;
  color: string | null;
  total_score: number;
  is_onlooker: boolean;
  is_virtual: boolean;
  is_tai_ban: boolean;
  joined_at: Date;
  left_at: Date | null;
  left_reason: string | null;
}

export interface LiveRecordRow {
  id: string;
  game_id: string;
  sender_id: string;
  receiver_id: string;
  score: number;
  sbs: number;
  sas: number;
  rbs: number;
  ras: number;
  op_id: string | null;
  is_refunded: boolean;
  refunded_at: Date | null;
  created_at: Date;
}

export interface HistoryGameRow {
  game_id: string;
  completion_seq: string;
  room_no: number;
  game_name: string;
  master_id: string;
  schema_version: number;
  final_revision: string;
  participant_count: number;
  record_count: number;
  ended_at: Date;
  content_hash: string;
  created_at: Date;
}

export interface HistoryMemberRow {
  game_id: string;
  user_id: string;
  name: string;
  avatar_url: string | null;
  color: string | null;
  final_score: number;
  is_participant: boolean;
  is_onlooker: boolean;
  is_virtual: boolean;
  is_tai_ban: boolean;
  joined_at: Date;
  left_at: Date | null;
  left_reason: string | null;
}

export interface HistoryRecordRow {
  game_id: string;
  record_id: string;
  sender_id: string;
  receiver_id: string;
  score: number;
  sbs: number;
  sas: number;
  rbs: number;
  ras: number;
  created_at: Date;
  is_refunded: boolean;
  refunded_at: Date | null;
}

export interface HistoryFeedEventRow {
  event_seq: string;
  user_id: string;
  event_type: HistoryEventType;
  game_id: string;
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
  game_id: string;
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

export interface LiveMemberDto {
  userId: string;
  name: string;
  avatarUrl: string | null;
  color: string;
  totalScore: number;
  isMaster: boolean;
  isAdmin: boolean;
  isOnlooker: boolean;
  isVirtual: boolean;
  isTaiBan: boolean;
  isActive: boolean;
  joinedAt: string;
  leftAt: string | null;
  leftReason: string | null;
}

export interface LiveRecordDto {
  recordId: string;
  senderId: string;
  receiverId: string;
  score: number;
  senderScoreBefore: number;
  senderScoreAfter: number;
  receiverScoreBefore: number;
  receiverScoreAfter: number;
  createdAt: string;
  isRefunded: boolean;
  refundedAt: string | null;
}

export interface LiveScoreEntry {
  userId: string;
  totalScore: number;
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
  members: LiveMemberDto[];
  adminIds: string[];
  canBeKickOutIds: string[];
  records: LiveRecordDto[];
  recordsLength: number;
  isTaiBanHadRecord: boolean;
  isShowRevokeBtn: boolean;
}

export type LiveScoreChange =
  | { kind: 'give'; record: LiveRecordDto }
  | {
      kind: 'refund';
      recordId: string;
      refundedAt: string;
      senderId: string;
      receiverId: string;
      score: number;
    }
  | { kind: 'none' };

export interface LiveScoreResult {
  gameId: string;
  revision: string;
  cause: 'give' | 'refund';
  scores: LiveScoreEntry[];
  senderId: string;
  receiverId: string;
  score: number;
  recordsLength: number;
  isTaiBanHadRecord: boolean;
  isShowRevokeBtn: boolean;
  duplicate: boolean;
  change: LiveScoreChange;
}

export interface LiveActionResult {
  gameId: string;
  revision: string;
}

export interface UserVoiceClipRow {
  user_id: string;
  dialect: string;
  sanitized_name: string;
  name_hash: string;
  voice_version: string;
  status: 'ready' | 'failed';
  path: string;
  bytes: number;
  updated_at: Date;
}

export interface RoomVoiceMember {
  userId: string;
  nameHash: string;
  available: boolean;
}

export interface RoomVoicesResult {
  voiceVersion: string;
  members: RoomVoiceMember[];
}

export interface LiveJoinResult extends LiveActionResult {
  roomNo: number;
  status: number;
}

export interface LiveEndResult extends LiveActionResult {
  completionSeq: string | null;
  endedAt: string;
  alreadyEnded: boolean;
}

export interface LiveRoomMember {
  userId: string;
  name: string;
  avatarUrl: string | null;
  color: string | null;
  totalScore: number;
  isTaiBan: boolean;
  isVirtual: boolean;
}

export interface LiveRoomSummary {
  gameId: string;
  roomNo: number;
  gameName: string;
  createTime: string;
  memberCount: number;
  recordsLength: number;
  revision: string;
  members: LiveRoomMember[];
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

export interface HistoryDetailMember {
  userId: string;
  name: string;
  avatarUrl: string | null;
  color: string | null;
  finalScore: number;
  isParticipant: boolean;
  isOnlooker: boolean;
  isVirtual: boolean;
  isTaiBan: boolean;
  joinedAt: string;
  leftAt: string | null;
  leftReason: string | null;
}

export interface HistoryDetailRecord {
  recordId: string;
  senderId: string;
  receiverId: string;
  score: number;
  senderScoreBefore: number;
  senderScoreAfter: number;
  receiverScoreBefore: number;
  receiverScoreAfter: number;
  createdAt: string;
  isRefunded: boolean;
  refundedAt: string | null;
}

export interface HistoryDetail {
  schemaVersion: number;
  gameId: string;
  roomNo: number;
  gameName: string;
  completionSeq: string;
  finalRevision: string;
  endedAt: string;
  participantCount: number;
  recordCount: number;
  members: HistoryDetailMember[];
  records: HistoryDetailRecord[];
  contentHash: string;
}

export interface HistoryCompletedPayload {
  gameId: string;
  completionSeq: string;
  roomNo: number;
  gameName: string;
  endedAt: string;
  finalRevision: string;
  participantCount: number;
  recordCount: number;
  contentHash: string;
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

export interface AdminHistoryMember {
  userId: string;
  name: string;
  avatarUrl: string | null;
  color: string | null;
  finalScore: number;
  isTaiBan: boolean;
  isVirtual: boolean;
  isOnlooker: boolean;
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
  recordCount: number;
  contentHash: string;
  userScore: number | null;
  members: AdminHistoryMember[];
}

export interface AdminHistoryDetail extends HistoryDetail {
  startedAt: string;
}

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
