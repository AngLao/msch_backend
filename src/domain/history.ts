import type {
  HistoryDetail,
  HistoryDetailMember,
  HistoryDetailRecord,
} from '../types.js';
import { canonicalJson, compareAscii, isCanonicalDecimal } from './canonical.js';
import { sha256Hex } from './sha256.js';

export const HISTORY_SCHEMA_VERSION = 1;
export const HISTORY_FEED_SCHEMA_VERSION = 1;

const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;

function isIsoTimestamp(value: string): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function normalizeHistoryMember(member: HistoryDetailMember): HistoryDetailMember {
  return {
    userId: member.userId,
    name: member.name,
    avatarUrl: member.avatarUrl,
    color: member.color,
    finalScore: member.finalScore,
    isParticipant: member.isParticipant,
    isOnlooker: member.isOnlooker,
    isVirtual: member.isVirtual,
    isTaiBan: member.isTaiBan,
    joinedAt: member.joinedAt,
    leftAt: member.leftAt,
    leftReason: member.leftReason,
  };
}

export function normalizeHistoryRecord(record: HistoryDetailRecord): HistoryDetailRecord {
  return {
    recordId: record.recordId,
    senderId: record.senderId,
    receiverId: record.receiverId,
    score: record.score,
    senderScoreBefore: record.senderScoreBefore,
    senderScoreAfter: record.senderScoreAfter,
    receiverScoreBefore: record.receiverScoreBefore,
    receiverScoreAfter: record.receiverScoreAfter,
    createdAt: record.createdAt,
    isRefunded: record.isRefunded,
    refundedAt: record.refundedAt,
  };
}

export function sortHistoryMembers(members: HistoryDetailMember[]): HistoryDetailMember[] {
  return members
    .map(normalizeHistoryMember)
    .sort((a, b) => compareAscii(a.userId, b.userId));
}

export function sortHistoryRecords(records: HistoryDetailRecord[]): HistoryDetailRecord[] {
  return records
    .map(normalizeHistoryRecord)
    .sort(
      (a, b) =>
        compareAscii(a.createdAt, b.createdAt) || compareAscii(a.recordId, b.recordId),
    );
}

/** 固定字段集合；顺序由内容规范化决定，不依赖 JSON.stringify 的属性顺序。 */
export function historyContentOf(
  detail: Omit<HistoryDetail, 'contentHash'> | HistoryDetail,
): Record<string, unknown> {
  return {
    schemaVersion: detail.schemaVersion,
    gameId: detail.gameId,
    roomNo: detail.roomNo,
    gameName: detail.gameName,
    completionSeq: detail.completionSeq,
    finalRevision: detail.finalRevision,
    endedAt: detail.endedAt,
    participantCount: detail.participantCount,
    recordCount: detail.recordCount,
    members: sortHistoryMembers(detail.members),
    records: sortHistoryRecords(detail.records),
  };
}

export function canonicalHistoryContent(
  detail: Omit<HistoryDetail, 'contentHash'> | HistoryDetail,
): string {
  return canonicalJson(historyContentOf(detail));
}

