import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import pg from 'pg';
import { buildAdminApp } from './app.js';
import { parseAdminConfig } from './config.js';

const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);

async function main(): Promise<void> {
  const config = parseAdminConfig(process.env);
  if (!config.enabled) {
    throw new Error('ADMIN_ENABLED 必须为 1 才能启动管理台');
  }
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  const app = buildAdminApp({ config, pool });
  let closing = false;

  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await app.close();
      await pool.end();
      process.exit(0);
    } catch (error) {
      app.log.error(error);
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());

  await app.listen({ port: config.port, host: config.host });
}

void main().catch((error: unknown) => {
  console.error('[admin] 启动失败', error instanceof Error ? error.message : 'unknown');
  process.exit(1);
});
