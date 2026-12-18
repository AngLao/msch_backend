import { lstat, readdir, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type pg from 'pg';
import type { AdminConfig } from './config.js';
import { sanitizeVoiceNickname } from '../domain.js';
import { voiceClipPath, voiceNameHash } from '../tts/cache.js';
import { VOICE_DIALECT_IDS, isVoiceDialect, type VoiceDialect } from '../tts/voices.js';

const MAX_FILES = 20_000;
const CACHE_TTL_MS = 10_000;

type Classification =
  | 'healthy'
  | 'failed'
  | 'versionStale'
  | 'nameStale'
  | 'missing'
  | 'sizeMismatch'
  | 'pathInvalid'
  | 'userUnavailable'
  | 'invalidDialect';

type DirectoryState = 'ok' | 'missing' | 'unsafe';

export interface VoiceCacheStatus {
  available: boolean;
  reason?: string;
  scannedAt: string;
  voiceVersion: string;
  rootExists: boolean;
  truncated: boolean;
  counts: Record<Classification, number>;
  totals: { records: number; files: number; fileBytes: number; healthyBytes: number };
  orphans: { files: number; bytes: number };
  byDialect: Array<{
    dialect: VoiceDialect;
    records: number;
    healthy: number;
    failed: number;
    stale: number;
    missing: number;
    other: number;
    healthyBytes: number;
  }>;
  filesystem: { totalBytes: number; freeBytes: number; usedBytes: number } | null;
}

interface ClipRow {
  user_id: string;
  dialect: string;
  sanitized_name: string;
  name_hash: string;
  voice_version: string;
  status: string;
  bytes: number;
  path: string;
  nickname: string | null;
  deleted_at: Date | null;
}

function emptyCounts(): Record<Classification, number> {
  return {
    healthy: 0,
    failed: 0,
    versionStale: 0,
    nameStale: 0,
    missing: 0,
    sizeMismatch: 0,
    pathInvalid: 0,
    userUnavailable: 0,
    invalidDialect: 0,
  };
}

function emptyStatus(config: AdminConfig, reason?: string): VoiceCacheStatus {
  return {
    available: reason === undefined,
    ...(reason === undefined ? {} : { reason }),
    scannedAt: new Date().toISOString(),
    voiceVersion: config.voiceVersion,
    rootExists: false,
    truncated: false,
    counts: emptyCounts(),
    totals: { records: 0, files: 0, fileBytes: 0, healthyBytes: 0 },
    orphans: { files: 0, bytes: 0 },
    byDialect: VOICE_DIALECT_IDS.map((dialect) => ({
      dialect,
      records: 0,
      healthy: 0,
      failed: 0,
      stale: 0,
      missing: 0,
      other: 0,
      healthyBytes: 0,
    })),
    filesystem: null,
  };
}

async function lstatState(path: string): Promise<DirectoryState> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isDirectory()) return 'unsafe';
    return 'ok';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unsafe';
  }
}

async function scanFiles(
  root: string,
  maxFiles: number,
): Promise<{ files: Map<string, number>; truncated: boolean }> {
  const files = new Map<string, number>();
  let truncated = false;
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (truncated || depth > 4) return;
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      const fullPath = join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (files.size >= maxFiles) {
          truncated = true;
          return;
        }
        try {
          const info = await lstat(fullPath);
          if (info.isFile()) files.set(resolve(fullPath), info.size);
        } catch {
          // 扫描期间文件变化时忽略该项
        }
      }
    }
  };
  await walk(root, 0);
  return { files, truncated };
}

async function fileSystemUsage(path: string): Promise<VoiceCacheStatus['filesystem']> {
  try {
    const stats = await statfs(path);
    const totalBytes = stats.blocks * stats.bsize;
    const freeBytes = stats.bavail * stats.bsize;
    const usedBytes = Math.max(0, totalBytes - stats.bfree * stats.bsize);
    return { totalBytes, freeBytes, usedBytes };
  } catch {
    return null;
  }
}

export class VoiceCacheInspector {
  private readonly config: AdminConfig;
  private readonly pool: pg.Pool;
  private cached: { loadedAt: number; status: VoiceCacheStatus } | null = null;
  private inflight: Promise<VoiceCacheStatus> | null = null;

  constructor(config: AdminConfig, pool: pg.Pool) {
    this.config = config;
    this.pool = pool;
  }

