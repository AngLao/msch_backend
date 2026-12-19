import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import type pg from 'pg';
import { assertTestDatabaseUrl, databaseNameOfUrl } from '../src/db-safety.js';
import { TAIBAN_USER_ID } from '../src/ids.js';
import type { LiveStartResult } from '../src/services/live-query.js';
import type {
  AdminHistoryListResult,
  HistoryDetail,
  HistorySyncResult,
  LiveActionResult,
  LiveEndResult,
  LiveJoinResult,
  LiveMyRoomsResult,
  LiveRoomsResult,
  LiveScoreResult,
} from '../src/types.js';
import { TcpFrameClient } from './tcp-client.js';

type DbModule = typeof import('../src/db.js');
type LiveQuery = typeof import('../src/services/live-query.js');
type LiveScore = typeof import('../src/services/live-score.js');
type LiveEnd = typeof import('../src/services/live-end.js');
type LiveManage = typeof import('../src/services/live-manage.js');
type LiveCore = typeof import('../src/services/live-core.js');
type HistoryService = typeof import('../src/services/history.js');
type AdminHistory = typeof import('../src/services/admin-history.js');
type Outbox = typeof import('../src/services/outbox.js');
type HistoryDomain = typeof import('../src/domain/history.js');
type RealtimeModule = typeof import('../src/realtime/tcp.js');
type ErrorsModule = typeof import('../src/errors.js');
type VoiceService = typeof import('../src/services/voice.js');

const DEFAULT_TEST_DATABASE_URL = 'postgresql://moshang@127.0.0.1:55432/moshang_test';
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? DEFAULT_TEST_DATABASE_URL;

// 必须在导入 config/db 之前完成测试库保护和环境准备；库名不以 _test 结尾时直接拒绝启动。
assertTestDatabaseUrl(TEST_DATABASE_URL);
const STATIC_DIR = mkdtempSync(join(tmpdir(), 'moshang-integration-'));
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'integration-test-secret-that-is-long-enough';
process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.WX_MOCK = '1';
process.env.TTS_ENABLED = '1';
process.env.TTS_MOCK = '1';
process.env.TTS_VOICE_VERSION = 'edge-test';
process.env.PUBLIC_BASE_URL = 'http://127.0.0.1:3100';
process.env.STATIC_DIR = STATIC_DIR;

const SCHEMA_SQL = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');

let pool: pg.Pool;
let dbModule: DbModule;
let liveQuery: LiveQuery;
let liveScore: LiveScore;
let liveEnd: LiveEnd;
let liveManage: LiveManage;
let liveCore: LiveCore;
let historyService: HistoryService;
let adminHistory: AdminHistory;
let outbox: Outbox;
let historyDomain: HistoryDomain;
let realtimeModule: RealtimeModule;
let errors: ErrorsModule;
let voiceService: VoiceService;

interface CompletedGameInfo {
  gameId: string;
  completionSeq: string;
  endedAt: string;
  revision: string;
}

interface UserInfo {
  _id: string;
  nickname: string;
  avatarUrl: string | null;
  role: 'user' | 'admin' | 'boss';
}

interface RpcReply<T = unknown> {
  code: number;
  msg: string;
  data: T;
  encoding?: string;
}

// 单基线结构每次 DROP SCHEMA 后直接执行 db/schema.sql，不执行任何迁移链。
async function resetDatabase(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS desk CASCADE');
    await client.query(SCHEMA_SQL);
  } finally {
    client.release();
  }
}

async function insertUser(
  id: string,
  role: 'user' | 'admin' | 'boss' = 'user',
  nickname = `玩家${id}`,
  createdAt?: string,
): Promise<void> {
  if (createdAt === undefined) {
    await pool.query(
      `INSERT INTO desk.users (id, openid, nickname, role)
       VALUES ($1, $2, $3, $4)`,
      [id, `mock:${id}`, nickname, role],
    );
    return;
  }
  await pool.query(
    `INSERT INTO desk.users (id, openid, nickname, role, created_at)
     VALUES ($1, $2, $3, $4, $5::timestamptz)`,
    [id, `mock:${id}`, nickname, role, createdAt],
  );
}

async function setupUsers(): Promise<void> {
  await insertUser('admin', 'admin', '管理员');
  await insertUser('u1', 'user', '阿茶');
  await insertUser('u2', 'user', '茶友乙');
  await insertUser('u3', 'user', '旁观者');
}

async function joinAs(userId: string, gameId: string): Promise<string> {
  const joined = await liveQuery.joinGame(userId, { gameId });
  return joined.memberId;
}

async function startAndJoin(roomNo: number, userIds: string[]): Promise<string> {
  const started = await liveQuery.startRoom('admin', roomNo);
  for (const userId of userIds) {
    await liveQuery.joinGame(userId, { gameId: started.gameId });
  }
  return started.gameId;
}

async function memberIdOf(
  gameId: string,
  userId: string,
  state: 'active' | 'left' | 'kicked' = 'active',
): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `SELECT id FROM desk.session_members
     WHERE session_id = $1 AND user_id = $2 AND state = $3
     ORDER BY joined_at DESC, id DESC
     LIMIT 1`,
    [gameId, userId, state],
  );
  const id = res.rows[0]?.id;
  assert.ok(id, `member row not found: user=${userId} state=${state} session=${gameId}`);
  return id;
}

async function taibanMemberId(gameId: string): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `SELECT id FROM desk.session_members
     WHERE session_id = $1 AND user_id = $2 AND kind = 'player' AND state = 'active'
     ORDER BY joined_at DESC, id DESC
     LIMIT 1`,
    [gameId, TAIBAN_USER_ID],
  );
  const id = res.rows[0]?.id;
  assert.ok(id, `active taiban member not found in session ${gameId}`);
  return id;
}

async function createCompletedGame(
  roomNo: number,
  participants: string[],
  score = 10,
): Promise<CompletedGameInfo> {
  const gameId = await startAndJoin(roomNo, participants);
  if (participants.length >= 2) {
    const sender = participants[0];
    const receiver = participants[1];
    assert.ok(sender && receiver, 'at least two participants are required for a setup score');
    const receiverMemberId = await memberIdOf(gameId, receiver);
    await liveScore.giveScore(sender, {
      gameId,
      receiverMemberId,
      score,
      opId: `setup-${gameId}`,
    });
  }
  const ended = await liveEnd.endGame('admin', gameId);
  const completionSeq = ended.completionSeq;
  if (!completionSeq) throw new Error('history completion sequence missing');
  return { gameId, completionSeq, endedAt: ended.endedAt, revision: ended.revision };
}

/**
 * 管理历史固定场景（created_at 显式写入整毫秒值，保证用户目录游标分页确定性）：
 * - 场次 1（大房）：admin、u1（离桌后重入两次成员行）、u2；3 条事件；u1 合计 45 分。
 * - 场次 2（小房）：u1、u2、u3（无事件被踢）；1 条事件；u3 以 kicked 成员行计入参与者。
 */
async function setupAdminHistoryScenario(): Promise<{
  game1: CompletedGameInfo;
  game2: CompletedGameInfo;
}> {
  await insertUser('admin', 'admin', '管理员', '2026-01-01T00:00:00.000Z');
  await insertUser('u1', 'user', '阿茶', '2026-01-01T00:00:01.000Z');
  await insertUser('u2', 'user', '茶友乙', '2026-01-01T00:00:02.000Z');
  await insertUser('u3', 'user', '旁观者', '2026-01-01T00:00:03.000Z');
  await insertUser('outsider', 'user', '局外', '2026-01-01T00:00:04.000Z');

  const room1 = await liveQuery.startRoom('admin', 1);
  await joinAs('admin', room1.gameId);
  const u1Old = await joinAs('u1', room1.gameId);
  const u2M1 = await joinAs('u2', room1.gameId);
  await liveScore.giveScore('admin', {
    gameId: room1.gameId,
    receiverMemberId: u1Old,
    score: 20,
    opId: 'ah-g1-1',
  });
  await liveScore.giveScore('u1', {
    gameId: room1.gameId,
    receiverMemberId: u2M1,
    score: 5,
    opId: 'ah-g1-2',
  });
  // 模拟离桌后重入：旧行保留 state='left' 与分数，新行重新计分。
  await pool.query(
    `UPDATE desk.session_members SET state = 'left', left_at = now()
     WHERE id = $1 AND session_id = $2`,
    [u1Old, room1.gameId],
  );
  const u1New = await joinAs('u1', room1.gameId);
  await liveScore.giveScore('admin', {
    gameId: room1.gameId,
    receiverMemberId: u1New,
    score: 30,
    opId: 'ah-g1-3',
  });
  await delay(10);
  const end1 = await liveEnd.endGame('admin', room1.gameId);
  const seq1 = end1.completionSeq;
  if (!seq1) throw new Error('game1 completionSeq missing');

  const room2 = await liveQuery.startRoom('admin', 2);
  await joinAs('u1', room2.gameId);
  const u2M2 = await joinAs('u2', room2.gameId);
  const u3M2 = await joinAs('u3', room2.gameId);
  await liveManage.kickMembers('admin', room2.gameId, [u3M2]);
  await liveScore.giveScore('u1', {
    gameId: room2.gameId,
    receiverMemberId: u2M2,
    score: 10,
    opId: 'ah-g2-1',
  });
  await delay(10);
  const end2 = await liveEnd.endGame('admin', room2.gameId);
  const seq2 = end2.completionSeq;
  if (!seq2) throw new Error('game2 completionSeq missing');

  return {
    game1: {
      gameId: room1.gameId,
      completionSeq: seq1,
      endedAt: end1.endedAt,
      revision: end1.revision,
    },
    game2: {
      gameId: room2.gameId,
      completionSeq: seq2,
      endedAt: end2.endedAt,
      revision: end2.revision,
    },
  };
}

async function memberScores(
  gameId: string,
): Promise<Array<{ id: string; userId: string | null; kind: string; state: string; score: number }>> {
  const res = await pool.query<{
    id: string;
    user_id: string | null;
    kind: string;
    state: string;
    total_score: string;
  }>(
    `SELECT m.id, m.user_id, m.kind, m.state,
            COALESCE((
              SELECT sum(CASE WHEN e.to_member_id = m.id THEN e.amount ELSE -e.amount END)
              FROM desk.score_events e
              WHERE e.session_id = m.session_id
                AND (e.to_member_id = m.id OR e.from_member_id = m.id)
            ), 0)::text AS total_score
     FROM desk.session_members m
     WHERE m.session_id = $1
     ORDER BY m.joined_at ASC, m.id ASC`,
    [gameId],
  );
  return res.rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    state: row.state,
    score: Number(row.total_score),
  }));
}

function scoreOf(
  scores: ReadonlyArray<{ memberId: string; score: number }>,
  memberId: string,
): number | undefined {
  return scores.find((entry) => entry.memberId === memberId)?.score;
}

function assertBizError(error: unknown, code: number, messagePart?: string): boolean {
  assert.ok(error instanceof errors.BizError, `expected BizError, got ${String(error)}`);
  assert.equal(error.code, code);
  if (messagePart !== undefined) {
    assert.ok(
      error.message.includes(messagePart),
      `expected message to include "${messagePart}", got "${error.message}"`,
    );
  }
  return true;
}

function assertPgError(error: unknown, code: string, constraint?: string): boolean {
  assert.ok(error instanceof Error, `expected Error, got ${String(error)}`);
  const candidate = error as { code?: string; constraint?: string };
  assert.equal(candidate.code, code);
  if (constraint !== undefined) assert.equal(candidate.constraint, constraint);
  return true;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolveFn: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolveFn = resolve;
  });
  return {
    promise,
    resolve: () => resolveFn?.(),
  };
}

interface TcpHarness {
  realtime: ReturnType<RealtimeModule['createRealtimeServer']>;
  rpc: <T = unknown>(
    client: TcpFrameClient,
    path: string,
    data?: Record<string, unknown>,
  ) => Promise<RpcReply<T>>;
  openClient: (token?: string) => Promise<TcpFrameClient>;
  close: () => Promise<void>;
}

async function createTcpHarness(): Promise<TcpHarness> {
  const realtime = realtimeModule.createRealtimeServer();
  const address = await realtime.listen(0);
  assert.equal(address.family, 'IPv6');
  const host = '::1';
  const port = address.port;
  const clients: TcpFrameClient[] = [];
  let requestSeq = 0;

  const rpc: TcpHarness['rpc'] = async <T = unknown>(
    client: TcpFrameClient,
    path: string,
    data: Record<string, unknown> = {},
  ): Promise<RpcReply<T>> => {
    requestSeq += 1;
    const id = `rpc-${requestSeq}`;
    client.send({ type: 'req', protocolVersion: 5, id, path, data });
    const frame = await client.next((item) => item.type === 'res' && item.id === id);
    assert.equal(frame.protocolVersion, 5);
    assert.equal(frame.id, id);
    assert.equal(typeof frame.serverTime, 'string');
    return frame as unknown as RpcReply<T>;
  };

  const openClient = async (token?: string): Promise<TcpFrameClient> => {
    const client = new TcpFrameClient(host, port);
    clients.push(client);
    await client.open();
    if (token) {
      client.send({ type: 'auth', protocolVersion: 5, token });
      const authOk = await client.next((frame) => frame.type === 'authOk');
      assert.equal(authOk.protocolVersion, 5);
      assert.equal(typeof authOk.serverTime, 'string');
    }
    return client;
  };

  return {
    realtime,
    rpc,
    openClient,
    close: async () => {
      for (const client of clients) client.close();
      await realtime.close();
    },
  };
}

before(async () => {
  dbModule = await import('../src/db.js');
  pool = dbModule.pool;
  liveQuery = await import('../src/services/live-query.js');
  liveScore = await import('../src/services/live-score.js');
  liveEnd = await import('../src/services/live-end.js');
  liveManage = await import('../src/services/live-manage.js');
  liveCore = await import('../src/services/live-core.js');
  historyService = await import('../src/services/history.js');
  adminHistory = await import('../src/services/admin-history.js');
  outbox = await import('../src/services/outbox.js');
  historyDomain = await import('../src/domain/history.js');
  realtimeModule = await import('../src/realtime/tcp.js');
  errors = await import('../src/errors.js');
  voiceService = await import('../src/services/voice.js');
});

beforeEach(async () => {
  await resetDatabase();
});

after(async () => {
  await voiceService?.waitForVoiceJobs().catch(() => undefined);
  await pool.end();
  rmSync(STATIC_DIR, { recursive: true, force: true });
});

test('启动保护：assertTestDatabaseUrl 只接受 _test 结尾的测试库名', () => {
  assert.equal(assertTestDatabaseUrl(TEST_DATABASE_URL), databaseNameOfUrl(TEST_DATABASE_URL));
  assert.throws(
    () => assertTestDatabaseUrl('postgresql://moshang@127.0.0.1:55432/moshang'),
    /_test/,
  );
  assert.throws(
    () => assertTestDatabaseUrl('postgresql://moshang@127.0.0.1:55432/moshang_test_extra'),
    /_test/,
  );
});

