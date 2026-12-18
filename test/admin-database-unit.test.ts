import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import { DatabaseBrowser } from '../src/admin/database-browser.js';

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

function createFakePool(recorded: RecordedQuery[]) {
  const tableRows = [
    { relname: 'users', relkind: 'r', estimated_rows: 2, total_bytes: '8192' },
    { relname: 'live_records', relkind: 'r', estimated_rows: 0, total_bytes: '0' },
  ];
  const columnRows = [
    ['users', 'id', 'character varying(32)', false],
    ['users', 'nickname', 'character varying(32)', false],
    ['users', 'province', 'character varying(64)', true],
    ['users', 'city', 'character varying(64)', true],
    ['users', 'role', 'character varying(16)', false],
    ['live_records', 'id', 'character varying(32)', false],
  ].map(([relname, attname, data_type, nullable]) => ({
    relname,
    attname,
    data_type,
    nullable,
    default_value: null,
    generated: false,
  }));
  const pkRows = [
    { relname: 'users', attname: 'id' },
    { relname: 'live_records', attname: 'id' },
  ];

  const query = async (sql: string, params: unknown[] = []) => {
    recorded.push({ sql, params });
    if (sql.includes('GREATEST(c.reltuples')) return { rows: tableRows, rowCount: tableRows.length };
    if (sql.includes('format_type(a.atttypid')) return { rows: columnRows, rowCount: columnRows.length };
    if (sql.includes('FROM pg_constraint')) return { rows: pkRows, rowCount: pkRows.length };
    throw new Error(`unexpected metadata query: ${sql.slice(0, 40)}`);
  };
  const connect = async () => ({
    query: async (sql: string, params: unknown[] = []) => {
      recorded.push({ sql, params });
      const trimmed = sql.trimStart();
      if (/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(trimmed)) return { rows: [], rowCount: 0 };
      if (trimmed.startsWith('SELECT ')) {
        return {
          rows: [
            {
              id: 'u1',
              nickname: '阿茶',
              province: null,
              city: null,
              role: 'user',
              __admin_version: '42',
            },
          ],
          rowCount: 1,
        };
      }
      if (trimmed.startsWith('UPDATE "desk"."users"')) {
        return {
          rows: [
            {
              id: 'u1',
              nickname: '新昵称',
              province: '浙江',
              city: null,
              update_time: new Date('2026-12-18T00:00:00.000Z'),
              __admin_version: '43',
            },
          ],
          rowCount: 1,
        };
      }
      if (sql.includes('INSERT INTO "desk"."admin_audit_log"')) {
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`unexpected client query: ${sql.slice(0, 40)}`);
    },
    release: () => undefined,
  });

  return { pool: { query, connect } as unknown as pg.Pool, recorded };
}

test('数据库浏览器生成受限查询并在只读事务中执行', async () => {
  const recorded: RecordedQuery[] = [];
  const { pool } = createFakePool(recorded);
  const browser = new DatabaseBrowser(pool, true);
  const tables = await browser.listTables();
  const users = tables.find((table) => table.name === 'users');
  assert.ok(users);
  assert.deepEqual(users.primaryKey, ['id']);
  assert.deepEqual(users.writableFields, ['nickname', 'province', 'city']);
  assert.equal(users.canUpdate, true);

  const result = await browser.query('users', {
    pageSize: 1,
    offset: 0,
    sort: { column: 'nickname', direction: 'asc' },
    filters: [{ column: 'nickname', op: 'contains', value: '阿' }],
  });
  assert.equal(result.rows[0]?.values.nickname, '阿茶');
  assert.equal(result.rows[0]?.version, '42');
  assert.equal(result.hasMore, false);

  const begin = recorded.find((entry) => entry.sql.startsWith('BEGIN TRANSACTION'));
  assert.equal(begin?.sql, 'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const timeout = recorded.find((entry) => entry.sql.startsWith('SET LOCAL statement_timeout'));
  assert.equal(timeout?.sql, "SET LOCAL statement_timeout = '5000ms'");
  const select = recorded.find((entry) => entry.sql.includes('FROM "desk"."users"'));
  assert.ok(select);
  assert.match(select.sql, /FROM "desk"\."users"/);
  assert.match(select.sql, /"nickname"::text ILIKE \$1 ESCAPE/);
  assert.match(select.sql, /ORDER BY "nickname" ASC/);
  assert.deepEqual(select.params, ['%阿%', 2, 0]);

  await assert.rejects(
    browser.query('users', {
      pageSize: 1,
      offset: 0,
      filters: [{ column: 'not_a_column', op: 'eq', value: 'x' }],
    }),
    (error: unknown) => (error as { status?: number }).status === 400,
  );
});

test('受控更新只写白名单字段并在同一事务写不含字段值的审计', async () => {
  const recorded: RecordedQuery[] = [];
  const { pool } = createFakePool(recorded);
  const browser = new DatabaseBrowser(pool, true);
  await browser.listTables();

  await assert.rejects(
    browser.update(
      'users',
      {
        pk: { id: 'u1' },
        version: '42',
        changes: { role: 'admin' },
      },
      'admin',
    ),
    (error: unknown) => (error as { code?: string }).code === 'FIELD_NOT_WRITABLE',
  );

  const updated = await browser.update(
    'users',
    {
      pk: { id: 'u1' },
      version: '42',
      changes: { nickname: '新昵称', province: '浙江' },
    },
    'admin',
  );
  assert.equal(updated.values.nickname, '新昵称');
  assert.equal(updated.values.province, '浙江');
  assert.equal(updated.version, '43');

  const update = recorded.find((entry) => entry.sql.startsWith('UPDATE "desk"."users"'));
  assert.ok(update);
  assert.match(update.sql, /WHERE "id" = \$3 AND xmin = \$4::xid AND "deleted_at" IS NULL/);
  assert.deepEqual(update.params, ['新昵称', '浙江', 'u1', '42']);
  const audit = recorded.find((entry) => entry.sql.includes('INSERT INTO "desk"."admin_audit_log"'));
  assert.ok(audit);
  assert.deepEqual(audit.params, ['admin', '{"id":"u1"}', ['nickname', 'province']]);
  assert.equal(audit.sql.includes('nickname ='), false);
  assert.equal(audit.sql.includes('新昵称'), false);

  const commits = recorded.filter((entry) => entry.sql === 'COMMIT');
  assert.equal(commits.length, 1);
});

test('未开启编辑或读取非白名单表时不会访问数据库执行写操作', async () => {
  const recorded: RecordedQuery[] = [];
  const { pool } = createFakePool(recorded);
  const readOnly = new DatabaseBrowser(pool, false);
  await readOnly.listTables();
  await assert.rejects(
    readOnly.update(
      'users',
      { pk: { id: 'u1' }, version: '42', changes: { nickname: '新昵称' } },
      'admin',
    ),
    (error: unknown) => (error as { code?: string }).code === 'DB_WRITES_DISABLED',
  );

  const writable = new DatabaseBrowser(pool, true);
  await writable.listTables();
  await assert.rejects(
    writable.update(
      'live_records',
      { pk: { id: 'r1' }, version: '1', changes: { score: 1 } },
      'admin',
    ),
    (error: unknown) => (error as { code?: string }).code === 'TABLE_READ_ONLY',
  );
  assert.equal(recorded.some((entry) => entry.sql.trimStart().startsWith('UPDATE ')), false);
});
