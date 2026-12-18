import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import type pg from 'pg';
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
type HistoryCore = typeof import('../src/services/history-core.js');
type RealtimeModule = typeof import('../src/realtime/tcp.js');
type ErrorsModule = typeof import('../src/errors.js');
type VoiceService = typeof import('../src/services/voice.js');
type UserService = typeof import('../src/services/user.js');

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
let historyCore: HistoryCore;
let realtimeModule: RealtimeModule;
let errors: ErrorsModule;
let voiceService: VoiceService;
let userService: UserService;

const MIGRATIONS = [
  '001_init.sql',
  '002_roles_and_fixed_rooms.sql',
  '003_live_history.sql',
  '004_default_taiban.sql',
  '005_drop_empty_histories.sql',
  '006_user_voice_clips.sql',
  '007_remove_voice_dialects.sql',
  '008_admin_audit_log.sql',
  '009_drop_legacy_tables.sql',
  '010_openid_identity.sql',
];

async function resetDatabase(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS desk CASCADE');
    for (const file of MIGRATIONS) {
      const sql = readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await client.query(sql);
    }
  } finally {
    client.release();
  }
}

async function insertUser(
  id: string,
  role: 'user' | 'admin' = 'user',
  nickname = `玩家${id}`,
): Promise<void> {
  await pool.query(
    `INSERT INTO desk.users (id, openid, nickname, role)
     VALUES ($1, $2, $3, $4)`,
    [id, id, nickname, role],
  );
}

async function setupUsers(): Promise<void> {
  await insertUser('admin', 'admin', '管理员');
  await insertUser('u1', 'user', '阿茶');
  await insertUser('u2', 'user', '茶友乙');
  await insertUser('u3', 'user', '旁观者');
}

async function startAndJoin(roomNo: number, userIds: string[]): Promise<string> {
  const started = await liveQuery.startRoom('admin', roomNo);
  for (const userId of userIds) {
    await liveQuery.joinGame(userId, { gameId: started.gameId });
  }
  return started.gameId;
}

async function createCompletedGame(
  roomNo: number,
  participants: string[],
  score = 10,
): Promise<{ gameId: string; completionSeq: string; endedAt: string; revision: string }> {
  const gameId = await startAndJoin(roomNo, participants);
  if (participants.length >= 2) {
    const sender = participants[0]!;
    const receiver = participants[1]!;
    await liveScore.giveScore(sender, {
      gameId,
      receiverId: receiver,
      score,
      opId: `setup-${gameId}`,
    });
  }
  const ended = await liveEnd.endGame('admin', gameId);
  if (!ended.completionSeq) throw new Error('history completion sequence missing');
  return {
    gameId,
    completionSeq: ended.completionSeq,
    endedAt: ended.endedAt,
    revision: ended.revision,
  };
}

function assertBizError(error: unknown, code: number): boolean {
  assert.ok(error instanceof errors.BizError, `expected BizError, got ${String(error)}`);
  assert.equal(error.code, code);
  return true;
}

function assertPgError(error: unknown, code: string): boolean {
  assert.ok(error instanceof Error, `expected Error, got ${String(error)}`);
  assert.equal((error as { code?: string }).code, code);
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

before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'integration-test-secret-that-is-long-enough';
  process.env.DATABASE_URL =
    process.env.TEST_DATABASE_URL ??
    'postgresql://moshang@127.0.0.1:55432/moshang_test';
  process.env.WX_MOCK = '1';
  process.env.TTS_ENABLED = '1';
  process.env.TTS_MOCK = '1';
  process.env.TTS_VOICE_VERSION = 'edge-test';
  process.env.PUBLIC_BASE_URL = 'http://127.0.0.1:3100';
  process.env.STATIC_DIR = `${process.env.TEMP ?? '/tmp'}/moshang-static-test`;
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
  historyCore = await import('../src/services/history-core.js');
  realtimeModule = await import('../src/realtime/tcp.js');
  errors = await import('../src/errors.js');
  voiceService = await import('../src/services/voice.js');
  userService = await import('../src/services/user.js');
});

beforeEach(async () => {
  await resetDatabase();
});

after(async () => {
  await pool.end();
});

test('昵称语音缓存生成、改名重建、空昵称删除与房间权限', async () => {
  await setupUsers();
  await insertUser('outsider', 'user', '外人');
  await pool.query(`UPDATE desk.users SET nickname = '张三😀-abc_123' WHERE id = 'u1'`);
  await voiceService.generateUserVoice('u1');
  const rows = await pool.query<{
    dialect: string;
    sanitized_name: string;
    name_hash: string;
    status: string;
    path: string;
  }>('SELECT * FROM desk.user_voice_clips WHERE user_id = $1 ORDER BY dialect', ['u1']);
  assert.equal(rows.rowCount, 4);
  for (const row of rows.rows) {
    assert.equal(row.sanitized_name, '张三abc123');
    assert.equal(row.status, 'ready');
    assert.equal(existsSync(row.path), true);
  }
  const hashBefore = rows.rows.find((row) => row.dialect === 'putonghua')?.name_hash;

  const gameId = await startAndJoin(1, ['admin', 'u1']);
  const voices = await voiceService.getRoomVoices('u1', gameId, 'putonghua');
  assert.equal(voices.voiceVersion, 'edge-test');
  assert.equal(voices.members.find((member) => member.userId === 'u1')?.available, true);
  const clip = await voiceService.getUserVoiceClip('u1', gameId, 'u1', 'putonghua');
  assert.equal(clip.contentType, 'audio/mpeg');
  assert.ok(clip.buffer.length > 0);
  await assert.rejects(
    voiceService.getUserVoiceClip('outsider', gameId, 'u1', 'putonghua'),
    (error: unknown) => assertBizError(error, 205),
  );
  await assert.rejects(
    voiceService.getRoomVoices('u1', gameId, 'unknown'),
    (error: unknown) => assertBizError(error, 201),
  );

  await pool.query(`UPDATE desk.users SET nickname = '李四' WHERE id = 'u1'`);
  await voiceService.generateUserVoice('u1');
  const renamed = await voiceService.getRoomVoices('u1', gameId, 'putonghua');
  const memberAfter = renamed.members.find((member) => member.userId === 'u1');
  assert.equal(memberAfter?.available, true);
  assert.notEqual(memberAfter?.nameHash, hashBefore);

  await pool.query(`UPDATE desk.users SET nickname = '😀😀' WHERE id = 'u1'`);
  await voiceService.generateUserVoice('u1');
  const count = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM desk.user_voice_clips WHERE user_id = $1',
    ['u1'],
  );
  assert.equal(count.rows[0]?.count, '0');
});

test('用户身份统一为 openid：登录、资料接口与 getProfiles', async () => {
  await setupUsers();
  const loggedIn = await userService.login('u1');
  assert.equal(loggedIn.openid, 'u1');
  assert.equal(typeof loggedIn.jwttoken, 'string');

  const info = await userService.getUserInfo('u1');
  assert.equal(info.openid, 'u1');
  assert.equal('_id' in info, false);
  assert.equal(Number.isNaN(Date.parse(info.profileUpdatedAt)), false);
  assert.equal(info.role, 'user');
  assert.equal(info.isDisableRecover, false);

  await pool.query(
    "UPDATE desk.users SET profile_updated_at = '2020-01-01T00:00:00.000Z' WHERE openid = 'u1'",
  );
  const unchanged = await userService.updateUserInfo('u1', {
    nickname: info.nickname,
    avatarUrl: info.avatarUrl ?? '',
  });
  assert.equal(unchanged.profileUpdatedAt, '2020-01-01T00:00:00.000Z');
  const updated = await userService.updateUserInfo('u1', {
    nickname: '新阿茶',
    avatarUrl: info.avatarUrl ?? '',
    province: '浙江',
  });
  assert.equal(updated.openid, 'u1');
  assert.equal(updated.nickname, '新阿茶');
  assert.notEqual(updated.profileUpdatedAt, '2020-01-01T00:00:00.000Z');
  assert.equal('province' in updated, false);

  const profiles = await userService.getProfiles(['u2', 'missing-user', 'u1', 'u2']);
  assert.deepEqual(
    profiles.profiles.map((profile) => profile.openid),
    ['u2', 'u1'],
  );
  for (const profile of profiles.profiles) {
    assert.deepEqual(Object.keys(profile).sort(), [
      'avatarUrl',
      'nickname',
      'openid',
      'profileUpdatedAt',
    ]);
  }

  const registered = await userService.register({
    nickname: '新用户',
    avatarUrl: '/images/my132.jpg',
    code: 'new_user',
  });
  assert.equal(registered.openid, 'new_user');
  assert.equal(Number.isNaN(Date.parse(registered.profileUpdatedAt)), false);
  assert.deepEqual(Object.keys(registered).sort(), [
    'avatarUrl',
    'nickname',
    'openid',
    'profileUpdatedAt',
  ]);
  const relogin = await userService.login('new_user');
  assert.equal(relogin.openid, 'new_user');
  await assert.rejects(
    userService.register({ nickname: '重复', avatarUrl: '', code: 'new_user' }),
    (error: unknown) => assertBizError(error, 201),
  );
});

