import { verifyToken } from '../auth.js';
import { dispatchRpc, rpcRequiresAuth, type RpcResponse } from '../routes.js';
import { eventStreams } from './events.js';
import { hub, type HubPeer } from './hub.js';
import { PROTOCOL_VERSION, nowIso } from './protocol.js';

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export type SessionLogCategory = 'auth' | 'protocol' | 'request' | 'session';
export type SessionLogOutcome = 'info' | 'success' | 'rejected';

export interface SessionLogEntry {
  category: SessionLogCategory;
  event: string;
  outcome: SessionLogOutcome;
  userId?: string | null;
  path?: string;
  code?: number;
  message: string;
}

export interface PersistentSessionOptions {
  isOpen: () => boolean;
  /** 写入一帧 JSON 文本（不包含行结尾换行）。 */
  sendText: (text: string, onSent?: () => void) => void;
  /** 发送协议 close 帧后关闭传输。 */
  closeWithFrame: (frame: Record<string, unknown>) => void;
  /** 正常关闭传输（不发送 close 帧）。 */
  closeTransport: () => void;
  /** 强制销毁传输。 */
  destroyTransport: () => void;
  log?: (entry: SessionLogEntry) => void;
  onAuthSuccess?: (userId: string, previousUserId: string | null) => void;
  onAuthCleared?: () => void;
  onCleanup?: (finalUserId: string | null) => void;
  logPrefix?: string;
  clientIp?: string | null;
}

export interface PersistentSession {
  peer: HubPeer;
  sendFrame: (frame: unknown, onSent?: () => void) => void;
  sendClose: (code: 4401 | 4402, msg: string) => void;
  abort: () => void;
  detachAuth: () => void;
  cleanup: () => void;
  handleFrame: (frame: Record<string, unknown>) => void;
  handleAuth: (token: unknown) => void;
  handleRequest: (frame: Record<string, unknown>) => void;
  getUserId: () => string | null;
  getLastUserId: () => string | null;
  isClosing: () => boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createPersistentSession(
  options: PersistentSessionOptions,
): PersistentSession {
  let userId: string | null = null;
  let lastUserId: string | null = null;
  let closing = false;
  let cleaned = false;
  let authChain: Promise<void> = Promise.resolve();
  const seenRequestIds = new Set<string>();
  const logPrefix = options.logPrefix ?? 'session';

  const log = (entry: SessionLogEntry): void => {
    options.log?.(entry);
  };

  const canWrite = (): boolean => !closing && !cleaned && options.isOpen();

  const sendFrame = (frame: unknown, onSent?: () => void): void => {
    if (!canWrite()) {
      onSent?.();
      return;
    }
    try {
      options.sendText(JSON.stringify(frame), onSent);
    } catch {
      onSent?.();
    }
  };

  const detachAuth = (): void => {
    if (userId === null) return;
    hub.remove(userId, peer);
    userId = null;
    options.onAuthCleared?.();
  };

  const peer: HubPeer = {
    isOpen: () => canWrite(),
    sendFrame: (frame, onSent) => sendFrame(frame, onSent),
    close: () => {
      if (closing) return;
      closing = true;
      try {
        options.closeTransport();
      } catch {
        try {
          options.destroyTransport();
        } catch {
          // 传输已关闭
        }
      }
    },
  };

  const sendClose = (code: 4401 | 4402, msg: string): void => {
    if (closing || cleaned) return;
    closing = true;
    detachAuth();
    const frame = {
      type: 'close',
      protocolVersion: PROTOCOL_VERSION,
      code,
      msg,
      serverTime: nowIso(),
    };
    try {
      options.closeWithFrame(frame);
    } catch {
      try {
        options.destroyTransport();
      } catch {
        // 传输已关闭
      }
    }
  };

  const abort = (): void => {
    if (closing || cleaned) return;
    closing = true;
    detachAuth();
    try {
      options.destroyTransport();
    } catch {
      // 传输已关闭
    }
  };

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    closing = true;
    const finalUserId = lastUserId;
    detachAuth();
    options.onCleanup?.(finalUserId);
  };

  const handleAuth = (token: unknown): void => {
    authChain = authChain
      .then(async () => {
        if (closing || cleaned) return;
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
          if (closing || cleaned || !options.isOpen()) return;
          const previous = userId;
          if (previous !== null && previous !== id) hub.remove(previous, peer);
          userId = id;
          lastUserId = id;
          options.onAuthSuccess?.(id, previous);
          hub.add(id, peer);
          eventStreams.resetUser(id);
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
          if (closing || cleaned) return;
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
        console.error(
          `[${logPrefix}] auth task failed`,
          error instanceof Error ? error.message : error,
        );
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
        if (closing || cleaned || !options.isOpen()) return;
        const boundUserId = userId;
        let response: RpcResponse;
        try {
          response = await dispatchRpc({
            path,
            data,
            userId: boundUserId,
            clientIp: options.clientIp ?? null,
          });
        } catch (error) {
          console.error(`[${logPrefix}] rpc task failed`, path, error);
          response = { code: 201, msg: '服务暂时不可用，请稍后重试', data: null };
        }
        if (closing || cleaned || !options.isOpen()) return;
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
        console.error(
          `[${logPrefix}] request task failed`,
          error instanceof Error ? error.message : error,
        );
      });
  };

  const handleFrame = (frame: Record<string, unknown>): void => {
    if (closing || cleaned) return;
    if (frame.protocolVersion !== PROTOCOL_VERSION) {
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
    const type = frame.type;
    if (type === 'auth') {
      handleAuth(frame.token);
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
    if (type === 'req' && isPlainObject(frame)) handleRequest(frame);
  };

  return {
    peer,
    sendFrame,
    sendClose,
    abort,
    detachAuth,
    cleanup,
    handleFrame,
    handleAuth,
    handleRequest,
    getUserId: () => userId,
    getLastUserId: () => lastUserId,
    isClosing: () => closing || cleaned,
  };
}
