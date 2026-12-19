import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import pg from 'pg';

/**
 * 语音 edge-2 原地结构升级：
 * 仅重建派生语音缓存表（user_voice_clips / voice_score_clips）并更新 schema_meta，
 * 保留 users、sessions、session_members、score_events、历史、可见性、outbox 与审计数据。
 * 不删除旧 STATIC_DIR/voice 文件；新路径为 voice/<variant>/<dialect>/<kind>/，旧文件不会被读取。
 */

const SCHEMA_VERSION = 1;
const SCHEMA_PATH = resolve(
  process.env.DB_SCHEMA_PATH ?? join(process.cwd(), 'db', 'schema.sql'),
);
const SCHEMA_SQL = readFileSync(SCHEMA_PATH, 'utf8');
const EXPECTED_CHECKSUM = createHash('sha256').update(SCHEMA_SQL, 'utf8').digest('hex');

const USER_VOICE_CLIPS_DDL = `
CREATE TABLE desk.user_voice_clips (
  user_id varchar(32) NOT NULL,
  dialect varchar(16) NOT NULL,
  voice_variant varchar(16) NOT NULL,
  kind varchar(16) NOT NULL CHECK (kind IN ('give', 'receive')),
  sanitized_name varchar(32) NOT NULL,
  name_hash varchar(64) NOT NULL,
  voice_version varchar(32) NOT NULL,
  status varchar(16) NOT NULL CHECK (status IN ('ready', 'failed')),
  path text NOT NULL,
  bytes integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dialect, voice_variant, kind)
)`;

const VOICE_SCORE_CLIPS_DDL = `
CREATE TABLE desk.voice_score_clips (
  dialect varchar(16) NOT NULL,
  voice_variant varchar(16) NOT NULL,
  score smallint NOT NULL CHECK (score BETWEEN 1 AND 99),
  voice_version varchar(32) NOT NULL,
  status varchar(16) NOT NULL CHECK (status IN ('ready', 'failed')),
  path text NOT NULL,
  bytes integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dialect, voice_variant, score)
)`;

const REQUIRED_TABLES = [
  'users',
  'rooms',
  'sessions',
  'session_members',
  'score_events',
  'session_feed_events',
  'session_visibility',
  'session_stream_state',
  'outbox_messages',
  'user_voice_clips',
  'admin_audit_log',
  'schema_meta',
] as const;

const PRESERVED_TABLES = [
  'users',
  'rooms',
  'sessions',
  'session_members',
  'score_events',
  'session_feed_events',
  'session_visibility',
  'outbox_messages',
  'admin_audit_log',
] as const;

interface Options {
  databaseUrl: string;
  yes: boolean;
  dryRun: boolean;
}

class UpgradeError extends Error {}

function parseArgs(argv: string[]): Options {
  let databaseUrl = process.env.DATABASE_URL?.trim() ?? '';
  let yes = false;
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--database-url') {
      databaseUrl = argv[i + 1]?.trim() ?? '';
      i += 1;
    } else if (arg === '--yes') {
      yes = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else {
      throw new UpgradeError(`未知参数：${arg}`);
    }
  }
  if (!databaseUrl) {
    throw new UpgradeError('缺少数据库连接串：设置 DATABASE_URL 或传入 --database-url <url>');
  }
  if (!yes && !dryRun) {
    throw new UpgradeError(
      '语音结构原地升级会重建派生语音缓存表。确认已停机并完成可恢复备份后传入 --yes（可先用 --dry-run 预览）',
    );
  }
  return { databaseUrl, yes, dryRun };
}

async function tableNames(client: pg.Client): Promise<Set<string>> {
  const res = await client.query<{ relname: string }>(
    `SELECT c.relname
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'desk' AND c.relkind IN ('r', 'p')`,
  );
  return new Set(res.rows.map((row) => row.relname));
}

async function columnNames(client: pg.Client, table: string): Promise<Set<string>> {
  const res = await client.query<{ column_name: string }>(
    `SELECT column_name
     FROM information_schema.columns
     WHERE table_schema = 'desk' AND table_name = $1`,
    [table],
  );
  return new Set(res.rows.map((row) => row.column_name));
}

function missingColumns(
  columns: Set<string>,
  required: readonly string[],
): string[] {
  return required.filter((name) => !columns.has(name));
}