test('实时、历史与管理员接口的用户标识使用 openid 而非内部成员 id', async () => {
  await pool.query(
    `INSERT INTO desk.users (id, openid, nickname, role)
     VALUES ('internal-admin-id', 'openid_admin', '管理员', 'admin')`,
  );
  await pool.query(
    `INSERT INTO desk.users (id, openid, nickname)
     VALUES ('internal-u1-id', 'openid_u1', '玩家')`,
  );
  const started = await liveQuery.startRoom('openid_admin', 1);
  await liveQuery.joinGame('openid_u1', { gameId: started.gameId });
  await liveQuery.joinGame('openid_admin', { gameId: started.gameId });
  const given = await liveScore.giveScore('openid_admin', {
    gameId: started.gameId,
    receiverId: 'openid_u1',
    score: 5,
    opId: 'openid-op',
  });
  assert.equal(given.senderId, 'openid_admin');
  assert.equal(given.receiverId, 'openid_u1');
  assert.equal(
    given.scores.find((entry) => entry.userId === 'openid_u1')?.totalScore,
    5,
  );
  const snapshot = await liveQuery.getSnapshot('openid_u1', started.gameId);
  assert.equal(snapshot.masterId, 'openid_admin');
  assert.ok(snapshot.members.some((member) => member.userId === 'openid_u1'));
  assert.equal(snapshot.members.some((member) => member.userId === 'internal-u1-id'), false);
  await liveEnd.endGame('openid_admin', started.gameId);

  const detail = await historyService.getHistoryGame('openid_u1', started.gameId);
  assert.ok(detail.members.some((member) => member.userId === 'openid_u1'));
  assert.equal(detail.members.some((member) => member.userId === 'internal-u1-id'), false);
  assert.deepEqual(historyDomain.validateHistoryDetail(detail), []);
  assert.equal(detail.contentHash, historyDomain.hashHistoryContent(detail));

  const users = await adminHistory.adminListHistoryUsers('openid_admin', {});
  assert.ok(users.items.some((item) => item.id === 'openid_u1'));
  assert.equal(users.items.some((item) => item.id === 'internal-u1-id'), false);
});

test('历史四表 UPDATE/DELETE/TRUNCATE 拒绝，visibility 可正常更新', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['admin', 'u1']);
  const mutations: Array<[string, string]> = [
    ['history_games', 'UPDATE desk.history_games SET game_name = game_name'],
    ['history_games', 'DELETE FROM desk.history_games'],
    ['history_games', 'TRUNCATE desk.history_games CASCADE'],
    ['history_members', 'UPDATE desk.history_members SET name = name'],
    ['history_members', 'DELETE FROM desk.history_members'],
    ['history_members', 'TRUNCATE desk.history_members CASCADE'],
    ['history_records', 'UPDATE desk.history_records SET score = score'],
    ['history_records', 'DELETE FROM desk.history_records'],
    ['history_records', 'TRUNCATE desk.history_records CASCADE'],
    ['history_feed_events', 'UPDATE desk.history_feed_events SET payload = payload'],
    ['history_feed_events', 'DELETE FROM desk.history_feed_events'],
    ['history_feed_events', 'TRUNCATE desk.history_feed_events CASCADE'],
  ];
  for (const [, sql] of mutations) {
    await assert.rejects(pool.query(sql), (error: unknown) => assertPgError(error, '55000'));
  }
  const visibility = await historyService.setHistoryVisibility('u1', game.gameId, false);
  assert.equal(visibility.changed, true);
  assert.equal(visibility.visible, false);
  const directUpdate = await pool.query(
    'UPDATE desk.history_visibility SET visible = true WHERE owner_user_id = $1 AND game_id = $2',
    ['u1', game.gameId],
  );
  assert.equal(directUpdate.rowCount, 1);
  const liveZeros = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM desk.history_visibility WHERE visible = true',
  );
  assert.equal(liveZeros.rows[0]?.count, '1');
});

test('结束对局原子生成历史、个人事件和 Outbox，重复完成返回原结果且唯一约束生效', async () => {
  await setupUsers();
  const gameId = await startAndJoin(1, ['admin', 'u1', 'u2']);
  const first = await liveScore.giveScore('admin', {
    gameId,
    receiverId: 'u1',
    score: 40,
    opId: 'op-1',
  });
  const refund = await liveScore.refundScore('admin', {
    gameId,
    recordId: first.change.kind === 'give' ? first.change.record.recordId : '',
  });
  assert.equal(refund.scores.find((score) => score.userId === 'admin')?.totalScore, 0);
  const second = await liveScore.giveScore('admin', {
    gameId,
    receiverId: 'u1',
    score: 25,
    opId: 'op-2',
  });
  assert.equal(second.recordsLength, 2);
  const ended = await liveEnd.endGame('admin', gameId);
  assert.equal(ended.alreadyEnded, false);
  assert.equal(ended.completionSeq, '1');
  assert.equal(ended.revision, '8');
  const live = await pool.query<{ status: number; revision: string; completion_seq: string }>(
    'SELECT status, revision, completion_seq FROM desk.live_games WHERE id = $1',
    [gameId],
  );
  assert.equal(live.rows[0]?.status, 2);
  assert.equal(live.rows[0]?.revision, '8');
  assert.equal(live.rows[0]?.completion_seq, '1');

  const detail = await historyService.getHistoryGame('u1', gameId);
  assert.deepEqual(historyDomain.validateHistoryDetail(detail), []);
  assert.equal(detail.participantCount, 3);
  assert.equal(detail.recordCount, 2);
  assert.equal(detail.members.find((member) => member.userId === 'admin')?.finalScore, -25);
  assert.equal(detail.members.find((member) => member.userId === 'u1')?.finalScore, 25);
  assert.equal(detail.records[0]?.isRefunded, true);
  assert.equal(detail.contentHash, historyDomain.hashHistoryContent(detail));

  const counts = await pool.query<{
    games: string;
    members: string;
    records: string;
    events: string;
    outbox: string;
  }>(
    `SELECT
       (SELECT count(*)::text FROM desk.history_games) AS games,
       (SELECT count(*)::text FROM desk.history_members) AS members,
       (SELECT count(*)::text FROM desk.history_records) AS records,
       (SELECT count(*)::text FROM desk.history_feed_events) AS events,
       (SELECT count(*)::text FROM desk.outbox_messages) AS outbox`,
  );
  assert.deepEqual(counts.rows[0], {
    games: '1',
    members: '4',
    records: '2',
    events: '3',
    outbox: '3',
  });

  const again = await liveEnd.endGame('admin', gameId);
  assert.equal(again.alreadyEnded, true);
  assert.equal(again.completionSeq, '1');
  assert.equal(again.revision, '8');
  const afterAgain = await pool.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM desk.history_games',
  );
  assert.equal(afterAgain.rows[0]?.count, '1');

  await assert.rejects(
    pool.query(
      `INSERT INTO desk.history_games
         (game_id, completion_seq, room_no, game_name, master_id, schema_version,
          final_revision, participant_count, record_count, ended_at, content_hash)
       VALUES ('dup-seq', '1', 1, '重复序号', 'admin', 1, '1', 0, 0, now(), $1)`,
      ['0'.repeat(64)],
    ),
    (error: unknown) => assertPgError(error, '23505'),
  );

  const headBefore = await pool.query<{ last_event_seq: string }>(
    'SELECT last_event_seq FROM desk.history_stream_state WHERE id = 1',
  );
  await assert.rejects(
    pool.query(
      `INSERT INTO desk.history_feed_events
         (user_id, event_type, game_id, schema_version, payload, dedupe_key)
       VALUES ('u1', 'game_completed', $1, 1, '{}'::jsonb, 'duplicate-event')`,
      [gameId],
    ),
    (error: unknown) => assertPgError(error, '23505'),
  );
  const headAfter = await pool.query<{ last_event_seq: string }>(
    'SELECT last_event_seq FROM desk.history_stream_state WHERE id = 1',
  );
  assert.equal(headAfter.rows[0]?.last_event_seq, headBefore.rows[0]?.last_event_seq);

  await assert.rejects(
    pool.query(
      `INSERT INTO desk.outbox_messages
         (topic, recipient_user_id, game_id, completion_seq, dedupe_key, payload)
       VALUES ('live.gameEnded', 'u1', $1, '1', $2, '{}'::jsonb)`,
      [gameId, `game_ended:${gameId}:u1`],
    ),
    (error: unknown) => assertPgError(error, '23505'),
  );
  await assert.rejects(
    pool.query(
      `INSERT INTO desk.history_records
         (game_id, record_id, sender_id, receiver_id, score, sbs, sas, rbs, ras, created_at)
       VALUES ($1, 'bad-fk', 'ghost', 'u1', 10, 0, -10, 0, 10, now())`,
      [gameId],
    ),
    (error: unknown) => assertPgError(error, '23503'),
  );
});

