import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { TAIBAN_USER_ID } from '../src/ids.js';

const SCHEMA_VERSION = 1;
const TAIBAN_OPENID = 'system:taiban';

class MigrationError extends Error {}

interface Options {
  sourceUrl: string;
  targetUrl: string;
  yes: boolean;
  dryRun: boolean;
  skipVoiceClips: boolean;
  skipOutbox: boolean;
  skipAuditLog: boolean;
}

interface SourceCounts {
  users: number;
  rooms: number;
  sessions: number;
  members: number;
  events: number;
  feed: number;
  visibility: number;
  outbox: number;
  voiceClips: number;
  auditLog: number;
}

interface TargetCounts {
  users: number;
  rooms: number;
  sessions: number;
  members: number;
  events: number;
  feed: number;
  visibility: number;
  outbox: number;
  voiceClips: number;
  auditLog: number;
}

function parseArgs(argv: string[]): Options {
  let sourceUrl = process.env.SOURCE_DATABASE_URL?.trim() ?? '';
  let targetUrl = process.env.TARGET_DATABASE_URL?.trim() ?? '';
  let yes = false;
  let dryRun = false;
  let skipVoiceClips = false;
  let skipOutbox = false;
  let skipAuditLog = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--source-url') {
      sourceUrl = argv[i + 1]?.trim() ?? '';
      i += 1;
    } else if (arg === '--target-url') {
      targetUrl = argv[i + 1]?.trim() ?? '';
      i += 1;
    } else if (arg === '--yes') {
      yes = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--skip-voice-clips') {
      skipVoiceClips = true;
    } else if (arg === '--skip-outbox') {
      skipOutbox = true;
    } else if (arg === '--skip-audit-log') {
      skipAuditLog = true;
    } else {
      throw new MigrationError(`未知参数：${arg}`);
    }
  }

  if (!sourceUrl) {
    throw new MigrationError(
      '缺少源库连接串：设置 SOURCE_DATABASE_URL 或传入 --source-url <url>',
    );
  }
  if (!targetUrl) {
    throw new MigrationError(
      '缺少目标库连接串：设置 TARGET_DATABASE_URL 或传入 --target-url <url>',
    );
  }
  if (!yes && !dryRun) {
    throw new MigrationError(
      '数据迁移会写入目标库，确认目标库为空且已备份后传入 --yes（可先用 --dry-run 预览）',
    );
  }
  return {
    sourceUrl,
    targetUrl,
    yes,
    dryRun,
    skipVoiceClips,
    skipOutbox,
    skipAuditLog,
  };
}

function schemaChecksum(): string {
  const schemaPath = resolve(
    process.env.DB_SCHEMA_PATH ?? join(process.cwd(), 'db', 'schema.sql'),
  );
  return createHash('sha256').update(readFileSync(schemaPath, 'utf8'), 'utf8').digest('hex');
}

async function serverIdentity(client: pg.Client): Promise<string> {
  const res = await client.query<{ db: string; addr: string | null; port: number | null }>(
    `SELECT current_database()::text AS db,
            inet_server_addr()::text AS addr,
            inet_server_port()::int AS port`,
  );
  const row = res.rows[0];
  return `${row?.addr ?? 'local'}:${row?.port ?? ''}/${row?.db ?? ''}`;
}

