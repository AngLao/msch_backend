import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { config } from './config.js';
import { closeDb, pool } from './db.js';
import { createIngressServer, type IngressServer } from './ingress.js';
import { startApiMetricsServer, type ApiMetricsServer } from './monitor/api-metrics.js';
import { createRealtimeServer } from './realtime/tcp.js';
import { startOutboxWorker, type OutboxWorkerHandle } from './services/outbox.js';

function countTcpConnections(app: FastifyInstance): Promise<number | null> {
  return new Promise((resolve) => {
    app.server.getConnections((error, count) => resolve(error ? null : count));
  });
}

async function main(): Promise<void> {
  const app = await buildApp();
  const outboxWorker: OutboxWorkerHandle = startOutboxWorker();
  const realtimeServer = createRealtimeServer();
  let ingressServer: IngressServer | null = null;
  let metricsServer: ApiMetricsServer | null = null;
  let closing = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    try {
      await outboxWorker.stop();
      if (ingressServer) await ingressServer.close();
      await realtimeServer.close();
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
    await app.listen({ port: config.port, host: '::' });
    await realtimeServer.listen(config.tcpPort);
    if (config.ingressPort > 0) {
      ingressServer = createIngressServer({
        tlsHost: config.ingressTlsHost,
        tlsPort: config.ingressTlsPort,
        handleRaw: (client) => realtimeServer.acceptConnection(client),
      });
      await ingressServer.listen(config.ingressPort);
    }
    if (config.apiMetricsSocket) {
      try {
        metricsServer = await startApiMetricsServer({
          socketPath: config.apiMetricsSocket,
          getConnectionLogs: (limit) => realtimeServer.recentLogs(limit),
          getSnapshot: async () => {
            const realtime = realtimeServer.trafficStats();
            const httpConnections = await countTcpConnections(app);
            const totalConnections =
              httpConnections === null
                ? null
                : httpConnections +
                  realtimeServer.connectionCount() +
                  (ingressServer?.connectionCount() ?? 0);
            return {
              capturedAt: new Date().toISOString(),
              api: {
                tcpConnections: totalConnections,
                tcpSockets: realtime.sockets,
                tcpUsers: realtime.users,
                tcpAuthenticatedSockets: realtime.authenticatedSockets,
                tcpAnonymousSockets: realtime.anonymousSockets,
                tcpTraffic: {
                  current: {
                    rxBytes: realtime.currentRxBytes,
                    txBytes: realtime.currentTxBytes,
                    totalBytes: realtime.currentTotalBytes,
                  },
                  total: {
                    rxBytes: realtime.totalRxBytes,
                    txBytes: realtime.totalTxBytes,
                    totalBytes: realtime.totalTotalBytes,
                  },
                },
                onlineUsers: realtime.onlineUsers,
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
