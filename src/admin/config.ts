import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { isValidPasswordHash } from './password.js';

export interface AdminConfig {
  enabled: boolean;
  host: string;
  port: number;
  databaseUrl: string;
  username: string;
  passwordHash: string;
  dbWrites: boolean;
  staticDir: string;
  assetsDir: string;
  apiMetricsSocket: string;
  sysmonSocket: string;
  voiceVersion: string;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = (env[name] ?? '').trim();
  if (!value) throw new Error(`管理台缺少 ${name}`);
  return value;
}

function parsePort(raw: string | undefined): number {
  const port = Number(raw ?? '3200');
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('ADMIN_PORT 配置无效');
  }
  return port;
}

export function parseAdminConfig(env: NodeJS.ProcessEnv): AdminConfig {
  const username = required(env, 'ADMIN_USERNAME');
  if (!/^[A-Za-z0-9._@-]{1,64}$/.test(username)) {
    throw new Error('ADMIN_USERNAME 只能包含字母、数字、点、下划线、@ 和连字符，且不超过 64 个字符');
  }
  const passwordHash = required(env, 'ADMIN_PASSWORD_HASH');
  if (!isValidPasswordHash(passwordHash)) {
    throw new Error('ADMIN_PASSWORD_HASH 格式无效');
  }
  const databaseUrl = required(env, 'DATABASE_URL');
  const enabled = env.ADMIN_ENABLED === '1';
  const dbWrites = env.ADMIN_DB_WRITES === '1';
  const staticDir = resolve(env.ADMIN_STATIC_DIR ?? env.STATIC_DIR ?? './data/static');
  const assetsDir = resolve(env.ADMIN_ASSETS_DIR ?? './admin');
  if (!existsSync(assetsDir)) throw new Error('管理台静态页面目录不存在');

  return Object.freeze({
    enabled,
    host: env.ADMIN_HOST ?? '127.0.0.1',
    port: parsePort(env.ADMIN_PORT),
    databaseUrl,
    username,
    passwordHash,
    dbWrites,
    staticDir,
    assetsDir,
    apiMetricsSocket: env.ADMIN_API_METRICS_SOCKET ?? '/data/monitor/api.sock',
    sysmonSocket: env.ADMIN_SYSMON_SOCKET ?? '/data/monitor/sysmon.sock',
    voiceVersion: env.ADMIN_VOICE_VERSION ?? 'edge-1',
  });
}