async function counts(client: pg.Client): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const table of PRESERVED_TABLES) {
    const res = await client.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM desk.${table}`,
    );
    result[table] = res.rows[0]?.count ?? '0';
  }
  return result;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const client = new pg.Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    const metaRes = await client.query<{ version: number; checksum: string }>(
      'SELECT version, checksum FROM desk.schema_meta WHERE id = 1',
    );
    const meta = metaRes.rows[0];
    if (!meta) throw new UpgradeError('目标库缺少 desk.schema_meta 记录');
    if (meta.version !== SCHEMA_VERSION) {
      throw new UpgradeError(
        `目标库 schema version 不一致：数据库 ${meta.version}，脚本 ${SCHEMA_VERSION}`,
      );
    }
    const tables = await tableNames(client);
    const missingTables = REQUIRED_TABLES.filter((name) => !tables.has(name));
    if (missingTables.length > 0) {
      throw new UpgradeError(
        `目标库不是可升级的 v5 基线，缺少表：${missingTables.join(', ')}`,
      );
    }

    const userColumns = await columnNames(client, 'user_voice_clips');
    const alreadyUpgraded =
      meta.checksum.trim() === EXPECTED_CHECKSUM &&
      userColumns.has('voice_variant') &&
      userColumns.has('kind') &&
      tables.has('voice_score_clips');
    if (alreadyUpgraded) {
      const scoreColumns = await columnNames(client, 'voice_score_clips');
      const missingScoreColumns = missingColumns(scoreColumns, [
        'dialect',
        'voice_variant',
        'score',
        'voice_version',
        'status',
        'path',
        'bytes',
        'updated_at',
      ]);
      if (missingScoreColumns.length > 0) {
        throw new UpgradeError(
          `voice_score_clips 结构不完整，缺少字段：${missingScoreColumns.join(', ')}`,
        );
      }
      console.log('目标库已是语音 edge-2 基线，无需升级');
      return;
    }

    const oldMissing = missingColumns(userColumns, [
      'user_id',
      'dialect',
      'sanitized_name',
      'name_hash',
      'voice_version',
      'status',
      'path',
      'bytes',
      'updated_at',
    ]);
    if (oldMissing.length > 0) {
      throw new UpgradeError(
        `user_voice_clips 不是预期旧结构，缺少字段：${oldMissing.join(', ')}`,
      );
    }
    if (userColumns.has('voice_variant') || userColumns.has('kind')) {
      throw new UpgradeError(
        'user_voice_clips 已是新结构但 schema_meta 校验和不一致，请先核对 db/schema.sql 与数据库版本',
      );
    }
    if (tables.has('voice_score_clips')) {
      throw new UpgradeError('voice_score_clips 已存在但 user_voice_clips 仍为旧结构，请先人工核对');
    }

    const before = await counts(client);
    console.log('将保留以下数据行数：');
    console.log(JSON.stringify(before, null, 2));
    console.log(`将重建 desk.user_voice_clips，并新建 desk.voice_score_clips（schema checksum ${EXPECTED_CHECKSUM.slice(0, 12)}）`);
    if (options.dryRun) {
      console.log('dry-run: 校验通过，未写入任何数据');
      return;
    }
    if (!options.yes) throw new UpgradeError('缺少 --yes');

    await client.query('BEGIN');
    try {
      await client.query('DROP TABLE desk.user_voice_clips');
      await client.query(USER_VOICE_CLIPS_DDL);
      await client.query(VOICE_SCORE_CLIPS_DDL);
      await client.query(
        `UPDATE desk.schema_meta
         SET version = $1, checksum = $2, applied_at = now()
         WHERE id = 1`,
        [SCHEMA_VERSION, EXPECTED_CHECKSUM],
      );
      const after = await counts(client);
      for (const table of PRESERVED_TABLES) {
        if (after[table] !== before[table]) {
          throw new UpgradeError(
            `数据行数发生变化：${table} ${before[table]} -> ${after[table]}`,
          );
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    console.log('语音 edge-2 原地结构升级完成：用户、场次、历史、流水与审计数据已保留');
    console.log('旧语音缓存文件未被读取；新服务端会在启动/查询时重新生成，可在备份后清理旧 voice 目录');
  } finally {
    await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  const message =
    error instanceof UpgradeError || error instanceof Error
      ? error.message
      : String(error);
  console.error('语音结构升级失败：', message);
  process.exitCode = 1;
});
