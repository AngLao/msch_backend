import { chmod, mkdir, rm } from 'node:fs/promises';
import http from 'node:http';
import { dirname } from 'node:path';
import {
  MAX_CONNECTION_LOG_LIMIT,
  type ConnectionLogSnapshot,
} from '../realtime/connection-log.js';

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
  getConnectionLogs?: (limit: number) => ConnectionLogSnapshot;
}): Promise<ApiMetricsServer> {
  await mkdir(dirname(options.socketPath), { recursive: true });
  await rm(options.socketPath, { force: true });

  const server = http.createServer((request, response) => {
    const sendJson = (status: number, payload: unknown): void => {
      const body = JSON.stringify(payload);
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      });
      response.end(body);
    };
    if (request.method !== 'GET') {
      response.writeHead(404);
      response.end();
      return;
    }
    const url = new URL(request.url ?? '/', 'http://unix');
    if (url.pathname === '/snapshot') {
      void options
        .getSnapshot()
        .then((snapshot) => sendJson(200, snapshot))
        .catch(() => {
          response.writeHead(503);
          response.end();
        });
      return;
    }
    if (url.pathname === '/logs' && options.getConnectionLogs) {
      const rawLimit = url.searchParams.get('limit');
      let limit = 200;
      if (rawLimit !== null) {
        if (!/^[0-9]{1,4}$/.test(rawLimit)) {
          sendJson(400, { error: 'INVALID_LIMIT' });
          return;
        }
        const parsed = Number(rawLimit);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_CONNECTION_LOG_LIMIT) {
          sendJson(400, { error: 'INVALID_LIMIT' });
          return;
        }
        limit = parsed;
      }
      try {
        sendJson(200, options.getConnectionLogs(limit));
      } catch {
        response.writeHead(503);
        response.end();
      }
      return;
    }
    response.writeHead(404);
    response.end();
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