test('schema 基线：新表与触发器齐全，旧 live_*/history_* 表与旧字段不存在，房间初始化 1/2/3', async () => {
  await setupUsers();

  const tableRes = await pool.query<{ relname: string }>(
    `SELECT c.relname
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'desk' AND c.relkind IN ('r', 'p', 'v', 'm')
     ORDER BY c.relname`,
  );
  const tables = tableRes.rows.map((row) => row.relname);
  assert.deepEqual(tables, [
    'admin_audit_log',
    'outbox_messages',
    'rooms',
    'schema_meta',
    'score_events',
    'session_feed_events',
    'session_members',
    'session_stream_state',
    'session_visibility',
    'sessions',
    'user_voice_clips',
    'users',
    'voice_score_clips',
  ]);
  assert.equal(tables.some((name) => name.startsWith('live_') || name.startsWith('history_')), false);
  for (const legacy of [
    'live_games',
    'live_members',
    'live_records',
    'history_games',
    'history_members',
    'history_records',
    'history_feed_events',
    'history_visibility',
    'history_stream_state',
    'desks',
    'desk_members',
    'score_records',
    'hidden_desks',
  ]) {
    assert.equal(tables.includes(legacy), false, `legacy table ${legacy} must not exist`);
  }

  const triggerRes = await pool.query<{ table_name: string; trigger_name: string }>(
    `SELECT c.relname AS table_name, t.tgname AS trigger_name
     FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'desk' AND NOT t.tgisinternal`,
  );
  const triggersByTable = new Map<string, string[]>();
  for (const row of triggerRes.rows) {
    const list = triggersByTable.get(row.table_name) ?? [];
    list.push(row.trigger_name);
    triggersByTable.set(row.table_name, list);
  }
  assert.deepEqual(triggersByTable.get('sessions')?.sort(), [
    'sessions_guard_mutation',
    'sessions_truncate_immutable',
  ]);
  assert.deepEqual(triggersByTable.get('session_members')?.sort(), [
    'session_members_guard_mutation',
    'session_members_truncate_immutable',
  ]);
  assert.deepEqual(triggersByTable.get('score_events')?.sort(), [
    'score_events_immutable',
    'score_events_insert_guard',
    'score_events_truncate_immutable',
  ]);
  assert.deepEqual(triggersByTable.get('session_feed_events')?.sort(), [
    'session_feed_events_assign_seq',
    'session_feed_events_immutable',
    'session_feed_events_truncate_immutable',
  ]);

  async function columnsOf(table: string): Promise<string[]> {
    const res = await pool.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'desk' AND table_name = $1
       ORDER BY ordinal_position`,
      [table],
    );
    return res.rows.map((row) => row.column_name);
  }

  const userColumns = await columnsOf('users');
  assert.deepEqual(userColumns, [
    'id',
    'openid',
    'nickname',
    'avatar_url',
    'role',
    'deleted_at',
    'created_at',
    'updated_at',
  ]);
  for (const removed of ['province', 'city', 'is_disable_recover']) {
    assert.equal(userColumns.includes(removed), false, `users.${removed} must be removed`);
  }
  assert.deepEqual(await columnsOf('rooms'), ['room_no', 'label', 'enabled', 'created_at']);
  assert.deepEqual(await columnsOf('sessions'), [
    'id',
    'room_no',
    'status',
    'name',
    'master_id',
    'revision',
    'completion_seq',
    'started_at',
    'ended_at',
  ]);
  assert.deepEqual(await columnsOf('session_members'), [
    'id',
    'session_id',
    'user_id',
    'kind',
    'state',
    'name',
    'avatar_url',
    'color',
    'joined_at',
    'left_at',
  ]);
  const memberColumns = await columnsOf('session_members');
  for (const removed of ['total_score', 'sbs', 'sas', 'rbs', 'ras', 'is_refunded']) {
    assert.equal(memberColumns.includes(removed), false, `session_members.${removed} must be removed`);
  }
  assert.deepEqual(await columnsOf('score_events'), [
    'id',
    'session_id',
    'kind',
    'from_member_id',
    'to_member_id',
    'amount',
    'refund_of',
    'actor_user_id',
    'op_id',
    'created_at',
  ]);
  const outboxColumns = await columnsOf('outbox_messages');
  assert.equal(outboxColumns.includes('session_id'), true);
  assert.equal(outboxColumns.includes('game_id'), false);
  const memberNullability = await pool.query<{ column_name: string; is_nullable: string }>(
    `SELECT column_name, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'desk' AND table_name = 'session_members'
       AND column_name IN ('id', 'user_id')`,
  );
  assert.deepEqual(
    Object.fromEntries(memberNullability.rows.map((row) => [row.column_name, row.is_nullable])),
    { id: 'NO', user_id: 'YES' },
  );

  const rooms = await pool.query<{ room_no: number; label: string; enabled: boolean }>(
    'SELECT room_no, label, enabled FROM desk.rooms ORDER BY room_no',
  );
  assert.deepEqual(rooms.rows, [
    { room_no: 1, label: '大房', enabled: true },
    { room_no: 2, label: '小房', enabled: true },
    { room_no: 3, label: '四楼', enabled: true },
  ]);

  // 同一房间只允许一个进行中 session：服务层与部分唯一索引双重保证。
  const started = await liveQuery.startRoom('admin', 1);
  await assert.rejects(
    pool.query(
      `INSERT INTO desk.sessions (id, room_no, status, name, master_id)
       VALUES ('dup-active-session', 1, 1, '重复场次', 'admin')`,
    ),
    (error: unknown) => assertPgError(error, '23505', 'uq_sessions_active_room'),
  );
  await assert.rejects(
    liveQuery.startRoom('admin', 1),
    (error: unknown) => assertBizError(error, 201, '尚未结束'),
  );
  const secondRoom = await liveQuery.startRoom('admin', 2);
  assert.notEqual(secondRoom.gameId, started.gameId);
});

test('房间来自 desk.rooms：可新增启用房间开局，停用/不存在/重复开局被拒绝，getRooms 按启用房间返回', async () => {
  await setupUsers();
  await pool.query(
    `INSERT INTO desk.rooms (room_no, label, enabled)
     VALUES (7, '阁楼', true), (8, '储藏室', false)`,
  );

  const started = await liveQuery.startRoom('admin', 7);
  assert.equal(started.roomNo, 7);
  assert.equal(started.revision, '1');
  assert.ok(started.gameId);
  const sessionRow = await pool.query<{ room_no: number; status: number; name: string }>(
    'SELECT room_no, status, name FROM desk.sessions WHERE id = $1',
    [started.gameId],
  );
  assert.deepEqual(sessionRow.rows[0], { room_no: 7, status: 1, name: '阁楼' });

  // 扫码按 roomNo 加入时解析该房间当前进行中的场次。
  const joinedByRoom = await liveQuery.joinGame('u1', { roomNo: 7 });
  assert.equal(joinedByRoom.gameId, started.gameId);
  assert.equal(joinedByRoom.roomNo, 7);
  assert.equal(joinedByRoom.status, 1);
  assert.ok(joinedByRoom.memberId);

  const secondRoom = await liveQuery.startRoom('admin', 2);
  await assert.rejects(
    liveQuery.joinGame('u2', { gameId: secondRoom.gameId, roomNo: 7 }),
    (error: unknown) => assertBizError(error, 201, '房间信息已变化'),
  );
  const joinedSecond = await liveQuery.joinGame('u2', { roomNo: 2 });
  assert.equal(joinedSecond.gameId, secondRoom.gameId);
  assert.equal(joinedSecond.roomNo, 2);

  await assert.rejects(
    liveQuery.startRoom('admin', 8),
    (error: unknown) => assertBizError(error, 201, '房间已停用'),
  );
  await assert.rejects(
    liveQuery.startRoom('admin', 99),
    (error: unknown) => assertBizError(error, 201, '房间不存在'),
  );
  await assert.rejects(
    liveQuery.joinGame('u1', { roomNo: 99 }),
    (error: unknown) => assertBizError(error, 205, '房间不存在或未启用'),
  );
  await assert.rejects(
    liveQuery.joinGame('u2', { roomNo: 3 }),
    (error: unknown) => assertBizError(error, 205, '尚未开始或已结束'),
  );
  await assert.rejects(
    liveQuery.joinGame('u2', { roomNo: 0 }),
    (error: unknown) => assertBizError(error, 201, '房间编号无效'),
  );

  const rooms = await liveQuery.getRooms('admin');
  assert.deepEqual(
    rooms.rooms.map((room) => room.roomNo),
    [1, 2, 3, 7],
  );
  assert.equal(rooms.rooms.find((room) => room.roomNo === 7)?.label, '阁楼');
  assert.equal(rooms.rooms.find((room) => room.roomNo === 1)?.active, null);
  const active7 = rooms.rooms.find((room) => room.roomNo === 7)?.active;
  assert.ok(active7);
  assert.equal(active7.gameId, started.gameId);
  assert.equal(active7.roomNo, 7);
  assert.equal(active7.gameName, '阁楼');
  assert.equal(active7.memberCount, 2);
  assert.equal(active7.eventCount, 0);
  assert.equal(active7.revision, joinedByRoom.revision);
  assert.deepEqual(
    active7.members.map((member) => member.userId).sort(),
    ['u1', TAIBAN_USER_ID].sort(),
  );
  assert.deepEqual(active7.members.map((member) => member.kind), ['player', 'player']);
  assert.equal(active7.members.find((member) => member.userId === 'u1')?.score, 0);

  const active2 = rooms.rooms.find((room) => room.roomNo === 2)?.active;
  assert.ok(active2);
  assert.equal(active2.gameId, secondRoom.gameId);
  assert.deepEqual(
    active2.members.map((member) => member.userId).sort(),
    ['u2', TAIBAN_USER_ID].sort(),
  );
});

test('成员与权限：join 返回 memberId，活动成员复用，普通用户被拒绝，管理员角色每次从数据库读取', async () => {
  await setupUsers();
  await insertUser('admin2', 'admin', '管理员二号');

  await assert.rejects(
    liveQuery.joinGame('ghost', { gameId: 'missing-game' }),
    (error: unknown) => assertBizError(error, 203, '请先完成注册'),
  );
  await assert.rejects(
    liveQuery.getMyRooms('ghost'),
    (error: unknown) => assertBizError(error, 203),
  );

  const started = await liveQuery.startRoom('admin', 1);
  assert.equal(started.roomNo, 1);
  assert.equal(started.revision, '1');
  const adminJoin = await liveQuery.joinGame('admin', { gameId: started.gameId });
  assert.deepEqual(
    {
      gameId: adminJoin.gameId,
      roomNo: adminJoin.roomNo,
      status: adminJoin.status,
      revision: adminJoin.revision,
    },
    { gameId: started.gameId, roomNo: 1, status: 1, revision: '2' },
  );
  assert.ok(adminJoin.memberId);
  assert.notEqual(adminJoin.memberId, 'admin');

  const u1Join = await liveQuery.joinGame('u1', { gameId: started.gameId });
  assert.equal(u1Join.revision, '3');
  assert.ok(u1Join.memberId);
  assert.notEqual(u1Join.memberId, 'u1');
  assert.notEqual(u1Join.memberId, adminJoin.memberId);

  // 已是活动成员时复用原 memberId，不新增成员行、不递增 revision。
  const u1Again = await liveQuery.joinGame('u1', { gameId: started.gameId });
  assert.equal(u1Again.memberId, u1Join.memberId);
  assert.equal(u1Again.revision, '3');
  const memberCount = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM desk.session_members WHERE session_id = $1',
    [started.gameId],
  );
  assert.equal(memberCount.rows[0]?.count, '3');

  const taibanM = await taibanMemberId(started.gameId);
  assert.notEqual(taibanM, adminJoin.memberId);
  assert.notEqual(taibanM, u1Join.memberId);

  const snap = await liveQuery.getSnapshot('u1', started.gameId);
  assert.equal(snap.gameId, started.gameId);
  assert.equal(snap.roomNo, 1);
  assert.equal(snap.status, 1);
  assert.equal(snap.gameName, '大房');
  assert.equal(snap.masterId, 'admin');
  assert.equal(snap.revision, '3');
  assert.equal(snap.viewerRole, 'user');
  assert.equal(snap.isActiveMember, true);
  assert.equal(snap.members.length, 3);
  assert.deepEqual(snap.adminIds, ['admin']);
  assert.equal(snap.eventCount, 0);
  assert.equal(snap.taiBanHadEvent, false);
  assert.deepEqual(snap.events, []);
  assert.equal(snap.isShowRevokeBtn, false);

  const taiban = snap.members.find((member) => member.isTaiBan);
  assert.ok(taiban);
  assert.equal(taiban.memberId, taibanM);
  assert.equal(taiban.kind, 'player');
  assert.equal(taiban.userId, TAIBAN_USER_ID);
  assert.equal(taiban.isParticipant, true);
  assert.equal(taiban.isActive, true);
  // 普通用户视角不返回可踢列表；管理员视角才由服务端计算。
  assert.deepEqual(snap.canBeKickOutMemberIds, []);
  const adminSnap = await liveQuery.getSnapshot('admin', started.gameId);
  assert.deepEqual(
    [...adminSnap.canBeKickOutMemberIds].sort(),
    [taibanM, u1Join.memberId].sort(),
  );

  const adminMember = snap.members.find((member) => member.userId === 'admin');
  assert.ok(adminMember);
  assert.equal(adminMember.memberId, adminJoin.memberId);
  assert.equal(adminMember.isMaster, true);
  assert.equal(adminMember.isAdmin, true);
  assert.equal(adminMember.isParticipant, true);

  const u1Member = snap.members.find((member) => member.userId === 'u1');
  assert.ok(u1Member);
  assert.equal(u1Member.memberId, u1Join.memberId);
  assert.equal(u1Member.isMaster, false);
  assert.equal(u1Member.isAdmin, false);
  assert.equal(u1Member.score, 0);
  assert.equal(u1Member.isParticipant, true);

  // 管理员可查看任意场次；非成员普通用户不可查看进行中的场次。
  const admin2Snap = await liveQuery.getSnapshot('admin2', started.gameId);
  assert.equal(admin2Snap.viewerRole, 'admin');
  assert.equal(admin2Snap.isActiveMember, false);
  await assert.rejects(
    liveQuery.getSnapshot('u3', started.gameId),
    (error: unknown) => assertBizError(error, 205),
  );
  await assert.rejects(
    liveQuery.getSnapshot('ghost', started.gameId),
    (error: unknown) => assertBizError(error, 203),
  );

  assert.deepEqual(
    (await liveQuery.getMyRooms('u1')).rooms.map((room) => room.gameId),
    [started.gameId],
  );
  assert.deepEqual((await liveQuery.getMyRooms('admin2')).rooms, []);

  // 普通用户执行管理操作一律拒绝。
  const forbiddenAdminOps: Array<[string, () => Promise<unknown>]> = [
    ['startRoom', () => liveQuery.startRoom('u1', 2)],
    ['getRooms', () => liveQuery.getRooms('u1')],
    ['getInviteCode', () => liveQuery.getInviteCode('u1', 1)],
    [
      'refundScore',
      () => liveScore.refundScore('u1', { gameId: started.gameId, eventId: '1', opId: 'no-perm' }),
    ],
    ['endGame', () => liveEnd.endGame('u1', started.gameId)],
    ['renameGame', () => liveManage.renameGame('u1', started.gameId, '无权改名')],
    ['shiftMaster', () => liveManage.shiftMaster('u1', started.gameId, 'u1')],
    ['setOnlookers', () => liveManage.setOnlookers('u1', started.gameId, [], [])],
    ['kickMembers', () => liveManage.kickMembers('u1', started.gameId, [u1Join.memberId])],
    ['addTaiBan', () => liveManage.addTaiBan('u1', started.gameId)],
    ['closeTaiBan', () => liveManage.closeTaiBan('u1', started.gameId)],
  ];
  for (const [name, op] of forbiddenAdminOps) {
    await assert.rejects(
      op(),
      (error: unknown) => assertBizError(error, 201, '仅管理员'),
      `${name} should be rejected for normal user`,
    );
  }

  // 角色在数据库中被撤销后，下一次请求立刻生效；token 内的旧角色不被信任。
  await pool.query(`UPDATE desk.users SET role = 'user' WHERE id = 'admin'`);
  await assert.rejects(
    liveQuery.startRoom('admin', 2),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  await assert.rejects(
    liveManage.renameGame('admin', started.gameId, '无权改名'),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  await assert.rejects(
    liveEnd.endGame('admin', started.gameId),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  await assert.rejects(
    liveScore.refundScore('admin', { gameId: started.gameId, eventId: '1', opId: 'revoked-refund' }),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  const afterRevoke = await liveQuery.getSnapshot('u1', started.gameId);
  assert.deepEqual(afterRevoke.adminIds, []);
  assert.equal(afterRevoke.members.find((member) => member.userId === 'admin')?.isAdmin, false);
  assert.equal(afterRevoke.members.find((member) => member.userId === 'admin')?.isMaster, true);
  const admin2AfterRevoke = await liveQuery.getSnapshot('admin2', started.gameId);
  assert.equal(admin2AfterRevoke.canBeKickOutMemberIds.includes(adminJoin.memberId), true);
});

test('老板角色拥有管理员全部权限并出现在 adminIds/isAdmin', async () => {
  await setupUsers();
  await insertUser('boss', 'boss', '老板');

  const started = await liveQuery.startRoom('boss', 1);
  const bossM = await joinAs('boss', started.gameId);
  const u1M = await joinAs('u1', started.gameId);
  const snap = await liveQuery.getSnapshot('boss', started.gameId);
  assert.equal(snap.viewerRole, 'boss');
  assert.deepEqual(snap.adminIds, ['boss']);
  assert.equal(snap.members.find((member) => member.memberId === bossM)?.isAdmin, true);
  assert.equal(snap.members.find((member) => member.memberId === u1M)?.isAdmin, false);

  const give = await liveScore.giveScore('boss', {
    gameId: started.gameId,
    receiverMemberId: u1M,
    score: 5,
    opId: 'boss-give',
  });
  assert.equal(give.isShowRevokeBtn, true);
  const refund = await liveScore.refundScore('boss', {
    gameId: started.gameId,
    eventId: give.event.eventId,
    opId: 'boss-refund',
  });
  assert.equal(refund.event.kind, 'refund');
  assert.equal(refund.isShowRevokeBtn, false);

  const ended = await liveEnd.endGame('boss', started.gameId);
  assert.equal(ended.alreadyEnded, false);
  assert.ok(ended.completionSeq);
  const adminList = await adminHistory.adminListHistory('boss', {});
  assert.equal(adminList.items.some((item) => item.gameId === started.gameId), true);
  await assert.rejects(
    adminHistory.adminListHistory('u1', {}),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
});

test('注销仅打标签、房间内禁止注销、复注册新 ID 且看不到旧历史', async () => {
  await setupUsers();
  const userService = await import('../src/services/user.js');
  await insertUser('u4', 'user', '注销茶友');
  await pool.query("UPDATE desk.users SET avatar_url = 'http://example.test/old.png' WHERE id = 'u4'");

  const activeRoom = await liveQuery.startRoom('admin', 1);
  await joinAs('u4', activeRoom.gameId);
  await assert.rejects(
    userService.logOff('u4'),
    (error: unknown) => assertBizError(error, 201, '正在房间内'),
  );
  const whileInRoom = await pool.query<{ deleted_at: Date | null }>(
    'SELECT deleted_at FROM desk.users WHERE id = $1',
    ['u4'],
  );
  assert.equal(whileInRoom.rows[0]?.deleted_at, null);
  await liveEnd.endGame('admin', activeRoom.gameId);

  const completed = await createCompletedGame(1, ['admin', 'u4', 'u2'], 10);
  await userService.logOff('u4');
  const oldRow = await pool.query<{
    id: string;
    openid: string;
    nickname: string;
    avatar_url: string | null;
    deleted_at: Date | null;
  }>(
    'SELECT id, openid, nickname, avatar_url, deleted_at FROM desk.users WHERE id = $1',
    ['u4'],
  );
  assert.equal(oldRow.rows[0]?.openid, 'mock:u4');
  assert.equal(oldRow.rows[0]?.nickname, '注销茶友');
  assert.equal(oldRow.rows[0]?.avatar_url, 'http://example.test/old.png');
  assert.notEqual(oldRow.rows[0]?.deleted_at, null);

  await assert.rejects(
    historyService.getHistoryGame('u4', completed.gameId),
    (error: unknown) => assertBizError(error, 203),
  );
  const oldDetail = await historyService.getHistoryGame('admin', completed.gameId);
  const oldMember = oldDetail.members.find((member) => member.userId === 'u4');
  assert.ok(oldMember);
  assert.equal(oldMember.name, '注销茶友');

  await userService.register({ nickname: '重注册茶友', code: 'u4' });
  const activeRows = await pool.query<{
    id: string;
    nickname: string;
    avatar_url: string | null;
    role: string;
  }>(
    "SELECT id, nickname, avatar_url, role FROM desk.users WHERE openid = 'mock:u4' AND deleted_at IS NULL",
  );
  assert.equal(activeRows.rowCount, 1);
  const newUser = activeRows.rows[0];
  assert.ok(newUser);
  assert.notEqual(newUser.id, 'u4');
  assert.equal(newUser.nickname, '重注册茶友');
  assert.equal(newUser.avatar_url, null);
  assert.equal(newUser.role, 'user');

  await assert.rejects(
    historyService.getHistoryGame(newUser.id, completed.gameId),
    (error: unknown) => assertBizError(error, 205),
  );
  const newSync = await historyService.syncHistory(newUser.id, { cursor: '0' });
  assert.deepEqual(newSync.events, []);

  const adminDetail = await adminHistory.adminGetHistoryGame('admin', completed.gameId);
  assert.equal(adminDetail.members.find((member) => member.userId === 'u4')?.name, '注销茶友');
  const byOldUser = await adminHistory.adminListHistory('admin', { userId: 'u4' });
  assert.equal(byOldUser.items.some((item) => item.gameId === completed.gameId), true);
});

test('被踢用户不可重入；离桌重入生成新 memberId，旧行与旧分保留，净分按全成员行求和', async () => {
  await setupUsers();
  const started = await liveQuery.startRoom('admin', 1);
  const gameId = started.gameId;
  const adminM = await joinAs('admin', gameId);
  const u1Old = await joinAs('u1', gameId);
  const u2M = await joinAs('u2', gameId);

  // 被踢：无事件、非管理员、活动真实成员才可被踢；使用 memberId。
  const beforeKick = await liveQuery.getSnapshot('admin', gameId);
  assert.equal(beforeKick.canBeKickOutMemberIds.includes(u2M), true);
  assert.equal(beforeKick.canBeKickOutMemberIds.includes(u1Old), true);
  assert.equal(beforeKick.canBeKickOutMemberIds.includes(adminM), false);
  const kicked = await liveManage.kickMembers('admin', gameId, [u2M]);
  assert.equal(kicked.gameId, gameId);
  const u2Row = await pool.query<{ state: string; left_at: Date | null }>(
    'SELECT state, left_at FROM desk.session_members WHERE id = $1',
    [u2M],
  );
  assert.equal(u2Row.rows[0]?.state, 'kicked');
  assert.notEqual(u2Row.rows[0]?.left_at, null);
  await assert.rejects(
    liveQuery.joinGame('u2', { gameId }),
    (error: unknown) => assertBizError(error, 205, '你已被移出该对局'),
  );
  await assert.rejects(
    liveScore.giveScore('u2', {
      gameId,
      receiverMemberId: u1Old,
      score: 1,
      opId: 'kicked-give',
    }),
    (error: unknown) => assertBizError(error, 205, '你已不在该对局中'),
  );

  // u1 在离桌前先获得分数。
  await liveScore.giveScore('admin', {
    gameId,
    receiverMemberId: u1Old,
    score: 12,
    opId: 'u1-old-score',
  });
  const revisionBeforeLeave = await pool.query<{ revision: string }>(
    'SELECT revision FROM desk.sessions WHERE id = $1',
    [gameId],
  );
  // 模拟离桌：旧行转 left 并保留旧分。
  const leftUpdate = await pool.query(
    `UPDATE desk.session_members SET state = 'left', left_at = now()
     WHERE id = $1 AND session_id = $2`,
    [u1Old, gameId],
  );
  assert.equal(leftUpdate.rowCount, 1);

  const rejoined = await liveQuery.joinGame('u1', { gameId });
  assert.notEqual(rejoined.memberId, u1Old);
  assert.equal(
    rejoined.revision,
    (BigInt(revisionBeforeLeave.rows[0]?.revision ?? '0') + 1n).toString(),
  );
  const u1New = rejoined.memberId;

  // 旧行仍在数据库中且保留旧分；新行重新计分。
  const rowsAfterRejoin = await memberScores(gameId);
  assert.equal(rowsAfterRejoin.length, 5); // taiban + admin + u1(old) + u2(kicked) + u1(new)
  const oldDbRow = rowsAfterRejoin.find((row) => row.id === u1Old);
  const newDbRow = rowsAfterRejoin.find((row) => row.id === u1New);
  assert.ok(oldDbRow && newDbRow);
  assert.equal(oldDbRow.userId, 'u1');
  assert.equal(oldDbRow.state, 'left');
  assert.equal(oldDbRow.score, 12);
  assert.equal(newDbRow.userId, 'u1');
  assert.equal(newDbRow.state, 'active');
  assert.equal(newDbRow.score, 0);
  assert.equal(rowsAfterRejoin.find((row) => row.id === u2M)?.state, 'kicked');

  // 进行中的快照只包含活动成员：离桌/被踢的历史行不在活动快照里，但旧行与旧分仍保留在账本中。
  const snapAfterRejoin = await liveQuery.getSnapshot('admin', gameId);
  assert.equal(snapAfterRejoin.members.length, 3);
  assert.equal(snapAfterRejoin.members.some((member) => member.memberId === u1Old), false);
  assert.equal(snapAfterRejoin.members.some((member) => member.memberId === u2M), false);
  const newRow = snapAfterRejoin.members.find((member) => member.memberId === u1New);
  assert.ok(newRow);
  assert.equal(newRow.state, 'active');
  assert.equal(newRow.isActive, true);
  assert.equal(newRow.isParticipant, true);
  assert.equal(newRow.score, 0);
  assert.equal(newRow.leftAt, null);
  assert.deepEqual(
    [...snapAfterRejoin.canBeKickOutMemberIds].sort(),
    [await taibanMemberId(gameId), u1New].sort(),
  );

  // 旧成员行已不在座，不能再作为收分人。
  await assert.rejects(
    liveScore.giveScore('admin', {
      gameId,
      receiverMemberId: u1Old,
      score: 3,
      opId: 'give-to-left',
    }),
    (error: unknown) => assertBizError(error, 201, '收分人不在本桌'),
  );

  // 新成员行独立计分，旧行分数保持不变。
  const giveNew = await liveScore.giveScore('admin', {
    gameId,
    receiverMemberId: u1New,
    score: 7,
    opId: 'u1-new-score',
  });
  assert.equal(scoreOf(giveNew.scores, u1Old), undefined); // 离桌行不在活动成员分数快照内
  assert.equal(scoreOf(giveNew.scores, u1New), 7);
  assert.equal(scoreOf(giveNew.scores, adminM), -19);
  assert.equal(scoreOf(giveNew.scores, u2M), undefined); // 被踢成员不在活动成员快照内

  const ledgerRows = await memberScores(gameId);
  assert.equal(
    ledgerRows.reduce((sum, row) => sum + row.score, 0),
    0,
    'all member rows (including left/kicked) must net to zero',
  );
  assert.equal(ledgerRows.find((row) => row.id === u1Old)?.score, 12);
  assert.equal(ledgerRows.find((row) => row.id === u1New)?.score, 7);
  assert.equal(ledgerRows.find((row) => row.id === adminM)?.score, -19);
  assert.equal(ledgerRows.find((row) => row.id === u2M)?.score, 0);

  // 结束后历史包含两条 u1 参与者成员行，userScore / myFinalScore 按所有成员行求和。
  const ended = await liveEnd.endGame('admin', gameId);
  assert.equal(ended.completionSeq, '1');
  const detail = await historyService.getHistoryGame('u1', gameId);
  assert.deepEqual(historyDomain.validateHistoryDetail(detail), []);
  assert.equal(detail.participantCount, 5); // admin + u1(old) + u1(new) + u2(kicked) + 台板
  assert.equal(detail.eventCount, 2);
  assert.equal(detail.members.length, 5); // 含台板
  assert.equal(detail.members.filter((member) => member.userId === 'u1').length, 2);
  const feed = await pool.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM desk.session_feed_events
     WHERE session_id = $1 AND user_id = 'u1' AND event_type = 'game_completed'`,
    [gameId],
  );
  assert.equal(feed.rowCount, 1);
  assert.equal(feed.rows[0]?.payload.myFinalScore, 19);
  assert.equal(feed.rows[0]?.payload.participantCount, 5);
  assert.equal(feed.rows[0]?.payload.eventCount, 2);
});

