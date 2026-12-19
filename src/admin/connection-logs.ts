import type pg from 'pg';
import {
  CONNECTION_LOG_CATEGORIES,
  CONNECTION_LOG_OUTCOMES,
  MAX_CONNECTION_LOG_LIMIT,
  clientIpVersion,
  normalizeClientIp,
  type ConnectionLogCategory,
  type ConnectionLogOutcome,
} from '../realtime/connection-log.js';
import { requestUnixJson } from '../monitor/unix-client.js';
import type { AdminConfig } from './config.js';
import { resolveNicknames } from './metrics.js';

export interface ConnectionLogEntryView {
  id: number;
  occurredAt: string;
  connectionId: number;
  category: ConnectionLogCategory;
  event: string;
  outcome: ConnectionLogOutcome;
  userId: string | null;
  nickname: string | null;
  ip: string | null;
  ipVersion: 4 | 6 | null;
  path: string | null;
  code: number | null;
  message: string;
}

export interface ConnectionLogsView {
  available: boolean;
  reason?: string;
  capturedAt: string;
  capacity: number;
  totalRecorded: number;
  entries: ConnectionLogEntryView[];
}

const MAX_ENTRIES = 1000;
const CATEGORY_SET = new Set<string>(CONNECTION_LOG_CATEGORIES);
const OUTCOME_SET = new Set<string>(CONNECTION_LOG_OUTCOMES);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

function isoDateOrNull(value: unknown): string | null {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;
}

function optionalText(value: unknown, maxLength: number): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > maxLength) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function unavailableLogs(reason: string): ConnectionLogsView {
  return {
    available: false,
    reason,
    capturedAt: new Date().toISOString(),
    capacity: 0,
    totalRecorded: 0,
    entries: [],
  };
}

function normalizeEntry(raw: unknown): ConnectionLogEntryView | null {
  if (!isRecord(raw)) return null;
  const id = nonNegativeInt(raw.id);
  const connectionId = nonNegativeInt(raw.connectionId);
  const occurredAt = isoDateOrNull(raw.occurredAt);
  if (id === null || id < 1 || connectionId === null || occurredAt === null) return null;
  if (typeof raw.category !== 'string' || !CATEGORY_SET.has(raw.category)) return null;
  if (typeof raw.outcome !== 'string' || !OUTCOME_SET.has(raw.outcome)) return null;
  if (
    typeof raw.event !== 'string' ||
    !/^[A-Za-z0-9_.-]{1,32}$/.test(raw.event)
  ) {
    return null;
  }
  const userId = optionalText(raw.userId, 64);
  const path = optionalText(raw.path, 200);
  if (userId === undefined || path === undefined) return null;
  let ip: string | null = null;
  if (raw.ip !== null && raw.ip !== undefined) {
    if (typeof raw.ip !== 'string') return null;
    const trimmedIp = raw.ip.trim();
    if (trimmedIp.length > 0) {
      ip = normalizeClientIp(trimmedIp);
      if (ip === null) return null;
    }
  }
  const code = raw.code === null || raw.code === undefined ? null : raw.code;
  if (code !== null && (typeof code !== 'number' || !Number.isInteger(code))) return null;
  if (typeof raw.message !== 'string' || raw.message.length > 240) return null;
  const ipVersion = clientIpVersion(ip);
  if (
    raw.ipVersion !== undefined &&
    raw.ipVersion !== null &&
    raw.ipVersion !== ipVersion
  ) {
    return null;
  }
  return {
    id,
    occurredAt,
    connectionId,
    category: raw.category as ConnectionLogCategory,
    event: raw.event,
    outcome: raw.outcome as ConnectionLogOutcome,
    userId,
    nickname: null,
    ip,
    ipVersion,
    path,
    code,
    message: raw.message,
  };
}

export function normalizeConnectionLogs(raw: unknown): ConnectionLogsView {
  if (!isRecord(raw) || !Array.isArray(raw.entries)) {
    return unavailableLogs('api_logs_invalid');
  }
  const entries: ConnectionLogEntryView[] = [];
  for (const item of raw.entries.slice(0, MAX_ENTRIES)) {
    const entry = normalizeEntry(item);
    if (entry) entries.push(entry);
  }
  return {
    available: true,
    capturedAt: isoDateOrNull(raw.capturedAt) ?? new Date().toISOString(),
    capacity: nonNegativeInt(raw.capacity) ?? 0,
    totalRecorded: nonNegativeInt(raw.totalRecorded) ?? 0,
    entries,
  };
}

export async function collectConnectionLogs(
  config: AdminConfig,
  pool: pg.Pool,
  limit = 200,
): Promise<ConnectionLogsView> {
  const safeLimit =
    Number.isInteger(limit) && limit >= 1 && limit <= MAX_CONNECTION_LOG_LIMIT ? limit : 200;
  if (!config.apiMetricsSocket) return unavailableLogs('api_logs_unavailable');
  let raw: unknown;
  try {
    raw = await requestUnixJson(
      config.apiMetricsSocket,
      `/logs?limit=${safeLimit}`,
      1500,
    );
  } catch {
    return unavailableLogs('api_logs_unavailable');
  }
  const result = normalizeConnectionLogs(raw);
  if (!result.available) return result;
  const userIds = [
    ...new Set(
      result.entries
        .map((entry) => entry.userId)
        .filter((id): id is string => id !== null),
    ),
  ];
  if (userIds.length === 0) return result;
  try {
    const nicknames = await resolveNicknames(pool, userIds);
    result.entries = result.entries.map((entry) =>
      entry.userId ? { ...entry, nickname: nicknames.get(entry.userId) ?? null } : entry,
    );
  } catch {
    // 昵称解析失败不影响连接日志本身
  }
  return result;
}