test('并发结束只生成一份历史，结束与给分并发保持串行一致', async () => {
  await setupUsers();
  const gameId = await startAndJoin(1, ['admin', 'u1', 'u2']);
  await liveScore.giveScore('admin', {
    gameId,
    receiverId: 'u1',
    score: 10,
    opId: 'concurrent-setup',
  });
  const results = await Promise.all([
    liveEnd.endGame('admin', gameId),
    liveEnd.endGame('admin', gameId),
    liveEnd.endGame('admin', gameId),
  ]);
  assert.equal(results.filter((item) => !item.alreadyEnded).length, 1);
  assert.equal(results.filter((item) => item.alreadyEnded).length, 2);
  assert.deepEqual(new Set(results.map((item) => item.completionSeq)), new Set(['1']));
  const counts = await pool.query<{ games: string; events: string; outbox: string }>(
    `SELECT
       (SELECT count(*)::text FROM desk.history_games) AS games,
       (SELECT count(*)::text FROM desk.history_feed_events) AS events,
       (SELECT count(*)::text FROM desk.outbox_messages) AS outbox`,
  );
  assert.deepEqual(counts.rows[0], { games: '1', events: '3', outbox: '3' });

  const raceGameId = await startAndJoin(2, ['admin', 'u1']);
  const [giveResult, endResult] = await Promise.allSettled([
    liveScore.giveScore('admin', {
      gameId: raceGameId,
      receiverId: 'u1',
      score: 15,
      opId: 'race-op',
    }),
    liveEnd.endGame('admin', raceGameId),
  ]);
  assert.equal(endResult.status, 'fulfilled');
  if (endResult.status !== 'fulfilled') throw new Error('end result unavailable');
  assert.ok(endResult.value.completionSeq);
  const detail = await historyService.getHistoryGame('admin', raceGameId);
  if (giveResult.status === 'fulfilled') {
    assert.equal(detail.recordCount, 1);
    assert.equal(detail.members.find((member) => member.userId === 'admin')?.finalScore, -15);
    assert.equal(detail.members.find((member) => member.userId === 'u1')?.finalScore, 15);
  } else {
    assert.equal(giveResult.reason instanceof errors.BizError, true);
    assert.equal(detail.recordCount, 0);
  }
  assert.equal(detail.finalRevision, endResult.value.revision);
  assert.equal(detail.completionSeq, endResult.value.completionSeq);
});

test('结束空房间不写历史并删除对局，有真实用户的无流水对局仍保留历史', async () => {
  await setupUsers();
  const emptyGameId = (await liveQuery.startRoom('admin', 1)).gameId;
  const ended = await liveEnd.endGame('admin', emptyGameId);
  assert.equal(ended.alreadyEnded, false);
  assert.equal(ended.completionSeq, null);
  const live = await pool.query('SELECT 1 FROM desk.live_games WHERE id = $1', [emptyGameId]);
  assert.equal(live.rowCount, 0);
  const cleared = await pool.query<{
    games: string;
    members: string;
    records: string;
    events: string;
    outbox: string;
    liveGames: string;
    liveMembers: string;
  }>(
    `SELECT
       (SELECT count(*)::text FROM desk.history_games) AS games,
       (SELECT count(*)::text FROM desk.history_members) AS members,
       (SELECT count(*)::text FROM desk.history_records) AS records,
       (SELECT count(*)::text FROM desk.history_feed_events) AS events,
       (SELECT count(*)::text FROM desk.outbox_messages) AS outbox,
       (SELECT count(*)::text FROM desk.live_games) AS "liveGames",
       (SELECT count(*)::text FROM desk.live_members) AS "liveMembers"`,
  );
  assert.deepEqual(cleared.rows[0], {
    games: '0',
    members: '0',
    records: '0',
    events: '0',
    outbox: '0',
    liveGames: '0',
    liveMembers: '0',
  });

  const restarted = await liveQuery.startRoom('admin', 1);
  assert.notEqual(restarted.gameId, emptyGameId);
  await liveQuery.joinGame('admin', { gameId: restarted.gameId });
  const kept = await liveEnd.endGame('admin', restarted.gameId);
  assert.equal(kept.completionSeq, '1');
  const counts = await pool.query<{ games: string; events: string; outbox: string }>(
    `SELECT
       (SELECT count(*)::text FROM desk.history_games) AS games,
       (SELECT count(*)::text FROM desk.history_feed_events) AS events,
       (SELECT count(*)::text FROM desk.outbox_messages) AS outbox`,
  );
  assert.deepEqual(counts.rows[0], { games: '1', events: '1', outbox: '1' });
});

test('迁移 005 清理已有空历史与已结束空房间并保留真实用户历史', async () => {
  await setupUsers();
  const kept = await createCompletedGame(1, ['admin', 'u1']);
  const endedAt = new Date().toISOString();
  await pool.query(
    `INSERT INTO desk.live_games
       (id, room_no, status, game_name, master_id, revision, completion_seq, create_time, end_time)
     VALUES ('empty-ended', 3, 2, '四楼', 'admin', 2, 99, $1, $1)`,
    [endedAt],
  );
  await pool.query(
    `INSERT INTO desk.live_members (game_id, user_id, name, total_score, is_tai_ban)
     VALUES ('empty-ended', '888888888888888888888888', '台板', 0, true)`,
  );
  await pool.query(
    `INSERT INTO desk.history_games
       (game_id, completion_seq, room_no, game_name, master_id, schema_version,
        final_revision, participant_count, record_count, ended_at, content_hash)
     VALUES ('empty-history', 100, 3, '四楼', 'admin', 1, 2, 0, 0, $1, $2)`,
    [endedAt, '0'.repeat(64)],
  );
  await pool.query(
    `INSERT INTO desk.history_members
       (game_id, user_id, name, final_score, is_participant, is_tai_ban, joined_at)
     VALUES ('empty-history', '888888888888888888888888', '台板', 0, false, true, $1)`,
    [endedAt],
  );
  await pool.query(
    `INSERT INTO desk.history_visibility (owner_user_id, game_id, visible)
     VALUES ('admin', 'empty-history', true)`,
  );
  await pool.query(
    `INSERT INTO desk.history_feed_events
       (user_id, event_type, game_id, schema_version, payload, dedupe_key)
     VALUES ('admin', 'game_completed', 'empty-history', 1, '{}'::jsonb, 'empty-event')`,
  );
  await pool.query(
    `INSERT INTO desk.outbox_messages
       (topic, recipient_user_id, game_id, completion_seq, dedupe_key, payload)
     VALUES ('live.gameEnded', 'admin', 'empty-history', 100, 'empty-outbox', '{}'::jsonb)`,
  );

  const sql = readFileSync(
    new URL('../migrations/005_drop_empty_histories.sql', import.meta.url),
    'utf8',
  );
  await pool.query(sql);

  const remaining = await pool.query<{
    liveGames: string;
    historyGames: string;
    historyMembers: string;
    historyVisibility: string;
    historyEvents: string;
    outbox: string;
  }>(
    `SELECT
       (SELECT count(*)::text FROM desk.live_games) AS "liveGames",
       (SELECT count(*)::text FROM desk.history_games) AS "historyGames",
       (SELECT count(*)::text FROM desk.history_members WHERE game_id = 'empty-history') AS "historyMembers",
       (SELECT count(*)::text FROM desk.history_visibility WHERE game_id = 'empty-history') AS "historyVisibility",
       (SELECT count(*)::text FROM desk.history_feed_events WHERE game_id = 'empty-history') AS "historyEvents",
       (SELECT count(*)::text FROM desk.outbox_messages WHERE game_id = 'empty-history') AS outbox`,
  );
  assert.deepEqual(remaining.rows[0], {
    liveGames: '1',
    historyGames: '1',
    historyMembers: '0',
    historyVisibility: '0',
    historyEvents: '0',
    outbox: '0',
  });
  const keptDetail = await historyService.getHistoryGame('admin', kept.gameId);
  assert.deepEqual(historyDomain.validateHistoryDetail(keptDetail), []);
  await assert.rejects(
    pool.query('DELETE FROM desk.history_games'),
    (error: unknown) => assertPgError(error, '55000'),
  );
});

