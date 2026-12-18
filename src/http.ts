import type { FastifyInstance, FastifyReply } from 'fastify';
import { ZodError, type ZodType } from 'zod';
import { verifyToken } from './auth.js';
import { BizError, CODE_AUTH, CODE_BUSINESS } from './errors.js';

export interface HandlerContext<TBody> {
  body: TBody;
  userId: string;
  reply: FastifyReply;
}

export interface PostOptions<TBody> {
  auth?: boolean;
  schema: ZodType<TBody>;
  bodyLimit?: number;
}

async function authenticate(header: string | string[] | undefined): Promise<string> {
  const token = Array.isArray(header) ? header[0] : header;
  if (!token) throw new BizError(CODE_AUTH, '登录已失效，请重新登录');
  return verifyToken(token);
}

function errorPayload(error: unknown, binary = false): { status: number; body: { code: number; msg: string; data: null } } {
  if (error instanceof BizError) {
    return {
      status: binary ? (error.code === CODE_AUTH ? 401 : 400) : 200,
      body: { code: error.code, msg: error.message, data: null },
    };
  }
  if (error instanceof ZodError) {
    return {
      status: binary ? 400 : 200,
      body: { code: CODE_BUSINESS, msg: error.issues[0]?.message ?? '参数错误', data: null },
    };
  }
  console.error('[api] unhandled error', error);
  return {
    status: binary ? 500 : 200,
    body: { code: CODE_BUSINESS, msg: '服务暂时不可用，请稍后重试', data: null },
  };
}

export function post<TBody, TResult>(
  app: FastifyInstance,
  path: string,
  options: PostOptions<TBody>,
  handler: (ctx: HandlerContext<TBody>) => Promise<TResult>,
): void {
  app.post(path, { bodyLimit: options.bodyLimit }, async (request, reply) => {
    try {
      const userId = options.auth === false ? '' : await authenticate(request.headers.jwttoken);
      const body = options.schema.parse(request.body ?? {});
      const result = await handler({ body, userId, reply });
      if (reply.sent) return;
      return reply.send({ code: 200, msg: 'ok', data: result === undefined ? {} : result });
    } catch (error) {
      if (reply.sent) return;
      const payload = errorPayload(error);
      return reply.code(payload.status).send(payload.body);
    }
  });
}

export function postBinary<TBody>(
  app: FastifyInstance,
  path: string,
  options: Omit<PostOptions<TBody>, 'auth'>,
  handler: (ctx: HandlerContext<TBody>) => Promise<{ buffer: Buffer; contentType: string }>,
): void {
  app.post(path, { bodyLimit: options.bodyLimit }, async (request, reply) => {
    try {
      const userId = await authenticate(request.headers.jwttoken);
      const body = options.schema.parse(request.body ?? {});
      const result = await handler({ body, userId, reply });
      return reply.type(result.contentType).send(result.buffer);
    } catch (error) {
      const payload = errorPayload(error, true);
      return reply.code(payload.status).send(payload.body);
    }
  });
}
