import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { config } from './config.js';
import { pool } from './db.js';
import { registerRealtime } from './realtime/ws.js';
import { registerRoutes } from './routes.js';
import { registerStatic } from './static.js';

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: config.nodeEnv === 'production' ? 'info' : 'debug',
      redact: ['req.headers.jwttoken', 'headers.jwttoken'],
    },
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(200).send({
        code: 201,
        msg: error.issues[0]?.message ?? '参数错误',
        data: null,
      });
    }
    request.log.error({ err: error }, 'request failed');
    return reply.code(200).send({
      code: 201,
      msg: '服务暂时不可用，请稍后重试',
      data: null,
    });
  });

  app.setNotFoundHandler((_request, reply) =>
    reply.code(200).send({ code: 201, msg: '接口不存在', data: null }),
  );

  app.get('/healthz', async (_request, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ok' };
    } catch {
      return reply.code(503).send({ status: 'error' });
    }
  });

  registerStatic(app);
  await registerRealtime(app);
  registerRoutes(app);
  return app;
}