test('台板作为普通用户参与，旧常量不能操作，关闭保留成员与流水并允许重新开启', async () => {
  await setupUsers();
  const started = await liveQuery.startRoom('admin', 1);
  const gameId = started.gameId;
  const adminM = await joinAs('admin', gameId);
  const snap = await liveQuery.getSnapshot('admin', gameId);
  const taiban = snap.members.find((member) => member.isTaiBan);
  assert.ok(taiban);
  assert.equal(taiban.kind, 'player');
  assert.equal(taiban.userId, TAIBAN_USER_ID);
  assert.equal(taiban.isTaiBan, true);
  assert.equal(taiban.isVirtual, false);
  assert.equal(taiban.isParticipant, true);
  assert.equal(taiban.isActive, true);
  assert.equal(taiban.isMaster, false);
  assert.equal(taiban.isAdmin, false);
  assert.equal(taiban.memberId, await taibanMemberId(gameId));
  assert.notEqual(taiban.memberId, '888888888888888888888888');
  assert.equal(snap.adminIds.includes('admin'), true);
  assert.equal(snap.canBeKickOutMemberIds.includes(taiban.memberId), true);
  assert.equal(snap.canBeKickOutMemberIds.includes(adminM), false);

  const adminMember = snap.members.find((member) => member.userId === 'admin');
  assert.ok(adminMember);
  assert.notEqual(adminMember.memberId, 'admin');
  assert.equal(adminMember.isMaster, true);
  assert.equal(adminMember.isAdmin, true);

  // 旧固定台板 userId 常量不能作为 memberId 操作。
  await assert.rejects(
    liveScore.giveScore('admin', {
      gameId,
      receiverMemberId: '888888888888888888888888',
      score: 5,
      opId: 'old-constant-give',
    }),
    (error: unknown) => assertBizError(error, 201, '收分人不在本桌'),
  );
  await assert.rejects(
    liveManage.kickMembers('admin', gameId, ['888888888888888888888888']),
    (error: unknown) => assertBizError(error, 201, '不可踢出'),
  );
  await assert.rejects(
    liveManage.shiftMaster('admin', gameId, '888888888888888888888888'),
    (error: unknown) => assertBizError(error, 201, '在座成员'),
  );
  await assert.rejects(
    liveManage.setOnlookers('admin', gameId, ['888888888888888888888888'], []),
    (error: unknown) => assertBizError(error, 201, '成员不存在'),
  );

  // 用台板真实 memberId 给分：事件涉及 taiban 时 taiBanHadEvent 为 true。
  const give = await liveScore.giveScore('admin', {
    gameId,
    receiverMemberId: taiban.memberId,
    score: 10,
    opId: 'taiban-give',
  });
  assert.equal(give.cause, 'give');
  assert.equal(give.event.toMemberId, taiban.memberId);
  assert.equal(give.taiBanHadEvent, true);
  assert.equal(scoreOf(give.scores, taiban.memberId), 10);
  assert.equal(scoreOf(give.scores, adminM), -10);
  assert.equal(give.isShowRevokeBtn, true);

  // 关闭台板不再删除成员行，改为 state='left'；已有事件与分数完整保留。
  const closed = await liveManage.closeTaiBan('admin', gameId);
  assert.equal(closed.gameId, gameId);
  const snapAfterClose = await liveQuery.getSnapshot('admin', gameId);
  assert.equal(snapAfterClose.members.some((member) => member.memberId === taiban.memberId), false);
  const closedRow = await pool.query<{ state: string; user_id: string | null }>(
    'SELECT state, user_id FROM desk.session_members WHERE id = $1',
    [taiban.memberId],
  );
  assert.equal(closedRow.rows[0]?.state, 'left');
  assert.equal(closedRow.rows[0]?.user_id, TAIBAN_USER_ID);

  // 关闭后仍可退分：原事件与退分流水保留，taiBanHadEvent 仍为 true。
  const refund = await liveScore.refundScore('admin', {
    gameId,
    eventId: give.event.eventId,
    opId: 'taiban-refund',
  });
  assert.equal(refund.taiBanHadEvent, true);
  assert.equal(refund.isShowRevokeBtn, false);
  assert.equal(scoreOf(refund.scores, taiban.memberId), undefined);

  // 重新开启台板得到普通 player 新成员行，旧行与旧流水仍在。
  const added = await liveManage.addTaiBan('admin', gameId);
  assert.equal(added.gameId, gameId);
  const snapWith = await liveQuery.getSnapshot('admin', gameId);
  const secondTaiban = snapWith.members.find((member) => member.isTaiBan);
  assert.ok(secondTaiban);
  assert.equal(secondTaiban.kind, 'player');
  assert.equal(secondTaiban.userId, TAIBAN_USER_ID);
  assert.notEqual(secondTaiban.memberId, taiban.memberId);
  assert.notEqual(secondTaiban.memberId, '888888888888888888888888');
  await assert.rejects(
    liveManage.addTaiBan('admin', gameId),
    (error: unknown) => assertBizError(error, 201, '台板已开启'),
  );
});

test('getMyRooms 返回全部进行中房间快照，按房间编号升序并排除被踢、离桌与已结束', async () => {
  await setupUsers();
  await insertUser('outsider', 'user', '局外');

  assert.deepEqual((await liveQuery.getMyRooms('u1')).rooms, []);
  await assert.rejects(
    liveQuery.getMyRooms('missing-user'),
    (error: unknown) => assertBizError(error, 203),
  );

  const room3 = await liveQuery.startRoom('admin', 3);
  await joinAs('u1', room3.gameId);
  const room1 = await liveQuery.startRoom('admin', 1);
  await joinAs('admin', room1.gameId);
  await joinAs('u1', room1.gameId);
  const u2M1 = await joinAs('u2', room1.gameId);
  await liveManage.setOnlookers('admin', room1.gameId, [u2M1], []);

  const mine = await liveQuery.getMyRooms('u1');
  assert.deepEqual(
    mine.rooms.map((room) => ({ gameId: room.gameId, roomNo: room.roomNo })),
    [
      { gameId: room1.gameId, roomNo: 1 },
      { gameId: room3.gameId, roomNo: 3 },
    ],
  );
  assert.equal(mine.rooms[0]?.viewerRole, 'user');
  assert.equal(mine.rooms[0]?.isActiveMember, true);
  assert.equal(mine.rooms[0]?.status, 1);
  assert.equal(mine.rooms[0]?.members.find((member) => member.memberId === u2M1)?.isOnlooker, true);

  const onlookerRooms = await liveQuery.getMyRooms('u2');
  assert.deepEqual(
    onlookerRooms.rooms.map((room) => room.gameId),
    [room1.gameId],
  );
  assert.equal(
    onlookerRooms.rooms[0]?.members.find((member) => member.memberId === u2M1)?.isOnlooker,
    true,
  );

  const adminRooms = await liveQuery.getMyRooms('admin');
  assert.deepEqual(
    adminRooms.rooms.map((room) => room.gameId),
    [room1.gameId],
  );
  assert.equal(adminRooms.rooms[0]?.viewerRole, 'admin');

  assert.deepEqual((await liveQuery.getMyRooms('outsider')).rooms, []);

  // 被踢后不再出现在我的房间。
  await liveManage.kickMembers('admin', room1.gameId, [u2M1]);
  assert.deepEqual((await liveQuery.getMyRooms('u2')).rooms, []);

  // 离桌（state=left）后同样不再出现在我的房间。
  const u3M3 = await joinAs('u3', room3.gameId);
  assert.deepEqual(
    (await liveQuery.getMyRooms('u3')).rooms.map((room) => room.gameId),
    [room3.gameId],
  );
  await pool.query(
    `UPDATE desk.session_members SET state = 'left', left_at = now()
     WHERE id = $1 AND session_id = $2`,
    [u3M3, room3.gameId],
  );
  assert.deepEqual((await liveQuery.getMyRooms('u3')).rooms, []);

  // 已结束场次从我的房间移除；另一个仍进行中的场次保留。
  await liveEnd.endGame('admin', room3.gameId);
  assert.deepEqual(
    (await liveQuery.getMyRooms('u1')).rooms.map((room) => room.gameId),
    [room1.gameId],
  );
});

test('getSnapshot 在单一 REPEATABLE READ 事务内读取，不混用并发提交后的新版本', async () => {
  await setupUsers();
  const gameId = await startAndJoin(1, ['admin', 'u1']);
  const adminM = await memberIdOf(gameId, 'admin');
  const u1M = await memberIdOf(gameId, 'u1');
  const firstRead = deferred();
  const gate = deferred();
  const snapshotPromise = dbModule.withReadOnlySnapshot(async (client) => {
    const before = await liveCore.buildLiveSnapshot(client, gameId, 'admin');
    firstRead.resolve();
    await gate.promise;
    const after = await liveCore.buildLiveSnapshot(client, gameId, 'admin');
    return { before, after };
  });
  await firstRead.promise;
  await liveScore.giveScore('admin', {
    gameId,
    receiverMemberId: u1M,
    score: 10,
    opId: 'isolation-give',
  });
  gate.resolve();
  const { before, after } = await snapshotPromise;
  assert.equal(before.revision, '3');
  assert.equal(after.revision, '3');
  assert.equal(before.eventCount, 0);
  assert.equal(after.eventCount, 0);
  assert.equal(before.members.find((member) => member.memberId === adminM)?.score, 0);
  assert.equal(after.members.find((member) => member.memberId === adminM)?.score, 0);
  assert.equal(before.members.find((member) => member.memberId === u1M)?.score, 0);
  assert.equal(after.members.find((member) => member.memberId === u1M)?.score, 0);

  const current = await liveQuery.getSnapshot('admin', gameId);
  assert.equal(current.revision, '4');
  assert.equal(current.eventCount, 1);
  assert.equal(current.members.find((member) => member.memberId === adminM)?.score, -10);
  assert.equal(current.members.find((member) => member.memberId === u1M)?.score, 10);
});

