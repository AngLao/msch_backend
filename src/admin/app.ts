import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import type pg from 'pg';
import type { AdminConfig } from './config.js';
import { collectConnectionLogs } from './connection-logs.js';
import { DatabaseBrowser } from './database-browser.js';
import { AdminHttpError } from './errors.js';
import { DomainExplorer } from './explorer.js';
import { collectMetrics } from './metrics.js';
import { constantTimeEqual, verifyPassword } from './password.js';
import { csrfMatches, SessionStore } from './session.js';
import { VoiceCacheInspector } from './voice-cache.js';

export const SESSION_COOKIE = 'msch_admin_session';
const MAX_LOGIN_FAILURES = 8;
const LOGIN_BLOCK_MS = 5 * 60 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;

class LoginLimiter {
  private readonly attempts = new Map<
    string,
    { failures: number; firstFailureAt: number; blockedUntil: number }
  >();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  isBlocked(key: string): boolean {
    const entry = this.attempts.get(key);
    if (!entry) return false;
    const now = this.now();
    if (entry.blockedUntil > now) return true;
    if (now - entry.firstFailureAt > LOGIN_WINDOW_MS) this.attempts.delete(key);
    return false;
  }

  recordFailure(key: string): void {
    const now = this.now();
    const existing = this.attempts.get(key);
    const entry =
      !existing || now - existing.firstFailureAt > LOGIN_WINDOW_MS
        ? { failures: 0, firstFailureAt: now, blockedUntil: 0 }
        : existing;
    entry.failures += 1;
    if (entry.failures >= MAX_LOGIN_FAILURES) entry.blockedUntil = now + LOGIN_BLOCK_MS;
    this.attempts.set(key, entry);
    if (this.attempts.size > 1000) {
      const oldest = [...this.attempts.entries()].sort(
        (left, right) => left[1].firstFailureAt - right[1].firstFailureAt,
      )[0];
      if (oldest) this.attempts.delete(oldest[0]);
    }
  }

  recordSuccess(key: string): void {
    this.attempts.delete(key);
  }
}

function cookieValue(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    return part.slice(index + 1).trim() || null;
  }
  return null;
}

function isHttpsRequest(request: FastifyRequest): boolean {
  const forwarded = request.headers['x-forwarded-proto'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0]?.trim();
  return first?.toLowerCase() === 'https' || request.protocol === 'https';
}

function sessionCookie(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secure ? '; Secure' : ''}`;
}

function clearedSessionCookie(secure: boolean): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? '; Secure' : ''}`;
}

function sessionOf(request: FastifyRequest, sessions: SessionStore) {
  const token = cookieValue(request.headers.cookie, SESSION_COOKIE);
  if (!token) throw new AdminHttpError(401, 'AUTH_REQUIRED', '请先登录');
  const session = sessions.get(token);
  if (!session) throw new AdminHttpError(401, 'AUTH_REQUIRED', '登录已失效，请重新登录');
  return { token, session };
}

function requireCsrf(request: FastifyRequest, csrfToken: string): void {
  const provided = request.headers['x-admin-csrf'];
  if (typeof provided !== 'string' || !csrfMatches(csrfToken, provided)) {
    throw new AdminHttpError(403, 'CSRF_FAILED', '请求校验失败，请刷新页面后重试');
  }
}

function queryText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function queryInteger(
  value: unknown,
  name: string,
  min: number,
  max: number,
): number | undefined {
  const text = queryText(value);
  if (text === undefined) return undefined;
  if (!/^[0-9]{1,6}$/.test(text)) {
    throw new AdminHttpError(422, 'INVALID_QUERY', `${name} 必须是整数`);
  }
  const parsed = Number(text);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new AdminHttpError(422, 'INVALID_QUERY', `${name} 超出允许范围`);
  }
  return parsed;
}

function queryBoolean(value: unknown, fallback: boolean): boolean {
  const text = queryText(value);
  if (text === undefined) return fallback;
  if (text === '1' || text.toLowerCase() === 'true') return true;
  if (text === '0' || text.toLowerCase() === 'false') return false;
  throw new AdminHttpError(422, 'INVALID_QUERY', '布尔参数格式无效');
}

function sameOrigin(request: FastifyRequest): void {
  const origin = request.headers.origin;
  const host = request.headers.host;
  if (!origin || !host) {
    throw new AdminHttpError(403, 'ORIGIN_REJECTED', '请求来源无效');
  }
  try {
    const parsed = new URL(origin);
    const protocolAllowed = parsed.protocol === 'http:' || parsed.protocol === 'https:';
    if (!protocolAllowed || parsed.host.toLowerCase() !== host.trim().toLowerCase()) {
      throw new Error('origin mismatch');
    }
  } catch {
    throw new AdminHttpError(403, 'ORIGIN_REJECTED', '请求来源无效');
  }
}