export function hashHistoryContent(
  detail: Omit<HistoryDetail, 'contentHash'> | HistoryDetail,
): string {
  return sha256Hex(canonicalHistoryContent(detail));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateMemberShape(value: unknown): string[] {
  if (!isRecord(value)) return ['member is not an object'];
  const issues: string[] = [];
  const stringFields = ['userId', 'name', 'joinedAt'] as const;
  for (const field of stringFields) {
    if (typeof value[field] !== 'string') issues.push(`member.${field} must be string`);
  }
  for (const field of ['avatarUrl', 'color', 'leftAt', 'leftReason'] as const) {
    const item = value[field];
    if (item !== null && typeof item !== 'string') {
      issues.push(`member.${field} must be string or null`);
    }
  }
  if (typeof value.userId === 'string' && value.userId === '') {
    issues.push('member.userId must not be empty');
  }
  if (typeof value.name === 'string' && value.name === '') {
    issues.push('member.name must not be empty');
  }
  for (const field of ['isParticipant', 'isOnlooker', 'isVirtual', 'isTaiBan'] as const) {
    if (typeof value[field] !== 'boolean') issues.push(`member.${field} must be boolean`);
  }
  if (!Number.isSafeInteger(value.finalScore)) {
    issues.push('member.finalScore must be integer');
  }
  if (typeof value.joinedAt === 'string' && !isIsoTimestamp(value.joinedAt)) {
    issues.push('member.joinedAt must be ISO timestamp');
  }
  if (typeof value.leftAt === 'string' && !isIsoTimestamp(value.leftAt)) {
    issues.push('member.leftAt must be ISO timestamp');
  }
  if (value.leftAt === null && value.leftReason !== null) {
    issues.push('member.leftReason must be null when leftAt is null');
  }
  return issues;
}

function validateRecordShape(value: unknown): string[] {
  if (!isRecord(value)) return ['record is not an object'];
  const issues: string[] = [];
  for (const field of ['recordId', 'senderId', 'receiverId', 'createdAt'] as const) {
    if (typeof value[field] !== 'string') issues.push(`record.${field} must be string`);
  }
  if (typeof value.recordId === 'string' && value.recordId === '') {
    issues.push('record.recordId must not be empty');
  }
  for (const field of [
    'score',
    'senderScoreBefore',
    'senderScoreAfter',
    'receiverScoreBefore',
    'receiverScoreAfter',
  ] as const) {
    if (!Number.isSafeInteger(value[field])) issues.push(`record.${field} must be integer`);
  }
  if (typeof value.score === 'number' && value.score <= 0) {
    issues.push('record.score must be positive');
  }
  if (typeof value.isRefunded !== 'boolean') issues.push('record.isRefunded must be boolean');
  if (value.refundedAt !== null && typeof value.refundedAt !== 'string') {
    issues.push('record.refundedAt must be string or null');
  }
  if (typeof value.refundedAt === 'string' && !isIsoTimestamp(value.refundedAt)) {
    issues.push('record.refundedAt must be ISO timestamp');
  }
  if (value.isRefunded !== (value.refundedAt !== null)) {
    issues.push('record refund state does not match refundedAt');
  }
  if (typeof value.createdAt === 'string' && !isIsoTimestamp(value.createdAt)) {
    issues.push('record.createdAt must be ISO timestamp');
  }
  return issues;
}

export function validateHistoryDetail(detail: HistoryDetail): string[] {
  const issues: string[] = [];
  if (detail.schemaVersion !== HISTORY_SCHEMA_VERSION) {
    issues.push('unsupported schemaVersion');
  }
  if (typeof detail.gameId !== 'string' || detail.gameId === '') issues.push('invalid gameId');
  if (!Number.isInteger(detail.roomNo) || detail.roomNo < 1 || detail.roomNo > 3) {
    issues.push('invalid roomNo');
  }
  if (typeof detail.gameName !== 'string' || detail.gameName === '') {
    issues.push('invalid gameName');
  }
  if (!isCanonicalDecimal(detail.completionSeq) || detail.completionSeq === '0') {
    issues.push('invalid completionSeq');
  }
  if (!isCanonicalDecimal(detail.finalRevision) || detail.finalRevision === '0') {
    issues.push('invalid finalRevision');
  }
  if (!isIsoTimestamp(detail.endedAt)) issues.push('invalid endedAt');
  if (!Number.isSafeInteger(detail.participantCount) || detail.participantCount < 0) {
    issues.push('invalid participantCount');
  }
  if (!Number.isSafeInteger(detail.recordCount) || detail.recordCount < 0) {
    issues.push('invalid recordCount');
  }
  if (!Array.isArray(detail.members)) issues.push('members must be array');
  if (!Array.isArray(detail.records)) issues.push('records must be array');
  if (issues.length > 0) return issues;

  const memberIds = new Set<string>();
  for (const member of detail.members) {
    for (const issue of validateMemberShape(member)) issues.push(issue);
    if (memberIds.has(member.userId)) issues.push(`duplicate member ${member.userId}`);
    memberIds.add(member.userId);
  }
  if (detail.participantCount !== detail.members.filter((m) => m.isParticipant).length) {
    issues.push('participantCount mismatch');
  }
  const sortedMembers = sortHistoryMembers(detail.members);
  for (let i = 0; i < detail.members.length; i += 1) {
    if (detail.members[i]?.userId !== sortedMembers[i]?.userId) {
      issues.push('members are not sorted by userId');
      break;
    }
  }

  const recordIds = new Set<string>();
  for (const record of detail.records) {
    for (const issue of validateRecordShape(record)) issues.push(issue);
    if (recordIds.has(record.recordId)) issues.push(`duplicate record ${record.recordId}`);
    recordIds.add(record.recordId);
    if (!memberIds.has(record.senderId)) issues.push(`missing sender ${record.senderId}`);
    if (!memberIds.has(record.receiverId)) issues.push(`missing receiver ${record.receiverId}`);
  }
  if (detail.recordCount !== detail.records.length) {
    issues.push('recordCount mismatch');
  }
  const sortedRecords = sortHistoryRecords(detail.records);
  for (let i = 0; i < detail.records.length; i += 1) {
    if (
      detail.records[i]?.recordId !== sortedRecords[i]?.recordId ||
      detail.records[i]?.createdAt !== sortedRecords[i]?.createdAt
    ) {
      issues.push('records are not sorted by createdAt and recordId');
      break;
    }
  }

  const ledger = new Map<string, number>();
  for (const id of memberIds) ledger.set(id, 0);
  for (const record of detail.records) {
    if (record.isRefunded) continue;
    ledger.set(record.senderId, (ledger.get(record.senderId) ?? 0) - record.score);
    ledger.set(record.receiverId, (ledger.get(record.receiverId) ?? 0) + record.score);
  }
  let total = 0;
  for (const member of detail.members) {
    if ((ledger.get(member.userId) ?? 0) !== member.finalScore) {
      issues.push(`ledger mismatch for member ${member.userId}`);
    }
    total += member.finalScore;
  }
  if (total !== 0) issues.push('final score sum is not zero');

  if (!SHA256_HEX_PATTERN.test(detail.contentHash)) {
    issues.push('invalid contentHash');
  } else if (hashHistoryContent(detail) !== detail.contentHash) {
    issues.push('contentHash mismatch');
  }
  return issues;
}

export function assertHistoryDetail(detail: HistoryDetail): HistoryDetail {
  const issues = validateHistoryDetail(detail);
  if (issues.length > 0) {
    const error = new Error(`history integrity check failed: ${issues[0] ?? 'unknown'}`);
    error.name = 'HistoryIntegrityError';
    throw error;
  }
  return detail;
}
