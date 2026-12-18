import { pool } from '../src/db.js';
import { preflightLegacy } from '../src/services/legacy-migration.js';

async function main(): Promise<void> {
  const report = await preflightLegacy(pool);
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.ok ? 0 : 1;
}

main()
  .catch((error: unknown) => {
    console.error('legacy preflight failed', error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