const loginSchema = z
  .object({
    username: z.string().min(1, '请填写用户名').max(64, '用户名过长'),
    password: z.string().min(1, '请填写密码').max(1024, '密码过长'),
  })
  .strict();

const querySchema = z
  .object({
    pageSize: z.number().int().min(1).max(100).default(25),
    offset: z.number().int().min(0).max(10_000).default(0),
    sort: z
      .object({
        column: z.string().min(1).max(64),
        direction: z.enum(['asc', 'desc']),
      })
      .strict()
      .optional(),
    filters: z
      .array(
        z
          .object({
            column: z.string().min(1).max(64),
            op: z.enum([
              'eq',
              'neq',
              'contains',
              'startsWith',
              'gt',
              'gte',
              'lt',
              'lte',
              'isNull',
              'notNull',
            ]),
            value: z.string().max(1000).optional(),
          })
          .strict(),
      )
      .max(8)
      .default([]),
  })
  .strict();

const updateSchema = z
  .object({
    pk: z.object({ id: z.string().min(1).max(64) }).strict(),
    version: z.string().regex(/^[0-9]{1,10}$/, '行版本无效'),
    changes: z.record(z.string(), z.unknown()),
  })
  .strict();

const STATIC_FILES: Record<string, { file: string; contentType: string }> = {
  '/admin/': { file: 'index.html', contentType: 'text/html; charset=utf-8' },
  '/admin/admin.js': { file: 'admin.js', contentType: 'text/javascript; charset=utf-8' },
  '/admin/admin.css': { file: 'admin.css', contentType: 'text/css; charset=utf-8' },
};

export interface AdminAppOptions {
  config: AdminConfig;
  pool: pg.Pool;
  sessions?: SessionStore;
  now?: () => number;
  logger?: boolean;
}

