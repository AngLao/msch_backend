import assert from 'node:assert/strict';
import test from 'node:test';
import { compareDecimal, isCanonicalDecimal } from '../src/domain/canonical.js';
import {
  assertHistoryDetail,
  HISTORY_FEED_SCHEMA_VERSION,
  HISTORY_SCHEMA_VERSION,
  validateHistoryDetail,
} from '../src/domain/history.js';
import { TAIBAN_USER_ID } from '../src/ids.js';
import { buildHistoryDetail } from '../src/services/history-core.js';
import type { HistoryDetail, MemberDto, ScoreEventDto } from '../src/types.js';

function giveEvent(
  eventId: string,
  fromMemberId: string,
  toMemberId: string,
  amount: number,
  actorUserId: string,
  opId: string,
  createdAt: string,
): ScoreEventDto {
  return {
    eventId,
    kind: 'give',
    fromMemberId,
    toMemberId,
    amount,
    refundOf: null,
    actorUserId,
    opId,
    createdAt,
  };
}

function refundEvent(
  eventId: string,
  refundOf: string,
  fromMemberId: string,
  toMemberId: string,
  amount: number,
  actorUserId: string,
  opId: string,
  createdAt: string,
): ScoreEventDto {
  return {
    eventId,
    kind: 'refund',
    fromMemberId,
    toMemberId,
    amount,
    refundOf,
    actorUserId,
    opId,
    createdAt,
  };
}

// 输入故意乱序：m3 与 m2 的 joinedAt 相同但 m3 在前，且 m3 是已离桌成员；
// 事件也不按 eventId 排列，交给 buildHistoryDetail 规范化。
const membersInput: MemberDto[] = [
  {
    memberId: 'm5',
    userId: 'u4',
    name: '阿离',
    avatarUrl: null,
    color: '#C34F4F',
    kind: 'player',
    state: 'active',
    score: -5,
    isMaster: false,
    isAdmin: false,
    isOnlooker: false,
    isVirtual: false,
    isTaiBan: false,
    isActive: true,
    isParticipant: true,
    joinedAt: '2026-01-02T10:00:05.000Z',
    leftAt: null,
  },
  {
    memberId: 'm4',
    userId: TAIBAN_USER_ID,
    name: '台板',
    avatarUrl: null,
    color: '#B7791F',
    kind: 'player',
    state: 'active',
    score: 0,
    isMaster: false,
    isAdmin: false,
    isOnlooker: false,
    isVirtual: false,
    isTaiBan: true,
    isActive: true,
    isParticipant: true,
    joinedAt: '2026-01-02T10:00:04.000Z',
    leftAt: null,
  },
  {
    memberId: 'm3',
    userId: 'u3',
    name: '旁观茶客',
    avatarUrl: 'https://example.com/u3.png',
    color: '#0EA5E9',
    kind: 'onlooker',
    state: 'left',
    score: 10,
    isMaster: false,
    isAdmin: false,
    isOnlooker: true,
    isVirtual: false,
    isTaiBan: false,
    isActive: false,
    isParticipant: true,
    joinedAt: '2026-01-02T10:00:02.000Z',
    leftAt: '2026-01-02T11:30:00.000Z',
  },
  {
    memberId: 'm2',
    userId: 'u2',
    name: '茶友乙',
    avatarUrl: null,
    color: '#16A34A',
    kind: 'player',
    state: 'active',
    score: 5,
    isMaster: false,
    isAdmin: false,
    isOnlooker: false,
    isVirtual: false,
    isTaiBan: false,
    isActive: true,
    isParticipant: true,
    joinedAt: '2026-01-02T10:00:02.000Z',
    leftAt: null,
  },
  {
    memberId: 'm1',
    userId: 'u1',
    name: '阿茶',
    avatarUrl: 'https://example.com/u1.png',
    color: '#2563EB',
    kind: 'player',
    state: 'active',
    score: -10,
    isMaster: true,
    isAdmin: true,
    isOnlooker: false,
    isVirtual: false,
    isTaiBan: false,
    isActive: true,
    isParticipant: true,
    joinedAt: '2026-01-02T10:00:01.000Z',
    leftAt: null,
  },
  {
    memberId: 'm6',
    userId: null,
    name: '虚拟牌友',
    avatarUrl: null,
    color: null,
    kind: 'virtual',
    state: 'active',
    score: 0,
    isMaster: false,
    isAdmin: false,
    isOnlooker: false,
    isVirtual: true,
    isTaiBan: false,
    isActive: true,
    isParticipant: false,
    joinedAt: '2026-01-02T10:00:06.000Z',
    leftAt: null,
  },
];

