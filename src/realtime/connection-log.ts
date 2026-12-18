import { isIP } from 'node:net';

export const CONNECTION_LOG_CATEGORIES = [
  'connection',
  'auth',
  'session',
  'request',
  'protocol',
] as const;

export type ConnectionLogCategory = (typeof CONNECTION_LOG_CATEGORIES)[number];

export const CONNECTION_LOG_OUTCOMES = ['info', 'success', 'rejected'] as const;

export type ConnectionLogOutcome = (typeof CONNECTION_LOG_OUTCOMES)[number];

export interface ConnectionLogEntry {
  id: number;
  occurredAt: string;
  connectionId: number;
  category: ConnectionLogCategory;
  event: string;
  outcome: ConnectionLogOutcome;
  userId: string | null;
  ip: string | null;
  path: string | null;
  code: number | null;
  message: string;
}

export interface ConnectionLogInput {
  connectionId: number;
  category: ConnectionLogCategory;
  event: string;
  outcome: ConnectionLogOutcome;
  userId?: string | null;
  ip?: string | null;
  path?: string | null;
  code?: number | null;
  message: string;
}

export interface ConnectionLogSnapshot {
  capturedAt: string;
  capacity: number;
  totalRecorded: number;
  entries: ConnectionLogEntry[];
}

export const DEFAULT_CONNECTION_LOG_CAPACITY = 500;
export const MAX_CONNECTION_LOG_LIMIT = 500;

const MAX_EVENT_LENGTH = 32;
const MAX_USER_ID_LENGTH = 64;
const MAX_IP_LENGTH = 64;
const MAX_PATH_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 240;

function sanitizeText(value: string, maxLength: number): string {
  // 去掉控制字符，避免日志页面出现换行/终端控制序列；按码元截断足以限制体积。
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLength);
}

function sanitizeOptionalText(value: string | null | undefined, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const sanitized = sanitizeText(value, maxLength);
  return sanitized.length > 0 ? sanitized : null;
}

export function normalizeClientIp(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IP_LENGTH) return null;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(trimmed);
  const candidate = mapped?.[1] ?? trimmed;
  return isIP(candidate) ? candidate : null;
}

export interface ConnectionLogOptions {
  capacity?: number;
  now?: () => number;
}

export class ConnectionLog {
  private readonly capacity: number;
  private readonly now: () => number;
  private readonly entries: ConnectionLogEntry[] = [];
  private nextId = 1;
  private nextConnectionId = 1;
  private totalRecorded = 0;

  constructor(options: ConnectionLogOptions = {}) {
    const capacity = options.capacity ?? DEFAULT_CONNECTION_LOG_CAPACITY;
    this.capacity = Number.isInteger(capacity) && capacity > 0 ? capacity : DEFAULT_CONNECTION_LOG_CAPACITY;
    this.now = options.now ?? Date.now;
  }

  allocateConnectionId(): number {
    const id = this.nextConnectionId;
    this.nextConnectionId += 1;
    return id;
  }

  append(input: ConnectionLogInput): ConnectionLogEntry {
    const entry: ConnectionLogEntry = {
      id: this.nextId,
      occurredAt: new Date(this.now()).toISOString(),
      connectionId: input.connectionId,
      category: input.category,
      event: sanitizeText(input.event, MAX_EVENT_LENGTH) || 'unknown',
      outcome: input.outcome,
      userId: sanitizeOptionalText(input.userId, MAX_USER_ID_LENGTH),
      ip: normalizeClientIp(input.ip),
      path: sanitizeOptionalText(input.path, MAX_PATH_LENGTH),
      code: typeof input.code === 'number' && Number.isInteger(input.code) ? input.code : null,
      message: sanitizeText(input.message, MAX_MESSAGE_LENGTH),
    };
    this.nextId += 1;
    this.totalRecorded += 1;
    this.entries.push(entry);
    if (this.entries.length > this.capacity) {
      this.entries.splice(0, this.entries.length - this.capacity);
    }
    return { ...entry };
  }

  snapshot(limit = 200): ConnectionLogSnapshot {
    const requested =
      typeof limit === 'number' && Number.isInteger(limit) && limit > 0
        ? limit
        : 200;
    const bounded = Math.min(requested, this.capacity);
    const start = Math.max(0, this.entries.length - bounded);
    return {
      capturedAt: new Date(this.now()).toISOString(),
      capacity: this.capacity,
      totalRecorded: this.totalRecorded,
      entries: this.entries
        .slice(start)
        .reverse()
        .map((entry) => ({ ...entry })),
    };
  }
}
