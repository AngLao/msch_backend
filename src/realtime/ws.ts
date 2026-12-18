import websocket from '@fastify/websocket';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { WebSocket, type RawData } from 'ws';
import {
  ConnectionLog,
  normalizeClientIp,
  type ConnectionLogInput,
} from './connection-log.js';
import { MAX_FRAME_BYTES } from './framing.js';
import { PROTOCOL_VERSION, nowIso } from './protocol.js';
import { createPersistentSession, type PersistentSession } from './session.js';
import type { RealtimeOnlineUser, RealtimeTrafficSnapshot } from './tcp.js';

const PING_INTERVAL_MS = 30_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rawByteLength(raw: RawData): number {
  if (typeof raw === 'string') return Buffer.byteLength(raw, 'utf8');
  if (Buffer.isBuffer(raw)) return raw.length;
  if (Array.isArray(raw)) return raw.reduce((sum, chunk) => sum + chunk.length, 0);
  return raw.byteLength;
}

function rawToText(raw: RawData): string {
  if (typeof raw === 'string') return raw;
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  if (Array.isArray(raw)) return Buffer.concat(raw).toString('utf8');
  return Buffer.from(raw).toString('utf8');
}

function forwardedClientIp(request: FastifyRequest): string | null {
  const header = request.headers['x-forwarded-for'];
  const first = Array.isArray(header)
    ? header[0]
    : typeof header === 'string'
      ? header.split(',')[0]?.trim()
      : undefined;
  return normalizeClientIp(first ?? request.raw.socket.remoteAddress ?? null);
}

interface WsConnectionState {
  closingTransport: boolean;
  session: PersistentSession | null;
  openedAt: number;
  userId: string | null;
  rxBytes: number;
  txBytes: number;
}

export interface RealtimeWsServer {
  connectionCount(): number;
  trafficStats(): RealtimeTrafficSnapshot;
}

const wsServers = new WeakMap<FastifyInstance, RealtimeWsServer>();

export function realtimeWsServerOf(app: FastifyInstance): RealtimeWsServer | undefined {
  return wsServers.get(app);
}

export interface RealtimeWsOptions {
  pingIntervalMs?: number;
  maxFrameBytes?: number;
  connectionLog?: ConnectionLog;
}