const eventsInput: ScoreEventDto[] = [
  refundEvent('10', '4', 'm4', 'm2', 10, 'u-admin', 'op-refund-2', '2026-01-02T11:06:00.000Z'),
  refundEvent('3', '1', 'm2', 'm1', 20, 'u-admin', 'op-refund-1', '2026-01-02T11:00:20.000Z'),
  giveEvent('9', 'm5', 'm2', 5, 'u4', 'op-give-5', '2026-01-02T11:05:00.000Z'),
  giveEvent('1', 'm1', 'm2', 20, 'u1', 'op-give-1', '2026-01-02T11:00:01.000Z'),
  giveEvent('5', 'm1', 'm3', 15, 'u1', 'op-give-4', '2026-01-02T11:02:00.000Z'),
  giveEvent('2', 'm3', 'm1', 5, 'u3', 'op-give-2', '2026-01-02T11:00:10.000Z'),
  giveEvent('4', 'm2', 'm4', 10, 'u2', 'op-give-3', '2026-01-02T11:01:00.000Z'),
];

const historyInput: Parameters<typeof buildHistoryDetail>[0] = {
  schemaVersion: HISTORY_SCHEMA_VERSION,
  gameId: 'session-vector-001',
  roomNo: 2,
  gameName: '周五茶局',
  startedAt: '2026-01-02T10:00:00.000Z',
  completionSeq: '9007199254740993',
  finalRevision: '42',
  endedAt: '2026-01-02T12:00:00.000Z',
  members: membersInput,
  events: eventsInput,
};

// 合法账本：m1 -10、m2 +5、m3 +10、m4 0、m5 -5、m6 0，合计 0。
// 参与者为 m1/m2/m3/m4/m5（含已离桌的 onlooker m3 与普通用户台板 m4），虚拟成员 m6 不计入。
const validDetail: HistoryDetail = buildHistoryDetail(historyInput);

function withMember(
  detail: HistoryDetail,
  memberId: string,
  patch: Partial<MemberDto>,
): HistoryDetail {
  return {
    ...detail,
    members: detail.members.map((member) =>
      member.memberId === memberId ? { ...member, ...patch } : member,
    ),
  };
}

function withEvent(
  detail: HistoryDetail,
  eventId: string,
  patch: Partial<ScoreEventDto>,
): HistoryDetail {
  return {
    ...detail,
    events: detail.events.map((event) =>
      event.eventId === eventId ? { ...event, ...patch } : event,
    ),
  };
}

function reorderMembers(detail: HistoryDetail, order: string[]): HistoryDetail {
  const byId = new Map(detail.members.map((member) => [member.memberId, member]));
  return {
    ...detail,
    members: order.map((memberId) => {
      const member = byId.get(memberId);
      if (!member) throw new Error(`missing member ${memberId}`);
      return member;
    }),
  };
}

function expectIssue(detail: HistoryDetail, expected: string): string[] {
  const issues = validateHistoryDetail(detail);
  assert.ok(
    issues.includes(expected),
    `expected issue ${JSON.stringify(expected)}, got ${JSON.stringify(issues)}`,
  );
  return issues;
}

test('十进制序比较不依赖浮点或大小写', () => {
  assert.equal(isCanonicalDecimal('0'), true);
  assert.equal(isCanonicalDecimal('00'), false);
  assert.equal(isCanonicalDecimal('-1'), false);
  assert.equal(compareDecimal('9', '10'), -1);
  assert.equal(compareDecimal('9007199254740993', '9007199254740992'), 1);
  assert.equal(compareDecimal('42', '42'), 0);
});

