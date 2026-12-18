import { chmod, mkdir, rm } from 'node:fs/promises';
import http from 'node:http';
import { dirname } from 'node:path';

export interface ApiMetricsSnapshot {
  capturedAt: string;
  api: {
    tcpConnections: number | null;
    tcpSockets: number;
    tcpUsers: number;
    tcpAuthenticatedSockets: number;
    tcpAnonymousSockets: number;
    tcpTraffic: {
      current: ApiTrafficTotals;
      total: ApiTrafficTotals;
    };
    onlineUsers: ApiOnlineUser[];
    pool: { total: number; idle: number; waiting: number };
    uptimeSeconds: number;
    rssBytes: number;
  };
}

export interface ApiTrafficTotals {
  rxBytes: number;
  txBytes: number;
  totalBytes: number;
}

export interface ApiOnlineUser {
  userId: string;
  connections: number;
  connectedAt: string;
  rxBytes: number;
  txBytes: number;
  totalBytes: number;
}

export interface ApiMetricsServer {
  close: () => Promise<void>;
}

export async function startApiMetricsServer(options: {
  socketPath: string;
  getSnapshot: () => Promise<ApiMetricsSnapshot>;
}): Promise<ApiMetricsServer> {
  await mkdir(dirname(options.socketPath), { recursive: true });
  await rm(options.socketPath, { force: true });

  const server = http.createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/snapshot') {
      response.writeHead(404);
      response.end();
      return;
    }
    void options
      .getSnapshot()
      .then((snapshot) => {
        const body = JSON.stringify(snapshot);
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(body),
        });
        response.end(body);
      })
      .catch(() => {
        response.writeHead(503);
        response.end();
      });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.socketPath, () => resolve());
  });
  await chmod(options.socketPath, 0o660);

  return {
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(options.socketPath, { force: true });
    },
  };
}