test('eventSeq 由状态行锁串行分配，未提交序号对外不可见', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['admin', 'u1', 'u2']);
  const head = await pool.query<{ last_event_seq: string }>(
    'SELECT last_event_seq FROM desk.history_stream_state WHERE id = 1',
  );
  assert.equal(head.rows[0]?.last_event_seq, '3');

  const clientA = await pool.connect();
  const clientB = await pool.connect();
  try {
    await clientA.query('BEGIN');
    const aRes = await clientA.query<{ event_seq: string }>(
      `INSERT INTO desk.history_feed_events
         (user_id, event_type, game_id, schema_version, payload, dedupe_key)
       VALUES ('u1', 'history_hidden', $1, 1, $2::jsonb, 'tx-a') RETURNING event_seq`,
      [game.gameId, JSON.stringify({ gameId: game.gameId, visible: false })],
    );
    assert.equal(aRes.rows[0]?.event_seq, '4');

    const visibleHead = await pool.query<{ last_event_seq: string }>(
      'SELECT last_event_seq FROM desk.history_stream_state WHERE id = 1',
    );
    assert.equal(visibleHead.rows[0]?.last_event_seq, '3');
    const whileOpen = await historyService.syncHistory('u1', { cursor: '0' });
    assert.equal(whileOpen.snapshotCursor, '3');
    assert.deepEqual(
      whileOpen.events.map((event) => event.eventSeq),
      ['2'],
    );

    await clientB.query('BEGIN');
    const bPromise = clientB.query<{ event_seq: string }>(
      `INSERT INTO desk.history_feed_events
         (user_id, event_type, game_id, schema_version, payload, dedupe_key)
       VALUES ('u2', 'history_hidden', $1, 1, $2::jsonb, 'tx-b') RETURNING event_seq`,
      [game.gameId, JSON.stringify({ gameId: game.gameId, visible: false })],
    );
    const blocked = await Promise.race([
      bPromise.then(() => 'done'),
      delay(150).then(() => 'blocked'),
    ]);
    assert.equal(blocked, 'blocked');

    await clientA.query('COMMIT');
    const bRes = await bPromise;
    assert.equal(bRes.rows[0]?.event_seq, '5');
    await clientB.query('COMMIT');
  } finally {
    await clientA.query('ROLLBACK').catch(() => undefined);
    await clientB.query('ROLLBACK').catch(() => undefined);
    clientA.release();
    clientB.release();
  }

  const afterCommit = await historyService.syncHistory('u1', { cursor: '3' });
  assert.equal(afterCommit.snapshotCursor, '5');
  assert.deepEqual(
    afterCommit.events.map((event) => event.eventSeq),
    ['4'],
  );
  assert.equal(afterCommit.nextCursor, '5');
  assert.equal(afterCommit.hasMore, false);
  const forU2 = await historyService.syncHistory('u2', { cursor: '3' });
  assert.deepEqual(
    forU2.events.map((event) => event.eventSeq),
    ['5'],
  );
});

test('历史同步分页固定 snapshotCursor、幂等重放、处理 reset 与跨用户事件', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['u1', 'u2']);
  for (let i = 0; i < 5; i += 1) {
    await historyService.setHistoryVisibility('u1', game.gameId, i % 2 === 1);
  }
  const first = await historyService.syncHistory('u1', { cursor: '0', limit: 2 });
  assert.equal(first.snapshotCursor, '7');
  assert.deepEqual(
    first.events.map((event) => event.eventSeq),
    ['1', '3'],
  );
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, '3');

  await historyService.setHistoryVisibility('u1', game.gameId, true);
  const pageParams = {
    cursor: first.nextCursor,
    snapshotCursor: first.snapshotCursor,
    limit: 2,
  };
  const second = await historyService.syncHistory('u1', pageParams);
  const secondReplay = await historyService.syncHistory('u1', pageParams);
  assert.deepEqual(
    second.events.map((event) => event.eventSeq),
    ['4', '5'],
  );
  assert.deepEqual(second, secondReplay);
  assert.equal(second.hasMore, true);

  const third = await historyService.syncHistory('u1', {
    cursor: second.nextCursor,
    snapshotCursor: first.snapshotCursor,
    limit: 2,
  });
  assert.deepEqual(
    third.events.map((event) => event.eventSeq),
    ['6', '7'],
  );
  assert.equal(third.hasMore, false);
  assert.equal(third.nextCursor, '7');

  const nextRound = await historyService.syncHistory('u1', { cursor: '7' });
  assert.equal(nextRound.snapshotCursor, '8');
  assert.deepEqual(
    nextRound.events.map((event) => event.eventSeq),
    ['8'],
  );
  assert.equal(nextRound.nextCursor, '8');

  const noEvents = await historyService.syncHistory('u1', { cursor: '8' });
  assert.deepEqual(noEvents.events, []);
  assert.equal(noEvents.nextCursor, '8');
  assert.equal(noEvents.hasMore, false);

  await historyService.setHistoryVisibility('u2', game.gameId, false);
  const onlyOtherUser = await historyService.syncHistory('u1', { cursor: '8' });
  assert.equal(onlyOtherUser.snapshotCursor, '9');
  assert.deepEqual(onlyOtherUser.events, []);
  assert.equal(onlyOtherUser.nextCursor, '9');
  assert.equal(onlyOtherUser.hasMore, false);

  const ahead = await historyService.syncHistory('u1', { cursor: '10' });
  assert.equal(ahead.resetRequired, true);
  assert.equal(ahead.nextCursor, '0');
  const snapshotAhead = await historyService.syncHistory('u1', {
    cursor: '0',
    snapshotCursor: '10',
  });
  assert.equal(snapshotAhead.resetRequired, true);
  const snapshotBeforeCursor = await historyService.syncHistory('u1', {
    cursor: '8',
    snapshotCursor: '7',
  });
  assert.equal(snapshotBeforeCursor.resetRequired, true);
  await assert.rejects(
    historyService.syncHistory('u1', { cursor: '01' }),
    (error: unknown) => assertBizError(error, 201),
  );
});