test('构建合法历史详情：schemaVersion 2，含玩家/旁观者/台板/离桌成员与 give+refund 事件', () => {
  assert.equal(HISTORY_SCHEMA_VERSION, 2);
  assert.equal(HISTORY_FEED_SCHEMA_VERSION, 2);

  const built = buildHistoryDetail(historyInput);
  assert.equal(built.schemaVersion, 2);
  assert.equal(built.gameId, 'session-vector-001');
  assert.equal(built.roomNo, 2);
  assert.equal(built.gameName, '周五茶局');
  assert.equal(built.startedAt, '2026-01-02T10:00:00.000Z');
  assert.equal(built.endedAt, '2026-01-02T12:00:00.000Z');
  assert.equal(built.completionSeq, '9007199254740993');
  assert.equal(built.finalRevision, '42');

  assert.deepEqual(
    built.members.map((member) => member.memberId),
    ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
  );
  assert.deepEqual(
    built.events.map((event) => event.eventId),
    ['1', '2', '3', '4', '5', '9', '10'],
  );

  assert.equal(built.participantCount, 5);
  assert.equal(built.eventCount, 7);

  const scoreOf = new Map(built.members.map((member) => [member.memberId, member.score]));
  assert.equal(scoreOf.get('m1'), -10);
  assert.equal(scoreOf.get('m2'), 5);
  assert.equal(scoreOf.get('m3'), 10);
  assert.equal(scoreOf.get('m4'), 0);
  assert.equal(scoreOf.get('m5'), -5);
  assert.equal(scoreOf.get('m6'), 0);
  assert.equal(
    [...scoreOf.values()].reduce((sum, score) => sum + score, 0),
    0,
  );

  const memberOf = new Map(built.members.map((member) => [member.memberId, member]));
  assert.equal(memberOf.get('m1')?.kind, 'player');
  assert.equal(memberOf.get('m1')?.isMaster, true);
  assert.equal(memberOf.get('m1')?.isAdmin, true);
  assert.equal(memberOf.get('m2')?.kind, 'player');
  assert.equal(memberOf.get('m3')?.kind, 'onlooker');
  assert.equal(memberOf.get('m3')?.state, 'left');
  assert.equal(memberOf.get('m3')?.isOnlooker, true);
  assert.equal(memberOf.get('m3')?.isActive, false);
  assert.equal(memberOf.get('m3')?.isParticipant, true);
  assert.equal(memberOf.get('m3')?.leftAt, '2026-01-02T11:30:00.000Z');
  assert.equal(memberOf.get('m4')?.kind, 'player');
  assert.equal(memberOf.get('m4')?.userId, TAIBAN_USER_ID);
  assert.equal(memberOf.get('m4')?.isTaiBan, true);
  assert.equal(memberOf.get('m4')?.isParticipant, true);
  assert.equal(memberOf.get('m5')?.state, 'active');
  assert.equal(memberOf.get('m6')?.kind, 'virtual');
  assert.equal(memberOf.get('m6')?.userId, null);
  assert.equal(memberOf.get('m6')?.isVirtual, true);
  assert.equal(memberOf.get('m6')?.isParticipant, false);

  // 退款是反向事件：原 give 不变，refund 的 from/to 互换、金额相同、refundOf 指向原 give。
  const refundOfE1 = built.events.find((event) => event.eventId === '3');
  assert.equal(refundOfE1?.kind, 'refund');
  assert.equal(refundOfE1?.refundOf, '1');
  assert.equal(refundOfE1?.fromMemberId, 'm2');
  assert.equal(refundOfE1?.toMemberId, 'm1');
  assert.equal(refundOfE1?.amount, 20);
  assert.equal(refundOfE1?.actorUserId, 'u-admin');
  assert.equal(refundOfE1?.opId, 'op-refund-1');

  const refundOfE4 = built.events.find((event) => event.eventId === '10');
  assert.equal(refundOfE4?.kind, 'refund');
  assert.equal(refundOfE4?.refundOf, '4');
  assert.equal(refundOfE4?.fromMemberId, 'm4');
  assert.equal(refundOfE4?.toMemberId, 'm2');
  assert.equal(refundOfE4?.amount, 10);

  const giveE1 = built.events.find((event) => event.eventId === '1');
  assert.equal(giveE1?.kind, 'give');
  assert.equal(giveE1?.refundOf, null);
  assert.equal(giveE1?.fromMemberId, 'm1');
  assert.equal(giveE1?.toMemberId, 'm2');
  assert.equal(giveE1?.amount, 20);

  assert.deepEqual(validateHistoryDetail(built), []);
});