export async function registerRealtime(
  app: FastifyInstance,
  options: RealtimeWsOptions = {},
): Promise<void> {
  const pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
  const maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
  const connectionLog = options.connectionLog ?? new ConnectionLog();
  await app.register(websocket, { options: { maxPayload: maxFrameBytes } });

  const connections = new Map<WebSocket, WsConnectionState>();
  let closedRxBytes = 0;
  let closedTxBytes = 0;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  app.get('/ws', { websocket: true }, (socket: WebSocket, request: FastifyRequest) => {
    const connectionId = connectionLog.allocateConnectionId();
    const clientIp = forwardedClientIp(request);
    const log = (entry: Omit<ConnectionLogInput, 'connectionId' | 'ip'>): void => {
      connectionLog.append({ connectionId, ip: clientIp, ...entry });
    };
    log({
      category: 'connection',
      event: 'connect',
      outcome: 'info',
      message: 'WebSocket 连接已建立',
    });
    socket.on('error', () => {
      // 关闭流程由 close/error 清理统一处理
    });
    const state: WsConnectionState = {
      closingTransport: false,
      session: null,
      openedAt: Date.now(),
      userId: null,
      rxBytes: 0,
      txBytes: 0,
    };
    const session = createPersistentSession({
      isOpen: () =>
        !state.closingTransport && socket.readyState === WebSocket.OPEN,
      sendText: (text, onSent) => {
        if (state.closingTransport || socket.readyState !== WebSocket.OPEN) {
          onSent?.();
          return;
        }
        state.txBytes += Buffer.byteLength(text, 'utf8');
        try {
          if (onSent) {
            socket.send(text, (error?: Error) => {
              if (!error) onSent();
            });
          } else {
            socket.send(text);
          }
        } catch {
          onSent?.();
        }
      },
      closeWithFrame: (frame) => {
        if (state.closingTransport) return;
        state.closingTransport = true;
        const text = JSON.stringify(frame);
        state.txBytes += Buffer.byteLength(text, 'utf8');
        try {
          if (socket.readyState !== WebSocket.OPEN) {
            socket.terminate();
            return;
          }
          let terminated = false;
          const forceClose = (): void => {
            if (terminated) return;
            terminated = true;
            try {
              if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
            } catch {
              // 已关闭
            }
          };
          const timer = setTimeout(forceClose, 500);
          timer.unref?.();
          socket.send(text, () => {
            if (terminated) return;
            try {
              socket.close(1000, 'closed');
            } catch {
              forceClose();
            }
          });
        } catch {
          try {
            socket.terminate();
          } catch {
            // 已关闭
          }
        }
      },
      closeTransport: () => {
        if (state.closingTransport) return;
        state.closingTransport = true;
        try {
          if (socket.readyState === WebSocket.OPEN) socket.close(1000, 'closed');
          else socket.terminate();
        } catch {
          try {
            socket.terminate();
          } catch {
            // 已关闭
          }
        }
      },
      destroyTransport: () => {
        state.closingTransport = true;
        try {
          socket.terminate();
        } catch {
          // 已关闭
        }
      },
      log,
      onAuthSuccess: (id) => {
        state.userId = id;
      },
      onAuthCleared: () => {
        state.userId = null;
      },
      onCleanup: (finalUserId) => {
        log({
          category: 'connection',
          event: 'disconnect',
          outcome: 'info',
          userId: finalUserId,
          message: 'WebSocket 连接已断开',
        });
        closedRxBytes += state.rxBytes;
        closedTxBytes += state.txBytes;
        connections.delete(socket);
      },
      logPrefix: 'ws',
    });
    state.session = session;
    connections.set(socket, state);

    socket.on('message', (raw: RawData) => {
      if (state.closingTransport || session.isClosing()) return;
      if (socket.readyState !== WebSocket.OPEN) return;
      state.rxBytes += rawByteLength(raw);
      const text = rawToText(raw);
      for (const line of text.split('\n')) {
        if (state.closingTransport || session.isClosing()) return;
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!isPlainObject(parsed)) continue;
        session.handleFrame(parsed);
      }
    });

    const cleanup = (): void => {
      state.closingTransport = true;
      connections.delete(socket);
      session.cleanup();
    };
    socket.on('close', cleanup);
    socket.on('error', () => {
      cleanup();
      try {
        socket.terminate();
      } catch {
        // 已关闭
      }
    });
  });

  const startPing = (): void => {
    if (pingTimer) return;
    pingTimer = setInterval(() => {
      const frame = {
        type: 'ping',
        protocolVersion: PROTOCOL_VERSION,
        serverTime: nowIso(),
      };
      for (const state of connections.values()) {
        if (
          !state.closingTransport &&
          state.session &&
          !state.session.isClosing()
        ) {
          state.session.sendFrame(frame);
        }
      }
    }, pingIntervalMs);
    pingTimer.unref();
  };
  startPing();

  const trafficStats = (): RealtimeTrafficSnapshot => {
    let currentRxBytes = 0;
    let currentTxBytes = 0;
    let authenticatedSockets = 0;
    const byUser = new Map<
      string,
      { connections: number; connectedAt: number; rxBytes: number; txBytes: number }
    >();
    for (const state of connections.values()) {
      currentRxBytes += state.rxBytes;
      currentTxBytes += state.txBytes;
      if (state.userId === null) continue;
      authenticatedSockets += 1;
      const existing = byUser.get(state.userId);
      if (existing) {
        existing.connections += 1;
        existing.connectedAt = Math.min(existing.connectedAt, state.openedAt);
        existing.rxBytes += state.rxBytes;
        existing.txBytes += state.txBytes;
      } else {
        byUser.set(state.userId, {
          connections: 1,
          connectedAt: state.openedAt,
          rxBytes: state.rxBytes,
          txBytes: state.txBytes,
        });
      }
    }
    const onlineUsers: RealtimeOnlineUser[] = [...byUser.entries()]
      .map(([userId, entry]) => ({
        userId,
        connections: entry.connections,
        connectedAt: new Date(entry.connectedAt).toISOString(),
        rxBytes: entry.rxBytes,
        txBytes: entry.txBytes,
        totalBytes: entry.rxBytes + entry.txBytes,
      }))
      .sort(
        (left, right) =>
          right.totalBytes - left.totalBytes || left.userId.localeCompare(right.userId),
      );
    const totalRxBytes = closedRxBytes + currentRxBytes;
    const totalTxBytes = closedTxBytes + currentTxBytes;
    return {
      sockets: connections.size,
      users: onlineUsers.length,
      authenticatedSockets,
      anonymousSockets: connections.size - authenticatedSockets,
      currentRxBytes,
      currentTxBytes,
      currentTotalBytes: currentRxBytes + currentTxBytes,
      totalRxBytes,
      totalTxBytes,
      totalTotalBytes: totalRxBytes + totalTxBytes,
      onlineUsers,
    };
  };

  wsServers.set(app, {
    connectionCount: () => connections.size,
    trafficStats,
  });

  app.addHook('onClose', async () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    for (const [socket, state] of [...connections.entries()]) {
      state.closingTransport = true;
      state.session?.cleanup();
      try {
        if (socket.readyState === WebSocket.OPEN) {
          socket.close(1001, 'server shutting down');
        } else {
          socket.terminate();
        }
      } catch {
        try {
          socket.terminate();
        } catch {
          // 已关闭
        }
      }
    }
    connections.clear();
  });
}