test('Outbox 失败退避、租约恢复与最终失败均为至少一次传递', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['admin', 'u1']);
  const firstFail = await outbox.processOutboxOnce(10, () => {
    throw new Error('network down');
  });
  assert.equal(firstFail, 2);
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
  assert.equal(deliveredCount, 2);
  assert.equal(deliveredIds.length, 2);
  const deliveredRows = await pool.query<{ attempts: number; delivered_at: Date | null }>(
    'SELECT attempts, delivered_at FROM desk.outbox_messages ORDER BY id',
  );
  for (const row of deliveredRows.rows) {
    assert.equal(row.attempts, 2);
    assert.notEqual(row.delivered_at, null);
  }

  await pool.query(
    `INSERT INTO desk.outbox_messages
       (topic, recipient_user_id, game_id, completion_seq, dedupe_key, payload)
     VALUES ('live.gameEnded', 'u1', $1, $2, 'crash-recovery', $3::jsonb)`,
    [game.gameId, game.completionSeq, JSON.stringify({ revision: game.revision })],
  );
  const claimed = await outbox.claimOutboxBatch(1);
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0]?.attempts, 1);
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

  await pool.query(
    `INSERT INTO desk.outbox_messages
       (topic, recipient_user_id, game_id, completion_seq, dedupe_key, payload, attempts)
     VALUES ('live.gameEnded', 'u1', $1, $2, 'final-failure', $3::jsonb, $4)`,
    [
      game.gameId,
      game.completionSeq,
      JSON.stringify({ revision: game.revision }),
      outbox.OUTBOX_MAX_ATTEMPTS - 1,
    ],
  );
  await outbox.processOutboxOnce(1, () => {
    throw new Error('still down');
  });
  const finalRow = await pool.query<{ attempts: number; failed_at: Date | null; delivered_at: Date | null }>(
    `SELECT attempts, failed_at, delivered_at FROM desk.outbox_messages WHERE dedupe_key = 'final-failure'`,
  );
  assert.equal(finalRow.rows[0]?.attempts, outbox.OUTBOX_MAX_ATTEMPTS);
  assert.notEqual(finalRow.rows[0]?.failed_at, null);
  assert.equal(finalRow.rows[0]?.delivered_at, null);
  assert.equal(
    await outbox.processOutboxOnce(10, () => undefined),
    0,
  );
});

test('普通用户历史隔离、管理员独立查询、筛选与角色实时撤销', async () => {
  await setupUsers();
  const game1 = await createCompletedGame(1, ['admin', 'u1'], 10);
  const game2 = await createCompletedGame(2, ['u1', 'u2'], 20);

  await assert.rejects(
    historyService.getHistoryGame('u3', game1.gameId),
    (error: unknown) => assertBizError(error, 205),
  );
  await assert.rejects(
    historyService.setHistoryVisibility('u3', game1.gameId, false),
    (error: unknown) => assertBizError(error, 205),
  );
  const forbiddenVisibility = await pool.query(
    `SELECT 1 FROM desk.history_visibility WHERE owner_user_id = 'u3'`,
  );
  assert.equal(forbiddenVisibility.rowCount, 0);

  await assert.rejects(
    historyService.getHistoryGame('admin', game2.gameId),
    (error: unknown) => assertBizError(error, 205),
  );
  const adminDetail = await adminHistory.adminGetHistoryGame('admin', game2.gameId);
  assert.equal(adminDetail.gameId, game2.gameId);
  assert.ok(Date.parse(adminDetail.startedAt) <= Date.parse(adminDetail.endedAt));

  await historyService.setHistoryVisibility('u1', game1.gameId, false);
  const all = await adminHistory.adminListHistory('admin', {});
  assert.deepEqual(
    all.items.map((item) => item.gameId),
    [game2.gameId, game1.gameId],
  );
  assert.equal(all.items[0]?.userScore, null);
  assert.ok(Date.parse(all.items[0]?.startedAt ?? '') <= Date.parse(all.items[0]?.endedAt ?? ''));
  assert.equal(all.items[0]?.members.length, 3);

  const byUser = await adminHistory.adminListHistory('admin', { userId: 'u1' });
  assert.equal(byUser.items.length, 2);
  assert.equal(byUser.items.find((item) => item.gameId === game1.gameId)?.userScore, 10);
  assert.equal(byUser.items.find((item) => item.gameId === game2.gameId)?.userScore, -20);

  const byScore = await adminHistory.adminListHistory('admin', {
    userId: 'u1',
    minScore: 0,
    maxScore: 10,
  });
  assert.deepEqual(
    byScore.items.map((item) => item.gameId),
    [game1.gameId],
  );
  await assert.rejects(
    adminHistory.adminListHistory('admin', { minScore: 0 }),
    (error: unknown) => assertBizError(error, 201),
  );
  const byRoom = await adminHistory.adminListHistory('admin', { roomNo: 2 });
  assert.deepEqual(
    byRoom.items.map((item) => item.gameId),
    [game2.gameId],
  );
  const before = await adminHistory.adminListHistory('admin', {
    beforeCompletionSeq: game2.completionSeq,
  });
  assert.deepEqual(
    before.items.map((item) => item.gameId),
    [game1.gameId],
  );
  const byEndedFrom = await adminHistory.adminListHistory('admin', {
    endedFrom: game2.endedAt,
  });
  assert.deepEqual(
    byEndedFrom.items.map((item) => item.gameId),
    [game2.gameId],
  );
  const byEndedTo = await adminHistory.adminListHistory('admin', {
    endedTo: game1.endedAt,
  });
  assert.deepEqual(
    byEndedTo.items.map((item) => item.gameId),
    [game1.gameId],
  );
  const limited = await adminHistory.adminListHistory('admin', { limit: 1 });
  assert.equal(limited.items.length, 1);
  assert.equal(limited.hasMore, true);
  assert.equal(limited.nextBeforeCompletionSeq, game2.completionSeq);

  const users = await adminHistory.adminListHistoryUsers('admin', { limit: 10 });
  const u1 = users.items.find((item) => item.id === 'u1');
  assert.equal(u1?.totalNum, 2);
  assert.equal(u1?.totalScore, -10);

  await assert.rejects(
    adminHistory.adminListHistory('u1', {}),
    (error: unknown) => assertBizError(error, 201),
  );
  await pool.query(`UPDATE desk.users SET role = 'user' WHERE id = 'admin'`);
  await assert.rejects(
    adminHistory.adminListHistory('admin', {}),
    (error: unknown) => assertBizError(error, 201),
  );
  await assert.rejects(
    adminHistory.adminGetHistoryGame('admin', game2.gameId),
    (error: unknown) => assertBizError(error, 201),
  );
  await assert.rejects(
    adminHistory.adminListHistoryUsers('admin', {}),
    (error: unknown) => assertBizError(error, 201),
  );
  const stillParticipant = await historyService.getHistoryGame('admin', game1.gameId);
  assert.equal(stillParticipant.gameId, game1.gameId);
});

test('历史哈希与账本损坏会被拒绝，不会返回错误详情', async () => {
  await setupUsers();
  const game = await createCompletedGame(1, ['admin', 'u1']);
  const good = await adminHistory.adminGetHistoryGame('admin', game.gameId);
  assert.deepEqual(historyDomain.validateHistoryDetail(good), []);
  assert.equal(good.contentHash, historyDomain.hashHistoryContent(good));

  await pool.query(
    `INSERT INTO desk.history_games
       (game_id, completion_seq, room_no, game_name, master_id, schema_version,
        final_revision, participant_count, record_count, ended_at, content_hash)
     VALUES ('bad-hash', '999', 1, '哈希损坏', 'u1', 1, '1', 1, 0, now(), $1)`,
    ['0'.repeat(64)],
  );
  await pool.query(
    `INSERT INTO desk.history_members
       (game_id, user_id, name, final_score, is_participant, joined_at)
     VALUES ('bad-hash', 'u1', '阿茶', 0, true, now())`,
  );
  await assert.rejects(
    adminHistory.adminGetHistoryGame('admin', 'bad-hash'),
    /contentHash mismatch/,
  );

  const badMembers = [
    {
      userId: 'u1',
      name: '阿茶',
      avatarUrl: null,
      color: null,
      finalScore: 5,
      isParticipant: true,
      isOnlooker: false,
      isVirtual: false,
      isTaiBan: false,
      joinedAt: '2026-01-01T00:00:00.000Z',
      leftAt: null,
      leftReason: null,
    },
    {
      userId: 'u2',
      name: '茶友乙',
      avatarUrl: null,
      color: null,
      finalScore: -5,
      isParticipant: true,
      isOnlooker: false,
      isVirtual: false,
      isTaiBan: false,
      joinedAt: '2026-01-01T00:00:00.000Z',
      leftAt: null,
      leftReason: null,
    },
  ];
  const badContentHash = historyDomain.hashHistoryContent({
    schemaVersion: 1,
    gameId: 'bad-ledger',
    roomNo: 1,
    gameName: '账本损坏',
    completionSeq: '1000',
    finalRevision: '2',
    endedAt: '2026-01-01T01:00:00.000Z',
    participantCount: 2,
    recordCount: 0,
    members: badMembers,
    records: [],
  });
  await pool.query(
    `INSERT INTO desk.history_games
       (game_id, completion_seq, room_no, game_name, master_id, schema_version,
        final_revision, participant_count, record_count, ended_at, content_hash)
     VALUES ('bad-ledger', '1000', 1, '账本损坏', 'u1', 1, '2', 2, 0, $1, $2)`,
    ['2026-01-01T01:00:00.000Z', badContentHash],
  );
  await pool.query(
    `INSERT INTO desk.history_members
       (game_id, user_id, name, final_score, is_participant, joined_at)
     VALUES ('bad-ledger', 'u1', '阿茶', 5, true, $1),
            ('bad-ledger', 'u2', '茶友乙', -5, true, $1)`,
    ['2026-01-01T00:00:00.000Z'],
  );
  await assert.rejects(
    adminHistory.adminGetHistoryGame('admin', 'bad-ledger'),
    /ledger mismatch/,
  );
  assert.equal(historyCore.HISTORY_DETAIL_SCHEMA_VERSION, 1);
});

