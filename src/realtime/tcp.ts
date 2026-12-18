import net, { type AddressInfo } from 'node:net';
import { verifyToken } from '../auth.js';
import { dispatchRpc, rpcRequiresAuth, type RpcResponse } from '../routes.js';
import {
  ConnectionLog,
  type ConnectionLogInput,
  type ConnectionLogSnapshot,
  normalizeClientIp,
} from './connection-log.js';
import { LineFramer, MAX_FRAME_BYTES } from './framing.js';
import { hub, type HubPeer } from './hub.js';
import { PROTOCOL_VERSION, nowIso, serializeFrame } from './protocol.js';

const PING_INTERVAL_MS = 30_000;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface RealtimeServer {
  listen(port: number, host?: string): Promise<AddressInfo>;
  address(): AddressInfo | null;
  close(): Promise<void>;
  acceptConnection(socket: net.Socket): void;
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
  let closedRxBytes = 0;
  let closedTxBytes = 0;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let nextConnectionId = 1;

  const handleConnection = (socket: net.Socket): void => {
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    const connectionId = nextConnectionId;
    nextConnectionId += 1;
    const clientIp = normalizeClientIp(socket.remoteAddress);
    connections.set(socket, { openedAt: Date.now(), userId: null });
    const log = (entry: Omit<ConnectionLogInput, 'connectionId' | 'ip'>): void => {
      connectionLog.append({ connectionId, ip: clientIp, ...entry });
    };
    log({
      category: 'connection',
      event: 'connect',
      outcome: 'info',
      message: 'TCP 连接已建立',
    });

    let userId: string | null = null;
    let lastUserId: string | null = null;
    let closing = false;
    let cleaned = false;
    let authChain: Promise<void> = Promise.resolve();
    const seenRequestIds = new Set<string>();
    const framer = new LineFramer(maxFrameBytes);

    const peer: HubPeer = {
      isOpen: () => !closing && !socket.destroyed && socket.writable,
      sendRaw: (text, onSent) => {
        if (closing || socket.destroyed) {
          onSent?.();
          return;
        }
        try {
          socket.write(text, () => onSent?.());
        } catch {
          onSent?.();
        }
      },
      close: () => {
        if (closing) return;
        closing = true;
        try {
          socket.end();
        } catch {
          socket.destroy();
        }
      },
    };

    const detachAuth = (): void => {
      if (userId === null) return;
      hub.remove(userId, peer);
      userId = null;
      const connection = connections.get(socket);
      if (connection) connection.userId = null;
    };

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      const finalUserId = lastUserId;
      detachAuth();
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
    };

    const sendFrame = (frame: unknown, onSent?: () => void): void => {
      peer.sendRaw(serializeFrame(frame), onSent);
    };

    const sendClose = (code: 4401 | 4402, msg: string): void => {
      if (closing) return;
      closing = true;
      detachAuth();
      const text = serializeFrame({
        type: 'close',
        protocolVersion: PROTOCOL_VERSION,
        code,
        msg,
        serverTime: nowIso(),
      });
      try {
        socket.end(text);
      } catch {
        socket.destroy();
      }
    };

    const handleAuth = (token: unknown): void => {
      authChain = authChain
        .then(async () => {
          if (closing) return;
          if (typeof token !== 'string' || token.length === 0) {
            log({
              category: 'auth',
              event: 'auth',
              outcome: 'rejected',
              code: 4401,
              message: '缺少登录凭证',
            });
            detachAuth();
            sendClose(4401, 'unauthorized');
            return;
          }
          try {
            const id = await verifyToken(token);
            if (closing || socket.destroyed) return;
            if (userId !== null && userId !== id) hub.remove(userId, peer);
            userId = id;
            lastUserId = id;
            const connection = connections.get(socket);
            if (connection) connection.userId = id;
            hub.add(id, peer);
            log({
              category: 'auth',
              event: 'auth',
              outcome: 'success',
              userId: id,
              message: '身份认证成功',
            });
            sendFrame({
              type: 'authOk',
              protocolVersion: PROTOCOL_VERSION,
              userId: id,
              serverTime: nowIso(),
            });
          } catch {
            if (closing) return;
            log({
              category: 'auth',
              event: 'auth',
              outcome: 'rejected',
              code: 4401,
              message: '登录凭证无效或已过期',
            });
            detachAuth();
            sendClose(4401, 'unauthorized');
          }
        })
        .catch((error: unknown) => {
          console.error('[tcp] auth task failed', error instanceof Error ? error.message : error);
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
          if (closing || socket.destroyed) return;
          const boundUserId = userId;
          let response: RpcResponse;
          try {
            response = await dispatchRpc({ path, data, userId: boundUserId });
          } catch (error) {
            console.error('[tcp] rpc task failed', path, error);
            response = { code: 201, msg: '服务暂时不可用，请稍后重试', data: null };
          }
          if (closing || socket.destroyed) return;
          log({
            category: 'request',
            event: 'request',
            outcome: response.code === 200 ? 'success' : 'rejected',
            userId: boundUserId,
            path,
            code: response.code,
            message: response.code === 200 ? '请求成功' : response.msg,
          });
          const resFrame = {
            type: 'res',
            protocolVersion: PROTOCOL_VERSION,
            id,
            code: response.code,
            msg: response.msg,
            data: response.data,
            ...(response.encoding ? { encoding: response.encoding } : {}),
            serverTime: nowIso(),
          };
          if (path === '/user/logOff' && response.code === 200 && boundUserId) {
            log({
              category: 'session',
              event: 'logOff',
              outcome: 'success',
              userId: boundUserId,
              path,
              code: 200,
              message: '用户退出登录',
            });
            sendFrame(resFrame, () => {
              hub.closeUser(boundUserId);
            });
          } else {
            sendFrame(resFrame);
          }
        })
        .catch((error: unknown) => {
          console.error('[tcp] request task failed', error instanceof Error ? error.message : error);
        });
    };

    socket.on('data', (chunk: Buffer) => {
      if (closing) return;
      const accepted = framer.push(chunk, (line) => {
        if (closing) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (!isPlainObject(parsed)) return;
        if (parsed.protocolVersion !== PROTOCOL_VERSION) {
          log({
            category: 'protocol',
            event: 'protocol',
            outcome: 'rejected',
            code: 4402,
            message: '协议版本不匹配',
          });
          sendClose(4402, 'protocol version mismatch');
          return;
        }
        const type = parsed.type;
        if (type === 'auth') {
          handleAuth(parsed.token);
          return;
        }
        if (type === 'ping') {
          sendFrame({
            type: 'pong',
            protocolVersion: PROTOCOL_VERSION,
            serverTime: nowIso(),
          });
          return;
        }
        if (type === 'pong') return;
        if (type === 'req') handleRequest(parsed);
      });
      if (!accepted) {
        log({
          category: 'protocol',
          event: 'frame_limit',
          outcome: 'rejected',
          message: '单帧超过大小上限，连接已断开',
        });
        closing = true;
        detachAuth();
        socket.destroy();
      }
    });

    socket.on('error', () => {
      cleanup();
      socket.destroy();
    });
    socket.on('close', cleanup);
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
      for (const socket of connections.keys()) {
        if (!socket.destroyed && socket.writable) {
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
      if (server.listening) {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        for (const socket of connections.keys()) socket.destroy();
        await closed;
      } else {
        for (const socket of connections.keys()) socket.destroy();
      }
      hub.closeAll();
    },
    acceptConnection: handleConnection,
    connectionCount: () => connections.size,
    trafficStats,
    recentLogs: (limit = 200) => connectionLog.snapshot(limit),
  };
}
