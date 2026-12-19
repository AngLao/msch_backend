import type {
  HistoryDetail,
  MemberDto,
  ScoreEventDto,
} from '../types.js';
import { TAIBAN_USER_ID } from '../ids.js';
import { compareAscii, compareDecimal, isCanonicalDecimal } from './canonical.js';

export const HISTORY_SCHEMA_VERSION = 2;
export const HISTORY_FEED_SCHEMA_VERSION = 2;

function isIsoTimestamp(value: string): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function normalizeHistoryMember(member: MemberDto): MemberDto {
  return {
    memberId: member.memberId,
    userId: member.userId,
    name: member.name,
    avatarUrl: member.avatarUrl,
    color: member.color,
    kind: member.kind,
    state: member.state,
    score: member.score,
    isMaster: member.isMaster,
    isAdmin: member.isAdmin,
    isOnlooker: member.isOnlooker,
    isVirtual: member.isVirtual,
    isTaiBan: member.isTaiBan,
    isActive: member.isActive,
    isParticipant: member.isParticipant,
    joinedAt: member.joinedAt,
    leftAt: member.leftAt,
  };
}

export function sortHistoryMembers(members: MemberDto[]): MemberDto[] {
  return members
    .map(normalizeHistoryMember)
    .sort(
      (a, b) =>
        compareAscii(a.joinedAt, b.joinedAt) || compareAscii(a.memberId, b.memberId),
    );
}

export function normalizeHistoryEvent(event: ScoreEventDto): ScoreEventDto {
  return {
    eventId: event.eventId,
    kind: event.kind,
    fromMemberId: event.fromMemberId,
    toMemberId: event.toMemberId,
    amount: event.amount,
    refundOf: event.refundOf,
    actorUserId: event.actorUserId,
    opId: event.opId,
    createdAt: event.createdAt,
  };
}

export function sortHistoryEvents(events: ScoreEventDto[]): ScoreEventDto[] {
  return events
    .map(normalizeHistoryEvent)
    .sort((a, b) => compareDecimal(a.eventId, b.eventId));
}

export function validateHistoryDetail(detail: HistoryDetail): string[] {
  const issues: string[] = [];
  if (detail.schemaVersion !== HISTORY_SCHEMA_VERSION) {
    issues.push('unsupported schemaVersion');
  }
  if (typeof detail.gameId !== 'string' || detail.gameId === '') issues.push('invalid gameId');
  if (!Number.isInteger(detail.roomNo) || detail.roomNo <= 0) issues.push('invalid roomNo');
  if (typeof detail.gameName !== 'string' || detail.gameName === '') {
    issues.push('invalid gameName');
  }
  if (!isIsoTimestamp(detail.startedAt)) issues.push('invalid startedAt');
  if (!isIsoTimestamp(detail.endedAt)) issues.push('invalid endedAt');
  if (!isCanonicalDecimal(detail.completionSeq) || detail.completionSeq === '0') {
    issues.push('invalid completionSeq');
  }
  if (!isCanonicalDecimal(detail.finalRevision) || detail.finalRevision === '0') {
    issues.push('invalid finalRevision');
  }
  if (!Number.isSafeInteger(detail.participantCount) || detail.participantCount < 0) {
    issues.push('invalid participantCount');
  }
  if (!Number.isSafeInteger(detail.eventCount) || detail.eventCount < 0) {
    issues.push('invalid eventCount');
  }
  if (!Array.isArray(detail.members)) issues.push('members must be array');
  if (!Array.isArray(detail.events)) issues.push('events must be array');
  if (issues.length > 0) return issues;

  const memberIds = new Set<string>();
  for (const member of detail.members) {
    for (const issue of validateMemberShape(member)) issues.push(issue);
    if (memberIds.has(member.memberId)) issues.push(`duplicate member ${member.memberId}`);
    memberIds.add(member.memberId);
  }
  if (detail.participantCount !== detail.members.filter((m) => m.isParticipant).length) {
    issues.push('participantCount mismatch');
  }
  const sortedMembers = sortHistoryMembers(detail.members);
  for (let i = 0; i < detail.members.length; i += 1) {
    if (detail.members[i]?.memberId !== sortedMembers[i]?.memberId) {
      issues.push('members are not sorted by joinedAt and memberId');
      break;
    }
  }

  const eventIds = new Set<string>();
  const refundedGiveIds = new Set<string>();
  for (const event of detail.events) {
    for (const issue of validateEventShape(event)) issues.push(issue);
    if (eventIds.has(event.eventId)) issues.push(`duplicate event ${event.eventId}`);
    eventIds.add(event.eventId);
    if (!memberIds.has(event.fromMemberId)) {
      issues.push(`missing from member ${event.fromMemberId}`);
    }
    if (!memberIds.has(event.toMemberId)) {
      issues.push(`missing to member ${event.toMemberId}`);
    }
  }
  if (detail.eventCount !== detail.events.length) {
    issues.push('eventCount mismatch');
  }
  const sortedEvents = sortHistoryEvents(detail.events);
  for (let i = 0; i < detail.events.length; i += 1) {
    if (detail.events[i]?.eventId !== sortedEvents[i]?.eventId) {
      issues.push('events are not sorted by eventId');
      break;
    }
  }

  const byId = new Map(detail.events.map((event) => [event.eventId, event]));
  for (const event of detail.events) {
    if (event.kind !== 'refund' || event.refundOf === null) continue;
    const original = byId.get(event.refundOf);
    if (!original) {
      issues.push(`refund target missing ${event.refundOf}`);
      continue;
    }
    if (original.kind !== 'give') issues.push(`refund target is not give ${event.refundOf}`);
    if (refundedGiveIds.has(event.refundOf)) {
      issues.push(`duplicate refund for ${event.refundOf}`);
    }
    refundedGiveIds.add(event.refundOf);
    if (original.amount !== event.amount) {
      issues.push(`refund amount mismatch ${event.refundOf}`);
    }
    if (
      original.fromMemberId !== event.toMemberId ||
      original.toMemberId !== event.fromMemberId
    ) {
      issues.push(`refund direction mismatch ${event.refundOf}`);
    }
  }

  const ledger = new Map<string, number>();
  for (const id of memberIds) ledger.set(id, 0);
  for (const event of detail.events) {
    ledger.set(event.fromMemberId, (ledger.get(event.fromMemberId) ?? 0) - event.amount);
    ledger.set(event.toMemberId, (ledger.get(event.toMemberId) ?? 0) + event.amount);
  }
  let total = 0;
  for (const member of detail.members) {
    if ((ledger.get(member.memberId) ?? 0) !== member.score) {
      issues.push(`ledger mismatch for member ${member.memberId}`);
    }
    total += member.score;
  }
  if (total !== 0) issues.push('final score sum is not zero');

  return issues;
}