test('getSnapshot 使用单一 REPEATABLE READ 快照，不混用提交后的版本', async () => {
  await setupUsers();
  const gameId = await startAndJoin(1, ['admin', 'u1']);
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
    receiverId: 'u1',
    score: 10,
    opId: 'isolation-give',
  });
  gate.resolve();
  const { before, after } = await snapshotPromise;
  assert.equal(before.revision, '3');
  assert.equal(after.revision, '3');
  assert.equal(before.members.find((member) => member.userId === 'admin')?.totalScore, 0);
  assert.equal(after.members.find((member) => member.userId === 'admin')?.totalScore, 0);
  const current = await liveQuery.getSnapshot('admin', gameId);
  assert.equal(current.revision, '4');
  assert.equal(current.members.find((member) => member.userId === 'admin')?.totalScore, -10);
});

test('getMyRooms 返回全部进行中房间快照，按房间编号升序并排除被踢、退出与已结束', async () => {
  await setupUsers();
  await insertUser('outsider', 'user', '局外');

  const empty = await liveQuery.getMyRooms('u1');
  assert.deepEqual(empty.rooms, []);
  await assert.rejects(
    liveQuery.getMyRooms('missing-user'),
    (error: unknown) => assertBizError(error, 203),
  );

  const room3 = await liveQuery.startRoom('admin', 3);
  await liveQuery.joinGame('u1', { gameId: room3.gameId });
  const room1 = await liveQuery.startRoom('admin', 1);
  await liveQuery.joinGame('admin', { gameId: room1.gameId });
  await liveQuery.joinGame('u1', { gameId: room1.gameId });
  await liveQuery.joinGame('u2', { gameId: room1.gameId });
  await liveManage.setOnlookers('admin', room1.gameId, ['u2'], []);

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
  assert.equal(mine.rooms[0]?.members.find((member) => member.userId === 'u2')?.isOnlooker, true);

  const onlookerRooms = await liveQuery.getMyRooms('u2');
  assert.deepEqual(
    onlookerRooms.rooms.map((room) => room.gameId),
    [room1.gameId],
  );
  assert.equal(
    onlookerRooms.rooms[0]?.members.find((member) => member.userId === 'u2')?.isOnlooker,
    true,
  );

  const adminRooms = await liveQuery.getMyRooms('admin');
  assert.deepEqual(
    adminRooms.rooms.map((room) => room.gameId),
    [room1.gameId],
  );
  assert.equal(adminRooms.rooms[0]?.viewerRole, 'admin');

  const outsiderRooms = await liveQuery.getMyRooms('outsider');
  assert.deepEqual(outsiderRooms.rooms, []);

  await liveManage.kickMembers('admin', room1.gameId, ['u2']);
  assert.deepEqual((await liveQuery.getMyRooms('u2')).rooms, []);

  await liveQuery.joinGame('u3', { gameId: room3.gameId });
  assert.deepEqual(
    (await liveQuery.getMyRooms('u3')).rooms.map((room) => room.gameId),
    [room3.gameId],
  );
  await pool.query(
    `UPDATE desk.live_members
     SET left_at = now(), left_reason = 'left'
     WHERE game_id = $1 AND user_id = 'u3'`,
    [room3.gameId],
  );
  assert.deepEqual((await liveQuery.getMyRooms('u3')).rooms, []);

  await liveEnd.endGame('admin', room3.gameId);
  const endedRooms = await liveQuery.getMyRooms('u1');
  assert.deepEqual(
    endedRooms.rooms.map((room) => room.gameId),
    [room1.gameId],
  );
});

test('迁移 009 已清理历史旧表且保留当前业务表', async () => {
  const legacy = await pool.query<{
    desks: string | null;
    desk_members: string | null;
    score_records: string | null;
    hidden_desks: string | null;
  }>(
    `SELECT
       to_regclass('desk.desks')::text AS desks,
       to_regclass('desk.desk_members')::text AS desk_members,
       to_regclass('desk.score_records')::text AS score_records,
       to_regclass('desk.hidden_desks')::text AS hidden_desks`,
  );
  assert.deepEqual(legacy.rows[0], {
    desks: null,
    desk_members: null,
    score_records: null,
    hidden_desks: null,
  });
  const current = await pool.query<{ users: string | null; live_games: string | null; history_games: string | null }>(
    `SELECT
       to_regclass('desk.users')::text AS users,
       to_regclass('desk.live_games')::text AS live_games,
       to_regclass('desk.history_games')::text AS history_games`,
  );
  assert.deepEqual(current.rows[0], {
    users: 'desk.users',
    live_games: 'desk.live_games',
    history_games: 'desk.history_games',
  });
});