test('给分：memberId 收分、opId 必填与幂等、参数冲突、不能给自己、旁观者限制', async () => {
  await setupUsers();
  const gameId = await startAndJoin(1, ['admin', 'u1', 'u2', 'u3']);
  const adminM = await memberIdOf(gameId, 'admin');
  const u1M = await memberIdOf(gameId, 'u1');
  const u2M = await memberIdOf(gameId, 'u2');
  const u3M = await memberIdOf(gameId, 'u3');

  assert.equal((await pool.query('SELECT revision FROM desk.sessions WHERE id = $1', [gameId])).rows[0]?.revision, '5');

  const first = await liveScore.giveScore('admin', {
    gameId,
    receiverMemberId: u1M,
    score: 10,
    opId: 'op-1',
  });
  assert.equal(first.duplicate, false);
  assert.equal(first.cause, 'give');
  assert.equal(first.gameId, gameId);
  assert.equal(first.revision, '6');
  assert.equal(first.eventCount, 1);
  assert.equal(first.taiBanHadEvent, false);
  assert.equal(first.isShowRevokeBtn, true);
  assert.equal(first.event.kind, 'give');
  assert.equal(first.event.fromMemberId, adminM);
  assert.equal(first.event.toMemberId, u1M);
  assert.equal(first.event.amount, 10);
  assert.equal(first.event.refundOf, null);
  assert.equal(first.event.actorUserId, 'admin');
  assert.equal(first.event.opId, 'op-1');
  assert.match(first.event.eventId, /^[1-9][0-9]*$/);
  assert.equal(scoreOf(first.scores, adminM), -10);
  assert.equal(scoreOf(first.scores, u1M), 10);
  assert.equal(scoreOf(first.scores, u2M), 0);
  assert.equal(scoreOf(first.scores, u3M), 0);
  assert.equal(scoreOf(first.scores, await taibanMemberId(gameId)), 0);

  // 重复 opId 且参数一致：返回原结果，duplicate=true，不新增事件、不推进 revision。
  const duplicate = await liveScore.giveScore('admin', {
    gameId,
    receiverMemberId: u1M,
    score: 10,
    opId: 'op-1',
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.revision, first.revision);
  assert.equal(duplicate.event.eventId, first.event.eventId);
  assert.equal(duplicate.eventCount, 1);
  assert.equal(scoreOf(duplicate.scores, u1M), 10);

  // 同一 opId 参数冲突必须拒绝，且不产生新事件。
  await assert.rejects(
    liveScore.giveScore('admin', { gameId, receiverMemberId: u2M, score: 10, opId: 'op-1' }),
    (error: unknown) => assertBizError(error, 201, '幂等键已被其他请求使用'),
  );
  await assert.rejects(
    liveScore.giveScore('admin', { gameId, receiverMemberId: u1M, score: 11, opId: 'op-1' }),
    (error: unknown) => assertBizError(error, 201, '幂等键已被其他请求使用'),
  );
  assert.equal(
    (await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM desk.score_events')).rows[0]
      ?.count,
    '1',
  );

  // opId 必填；分数范围 1-99 整数。
  await assert.rejects(
    liveScore.giveScore('admin', { gameId, receiverMemberId: u1M, score: 5, opId: '' }),
    (error: unknown) => assertBizError(error, 201, '缺少幂等键'),
  );
  await assert.rejects(
    liveScore.giveScore('admin', { gameId, receiverMemberId: u1M, score: 5, opId: '   ' }),
    (error: unknown) => assertBizError(error, 201, '缺少幂等键'),
  );
  for (const badScore of [0, 100, -1, 1.5]) {
    await assert.rejects(
      liveScore.giveScore('admin', {
        gameId,
        receiverMemberId: u1M,
        score: badScore,
        opId: `bad-score-${badScore}`,
      }),
      (error: unknown) => assertBizError(error, 201, '分数须为 1-99 的整数'),
    );
  }
  await assert.rejects(
    liveScore.giveScore('admin', { gameId, receiverMemberId: 'no-such-member', score: 5, opId: 'ghost' }),
    (error: unknown) => assertBizError(error, 201, '收分人不在本桌'),
  );

  // 幂等键作用域是 (session, actor, opId)：另一用户可使用相同 opId。
  const u1Give = await liveScore.giveScore('u1', {
    gameId,
    receiverMemberId: u2M,
    score: 5,
    opId: 'op-1',
  });
  assert.equal(u1Give.duplicate, false);
  assert.equal(u1Give.event.actorUserId, 'u1');
  assert.equal(u1Give.event.fromMemberId, u1M);
  assert.equal(u1Give.event.toMemberId, u2M);
  assert.equal(u1Give.isShowRevokeBtn, false); // 查看者 u1 不是管理员
  assert.equal(u1Give.eventCount, 2);
  assert.equal(scoreOf(u1Give.scores, u1M), 5);
  assert.equal(scoreOf(u1Give.scores, u2M), 5);

  // 不能给自己给分。
  await assert.rejects(
    liveScore.giveScore('u1', { gameId, receiverMemberId: u1M, score: 1, opId: 'self-give' }),
    (error: unknown) => assertBizError(error, 201, '不能给自己给分'),
  );

  // 旁观者：不能给分，也不能收分；恢复为 player 后恢复可计分。
  await liveManage.setOnlookers('admin', gameId, [u2M], []);
  await assert.rejects(
    liveScore.giveScore('u2', { gameId, receiverMemberId: u1M, score: 1, opId: 'onlooker-give' }),
    (error: unknown) => assertBizError(error, 201, '当前成员状态不能给分'),
  );
  await assert.rejects(
    liveScore.giveScore('admin', { gameId, receiverMemberId: u2M, score: 1, opId: 'onlooker-receive' }),
    (error: unknown) => assertBizError(error, 201, '旁观者不能收分'),
  );
  await liveManage.setOnlookers('admin', gameId, [], [u2M]);
  const afterRestore = await liveScore.giveScore('admin', {
    gameId,
    receiverMemberId: u2M,
    score: 3,
    opId: 'u2-restored',
  });
  assert.equal(afterRestore.eventCount, 3);
  assert.equal(scoreOf(afterRestore.scores, u2M), 8);

  // 账本直查与净分守恒。
  const events = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM desk.score_events WHERE session_id = $1',
    [gameId],
  );
  assert.equal(events.rows[0]?.count, '3');
  const rows = await memberScores(gameId);
  assert.equal(rows.reduce((sum, row) => sum + row.score, 0), 0);
  assert.equal(rows.find((row) => row.id === adminM)?.score, -13);
  assert.equal(rows.find((row) => row.id === u1M)?.score, 5);
  assert.equal(rows.find((row) => row.id === u2M)?.score, 8);
  assert.equal(rows.find((row) => row.id === u3M)?.score, 0);

  const adminSnap = await liveQuery.getSnapshot('admin', gameId);
  assert.equal(adminSnap.isShowRevokeBtn, true);
  assert.equal(adminSnap.eventCount, 3);
  const u1Snap = await liveQuery.getSnapshot('u1', gameId);
  assert.equal(u1Snap.isShowRevokeBtn, false);
});

test('退分：追加反向 refund 事件、原 give 不可变、二次退分幂等、净分守恒且账本可直查', async () => {
  await setupUsers();
  const gameId = await startAndJoin(1, ['admin', 'u1', 'u2']);
  const adminM = await memberIdOf(gameId, 'admin');
  const u1M = await memberIdOf(gameId, 'u1');
  const u2M = await memberIdOf(gameId, 'u2');

  const give = await liveScore.giveScore('admin', {
    gameId,
    receiverMemberId: u1M,
    score: 40,
    opId: 'give-1',
  });
  const give2 = await liveScore.giveScore('u1', {
    gameId,
    receiverMemberId: u2M,
    score: 10,
    opId: 'give-2',
  });
  assert.equal(give.eventCount, 1);
  assert.equal(give2.eventCount, 2);

  // 普通用户不能退分（即使他是原给分人或参与者）。
  await assert.rejects(
    liveScore.refundScore('u1', { gameId, eventId: give.event.eventId, opId: 'u1-refund' }),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );

  // 退分是反向 refund 事件：from/to 互换、金额相同、refundOf 指向原 give。
  const refund = await liveScore.refundScore('admin', {
    gameId,
    eventId: give.event.eventId,
    opId: 'refund-1',
  });
  assert.equal(refund.duplicate, false);
  assert.equal(refund.cause, 'refund');
  assert.equal(refund.revision, '7');
  assert.equal(refund.event.kind, 'refund');
  assert.equal(refund.event.fromMemberId, u1M);
  assert.equal(refund.event.toMemberId, adminM);
  assert.equal(refund.event.amount, 40);
  assert.equal(refund.event.refundOf, give.event.eventId);
  assert.equal(refund.event.actorUserId, 'admin');
  assert.equal(refund.event.opId, 'refund-1');
  assert.equal(refund.eventCount, 3);
  assert.equal(scoreOf(refund.scores, adminM), 0);
  // u1 收 40 后又给出 10，退掉 40 后净分为 -10；admin 归零，u2 仍持 10。
  assert.equal(scoreOf(refund.scores, u1M), -10);
  assert.equal(scoreOf(refund.scores, u2M), 10);
  assert.equal(refund.taiBanHadEvent, false);
  assert.equal(refund.isShowRevokeBtn, true); // 还有未退的 give-2

  // 原 give 行未被修改。
  const giveRow = await pool.query<{
    kind: string;
    amount: number;
    from_member_id: string;
    to_member_id: string;
    refund_of: string | null;
  }>(
    `SELECT kind, amount, from_member_id, to_member_id, refund_of
     FROM desk.score_events WHERE id = $1`,
    [give.event.eventId],
  );
  assert.deepEqual(giveRow.rows[0], {
    kind: 'give',
    amount: 40,
    from_member_id: adminM,
    to_member_id: u1M,
    refund_of: null,
  });

  // score_events 只追加：UPDATE / DELETE / TRUNCATE 一律被触发器拒绝。
  for (const sql of [
    'UPDATE desk.score_events SET amount = amount',
    'DELETE FROM desk.score_events',
    'TRUNCATE desk.score_events CASCADE',
  ]) {
    await assert.rejects(pool.query(sql), (error: unknown) => assertPgError(error, '55000'));
  }

  // 直接插入不反向的 refund 也被数据库触发器拒绝。
  await assert.rejects(
    pool.query(
      `INSERT INTO desk.score_events
         (session_id, kind, from_member_id, to_member_id, amount, refund_of, actor_user_id, op_id)
       VALUES ($1, 'refund', $2, $3, 10, $4, 'admin', 'bad-refund-direction')`,
      [gameId, adminM, u1M, give2.event.eventId],
    ),
    (error: unknown) => assertPgError(error, '55000'),
  );

  // 同一 give 二次退分（换 opId）不新增事件：返回已存在的 refund，duplicate=true。
  const revisionBeforeRepeat = await pool.query<{ revision: string }>(
    'SELECT revision FROM desk.sessions WHERE id = $1',
    [gameId],
  );
  const refundAgain = await liveScore.refundScore('admin', {
    gameId,
    eventId: give.event.eventId,
    opId: 'refund-2',
  });
  assert.equal(refundAgain.duplicate, true);
  assert.equal(refundAgain.event.eventId, refund.event.eventId);
  assert.equal(refundAgain.revision, revisionBeforeRepeat.rows[0]?.revision);
  assert.equal(refundAgain.cause, 'refund');
  assert.equal(refundAgain.eventCount, 3);
  assert.equal(refundAgain.isShowRevokeBtn, true);

  // 同一 opId 重放退分返回原结果。
  const refundReplay = await liveScore.refundScore('admin', {
    gameId,
    eventId: give.event.eventId,
    opId: 'refund-1',
  });
  assert.equal(refundReplay.duplicate, true);
  assert.equal(refundReplay.event.eventId, refund.event.eventId);
  assert.equal(refundReplay.eventCount, 3);

  // 幂等键用于不同 give 时参数冲突被拒绝。
  await assert.rejects(
    liveScore.refundScore('admin', { gameId, eventId: give2.event.eventId, opId: 'refund-1' }),
    (error: unknown) => assertBizError(error, 201, '幂等键已被其他请求使用'),
  );
  // 不能退 refund 事件，不存在的流水拒绝，opId 必填。
  await assert.rejects(
    liveScore.refundScore('admin', {
      gameId,
      eventId: refund.event.eventId,
      opId: 'refund-of-refund',
    }),
    (error: unknown) => assertBizError(error, 201, '只能退还给分事件'),
  );
  await assert.rejects(
    liveScore.refundScore('admin', { gameId, eventId: '999999', opId: 'refund-missing' }),
    (error: unknown) => assertBizError(error, 201, '流水不存在'),
  );
  await assert.rejects(
    liveScore.refundScore('admin', { gameId, eventId: give2.event.eventId, opId: '  ' }),
    (error: unknown) => assertBizError(error, 201, '缺少幂等键'),
  );
  await assert.rejects(
    liveScore.refundScore('admin', { gameId, eventId: 'not-a-number', opId: 'refund-bad-id' }),
    (error: unknown) => assertBizError(error, 201, '事件编号格式不正确'),
  );

  // 退掉第二个 give 后全部归零，isShowRevokeBtn=false。
  const refund2 = await liveScore.refundScore('admin', {
    gameId,
    eventId: give2.event.eventId,
    opId: 'refund-3',
  });
  assert.equal(refund2.duplicate, false);
  assert.equal(refund2.eventCount, 4);
  assert.equal(refund2.isShowRevokeBtn, false);
  assert.equal(refund2.event.fromMemberId, u2M);
  assert.equal(refund2.event.toMemberId, u1M);
  assert.equal(refund2.event.amount, 10);
  assert.equal(refund2.event.refundOf, give2.event.eventId);

  // 所有成员净分和为 0，且每个成员分数与事件账本直查一致。
  const rows = await memberScores(gameId);
  assert.equal(rows.reduce((sum, row) => sum + row.score, 0), 0);
  assert.equal(rows.length, 4); // admin + u1 + u2 + taiban
  for (const row of rows) {
    assert.equal(row.score, scoreOf(refund2.scores, row.id) ?? 0);
  }
  const eventRows = await pool.query<{ kind: string; count: string }>(
    `SELECT kind, count(*)::text AS count
     FROM desk.score_events WHERE session_id = $1 GROUP BY kind ORDER BY kind`,
    [gameId],
  );
  assert.deepEqual(eventRows.rows, [
    { kind: 'give', count: '2' },
    { kind: 'refund', count: '2' },
  ]);

  const snap = await liveQuery.getSnapshot('admin', gameId);
  assert.equal(snap.eventCount, 4);
  assert.equal(snap.isShowRevokeBtn, false);
  assert.equal(snap.taiBanHadEvent, false);
  assert.equal(snap.events.length, 4);
  assert.equal(snap.events.filter((event) => event.kind === 'give').length, 2);
  assert.equal(snap.events.filter((event) => event.kind === 'refund').length, 2);
  assert.deepEqual(
    snap.events.map((event) => event.eventId),
    [...snap.events.map((event) => event.eventId)].sort((left, right) => {
      return BigInt(left) < BigInt(right) ? -1 : 1;
    }),
  );
  for (const event of snap.events) {
    for (const legacyKey of ['recordId', 'senderId', 'receiverId']) {
      assert.equal(legacyKey in event, false);
    }
  }
});

test('结束对局：冻结 session、写个人 feed 与 outbox，不复制历史表，重复结束幂等', async () => {
  await setupUsers();
  const gameId = await startAndJoin(1, ['admin', 'u1', 'u2']);
  const adminM = await memberIdOf(gameId, 'admin');
  const u1M = await memberIdOf(gameId, 'u1');
  await memberIdOf(gameId, 'u2');

  const firstGive = await liveScore.giveScore('admin', {
    gameId,
    receiverMemberId: u1M,
    score: 40,
    opId: 'end-give-1',
  });
  await liveScore.refundScore('admin', {
    gameId,
    eventId: firstGive.event.eventId,
    opId: 'end-refund-1',
  });
  await liveScore.giveScore('admin', {
    gameId,
    receiverMemberId: u1M,
    score: 25,
    opId: 'end-give-2',
  });
  const revisionBeforeEnd = await pool.query<{ revision: string }>(
    'SELECT revision FROM desk.sessions WHERE id = $1',
    [gameId],
  );
  assert.equal(revisionBeforeEnd.rows[0]?.revision, '7');

  const ended = await liveEnd.endGame('admin', gameId);
  assert.equal(ended.alreadyEnded, false);
  assert.equal(ended.gameId, gameId);
  assert.equal(ended.completionSeq, '1');
  assert.equal(ended.revision, '8');
  assert.match(ended.endedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  const sessionRow = await pool.query<{
    status: number;
    revision: string;
    completion_seq: string;
    ended_at: Date;
    name: string;
  }>('SELECT status, revision, completion_seq, ended_at, name FROM desk.sessions WHERE id = $1', [
    gameId,
  ]);
  assert.equal(sessionRow.rows[0]?.status, 2);
  assert.equal(sessionRow.rows[0]?.revision, ended.revision);
  assert.equal(sessionRow.rows[0]?.completion_seq, '1');
  assert.equal(sessionRow.rows[0]?.name, '大房');
  assert.equal(sessionRow.rows[0]?.ended_at.toISOString(), ended.endedAt);

  // 不复制成员/事件：成员行仍只在 session_members，旧 history_*/live_* 表不存在。
  const memberCount = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM desk.session_members WHERE session_id = $1',
    [gameId],
  );
  assert.equal(memberCount.rows[0]?.count, '4');
  const legacy = await pool.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'desk'
       AND (c.relname LIKE 'history\\_%' OR c.relname LIKE 'live\\_%')`,
  );
  assert.equal(legacy.rows[0]?.count, '0');

  // 个人 feed 事件：每个参与者用户一条 game_completed，payload 字段符合合同。
  const feed = await pool.query<{
    user_id: string;
    event_type: string;
    session_id: string;
    schema_version: number;
    payload: Record<string, unknown>;
    dedupe_key: string;
    event_seq: string;
  }>(
    `SELECT user_id, event_type, session_id, schema_version, payload, dedupe_key, event_seq
     FROM desk.session_feed_events ORDER BY event_seq`,
  );
  assert.equal(feed.rowCount, 4);
  assert.deepEqual(
    feed.rows.map((row) => row.user_id).sort(),
    ['admin', 'u1', 'u2', TAIBAN_USER_ID].sort(),
  );
  const expectedScores: Record<string, number> = {
    admin: -25,
    u1: 25,
    u2: 0,
    [TAIBAN_USER_ID]: 0,
  };
  for (const row of feed.rows) {
    assert.equal(row.event_type, 'game_completed');
    assert.equal(row.schema_version, 2);
    assert.equal(row.session_id, gameId);
    assert.equal(row.dedupe_key, `game_completed:${gameId}:${row.user_id}`);
    assert.deepEqual(row.payload, {
      gameId,
      completionSeq: '1',
      roomNo: 1,
      gameName: '大房',
      endedAt: ended.endedAt,
      finalRevision: ended.revision,
      participantCount: 4,
      eventCount: 3,
      myFinalScore: expectedScores[row.user_id],
    });
    for (const legacyKey of ['contentHash', 'recordCount', 'records']) {
      assert.equal(legacyKey in row.payload, false);
    }
  }

  // Outbox：每个参与者一条 live.gameEnded，session_id 列与 v5 payload。
  const outboxRows = await pool.query<{
    topic: string;
    recipient_user_id: string;
    session_id: string;
    completion_seq: string;
    dedupe_key: string;
    payload: Record<string, unknown>;
  }>(
    `SELECT topic, recipient_user_id, session_id, completion_seq, dedupe_key, payload
     FROM desk.outbox_messages ORDER BY id`,
  );
  assert.equal(outboxRows.rowCount, 4);
  assert.deepEqual(
    outboxRows.rows.map((row) => row.recipient_user_id).sort(),
    ['admin', 'u1', 'u2', TAIBAN_USER_ID].sort(),
  );
  for (const row of outboxRows.rows) {
    assert.equal(row.topic, 'live.gameEnded');
    assert.equal(row.session_id, gameId);
    assert.equal(row.completion_seq, '1');
    assert.equal(row.dedupe_key, `game_ended:${gameId}:${row.recipient_user_id}`);
    assert.deepEqual(row.payload, {
      gameId,
      revision: ended.revision,
      completionSeq: '1',
      protocolVersion: 5,
    });
  }

  // 重复结束幂等：不再新增 feed/outbox/成员/事件。
  const again = await liveEnd.endGame('admin', gameId);
  assert.equal(again.alreadyEnded, true);
  assert.equal(again.gameId, gameId);
  assert.equal(again.completionSeq, '1');
  assert.equal(again.revision, ended.revision);
  assert.equal(again.endedAt, ended.endedAt);
  const counts = await pool.query<{ feed: string; outbox: string; events: string; members: string }>(
    `SELECT
       (SELECT count(*)::text FROM desk.session_feed_events) AS feed,
       (SELECT count(*)::text FROM desk.outbox_messages) AS outbox,
       (SELECT count(*)::text FROM desk.score_events) AS events,
       (SELECT count(*)::text FROM desk.session_members WHERE session_id = $1) AS members`,
    [gameId],
  );
  assert.deepEqual(counts.rows[0], { feed: '4', outbox: '4', events: '3', members: '4' });

  // 数据库唯一约束：重复 outbox / game_completed feed 均被拒绝，且失败插入不泄漏 eventSeq。
  await assert.rejects(
    pool.query(
      `INSERT INTO desk.outbox_messages
         (topic, recipient_user_id, session_id, completion_seq, dedupe_key, payload)
       VALUES ('live.gameEnded', 'u1', $1, '1', $2, '{}'::jsonb)`,
      [gameId, `game_ended:${gameId}:u1`],
    ),
    (error: unknown) => assertPgError(error, '23505'),
  );
  const headBefore = await pool.query<{ last_event_seq: string }>(
    'SELECT last_event_seq FROM desk.session_stream_state WHERE id = 1',
  );
  await assert.rejects(
    pool.query(
      `INSERT INTO desk.session_feed_events
         (user_id, event_type, session_id, schema_version, payload, dedupe_key)
       VALUES ('u1', 'game_completed', $1, 2, '{}'::jsonb, 'duplicate-game-completed')`,
      [gameId],
    ),
    (error: unknown) => assertPgError(error, '23505'),
  );
  const headAfter = await pool.query<{ last_event_seq: string }>(
    'SELECT last_event_seq FROM desk.session_stream_state WHERE id = 1',
  );
  assert.equal(headAfter.rows[0]?.last_event_seq, headBefore.rows[0]?.last_event_seq);

  // 结束同时使用两份数据源校验：历史直接读取同一份成员与事件。
  const detail = await historyService.getHistoryGame('u1', gameId);
  assert.deepEqual(historyDomain.validateHistoryDetail(detail), []);
  assert.equal(detail.finalRevision, ended.revision);
  assert.equal(detail.completionSeq, ended.completionSeq);
  assert.equal(detail.eventCount, 3);
  assert.equal(detail.participantCount, 4);
  assert.equal(detail.members.find((member) => member.memberId === adminM)?.score, -25);
  assert.equal(detail.members.find((member) => member.memberId === u1M)?.score, 25);
});

test('已结束 session 的成员/事件/更新/删除被触发器拒绝，结束后的业务写返回 205/201', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['admin', 'u1', 'u2'], 10);
  const adminM = await memberIdOf(game.gameId, 'admin');
  const u1M = await memberIdOf(game.gameId, 'u1');
  const giveEventId = (
    await pool.query<{ id: string }>(
      'SELECT id FROM desk.score_events WHERE session_id = $1 ORDER BY id LIMIT 1',
      [game.gameId],
    )
  ).rows[0]?.id;
  assert.ok(giveEventId);

  // 已结束 session 的 UPDATE / DELETE / TRUNCATE。
  await assert.rejects(
    pool.query('UPDATE desk.sessions SET name = name WHERE id = $1', [game.gameId]),
    (error: unknown) => assertPgError(error, '55000'),
  );
  await assert.rejects(
    pool.query('DELETE FROM desk.sessions WHERE id = $1', [game.gameId]),
    (error: unknown) => assertPgError(error, '55000'),
  );
  await assert.rejects(
    pool.query('TRUNCATE desk.sessions CASCADE'),
    (error: unknown) => assertPgError(error, '55000'),
  );

  // 已结束 session 的成员拒绝 INSERT / UPDATE / DELETE / TRUNCATE。
  await assert.rejects(
    pool.query(
      `INSERT INTO desk.session_members (id, session_id, user_id, kind, state, name)
       VALUES ('late-member', $1, 'u3', 'player', 'active', '迟到')`,
      [game.gameId],
    ),
    (error: unknown) => assertPgError(error, '55000'),
  );
  await assert.rejects(
    pool.query('UPDATE desk.session_members SET name = name WHERE session_id = $1', [game.gameId]),
    (error: unknown) => assertPgError(error, '55000'),
  );
  await assert.rejects(
    pool.query('DELETE FROM desk.session_members WHERE session_id = $1', [game.gameId]),
    (error: unknown) => assertPgError(error, '55000'),
  );
  await assert.rejects(
    pool.query('TRUNCATE desk.session_members CASCADE'),
    (error: unknown) => assertPgError(error, '55000'),
  );

  // 已结束 session 的事件拒绝 INSERT；事件表整体不可变。
  await assert.rejects(
    pool.query(
      `INSERT INTO desk.score_events
         (session_id, kind, from_member_id, to_member_id, amount, actor_user_id, op_id)
       VALUES ($1, 'give', $2, $3, 1, 'admin', 'late-give')`,
      [game.gameId, adminM, u1M],
    ),
    (error: unknown) => assertPgError(error, '55000'),
  );
  for (const sql of [
    'UPDATE desk.score_events SET amount = amount',
    'DELETE FROM desk.score_events',
    'TRUNCATE desk.score_events CASCADE',
  ]) {
    await assert.rejects(pool.query(sql), (error: unknown) => assertPgError(error, '55000'));
  }

  // session_feed_events 只追加，UPDATE / DELETE / TRUNCATE 被拒绝。
  await assert.rejects(
    pool.query('UPDATE desk.session_feed_events SET payload = payload'),
    (error: unknown) => assertPgError(error, '55000'),
  );
  await assert.rejects(
    pool.query('DELETE FROM desk.session_feed_events'),
    (error: unknown) => assertPgError(error, '55000'),
  );
  await assert.rejects(
    pool.query('TRUNCATE desk.session_feed_events CASCADE'),
    (error: unknown) => assertPgError(error, '55000'),
  );

  // session_visibility 与 session_stream_state 仍可更新；结束后仍可写可见性 feed 事件。
  const hidden = await historyService.setHistoryVisibility('u1', game.gameId, false);
  assert.equal(hidden.changed, true);
  const visUpdate = await pool.query(
    `UPDATE desk.session_visibility SET visible = true
     WHERE owner_user_id = 'u1' AND session_id = $1`,
    [game.gameId],
  );
  assert.equal(visUpdate.rowCount, 1);
  const streamUpdate = await pool.query(
    'UPDATE desk.session_stream_state SET last_completion_seq = last_completion_seq WHERE id = 1',
  );
  assert.equal(streamUpdate.rowCount, 1);

  // 结束后的业务写操作：管理员写操作因 session 已结束返回 205。
  await assert.rejects(
    liveScore.giveScore('admin', {
      gameId: game.gameId,
      receiverMemberId: u1M,
      score: 5,
      opId: 'after-end-give',
    }),
    (error: unknown) => assertBizError(error, 205, '已结束'),
  );
  await assert.rejects(
    liveScore.giveScore('u1', {
      gameId: game.gameId,
      receiverMemberId: adminM,
      score: 5,
      opId: 'after-end-give-user',
    }),
    (error: unknown) => assertBizError(error, 205, '已结束'),
  );
  await assert.rejects(
    liveScore.refundScore('admin', {
      gameId: game.gameId,
      eventId: giveEventId,
      opId: 'after-end-refund',
    }),
    (error: unknown) => assertBizError(error, 205, '已结束'),
  );
  await assert.rejects(
    liveScore.refundScore('u1', {
      gameId: game.gameId,
      eventId: giveEventId,
      opId: 'after-end-refund-user',
    }),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  await assert.rejects(
    liveQuery.joinGame('u3', { gameId: game.gameId }),
    (error: unknown) => assertBizError(error, 205, '已结束'),
  );
  await assert.rejects(
    liveManage.renameGame('admin', game.gameId, '新名字'),
    (error: unknown) => assertBizError(error, 205, '已结束'),
  );
  await assert.rejects(
    liveManage.shiftMaster('admin', game.gameId, 'u2'),
    (error: unknown) => assertBizError(error, 205, '已结束'),
  );
  await assert.rejects(
    liveManage.setOnlookers('admin', game.gameId, [], []),
    (error: unknown) => assertBizError(error, 205, '已结束'),
  );
  await assert.rejects(
    liveManage.kickMembers('admin', game.gameId, [u1M]),
    (error: unknown) => assertBizError(error, 205, '已结束'),
  );
  await assert.rejects(
    liveManage.addTaiBan('admin', game.gameId),
    (error: unknown) => assertBizError(error, 205, '已结束'),
  );
  await assert.rejects(
    liveManage.closeTaiBan('admin', game.gameId),
    (error: unknown) => assertBizError(error, 205, '已结束'),
  );
  const again = await liveEnd.endGame('admin', game.gameId);
  assert.equal(again.alreadyEnded, true);
  assert.equal(again.completionSeq, game.completionSeq);
  assert.equal(again.revision, game.revision);

  // 结束场次的读取规则：管理员/参与者可读快照，非参与者普通用户 205，isShowRevokeBtn=false。
  const adminSnap = await liveQuery.getSnapshot('admin', game.gameId);
  assert.equal(adminSnap.status, 2);
  assert.equal(adminSnap.isShowRevokeBtn, false);
  assert.equal(adminSnap.members.length, 4);
  const participantSnap = await liveQuery.getSnapshot('u1', game.gameId);
  assert.equal(participantSnap.status, 2);
  assert.equal(participantSnap.isActiveMember, true);
  await assert.rejects(
    liveQuery.getSnapshot('u3', game.gameId),
    (error: unknown) => assertBizError(error, 205),
  );
  const rooms = await liveQuery.getRooms('admin');
  assert.equal(rooms.rooms.find((room) => room.roomNo === 1)?.active, null);
  assert.deepEqual((await liveQuery.getMyRooms('u1')).rooms, []);
});

test('并发结束只产生一条 completionSeq 与一组 feed/outbox；结束与给分并发保持串行一致', async () => {
  await setupUsers();
  const firstGameId = await startAndJoin(1, ['admin', 'u1', 'u2']);
  const u1First = await memberIdOf(firstGameId, 'u1');
  await liveScore.giveScore('admin', {
    gameId: firstGameId,
    receiverMemberId: u1First,
    score: 10,
    opId: 'concurrent-setup',
  });
  const results = await Promise.all([
    liveEnd.endGame('admin', firstGameId),
    liveEnd.endGame('admin', firstGameId),
    liveEnd.endGame('admin', firstGameId),
  ]);
  assert.equal(results.filter((item) => !item.alreadyEnded).length, 1);
  assert.equal(results.filter((item) => item.alreadyEnded).length, 2);
  assert.deepEqual(new Set(results.map((item) => item.completionSeq)), new Set(['1']));
  const uniqueRevisions = new Set(results.map((item) => item.revision));
  assert.equal(uniqueRevisions.size, 1);
  const finalRevision = [...uniqueRevisions][0];
  assert.ok(finalRevision);
  const endCounts = await pool.query<{
    endedSessions: string;
    feed: string;
    outbox: string;
    events: string;
  }>(
    `SELECT
       (SELECT count(*)::text FROM desk.sessions WHERE status = 2) AS "endedSessions",
       (SELECT count(*)::text FROM desk.session_feed_events) AS feed,
       (SELECT count(*)::text FROM desk.outbox_messages) AS outbox,
       (SELECT count(*)::text FROM desk.score_events) AS events`,
  );
  assert.deepEqual(endCounts.rows[0], {
    endedSessions: '1',
    feed: '4',
    outbox: '4',
    events: '1',
  });
  const feedForFirst = await pool.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM desk.session_feed_events
     WHERE session_id = $1 AND user_id = 'u1' AND event_type = 'game_completed'`,
    [firstGameId],
  );
  assert.equal(feedForFirst.rows[0]?.payload.finalRevision, finalRevision);
  assert.equal(feedForFirst.rows[0]?.payload.eventCount, 1);

  // 结束与给分并发：两者都先锁 session 行，结果必须是“给分先成功，结束包含它”或“结束先成功，
  // 此时没有事件，session 被删除且给分返回 205”。
  const raceGameId = await startAndJoin(2, ['admin', 'u1']);
  const u1Race = await memberIdOf(raceGameId, 'u1');
  const [giveResult, endResult] = await Promise.allSettled([
    liveScore.giveScore('admin', {
      gameId: raceGameId,
      receiverMemberId: u1Race,
      score: 15,
      opId: 'race-op',
    }),
    liveEnd.endGame('admin', raceGameId),
  ]);
  assert.equal(endResult.status, 'fulfilled');
  if (endResult.status !== 'fulfilled') throw new Error('end result unavailable');
  const endedRace = endResult.value;
  assert.equal(endedRace.alreadyEnded, false);
  if (giveResult.status === 'fulfilled') {
    assert.ok(endedRace.completionSeq);
    const detail = await historyService.getHistoryGame('admin', raceGameId);
    assert.deepEqual(historyDomain.validateHistoryDetail(detail), []);
    assert.equal(detail.finalRevision, endedRace.revision);
    assert.equal(detail.completionSeq, endedRace.completionSeq);
    const raceFeed = await pool.query<{ user_id: string; payload: Record<string, unknown> }>(
      `SELECT user_id, payload FROM desk.session_feed_events
       WHERE session_id = $1 AND event_type = 'game_completed'`,
      [raceGameId],
    );
    assert.equal(raceFeed.rowCount, 3);
    assert.equal(giveResult.value.revision, (BigInt(endedRace.revision) - 1n).toString());
    assert.equal(detail.eventCount, 1);
    assert.equal(detail.members.find((member) => member.userId === 'admin')?.score, -15);
    assert.equal(detail.members.find((member) => member.userId === 'u1')?.score, 15);
    const u1Feed = raceFeed.rows.find((row) => row.user_id === 'u1');
    assert.equal(u1Feed?.payload.eventCount, 1);
    assert.equal(u1Feed?.payload.myFinalScore, 15);
    assert.equal(u1Feed?.payload.finalRevision, endedRace.revision);
    assert.equal(raceFeed.rows.find((row) => row.user_id === 'admin')?.payload.myFinalScore, -15);
    assert.equal(detail.members.reduce((sum, member) => sum + member.score, 0), 0);
    // 无论竞争结果如何，同一场次只结束一次、只生成一组 feed 与 outbox。
    const raceCounts = await pool.query<{ feed: string; outbox: string }>(
      `SELECT
         (SELECT count(*)::text FROM desk.session_feed_events WHERE session_id = $1) AS feed,
         (SELECT count(*)::text FROM desk.outbox_messages WHERE session_id = $1) AS outbox`,
      [raceGameId],
    );
    assert.deepEqual(raceCounts.rows[0], { feed: '3', outbox: '3' });
  } else {
    assert.equal(endedRace.completionSeq, null);
    assert.equal(giveResult.status, 'rejected');
    if (giveResult.status !== 'rejected') throw new Error('give result unavailable');
    assert.equal(giveResult.reason instanceof errors.BizError, true);
    assert.equal((giveResult.reason as InstanceType<typeof errors.BizError>).code, 205);
    assert.equal(
      (await pool.query('SELECT 1 FROM desk.sessions WHERE id = $1', [raceGameId])).rowCount,
      0,
    );
    const raceCounts = await pool.query<{ feed: string; outbox: string; events: string }>(
      `SELECT
         (SELECT count(*)::text FROM desk.session_feed_events WHERE session_id = $1) AS feed,
         (SELECT count(*)::text FROM desk.outbox_messages WHERE session_id = $1) AS outbox,
         (SELECT count(*)::text FROM desk.score_events WHERE session_id = $1) AS events`,
      [raceGameId],
    );
    assert.deepEqual(raceCounts.rows[0], { feed: '0', outbox: '0', events: '0' });
    await assert.rejects(
      historyService.getHistoryGame('admin', raceGameId),
      (error: unknown) => assertBizError(error, 205),
    );
  }
});

