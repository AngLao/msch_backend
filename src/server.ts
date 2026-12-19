import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { config } from './config.js';
import { closeDb, pool } from './db.js';
import { createIngressServer, type IngressServer } from './ingress.js';
import { startApiMetricsServer, type ApiMetricsServer } from './monitor/api-metrics.js';
import { ConnectionLog } from './realtime/connection-log.js';
import { createRealtimeServer } from './realtime/tcp.js';
import type { RealtimeTrafficSnapshot } from './realtime/tcp.js';
import { realtimeWsServerOf } from './realtime/ws.js';
import { startOutboxWorker, type OutboxWorkerHandle } from './services/outbox.js';
import { scheduleScoreVoiceClips } from './services/voice.js';
import { voiceStream } from './voice-stream/manager.js';

function countTcpConnections(app: FastifyInstance): Promise<number | null> {
  return new Promise((resolve) => {
    app.server.getConnections((error, count) => resolve(error ? null : count));
  });
}

function mergeTrafficStats(
  tcp: RealtimeTrafficSnapshot,
  ws: RealtimeTrafficSnapshot,
): RealtimeTrafficSnapshot {
  const onlineUsers = new Map<string, RealtimeTrafficSnapshot['onlineUsers'][number]>();
  for (const user of [...tcp.onlineUsers, ...ws.onlineUsers]) {
    const existing = onlineUsers.get(user.userId);
    if (!existing) {
      onlineUsers.set(user.userId, { ...user });
      continue;
    }
    existing.connections += user.connections;
    existing.connectedAt =
      existing.connectedAt <= user.connectedAt ? existing.connectedAt : user.connectedAt;
    existing.rxBytes += user.rxBytes;
    existing.txBytes += user.txBytes;
    existing.totalBytes = existing.rxBytes + existing.txBytes;
  }
  return {
    sockets: tcp.sockets + ws.sockets,
    users: onlineUsers.size,
    authenticatedSockets: tcp.authenticatedSockets + ws.authenticatedSockets,
    anonymousSockets: tcp.anonymousSockets + ws.anonymousSockets,
    currentRxBytes: tcp.currentRxBytes + ws.currentRxBytes,
    currentTxBytes: tcp.currentTxBytes + ws.currentTxBytes,
    currentTotalBytes: tcp.currentTotalBytes + ws.currentTotalBytes,
    totalRxBytes: tcp.totalRxBytes + ws.totalRxBytes,
    totalTxBytes: tcp.totalTxBytes + ws.totalTxBytes,
    totalTotalBytes: tcp.totalTotalBytes + ws.totalTotalBytes,
    onlineUsers: [...onlineUsers.values()].sort(
      (left, right) =>
        right.totalBytes - left.totalBytes || left.userId.localeCompare(right.userId),
    ),
  };
}

async function main(): Promise<void> {
  const connectionLog = new ConnectionLog();
  const app = await buildApp({ connectionLog });
  const outboxWorker: OutboxWorkerHandle = startOutboxWorker();
  const realtimeServer = createRealtimeServer({ connectionLog });
  let ingressServer: IngressServer | null = null;
  let metricsServer: ApiMetricsServer | null = null;
  let closing = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    try {
      await outboxWorker.stop();
      voiceStream.closeAll();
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
    await voiceStream.init();
    // 启动后后台预热四种方言的女声 1–99 分整句缓存；失败不影响服务。
    scheduleScoreVoiceClips();
    if (config.ingressPort > 0) {
      ingressServer = createIngressServer({
        tlsHost: config.ingressTlsHost,
        tlsPort: config.ingressTlsPort,
        handleRaw: (client, info) =>
          realtimeServer.acceptConnection(client, info.clientIp),
      });
      await ingressServer.listen(config.ingressPort);
    }
    if (config.apiMetricsSocket) {
      try {
        metricsServer = await startApiMetricsServer({
          socketPath: config.apiMetricsSocket,
          getConnectionLogs: (limit) => realtimeServer.recentLogs(limit),
          getSnapshot: async () => {
            const tcpTraffic = realtimeServer.trafficStats();
            const wsTraffic = realtimeWsServerOf(app)?.trafficStats();
            const realtime = wsTraffic ? mergeTrafficStats(tcpTraffic, wsTraffic) : tcpTraffic;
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