test('历史详情基础字段：仅接受 schemaVersion 2、规范时间与规范十进制版本', () => {
  assert.deepEqual(validateHistoryDetail({ ...validDetail, schemaVersion: 1 }), [
    'unsupported schemaVersion',
  ]);

  const badTimestamps = validateHistoryDetail({
    ...validDetail,
    startedAt: '2026-01-02 10:00:00',
    endedAt: '2026-01-02T12:00:00Z',
  });
  assert.ok(badTimestamps.includes('invalid startedAt'));
  assert.ok(badTimestamps.includes('invalid endedAt'));

  const badVersions = validateHistoryDetail({
    ...validDetail,
    completionSeq: '0',
    finalRevision: '042',
  });
  assert.ok(badVersions.includes('invalid completionSeq'));
  assert.ok(badVersions.includes('invalid finalRevision'));

  const badShape = validateHistoryDetail({
    ...validDetail,
    gameId: '',
    roomNo: 0,
    gameName: '',
  });
  assert.ok(badShape.includes('invalid gameId'));
  assert.ok(badShape.includes('invalid roomNo'));
  assert.ok(badShape.includes('invalid gameName'));
});

test('账本校验：成员分数必须等于事件净额，全体成员净分和必须为 0', () => {
  assert.deepEqual(validateHistoryDetail(validDetail), []);

  // 两个成员分数同时偏移且总和仍为 0：只报告账本不匹配，不报告净分和非 0。
  const offsetting = withMember(withMember(validDetail, 'm1', { score: -9 }), 'm2', { score: 4 });
  const offsetIssues = validateHistoryDetail(offsetting);
  assert.ok(offsetIssues.includes('ledger mismatch for member m1'));
  assert.ok(offsetIssues.includes('ledger mismatch for member m2'));
  assert.ok(!offsetIssues.includes('final score sum is not zero'));

  // 只偏移一个成员：账本不匹配且全体成员净分和不为 0。
  const unbalanced = withMember(validDetail, 'm1', { score: -9 });
  const sumIssues = validateHistoryDetail(unbalanced);
  assert.ok(sumIssues.includes('ledger mismatch for member m1'));
  assert.ok(sumIssues.includes('final score sum is not zero'));
});

test('事件顺序：事件必须按 eventId 十进制升序，而非字符串字典序', () => {
  assert.deepEqual(
    validDetail.events.map((event) => event.eventId),
    ['1', '2', '3', '4', '5', '9', '10'],
  );

  // 字符串字典序会把 "10" 排在 "2" 前，按十进制规则属于乱序。
  const lexicographic = [...validDetail.events].sort((a, b) =>
    a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0,
  );
  assert.deepEqual(
    lexicographic.map((event) => event.eventId),
    ['1', '10', '2', '3', '4', '5', '9'],
  );
  const lexIssues = validateHistoryDetail({ ...validDetail, events: lexicographic });
  assert.ok(lexIssues.includes('events are not sorted by eventId'));

  const reversedIssues = validateHistoryDetail({
    ...validDetail,
    events: [...validDetail.events].reverse(),
  });
  assert.ok(reversedIssues.includes('events are not sorted by eventId'));
});

test('计数校验：eventCount 与 participantCount 必须与明细一致', () => {
  assert.deepEqual(
    validateHistoryDetail({ ...validDetail, eventCount: validDetail.events.length + 1 }),
    ['eventCount mismatch'],
  );
  assert.deepEqual(
    validateHistoryDetail({ ...validDetail, participantCount: validDetail.participantCount + 1 }),
    ['participantCount mismatch'],
  );

  // 台板作为普通用户计入 participantCount；虚拟成员不计入；离桌的真实用户成员仍计入。
  assert.equal(validDetail.participantCount, 5);
  assert.deepEqual(
    validDetail.members
      .filter((member) => member.isParticipant)
      .map((member) => member.memberId),
    ['m1', 'm2', 'm3', 'm4', 'm5'],
  );
});