test('无真实用户成员或无事件的活动 session 结束删除并返回 completionSeq null；同时有真实用户与事件才保留历史', async () => {
  await setupUsers();
  const streamBefore = await pool.query<{ last_completion_seq: string; last_event_seq: string }>(
    'SELECT last_completion_seq, last_event_seq FROM desk.session_stream_state WHERE id = 1',
  );

  // 1) 既无真实用户成员也无事件：删除。
  const empty = await liveQuery.startRoom('admin', 1);
  const endedEmpty = await liveEnd.endGame('admin', empty.gameId);
  assert.equal(endedEmpty.alreadyEnded, false);
  assert.equal(endedEmpty.completionSeq, null);
  assert.equal(endedEmpty.gameId, empty.gameId);
  assert.equal(endedEmpty.revision, '2');
  assert.match(endedEmpty.endedAt, /^\d{4}-\d{2}-\d{2}T/);

  assert.equal(
    (await pool.query('SELECT 1 FROM desk.sessions WHERE id = $1', [empty.gameId])).rowCount,
    0,
  );
  assert.equal(
    (
      await pool.query('SELECT 1 FROM desk.session_members WHERE session_id = $1', [empty.gameId])
    ).rowCount,
    0,
  );
  const afterEmpty = await pool.query<{
    sessions: string;
    members: string;
    events: string;
    feed: string;
    outbox: string;
  }>(
    `SELECT
       (SELECT count(*)::text FROM desk.sessions) AS sessions,
       (SELECT count(*)::text FROM desk.session_members) AS members,
       (SELECT count(*)::text FROM desk.score_events) AS events,
       (SELECT count(*)::text FROM desk.session_feed_events) AS feed,
       (SELECT count(*)::text FROM desk.outbox_messages) AS outbox`,
  );
  assert.deepEqual(afterEmpty.rows[0], {
    sessions: '0',
    members: '0',
    events: '0',
    feed: '0',
    outbox: '0',
  });
  const streamAfter = await pool.query<{ last_completion_seq: string; last_event_seq: string }>(
    'SELECT last_completion_seq, last_event_seq FROM desk.session_stream_state WHERE id = 1',
  );
  assert.deepEqual(streamAfter.rows[0], streamBefore.rows[0]);
  await assert.rejects(
    liveScore.giveScore('admin', {
      gameId: empty.gameId,
      receiverMemberId: 'whatever',
      score: 5,
      opId: 'deleted-game',
    }),
    (error: unknown) => assertBizError(error, 205),
  );
  await assert.rejects(
    liveQuery.getSnapshot('admin', empty.gameId),
    (error: unknown) => assertBizError(error, 205),
  );

  // 2) 有真实用户成员但没有事件：同样删除，不生成历史。
  const noEventRoom = await liveQuery.startRoom('admin', 1);
  assert.notEqual(noEventRoom.gameId, empty.gameId);
  await joinAs('admin', noEventRoom.gameId);
  const endedNoEvents = await liveEnd.endGame('admin', noEventRoom.gameId);
  assert.equal(endedNoEvents.alreadyEnded, false);
  assert.equal(endedNoEvents.completionSeq, null);
  assert.equal(endedNoEvents.gameId, noEventRoom.gameId);
  assert.match(endedNoEvents.endedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(
    (await pool.query('SELECT 1 FROM desk.sessions WHERE id = $1', [noEventRoom.gameId])).rowCount,
    0,
  );
  assert.equal(
    (
      await pool.query('SELECT 1 FROM desk.session_members WHERE session_id = $1', [
        noEventRoom.gameId,
      ])
    ).rowCount,
    0,
  );
  const afterNoEvents = await pool.query<{
    sessions: string;
    members: string;
    events: string;
    feed: string;
    outbox: string;
  }>(
    `SELECT
       (SELECT count(*)::text FROM desk.sessions) AS sessions,
       (SELECT count(*)::text FROM desk.session_members) AS members,
       (SELECT count(*)::text FROM desk.score_events) AS events,
       (SELECT count(*)::text FROM desk.session_feed_events) AS feed,
       (SELECT count(*)::text FROM desk.outbox_messages) AS outbox`,
  );
  assert.deepEqual(afterNoEvents.rows[0], {
    sessions: '0',
    members: '0',
    events: '0',
    feed: '0',
    outbox: '0',
  });
  const streamAfterNoEvents = await pool.query<{
    last_completion_seq: string;
    last_event_seq: string;
  }>('SELECT last_completion_seq, last_event_seq FROM desk.session_stream_state WHERE id = 1');
  assert.deepEqual(streamAfterNoEvents.rows[0], streamBefore.rows[0]);
  await assert.rejects(
    liveQuery.getSnapshot('admin', noEventRoom.gameId),
    (error: unknown) => assertBizError(error, 205),
  );
  await assert.rejects(
    historyService.getHistoryGame('admin', noEventRoom.gameId),
    (error: unknown) => assertBizError(error, 205),
  );

  // 3) 同时有真实用户成员与事件：保留为历史。
  const restarted = await liveQuery.startRoom('admin', 1);
  assert.notEqual(restarted.gameId, noEventRoom.gameId);
  const adminM = await joinAs('admin', restarted.gameId);
  const u1M = await joinAs('u1', restarted.gameId);
  await liveScore.giveScore('admin', {
    gameId: restarted.gameId,
    receiverMemberId: u1M,
    score: 10,
    opId: 'kept-event',
  });
  const kept = await liveEnd.endGame('admin', restarted.gameId);
  assert.equal(kept.alreadyEnded, false);
  assert.equal(kept.completionSeq, '1');
  const keptSession = await pool.query<{ status: number; completion_seq: string }>(
    'SELECT status, completion_seq FROM desk.sessions WHERE id = $1',
    [restarted.gameId],
  );
  assert.deepEqual(keptSession.rows[0], { status: 2, completion_seq: '1' });

  const feed = await pool.query<{ user_id: string; payload: Record<string, unknown> }>(
    `SELECT user_id, payload FROM desk.session_feed_events
     WHERE session_id = $1 ORDER BY event_seq`,
    [restarted.gameId],
  );
  assert.equal(feed.rowCount, 3);
  assert.deepEqual(
    feed.rows.map((row) => row.user_id).sort(),
    ['admin', 'u1', TAIBAN_USER_ID].sort(),
  );
  for (const row of feed.rows) {
    assert.deepEqual(row.payload, {
      gameId: restarted.gameId,
      completionSeq: '1',
      roomNo: 1,
      gameName: '大房',
      endedAt: kept.endedAt,
      finalRevision: kept.revision,
      participantCount: 3,
      eventCount: 1,
      myFinalScore:
        row.user_id === 'admin' ? -10 : row.user_id === 'u1' ? 10 : 0,
    });
  }
  const outboxRows = await pool.query<{ recipient_user_id: string; session_id: string }>(
    'SELECT recipient_user_id, session_id FROM desk.outbox_messages',
  );
  assert.deepEqual(
    outboxRows.rows.sort((left, right) => left.recipient_user_id.localeCompare(right.recipient_user_id)),
    [
      { recipient_user_id: TAIBAN_USER_ID, session_id: restarted.gameId },
      { recipient_user_id: 'admin', session_id: restarted.gameId },
      { recipient_user_id: 'u1', session_id: restarted.gameId },
    ],
  );

  const detail = await historyService.getHistoryGame('admin', restarted.gameId);
  assert.deepEqual(historyDomain.validateHistoryDetail(detail), []);
  assert.equal(detail.participantCount, 3);
  assert.equal(detail.eventCount, 1);
  assert.equal(detail.members.find((member) => member.memberId === adminM)?.score, -10);
  assert.equal(detail.members.find((member) => member.memberId === u1M)?.score, 10);
});

test('历史详情直接读取 session/member/event：schemaVersion=2、无旧字段、仅参与者可读', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['u1', 'u2'], 10); // admin 不是参与者

  // 进行中的场次不构成历史；非参与者（包括非参与者管理员）不可读普通历史接口。
  const running = await liveQuery.startRoom('admin', 2);
  await joinAs('u1', running.gameId);
  await assert.rejects(
    historyService.getHistoryGame('u1', running.gameId),
    (error: unknown) => assertBizError(error, 205),
  );
  await assert.rejects(
    historyService.getHistoryGame('u3', game.gameId),
    (error: unknown) => assertBizError(error, 205),
  );
  await assert.rejects(
    historyService.getHistoryGame('admin', game.gameId),
    (error: unknown) => assertBizError(error, 205),
  );
  await assert.rejects(
    historyService.getHistoryGame('ghost', game.gameId),
    (error: unknown) => assertBizError(error, 203),
  );

  const detail = await historyService.getHistoryGame('u1', game.gameId);
  assert.equal(detail.schemaVersion, 2);
  assert.equal(historyDomain.HISTORY_SCHEMA_VERSION, 2);
  assert.equal(historyDomain.HISTORY_FEED_SCHEMA_VERSION, 2);
  assert.deepEqual(Object.keys(detail).sort(), [
    'completionSeq',
    'endedAt',
    'eventCount',
    'events',
    'finalRevision',
    'gameId',
    'gameName',
    'members',
    'participantCount',
    'roomNo',
    'schemaVersion',
    'startedAt',
  ]);
  for (const legacyKey of ['contentHash', 'recordCount', 'records', 'recordsLength']) {
    assert.equal(legacyKey in detail, false);
  }
  assert.equal(detail.gameId, game.gameId);
  assert.equal(detail.roomNo, 1);
  assert.equal(detail.gameName, '大房');
  assert.equal(detail.completionSeq, game.completionSeq);
  assert.equal(detail.finalRevision, game.revision);
  assert.equal(detail.endedAt, game.endedAt);
  assert.ok(Date.parse(detail.startedAt) <= Date.parse(detail.endedAt));
  assert.equal(detail.participantCount, 3);
  assert.equal(detail.eventCount, 1);
  assert.deepEqual(historyDomain.validateHistoryDetail(detail), []);

  // 成员：两条真实参与者行 + 台板；无旧字段。
  assert.equal(detail.members.length, 3);
  const u1Member = detail.members.find((member) => member.userId === 'u1');
  const u2Member = detail.members.find((member) => member.userId === 'u2');
  const taiban = detail.members.find((member) => member.isTaiBan);
  assert.ok(u1Member && u2Member && taiban);
  assert.equal(u1Member.memberId, await memberIdOf(game.gameId, 'u1'));
  assert.equal(u2Member.memberId, await memberIdOf(game.gameId, 'u2'));
  assert.equal(u1Member.score, -10);
  assert.equal(u2Member.score, 10);
  assert.equal(u1Member.isParticipant, true);
  assert.equal(u2Member.isParticipant, true);
  assert.equal(u1Member.isActive, true);
  assert.equal(u1Member.isMaster, false); // 桌主 admin 不是参与者成员行
  assert.equal(taiban.kind, 'player');
  assert.equal(taiban.userId, TAIBAN_USER_ID);
  assert.equal(taiban.score, 0);
  assert.equal(taiban.isParticipant, true);
  assert.equal(taiban.isTaiBan, true);
  for (const member of detail.members) {
    for (const legacyKey of ['finalScore', 'totalScore', 'userId', 'recordId']) {
      if (legacyKey === 'userId') continue;
      assert.equal(legacyKey in member, false);
    }
  }

  // 事件：give 事件，无旧字段。
  assert.equal(detail.events.length, 1);
  const event = detail.events[0];
  assert.ok(event);
  assert.equal(event.kind, 'give');
  assert.equal(event.fromMemberId, u1Member.memberId);
  assert.equal(event.toMemberId, u2Member.memberId);
  assert.equal(event.amount, 10);
  assert.equal(event.refundOf, null);
  assert.equal(event.actorUserId, 'u1');
  assert.equal(event.opId, `setup-${game.gameId}`);
  assert.match(event.eventId, /^[1-9][0-9]*$/);
  for (const legacyKey of ['recordId', 'senderId', 'receiverId']) {
    assert.equal(legacyKey in event, false);
  }

  // 管理员详情就是 HistoryDetail；与参与者读到的详情一致。
  const adminDetail = await adminHistory.adminGetHistoryGame('admin', game.gameId);
  assert.deepEqual(adminDetail, detail);
  assert.deepEqual(historyDomain.validateHistoryDetail(adminDetail), []);
});

test('隐藏/恢复只写 session_visibility 与个人 feed 事件，不改账本与历史详情', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['u1', 'u2'], 10);
  const detailBefore = await historyService.getHistoryGame('u1', game.gameId);
  const ledgerSql = `SELECT
       (SELECT count(*)::text FROM desk.score_events) AS score_events,
       (SELECT count(*)::text FROM desk.session_members WHERE session_id = $1) AS members,
       (SELECT revision::text FROM desk.sessions WHERE id = $1) AS revision,
       (SELECT status::text FROM desk.sessions WHERE id = $1) AS status,
       (SELECT count(*)::text FROM desk.outbox_messages) AS outbox`;
  const ledgerBefore = await pool.query<{
    score_events: string;
    members: string;
    revision: string;
    status: string;
    outbox: string;
  }>(ledgerSql, [game.gameId]);
  const feedCountBefore = (
    await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM desk.session_feed_events')
  ).rows[0]?.count;

  const hidden = await historyService.setHistoryVisibility('u1', game.gameId, false);
  assert.equal(hidden.gameId, game.gameId);
  assert.equal(hidden.visible, false);
  assert.equal(hidden.changed, true);
  assert.ok(hidden.eventSeq);
  const vis = await pool.query<{ visible: boolean; hidden_at: Date | null }>(
    `SELECT visible, hidden_at FROM desk.session_visibility
     WHERE owner_user_id = 'u1' AND session_id = $1`,
    [game.gameId],
  );
  assert.equal(vis.rowCount, 1);
  assert.equal(vis.rows[0]?.visible, false);
  assert.notEqual(vis.rows[0]?.hidden_at, null);
  const hiddenFeed = await pool.query<{
    event_seq: string;
    user_id: string;
    event_type: string;
    schema_version: number;
    session_id: string;
    payload: Record<string, unknown>;
  }>(
    `SELECT event_seq, user_id, event_type, schema_version, session_id, payload
     FROM desk.session_feed_events WHERE event_seq = $1`,
    [hidden.eventSeq],
  );
  assert.equal(hiddenFeed.rowCount, 1);
  assert.equal(hiddenFeed.rows[0]?.user_id, 'u1');
  assert.equal(hiddenFeed.rows[0]?.event_type, 'history_hidden');
  assert.equal(hiddenFeed.rows[0]?.schema_version, 2);
  assert.equal(hiddenFeed.rows[0]?.session_id, game.gameId);
  assert.deepEqual(hiddenFeed.rows[0]?.payload, { gameId: game.gameId, visible: false });

  // 账本、session 状态与历史详情保持不变，只多了一条个人 feed 事件。
  const ledgerAfterHide = await pool.query(ledgerSql, [game.gameId]);
  assert.deepEqual(ledgerAfterHide.rows[0], ledgerBefore.rows[0]);
  assert.equal(
    (await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM desk.session_feed_events'))
      .rows[0]?.count,
    String(Number(feedCountBefore ?? '0') + 1),
  );
  assert.deepEqual(await historyService.getHistoryGame('u1', game.gameId), detailBefore);

  // 重复隐藏：无变化、不新增事件。
  const hiddenAgain = await historyService.setHistoryVisibility('u1', game.gameId, false);
  assert.equal(hiddenAgain.changed, false);
  assert.equal(hiddenAgain.eventSeq, null);
  assert.equal(
    (await pool.query<{ count: string }>('SELECT count(*)::text AS count FROM desk.session_feed_events'))
      .rows[0]?.count,
    String(Number(feedCountBefore ?? '0') + 1),
  );

  // 恢复：visible=true、hidden_at 清空，写入 history_restored。
  const restored = await historyService.setHistoryVisibility('u1', game.gameId, true);
  assert.equal(restored.changed, true);
  assert.equal(restored.visible, true);
  assert.ok(restored.eventSeq);
  const visAfter = await pool.query<{ visible: boolean; hidden_at: Date | null }>(
    `SELECT visible, hidden_at FROM desk.session_visibility
     WHERE owner_user_id = 'u1' AND session_id = $1`,
    [game.gameId],
  );
  assert.equal(visAfter.rows[0]?.visible, true);
  assert.equal(visAfter.rows[0]?.hidden_at, null);
  const restoredFeed = await pool.query<{ event_type: string; payload: Record<string, unknown> }>(
    'SELECT event_type, payload FROM desk.session_feed_events WHERE event_seq = $1',
    [restored.eventSeq],
  );
  assert.equal(restoredFeed.rows[0]?.event_type, 'history_restored');
  assert.deepEqual(restoredFeed.rows[0]?.payload, { gameId: game.gameId, visible: true });

  // 再次恢复是幂等的 no-op。
  const restoredAgain = await historyService.setHistoryVisibility('u1', game.gameId, true);
  assert.equal(restoredAgain.changed, false);
  assert.equal(restoredAgain.eventSeq, null);

  // 其他用户不受影响；非参与者不可操作，也不留下可见性行。
  assert.equal(
    (
      await pool.query('SELECT 1 FROM desk.session_visibility WHERE owner_user_id = $1', ['u2'])
    ).rowCount,
    0,
  );
  await assert.rejects(
    historyService.setHistoryVisibility('u3', game.gameId, false),
    (error: unknown) => assertBizError(error, 205),
  );
  assert.equal(
    (
      await pool.query('SELECT 1 FROM desk.session_visibility WHERE owner_user_id = $1', ['u3'])
    ).rowCount,
    0,
  );
  const ledgerFinal = await pool.query(ledgerSql, [game.gameId]);
  assert.deepEqual(ledgerFinal.rows[0], ledgerBefore.rows[0]);
  assert.deepEqual(await historyService.getHistoryGame('u1', game.gameId), detailBefore);
});

