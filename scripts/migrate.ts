import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pool } from '../src/db.js';
import { migrateOpenidArtifacts } from './openid-migration.js';

const migrationsDir = resolve(process.env.MIGRATIONS_DIR ?? join(process.cwd(), 'migrations'));

async function main(): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('CREATE SCHEMA IF NOT EXISTS desk');
    await client.query(
      `CREATE TABLE IF NOT EXISTS desk.schema_migrations (
         name text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const files = readdirSync(migrationsDir)
      .filter((file) => file.endsWith('.sql'))
      .sort();
    const appliedRes = await client.query<{ name: string }>(
      'SELECT name FROM desk.schema_migrations',
    );
    const applied = new Set(appliedRes.rows.map((row) => row.name));
    for (const file of files) {
      if (applied.has(file)) {
        console.log(`skip ${file}`);
        continue;
      }
      const sql = readFileSync(join(migrationsDir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        if (file === '010_openid_identity.sql') {
          await migrateOpenidArtifacts(client);
        }
        await client.query('INSERT INTO desk.schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        console.log(`applied ${file}`);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    client.release();
  }
}

main()
  .then(async () => {
    await pool.end();
  })
  .catch(async (error: unknown) => {
    console.error('migration failed', error);
    await pool.end();
    process.exitCode = 1;
  });
