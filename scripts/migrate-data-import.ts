import { pool } from '../src/db.js';
import {
  importLegacy,
  LegacyMigrationError,
} from '../src/services/legacy-migration.js';

async function main(): Promise<void> {
  if (!process.argv.includes('--confirm')) {
    console.error('拒绝执行：必须显式传入 --confirm，并在维护窗口中停止旧系统写入后运行。');
    process.exitCode = 1;
    return;
  }
  try {
    const report = await importLegacy(pool);
    console.log(JSON.stringify({ ok: true, report }, null, 2));
    process.exitCode = 0;
  } catch (error) {
    if (error instanceof LegacyMigrationError) {
      console.error(JSON.stringify({ ok: false, preflight: error.report }, null, 2));
    } else {
      console.error('legacy import failed', error);
    }
    process.exitCode = 1;
  }
}

main()
  .catch((error: unknown) => {
    console.error('legacy import failed', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