async function assertSourceSupported(
  source: pg.Client,
  options: Options,
): Promise<void> {
  const resolved: Record<string, string[]> = {
    users: ['id', 'openid', 'nickname', 'avatar_url', 'role', 'deleted_at', 'created_at', 'updated_at'],
    rooms: ['room_no', 'label', 'enabled', 'created_at'],
    sessions: [
      'id',
      'room_no',
      'status',
      'name',
      'master_id',
      'revision',
      'completion_seq',
      'started_at',
      'ended_at',
    ],
    session_members: [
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
    ],
    score_events: [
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
    ],
    session_feed_events: [
      'event_seq',
      'user_id',
      'event_type',
      'session_id',
      'schema_version',
      'payload',
      'dedupe_key',
      'created_at',
    ],
    session_visibility: ['owner_user_id', 'session_id', 'visible', 'hidden_at', 'updated_at'],
    session_stream_state: ['id', 'last_completion_seq', 'last_event_seq'],
  };
  if (!options.skipOutbox) {
    resolved.outbox_messages = [
      'id',
      'topic',
      'recipient_user_id',
      'session_id',
      'completion_seq',
      'dedupe_key',
      'payload',
      'attempts',
      'available_at',
      'locked_until',
      'delivered_at',
      'failed_at',
      'last_error',
      'created_at',
    ];
  }
  if (!options.skipVoiceClips) {
    resolved.user_voice_clips = [
      'user_id',
      'dialect',
      'sanitized_name',
      'name_hash',
      'voice_version',
      'status',
      'path',
      'bytes',
      'updated_at',
    ];
  }
  if (!options.skipAuditLog) {
    resolved.admin_audit_log = [
      'id',
      'occurred_at',
      'actor',
      'action',
      'table_name',
      'row_key',
      'changed_columns',
      'outcome',
    ];
  }

  const columnsRes = await source.query<{ table_name: string; column_name: string }>(
    `SELECT table_name, column_name
     FROM information_schema.columns
     WHERE table_schema = 'desk'`,
  );
  const columns = new Set(
    columnsRes.rows.map((row) => `${row.table_name}.${row.column_name}`),
  );
  const missing: string[] = [];
  for (const [table, names] of Object.entries(resolved)) {
    for (const name of names) {
      if (!columns.has(`${table}.${name}`)) missing.push(`${table}.${name}`);
    }
  }
  if (missing.length > 0) {
    throw new MigrationError(
      `源库结构不受支持，缺少字段：${missing.slice(0, 12).join(', ')}${missing.length > 12 ? ' ...' : ''}`,
    );
  }
}

async function readSourceCounts(source: pg.Client): Promise<SourceCounts> {
  const res = await source.query<Record<keyof SourceCounts, string>>(
    `SELECT
       (SELECT count(*)::text FROM desk.users) AS users,
       (SELECT count(*)::text FROM desk.rooms) AS rooms,
       (SELECT count(*)::text FROM desk.sessions) AS sessions,
       (SELECT count(*)::text FROM desk.session_members) AS members,
       (SELECT count(*)::text FROM desk.score_events) AS events,
       (SELECT count(*)::text FROM desk.session_feed_events) AS feed,
       (SELECT count(*)::text FROM desk.session_visibility) AS visibility,
       (SELECT count(*)::text FROM desk.outbox_messages) AS "outbox",
       (SELECT count(*)::text FROM desk.user_voice_clips) AS "voiceClips",
       (SELECT count(*)::text FROM desk.admin_audit_log) AS "auditLog"`,
  );
  const row = res.rows[0];
  if (!row) throw new MigrationError('无法读取源库统计');
  return {
    users: Number(row.users),
    rooms: Number(row.rooms),
    sessions: Number(row.sessions),
    members: Number(row.members),
    events: Number(row.events),
    feed: Number(row.feed),
    visibility: Number(row.visibility),
    outbox: Number(row.outbox),
    voiceClips: Number(row.voiceClips),
    auditLog: Number(row.auditLog),
  };
}

async function readTargetCounts(target: pg.Client): Promise<TargetCounts> {
  const res = await target.query<Record<keyof TargetCounts, string>>(
    `SELECT
       (SELECT count(*)::text FROM desk.users) AS users,
       (SELECT count(*)::text FROM desk.rooms) AS rooms,
       (SELECT count(*)::text FROM desk.sessions) AS sessions,
       (SELECT count(*)::text FROM desk.session_members) AS members,
       (SELECT count(*)::text FROM desk.score_events) AS events,
       (SELECT count(*)::text FROM desk.session_feed_events) AS feed,
       (SELECT count(*)::text FROM desk.session_visibility) AS visibility,
       (SELECT count(*)::text FROM desk.outbox_messages) AS "outbox",
       (SELECT count(*)::text FROM desk.user_voice_clips) AS "voiceClips",
       (SELECT count(*)::text FROM desk.admin_audit_log) AS "auditLog"`,
  );
  const row = res.rows[0];
  if (!row) throw new MigrationError('无法读取目标库统计');
  return {
    users: Number(row.users),
    rooms: Number(row.rooms),
    sessions: Number(row.sessions),
    members: Number(row.members),
    events: Number(row.events),
    feed: Number(row.feed),
    visibility: Number(row.visibility),
    outbox: Number(row.outbox),
    voiceClips: Number(row.voiceClips),
    auditLog: Number(row.auditLog),
  };
}

