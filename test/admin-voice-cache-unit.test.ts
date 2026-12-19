import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type pg from 'pg';
import type { AdminConfig } from '../src/admin/config.js';
import { VoiceCacheInspector } from '../src/admin/voice-cache.js';
import { voiceClipPath, voiceNameHash } from '../src/tts/cache.js';

test('语音缓存检查按文件与数据库分类，且输出不含昵称、用户标识和路径', async () => {
  const staticDir = await mkdtemp(join(tmpdir(), 'msch-voice-admin-'));
  try {
    const healthyPath = resolve(
      voiceClipPath(staticDir, 'u1', 'putonghua', 'female', 'give'),
    );
    await mkdir(join(staticDir, 'voice', 'female', 'putonghua', 'give'), {
      recursive: true,
    });
    await writeFile(healthyPath, Buffer.from('abcd'));
    const orphanPath = join(
      staticDir,
      'voice',
      'female',
      'putonghua',
      'give',
      'orphan.mp3',
    );
    await writeFile(orphanPath, Buffer.from('orphan'));
    const rows = [
      {
        user_id: 'u1',
        dialect: 'putonghua',
        voice_variant: 'female',
        kind: 'give',
        sanitized_name: '张三',
        name_hash: voiceNameHash('edge-test', 'putonghua', 'female', '张三'),
        voice_version: 'edge-test',
        status: 'ready',
        bytes: 4,
        path: healthyPath,
        nickname: '张三',
        deleted_at: null,
      },
    ];
    const pool = {
      query: async (sql: string) =>
        sql.includes('desk.voice_score_clips') ? { rows: [] } : { rows },
    } as unknown as pg.Pool;
    const config: AdminConfig = {
      enabled: true,
      host: '127.0.0.1',
      port: 3200,
      databaseUrl: 'unused',
      username: 'admin',
      passwordHash: 'unused',
      dbWrites: false,
      staticDir,
      assetsDir: resolve('admin'),
      apiMetricsSocket: '',
      sysmonSocket: '',
      voiceVersion: 'edge-test',
    };

    const status = await new VoiceCacheInspector(config, pool).get();
    assert.equal(status.available, true);
    assert.equal(status.rootExists, true);
    assert.equal(status.counts.healthy, 1);
    assert.equal(status.counts.missing, 0);
    assert.equal(status.totals.healthyBytes, 4);
    assert.equal(status.totals.files, 2);
    assert.equal(status.orphans.files, 1);
    assert.equal(status.byDialect.find((item) => item.dialect === 'putonghua')?.healthy, 1);
    assert.equal(JSON.stringify(status).includes('张三'), false);
    assert.equal(JSON.stringify(status).includes('u1'), false);
    assert.equal(JSON.stringify(status).includes('orphan.mp3'), false);

    await unlink(healthyPath);
    const afterDelete = await new VoiceCacheInspector(config, pool).get();
    assert.equal(afterDelete.counts.healthy, 0);
    assert.equal(afterDelete.counts.missing, 1);
    assert.equal(afterDelete.totals.healthyBytes, 0);
  } finally {
    await rm(staticDir, { recursive: true, force: true });
  }
});
