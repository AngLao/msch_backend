import { lstat, readdir, statfs } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type pg from 'pg';
import type { AdminConfig } from './config.js';
import { sanitizeVoiceNickname } from '../domain.js';
import {
  voiceClipPath,
  voiceNameHash,
  voiceScoreClipPath,
  type VoiceClipKind,
} from '../tts/cache.js';
import {
  VOICE_DIALECT_IDS,
  isVoiceDialect,
  isVoiceVariant,
  type VoiceDialect,
} from '../tts/voices.js';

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

interface UserClipRow {
  user_id: string;
  dialect: string;
  voice_variant: string;
  kind: string;
  sanitized_name: string;
  name_hash: string;
  voice_version: string;
  status: string;
  bytes: number;
  path: string;
  nickname: string | null;
  deleted_at: Date | null;
}

interface ScoreClipRow {
  dialect: string;
  voice_variant: string;
  score: number;
  voice_version: string;
  status: string;
  bytes: number;
  path: string;
}

interface DialectStats {
  records: number;
  healthy: number;
  failed: number;
  stale: number;
  missing: number;
  other: number;
  healthyBytes: number;
}

function isClipKind(value: string): value is VoiceClipKind {
  return value === 'give' || value === 'receive';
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

function emptyDialectStats(): DialectStats {
  return {
    records: 0,
    healthy: 0,
    failed: 0,
    stale: 0,
    missing: 0,
    other: 0,
    healthyBytes: 0,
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
      ...emptyDialectStats(),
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

async function classifyFile(
  path: string,
  expectedBytes: number,
): Promise<{ classification: Classification; size: number }> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) {
      return { classification: 'pathInvalid', size: 0 };
    }
    if (info.size === 0 || info.size !== expectedBytes) {
      return { classification: 'sizeMismatch', size: info.size };
    }
    return { classification: 'healthy', size: info.size };
  } catch (error) {
    return {
      classification:
        (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'pathInvalid',
      size: 0,
    };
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

    let userRows: UserClipRow[];
    let scoreRows: ScoreClipRow[];
    try {
      const users = await this.pool.query<UserClipRow>(`
        SELECT c.user_id, c.dialect, c.voice_variant, c.kind, c.sanitized_name,
               c.name_hash, c.voice_version, c.status, c.bytes, c.path,
               u.nickname, u.deleted_at
        FROM desk.user_voice_clips c
        LEFT JOIN desk.users u ON u.id = c.user_id
      `);
      const scores = await this.pool.query<ScoreClipRow>(`
        SELECT dialect, voice_variant, score, voice_version, status, bytes, path
        FROM desk.voice_score_clips
      `);
      userRows = users.rows;
      scoreRows = scores.rows;
    } catch {
      return emptyStatus(this.config, 'database_unavailable');
    }

    const referenced = new Set<string>();
    const dialectRows = new Map<VoiceDialect, DialectStats>();
    for (const dialect of VOICE_DIALECT_IDS) {
      dialectRows.set(dialect, emptyDialectStats());
    }

    const record = (
      dialect: VoiceDialect | null,
      classification: Classification,
      healthyBytes: number,
    ): void => {
      status.totals.records += 1;
      status.counts[classification] += 1;
      if (classification === 'healthy') {
        status.totals.healthyBytes += healthyBytes;
      }
      if (!dialect) return;
      const stats = dialectRows.get(dialect);
      if (!stats) return;
      stats.records += 1;
      if (classification === 'healthy') {
        stats.healthy += 1;
        stats.healthyBytes += healthyBytes;
      } else if (classification === 'failed') {
        stats.failed += 1;
      } else if (
        classification === 'versionStale' ||
        classification === 'nameStale'
      ) {
        stats.stale += 1;
      } else if (classification === 'missing') {
        stats.missing += 1;
      } else {
        stats.other += 1;
      }
    };

    for (const row of userRows) {
      const dialect = isVoiceDialect(row.dialect) ? row.dialect : null;
      const variant = isVoiceVariant(row.voice_variant) ? row.voice_variant : null;
      const kindValid = isClipKind(row.kind);
      let expectedPath: string | null = null;
      if (dialect && variant && isClipKind(row.kind)) {
        try {
          expectedPath = resolve(
            voiceClipPath(this.config.staticDir, row.user_id, dialect, variant, row.kind),
          );
          referenced.add(expectedPath);
        } catch {
          expectedPath = null;
        }
      }

      if (!dialect) {
        record(null, 'invalidDialect', 0);
        continue;
      }
      if (!variant || !kindValid) {
        record(dialect, 'pathInvalid', 0);
        continue;
      }
      if (row.status === 'failed') {
        record(dialect, 'failed', 0);
        continue;
      }
      if (row.status !== 'ready' || !expectedPath) {
        record(dialect, 'pathInvalid', 0);
        continue;
      }
      const sanitized =
        row.nickname === null || row.deleted_at !== null
          ? ''
          : sanitizeVoiceNickname(row.nickname);
      if (!sanitized) {
        record(dialect, 'userUnavailable', 0);
        continue;
      }
      const expectedHash = voiceNameHash(
        this.config.voiceVersion,
        dialect,
        variant,
        sanitized,
      );
      if (row.path !== expectedPath) {
        record(dialect, 'pathInvalid', 0);
        continue;
      }
      if (row.voice_version !== this.config.voiceVersion) {
        record(dialect, 'versionStale', 0);
        continue;
      }
      if (row.sanitized_name !== sanitized || row.name_hash !== expectedHash) {
        record(dialect, 'nameStale', 0);
        continue;
      }
      const file = await classifyFile(expectedPath, row.bytes);
      record(dialect, file.classification, file.size);
    }

    for (const row of scoreRows) {
      const dialect = isVoiceDialect(row.dialect) ? row.dialect : null;
      const variant = isVoiceVariant(row.voice_variant) ? row.voice_variant : null;
      const score = Number(row.score);
      const scoreValid =
        Number.isInteger(score) &&
        score >= 1 &&
        score <= 99 &&
        String(score) === String(row.score);
      let expectedPath: string | null = null;
      if (dialect && variant && scoreValid) {
        try {
          expectedPath = resolve(
            voiceScoreClipPath(this.config.staticDir, dialect, variant, score),
          );
          referenced.add(expectedPath);
        } catch {
          expectedPath = null;
        }
      }

      if (!dialect) {
        record(null, 'invalidDialect', 0);
        continue;
      }
      if (!variant || !scoreValid) {
        record(dialect, 'pathInvalid', 0);
        continue;
      }
      if (row.status === 'failed') {
        record(dialect, 'failed', 0);
        continue;
      }
      if (row.status !== 'ready' || !expectedPath) {
        record(dialect, 'pathInvalid', 0);
        continue;
      }
      if (row.path !== expectedPath) {
        record(dialect, 'pathInvalid', 0);
        continue;
      }
      if (row.voice_version !== this.config.voiceVersion) {
        record(dialect, 'versionStale', 0);
        continue;
      }
      const file = await classifyFile(expectedPath, row.bytes);
      record(dialect, file.classification, file.size);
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

    status.byDialect = VOICE_DIALECT_IDS.map((dialect) => ({
      dialect,
      ...(dialectRows.get(dialect) ?? emptyDialectStats()),
    }));
    return status;
  }
}
