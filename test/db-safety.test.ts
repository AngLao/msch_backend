import assert from 'node:assert/strict';
import test from 'node:test';
import { assertTestDatabaseUrl, databaseNameOfUrl } from '../src/db-safety.js';

function expectError(fn: () => unknown, messagePart: string): void {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(
      error.message.includes(messagePart),
      `expected error message to include ${JSON.stringify(messagePart)}, got ${JSON.stringify(error.message)}`,
    );
    return true;
  });
}

test('databaseNameOfUrl 从 postgresql/postgres 连接串提取库名（含查询参数）', () => {
  assert.equal(
    databaseNameOfUrl('postgresql://moshang@127.0.0.1:55432/moshang_test'),
    'moshang_test',
  );
  assert.equal(
    databaseNameOfUrl('postgres://moshang:secret@localhost:5432/moshang_test'),
    'moshang_test',
  );
  assert.equal(
    databaseNameOfUrl('postgresql://moshang@localhost:5432/moshang_test?sslmode=disable'),
    'moshang_test',
  );
  assert.equal(
    databaseNameOfUrl('postgresql://moshang@localhost:5432/moshang_test?sslmode=require&application_name=api'),
    'moshang_test',
  );
});

test('databaseNameOfUrl 解码百分号编码的库名', () => {
  assert.equal(databaseNameOfUrl('postgresql://u@localhost/moshang%5Ftest'), 'moshang_test');
  assert.equal(
    databaseNameOfUrl('postgresql://u@localhost/%E6%B5%8B%E8%AF%95_test'),
    '测试_test',
  );
});

test('databaseNameOfUrl 拒绝非法连接串、错误协议、额外路径与缺少库名', () => {
  expectError(() => databaseNameOfUrl('not a url'), '数据库连接串格式不正确');
  expectError(
    () => databaseNameOfUrl('mysql://u@localhost/moshang_test'),
    '数据库连接串必须使用 postgresql://',
  );
  expectError(() => databaseNameOfUrl('postgresql://u@localhost'), '数据库连接串缺少数据库名');
  expectError(() => databaseNameOfUrl('postgresql://u@localhost/'), '数据库连接串缺少数据库名');
  expectError(
    () => databaseNameOfUrl('postgresql://u@localhost/moshang_test/extra'),
    '数据库连接串缺少数据库名',
  );
  expectError(
    () => databaseNameOfUrl('postgresql://u@localhost/moshang_test/'),
    '数据库连接串缺少数据库名',
  );
  expectError(
    () => databaseNameOfUrl('postgresql://u@localhost/%2Fmoshang_test'),
    '数据库连接串缺少数据库名',
  );
});

test('assertTestDatabaseUrl 接受以 _test 结尾的库名并返回解码后的库名', () => {
  const defaultTestUrl = 'postgresql://moshang@127.0.0.1:55432/moshang_test';
  assert.equal(assertTestDatabaseUrl(defaultTestUrl), 'moshang_test');
  assert.equal(
    assertTestDatabaseUrl('postgres://u:p@localhost:5432/moshang_test?sslmode=disable'),
    'moshang_test',
  );
  assert.equal(assertTestDatabaseUrl('postgresql://u@localhost/moshang%5Ftest'), 'moshang_test');
  assert.equal(
    assertTestDatabaseUrl('postgresql://u@localhost/%E6%B5%8B%E8%AF%95_test'),
    '测试_test',
  );
  assert.equal(assertTestDatabaseUrl('postgresql://u@localhost/other_test'), 'other_test');
});

test('assertTestDatabaseUrl 拒绝非 _test 库与生产库 moshang', () => {
  expectError(
    () => assertTestDatabaseUrl('postgresql://moshang@127.0.0.1:55432/moshang'),
    '拒绝连接 moshang',
  );
  expectError(
    () => assertTestDatabaseUrl('postgresql://moshang@127.0.0.1:55432/moshang'),
    '库名以 _test 结尾',
  );
  expectError(
    () => assertTestDatabaseUrl('postgresql://u@localhost/moshang?sslmode=disable'),
    '拒绝连接 moshang',
  );
  expectError(
    () => assertTestDatabaseUrl('postgresql://u@localhost/moshang_test_backup'),
    '拒绝连接 moshang_test_backup',
  );
  expectError(
    () => assertTestDatabaseUrl('postgresql://u@localhost/moshang_TEST'),
    '拒绝连接 moshang_TEST',
  );
  expectError(() => assertTestDatabaseUrl('postgresql://u@localhost/test'), '拒绝连接 test');
});

test('默认测试库保护语义：缺省标签为 TEST_DATABASE_URL 且提示默认测试库 moshang_test', () => {
  const productionUrl = 'postgresql://moshang@127.0.0.1:55432/moshang';

  assert.throws(
    () => assertTestDatabaseUrl(productionUrl),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.startsWith('TEST_DATABASE_URL '));
      assert.ok(error.message.includes('moshang_test'));
      assert.ok(error.message.includes('拒绝连接 moshang'));
      return true;
    },
  );

  // 自定义标签仍保持同样的 _test 校验与拒绝语义。
  assert.throws(
    () => assertTestDatabaseUrl(productionUrl, 'SMOKE_DATABASE_URL'),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.startsWith('SMOKE_DATABASE_URL '));
      assert.ok(!error.message.includes('TEST_DATABASE_URL'));
      assert.ok(error.message.includes('拒绝连接 moshang'));
      return true;
    },
  );
});