test('历史同步：snapshotCursor 固定分页、幂等重放、reset 处理与跨用户隔离', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['u1', 'u2'], 10);
  // game_completed 按台板、u1、u2 顺序产生 seq 1..3；5 次可见性切换依次产生 event_seq 4..8。
  for (const visible of [false, true, false, true, false]) {
    await historyService.setHistoryVisibility('u1', game.gameId, visible);
  }
  const head = (
    await pool.query<{ last_event_seq: string }>(
      'SELECT last_event_seq FROM desk.session_stream_state WHERE id = 1',
    )
  ).rows[0]?.last_event_seq;
  assert.equal(head, '8');

  const first = await historyService.syncHistory('u1', { cursor: '0', limit: 2 });
  assert.equal(first.schemaVersion, 2);
  assert.equal(first.snapshotCursor, '8');
  assert.equal(first.nextCursor, '4');
  assert.equal(first.hasMore, true);
  assert.equal(first.resetRequired, false);
  assert.deepEqual(
    first.events.map((event) => event.eventSeq),
    ['2', '4'],
  );
  const completedEvent = first.events[0];
  assert.ok(completedEvent);
  assert.equal(completedEvent.eventType, 'game_completed');
  assert.equal(completedEvent.gameId, game.gameId);
  assert.equal(completedEvent.schemaVersion, 2);
  assert.deepEqual(Object.keys(completedEvent.payload).sort(), [
    'completionSeq',
    'endedAt',
    'eventCount',
    'finalRevision',
    'gameId',
    'gameName',
    'myFinalScore',
    'participantCount',
    'roomNo',
  ]);
  assert.deepEqual(completedEvent.payload, {
    gameId: game.gameId,
    completionSeq: game.completionSeq,
    roomNo: 1,
    gameName: '大房',
    endedAt: game.endedAt,
    finalRevision: game.revision,
    participantCount: 3,
    eventCount: 1,
    myFinalScore: -10,
  });
  const hiddenEvent = first.events[1];
  assert.ok(hiddenEvent);
  assert.equal(hiddenEvent.eventType, 'history_hidden');
  assert.equal(hiddenEvent.schemaVersion, 2);
  assert.equal(hiddenEvent.gameId, game.gameId);
  assert.deepEqual(hiddenEvent.payload, { gameId: game.gameId, visible: false });

  // 新事件（seq 9）在固定 snapshotCursor=8 的分页中不可见；同一页参数重放结果完全一致。
  const extra = await historyService.setHistoryVisibility('u1', game.gameId, true);
  assert.equal(extra.eventSeq, '9');
  const pageParams = { cursor: '4', snapshotCursor: '8', limit: 2 };
  const second = await historyService.syncHistory('u1', pageParams);
  const secondReplay = await historyService.syncHistory('u1', pageParams);
  assert.deepEqual(second, secondReplay);
  assert.deepEqual(
    second.events.map((event) => event.eventSeq),
    ['5', '6'],
  );
  assert.equal(second.nextCursor, '6');
  assert.equal(second.hasMore, true);
  assert.equal(second.snapshotCursor, '8');

  const third = await historyService.syncHistory('u1', {
    cursor: second.nextCursor,
    snapshotCursor: '8',
    limit: 2,
  });
  assert.deepEqual(
    third.events.map((event) => event.eventSeq),
    ['7', '8'],
  );
  assert.equal(third.nextCursor, '8');
  assert.equal(third.hasMore, false);
  assert.equal(third.snapshotCursor, '8');
  assert.equal(third.events.some((event) => event.eventSeq === '9'), false);

  // 下一轮同步推进到最新游标 9。
  const nextRound = await historyService.syncHistory('u1', { cursor: '8' });
  assert.equal(nextRound.snapshotCursor, '9');
  assert.deepEqual(
    nextRound.events.map((event) => event.eventSeq),
    ['9'],
  );
  assert.equal(nextRound.nextCursor, '9');
  assert.equal(nextRound.hasMore, false);
  assert.equal(nextRound.events[0]?.eventType, 'history_restored');

  const noEvents = await historyService.syncHistory('u1', { cursor: '9' });
  assert.deepEqual(noEvents.events, []);
  assert.equal(noEvents.snapshotCursor, '9');
  assert.equal(noEvents.nextCursor, '9');
  assert.equal(noEvents.hasMore, false);

  // 跨用户隔离：u2 的隐藏事件推进全局游标，但不会出现在 u1 的事件列表里。
  const u2Hidden = await historyService.setHistoryVisibility('u2', game.gameId, false);
  assert.equal(u2Hidden.eventSeq, '10');
  const onlyOtherUser = await historyService.syncHistory('u1', { cursor: '9' });
  assert.equal(onlyOtherUser.snapshotCursor, '10');
  assert.deepEqual(onlyOtherUser.events, []);
  assert.equal(onlyOtherUser.nextCursor, '10');
  assert.equal(onlyOtherUser.hasMore, false);

  const forU2 = await historyService.syncHistory('u2', { cursor: '0' });
  assert.equal(forU2.snapshotCursor, '10');
  assert.deepEqual(
    forU2.events.map((event) => event.eventSeq),
    ['3', '10'],
  );
  assert.equal(forU2.events[0]?.eventType, 'game_completed');
  assert.equal(forU2.events[0]?.payload.myFinalScore, 10);
  assert.equal(forU2.events[1]?.eventType, 'history_hidden');
  assert.equal(forU2.nextCursor, '10');

  // resetRequired：游标/快照超过 head，或 snapshotCursor 小于 cursor。
  const ahead = await historyService.syncHistory('u1', { cursor: '11' });
  assert.equal(ahead.resetRequired, true);
  assert.equal(ahead.snapshotCursor, '10');
  assert.equal(ahead.nextCursor, '0');
  assert.deepEqual(ahead.events, []);
  assert.equal(ahead.hasMore, false);
  const snapshotAhead = await historyService.syncHistory('u1', {
    cursor: '0',
    snapshotCursor: '11',
  });
  assert.equal(snapshotAhead.resetRequired, true);
  const snapshotBeforeCursor = await historyService.syncHistory('u1', {
    cursor: '9',
    snapshotCursor: '8',
  });
  assert.equal(snapshotBeforeCursor.resetRequired, true);

  // 非法游标 / limit 拒绝。
  for (const input of [
    { cursor: '01' },
    { cursor: '-1' },
    { cursor: 'abc' },
    { snapshotCursor: 'x' },
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
  ]) {
    await assert.rejects(
      historyService.syncHistory('u1', input),
      (error: unknown) => assertBizError(error, 201),
    );
  }
  await assert.rejects(
    historyService.syncHistory('ghost', { cursor: '0' }),
    (error: unknown) => assertBizError(error, 203),
  );
});

test('eventSeq 由 session_stream_state 行锁串行分配，事务提交前对外不可见', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['admin', 'u1', 'u2']);
  const head = (
    await pool.query<{ last_event_seq: string }>(
      'SELECT last_event_seq FROM desk.session_stream_state WHERE id = 1',
    )
  ).rows[0]?.last_event_seq;
  if (!head) throw new Error('session_stream_state head missing');
  const expectedSeqA = (BigInt(head) + 1n).toString();
  const expectedSeqB = (BigInt(head) + 2n).toString();
  const u1InitialSeq = (
    await pool.query<{ event_seq: string }>(
      `SELECT event_seq FROM desk.session_feed_events
       WHERE user_id = 'u1' AND event_type = 'game_completed'`,
    )
  ).rows[0]?.event_seq;
  assert.ok(u1InitialSeq);

  const clientA = await pool.connect();
  const clientB = await pool.connect();
  try {
    await clientA.query('BEGIN');
    const aRes = await clientA.query<{ event_seq: string }>(
      `INSERT INTO desk.session_feed_events
         (user_id, event_type, session_id, schema_version, payload, dedupe_key)
       VALUES ('u1', 'history_hidden', $1, 2, $2::jsonb, 'tx-a')
       RETURNING event_seq`,
      [game.gameId, JSON.stringify({ gameId: game.gameId, visible: false })],
    );
    const seqA = aRes.rows[0]?.event_seq;
    assert.equal(seqA, expectedSeqA);

    // 未提交的序号与状态行更新对其它连接不可见。
    const visibleHead = await pool.query<{ last_event_seq: string }>(
      'SELECT last_event_seq FROM desk.session_stream_state WHERE id = 1',
    );
    assert.equal(visibleHead.rows[0]?.last_event_seq, head);
    const whileOpen = await historyService.syncHistory('u1', { cursor: '0' });
    assert.equal(whileOpen.snapshotCursor, head);
    assert.deepEqual(
      whileOpen.events.map((event) => event.eventSeq),
      [u1InitialSeq],
    );

    // 第二个写入者在状态行锁上等待，直到 A 提交后才拿到下一个序号。
    await clientB.query('BEGIN');
    const bPromise = clientB.query<{ event_seq: string }>(
      `INSERT INTO desk.session_feed_events
         (user_id, event_type, session_id, schema_version, payload, dedupe_key)
       VALUES ('u2', 'history_hidden', $1, 2, $2::jsonb, 'tx-b')
       RETURNING event_seq`,
      [game.gameId, JSON.stringify({ gameId: game.gameId, visible: false })],
    );
    const blocked = await Promise.race([
      bPromise.then(() => 'done'),
      delay(200).then(() => 'blocked'),
    ]);
    assert.equal(blocked, 'blocked');

    await clientA.query('COMMIT');
    const bRes = await bPromise;
    assert.equal(bRes.rows[0]?.event_seq, expectedSeqB);
    await clientB.query('COMMIT');
  } finally {
    await clientA.query('ROLLBACK').catch(() => undefined);
    await clientB.query('ROLLBACK').catch(() => undefined);
    clientA.release();
    clientB.release();
  }

  const afterCommitHead = (
    await pool.query<{ last_event_seq: string }>(
      'SELECT last_event_seq FROM desk.session_stream_state WHERE id = 1',
    )
  ).rows[0]?.last_event_seq;
  assert.equal(afterCommitHead, expectedSeqB);

  const afterCommit = await historyService.syncHistory('u1', { cursor: head });
  assert.equal(afterCommit.snapshotCursor, expectedSeqB);
  assert.deepEqual(
    afterCommit.events.map((event) => event.eventSeq),
    [expectedSeqA],
  );
  assert.equal(afterCommit.nextCursor, expectedSeqB);
  assert.equal(afterCommit.hasMore, false);

  const forU2 = await historyService.syncHistory('u2', { cursor: head });
  assert.equal(forU2.snapshotCursor, expectedSeqB);
  assert.deepEqual(
    forU2.events.map((event) => event.eventSeq),
    [expectedSeqB],
  );
  assert.equal(forU2.nextCursor, expectedSeqB);
});

