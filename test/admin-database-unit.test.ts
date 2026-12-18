import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import { DatabaseBrowser } from '../src/admin/database-browser.js';

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

interface FakePoolOptions {
  updateRowCount?: number;
  existingRowCount?: number;
}

function createFakePool(recorded: RecordedQuery[], options: FakePoolOptions = {}) {
  const updateRowCount = options.updateRowCount ?? 1;
  const existingRowCount = options.existingRowCount ?? 1;
  const tableRows = [
    { relname: 'score_events', relkind: 'r', estimated_rows: 0, total_bytes: '0' },
    { relname: 'users', relkind: 'r', estimated_rows: 2, total_bytes: '8192' },
  ];
  const columnRows = [
    ['users', 'id', 'character varying(32)', false],
    ['users', 'openid', 'character varying(64)', false],
    ['users', 'nickname', 'character varying(32)', false],
    ['users', 'avatar_url', 'text', true],
    ['users', 'role', 'character varying(16)', false],
    ['users', 'deleted_at', 'timestamp with time zone', true],
    ['users', 'created_at', 'timestamp with time zone', false],
    ['users', 'updated_at', 'timestamp with time zone', false],
    ['score_events', 'id', 'bigint', false],
    ['score_events', 'session_id', 'character varying(32)', false],
    ['score_events', 'kind', 'character varying(16)', false],
    ['score_events', 'amount', 'integer', false],
  ].map(([relname, attname, data_type, nullable]) => ({
    relname,
    attname,
    data_type,
    nullable,
    default_value: null,
    generated: false,
  }));
  const pkRows = [
    { relname: 'score_events', attname: 'id' },
    { relname: 'users', attname: 'id' },
  ];

  const query = async (sql: string, params: unknown[] = []) => {
    recorded.push({ sql, params });
    if (sql.includes('GREATEST(c.reltuples')) return { rows: tableRows, rowCount: tableRows.length };
    if (sql.includes('format_type(a.atttypid')) return { rows: columnRows, rowCount: columnRows.length };
    if (sql.includes('FROM pg_constraint')) return { rows: pkRows, rowCount: pkRows.length };
    throw new Error(`unexpected metadata query: ${sql.slice(0, 40)}`);
  };
  const userRow = {
    id: 'u1',
    openid: 'o1',
    nickname: '阿茶',
    avatar_url: null,
    role: 'user',
    deleted_at: null,
    created_at: new Date('2026-12-17T00:00:00.000Z'),
    updated_at: new Date('2026-12-17T00:00:00.000Z'),
    __admin_version: '42',
  };
  const connect = async () => ({
    query: async (sql: string, params: unknown[] = []) => {
      recorded.push({ sql, params });
      const trimmed = sql.trimStart();
      if (/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(trimmed)) return { rows: [], rowCount: 0 };
      if (trimmed.startsWith('SELECT 1 FROM "desk"."users"')) {
        return {
          rows: existingRowCount > 0 ? [{ '?column?': 1 }] : [],
          rowCount: existingRowCount,
        };
      }
      if (trimmed.startsWith('SELECT ')) {
        return { rows: [userRow], rowCount: 1 };
      }
      if (trimmed.startsWith('UPDATE "desk"."users"')) {
        if (updateRowCount === 0) return { rows: [], rowCount: 0 };
        return {
          rows: [
            {
              id: 'u1',
              nickname: '新昵称',
              updated_at: new Date('2026-12-18T00:00:00.000Z'),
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
  assert.deepEqual(users.writableFields, ['nickname']);
  assert.equal(users.canUpdate, true);
  const scoreEvents = tables.find((table) => table.name === 'score_events');
  assert.ok(scoreEvents);
  assert.deepEqual(scoreEvents.writableFields, []);
  assert.equal(scoreEvents.canUpdate, false);

  const result = await browser.query('users', {
    pageSize: 1,
    offset: 0,
    sort: { column: 'nickname', direction: 'asc' },
    filters: [{ column: 'nickname', op: 'contains', value: '阿' }],
  });
  const row = result.rows[0];
  assert.ok(row);
  assert.equal(row.values.nickname, '阿茶');
  assert.equal(row.version, '42');
  assert.equal(Object.hasOwn(row.values, 'province'), false);
  assert.equal(Object.hasOwn(row.values, 'city'), false);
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

test('受控更新只写白名单的昵称字段并在同一事务写不含字段值的审计', async () => {
  const recorded: RecordedQuery[] = [];
  const { pool } = createFakePool(recorded);
  const browser = new DatabaseBrowser(pool, true);
  await browser.listTables();

  const rejectedChanges: Array<Record<string, unknown>> = [
    { role: 'admin' },
    { province: '浙江' },
    { city: '杭州' },
  ];
  for (const changes of rejectedChanges) {
    await assert.rejects(
      browser.update('users', { pk: { id: 'u1' }, version: '42', changes }, 'admin'),
      (error: unknown) =>
        (error as { code?: string }).code === 'FIELD_NOT_WRITABLE' &&
        (error as { status?: number }).status === 422,
    );
  }
  await assert.rejects(
    browser.update(
      'users',
      { pk: { id: 'u1' }, version: '42', changes: { nickname: 123 } },
      'admin',
    ),
    (error: unknown) =>
      (error as { code?: string }).code === 'INVALID_VALUE' &&
      (error as { status?: number }).status === 422,
  );
  await assert.rejects(
    browser.update(
      'users',
      { pk: { id: 'u1' }, version: '42', changes: { nickname: '   ' } },
      'admin',
    ),
    (error: unknown) =>
      (error as { code?: string }).code === 'INVALID_VALUE' &&
      (error as { status?: number }).status === 422,
  );
  assert.equal(recorded.some((entry) => entry.sql.trimStart().startsWith('UPDATE ')), false);
  assert.equal(recorded.some((entry) => entry.sql.includes('admin_audit_log')), false);

  const updated = await browser.update(
    'users',
    {
      pk: { id: 'u1' },
      version: '42',
      changes: { nickname: '新昵称' },
    },
    'admin',
  );
  assert.deepEqual(updated.values, {
    id: 'u1',
    nickname: '新昵称',
    updated_at: '2026-12-18T00:00:00.000Z',
  });
  assert.equal(updated.version, '43');

  const update = recorded.find((entry) => entry.sql.startsWith('UPDATE "desk"."users"'));
  assert.ok(update);
  assert.match(update.sql, /SET "nickname" = \$1, "updated_at" = now\(\)/);
  assert.match(update.sql, /WHERE "id" = \$2 AND xmin = \$3::xid AND "deleted_at" IS NULL/);
  assert.match(update.sql, /RETURNING "id", "nickname", "updated_at"/);
  assert.doesNotMatch(update.sql, /\bprovince\b|\bcity\b|update_time/);
  assert.deepEqual(update.params, ['新昵称', 'u1', '42']);
  const audit = recorded.find((entry) => entry.sql.includes('INSERT INTO "desk"."admin_audit_log"'));
  assert.ok(audit);
  assert.deepEqual(audit.params, ['admin', '{"id":"u1"}', ['nickname']]);
  assert.equal(audit.sql.includes('nickname ='), false);
  assert.equal(audit.sql.includes('新昵称'), false);

  const commits = recorded.filter((entry) => entry.sql === 'COMMIT');
  assert.equal(commits.length, 1);
});

test('未开启编辑或修改非白名单表时不会访问数据库执行写操作', async () => {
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
      'score_events',
      { pk: { id: '1' }, version: '1', changes: { amount: 1 } },
      'admin',
    ),
    (error: unknown) => (error as { code?: string }).code === 'TABLE_READ_ONLY',
  );
  await assert.rejects(
    writable.update(
      'not_a_table',
      { pk: { id: '1' }, version: '1', changes: { amount: 1 } },
      'admin',
    ),
    (error: unknown) =>
      (error as { code?: string }).code === 'TABLE_NOT_FOUND' &&
      (error as { status?: number }).status === 404,
  );
  assert.equal(recorded.some((entry) => entry.sql.trimStart().startsWith('UPDATE ')), false);
});

test('版本冲突与记录不存在时不写审计并回滚事务', async () => {
  const conflictRecorded: RecordedQuery[] = [];
  const conflict = createFakePool(conflictRecorded, { updateRowCount: 0, existingRowCount: 1 });
  const conflictBrowser = new DatabaseBrowser(conflict.pool, true);
  await conflictBrowser.listTables();
  await assert.rejects(
    conflictBrowser.update(
      'users',
      { pk: { id: 'u1' }, version: '42', changes: { nickname: '新昵称' } },
      'admin',
    ),
    (error: unknown) =>
      (error as { code?: string }).code === 'VERSION_CONFLICT' &&
      (error as { status?: number }).status === 409,
  );
  assert.equal(conflictRecorded.some((entry) => entry.sql.includes('admin_audit_log')), false);
  assert.equal(conflictRecorded.some((entry) => entry.sql === 'COMMIT'), false);
  assert.ok(conflictRecorded.some((entry) => entry.sql === 'ROLLBACK'));

  const missingRecorded: RecordedQuery[] = [];
  const missing = createFakePool(missingRecorded, { updateRowCount: 0, existingRowCount: 0 });
  const missingBrowser = new DatabaseBrowser(missing.pool, true);
  await missingBrowser.listTables();
  await assert.rejects(
    missingBrowser.update(
      'users',
      { pk: { id: 'u1' }, version: '42', changes: { nickname: '新昵称' } },
      'admin',
    ),
    (error: unknown) =>
      (error as { code?: string }).code === 'ROW_NOT_FOUND' &&
      (error as { status?: number }).status === 404,
  );
  assert.equal(missingRecorded.some((entry) => entry.sql.includes('admin_audit_log')), false);
  assert.equal(missingRecorded.some((entry) => entry.sql === 'COMMIT'), false);
  assert.ok(missingRecorded.some((entry) => entry.sql === 'ROLLBACK'));
});
