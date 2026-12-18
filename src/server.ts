import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { config } from './config.js';
import { closeDb, pool } from './db.js';
import { startApiMetricsServer, type ApiMetricsServer } from './monitor/api-metrics.js';
import { hub } from './realtime/hub.js';
import { startOutboxWorker, type OutboxWorkerHandle } from './services/outbox.js';

function countTcpConnections(app: FastifyInstance): Promise<number | null> {
  return new Promise((resolve) => {
    app.server.getConnections((error, count) => resolve(error ? null : count));
  });
}

async function main(): Promise<void> {
  const app = await buildApp();
  const outboxWorker: OutboxWorkerHandle = startOutboxWorker();
  let metricsServer: ApiMetricsServer | null = null;
  let closing = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    try {
      await outboxWorker.stop();
      if (metricsServer) await metricsServer.close();
      await app.close();
      await closeDb();
      process.exit(0);
    } catch (error) {
      app.log.error(error);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  try {
    await app.listen({ port: config.port, host: '0.0.0.0' });
    if (config.apiMetricsSocket) {
      try {
        metricsServer = await startApiMetricsServer({
          socketPath: config.apiMetricsSocket,
          getSnapshot: async () => {
            const ws = hub.stats();
            return {
              capturedAt: new Date().toISOString(),
              api: {
                tcpConnections: await countTcpConnections(app),
                wsSockets: ws.sockets,
                wsUsers: ws.users,
                pool: {
                  total: pool.totalCount,
                  idle: pool.idleCount,
                  waiting: pool.waitingCount,
                },
                uptimeSeconds: Math.round(process.uptime()),
                rssBytes: process.memoryUsage().rss,
              },
            };
          },
        });
      } catch (error) {
        app.log.warn({ err: error }, 'api metrics socket unavailable');
      }
    }
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

void main();