test('重复事件：同一 eventId 不得出现两次', () => {
  const firstEvent = validDetail.events[0]!;
  const duplicated: HistoryDetail = {
    ...validDetail,
    events: [firstEvent, firstEvent, ...validDetail.events.slice(1)],
    eventCount: validDetail.eventCount + 1,
  };
  const issues = validateHistoryDetail(duplicated);
  assert.ok(issues.includes('duplicate event 1'));
  assert.ok(!issues.includes('events are not sorted by eventId'));
  assert.ok(!issues.includes('eventCount mismatch'));
});

test('重复退款：同一 give 事件只能被退一次', () => {
  const secondRefundOfE1 = refundEvent(
    '11',
    '1',
    'm2',
    'm1',
    20,
    'u-admin',
    'op-refund-duplicate',
    '2026-01-02T11:07:00.000Z',
  );
  const duplicated: HistoryDetail = {
    ...validDetail,
    events: [...validDetail.events, secondRefundOfE1],
    eventCount: validDetail.eventCount + 1,
  };
  const issues = validateHistoryDetail(duplicated);
  assert.ok(issues.includes('duplicate refund for 1'));
  assert.ok(!issues.some((issue) => issue.includes('refund amount mismatch')));
  assert.ok(!issues.some((issue) => issue.includes('refund direction mismatch')));
  assert.ok(!issues.includes('events are not sorted by eventId'));
});

test('退款金额与方向：必须与原 give 事件金额相同且 from/to 互换', () => {
  const wrongAmount = expectIssue(
    withEvent(validDetail, '3', { amount: 15 }),
    'refund amount mismatch 1',
  );
  assert.ok(!wrongAmount.some((issue) => issue.includes('refund direction mismatch')));

  const wrongDirection = expectIssue(
    withEvent(validDetail, '3', { fromMemberId: 'm1', toMemberId: 'm2' }),
    'refund direction mismatch 1',
  );
  assert.ok(!wrongDirection.includes('refund amount mismatch 1'));

  const wrongTargetMember = expectIssue(
    withEvent(validDetail, '3', { toMemberId: 'm4' }),
    'refund direction mismatch 1',
  );
  assert.ok(!wrongTargetMember.includes('refund amount mismatch 1'));
});

test('退款目标：必须存在且必须指向 give 事件', () => {
  const missingTarget = expectIssue(
    withEvent(validDetail, '3', { refundOf: '99' }),
    'refund target missing 99',
  );
  assert.ok(!missingTarget.some((issue) => issue.includes('not give')));

  // 事件 "10" 本身是 refund，不能再作为退款目标。
  const nonGiveTarget = expectIssue(
    withEvent(validDetail, '3', { refundOf: '10' }),
    'refund target is not give 10',
  );
  assert.ok(!nonGiveTarget.includes('refund target missing 10'));
});

test('成员排序：按 joinedAt 升序，相同时间按 memberId 升序，离桌成员保留原序', () => {
  assert.deepEqual(
    validDetail.members.map((member) => member.memberId),
    ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
  );

  const m2 = validDetail.members.find((member) => member.memberId === 'm2');
  const m3 = validDetail.members.find((member) => member.memberId === 'm3');
  assert.ok(m2 && m3);
  assert.equal(m2.joinedAt, m3.joinedAt);
  assert.equal(m3.state, 'left');
  assert.equal(m3.isActive, false);
  assert.equal(m3.isParticipant, true);
  assert.equal(m3.leftAt, '2026-01-02T11:30:00.000Z');

  // joinedAt 乱序。
  const joinedAtOutOfOrder = validateHistoryDetail(
    reorderMembers(validDetail, ['m4', 'm1', 'm2', 'm3', 'm5', 'm6']),
  );
  assert.ok(joinedAtOutOfOrder.includes('members are not sorted by joinedAt and memberId'));

  // joinedAt 相同但 memberId 顺序颠倒。
  const memberIdTieOutOfOrder = validateHistoryDetail(
    reorderMembers(validDetail, ['m1', 'm3', 'm2', 'm4', 'm5', 'm6']),
  );
  assert.ok(memberIdTieOutOfOrder.includes('members are not sorted by joinedAt and memberId'));
});