async function verifyTargetSchema(target: pg.Client): Promise<void> {
  const metaRes = await target.query<{ version: number; checksum: string }>(
    'SELECT version, checksum FROM desk.schema_meta WHERE id = 1',
  );
  const meta = metaRes.rows[0];
  if (!meta) throw new MigrationError('目标库缺少 desk.schema_meta 记录');
  if (meta.version !== SCHEMA_VERSION) {
    throw new MigrationError(`目标库 schema version 不一致：数据库 ${meta.version}，脚本 ${SCHEMA_VERSION}`);
  }
  const expectedChecksum = schemaChecksum();
  if (meta.checksum.trim() !== expectedChecksum) {
    throw new MigrationError(
      '目标库 schema checksum 与 db/schema.sql 不一致，请先用新基线初始化目标库',
    );
  }
  const stateRes = await target.query('SELECT 1 FROM desk.session_stream_state WHERE id = 1');
  if ((stateRes.rowCount ?? 0) === 0) {
    throw new MigrationError('目标库缺少 session_stream_state 行');
  }
  const seedRes = await target.query<{ openid: string }>(
    'SELECT openid FROM desk.users WHERE id = $1',
    [TAIBAN_USER_ID],
  );
  if (!seedRes.rows[0] || seedRes.rows[0].openid !== TAIBAN_OPENID) {
    throw new MigrationError('目标库缺少基线台板普通用户，请先按当前基线初始化目标库');
  }
}

async function assertTargetEmpty(target: pg.Client): Promise<void> {
  const counts = await readTargetCounts(target);
  const nonSeedUsers = await target.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM desk.users WHERE id <> $1',
    [TAIBAN_USER_ID],
  );
  const problems: string[] = [];
  if (Number(nonSeedUsers.rows[0]?.count ?? 0) > 0) problems.push('users 含非基线用户');
  for (const key of [
    'sessions',
    'members',
    'events',
    'feed',
    'visibility',
    'outbox',
    'voiceClips',
    'auditLog',
  ] as const) {
    if (counts[key] > 0) problems.push(`${key}=${counts[key]}`);
  }
  if (problems.length > 0) {
    throw new MigrationError(
      `目标库不是空白基线（${problems.join(', ')}）；请先重建空目标库再迁移`,
    );
  }
}

