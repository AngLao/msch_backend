import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import { WebSocket, type RawData } from 'ws';
import { verifyToken } from '../auth.js';
import { WS_PROTOCOL_VERSION } from './notify.js';
import { hub } from './hub.js';

const AUTH_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 30_000;

function nowIso(): string {
  return new Date().toISOString();
}

function send(socket: WebSocket, frame: unknown): void {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // 连接已关闭
  }
}

export async function registerRealtime(app: FastifyInstance): Promise<void> {
  await app.register(websocket);

  app.get('/ws', { websocket: true }, (socket) => {
    let userId: string | null = null;
    let authPending = false;

    const authTimer = setTimeout(() => {
      if (userId === null) closeSocket(socket, 4401, 'unauthorized');
    }, AUTH_TIMEOUT_MS);
    authTimer.unref();

    socket.on('message', (raw: RawData) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (typeof parsed !== 'object' || parsed === null) return;
      const frame = parsed as {
        type?: unknown;
        token?: unknown;
        protocolVersion?: unknown;
      };

      if (userId === null) {
        if (frame.type !== 'auth') return;
        if (frame.protocolVersion !== WS_PROTOCOL_VERSION) {
          clearTimeout(authTimer);
          closeSocket(socket, 4402, 'protocol version mismatch');
          return;
        }
        if (typeof frame.token !== 'string' || !frame.token) {
          clearTimeout(authTimer);
          closeSocket(socket, 4401, 'unauthorized');
          return;
        }
        if (authPending) return;
        authPending = true;
        void verifyToken(frame.token)
          .then((id) => {
            authPending = false;
            if (socket.readyState !== WebSocket.OPEN || userId !== null) return;
            userId = id;
            clearTimeout(authTimer);
            hub.add(id, socket);
            send(socket, {
              type: 'authOk',
              protocolVersion: WS_PROTOCOL_VERSION,
              userId: id,
              serverTime: nowIso(),
            });
          })
          .catch(() => {
            authPending = false;
            clearTimeout(authTimer);
            closeSocket(socket, 4401, 'unauthorized');
          });
        return;
      }

      if (frame.type === 'ping') {
        send(socket, {
          type: 'pong',
          protocolVersion: WS_PROTOCOL_VERSION,
          serverTime: nowIso(),
        });
      }
    });

    const cleanup = (): void => {
      clearTimeout(authTimer);
      if (userId !== null) {
        hub.remove(userId, socket);
        userId = null;
      }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  const pingTimer = setInterval(() => {
    const frame = {
      type: 'ping',
      protocolVersion: WS_PROTOCOL_VERSION,
      serverTime: nowIso(),
    };
    for (const userId of hub.userIds()) hub.sendToUser(userId, frame);
  }, PING_INTERVAL_MS);
  pingTimer.unref();

  app.addHook('onClose', async () => {
    clearInterval(pingTimer);
    hub.closeAll();
  });
}
