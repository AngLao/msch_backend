/**
 * 测试/冒烟脚本会 DROP SCHEMA desk CASCADE；必须从连接串确认目标库是一次性测试库。
 * 生产初始化/重置走 scripts/db.ts 的显式命令，不经过此保护。
 */
export function databaseNameOfUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('数据库连接串格式不正确');
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error('数据库连接串必须使用 postgresql://');
  }
  const name = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!name || name.includes('/')) {
    throw new Error('数据库连接串缺少数据库名');
  }
  return name;
}

export function assertTestDatabaseUrl(url: string, label = 'TEST_DATABASE_URL'): string {
  const name = databaseNameOfUrl(url);
  if (!name.endsWith('_test')) {
    throw new Error(
      `${label} 必须指向独立测试库（库名以 _test 结尾，例如 moshang_test），拒绝连接 ${name}`,
    );
  }
  return name;
}
