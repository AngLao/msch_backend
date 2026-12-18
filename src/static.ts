import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { config } from './config.js';

const MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
};

export function registerStatic(app: FastifyInstance): void {
  app.get('/static/avatars/:name', async (request, reply) => {
    const params = request.params as { name?: unknown };
    const name = typeof params.name === 'string' ? params.name : '';
    if (!/^[a-f0-9]{24}\.(jpg|png|webp|gif)$/.test(name)) {
      return reply.code(404).send();
    }
    const file = join(config.staticDir, 'avatars', name);
    if (!existsSync(file)) return reply.code(404).send();
    const ext = name.slice(name.lastIndexOf('.') + 1);
    return reply
      .header('cache-control', 'public, max-age=31536000, immutable')
      .type(MIME[ext] ?? 'application/octet-stream')
      .send(createReadStream(file));
  });
}