export function buildAdminApp(options: AdminAppOptions): FastifyInstance {
  const { config, pool } = options;
  const now = options.now ?? Date.now;
  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            level: 'info',
            redact: [
              'req.headers.cookie',
              'req.headers.x-admin-csrf',
              'res.headers.set-cookie',
            ],
          },
    bodyLimit: 64 * 1024,
  });
  const sessions = options.sessions ?? new SessionStore(now);
  const limiter = new LoginLimiter(now);
  const browser = new DatabaseBrowser(pool, config.dbWrites);
  const explorer = new DomainExplorer(pool);
  const voiceCache = new VoiceCacheInspector(config, pool);

  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cache-control', 'no-store');
    return payload;
  });

  app.addHook('onRequest', async (request) => {
    if (request.method === 'POST') sameOrigin(request);
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof AdminHttpError) {
      return reply
        .code(error.status)
        .send({ error: { code: error.code, message: error.message } });
    }
    if (error instanceof ZodError) {
      return reply.code(422).send({
        error: { code: 'INVALID_INPUT', message: error.issues[0]?.message ?? '参数错误' },
      });
    }
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    const errorCode =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : '';
    request.log.error(
      { errorName, errorCode, method: request.method, path: request.url },
      'admin request failed',
    );
    return reply
      .code(500)
      .send({ error: { code: 'INTERNAL_ERROR', message: '服务暂时不可用' } });
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: '接口不存在' } }),
  );

  for (const [path, definition] of Object.entries(STATIC_FILES)) {
    app.get(path, async (_request, reply) => {
      try {
        const content = await readFile(join(config.assetsDir, definition.file));
        return reply.type(definition.contentType).send(content);
      } catch {
        return reply.code(404).send();
      }
    });
  }
  app.get('/', async (_request, reply) => reply.redirect('/admin/', 302));
  app.get('/admin', async (_request, reply) => reply.redirect('/admin/', 302));

  app.post('/admin/api/login', async (request, reply) => {
    const body = loginSchema.parse(request.body ?? {});
    const limiterKey = body.username.toLowerCase();
    if (limiter.isBlocked(limiterKey)) {
      request.log.warn('admin login temporarily blocked');
      throw new AdminHttpError(429, 'TRY_LATER', '登录尝试过多，请稍后再试');
    }
    const passwordOk = await verifyPassword(body.password, config.passwordHash);
    const usernameOk = constantTimeEqual(body.username, config.username);
    if (!passwordOk || !usernameOk) {
      limiter.recordFailure(limiterKey);
      request.log.warn('admin login failed');
      await delay(400);
      throw new AdminHttpError(401, 'LOGIN_FAILED', '用户名或密码错误');
    }
    limiter.recordSuccess(limiterKey);
    const created = sessions.create(config.username);
    request.log.info('admin login succeeded');
    reply.header('set-cookie', sessionCookie(created.token, isHttpsRequest(request)));
    return {
      username: created.session.username,
      csrfToken: created.session.csrfToken,
      capabilities: { dbWrites: config.dbWrites },
    };
  });

  app.get('/admin/api/session', async (request) => {
    const { session } = sessionOf(request, sessions);
    return {
      username: session.username,
      csrfToken: session.csrfToken,
      capabilities: { dbWrites: config.dbWrites },
    };
  });

  app.post('/admin/api/logout', async (request, reply) => {
    const { token, session } = sessionOf(request, sessions);
    requireCsrf(request, session.csrfToken);
    sessions.destroy(token);
    reply.header('set-cookie', clearedSessionCookie(isHttpsRequest(request)));
    return { ok: true };
  });

  app.get('/admin/api/overview', async (request) => {
    sessionOf(request, sessions);
    return explorer.overview();
  });

  app.get('/admin/api/sessions', async (request) => {
    sessionOf(request, sessions);
    const query = request.query as Record<string, unknown>;
    return explorer.listSessions({
      roomNo: queryInteger(query.roomNo, 'roomNo', 1, 32767),
      userId: queryText(query.userId),
      search: queryText(query.search),
      beforeCompletionSeq: queryText(query.beforeCompletionSeq),
      limit: queryInteger(query.limit, 'limit', 1, 100),
    });
  });

  app.get<{ Params: { id: string } }>('/admin/api/sessions/:id', async (request) => {
    sessionOf(request, sessions);
    return explorer.getSession(request.params.id);
  });

  app.get('/admin/api/users', async (request) => {
    sessionOf(request, sessions);
    const query = request.query as Record<string, unknown>;
    return explorer.listUsers({
      search: queryText(query.search),
      includeDeleted: queryBoolean(query.includeDeleted, true),
      limit: queryInteger(query.limit, 'limit', 1, 100),
      offset: queryInteger(query.offset, 'offset', 0, 10_000),
    });
  });

  app.get<{ Params: { id: string } }>('/admin/api/users/:id', async (request) => {
    sessionOf(request, sessions);
    return explorer.getUser(request.params.id);
  });

  app.get('/admin/api/data-flow', async (request) => {
    sessionOf(request, sessions);
    const query = request.query as Record<string, unknown>;
    return explorer.dataFlow(queryInteger(query.limit, 'limit', 1, 200));
  });

  app.get('/admin/api/metrics', async (request) => {
    sessionOf(request, sessions);
    return collectMetrics(config, pool);
  });

  app.get('/admin/api/voice-cache', async (request) => {
    sessionOf(request, sessions);
    return voiceCache.get();
  });

  app.get('/admin/api/connection-logs', async (request) => {
    sessionOf(request, sessions);
    const query = request.query as { limit?: unknown };
    const rawLimit = typeof query.limit === 'string' ? Number(query.limit) : 200;
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 500 ? rawLimit : 200;
    return collectConnectionLogs(config, pool, limit);
  });

  app.get('/admin/api/tables', async (request) => {
    sessionOf(request, sessions);
    return { tables: await browser.listTables(), dbWrites: config.dbWrites };
  });

  app.post<{ Params: { table: string } }>('/admin/api/tables/:table/query', async (request) => {
    const { session } = sessionOf(request, sessions);
    requireCsrf(request, session.csrfToken);
    const input = querySchema.parse(request.body ?? {});
    return browser.query(request.params.table, input);
  });

  app.post<{ Params: { table: string } }>('/admin/api/tables/:table/update', async (request) => {
    const { session } = sessionOf(request, sessions);
    requireCsrf(request, session.csrfToken);
    const input = updateSchema.parse(request.body ?? {});
    return browser.update(request.params.table, input, session.username);
  });

  app.get('/admin/api/audit', async (request) => {
    sessionOf(request, sessions);
    const query = request.query as { limit?: unknown };
    const limit = typeof query.limit === 'string' ? Number(query.limit) : 50;
    return { items: await browser.listAudit(Number.isFinite(limit) ? limit : 50) };
  });

  return app;
}