test('管理历史列表：字段完整、userId 筛选按参与者成员行求和（含重入）、分页与过滤、普通用户被拒绝', async () => {
  const { game1, game2 } = await setupAdminHistoryScenario();

  // 详情就是 HistoryDetail，与参与者视角一致；不存在的场次 205。
  const adminDetail = await adminHistory.adminGetHistoryGame('admin', game1.gameId);
  assert.deepEqual(historyDomain.validateHistoryDetail(adminDetail), []);
  assert.equal(adminDetail.schemaVersion, 2);
  assert.equal(adminDetail.gameId, game1.gameId);
  assert.equal(adminDetail.completionSeq, game1.completionSeq);
  assert.equal(adminDetail.finalRevision, game1.revision);
  assert.equal(adminDetail.endedAt, game1.endedAt);
  assert.equal(adminDetail.participantCount, 5);
  assert.equal(adminDetail.eventCount, 3);
  assert.equal(adminDetail.members.length, 5);
  const participantDetail = await historyService.getHistoryGame('u1', game1.gameId);
  assert.deepEqual(adminDetail, participantDetail);
  await assert.rejects(
    adminHistory.adminGetHistoryGame('admin', 'missing-game'),
    (error: unknown) => assertBizError(error, 205),
  );

  // 默认列表按 completion_seq 倒序。
  const all = await adminHistory.adminListHistory('admin', {});
  assert.deepEqual(
    all.items.map((item) => item.gameId),
    [game2.gameId, game1.gameId],
  );
  assert.equal(all.hasMore, false);
  assert.equal(all.nextBeforeCompletionSeq, game1.completionSeq);

  const expectedItemKeys = [
    'completionSeq',
    'endedAt',
    'eventCount',
    'finalRevision',
    'gameId',
    'gameName',
    'members',
    'participantCount',
    'roomNo',
    'startedAt',
    'userScore',
  ];
  for (const item of all.items) {
    assert.deepEqual(Object.keys(item).sort(), [...expectedItemKeys].sort());
    assert.equal('contentHash' in item, false);
    assert.equal('recordCount' in item, false);
    assert.equal(item.userScore, null);
    assert.ok(Date.parse(item.startedAt) <= Date.parse(item.endedAt));
  }

  const item1 = all.items[1];
  assert.ok(item1);
  assert.equal(item1.gameId, game1.gameId);
  assert.equal(item1.completionSeq, '1');
  assert.equal(item1.roomNo, 1);
  assert.equal(item1.gameName, '大房');
  assert.equal(item1.startedAt.length > 0, true);
  assert.equal(item1.endedAt, game1.endedAt);
  assert.equal(item1.finalRevision, game1.revision);
  assert.equal(item1.participantCount, 5);
  assert.equal(item1.eventCount, 3);
  assert.equal(item1.members.length, 5);
  const u1Rows = item1.members.filter((member) => member.userId === 'u1');
  assert.equal(u1Rows.length, 2); // 重入保留旧行 + 新行
  assert.deepEqual(
    u1Rows.map((member) => member.state).sort(),
    ['active', 'left'],
  );
  assert.equal(u1Rows.find((member) => member.state === 'left')?.score, 15);
  assert.equal(u1Rows.find((member) => member.state === 'active')?.score, 30);
  assert.equal(item1.members.find((member) => member.userId === 'u2')?.score, 5);
  assert.equal(item1.members.find((member) => member.userId === 'admin')?.score, -50);
  assert.equal(item1.members.find((member) => member.userId === 'admin')?.isAdmin, true);
  assert.equal(item1.members.find((member) => member.userId === 'admin')?.isMaster, true);
  assert.equal(item1.members.filter((member) => member.isParticipant).length, 5);
  const taibanRow = item1.members.find((member) => member.isTaiBan);
  assert.equal(taibanRow?.kind, 'player');
  assert.equal(taibanRow?.userId, TAIBAN_USER_ID);
  assert.equal(taibanRow?.isParticipant, true);

  const item2 = all.items[0];
  assert.ok(item2);
  assert.equal(item2.gameId, game2.gameId);
  assert.equal(item2.completionSeq, '2');
  assert.equal(item2.roomNo, 2);
  assert.equal(item2.gameName, '小房');
  assert.equal(item2.endedAt, game2.endedAt);
  assert.equal(item2.finalRevision, game2.revision);
  assert.equal(item2.participantCount, 4);
  assert.equal(item2.eventCount, 1);
  assert.equal(item2.members.length, 4);
  const kicked = item2.members.find((member) => member.userId === 'u3');
  assert.ok(kicked);
  assert.equal(kicked.state, 'kicked');
  assert.equal(kicked.isActive, false);
  assert.equal(kicked.isParticipant, true);
  assert.equal(kicked.score, 0);
  assert.notEqual(kicked.leftAt, null);
  assert.equal(item2.members.find((member) => member.userId === 'u1')?.score, -10);
  assert.equal(item2.members.find((member) => member.userId === 'u2')?.score, 10);

  // userId 筛选：userScore 为该用户在同一 session 内全部参与者成员行之和（含重入）。
  const byU1 = await adminHistory.adminListHistory('admin', { userId: 'u1' });
  assert.deepEqual(
    byU1.items.map((item) => item.gameId),
    [game2.gameId, game1.gameId],
  );
  assert.equal(byU1.items.find((item) => item.gameId === game1.gameId)?.userScore, 45);
  assert.equal(byU1.items.find((item) => item.gameId === game2.gameId)?.userScore, -10);
  const byAdmin = await adminHistory.adminListHistory('admin', { userId: 'admin' });
  assert.deepEqual(
    byAdmin.items.map((item) => item.gameId),
    [game1.gameId],
  );
  assert.equal(byAdmin.items[0]?.userScore, -50);
  const byU3 = await adminHistory.adminListHistory('admin', { userId: 'u3' });
  assert.deepEqual(
    byU3.items.map((item) => item.gameId),
    [game2.gameId],
  );
  assert.equal(byU3.items[0]?.userScore, 0);
  assert.equal(byU3.items[0]?.members.length, 4);
  const byOutsider = await adminHistory.adminListHistory('admin', { userId: 'outsider' });
  assert.deepEqual(byOutsider.items, []);
  assert.equal(byOutsider.hasMore, false);
  assert.equal(byOutsider.nextBeforeCompletionSeq, null);

  // 分数筛选基于 userId 的 userScore。
  assert.deepEqual(
    (await adminHistory.adminListHistory('admin', { userId: 'u1', minScore: 0 })).items.map(
      (item) => item.gameId,
    ),
    [game1.gameId],
  );
  assert.deepEqual(
    (await adminHistory.adminListHistory('admin', { userId: 'u1', maxScore: 0 })).items.map(
      (item) => item.gameId,
    ),
    [game2.gameId],
  );
  assert.deepEqual(
    (
      await adminHistory.adminListHistory('admin', { userId: 'u1', minScore: -10, maxScore: 45 })
    ).items.map((item) => item.gameId),
    [game2.gameId, game1.gameId],
  );
  assert.deepEqual(
    (await adminHistory.adminListHistory('admin', { userId: 'u1', minScore: 46 })).items,
    [],
  );
  await assert.rejects(
    adminHistory.adminListHistory('admin', { minScore: 0 }),
    (error: unknown) => assertBizError(error, 201, '必须同时指定用户'),
  );
  await assert.rejects(
    adminHistory.adminListHistory('admin', { userId: 'u1', minScore: 5, maxScore: 1 }),
    (error: unknown) => assertBizError(error, 201, '分数范围无效'),
  );

  // 房间、结束时间与 completionSeq 游标筛选。
  assert.deepEqual(
    (await adminHistory.adminListHistory('admin', { roomNo: 2 })).items.map((item) => item.gameId),
    [game2.gameId],
  );
  assert.deepEqual((await adminHistory.adminListHistory('admin', { roomNo: 3 })).items, []);
  assert.deepEqual(
    (
      await adminHistory.adminListHistory('admin', { beforeCompletionSeq: game2.completionSeq })
    ).items.map((item) => item.gameId),
    [game1.gameId],
  );
  assert.deepEqual(
    (
      await adminHistory.adminListHistory('admin', { beforeCompletionSeq: game1.completionSeq })
    ).items,
    [],
  );
  await assert.rejects(
    adminHistory.adminListHistory('admin', { beforeCompletionSeq: '01' }),
    (error: unknown) => assertBizError(error, 201, 'beforeCompletionSeq'),
  );
  assert.deepEqual(
    (await adminHistory.adminListHistory('admin', { endedFrom: game2.endedAt })).items.map(
      (item) => item.gameId,
    ),
    [game2.gameId],
  );
  assert.deepEqual(
    (await adminHistory.adminListHistory('admin', { endedTo: game1.endedAt })).items.map(
      (item) => item.gameId,
    ),
    [game1.gameId],
  );
  assert.deepEqual(
    (
      await adminHistory.adminListHistory('admin', {
        endedFrom: game1.endedAt,
        endedTo: game2.endedAt,
      })
    ).items.map((item) => item.gameId),
    [game2.gameId, game1.gameId],
  );
  await assert.rejects(
    adminHistory.adminListHistory('admin', {
      endedFrom: game2.endedAt,
      endedTo: game1.endedAt,
    }),
    (error: unknown) => assertBizError(error, 201, '结束时间范围无效'),
  );

  // 分页：limit + beforeCompletionSeq，hasMore 与 nextBeforeCompletionSeq 正确。
  const page1 = await adminHistory.adminListHistory('admin', { limit: 1 });
  assert.equal(page1.items.length, 1);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.items[0]?.gameId, game2.gameId);
  assert.equal(page1.nextBeforeCompletionSeq, game2.completionSeq);
  const page2 = await adminHistory.adminListHistory('admin', {
    limit: 1,
    beforeCompletionSeq: page1.nextBeforeCompletionSeq ?? undefined,
  });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.items[0]?.gameId, game1.gameId);
  await assert.rejects(
    adminHistory.adminListHistory('admin', { limit: 0 }),
    (error: unknown) => assertBizError(error, 201, 'limit'),
  );

  // 普通用户被拒绝；管理员角色从数据库撤销后立刻被拒绝，参与者历史仍可读。
  await assert.rejects(
    adminHistory.adminListHistory('u1', {}),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  await assert.rejects(
    adminHistory.adminGetHistoryGame('u1', game1.gameId),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  await assert.rejects(
    adminHistory.adminListHistoryUsers('u1', {}),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  await pool.query(`UPDATE desk.users SET role = 'user' WHERE id = 'admin'`);
  await assert.rejects(
    adminHistory.adminListHistory('admin', {}),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  await assert.rejects(
    adminHistory.adminGetHistoryGame('admin', game1.gameId),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  await assert.rejects(
    adminHistory.adminListHistoryUsers('admin', {}),
    (error: unknown) => assertBizError(error, 201, '仅管理员'),
  );
  const stillParticipant = await historyService.getHistoryGame('admin', game1.gameId);
  assert.equal(stillParticipant.gameId, game1.gameId);
});

test('管理历史用户目录：totalNum 按 DISTINCT 场次、totalScore 累计成员行、游标分页', async () => {
  const { game1, game2 } = await setupAdminHistoryScenario();
  // 进行中的场次不计入用户目录。
  const active = await liveQuery.startRoom('admin', 3);
  await joinAs('u1', active.gameId);

  const users = await adminHistory.adminListHistoryUsers('admin', { limit: 10 });
  assert.equal(users.hasMore, false);
  assert.deepEqual(
    users.items.map((user) => user.id),
    ['outsider', 'u3', 'u2', 'u1', 'admin', TAIBAN_USER_ID],
  );
  const byId = new Map(users.items.map((user) => [user.id, user]));

  const u1 = byId.get('u1');
  assert.ok(u1);
  assert.equal(u1.nickname, '阿茶');
  assert.equal(u1.role, 'user');
  assert.equal(u1.avatarUrl, null);
  assert.equal(u1.totalNum, 2); // 场次 1 重入两条成员行只算一场；进行中场次不计
  assert.equal(u1.totalScore, 35); // 15 + 30 - 10
  assert.equal(u1.lastPlayedAt, game2.endedAt);

  const u2 = byId.get('u2');
  assert.ok(u2);
  assert.equal(u2.totalNum, 2);
  assert.equal(u2.totalScore, 15); // 5 + 10
  assert.equal(u2.lastPlayedAt, game2.endedAt);

  const u3 = byId.get('u3');
  assert.ok(u3);
  assert.equal(u3.totalNum, 1); // 被踢成员行仍计入参与者场次
  assert.equal(u3.totalScore, 0);
  assert.equal(u3.lastPlayedAt, game2.endedAt);

  const adminUser = byId.get('admin');
  assert.ok(adminUser);
  assert.equal(adminUser.role, 'admin');
  assert.equal(adminUser.totalNum, 1);
  assert.equal(adminUser.totalScore, -50);
  assert.equal(adminUser.lastPlayedAt, game1.endedAt);

  const outsider = byId.get('outsider');
  assert.ok(outsider);
  assert.equal(outsider.totalNum, 0);
  assert.equal(outsider.totalScore, 0);
  assert.equal(outsider.lastPlayedAt, null);

  const taibanUser = byId.get(TAIBAN_USER_ID);
  assert.ok(taibanUser);
  assert.equal(taibanUser.nickname, '台板');
  assert.equal(taibanUser.role, 'user');
  assert.equal(taibanUser.totalNum, 2);
  assert.equal(taibanUser.totalScore, 0);
  assert.equal(taibanUser.lastPlayedAt, game2.endedAt);

  // 游标分页（created_at 为显式整毫秒值，保证确定性）：6 个用户 limit=2 分为三页。
  const collected: string[] = [];
  let cursor: { beforeCreateTime?: string; beforeUserId?: string } = {};
  let pages = 0;
  for (;;) {
    const page = await adminHistory.adminListHistoryUsers('admin', { limit: 2, ...cursor });
    pages += 1;
    assert.ok(page.items.length <= 2);
    for (const item of page.items) collected.push(item.id);
    if (!page.hasMore) break;
    assert.ok(page.nextBeforeCreateTime);
    assert.ok(page.nextBeforeUserId);
    cursor = {
      beforeCreateTime: page.nextBeforeCreateTime,
      beforeUserId: page.nextBeforeUserId,
    };
    assert.ok(pages < 10, 'user directory pagination did not terminate');
  }
  assert.deepEqual(collected, ['outsider', 'u3', 'u2', 'u1', 'admin', TAIBAN_USER_ID]);
  assert.equal(pages, 3);

  // 同一毫秒内的微秒级 created_at 不能因 JS Date 只保留毫秒而跳过行：
  // API 返回的游标时间会截断到毫秒，但库内按游标用户 id 取回原始时间比较。
  await insertUser('cursorA', 'user', '游标A', '2026-01-01T00:00:05.123900Z');
  await insertUser('cursorB', 'user', '游标B', '2026-01-01T00:00:05.123100Z');
  await insertUser('cursorC', 'user', '游标C', '2026-01-01T00:00:05.123456Z');
  const firstCursorPage = await adminHistory.adminListHistoryUsers('admin', { limit: 1 });
  assert.equal(firstCursorPage.items[0]?.id, 'cursorA');
  assert.equal(firstCursorPage.hasMore, true);
  assert.ok(firstCursorPage.nextBeforeCreateTime);
  assert.ok(firstCursorPage.nextBeforeUserId);
  const secondCursorPage = await adminHistory.adminListHistoryUsers('admin', {
    limit: 1,
    beforeCreateTime: firstCursorPage.nextBeforeCreateTime,
    beforeUserId: firstCursorPage.nextBeforeUserId,
  });
  assert.equal(secondCursorPage.items[0]?.id, 'cursorC');
  const thirdCursorPage = await adminHistory.adminListHistoryUsers('admin', {
    limit: 1,
    beforeCreateTime: secondCursorPage.nextBeforeCreateTime ?? '',
    beforeUserId: secondCursorPage.nextBeforeUserId ?? '',
  });
  assert.equal(thirdCursorPage.items[0]?.id, 'cursorB');

  // 游标参数不完整或格式错误被拒绝。
  await assert.rejects(
    adminHistory.adminListHistoryUsers('admin', { beforeCreateTime: '2026-01-01T00:00:03.000Z' }),
    (error: unknown) => assertBizError(error, 201, '用户游标参数不完整'),
  );
  await assert.rejects(
    adminHistory.adminListHistoryUsers('admin', { beforeUserId: 'u3' }),
    (error: unknown) => assertBizError(error, 201, '用户游标参数不完整'),
  );
  await assert.rejects(
    adminHistory.adminListHistoryUsers('admin', {
      beforeCreateTime: 'not-a-date',
      beforeUserId: 'u3',
    }),
    (error: unknown) => assertBizError(error, 201, '用户游标格式不正确'),
  );
  await assert.rejects(
    adminHistory.adminListHistoryUsers('admin', { limit: 0 }),
    (error: unknown) => assertBizError(error, 201, 'limit'),
  );
  await assert.rejects(
    adminHistory.adminListHistoryUsers('admin', { limit: 101 }),
    (error: unknown) => assertBizError(error, 201, 'limit'),
  );
});

test('语音 edge-2：女声方案、给/收到片段与分值片段、改名重建、空昵称清理与 clip 访问控制', async () => {
  await setupUsers();
  await pool.query(`UPDATE desk.users SET nickname = '张三😀-abc_123' WHERE id = 'u1'`);
  await voiceService.generateUserVoice('u1');
  const clips = await pool.query<{
    dialect: string;
    voice_variant: string;
    kind: string;
    sanitized_name: string;
    name_hash: string;
    voice_version: string;
    status: string;
    path: string;
  }>(
    `SELECT dialect, voice_variant, kind, sanitized_name, name_hash,
            voice_version, status, path
     FROM desk.user_voice_clips WHERE user_id = 'u1'
     ORDER BY dialect, kind`,
  );
  assert.equal(clips.rowCount, 8);
  for (const row of clips.rows) {
    assert.equal(row.voice_variant, 'female');
    assert.equal(row.sanitized_name, '张三abc123');
    assert.equal(row.status, 'ready');
    assert.equal(row.voice_version, 'edge-test');
    assert.equal(existsSync(row.path), true);
  }
  const hashBefore = clips.rows.find(
    (row) => row.dialect === 'putonghua' && row.kind === 'give',
  )?.name_hash;
  assert.ok(hashBefore);
  assert.equal(
    clips.rows.find((row) => row.dialect === 'putonghua' && row.kind === 'receive')
      ?.name_hash,
    hashBefore,
  );

  // 后台任务不会因为测试未生成而排队；先为所有在座 player 生成。
  await voiceService.generateUserVoice('admin');
  await voiceService.generateUserVoice(TAIBAN_USER_ID);
  await voiceService.generateAllScoreVoiceClips();
  const gameId = await startAndJoin(1, ['admin', 'u1', 'u2']);
  const u2M = await memberIdOf(gameId, 'u2');
  await liveManage.setOnlookers('admin', gameId, [u2M], []);

  // 房间语音只返回当前在座可计分普通成员（player 且 active），按用户 id 提供。
  const roomVoices = await voiceService.getRoomVoices(
    'u1',
    gameId,
    'putonghua',
    'female',
  );
  assert.equal(roomVoices.voiceVersion, 'edge-test');
  assert.equal(roomVoices.voiceVariant, 'female');
  assert.deepEqual(
    roomVoices.scores,
    Array.from({ length: 99 }, (_, index) => index + 1),
  );
  assert.deepEqual(
    roomVoices.members.map((member) => member.userId).sort(),
    ['admin', 'u1', TAIBAN_USER_ID].sort(),
  );
  for (const member of roomVoices.members) {
    assert.deepEqual(Object.keys(member).sort(), [
      'giveAvailable',
      'nameHash',
      'receiveAvailable',
      'userId',
    ]);
    assert.equal(member.giveAvailable, true);
    assert.equal(member.receiveAvailable, true);
  }
  assert.equal(
    roomVoices.members.find((member) => member.userId === 'u1')?.nameHash,
    hashBefore,
  );
  // 省略方言/音色方案时使用默认值（putonghua/female）。
  const defaultVoices = await voiceService.getRoomVoices('u1', gameId);
  assert.equal(defaultVoices.voiceVariant, 'female');
  assert.equal(defaultVoices.members.length, roomVoices.members.length);

  // clip 可被参与者和管理员读取。
  const clip = await voiceService.getClip('u1', {
    kind: 'give',
    dialect: 'putonghua',
    voiceVariant: 'female',
    gameId,
    userId: 'u1',
    nameHash: hashBefore,
  });
  assert.equal(clip.contentType, 'audio/mpeg');
  assert.ok(clip.buffer.length > 0);
  const adminClip = await voiceService.getClip('admin', {
    kind: 'receive',
    dialect: 'putonghua',
    voiceVariant: 'female',
    gameId,
    userId: 'u1',
    nameHash: hashBefore,
  });
  assert.equal(adminClip.contentType, 'audio/mpeg');
  assert.equal(adminClip.buffer.length, clip.buffer.length);
  const scoreClip = await voiceService.getClip('u1', {
    kind: 'score',
    dialect: 'putonghua',
    voiceVariant: 'female',
    score: 12,
  });
  assert.equal(scoreClip.contentType, 'audio/mpeg');
  assert.ok(scoreClip.buffer.length > 0);

  // 外人（非成员普通用户）无权访问进行中的场次。
  await assert.rejects(
    voiceService.getRoomVoices('u3', gameId, 'putonghua', 'female'),
    (error: unknown) => assertBizError(error, 205),
  );
  await assert.rejects(
    voiceService.getClip('u3', {
      kind: 'give',
      dialect: 'putonghua',
      voiceVariant: 'female',
      gameId,
      userId: 'u1',
      nameHash: hashBefore,
    }),
    (error: unknown) => assertBizError(error, 205),
  );
  // 目标用户不在场次中。
  await assert.rejects(
    voiceService.getClip('u1', {
      kind: 'give',
      dialect: 'putonghua',
      voiceVariant: 'female',
      gameId,
      userId: 'u3',
      nameHash: hashBefore,
    }),
    (error: unknown) => assertBizError(error, 201, '用户不在该对局中'),
  );
  // 未知/停用方言与未知音色方案。
  await assert.rejects(
    voiceService.getRoomVoices('u1', gameId, 'unknown', 'female'),
    (error: unknown) => assertBizError(error, 201, '方言参数无效'),
  );
  await assert.rejects(
    voiceService.getRoomVoices('u1', gameId, 'taiwan', 'female'),
    (error: unknown) => assertBizError(error, 201, '方言参数无效'),
  );
  await assert.rejects(
    voiceService.getRoomVoices('u1', gameId, 'putonghua', 'male'),
    (error: unknown) => assertBizError(error, 201, '音色方案无效'),
  );
  await assert.rejects(
    voiceService.getClip('u1', {
      kind: 'give',
      dialect: 'unknown',
      voiceVariant: 'female',
      gameId,
      userId: 'u1',
      nameHash: hashBefore,
    }),
    (error: unknown) => assertBizError(error, 201, '方言参数无效'),
  );
  // 昵称哈希不匹配或片段类型/分值非法。
  await assert.rejects(
    voiceService.getClip('u1', {
      kind: 'give',
      dialect: 'putonghua',
      voiceVariant: 'female',
      gameId,
      userId: 'u1',
      nameHash: 'stale-hash',
    }),
    (error: unknown) => assertBizError(error, 201, '语音缓存不可用'),
  );
  await assert.rejects(
    voiceService.getClip('u1', {
      kind: 'unknown',
      dialect: 'putonghua',
      voiceVariant: 'female',
    }),
    (error: unknown) => assertBizError(error, 201, '语音片段类型无效'),
  );
  await assert.rejects(
    voiceService.getClip('u1', {
      kind: 'score',
      dialect: 'putonghua',
      voiceVariant: 'female',
      score: 100,
    }),
    (error: unknown) => assertBizError(error, 201, '分值参数无效'),
  );

  // 被踢成员失去活动场次访问权限（按新成员表校验）。
  await liveManage.kickMembers('admin', gameId, [u2M]);
  await assert.rejects(
    voiceService.getRoomVoices('u2', gameId, 'putonghua', 'female'),
    (error: unknown) => assertBizError(error, 205),
  );

  // 改名后重建缓存：nameHash 变化、可用性保持 true、clip 可读。
  await pool.query(`UPDATE desk.users SET nickname = '李四' WHERE id = 'u1'`);
  await voiceService.generateUserVoice('u1');
  const renamed = await voiceService.getRoomVoices('u1', gameId, 'putonghua', 'female');
  const renamedU1 = renamed.members.find((member) => member.userId === 'u1');
  assert.equal(renamedU1?.giveAvailable, true);
  assert.equal(renamedU1?.receiveAvailable, true);
  assert.notEqual(renamedU1?.nameHash, hashBefore);
  const clipAfterRename = await voiceService.getClip('u1', {
    kind: 'give',
    dialect: 'putonghua',
    voiceVariant: 'female',
    gameId,
    userId: 'u1',
    nameHash: renamedU1?.nameHash,
  });
  assert.ok(clipAfterRename.buffer.length > 0);

  // 清洗后为空的昵称会删除全部缓存记录与文件，房间语音不再列出该用户。
  const oldPath = clips.rows.find((row) => row.dialect === 'putonghua')?.path;
  assert.ok(oldPath);
  await pool.query(`UPDATE desk.users SET nickname = '😀😀' WHERE id = 'u1'`);
  await voiceService.generateUserVoice('u1');
  const remaining = await pool.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM desk.user_voice_clips WHERE user_id = 'u1'",
  );
  assert.equal(remaining.rows[0]?.count, '0');
  assert.equal(existsSync(oldPath), false);
  const afterEmpty = await voiceService.getRoomVoices(
    'u1',
    gameId,
    'putonghua',
    'female',
  );
  assert.equal(afterEmpty.members.some((member) => member.userId === 'u1'), false);
  assert.equal(afterEmpty.members.some((member) => member.userId === 'admin'), true);
  await voiceService.waitForVoiceJobs();
});

test('TCP v5 RPC 与实时推送：鉴权、开桌加入、给分退分推送、结束与 outbox、历史与管理、踢人与权限实时校验', async () => {
  await setupUsers();
  const harness = await createTcpHarness();
  const { rpc, openClient } = harness;
  try {
    const publicClient = await openClient();

    // 未认证：仅公开方法可调用；其余返回 202；已移除的方法按未知接口处理。
    const unauth = await rpc(publicClient, '/live/getRooms', {});
    assert.equal(unauth.code, 202);
    assert.equal(unauth.data, null);
    const unknownPath = await rpc(publicClient, '/not/exists', {});
    assert.equal(unknownPath.code, 201);
    assert.equal(unknownPath.msg, '接口不存在');
    assert.equal(unknownPath.data, null);

    const login = async (code: string): Promise<string> => {
      const res = await rpc<{ jwttoken: string; memberId: string }>(publicClient, '/user/login', {
        code,
      });
      assert.equal(res.code, 200);
      assert.equal(res.data.memberId, code);
      assert.ok(res.data.jwttoken.length > 0);
      return res.data.jwttoken;
    };
    const adminToken = await login('admin');
    const u1Token = await login('u1');
    const u2Token = await login('u2');
    const u3Token = await login('u3');

    const ws = await openClient(u1Token);
    const adminClient = await openClient(adminToken);
    const u2Client = await openClient(u2Token);
    const u3Client = await openClient(u3Token);

    // ping/pong 与 v5 帧。
    ws.send({ type: 'ping', protocolVersion: 5 });
    const pong = await ws.next((frame) => frame.type === 'pong');
    assert.equal(pong.protocolVersion, 5);
    assert.equal(typeof pong.serverTime, 'string');

    // 用户对象固定为 {_id,nickname,avatarUrl,role}，无 province/city/isDisableRecover。
    const userInfo = await rpc<UserInfo>(ws, '/user/getUserInfo', {});
    assert.equal(userInfo.code, 200);
    assert.deepEqual(Object.keys(userInfo.data).sort(), ['_id', 'avatarUrl', 'nickname', 'role']);
    assert.deepEqual(userInfo.data, {
      _id: 'u1',
      nickname: '阿茶',
      avatarUrl: null,
      role: 'user',
    });

    // 头像只通过 /user/uploadAvatar 更新。
    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const upload = await rpc<{ url: string }>(ws, '/user/uploadAvatar', {
      data: `data:image/png;base64,${pngBase64}`,
    });
    assert.equal(upload.code, 200);
    assert.match(upload.data.url, /\/static\/avatars\/[a-f0-9]{24}\.png$/);
    const afterUpload = await rpc<UserInfo>(ws, '/user/getUserInfo', {});
    assert.equal(afterUpload.data.avatarUrl, upload.data.url);

    // 二进制方法 /live/getInviteCode：管理员成功返回 base64 PNG，普通用户被拒绝。
    const invite = await rpc(adminClient, '/live/getInviteCode', { roomNo: 1 });
    assert.equal(invite.code, 200);
    assert.equal(invite.encoding, 'base64');
    assert.equal(typeof invite.data, 'string');
    assert.equal(
      Buffer.from(invite.data as string, 'base64').subarray(0, 4).toString('hex'),
      '89504e47',
    );
    const deniedInvite = await rpc(ws, '/live/getInviteCode', { roomNo: 1 });
    assert.equal(deniedInvite.code, 201);
    assert.equal(deniedInvite.data, null);
    assert.equal(deniedInvite.encoding, undefined);

    // 已移除的 /live/getCurrent 与 /user/closeRecover 均按未知接口返回 201，不关闭连接。
    for (const removedPath of ['/live/getCurrent', '/user/closeRecover']) {
      const removed = await rpc(adminClient, removedPath, {});
      assert.equal(removed.code, 201);
      assert.equal(removed.msg, '接口不存在');
      assert.equal(removed.data, null);
    }

    // 开桌与加入：revision 依次 1 -> 2 -> 3 -> 4。
    const startRes = await rpc<LiveStartResult>(adminClient, '/live/startRoom', { roomNo: 1 });
    assert.equal(startRes.code, 200);
    assert.equal(startRes.data.roomNo, 1);
    assert.equal(startRes.data.revision, '1');
    const gameId = startRes.data.gameId;
    assert.ok(gameId);

    const adminJoin = await rpc<LiveJoinResult>(adminClient, '/live/join', { gameId });
    assert.equal(adminJoin.code, 200);
    assert.equal(adminJoin.data.revision, '2');
    assert.equal(adminJoin.data.status, 1);
    assert.ok(adminJoin.data.memberId);
    assert.notEqual(adminJoin.data.memberId, 'admin');

    const u1Join = await rpc<LiveJoinResult>(ws, '/live/join', { gameId });
    assert.equal(u1Join.code, 200);
    assert.equal(u1Join.data.revision, '3');
    assert.ok(u1Join.data.memberId);
    const u2Join = await rpc<LiveJoinResult>(u2Client, '/live/join', { gameId });
    assert.equal(u2Join.code, 200);
    assert.equal(u2Join.data.revision, '4');
    assert.ok(u2Join.data.memberId);

    // getRooms 摘要与 getMyRooms。
    const roomsRes = await rpc<LiveRoomsResult>(adminClient, '/live/getRooms', {});
    assert.equal(roomsRes.code, 200);
    assert.deepEqual(
      roomsRes.data.rooms.map((room) => room.roomNo),
      [1, 2, 3],
    );
    const roomOne = roomsRes.data.rooms.find((room) => room.roomNo === 1);
    assert.ok(roomOne?.active);
    assert.equal(roomOne.active.gameId, gameId);
    assert.equal(roomOne.active.memberCount, 4);
    assert.equal(roomOne.active.eventCount, 0);
    assert.equal(roomOne.active.revision, '4');
    assert.deepEqual(
      roomOne.active.members.map((member) => member.memberId).sort(),
      [adminJoin.data.memberId, u1Join.data.memberId, u2Join.data.memberId, await taibanMemberId(gameId)].sort(),
    );
    assert.equal(roomOne.active.members.every((member) => member.score === 0), true);

    const myRooms = await rpc<LiveMyRoomsResult>(ws, '/live/getMyRooms', {});
    assert.equal(myRooms.code, 200);
    assert.deepEqual(
      myRooms.data.rooms.map((room) => ({ gameId: room.gameId, roomNo: room.roomNo })),
      [{ gameId, roomNo: 1 }],
    );
    assert.equal(myRooms.data.rooms[0]?.viewerRole, 'user');
    assert.equal(myRooms.data.rooms[0]?.isActiveMember, true);
    const outsiderRooms = await rpc<LiveMyRoomsResult>(u3Client, '/live/getMyRooms', {});
    assert.equal(outsiderRooms.code, 200);
    assert.deepEqual(outsiderRooms.data.rooms, []);

    // 加入触发的结构推送：u2 加入 revision=4。
    const structure = await ws.next(
      (frame) =>
        frame.type === 'live.structureChanged' &&
        frame.gameId === gameId &&
        frame.revision === '4',
    );
    assert.equal(structure.protocolVersion, 5);
    assert.equal(structure.gameId, gameId);
    assert.equal(structure.revision, '4');

    // 给分：响应含 duplicate/isShowRevokeBtn；推送不含这两个查看者字段。
    const giveRes = await rpc<LiveScoreResult>(adminClient, '/live/giveScore', {
      gameId,
      receiverMemberId: u1Join.data.memberId,
      score: 10,
      opId: 'ws-op-1',
    });
    assert.equal(giveRes.code, 200);
    assert.equal(giveRes.data.duplicate, false);
    assert.equal(giveRes.data.cause, 'give');
    assert.equal(giveRes.data.revision, '5');
    assert.equal(giveRes.data.event.kind, 'give');
    assert.equal(giveRes.data.event.toMemberId, u1Join.data.memberId);
    assert.equal(giveRes.data.event.amount, 10);
    assert.equal(giveRes.data.eventCount, 1);
    assert.equal(giveRes.data.taiBanHadEvent, false);
    assert.equal(giveRes.data.isShowRevokeBtn, true);

    const scoresFrame = await ws.next(
      (frame) =>
        frame.type === 'live.scores' && frame.gameId === gameId && frame.revision === '5',
    );
    assert.equal(scoresFrame.protocolVersion, 5);
    assert.equal(scoresFrame.cause, 'give');
    assert.equal(scoresFrame.revision, '5');
    assert.equal(scoresFrame.eventCount, 1);
    assert.equal(scoresFrame.taiBanHadEvent, false);
    assert.deepEqual(scoresFrame.scores, giveRes.data.scores);
    assert.deepEqual(scoresFrame.event, giveRes.data.event);
    assert.equal('duplicate' in scoresFrame, false);
    assert.equal('isShowRevokeBtn' in scoresFrame, false);
    assert.equal(typeof scoresFrame.serverTime, 'string');

    // 重复给分：duplicate=true 且结果一致。
    const duplicateRes = await rpc<LiveScoreResult>(adminClient, '/live/giveScore', {
      gameId,
      receiverMemberId: u1Join.data.memberId,
      score: 10,
      opId: 'ws-op-1',
    });
    assert.equal(duplicateRes.code, 200);
    assert.equal(duplicateRes.data.duplicate, true);
    assert.equal(duplicateRes.data.revision, '5');
    assert.equal(duplicateRes.data.event.eventId, giveRes.data.event.eventId);

    // 退分：revision=6，推送 cause=refund。
    const refundRes = await rpc<LiveScoreResult>(adminClient, '/live/refundScore', {
      gameId,
      eventId: giveRes.data.event.eventId,
      opId: 'ws-refund-1',
    });
    assert.equal(refundRes.code, 200);
    assert.equal(refundRes.data.duplicate, false);
    assert.equal(refundRes.data.cause, 'refund');
    assert.equal(refundRes.data.revision, '6');
    assert.equal(refundRes.data.event.kind, 'refund');
    assert.equal(refundRes.data.event.refundOf, giveRes.data.event.eventId);
    assert.equal(refundRes.data.eventCount, 2);
    assert.equal(refundRes.data.isShowRevokeBtn, false);
    const refundFrame = await ws.next(
      (frame) =>
        frame.type === 'live.scores' && frame.gameId === gameId && frame.revision === '6',
    );
    assert.equal(refundFrame.protocolVersion, 5);
    assert.equal(refundFrame.cause, 'refund');
    assert.equal(refundFrame.revision, '6');
    assert.deepEqual(refundFrame.scores, refundRes.data.scores);
    assert.deepEqual(refundFrame.event, refundRes.data.event);
    assert.equal('duplicate' in refundFrame, false);
    assert.equal('isShowRevokeBtn' in refundFrame, false);

    // 再给一分：revision=7，未退 give 使 isShowRevokeBtn 重新为 true。
    const give2Res = await rpc<LiveScoreResult>(adminClient, '/live/giveScore', {
      gameId,
      receiverMemberId: u1Join.data.memberId,
      score: 7,
      opId: 'ws-op-2',
    });
    assert.equal(give2Res.code, 200);
    assert.equal(give2Res.data.revision, '7');
    assert.equal(give2Res.data.eventCount, 3);
    assert.equal(give2Res.data.isShowRevokeBtn, true);
    const give2Frame = await ws.next(
      (frame) =>
        frame.type === 'live.scores' && frame.gameId === gameId && frame.revision === '7',
    );
    assert.deepEqual(give2Frame.scores, give2Res.data.scores);
    assert.equal(give2Frame.cause, 'give');

    // 结束：revision=8，completionSeq=1；结束本身不直接推送，outbox 投递 live.gameEnded。
    const endRes = await rpc<LiveEndResult>(adminClient, '/live/endGame', { gameId });
    assert.equal(endRes.code, 200);
    assert.equal(endRes.data.alreadyEnded, false);
    assert.equal(endRes.data.completionSeq, '1');
    assert.equal(endRes.data.revision, '8');
    assert.ok(endRes.data.endedAt);
    const afterEndRooms = await rpc<LiveMyRoomsResult>(ws, '/live/getMyRooms', {});
    assert.equal(afterEndRooms.code, 200);
    assert.deepEqual(afterEndRooms.data.rooms, []);
    assert.equal(await outbox.processOutboxOnce(), 4);
    const endedFrame = await ws.next(
      (frame) => frame.type === 'live.gameEnded' && frame.gameId === gameId,
    );
    assert.equal(endedFrame.protocolVersion, 5);
    assert.equal(endedFrame.revision, '8');
    assert.equal(endedFrame.completionSeq, '1');
    assert.equal(typeof endedFrame.serverTime, 'string');

    // 历史同步与详情：v2、无 contentHash/recordCount/records。
    const syncRes = await rpc<HistorySyncResult>(ws, '/history/sync', { cursor: '0' });
    assert.equal(syncRes.code, 200);
    assert.equal(syncRes.data.schemaVersion, 2);
    assert.equal(syncRes.data.resetRequired, false);
    assert.equal(syncRes.data.hasMore, false);
    assert.equal(syncRes.data.snapshotCursor, '4');
    const completedEvent = syncRes.data.events.find((event) => event.eventType === 'game_completed');
    assert.ok(completedEvent);
    assert.equal(completedEvent.schemaVersion, 2);
    assert.equal(completedEvent.gameId, gameId);
    assert.deepEqual(completedEvent.payload, {
      gameId,
      completionSeq: '1',
      roomNo: 1,
      gameName: '大房',
      endedAt: endRes.data.endedAt,
      finalRevision: '8',
      participantCount: 4,
      eventCount: 3,
      myFinalScore: 7,
    });
    assert.equal('contentHash' in completedEvent.payload, false);

    const detailRes = await rpc<HistoryDetail>(ws, '/history/getGame', { gameId });
    assert.equal(detailRes.code, 200);
    assert.equal(detailRes.data.schemaVersion, 2);
    assert.equal(detailRes.data.gameId, gameId);
    assert.equal(detailRes.data.finalRevision, '8');
    assert.equal(detailRes.data.participantCount, 4);
    assert.equal(detailRes.data.eventCount, 3);
    assert.equal('contentHash' in detailRes.data, false);
    assert.equal('recordCount' in detailRes.data, false);
    assert.equal('records' in detailRes.data, false);
    assert.deepEqual(historyDomain.validateHistoryDetail(detailRes.data), []);
    assert.equal(
      detailRes.data.members.find((member) => member.memberId === u1Join.data.memberId)?.score,
      7,
    );
    const outsiderDetail = await rpc(u3Client, '/history/getGame', { gameId });
    assert.equal(outsiderDetail.code, 205);
    assert.equal(outsiderDetail.data, null);

    // 管理历史列表/详情。
    const adminList = await rpc<AdminHistoryListResult>(adminClient, '/admin/history/list', {
      roomNo: 1,
    });
    assert.equal(adminList.code, 200);
    assert.equal(adminList.data.items.length, 1);
    const adminItem = adminList.data.items[0];
    assert.ok(adminItem);
    assert.equal(adminItem.gameId, gameId);
    assert.equal(adminItem.participantCount, 4);
    assert.equal(adminItem.eventCount, 3);
    assert.equal(adminItem.members.length, 4);
    assert.equal(adminItem.userScore, null);
    assert.equal('contentHash' in adminItem, false);
    assert.equal('recordCount' in adminItem, false);
    const adminDetail = await rpc<HistoryDetail>(adminClient, '/admin/history/getGame', {
      gameId,
    });
    assert.equal(adminDetail.code, 200);
    assert.deepEqual(adminDetail.data, detailRes.data);

    // 踢人：使用 memberId；被踢者收到 live.kicked 且不能重入。
    const kickStart = await rpc<LiveStartResult>(adminClient, '/live/startRoom', { roomNo: 2 });
    assert.equal(kickStart.code, 200);
    const kickGameId = kickStart.data.gameId;
    await rpc(adminClient, '/live/join', { gameId: kickGameId });
    const kickU1Join = await rpc<LiveJoinResult>(ws, '/live/join', { roomNo: 2 });
    assert.equal(kickU1Join.code, 200);
    assert.equal(kickU1Join.data.gameId, kickGameId);
    const kickU2Join = await rpc<LiveJoinResult>(u2Client, '/live/join', { gameId: kickGameId });
    assert.equal(kickU2Join.code, 200);
    const kickRes = await rpc<LiveActionResult>(adminClient, '/live/kickMembers', {
      gameId: kickGameId,
      memberIds: [kickU2Join.data.memberId],
    });
    assert.equal(kickRes.code, 200);
    assert.equal(kickRes.data.gameId, kickGameId);
    const kickedFrame = await u2Client.next(
      (frame) => frame.type === 'live.kicked' && frame.gameId === kickGameId,
    );
    assert.equal(kickedFrame.protocolVersion, 5);
    assert.equal(kickedFrame.revision, kickRes.data.revision);
    assert.equal(typeof kickedFrame.serverTime, 'string');
    const rejoinKicked = await rpc(u2Client, '/live/join', { gameId: kickGameId });
    assert.equal(rejoinKicked.code, 205);
    assert.equal(rejoinKicked.data, null);
    const kickedRooms = await rpc<LiveMyRoomsResult>(u2Client, '/live/getMyRooms', {});
    assert.deepEqual(kickedRooms.data.rooms, []);

    // 管理员身份每次请求从数据库读取：撤销角色后，旧 token 的管理方法立刻 201。
    await pool.query(`UPDATE desk.users SET role = 'user' WHERE id = 'admin'`);
    const revokedAdmin = await rpc(adminClient, '/admin/history/list', {});
    assert.equal(revokedAdmin.code, 201);
    assert.equal(revokedAdmin.data, null);
    const revokedStart = await rpc(adminClient, '/live/startRoom', { roomNo: 3 });
    assert.equal(revokedStart.code, 201);
    const adminInfoAfterRevoke = await rpc<UserInfo>(adminClient, '/user/getUserInfo', {});
    assert.equal(adminInfoAfterRevoke.code, 200);
    assert.equal(adminInfoAfterRevoke.data.role, 'user');
  } finally {
    await harness.close();
  }
});

test('TCP v5 注销响应送达后关闭该用户全部认证连接，其他连接保持可用', async () => {
  await setupUsers();
  await insertUser('u4', 'user', '注销用户');
  const harness = await createTcpHarness();
  const { realtime, rpc, openClient } = harness;
  try {
    const publicClient = await openClient();
    const login = async (code: string): Promise<string> => {
      const res = await rpc<{ jwttoken: string }>(publicClient, '/user/login', { code });
      assert.equal(res.code, 200);
      return res.data.jwttoken;
    };
    const u4Token = await login('u4');
    const u1Token = await login('u1');
    const u4Client = await openClient(u4Token);
    const u4Second = await openClient(u4Token);
    const u1Client = await openClient(u1Token);

    const logoff = await rpc(u4Client, '/user/logOff', {});
    assert.equal(logoff.code, 200);
    assert.deepEqual(logoff.data, {});
    await u4Client.waitForClose();
    await u4Second.waitForClose();

    // 其他用户的连接仍可用。
    const u1StillWorks = await rpc<UserInfo>(u1Client, '/user/getUserInfo', {});
    assert.equal(u1StillWorks.code, 200);
    assert.equal(u1StillWorks.data._id, 'u1');

    // 连接日志记录 logOff、被关闭连接断开与普通成功请求。
    let logoffLogs = realtime.recentLogs(200).entries;
    for (
      let attempt = 0;
      attempt < 50 &&
      !logoffLogs.some(
        (entry) =>
          entry.category === 'connection' &&
          entry.event === 'disconnect' &&
          entry.userId === 'u4',
      );
      attempt += 1
    ) {
      await delay(20);
      logoffLogs = realtime.recentLogs(200).entries;
    }
    assert.ok(
      logoffLogs.some(
        (entry) =>
          entry.category === 'session' &&
          entry.event === 'logOff' &&
          entry.outcome === 'success' &&
          entry.userId === 'u4' &&
          entry.path === '/user/logOff' &&
          entry.code === 200,
      ),
    );
    assert.ok(
      logoffLogs.some(
        (entry) =>
          entry.category === 'connection' &&
          entry.event === 'disconnect' &&
          entry.userId === 'u4',
      ),
    );
    assert.ok(
      logoffLogs.some(
        (entry) =>
          entry.category === 'request' &&
          entry.outcome === 'success' &&
          entry.path === '/user/getUserInfo' &&
          entry.userId === 'u1' &&
          entry.ip !== null,
      ),
      'successful request should be logged with path and client ip',
    );

    const deleted = await pool.query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM desk.users WHERE id = $1',
      ['u4'],
    );
    assert.ok(deleted.rows[0]?.deleted_at);
    const loginAgain = await rpc(publicClient, '/user/login', { code: 'u4' });
    assert.equal(loginAgain.code, 203);
  } finally {
    await harness.close();
  }
});

test('管理台数据库：users 只允许改 nickname，版本冲突与审计，其他表只读', async () => {
  const { DatabaseBrowser } = await import('../src/admin/database-browser.js');
  await setupUsers();
  const browser = new DatabaseBrowser(pool, true);

  const tables = await browser.listTables();
  const users = tables.find((table) => table.name === 'users');
  assert.ok(users);
  assert.deepEqual(users.writableFields, ['nickname']);
  assert.equal(users.canUpdate, true);
  assert.equal(
    users.columns.some((column) => ['province', 'city', 'is_disable_recover'].includes(column.name)),
    false,
  );
  assert.equal(
    tables.some((table) => table.name.startsWith('live_') || table.name.startsWith('history_')),
    false,
  );
  const scoreEvents = tables.find((table) => table.name === 'score_events');
  assert.ok(scoreEvents);
  assert.deepEqual(scoreEvents.writableFields, []);
  assert.equal(scoreEvents.canUpdate, false);

  const query = await browser.query('users', {
    pageSize: 25,
    offset: 0,
    search: '阿',
  });
  const target = query.rows.find((row) => row.values.id === 'u1');
  assert.ok(target);
  assert.match(target.version ?? '', /^\d+$/);

  await assert.rejects(
    browser.query('users', {
      pageSize: 25,
      offset: 0,
      search: 'x'.repeat(1001),
    }),
    (error: unknown) => (error as { status?: number }).status === 400,
  );

  const updated = await browser.update(
    'users',
    {
      pk: { id: 'u1' },
      version: target.version ?? '',
      changes: { nickname: '新昵称' },
    },
    'admin',
  );
  assert.equal(updated.values.nickname, '新昵称');
  assert.match(updated.version ?? '', /^\d+$/);
  const stored = await pool.query<{ nickname: string }>(
    'SELECT nickname FROM desk.users WHERE id = $1',
    ['u1'],
  );
  assert.equal(stored.rows[0]?.nickname, '新昵称');

  // 旧 xmin 版本冲突。
  await assert.rejects(
    browser.update(
      'users',
      {
        pk: { id: 'u1' },
        version: target.version ?? '',
        changes: { nickname: '并发覆盖' },
      },
      'admin',
    ),
    (error: unknown) => {
      const candidate = error as { status?: number; code?: string };
      return candidate.status === 409 && candidate.code === 'VERSION_CONFLICT';
    },
  );

  // 只有 nickname 可写：role、已删除的 province/city 均被拒绝。
  const nonWritableChanges: Array<Record<string, unknown>> = [
    { role: 'admin' },
    { province: '浙江' },
    { nickname: '另一昵称', city: '杭州' },
    { is_disable_recover: true },
  ];
  for (const changes of nonWritableChanges) {
    await assert.rejects(
      browser.update(
        'users',
        { pk: { id: 'u1' }, version: updated.version ?? '', changes },
        'admin',
      ),
      (error: unknown) => (error as { code?: string }).code === 'FIELD_NOT_WRITABLE',
    );
  }
  const unchanged = await pool.query<{ nickname: string }>(
    'SELECT nickname FROM desk.users WHERE id = $1',
    ['u1'],
  );
  assert.equal(unchanged.rows[0]?.nickname, '新昵称');

  // 非 users 表只读。
  await assert.rejects(
    browser.update(
      'score_events',
      { pk: { id: '1' }, version: '1', changes: { amount: 1 } },
      'admin',
    ),
    (error: unknown) => (error as { code?: string }).code === 'TABLE_READ_ONLY',
  );

  const audit = await browser.listAudit(10);
  assert.equal(audit[0]?.tableName, 'users');
  assert.equal(audit[0]?.actor, 'admin');
  assert.deepEqual(audit[0]?.changedColumns, ['nickname']);
  assert.deepEqual(audit[0]?.rowKey, { id: 'u1' });
  const auditColumns = await pool.query<{ column_name: string }>(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = 'desk' AND table_name = 'admin_audit_log'`,
  );
  assert.equal(auditColumns.rows.some((column) => column.column_name === 'changed_values'), false);
});

test('Outbox：失败退避、租约恢复与最终失败保持至少一次投递语义，直接 SQL 使用 session_id 列', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['admin', 'u1']);
  assert.equal(game.completionSeq, '1');

  const firstFail = await outbox.processOutboxOnce(10, () => {
    throw new Error('network down');
  });
  assert.equal(firstFail, 3);
  const failedRows = await pool.query<{
    attempts: number;
    delivered_at: Date | null;
    failed_at: Date | null;
    locked_until: Date | null;
    last_error: string | null;
    available_at: Date;
  }>(
    `SELECT attempts, delivered_at, failed_at, locked_until, last_error, available_at
     FROM desk.outbox_messages ORDER BY id`,
  );
  assert.equal(failedRows.rowCount, 3);
  for (const row of failedRows.rows) {
    assert.equal(row.attempts, 1);
    assert.equal(row.delivered_at, null);
    assert.equal(row.failed_at, null);
    assert.equal(row.locked_until, null);
    assert.match(row.last_error ?? '', /network down/);
  }

  await pool.query('UPDATE desk.outbox_messages SET available_at = now()');
  const deliveredIds: string[] = [];
  const deliveredCount = await outbox.processOutboxOnce(10, (message) => {
    deliveredIds.push(message.id);
  });
  assert.equal(deliveredCount, 3);
  assert.equal(deliveredIds.length, 3);
  const deliveredRows = await pool.query<{ attempts: number; delivered_at: Date | null }>(
    'SELECT attempts, delivered_at FROM desk.outbox_messages ORDER BY id',
  );
  for (const row of deliveredRows.rows) {
    assert.equal(row.attempts, 2);
    assert.notEqual(row.delivered_at, null);
  }

  // 直接 SQL 插入 outbox 使用 session_id 列；租约未到期时不会被重复领取。
  await pool.query(
    `INSERT INTO desk.outbox_messages
       (topic, recipient_user_id, session_id, completion_seq, dedupe_key, payload)
     VALUES ('live.gameEnded', 'u1', $1, $2, 'crash-recovery', $3::jsonb)`,
    [
      game.gameId,
      game.completionSeq,
      JSON.stringify({
        gameId: game.gameId,
        revision: game.revision,
        completionSeq: game.completionSeq,
        protocolVersion: 5,
      }),
    ],
  );
  const claimed = await outbox.claimOutboxBatch(1);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0]?.attempts, 1);
  assert.equal(claimed[0]?.session_id, game.gameId);
  assert.notEqual(claimed[0]?.locked_until, null);
  assert.equal(
    await outbox.processOutboxOnce(1, () => undefined),
    0,
  );
  await pool.query(
    `UPDATE desk.outbox_messages
     SET locked_until = now() - interval '1 second'
     WHERE dedupe_key = 'crash-recovery'`,
  );
  assert.equal(
    await outbox.processOutboxOnce(1, () => undefined),
    1,
  );
  const recovered = await pool.query<{ attempts: number; delivered_at: Date | null }>(
    `SELECT attempts, delivered_at FROM desk.outbox_messages WHERE dedupe_key = 'crash-recovery'`,
  );
  assert.equal(recovered.rows[0]?.attempts, 2);
  assert.notEqual(recovered.rows[0]?.delivered_at, null);

  // 达到最大尝试次数后标记 failed_at，不再被领取。
  await pool.query(
    `INSERT INTO desk.outbox_messages
       (topic, recipient_user_id, session_id, completion_seq, dedupe_key, payload, attempts)
     VALUES ('live.gameEnded', 'u1', $1, $2, 'final-failure', $3::jsonb, $4)`,
    [
      game.gameId,
      game.completionSeq,
      JSON.stringify({
        gameId: game.gameId,
        revision: game.revision,
        completionSeq: game.completionSeq,
        protocolVersion: 5,
      }),
      outbox.OUTBOX_MAX_ATTEMPTS - 1,
    ],
  );
  await outbox.processOutboxOnce(1, () => {
    throw new Error('still down');
  });
  const finalRow = await pool.query<{
    attempts: number;
    failed_at: Date | null;
    delivered_at: Date | null;
  }>(
    `SELECT attempts, failed_at, delivered_at FROM desk.outbox_messages
     WHERE dedupe_key = 'final-failure'`,
  );
  assert.equal(finalRow.rows[0]?.attempts, outbox.OUTBOX_MAX_ATTEMPTS);
  assert.notEqual(finalRow.rows[0]?.failed_at, null);
  assert.equal(finalRow.rows[0]?.delivered_at, null);
  assert.equal(
    await outbox.processOutboxOnce(10, () => undefined),
    0,
  );
});
