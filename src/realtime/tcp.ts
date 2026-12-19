import net, { type AddressInfo } from 'node:net';
import {
  ConnectionLog,
  type ConnectionLogInput,
  type ConnectionLogSnapshot,
  normalizeClientIp,
} from './connection-log.js';
import { LineFramer, MAX_FRAME_BYTES } from './framing.js';
import { PROTOCOL_VERSION, nowIso, serializeFrame } from './protocol.js';
import { createPersistentSession, type PersistentSession } from './session.js';

const PING_INTERVAL_MS = 30_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface RealtimeServer {
  listen(port: number, host?: string): Promise<AddressInfo>;
  address(): AddressInfo | null;
  close(): Promise<void>;
  acceptConnection(socket: net.Socket, clientIpOverride?: string | null): void;
  connectionCount(): number;
  trafficStats(): RealtimeTrafficSnapshot;
  recentLogs(limit?: number): ConnectionLogSnapshot;
}

export interface RealtimeOnlineUser {
  userId: string;
  connections: number;
  connectedAt: string;
  rxBytes: number;
  txBytes: number;
  totalBytes: number;
}

export interface RealtimeTrafficSnapshot {
  sockets: number;
  users: number;
  authenticatedSockets: number;
  anonymousSockets: number;
  currentRxBytes: number;
  currentTxBytes: number;
  currentTotalBytes: number;
  totalRxBytes: number;
  totalTxBytes: number;
  totalTotalBytes: number;
  onlineUsers: RealtimeOnlineUser[];
}

export function createRealtimeServer(options: {
  pingIntervalMs?: number;
  maxFrameBytes?: number;
  connectionLog?: ConnectionLog;
} = {}): RealtimeServer {
  const pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
  const maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
  const connectionLog = options.connectionLog ?? new ConnectionLog();
  const connections = new Map<
    net.Socket,
    { openedAt: number; userId: string | null }
  >();
  const sessions = new Map<net.Socket, PersistentSession>();
  let closedRxBytes = 0;
  let closedTxBytes = 0;
  let pingTimer: ReturnType<typeof setInterval> | null = null;

  const handleConnection = (
    socket: net.Socket,
    clientIpOverride?: string | null,
  ): void => {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    const connectionId = connectionLog.allocateConnectionId();
    const clientIp =
      normalizeClientIp(clientIpOverride) ?? normalizeClientIp(socket.remoteAddress);
    connections.set(socket, { openedAt: Date.now(), userId: null });
    let closingTransport = false;
    const log = (entry: Omit<ConnectionLogInput, 'connectionId' | 'ip'>): void => {
      connectionLog.append({ connectionId, ip: clientIp, ...entry });
    };
    log({
      category: 'connection',
      event: 'connect',
      outcome: 'info',
      message: 'TCP 连接已建立',
    });

    const session = createPersistentSession({
      isOpen: () => !closingTransport && !socket.destroyed && socket.writable,
      sendText: (text, onSent) => {
        if (closingTransport || socket.destroyed) {
          onSent?.();
          return;
        }
        try {
          socket.write(`${text}\n`, () => onSent?.());
        } catch {
          onSent?.();
        }
      },
      closeWithFrame: (frame) => {
        closingTransport = true;
        try {
          socket.end(serializeFrame(frame));
        } catch {
          socket.destroy();
        }
      },
      closeTransport: () => {
        if (closingTransport) return;
        closingTransport = true;
        try {
          socket.end();
        } catch {
          socket.destroy();
        }
      },
      destroyTransport: () => {
        closingTransport = true;
        try {
          socket.destroy();
        } catch {
          // 已关闭
        }
      },
      log,
      onAuthSuccess: (id) => {
        const connection = connections.get(socket);
        if (connection) connection.userId = id;
      },
      onAuthCleared: () => {
        const connection = connections.get(socket);
        if (connection) connection.userId = null;
      },
      onCleanup: (finalUserId) => {
        log({
          category: 'connection',
          event: 'disconnect',
          outcome: 'info',
          userId: finalUserId,
          message: 'TCP 连接已断开',
        });
        const connection = connections.get(socket);
        if (connection) {
          closedRxBytes += socket.bytesRead;
          closedTxBytes += socket.bytesWritten;
          connections.delete(socket);
        }
        sessions.delete(socket);
      },
      logPrefix: 'tcp',
      clientIp,
    });
    sessions.set(socket, session);
    const framer = new LineFramer(maxFrameBytes);

    socket.on('data', (chunk: Buffer) => {
      if (session.isClosing()) return;
      const accepted = framer.push(chunk, (line) => {
        if (session.isClosing()) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (!isPlainObject(parsed)) return;
        session.handleFrame(parsed);
      });
      if (!accepted) {
        log({
          category: 'protocol',
          event: 'frame_limit',
          outcome: 'rejected',
          message: '单帧超过大小上限，连接已断开',
        });
        session.abort();
      }
    });

    socket.on('error', () => {
      session.cleanup();
      socket.destroy();
    });
    socket.on('close', () => {
      session.cleanup();
    });
  };

  const server = net.createServer({ allowHalfOpen: false }, handleConnection);

  const startPing = (): void => {
    if (pingTimer) return;
    pingTimer = setInterval(() => {
      const frame = {
        type: 'ping',
        protocolVersion: PROTOCOL_VERSION,
        serverTime: nowIso(),
      };
      for (const [socket, session] of sessions) {
        if (!socket.destroyed && socket.writable && !session.isClosing()) {
          try {
            socket.write(serializeFrame(frame));
          } catch {
            // 连接已关闭，由 close 事件清理
          }
        }
      }
    }, pingIntervalMs);
    pingTimer.unref();
  };

  const trafficStats = (): RealtimeTrafficSnapshot => {
    let currentRxBytes = 0;
    let currentTxBytes = 0;
    let authenticatedSockets = 0;
    const byUser = new Map<
      string,
      { connections: number; connectedAt: number; rxBytes: number; txBytes: number }
    >();
    for (const [socket, connection] of connections) {
      const rxBytes = socket.bytesRead;
      const txBytes = socket.bytesWritten;
      currentRxBytes += rxBytes;
      currentTxBytes += txBytes;
      if (connection.userId === null) continue;
      authenticatedSockets += 1;
      const existing = byUser.get(connection.userId);
      if (existing) {
        existing.connections += 1;
        existing.connectedAt = Math.min(existing.connectedAt, connection.openedAt);
        existing.rxBytes += rxBytes;
        existing.txBytes += txBytes;
      } else {
        byUser.set(connection.userId, {
          connections: 1,
          connectedAt: connection.openedAt,
          rxBytes,
          txBytes,
        });
      }
    }
    const onlineUsers = [...byUser.entries()]
      .map(([onlineUserId, entry]) => ({
        userId: onlineUserId,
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

  return {
    listen: (port, host = '::') =>
      new Promise<AddressInfo>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address();
          if (typeof address === 'object' && address !== null) {
            startPing();
            resolve(address);
          } else {
            reject(new Error('TCP realtime server address unavailable'));
          }
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({ port, host, ipv6Only: false });
      }),
    address: () => {
      const address = server.address();
      return typeof address === 'object' && address !== null ? address : null;
    },
    close: async () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      const sockets = [...connections.keys()];
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // 已关闭
        }
      }
      for (const session of [...sessions.values()]) session.cleanup();
      if (server.listening) {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        await closed;
      }
      sessions.clear();
      connections.clear();
    },
    acceptConnection: handleConnection,
    connectionCount: () => connections.size,
    trafficStats,
    recentLogs: (limit = 200) => connectionLog.snapshot(limit),
  };
}