  async get(): Promise<VoiceCacheStatus> {
    if (this.cached && Date.now() - this.cached.loadedAt < CACHE_TTL_MS) {
      return this.cached.status;
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.scan()
      .then((status) => {
        this.cached = { loadedAt: Date.now(), status };
        return status;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async scan(): Promise<VoiceCacheStatus> {
    const status = emptyStatus(this.config);
    const root = join(this.config.staticDir, 'voice');
    const rootState = await lstatState(root);
    if (rootState === 'missing') {
      status.filesystem = await fileSystemUsage(this.config.staticDir);
      return status;
    }
    if (rootState === 'unsafe') {
      return emptyStatus(this.config, 'unsafe_cache_root');
    }
    status.rootExists = true;
    status.filesystem = await fileSystemUsage(root);

    const dialectStates = new Map<VoiceDialect, DirectoryState>();
    for (const dialect of VOICE_DIALECT_IDS) {
      dialectStates.set(dialect, await lstatState(join(root, dialect)));
    }

    let rows: ClipRow[];
    try {
      const result = await this.pool.query<ClipRow>(`
        SELECT c.user_id, c.dialect, c.sanitized_name, c.name_hash, c.voice_version,
               c.status, c.bytes, c.path, u.nickname, u.deleted_at
        FROM desk.user_voice_clips c
        LEFT JOIN desk.users u ON u.openid = c.user_id
      `);
      rows = result.rows;
    } catch {
      return emptyStatus(this.config, 'database_unavailable');
    }

    const referenced = new Set<string>();
    const dialectRows = new Map<VoiceDialect, { records: number; healthy: number; failed: number; stale: number; missing: number; other: number; healthyBytes: number }>();
    for (const dialect of VOICE_DIALECT_IDS) {
      dialectRows.set(dialect, { records: 0, healthy: 0, failed: 0, stale: 0, missing: 0, other: 0, healthyBytes: 0 });
    }

    for (const row of rows) {
      status.totals.records += 1;
      const dialect = isVoiceDialect(row.dialect) ? row.dialect : null;
      let expectedPath: string | null = null;
      if (dialect) {
        try {
          expectedPath = resolve(voiceClipPath(this.config.staticDir, row.user_id, dialect));
          referenced.add(expectedPath);
        } catch {
          expectedPath = null;
        }
      }

      let classification: Classification;
      if (!dialect) {
        classification = 'invalidDialect';
      } else if (row.status === 'failed') {
        classification = 'failed';
      } else if (row.status !== 'ready') {
        classification = 'pathInvalid';
      } else {
        const sanitized = row.nickname === null || row.deleted_at !== null
          ? ''
          : sanitizeVoiceNickname(row.nickname);
        const expectedHash = voiceNameHash(this.config.voiceVersion, dialect, sanitized);
        if (!expectedPath) {
          classification = 'pathInvalid';
        } else if (!sanitized) {
          classification = 'userUnavailable';
        } else if (row.path !== expectedPath) {
          classification = 'pathInvalid';
        } else if (row.voice_version !== this.config.voiceVersion) {
          classification = 'versionStale';
        } else if (row.sanitized_name !== sanitized || row.name_hash !== expectedHash) {
          classification = 'nameStale';
        } else {
          const state = dialectStates.get(dialect) ?? 'unsafe';
          if (state === 'missing') {
            classification = 'missing';
          } else if (state === 'unsafe') {
            classification = 'pathInvalid';
          } else {
            try {
              const info = await lstat(expectedPath);
              if (!info.isFile() || info.isSymbolicLink()) classification = 'pathInvalid';
              else if (info.size === 0 || info.size !== row.bytes) classification = 'sizeMismatch';
              else classification = 'healthy';
            } catch (error) {
              classification = (error as NodeJS.ErrnoException).code === 'ENOENT'
                ? 'missing'
                : 'pathInvalid';
            }
          }
        }
      }

      status.counts[classification] += 1;
      if (dialect) {
        const stats = dialectRows.get(dialect);
        if (stats) {
          stats.records += 1;
          if (classification === 'healthy') {
            stats.healthy += 1;
          } else if (classification === 'failed') {
            stats.failed += 1;
          } else if (classification === 'versionStale' || classification === 'nameStale') {
            stats.stale += 1;
          } else if (classification === 'missing') {
            stats.missing += 1;
          } else {
            stats.other += 1;
          }
        }
      }
    }

    const scan = await scanFiles(root, MAX_FILES);
    status.truncated = scan.truncated;
    status.totals.files = scan.files.size;
    for (const [path, size] of scan.files) {
      status.totals.fileBytes += size;
      if (!referenced.has(path)) {
        status.orphans.files += 1;
        status.orphans.bytes += size;
      }
    }

    for (const row of rows) {
      if (!isVoiceDialect(row.dialect) || row.status !== 'ready') continue;
      try {
        const expectedPath = resolve(voiceClipPath(this.config.staticDir, row.user_id, row.dialect));
        const statistics = dialectRows.get(row.dialect);
        const size = scan.files.get(expectedPath);
        if (size !== undefined) {
          const sanitized = row.nickname === null || row.deleted_at !== null
            ? ''
            : sanitizeVoiceNickname(row.nickname);
          const isHealthy =
            sanitized.length > 0 &&
            row.path === expectedPath &&
            row.voice_version === this.config.voiceVersion &&
            row.sanitized_name === sanitized &&
            row.name_hash === voiceNameHash(this.config.voiceVersion, row.dialect, sanitized) &&
            size > 0 &&
            size === row.bytes;
          if (isHealthy) {
            if (statistics) statistics.healthyBytes += size;
            status.totals.healthyBytes += size;
          }
        }
      } catch {
        // 无效标识不计入健康字节
      }
    }

    status.byDialect = VOICE_DIALECT_IDS.map((dialect) => ({
      dialect,
      ...(dialectRows.get(dialect) ?? {
        records: 0,
        healthy: 0,
        failed: 0,
        stale: 0,
        missing: 0,
        other: 0,
        healthyBytes: 0,
      }),
    }));
    return status;
  }
}