test('TCP v4 RPC 与实时推送保持相同 revision，覆盖鉴权、给分、退分、结束、踢人与权限实时校验', async () => {
  await setupUsers();
  const realtime = realtimeModule.createRealtimeServer();
  const address = await realtime.listen(0);
  assert.equal(address.family, 'IPv6');
  const tcpHost = '::1';
  const tcpPort = address.port;
  const clients: TcpFrameClient[] = [];
  let requestSeq = 0;

  async function request(
    client: TcpFrameClient,
    path: string,
    data: Record<string, unknown> = {},
  ): Promise<{ code: number; msg: string; data: unknown; encoding?: string }> {
    requestSeq += 1;
    const id = `rpc-${requestSeq}`;
    client.send({ type: 'req', protocolVersion: 4, id, path, data });
    const frame = await client.next((item) => item.type === 'res' && item.id === id);
    assert.equal(frame.protocolVersion, 4);
    assert.equal(frame.id, id);
    return frame as unknown as { code: number; msg: string; data: unknown; encoding?: string };
  }

  async function openRpc(token?: string): Promise<TcpFrameClient> {
    const client = new TcpFrameClient(tcpHost, tcpPort);
    clients.push(client);
    await client.open();
    if (token) {
      client.send({ type: 'auth', protocolVersion: 4, token });
      const authOk = await client.next((frame) => frame.type === 'authOk');
      assert.equal(authOk.protocolVersion, 4);
    }
    return client;
  }

  try {
    const publicClient = await openRpc();
    const unauth = await request(publicClient, '/live/getRooms', {});
    assert.equal(unauth.code, 202);
    assert.equal(unauth.data, null);
    const unauthMyRooms = await request(publicClient, '/live/getMyRooms', {});
    assert.equal(unauthMyRooms.code, 202);
    assert.equal(unauthMyRooms.data, null);
    const unknownPath = await request(publicClient, '/not/exists', {});
    assert.equal(unknownPath.code, 201);
    assert.equal(unknownPath.msg, '接口不存在');
    assert.equal(unknownPath.data, null);

    async function login(id: string): Promise<string> {
      const res = await request(publicClient, '/user/login', { code: id });
      assert.equal(res.code, 200);
      return (res.data as { jwttoken: string }).jwttoken;
    }

    const adminToken = await login('admin');
    const u1Token = await login('u1');
    const u2Token = await login('u2');
    const u3Token = await login('u3');

    const mismatch = new TcpFrameClient(tcpHost, tcpPort);
    clients.push(mismatch);
    await mismatch.open();
    mismatch.send({ type: 'auth', protocolVersion: 1, token: u1Token });
    const mismatchClose = await mismatch.next((frame) => frame.type === 'close');
    assert.equal(mismatchClose.protocolVersion, 4);
    assert.equal(mismatchClose.code, 4402);
    await mismatch.waitForClose();

    const badToken = new TcpFrameClient(tcpHost, tcpPort);
    clients.push(badToken);
    await badToken.open();
    badToken.send({ type: 'auth', protocolVersion: 4, token: 'bad' });
    const badClose = await badToken.next((frame) => frame.type === 'close');
    assert.equal(badClose.protocolVersion, 4);
    assert.equal(badClose.code, 4401);
    await badToken.waitForClose();

    const ws = await openRpc(u1Token);
    const adminClient = await openRpc(adminToken);
    const u2Client = await openRpc(u2Token);
    const u3Client = await openRpc(u3Token);
    ws.send({ type: 'ping', protocolVersion: 4 });
    const pong = await ws.next((frame) => frame.type === 'pong');
    assert.equal(pong.protocolVersion, 4);

    const reauth = await openRpc(u1Token);
    reauth.send({ type: 'auth', protocolVersion: 4, token: u2Token });
    const reauthOk = await reauth.next((frame) => frame.type === 'authOk');
    assert.equal(reauthOk.userId, 'u2');
    const reauthInfo = await request(reauth, '/user/getUserInfo', {});
    assert.equal(reauthInfo.code, 200);
    assert.equal((reauthInfo.data as { openid: string }).openid, 'u2');

    const [info1, info2] = await Promise.all([
      request(ws, '/user/getUserInfo', {}),
      request(u2Client, '/user/getUserInfo', {}),
    ]);
    assert.equal((info1.data as { openid: string }).openid, 'u1');
    assert.equal((info2.data as { openid: string }).openid, 'u2');

    const pngBase64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const upload = await request(ws, '/user/uploadAvatar', {
      data: `data:image/png;base64,${pngBase64}`,
    });
    assert.equal(upload.code, 200);
    assert.match((upload.data as { url: string }).url, /\/static\/avatars\/[a-f0-9]{24}\.png$/);

    const invite = await request(adminClient, '/live/getInviteCode', { roomNo: 1 });
    assert.equal(invite.code, 200);
    assert.equal(invite.encoding, 'base64');
    assert.equal(typeof invite.data, 'string');
    assert.equal(
      Buffer.from(invite.data as string, 'base64').subarray(0, 4).toString('hex'),
      '89504e47',
    );
    const deniedInvite = await request(ws, '/live/getInviteCode', { roomNo: 1 });
    assert.equal(deniedInvite.code, 201);
    assert.equal(deniedInvite.data, null);
    assert.equal(deniedInvite.encoding, undefined);

    const startRes = await request(adminClient, '/live/startRoom', { roomNo: 1 });
    assert.equal(startRes.code, 200);
    const gameId = (startRes.data as { gameId: string }).gameId;
    await request(adminClient, '/live/join', { gameId });
    await request(ws, '/live/join', { gameId });
    const joinU2 = await request(u2Client, '/live/join', { gameId });
    assert.equal(joinU2.code, 200);
    const joinRevision = (joinU2.data as { revision: string }).revision;
    const roomsRes = await request(adminClient, '/live/getRooms', {});
    assert.equal(roomsRes.code, 200);
    const roomOne = (
      roomsRes.data as {
        rooms: Array<{
          roomNo: number;
          active: { members: Array<{ userId: string; totalScore: number }> } | null;
        }>;
      }
    ).rooms.find((room) => room.roomNo === 1);
    assert.deepEqual(
      roomOne?.active?.members.map((member) => member.userId).sort(),
      ['888888888888888888888888', 'admin', 'u1', 'u2'],
    );
    assert.equal(
      roomOne?.active?.members.every((member) => member.totalScore === 0),
      true,
    );
    const myRooms = await request(ws, '/live/getMyRooms', {});
    assert.equal(myRooms.code, 200);
    assert.deepEqual(
      (myRooms.data as { rooms: Array<{ gameId: string; roomNo: number }> }).rooms.map(
        (room) => ({ gameId: room.gameId, roomNo: room.roomNo }),
      ),
      [{ gameId, roomNo: 1 }],
    );
    const outsiderMyRooms = await request(u3Client, '/live/getMyRooms', {});
    assert.equal(outsiderMyRooms.code, 200);
    assert.deepEqual((outsiderMyRooms.data as { rooms: unknown[] }).rooms, []);
    const structure = await ws.next(
      (frame) =>
        frame.type === 'live.structureChanged' &&
        frame.gameId === gameId &&
        frame.revision === joinRevision,
    );
    assert.equal(structure.revision, joinRevision);

    const giveRes = await request(adminClient, '/live/giveScore', {
      gameId,
      receiverId: 'u1',
      score: 10,
      opId: 'ws-op-1',
    });
    assert.equal(giveRes.code, 200);
    const giveData = giveRes.data as {
      revision: string;
      duplicate: boolean;
      change: { kind: string; record?: { recordId: string } };
      scores: Array<{ userId: string; totalScore: number }>;
    };
    const scoresFrame = await ws.next(
      (frame) =>
        frame.type === 'live.scores' &&
        frame.gameId === gameId &&
        frame.revision === giveData.revision,
    );
    assert.equal(scoresFrame.protocolVersion, 4);
    assert.equal(scoresFrame.cause, 'give');
    assert.deepEqual(scoresFrame.scores, giveData.scores);
    assert.equal(scoresFrame.revision, giveData.revision);
    assert.equal(giveData.change.record?.recordId, (scoresFrame.change as { record?: { recordId: string } }).record?.recordId);

    const duplicateRes = await request(adminClient, '/live/giveScore', {
      gameId,
      receiverId: 'u1',
      score: 10,
      opId: 'ws-op-1',
    });
    const duplicateData = duplicateRes.data as { duplicate: boolean; revision: string };
    assert.equal(duplicateData.duplicate, true);
    assert.equal(duplicateData.revision, giveData.revision);

    const refundRes = await request(adminClient, '/live/refundScore', {
      gameId,
      recordId: giveData.change.record?.recordId ?? '',
    });
    assert.equal(refundRes.code, 200);
    const refundData = refundRes.data as { revision: string; cause: string };
    const refundFrame = await ws.next(
      (frame) =>
        frame.type === 'live.scores' &&
        frame.gameId === gameId &&
        frame.revision === refundData.revision,
    );
    assert.equal(refundFrame.cause, 'refund');
    assert.equal(refundData.revision !== giveData.revision, true);

    const visitorDetail = await request(u3Client, '/history/getGame', { gameId });
    assert.equal(visitorDetail.code, 205);

    const endRes = await request(adminClient, '/live/endGame', { gameId });
    assert.equal(endRes.code, 200);
    const endData = endRes.data as { revision: string; completionSeq: string };
    const afterEndMyRooms = await request(ws, '/live/getMyRooms', {});
    assert.equal(afterEndMyRooms.code, 200);
    assert.deepEqual((afterEndMyRooms.data as { rooms: unknown[] }).rooms, []);
    assert.equal(await outbox.processOutboxOnce(), 3);
    const endedFrame = await ws.next(
      (frame) => frame.type === 'live.gameEnded' && frame.gameId === gameId,
    );
    assert.equal(endedFrame.protocolVersion, 4);
    assert.equal(endedFrame.revision, endData.revision);
    assert.equal(endedFrame.completionSeq, endData.completionSeq);

    const syncRes = await request(ws, '/history/sync', { cursor: '0' });
    assert.equal(syncRes.code, 200);
    const syncData = syncRes.data as {
      events: Array<{ eventType: string; payload: { contentHash: string } }>;
    };
    const completedEvent = syncData.events.find((event) => event.eventType === 'game_completed');
    assert.ok(completedEvent);
    const detailRes = await request(ws, '/history/getGame', { gameId });
    assert.equal(detailRes.code, 200);
    const detail = detailRes.data as { contentHash: string; gameId: string };
    assert.equal(completedEvent.payload.contentHash, detail.contentHash);
    assert.equal(
      historyDomain.hashHistoryContent(detail as unknown as import('../src/types.js').HistoryDetail),
      detail.contentHash,
    );

    const adminList = await request(adminClient, '/admin/history/list', { roomNo: 1 });
    assert.equal(adminList.code, 200);
    assert.equal((adminList.data as { items: unknown[] }).items.length, 1);

    const kickStart = await request(adminClient, '/live/startRoom', { roomNo: 2 });
    assert.equal(kickStart.code, 200);
    const kickGameId = (kickStart.data as { gameId: string }).gameId;
    await request(adminClient, '/live/join', { gameId: kickGameId });
    await request(ws, '/live/join', { gameId: kickGameId });
    await request(u2Client, '/live/join', { gameId: kickGameId });
    const kickRes = await request(adminClient, '/live/kickMembers', {
      gameId: kickGameId,
      kickIdArr: ['u2'],
    });
    assert.equal(kickRes.code, 200);
    const kickData = kickRes.data as { revision: string };
    const kicked = await u2Client.next(
      (frame) => frame.type === 'live.kicked' && frame.gameId === kickGameId,
    );
    assert.equal(kicked.revision, kickData.revision);
    assert.equal(kicked.protocolVersion, 4);

    await pool.query(`UPDATE desk.users SET role = 'user' WHERE id = 'admin'`);
    const revokedAdmin = await request(adminClient, '/admin/history/list', {});
    assert.equal(revokedAdmin.code, 201);
  } finally {
    for (const client of clients) client.close();
    await realtime.close();
  }
});