test('成员派生标志必须与 kind/state/userId 一致', () => {
  expectIssue(
    withMember(validDetail, 'm1', { isOnlooker: true }),
    'member.isOnlooker does not match kind',
  );
  expectIssue(
    withMember(validDetail, 'm1', { isVirtual: true }),
    'member.isVirtual does not match kind',
  );
  expectIssue(
    withMember(validDetail, 'm1', { isTaiBan: true }),
    'member.isTaiBan does not match userId',
  );
  expectIssue(
    withMember(validDetail, 'm3', { isActive: true }),
    'member.isActive does not match state',
  );
  expectIssue(
    withMember(validDetail, 'm6', { isParticipant: true }),
    'member.isParticipant does not match kind/user',
  );
  expectIssue(
    withMember(validDetail, 'm5', { isParticipant: false }),
    'member.isParticipant does not match kind/user',
  );
  expectIssue(
    withMember(validDetail, 'm6', { userId: 'u9' }),
    'special member must not have userId',
  );
  expectIssue(
    withMember(validDetail, 'm1', { userId: null }),
    'real member must have userId',
  );
  expectIssue(
    withMember(validDetail, 'm1', { leftAt: '2026-01-02T11:00:00.000Z' }),
    'member leftAt does not match state',
  );
  expectIssue(
    withMember(validDetail, 'm3', { leftAt: null }),
    'member leftAt does not match state',
  );
});

test('成员与事件字段校验：kind/state/布尔标志/时间/金额与成员引用', () => {
  expectIssue(
    withMember(validDetail, 'm1', { kind: 'host' as MemberDto['kind'] }),
    'member.kind invalid',
  );
  expectIssue(
    withMember(validDetail, 'm1', { state: 'gone' as MemberDto['state'] }),
    'member.state invalid',
  );
  expectIssue(
    withMember(validDetail, 'm1', { isMaster: 'yes' as unknown as boolean }),
    'member.isMaster must be boolean',
  );
  expectIssue(
    withMember(validDetail, 'm2', { isAdmin: 1 as unknown as boolean }),
    'member.isAdmin must be boolean',
  );
  expectIssue(
    withMember(validDetail, 'm1', { joinedAt: '2026-01-02 10:00:01' }),
    'member.joinedAt must be ISO timestamp',
  );

  expectIssue(
    withEvent(validDetail, '1', { fromMemberId: 'm1', toMemberId: 'm1' }),
    'event from and to member must differ',
  );
  expectIssue(withEvent(validDetail, '1', { amount: 0 }), 'event.amount must be positive integer');
  expectIssue(
    withEvent(validDetail, '1', { refundOf: '2' }),
    'event refund state does not match kind',
  );
  expectIssue(
    withEvent(validDetail, '3', { refundOf: null }),
    'event refund state does not match kind',
  );
  expectIssue(withEvent(validDetail, '1', { actorUserId: '' }), 'event.actorUserId invalid');
  expectIssue(withEvent(validDetail, '1', { opId: '' }), 'event.opId invalid');
  expectIssue(
    withEvent(validDetail, '1', { createdAt: '2026-01-02T11:00:01Z' }),
    'event.createdAt invalid',
  );
  expectIssue(
    withEvent(validDetail, '1', { toMemberId: 'missing' }),
    'missing to member missing',
  );
});

test('buildHistoryDetail 与 assertHistoryDetail 在写入前拒绝非法账本', () => {
  assert.equal(assertHistoryDetail(validDetail), validDetail);

  assert.throws(
    () =>
      buildHistoryDetail({
        ...historyInput,
        events: historyInput.events.map((event) =>
          event.eventId === '3' ? { ...event, refundOf: '99' } : event,
        ),
      }),
    (error: unknown) =>
      error instanceof Error &&
      error.name === 'HistoryIntegrityError' &&
      error.message.includes('refund target missing 99'),
  );

  const brokenLedger = withMember(validDetail, 'm1', { score: -9 });
  assert.throws(
    () => assertHistoryDetail(brokenLedger),
    (error: unknown) =>
      error instanceof Error &&
      error.name === 'HistoryIntegrityError' &&
      error.message.startsWith('history integrity check failed: ledger mismatch for member m1'),
  );
});