interface UserSourceRow {
  id: string;
  openid: string;
  nickname: string;
  avatar_url: string | null;
  role: string;
  deleted_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RoomSourceRow {
  room_no: number;
  label: string;
  enabled: boolean;
  created_at: Date | string;
}

interface SessionSourceRow {
  id: string;
  room_no: number;
  status: number;
  name: string;
  master_id: string;
  revision: string;
  completion_seq: string | null;
  started_at: Date | string;
  ended_at: Date | string | null;
}

interface MemberSourceRow {
  id: string;
  session_id: string;
  user_id: string | null;
  kind: string;
  state: string;
  name: string;
  avatar_url: string | null;
  color: string | null;
  joined_at: Date | string;
  left_at: Date | string | null;
}

interface ScoreEventSourceRow {
  id: string;
  session_id: string;
  kind: string;
  from_member_id: string;
  to_member_id: string;
  amount: number;
  refund_of: string | null;
  actor_user_id: string;
  op_id: string;
  created_at: Date | string;
}

interface FeedSourceRow {
  event_seq: string;
  user_id: string;
  event_type: string;
  session_id: string;
  schema_version: number;
  payload: unknown;
  dedupe_key: string;
  created_at: Date | string;
}

async function copyUsers(source: pg.Client, target: pg.Client): Promise<boolean> {
  const res = await source.query<UserSourceRow>(
    `SELECT id, openid, nickname, avatar_url, role, deleted_at, created_at, updated_at
     FROM desk.users
     ORDER BY created_at ASC, id ASC`,
  );
  let sourceHasTaiban = false;
  for (const row of res.rows) {
    if (!['user', 'admin', 'boss'].includes(row.role)) {
      throw new MigrationError(`源库用户 ${row.id} 的 role 非法：${row.role}`);
    }
    if (row.id === TAIBAN_USER_ID) {
      if (row.openid !== TAIBAN_OPENID) {
        throw new MigrationError('源库固定台板用户 ID 被其他 openid 占用');
      }
      sourceHasTaiban = true;
    } else if (row.openid === TAIBAN_OPENID) {
      throw new MigrationError('源库存在非固定 ID 的 system:taiban 用户，与目标基线冲突');
    }
  }

  for (const row of res.rows) {
    if (row.id === TAIBAN_USER_ID) {
      await target.query(
        `UPDATE desk.users
         SET openid = $2, nickname = $3, avatar_url = $4, role = $5,
             deleted_at = $6, created_at = $7, updated_at = $8
         WHERE id = $1`,
        [
          row.id,
          row.openid,
          row.nickname,
          row.avatar_url,
          row.role,
          row.deleted_at,
          row.created_at,
          row.updated_at,
        ],
      );
    } else {
      await target.query(
        `INSERT INTO desk.users
           (id, openid, nickname, avatar_url, role, deleted_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          row.id,
          row.openid,
          row.nickname,
          row.avatar_url,
          row.role,
          row.deleted_at,
          row.created_at,
          row.updated_at,
        ],
      );
    }
  }
  return sourceHasTaiban;
}

async function copyRooms(source: pg.Client, target: pg.Client): Promise<void> {
  const res = await source.query<RoomSourceRow>(
    'SELECT room_no, label, enabled, created_at FROM desk.rooms ORDER BY room_no ASC',
  );
  await target.query('DELETE FROM desk.rooms');
  for (const row of res.rows) {
    await target.query(
      `INSERT INTO desk.rooms (room_no, label, enabled, created_at)
       VALUES ($1, $2, $3, $4)`,
      [row.room_no, row.label, row.enabled, row.created_at],
    );
  }
}

async function copySessionMember(
  target: pg.Client,
  row: MemberSourceRow,
): Promise<void> {
  let kind = row.kind;
  let userId = row.user_id;
  if (kind === 'taiban') {
    kind = 'player';
    userId = TAIBAN_USER_ID;
  }
  if (kind === 'player' || kind === 'onlooker') {
    if (userId === null) throw new MigrationError(`成员 ${row.id} 缺少 user_id`);
  } else if (kind === 'virtual') {
    if (userId !== null) throw new MigrationError(`虚拟成员 ${row.id} 不应含 user_id`);
  } else {
    throw new MigrationError(`成员 ${row.id} 的 kind 非法：${row.kind}`);
  }
  if (!['active', 'left', 'kicked'].includes(row.state)) {
    throw new MigrationError(`成员 ${row.id} 的 state 非法：${row.state}`);
  }
  await target.query(
    `INSERT INTO desk.session_members
       (id, session_id, user_id, kind, state, name, avatar_url, color, joined_at, left_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      row.id,
      row.session_id,
      userId,
      kind,
      row.state,
      row.name,
      row.avatar_url,
      row.color,
      row.joined_at,
      row.left_at,
    ],
  );
}

async function copySessions(source: pg.Client, target: pg.Client): Promise<void> {
  const res = await source.query<SessionSourceRow>(
    `SELECT id, room_no, status, name, master_id, revision, completion_seq,
            started_at, ended_at
     FROM desk.sessions
     ORDER BY started_at ASC, id ASC`,
  );
  // 先处理已结束场次，每条临时以 status=1 写入成员/事件后立即冻结为 status=2；
  // 这样既不会违反同一房间只能有一个进行中场次的唯一索引，也能通过 score_events 的插入守卫。
  const ended = res.rows.filter((row) => row.status === 2);
  const active = res.rows.filter((row) => row.status === 1);
  for (const row of res.rows) {
    if (row.status !== 1 && row.status !== 2) {
      throw new MigrationError(`场次 ${row.id} 的 status 非法：${row.status}`);
    }
  }

  for (const session of [...ended, ...active]) {
    await target.query(
      `INSERT INTO desk.sessions
         (id, room_no, status, name, master_id, revision, completion_seq,
          started_at, ended_at)
       VALUES ($1, $2, 1, $3, $4, $5, NULL, $6, NULL)`,
      [
        session.id,
        session.room_no,
        session.name,
        session.master_id,
        session.revision,
        session.started_at,
      ],
    );

    const membersRes = await source.query<MemberSourceRow>(
      `SELECT id, session_id, user_id, kind, state, name, avatar_url, color,
              joined_at, left_at
       FROM desk.session_members
       WHERE session_id = $1
       ORDER BY joined_at ASC, id ASC`,
      [session.id],
    );
    for (const member of membersRes.rows) {
      await copySessionMember(target, member);
    }

    const eventsRes = await source.query<ScoreEventSourceRow>(
      `SELECT id::text AS id, session_id, kind, from_member_id, to_member_id,
              amount, refund_of::text AS refund_of, actor_user_id, op_id, created_at
       FROM desk.score_events
       WHERE session_id = $1
       ORDER BY id ASC`,
      [session.id],
    );
    for (const event of eventsRes.rows) {
      await target.query(
        `INSERT INTO desk.score_events
           (id, session_id, kind, from_member_id, to_member_id, amount,
            refund_of, actor_user_id, op_id, created_at)
         OVERRIDING SYSTEM VALUE
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          event.id,
          event.session_id,
          event.kind,
          event.from_member_id,
          event.to_member_id,
          event.amount,
          event.refund_of,
          event.actor_user_id,
          event.op_id,
          event.created_at,
        ],
      );
    }

    if (session.status === 2) {
      await target.query(
        `UPDATE desk.sessions
         SET status = 2, ended_at = $2, completion_seq = $3
         WHERE id = $1`,
        [session.id, session.ended_at, session.completion_seq],
      );
    }
  }

  await target.query(
    `SELECT setval(
       pg_get_serial_sequence('desk.score_events', 'id'),
       COALESCE((SELECT max(id) FROM desk.score_events), 1),
       EXISTS (SELECT 1 FROM desk.score_events)
     )`,
  );
}

async function copyFeedAndState(source: pg.Client, target: pg.Client): Promise<void> {
  const feedRes = await source.query<FeedSourceRow>(
    `SELECT event_seq::text AS event_seq, user_id, event_type, session_id,
            schema_version, payload, dedupe_key, created_at
     FROM desk.session_feed_events
     ORDER BY event_seq ASC`,
  );
  for (const event of feedRes.rows) {
    await target.query(
      `INSERT INTO desk.session_feed_events
         (user_id, event_type, session_id, schema_version, payload, dedupe_key, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [
        event.user_id,
        event.event_type,
        event.session_id,
        event.schema_version,
        JSON.stringify(event.payload),
        event.dedupe_key,
        event.created_at,
      ],
    );
  }

  const stateRes = await source.query<{
    last_completion_seq: string;
    last_event_seq: string;
  }>(
    `SELECT last_completion_seq::text AS last_completion_seq,
            last_event_seq::text AS last_event_seq
     FROM desk.session_stream_state WHERE id = 1`,
  );
  const state = stateRes.rows[0];
  if (!state) throw new MigrationError('源库缺少 session_stream_state 行');
  await target.query(
    `UPDATE desk.session_stream_state
     SET last_completion_seq = GREATEST(
           $1::bigint,
           (SELECT COALESCE(max(completion_seq), 0) FROM desk.sessions)
         ),
         last_event_seq = GREATEST(
           $2::bigint,
           (SELECT COALESCE(max(event_seq), 0) FROM desk.session_feed_events)
         )
     WHERE id = 1`,
    [state.last_completion_seq, state.last_event_seq],
  );
}

async function copyVisibility(source: pg.Client, target: pg.Client): Promise<void> {
  const res = await source.query<{
    owner_user_id: string;
    session_id: string;
    visible: boolean;
    hidden_at: Date | string | null;
    updated_at: Date | string;
  }>(
    `SELECT owner_user_id, session_id, visible, hidden_at, updated_at
     FROM desk.session_visibility
     ORDER BY owner_user_id ASC, session_id ASC`,
  );
  for (const row of res.rows) {
    await target.query(
      `INSERT INTO desk.session_visibility
         (owner_user_id, session_id, visible, hidden_at, updated_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [row.owner_user_id, row.session_id, row.visible, row.hidden_at, row.updated_at],
    );
  }
}

async function copyOutbox(source: pg.Client, target: pg.Client): Promise<void> {
  const res = await source.query<{
    id: string;
    topic: string;
    recipient_user_id: string;
    session_id: string;
    completion_seq: string;
    dedupe_key: string;
    payload: unknown;
    attempts: number;
    available_at: Date | string;
    locked_until: Date | string | null;
    delivered_at: Date | string | null;
    failed_at: Date | string | null;
    last_error: string | null;
    created_at: Date | string;
  }>(
    `SELECT id::text AS id, topic, recipient_user_id, session_id,
            completion_seq::text AS completion_seq, dedupe_key, payload, attempts,
            available_at, locked_until, delivered_at, failed_at, last_error, created_at
     FROM desk.outbox_messages
     ORDER BY id ASC`,
  );
  for (const row of res.rows) {
    await target.query(
      `INSERT INTO desk.outbox_messages
         (id, topic, recipient_user_id, session_id, completion_seq, dedupe_key,
          payload, attempts, available_at, locked_until, delivered_at, failed_at,
          last_error, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14)`,
      [
        row.id,
        row.topic,
        row.recipient_user_id,
        row.session_id,
        row.completion_seq,
        row.dedupe_key,
        JSON.stringify(row.payload),
        row.attempts,
        row.available_at,
        row.locked_until,
        row.delivered_at,
        row.failed_at,
        row.last_error,
        row.created_at,
      ],
    );
  }
  await target.query(
    `SELECT setval(
       pg_get_serial_sequence('desk.outbox_messages', 'id'),
       COALESCE((SELECT max(id) FROM desk.outbox_messages), 1),
       EXISTS (SELECT 1 FROM desk.outbox_messages)
     )`,
  );
}

async function copyVoiceClips(source: pg.Client, target: pg.Client): Promise<void> {
  const res = await source.query<{
    user_id: string;
    dialect: string;
    sanitized_name: string;
    name_hash: string;
    voice_version: string;
    status: string;
    path: string;
    bytes: number;
    updated_at: Date | string;
  }>(
    `SELECT user_id, dialect, sanitized_name, name_hash, voice_version,
            status, path, bytes, updated_at
     FROM desk.user_voice_clips
     ORDER BY user_id ASC, dialect ASC`,
  );
  for (const row of res.rows) {
    await target.query(
      `INSERT INTO desk.user_voice_clips
         (user_id, dialect, sanitized_name, name_hash, voice_version,
          status, path, bytes, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        row.user_id,
        row.dialect,
        row.sanitized_name,
        row.name_hash,
        row.voice_version,
        row.status,
        row.path,
        row.bytes,
        row.updated_at,
      ],
    );
  }
}

async function copyAuditLog(source: pg.Client, target: pg.Client): Promise<void> {
  const res = await source.query<{
    id: string;
    occurred_at: Date | string;
    actor: string;
    action: string;
    table_name: string;
    row_key: unknown;
    changed_columns: string[];
    outcome: string;
  }>(
    `SELECT id::text AS id, occurred_at, actor, action, table_name,
            row_key, changed_columns, outcome
     FROM desk.admin_audit_log
     ORDER BY id ASC`,
  );
  for (const row of res.rows) {
    await target.query(
      `INSERT INTO desk.admin_audit_log
         (id, occurred_at, actor, action, table_name, row_key, changed_columns, outcome)
       OVERRIDING SYSTEM VALUE
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::text[], $8)`,
      [
        row.id,
        row.occurred_at,
        row.actor,
        row.action,
        row.table_name,
        JSON.stringify(row.row_key),
        row.changed_columns,
        row.outcome,
      ],
    );
  }
  await target.query(
    `SELECT setval(
       pg_get_serial_sequence('desk.admin_audit_log', 'id'),
       COALESCE((SELECT max(id) FROM desk.admin_audit_log), 1),
       EXISTS (SELECT 1 FROM desk.admin_audit_log)
     )`,
  );
}

async function verifyCounts(
  sourceCounts: SourceCounts,
  target: pg.Client,
  options: Options,
  sourceHasTaiban: boolean,
): Promise<TargetCounts> {
  const targetCounts = await readTargetCounts(target);
  const expectedUsers = sourceCounts.users + (sourceHasTaiban ? 0 : 1);
  const checks: Array<[keyof TargetCounts, number]> = [
    ['users', expectedUsers],
    ['rooms', sourceCounts.rooms],
    ['sessions', sourceCounts.sessions],
    ['members', sourceCounts.members],
    ['events', sourceCounts.events],
    ['feed', sourceCounts.feed],
    ['visibility', sourceCounts.visibility],
    ['outbox', options.skipOutbox ? 0 : sourceCounts.outbox],
    ['voiceClips', options.skipVoiceClips ? 0 : sourceCounts.voiceClips],
    ['auditLog', options.skipAuditLog ? 0 : sourceCounts.auditLog],
  ];
  const mismatch = checks.filter(([key, expected]) => targetCounts[key] !== expected);
  if (mismatch.length > 0) {
    throw new MigrationError(
      `迁移后行数校验失败：${mismatch
        .map(([key, expected]) => `${key} 期望 ${expected} 实际 ${targetCounts[key]}`)
        .join('，')}`,
    );
  }
  return targetCounts;
}

async function migrate(options: Options): Promise<void> {
  const source = new pg.Client({ connectionString: options.sourceUrl });
  const target = new pg.Client({ connectionString: options.targetUrl });
  await source.connect();
  await target.connect();
  try {
    await source.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await verifyTargetSchema(target);
    await assertSourceSupported(source, options);

    const sourceIdentity = await serverIdentity(source);
    const targetIdentity = await serverIdentity(target);
    if (sourceIdentity === targetIdentity) {
      throw new MigrationError(`源库与目标库是同一个数据库（${sourceIdentity}），已拒绝迁移`);
    }

    await assertTargetEmpty(target);
    const sourceCounts = await readSourceCounts(source);
    const sourceUsersRes = await source.query<{ id: string }>('SELECT id FROM desk.users');
    const sourceHasTaiban = sourceUsersRes.rows.some((row) => row.id === TAIBAN_USER_ID);

    if (options.dryRun) {
      console.log('dry-run: 源库与目标库校验通过，未写入任何数据');
      console.log(JSON.stringify({ source: sourceCounts, sourceHasTaiban }, null, 2));
      return;
    }

    await target.query('BEGIN');
    try {
      const copiedHasTaiban = await copyUsers(source, target);
      if (copiedHasTaiban !== sourceHasTaiban) {
        throw new MigrationError('台板用户识别结果不一致');
      }
      await copyRooms(source, target);
      await copySessions(source, target);
      await copyFeedAndState(source, target);
      await copyVisibility(source, target);
      if (!options.skipOutbox) await copyOutbox(source, target);
      if (!options.skipVoiceClips) await copyVoiceClips(source, target);
      if (!options.skipAuditLog) await copyAuditLog(source, target);
      const targetCounts = await verifyCounts(
        sourceCounts,
        target,
        options,
        sourceHasTaiban,
      );
      await target.query('COMMIT');
      console.log('data migration ok');
      console.log(JSON.stringify({ source: sourceCounts, target: targetCounts }, null, 2));
    } catch (error) {
      await target.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    await source.query('ROLLBACK').catch(() => undefined);
    await source.end().catch(() => undefined);
    await target.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  await migrate(options);
}

main().catch((error: unknown) => {
  const message =
    error instanceof MigrationError || error instanceof Error
      ? error.message
      : String(error);
  console.error('数据迁移失败：', message);
  process.exitCode = 1;
});
