import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { closeDb, pool } from '../src/db.js';

const SCHEMA_VERSION = 1;
const schemaPath = resolve(process.env.DB_SCHEMA_PATH ?? join(process.cwd(), 'db', 'schema.sql'));
const schemaSql = readFileSync(schemaPath, 'utf8');
const checksum = createHash('sha256').update(schemaSql, 'utf8').digest('hex');

class DbCommandError extends Error {}

function parseCommand(argv: string[]): { command: 'init' | 'reset' | 'check'; yes: boolean } {
  const command = argv[0];
  if (command !== 'init' && command !== 'reset' && command !== 'check') {
    throw new DbCommandError('用法：db.ts <init|reset|check> [--yes]');
  }
  return { command, yes: argv.includes('--yes') };
}

async function schemaExists(client: import('pg').PoolClient): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM pg_namespace WHERE nspname = 'desk'`,
  );
  return (res.rowCount ?? 0) > 0;
}

async function relationCount(client: import('pg').PoolClient): Promise<number> {
  const res = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'desk'`,
  );
  return Number(res.rows[0]?.count ?? 0);
}

async function applySchema(client: import('pg').PoolClient): Promise<void> {
  await client.query(schemaSql);
  await client.query(
    `INSERT INTO desk.schema_meta (id, version, checksum)
     VALUES (1, $1, $2)`,
    [SCHEMA_VERSION, checksum],
  );
}

async function initSchema(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (await schemaExists(client)) {
      if ((await relationCount(client)) > 0) {
        throw new DbCommandError(
          'desk schema 非空。db:init 只允许空 schema；需要重建请使用 npm run db:reset -- --yes',
        );
      }
      await client.query('DROP SCHEMA desk');
    }
    await applySchema(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  console.log(`initialized desk schema version ${SCHEMA_VERSION} (${checksum.slice(0, 12)})`);
}

async function resetSchema(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DROP SCHEMA IF EXISTS desk CASCADE');
    await applySchema(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  console.log(`reset desk schema version ${SCHEMA_VERSION} (${checksum.slice(0, 12)})`);
}

async function checkSchema(): Promise<void> {
  const res = await pool.query<{ version: number; checksum: string }>(
    'SELECT version, checksum FROM desk.schema_meta WHERE id = 1',
  );
  const row = res.rows[0];
  if (!row) throw new DbCommandError('缺少 desk.schema_meta 记录');
  if (row.version !== SCHEMA_VERSION) {
    throw new DbCommandError(
      `schema version 不一致：数据库 ${row.version}，仓库 ${SCHEMA_VERSION}`,
    );
  }
  if (row.checksum.trim() !== checksum) {
    throw new DbCommandError('schema checksum 不一致：数据库结构与 db/schema.sql 不同');
  }
  console.log(`schema check ok: version ${SCHEMA_VERSION}, checksum ${checksum.slice(0, 12)}`);
}

async function main(): Promise<void> {
  const { command, yes } = parseCommand(process.argv.slice(2));
  if (command === 'init') {
    await initSchema();
    return;
  }
  if (command === 'reset') {
    if (!yes) {
      throw new DbCommandError(
        'db:reset 会 DROP SCHEMA desk CASCADE。确认停机备份后显式传入 --yes（npm run db:reset -- --yes）',
      );
    }
    await resetSchema();
    return;
  }
  await checkSchema();
}

try {
  await main();
} catch (error: unknown) {
  const message = error instanceof DbCommandError ? error.message : error;
  console.error('database command failed:', message);
  process.exitCode = 1;
} finally {
  await closeDb();
}
