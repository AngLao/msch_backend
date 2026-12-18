import type pg from 'pg';
import type { AdminConfig } from './config.js';
import { requestUnixJson } from '../monitor/unix-client.js';
import type { HostSnapshot, MemorySummary, NetworkRate } from '../monitor/host.js';

export interface ApiMetrics {
  available: boolean;
  reason?: string;
  tcpConnections: number | null;
  tcpSockets: number | null;
  tcpUsers: number | null;
  pool: { total: number; idle: number; waiting: number } | null;
  uptimeSeconds: number | null;
  rssBytes: number | null;
}

export interface PostgresMetrics {
  available: boolean;
  reason?: string;
  maxConnections: number | null;
  serverTotal: number | null;
  database: {
    total: number;
    active: number;
    idle: number;
    idleInTransaction: number;
    waiting: number;
  } | null;
}

export interface AdminMetrics {
  capturedAt: string;
  host: {
    available: boolean;
    reason?: string;
    load: HostSnapshot['load'];
    cpuPercent: number | null;
    memory: MemorySummary | null;
    network: NetworkRate | null;
    uptimeSeconds: number | null;
  };
  api: ApiMetrics;
  postgres: PostgresMetrics;
}

const unavailableHost = {
  available: false,
  reason: 'collector_unavailable',
  load: null,
  cpuPercent: null,
  memory: null,
  network: null,
  uptimeSeconds: null,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function normalizeHost(raw: unknown): AdminMetrics['host'] {
  if (!isRecord(raw)) return unavailableHost;
  if (raw.available !== true) return unavailableHost;
  const loadRaw = isRecord(raw.load) ? raw.load : null;
  const memoryRaw = isRecord(raw.memory) ? raw.memory : null;
  const networkRaw = isRecord(raw.network) ? raw.network : null;
  return {
    available: true,
    load: loadRaw
      ? {
          one: finiteOrNull(loadRaw.one) ?? 0,
          five: finiteOrNull(loadRaw.five) ?? 0,
          fifteen: finiteOrNull(loadRaw.fifteen) ?? 0,
        }
      : null,
    cpuPercent: finiteOrNull(raw.cpuPercent),
    memory: memoryRaw
      ? {
          totalBytes: finiteOrNull(memoryRaw.totalBytes) ?? 0,
          availableBytes: finiteOrNull(memoryRaw.availableBytes) ?? 0,
          usedBytes: finiteOrNull(memoryRaw.usedBytes) ?? 0,
          usedPercent: finiteOrNull(memoryRaw.usedPercent) ?? 0,
          swapTotalBytes: finiteOrNull(memoryRaw.swapTotalBytes) ?? 0,
          swapUsedBytes: finiteOrNull(memoryRaw.swapUsedBytes) ?? 0,
        }
      : null,
    network: networkRaw
      ? {
          interfaceName: typeof networkRaw.interfaceName === 'string' ? networkRaw.interfaceName : '',
          rxBytesPerSec: finiteOrNull(networkRaw.rxBytesPerSec),
          txBytesPerSec: finiteOrNull(networkRaw.txBytesPerSec),
          rxBytesTotal: finiteOrNull(networkRaw.rxBytesTotal) ?? 0,
          txBytesTotal: finiteOrNull(networkRaw.txBytesTotal) ?? 0,
        }
      : null,
    uptimeSeconds: finiteOrNull(raw.uptimeSeconds),
  };
}

const unavailableApi: ApiMetrics = {
  available: false,
  reason: 'api_metrics_unavailable',
  tcpConnections: null,
  tcpSockets: null,
  tcpUsers: null,
  pool: null,
  uptimeSeconds: null,
  rssBytes: null,
};

function normalizeApi(raw: unknown): ApiMetrics {
  if (!isRecord(raw) || !isRecord(raw.api)) return unavailableApi;
  const api = raw.api;
  const poolRaw = isRecord(api.pool) ? api.pool : null;
  return {
    available: true,
    tcpConnections: finiteOrNull(api.tcpConnections),
    tcpSockets: finiteOrNull(api.tcpSockets),
    tcpUsers: finiteOrNull(api.tcpUsers),
    pool: poolRaw
      ? {
          total: finiteOrNull(poolRaw.total) ?? 0,
          idle: finiteOrNull(poolRaw.idle) ?? 0,
          waiting: finiteOrNull(poolRaw.waiting) ?? 0,
        }
      : null,
    uptimeSeconds: finiteOrNull(api.uptimeSeconds),
    rssBytes: finiteOrNull(api.rssBytes),
  };
}

async function collectHost(config: AdminConfig): Promise<AdminMetrics['host']> {
  try {
    const raw = await requestUnixJson(config.sysmonSocket, '/snapshot', 1500);
    return normalizeHost(raw);
  } catch {
    return unavailableHost;
  }
}

async function collectApi(config: AdminConfig): Promise<ApiMetrics> {
  try {
    const raw = await requestUnixJson(config.apiMetricsSocket, '/snapshot', 1500);
    return normalizeApi(raw);
  } catch {
    return unavailableApi;
  }
}

async function collectPostgres(pool: pg.Pool): Promise<PostgresMetrics> {
  const unavailable: PostgresMetrics = {
    available: false,
    reason: 'database_unavailable',
    maxConnections: null,
    serverTotal: null,
    database: null,
  };
  let client: pg.PoolClient | null = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL statement_timeout = '3000ms'");
    const result = await client.query<{
      max_connections: string;
      server_total: string;
      db_total: string;
      active: string;
      idle: string;
      idle_in_transaction: string;
      waiting: string;
    }>(`
      SELECT current_setting('max_connections') AS max_connections,
             count(*) AS server_total,
             count(*) FILTER (WHERE datname = current_database()) AS db_total,
             count(*) FILTER (WHERE datname = current_database() AND state = 'active') AS active,
             count(*) FILTER (WHERE datname = current_database() AND state = 'idle') AS idle,
             count(*) FILTER (
               WHERE datname = current_database() AND state = 'idle in transaction'
             ) AS idle_in_transaction,
             count(*) FILTER (
               WHERE datname = current_database() AND wait_event_type = 'Lock'
             ) AS waiting
      FROM pg_stat_activity
    `);
    await client.query('COMMIT');
    const row = result.rows[0];
    if (!row) throw new Error('missing pg_stat_activity result');
    return {
      available: true,
      maxConnections: Number(row.max_connections),
      serverTotal: Number(row.server_total),
      database: {
        total: Number(row.db_total),
        active: Number(row.active),
        idle: Number(row.idle),
        idleInTransaction: Number(row.idle_in_transaction),
        waiting: Number(row.waiting),
      },
    };
  } catch {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // 保留原始状态
      }
    }
    return unavailable;
  } finally {
    client?.release();
  }
}

export async function collectMetrics(
  config: AdminConfig,
  pool: pg.Pool,
): Promise<AdminMetrics> {
  const [host, api, postgres] = await Promise.all([
    collectHost(config),
    collectApi(config),
    collectPostgres(pool),
  ]);
  return {
    capturedAt: new Date().toISOString(),
    host,
    api,
    postgres,
  };
}