function validateMemberShape(member: MemberDto): string[] {
  const issues: string[] = [];
  for (const field of ['memberId', 'name', 'joinedAt'] as const) {
    if (typeof member[field] !== 'string' || member[field] === '') {
      issues.push(`member.${field} must be non-empty string`);
    }
  }
  for (const field of ['userId', 'avatarUrl', 'color', 'leftAt'] as const) {
    const item = member[field];
    if (item !== null && typeof item !== 'string') {
      issues.push(`member.${field} must be string or null`);
    }
  }
  if (!['player', 'onlooker', 'virtual'].includes(member.kind)) {
    issues.push('member.kind invalid');
  }
  if (!['active', 'left', 'kicked'].includes(member.state)) {
    issues.push('member.state invalid');
  }
  if (typeof member.joinedAt === 'string' && !isIsoTimestamp(member.joinedAt)) {
    issues.push('member.joinedAt must be ISO timestamp');
  }
  if (typeof member.leftAt === 'string' && !isIsoTimestamp(member.leftAt)) {
    issues.push('member.leftAt must be ISO timestamp');
  }
  if ((member.state === 'active') !== (member.leftAt === null)) {
    issues.push('member leftAt does not match state');
  }
  if (!Number.isSafeInteger(member.score)) issues.push('member.score must be integer');
  for (const field of [
    'isMaster',
    'isAdmin',
    'isOnlooker',
    'isVirtual',
    'isTaiBan',
    'isActive',
    'isParticipant',
  ] as const) {
    if (typeof member[field] !== 'boolean') issues.push(`member.${field} must be boolean`);
  }
  if (member.isOnlooker !== (member.kind === 'onlooker')) {
    issues.push('member.isOnlooker does not match kind');
  }
  if (member.isVirtual !== (member.kind === 'virtual')) {
    issues.push('member.isVirtual does not match kind');
  }
  if (member.isTaiBan !== (member.userId === TAIBAN_USER_ID)) {
    issues.push('member.isTaiBan does not match userId');
  }
  if (member.isActive !== (member.state === 'active')) {
    issues.push('member.isActive does not match state');
  }
  const realUser = member.kind === 'player' || member.kind === 'onlooker';
  if (member.userId !== null && !realUser) {
    issues.push('special member must not have userId');
  }
  if (realUser && member.userId === null) {
    issues.push('real member must have userId');
  }
  if (member.isParticipant !== (realUser && member.userId !== null)) {
    issues.push('member.isParticipant does not match kind/user');
  }
  return issues;
}

function validateEventShape(event: ScoreEventDto): string[] {
  const issues: string[] = [];
  if (!isCanonicalDecimal(event.eventId) || event.eventId === '0') {
    issues.push('invalid eventId');
  }
  if (event.kind !== 'give' && event.kind !== 'refund') issues.push('invalid event kind');
  if (typeof event.fromMemberId !== 'string' || event.fromMemberId === '') {
    issues.push('event.fromMemberId invalid');
  }
  if (typeof event.toMemberId !== 'string' || event.toMemberId === '') {
    issues.push('event.toMemberId invalid');
  }
  if (event.fromMemberId === event.toMemberId) {
    issues.push('event from and to member must differ');
  }
  if (!Number.isSafeInteger(event.amount) || event.amount <= 0) {
    issues.push('event.amount must be positive integer');
  }
  if (event.refundOf !== null && !isCanonicalDecimal(event.refundOf)) {
    issues.push('event.refundOf invalid');
  }
  if ((event.kind === 'refund') !== (event.refundOf !== null)) {
    issues.push('event refund state does not match kind');
  }
  if (typeof event.actorUserId !== 'string' || event.actorUserId === '') {
    issues.push('event.actorUserId invalid');
  }
  if (typeof event.opId !== 'string' || event.opId === '') {
    issues.push('event.opId invalid');
  }
  if (typeof event.createdAt !== 'string' || !isIsoTimestamp(event.createdAt)) {
    issues.push('event.createdAt invalid');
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