test('TCP v4 注销响应送达后关闭该用户认证连接，其他连接保持可用', async () => {
  await setupUsers();
  await insertUser('u4', 'user', '注销用户');
  const realtime = realtimeModule.createRealtimeServer();
  const address = await realtime.listen(0);
  const tcpHost = '::1';
  const tcpPort = address.port;
  const clients: TcpFrameClient[] = [];
  let requestSeq = 0;

  async function request(
    client: TcpFrameClient,
    path: string,
    data: Record<string, unknown> = {},
  ): Promise<{ code: number; msg: string; data: unknown }> {
    requestSeq += 1;
    const id = `logoff-${requestSeq}`;
    client.send({ type: 'req', protocolVersion: 4, id, path, data });
    const frame = await client.next((item) => item.type === 'res' && item.id === id);
    return frame as unknown as { code: number; msg: string; data: unknown };
  }

  async function openRpc(token: string): Promise<TcpFrameClient> {
    const client = new TcpFrameClient(tcpHost, tcpPort);
    clients.push(client);
    await client.open();
    client.send({ type: 'auth', protocolVersion: 4, token });
    await client.next((frame) => frame.type === 'authOk');
    return client;
  }

  try {
    const publicClient = new TcpFrameClient(tcpHost, tcpPort);
    clients.push(publicClient);
    await publicClient.open();
    const login = async (code: string): Promise<string> => {
      const res = await request(publicClient, '/user/login', { code });
      assert.equal(res.code, 200);
      return (res.data as { jwttoken: string }).jwttoken;
    };
    const u4Token = await login('u4');
    const u1Token = await login('u1');
    const u4Client = await openRpc(u4Token);
    const u4Second = await openRpc(u4Token);
    const u1Client = await openRpc(u1Token);

    const logoff = await request(u4Client, '/user/logOff', {});
    assert.equal(logoff.code, 200);
    assert.deepEqual(logoff.data, {});
    await u4Client.waitForClose();
    await u4Second.waitForClose();

    const u1StillWorks = await request(u1Client, '/user/getUserInfo', {});
    assert.equal(u1StillWorks.code, 200);
    assert.equal((u1StillWorks.data as { openid: string }).openid, 'u1');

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
      await new Promise((resolve) => setTimeout(resolve, 20));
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
      '成功请求应以路径与客户端 IP 写入连接日志',
    );

    const deleted = await pool.query<{ deleted_at: Date | null }>(
      'SELECT deleted_at FROM desk.users WHERE id = $1',
      ['u4'],
    );
    assert.ok(deleted.rows[0]?.deleted_at);
    const loginAgain = await request(publicClient, '/user/login', { code: 'u4' });
    assert.equal(loginAgain.code, 203);
  } finally {
    for (const client of clients) client.close();
    await realtime.close();
  }
});

test('管理台数据库查询只读、受控更新、版本冲突与审计', async () => {
  const { DatabaseBrowser } = await import('../src/admin/database-browser.js');
  await setupUsers();
  const browser = new DatabaseBrowser(pool, true);
  const tables = await browser.listTables();
  const users = tables.find((table) => table.name === 'users');
  assert.ok(users);
  assert.deepEqual(users.writableFields, ['nickname', 'province', 'city']);
  assert.equal(users.canUpdate, true);
  const ledger = tables.find((table) => table.name === 'live_records');
  assert.ok(ledger);
  assert.equal(ledger.canUpdate, false);

  const query = await browser.query('users', {
    pageSize: 25,
    offset: 0,
    sort: { column: 'nickname', direction: 'asc' },
    filters: [{ column: 'nickname', op: 'contains', value: '阿' }],
  });
  const target = query.rows.find((row) => row.values.id === 'u1');
  assert.ok(target);
  assert.match(target.version ?? '', /^\d+$/);

  await assert.rejects(
    browser.query('users', {
      pageSize: 25,
      offset: 0,
      filters: [{ column: 'not_a_column', op: 'eq', value: 'x' }],
    }),
    (error: unknown) => (error as { status?: number }).status === 400,
  );

  const updated = await browser.update(
    'users',
    {
      pk: { id: 'u1' },
      version: target.version ?? '',
      changes: { nickname: '新昵称', province: '浙江' },
    },
    'admin',
  );
  assert.equal(updated.values.nickname, '新昵称');
  assert.equal(updated.values.province, '浙江');
  const stored = await pool.query<{ nickname: string; province: string }>(
    'SELECT nickname, province FROM desk.users WHERE id = $1',
    ['u1'],
  );
  assert.equal(stored.rows[0]?.nickname, '新昵称');
  assert.equal(stored.rows[0]?.province, '浙江');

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

  await assert.rejects(
    browser.update(
      'users',
      {
        pk: { id: 'u1' },
        version: updated.version ?? '',
        changes: { role: 'admin' },
      },
      'admin',
    ),
    (error: unknown) => (error as { code?: string }).code === 'FIELD_NOT_WRITABLE',
  );

  await assert.rejects(
    browser.update(
      'live_games',
      { pk: { id: 'x' }, version: '1', changes: { game_name: 'x' } },
      'admin',
    ),
    (error: unknown) => (error as { code?: string }).code === 'TABLE_READ_ONLY',
  );

  const audit = await browser.listAudit(10);
  assert.equal(audit[0]?.tableName, 'users');
  assert.deepEqual(audit[0]?.changedColumns, ['nickname', 'province']);
  assert.deepEqual(audit[0]?.rowKey, { id: 'u1' });
  const auditValues = await pool.query<{ columns: string[] }>(
    "SELECT array_agg(column_name::text) AS columns FROM information_schema.columns WHERE table_schema = 'desk' AND table_name = 'admin_audit_log'",
  );
  assert.equal(auditValues.rows[0]?.columns.includes('changed_values'), false);
});

test('管理台语音缓存只读检查能发现缺失与孤儿文件', async () => {
  const { mkdir, unlink, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { VoiceCacheInspector } = await import('../src/admin/voice-cache.js');
  await setupUsers();
  await voiceService.generateUserVoice('u1');
  const clips = await pool.query<{ dialect: string; path: string }>(
    "SELECT dialect, path FROM desk.user_voice_clips WHERE user_id = 'u1' ORDER BY dialect",
  );
  assert.equal(clips.rowCount, 4);
  const removed = clips.rows[0];
  assert.ok(removed);
  await unlink(removed.path);
  const voiceDir = join(process.env.STATIC_DIR ?? '', 'voice', 'putonghua');
  await mkdir(voiceDir, { recursive: true });
  const orphanPath = join(voiceDir, `orphan-${Date.now()}.mp3`);
  await writeFile(orphanPath, Buffer.from('orphan'));

  const inspector = new VoiceCacheInspector(
    {
      enabled: true,
      host: '127.0.0.1',
      port: 3200,
      databaseUrl: process.env.DATABASE_URL ?? '',
      username: 'admin',
      passwordHash: 'unused',
      dbWrites: false,
      staticDir: process.env.STATIC_DIR ?? '',
      assetsDir: process.cwd(),
      apiMetricsSocket: '',
      sysmonSocket: '',
      voiceVersion: 'edge-test',
    },
    pool,
  );
  const status = await inspector.get();
  assert.equal(status.available, true);
  assert.equal(status.counts.healthy, 3);
  assert.equal(status.counts.missing, 1);
  assert.ok(status.orphans.files >= 1);
  assert.equal(status.totals.records, 4);
});
