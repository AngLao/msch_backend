import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { verifyToken } from './auth.js';
import { CODE_AUTH, CODE_BUSINESS } from './errors.js';
import { ConnectionLog, normalizeClientIp } from './realtime/connection-log.js';
import { eventStreams } from './realtime/events.js';
import { MAX_FRAME_BYTES } from './realtime/framing.js';
import { hub } from './realtime/hub.js';
import { nowIso } from './realtime/protocol.js';
import { dispatchRpc, type RpcResponse } from './routes.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function forwardedClientIp(request: FastifyRequest): string | null {
  const header = request.headers['x-forwarded-for'];
  const first = Array.isArray(header)
    ? header[0]
    : typeof header === 'string'
      ? header.split(',')[0]?.trim()
      : undefined;
  return normalizeClientIp(first ?? request.raw.socket.remoteAddress ?? null);
}

async function resolveUserId(authorization: unknown): Promise<string | null> {
  if (typeof authorization !== 'string') return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(authorization.trim());
  if (!match || !match[1]) return null;
  try {
    return await verifyToken(match[1]);
  } catch {
    return null;
  }
}

function sendEnvelope(
  reply: FastifyReply,
  response: RpcResponse,
  closeUserId: string | null = null,
): FastifyReply {
  if (closeUserId !== null) {
    let fallback: ReturnType<typeof setTimeout> | null = null;
    const closeUser = (): void => {
      if (fallback) {
        clearTimeout(fallback);
        fallback = null;
      }
      hub.closeUser(closeUserId);
    };
    const raw = reply.raw;
    if (raw.writableEnded || raw.destroyed) {
      closeUser();
    } else {
      raw.once('finish', closeUser);
      raw.once('close', closeUser);
      fallback = setTimeout(closeUser, 1000);
      fallback.unref?.();
    }
  }
  return reply
    .code(200)
    .type('application/json; charset=utf-8')
    .send({
      code: response.code,
      msg: response.msg,
      data: response.data,
      ...(response.encoding ? { encoding: response.encoding } : {}),
      serverTime: nowIso(),
    });
}

/**
 * HTTP 回退通道：POST /api/v1<path> 与持久连接共享业务方法、业务码与响应信封，
 * 认证通过 Authorization: Bearer <jwttoken> 表达；另提供事件轮询 POST /api/v1/events/poll。
 */
export function registerHttpApi(
  app: FastifyInstance,
  options: { connectionLog?: ConnectionLog } = {},
): void {
  const connectionLog = options.connectionLog;
  app.post(
    '/api/v1/*',
    { bodyLimit: MAX_FRAME_BYTES },
    async (request, reply) => {
      const params = request.params as { '*': string };
      const suffix = typeof params['*'] === 'string' ? params['*'] : '';
      const path = `/${suffix.replace(/^\/+/, '')}`;
      const body = request.body === undefined ? {} : request.body;
      const userId = await resolveUserId(request.headers.authorization);

      if (path === '/events/poll') {
        if (!userId) {
          return sendEnvelope(reply, {
            code: CODE_AUTH,
            msg: '登录已失效，请重新登录',
            data: null,
          });
        }
        if (!isPlainObject(body) || typeof body.cursor !== 'string') {
          return sendEnvelope(reply, {
            code: CODE_BUSINESS,
            msg: '参数错误',
            data: null,
          });
        }
        return sendEnvelope(reply, {
          code: 200,
          msg: 'ok',
          data: eventStreams.poll(userId, body.cursor),
        });
      }

      const response = await dispatchRpc({ path, data: body, userId });
      if (connectionLog) {
        const ip = forwardedClientIp(request);
        connectionLog.append({
          connectionId: 0,
          ip,
          category: 'request',
          event: 'request',
          outcome: response.code === 200 ? 'success' : 'rejected',
          userId,
          path,
          code: response.code,
          message: response.code === 200 ? '请求成功' : response.msg,
        });
        if (path === '/user/logOff' && response.code === 200 && userId) {
          connectionLog.append({
            connectionId: 0,
            ip,
            category: 'session',
            event: 'logOff',
            outcome: 'success',
            userId,
            path,
            code: 200,
            message: '用户退出登录',
          });
        }
      }
      const closeUserId =
        path === '/user/logOff' && response.code === 200 && userId ? userId : null;
      return sendEnvelope(reply, response, closeUserId);
    },
  );
}
