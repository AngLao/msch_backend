import websocket from '@fastify/websocket';
import type { FastifyInstance } from 'fastify';
import { WebSocket, type RawData } from 'ws';
import { verifyToken } from '../auth.js';
import { dispatchRpc, rpcRequiresAuth, type RpcResponse } from '../routes.js';
import { WS_PROTOCOL_VERSION } from './notify.js';
import { hub } from './hub.js';

const PING_INTERVAL_MS = 30_000;
const MAX_FRAME_BYTES = 12 * 1024 * 1024;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function nowIso(): string {
  return new Date().toISOString();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sendFrame(socket: WebSocket, frame: unknown, onSent?: () => void): void {
  if (socket.readyState !== WebSocket.OPEN) {
    onSent?.();
    return;
  }
  try {
    const text = JSON.stringify(frame);
    if (onSent) socket.send(text, () => onSent());
    else socket.send(text);
  } catch {
    onSent?.();
  }
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    // 连接已关闭
  }
}

export async function registerRealtime(app: FastifyInstance): Promise<void> {
  await app.register(websocket, { options: { maxPayload: MAX_FRAME_BYTES } });

  const sockets = new Set<WebSocket>();

  app.get('/ws', { websocket: true }, (socket) => {
    sockets.add(socket);

    let userId: string | null = null;
    let closed = false;
    let authChain: Promise<void> = Promise.resolve();
    const seenRequestIds = new Set<string>();

    const detachAuth = (): void => {
      if (userId === null) return;
      hub.remove(userId, socket);
      userId = null;
    };

    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      detachAuth();
      sockets.delete(socket);
    };

    const handleAuth = (token: unknown): void => {
      authChain = authChain
        .then(async () => {
          if (closed) return;
          if (typeof token !== 'string' || token.length === 0) {
            detachAuth();
            closeSocket(socket, 4401, 'unauthorized');
            return;
          }
          try {
            const id = await verifyToken(token);
            if (closed || socket.readyState !== WebSocket.OPEN) return;
            if (userId !== null && userId !== id) hub.remove(userId, socket);
            userId = id;
            hub.add(id, socket);
            sendFrame(socket, {
              type: 'authOk',
              protocolVersion: WS_PROTOCOL_VERSION,
              userId: id,
              serverTime: nowIso(),
            });
          } catch {
            if (closed) return;
            detachAuth();
            closeSocket(socket, 4401, 'unauthorized');
          }
        })
        .catch((error: unknown) => {
          console.error('[ws] auth task failed', error instanceof Error ? error.message : error);
        });
    };

    const handleRequest = (frame: Record<string, unknown>): void => {
      const id = frame.id;
      if (typeof id !== 'string' || !REQUEST_ID_PATTERN.test(id)) return;
      if (seenRequestIds.has(id)) return;
      seenRequestIds.add(id);

      const path = typeof frame.path === 'string' ? frame.path : '';
      const data = frame.data;
      const ready = rpcRequiresAuth(path) === true ? authChain : Promise.resolve();

      void ready
        .then(async () => {
          if (closed || socket.readyState !== WebSocket.OPEN) return;
          const boundUserId = userId;
          let response: RpcResponse;
          try {
            response = await dispatchRpc({ path, data, userId: boundUserId });
          } catch (error) {
            console.error('[ws] rpc task failed', path, error);
            response = { code: 201, msg: '服务暂时不可用，请稍后重试', data: null };
          }
          if (closed || socket.readyState !== WebSocket.OPEN) return;
          const resFrame = {
            type: 'res',
            protocolVersion: WS_PROTOCOL_VERSION,
            id,
            code: response.code,
            msg: response.msg,
            data: response.data,
            ...(response.encoding ? { encoding: response.encoding } : {}),
            serverTime: nowIso(),
          };
          if (path === '/user/logOff' && response.code === 200 && boundUserId) {
            sendFrame(socket, resFrame, () => {
              hub.closeUser(boundUserId, 4000, 'logged out');
            });
          } else {
            sendFrame(socket, resFrame);
          }
        })
        .catch((error: unknown) => {
          console.error('[ws] request task failed', error instanceof Error ? error.message : error);
        });
    };

    socket.on('message', (raw: RawData) => {
      if (closed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!isPlainObject(parsed)) return;
      if (parsed.protocolVersion !== WS_PROTOCOL_VERSION) {
        detachAuth();
        closeSocket(socket, 4402, 'protocol version mismatch');
        return;
      }
      const type = parsed.type;
      if (type === 'auth') {
        handleAuth(parsed.token);
        return;
      }
      if (type === 'ping') {
        sendFrame(socket, {
          type: 'pong',
          protocolVersion: WS_PROTOCOL_VERSION,
          serverTime: nowIso(),
        });
        return;
      }
      if (type === 'pong') return;
      if (type === 'req') handleRequest(parsed);
    });

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  const pingTimer = setInterval(() => {
    const frame = {
      type: 'ping',
      protocolVersion: WS_PROTOCOL_VERSION,
      serverTime: nowIso(),
    };
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN) sendFrame(socket, frame);
    }
  }, PING_INTERVAL_MS);
  pingTimer.unref();

  app.addHook('onClose', async () => {
    clearInterval(pingTimer);
    for (const socket of sockets) {
      closeSocket(socket, 1001, 'server shutting down');
    }
    sockets.clear();
    hub.closeAll();
  });
}
