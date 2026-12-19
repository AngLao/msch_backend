import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { resolveClientIp } from '../realtime/connection-log.js';
import { voiceStream } from './manager.js';

const STREAM_HEADERS = {
  'Content-Type': 'audio/mpeg',
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Accept-Ranges': 'none',
  'X-Accel-Buffering': 'no',
} as const;

function sendStreamError(reply: FastifyReply, status: 404 | 410 | 429 | 503): FastifyReply {
  const text =
    status === 429
      ? 'Too Many Requests'
      : status === 503
        ? 'Service Unavailable'
        : status === 410
          ? 'Gone'
          : 'Not Found';
  return reply
    .code(status)
    .header('cache-control', 'no-store')
    .header('x-content-type-options', 'nosniff')
    .type('text/plain; charset=utf-8')
    .send(text);
}

/**
 * 后台语音播报流路由（对“不得新增业务 HTTP 路由”的显式例外）：
 * 仅凭 URL 中的 ticket 鉴权，不经过 /api/v1 信封，不要求 Authorization，
 * 也不记录完整 URL/ticket。请求日志在路由级关闭（logLevel: silent）。
 */
export function registerVoiceStreamRoute(app: FastifyInstance): void {
  app.route({
    method: ['GET', 'HEAD'],
    url: '/voice/stream/:ticket',
    logLevel: 'silent',
    handler: (request: FastifyRequest, reply: FastifyReply) => {
      const params = request.params as { ticket?: unknown };
      const ticket = typeof params.ticket === 'string' ? params.ticket : '';
      const clientIp = resolveClientIp(
        request.raw.socket.remoteAddress ?? null,
        request.headers['x-forwarded-for'],
      );
      const resolved = voiceStream.resolveTicket(ticket, clientIp);
      if (!resolved.ok) {
        return sendStreamError(reply, resolved.status);
      }
      if (request.method === 'HEAD') {
        reply.hijack();
        const res = reply.raw;
        try {
          res.writeHead(200, STREAM_HEADERS);
          res.end();
        } catch {
          res.destroy();
        }
        return;
      }
      if (!voiceStream.canAcceptConnection(resolved.stream)) {
        return sendStreamError(reply, 503);
      }
      reply.hijack();
      try {
        voiceStream.startConnection(resolved.stream, request.raw, reply.raw);
      } catch {
        try {
          reply.raw.destroy();
        } catch {
          // 响应已销毁
        }
      }
    },
  });
}
