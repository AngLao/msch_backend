import assert from 'node:assert/strict';
import net from 'node:net';
import pg from 'pg';
import WebSocket, { type RawData } from 'ws';
import { config } from '../src/config.js';
import { assertTestDatabaseUrl } from '../src/db-safety.js';
import { TAIBAN_USER_ID } from '../src/ids.js';
import type {
  AdminHistoryListResult,
  AdminHistoryUsersResult,
  HistoryDetail,
  HistoryGameCompletedEvent,
  HistorySyncResult,
  HistoryVisibilityEvent,
  HistoryVisibilityResult,
  LiveActionResult,
  LiveEndResult,
  LiveJoinResult,
  LiveMyRoomsResult,
  LiveRoomsResult,
  LiveScoreEntry,
  LiveScoreResult,
  LiveSnapshot,
  MemberDto,
  RoomVoicesResult,
  ScoreEventDto,
} from '../src/types.js';

const TCP_HOST = process.env.SMOKE_TCP_HOST ?? '::1';
const TCP_PORT = Number(process.env.SMOKE_TCP_PORT ?? '3101');
const HTTP_BASE_URL = (process.env.SMOKE_HTTP_BASE_URL ?? 'http://127.0.0.1:3100').replace(
  /\/+$/,
  '',
);
const WS_URL = process.env.SMOKE_WS_URL ?? 'ws://127.0.0.1:3100/ws';
const PROTOCOL_VERSION = 5;
/** 旧客户端协议版本，用于验证版本不匹配必须 close(4402)。 */
const LEGACY_PROTOCOL_VERSION = 4;
const RUN = Date.now().toString(36);
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

interface RpcResponse {
  code: number;
  msg: string;
  data: unknown;
  encoding?: 'base64';
}

interface UserInfo {
  _id: string;
  nickname: string;
  avatarUrl: string | null;
  role: 'user' | 'admin' | 'boss';
}

interface LiveStartResult {
  roomNo: number;
  gameId: string;
  revision: string;
}

interface SocketHarness {
  socket: net.Socket;
  waitFor: (
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  call: <T>(path: string, body?: Record<string, unknown>) => Promise<T>;
  expectCode: (
    path: string,
    body: Record<string, unknown>,
    expected: number,
    expectedMsg?: string,
  ) => Promise<void>;
  close: () => void;
}

interface HttpEnvelope {
  code: number;
  msg: string;
  data: unknown;
  encoding?: 'base64';
  serverTime?: string;
}

async function httpRequest(
  path: string,
  body: Record<string, unknown>,
  token?: string,
): Promise<HttpEnvelope> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${HTTP_BASE_URL}/api/v1${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, `HTTP ${path} 返回非 200 状态: ${response.status}`);
  const payload = (await response.json()) as HttpEnvelope;
  assert.equal(typeof payload.code, 'number', `HTTP ${path} 信封缺少 code`);
  return payload;
}

async function httpCall<T>(
  path: string,
  body: Record<string, unknown> = {},
  token?: string,
): Promise<T> {
  const response = await httpRequest(path, body, token);
  if (response.code !== 200) {
    throw new Error(`HTTP ${path} 失败: code=${response.code} msg=${response.msg}`);
  }
  return response.data as T;
}

function openSocket(token?: string): Promise<SocketHarness> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: TCP_HOST, port: TCP_PORT });
    const frames: Array<Record<string, unknown>> = [];
    let pending = Buffer.alloc(0);
    const waiters: Array<{
      predicate: (frame: Record<string, unknown>) => boolean;
      resolve: (frame: Record<string, unknown>) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];
    let settled = false;
    let requestSeq = 0;
    const authTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('TCP 鉴权/连接超时'));
      }
    }, 5_000);

    const writeFrame = (frame: Record<string, unknown>): void => {
      socket.write(`${JSON.stringify(frame)}\n`);
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(authTimer);
      const harness: SocketHarness = {
        socket,
        waitFor,
        call,
        expectCode,
        close: () => socket.destroy(),
      };
      resolve(harness);
    };

    const waitFor = (
      predicate: (frame: Record<string, unknown>) => boolean,
      timeoutMs = 5_000,
    ): Promise<Record<string, unknown>> => {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolveFrame, rejectFrame) => {
        const waiter = {
          predicate,
          resolve: resolveFrame,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            rejectFrame(new Error(`等待 TCP 帧超时（${timeoutMs}ms）`));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    };

    const request = async (
      path: string,
      body: Record<string, unknown> = {},
    ): Promise<RpcResponse> => {
      requestSeq += 1;
      const id = `smoke-${RUN}-${requestSeq}`;
      writeFrame({
        type: 'req',
        protocolVersion: PROTOCOL_VERSION,
        id,
        path,
        data: body,
      });
      const frame = await waitFor((item) => item.type === 'res' && item.id === id);
      assert.equal(frame.protocolVersion, PROTOCOL_VERSION);
      assert.equal(typeof frame.serverTime, 'string', 'res 帧缺少 serverTime');
      return frame as unknown as RpcResponse;
    };

    const call = async <T>(
      path: string,
      body: Record<string, unknown> = {},
    ): Promise<T> => {
      const response = await request(path, body);
      if (response.code !== 200) {
        throw new Error(`${path} 失败: code=${response.code} msg=${response.msg}`);
      }
      return response.data as T;
    };

    const expectCode = async (
      path: string,
      body: Record<string, unknown>,
      expected: number,
      expectedMsg?: string,
    ): Promise<void> => {
      const response = await request(path, body);
      assert.equal(
        response.code,
        expected,
        `${path} 期望 code=${expected}，实际 ${response.code} ${response.msg}`,
      );
      if (expectedMsg !== undefined) {
        assert.equal(
          response.msg,
          expectedMsg,
          `${path} 期望 msg=${expectedMsg}，实际 ${response.msg}`,
        );
      }
    };

    socket.on('connect', () => {
      if (token) {
        writeFrame({ type: 'auth', protocolVersion: PROTOCOL_VERSION, token });
      } else {
        finish();
      }
    });
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      let newline = pending.indexOf(0x0a);
      while (newline >= 0) {
        let line = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        let length = line.length;
        if (length > 0 && line[length - 1] === 0x0d) length -= 1;
        if (length > 0) {
          let frame: Record<string, unknown> | null = null;
          try {
            const parsed: unknown = JSON.parse(line.toString('utf8', 0, length));
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              frame = parsed as Record<string, unknown>;
            }
          } catch {
            frame = null;
          }
          if (frame) {
            frames.push(frame);
            if (frame.type === 'authOk') finish();
            for (let i = waiters.length - 1; i >= 0; i -= 1) {
              const waiter = waiters[i];
              if (waiter && waiter.predicate(frame)) {
                waiters.splice(i, 1);
                clearTimeout(waiter.timer);
                waiter.resolve(frame);
              }
            }
          }
        }
        newline = pending.indexOf(0x0a);
      }
    });
    socket.on('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(authTimer);
        reject(error);
      }
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      if (!settled) {
        settled = true;
        reject(new Error('TCP 连接已关闭'));
      }
    });
  });
}

function expectClose(frame: Record<string, unknown>, expected: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: TCP_HOST, port: TCP_PORT });
    let pending = Buffer.alloc(0);
    let closeFrame: Record<string, unknown> | null = null;
    let done = false;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('等待 TCP close 帧关闭超时'));
    }, 5_000);
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        assert.ok(closeFrame, '连接关闭前未收到 close 帧');
        assert.equal(closeFrame.protocolVersion, PROTOCOL_VERSION);
        assert.equal(closeFrame.type, 'close');
        assert.equal(closeFrame.code, expected);
        assert.equal(typeof closeFrame.msg, 'string');
        assert.equal(typeof closeFrame.serverTime, 'string');
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    socket.on('connect', () => socket.write(`${JSON.stringify(frame)}\n`));
    socket.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      let newline = pending.indexOf(0x0a);
      while (newline >= 0) {
        let line = pending.subarray(0, newline);
        pending = pending.subarray(newline + 1);
        let length = line.length;
        if (length > 0 && line[length - 1] === 0x0d) length -= 1;
        if (length > 0) {
          try {
            const parsed: unknown = JSON.parse(line.toString('utf8', 0, length));
            if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
              const record = parsed as Record<string, unknown>;
              if (record.type === 'close') closeFrame = record;
            }
          } catch {
            // 忽略非法帧
          }
        }
        newline = pending.indexOf(0x0a);
      }
    });
    socket.on('close', finish);
    socket.on('error', (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

interface WsHarness {
  socket: WebSocket;
  sendFrame: (frame: Record<string, unknown>) => void;
  waitFor: (
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  call: <T>(path: string, body?: Record<string, unknown>) => Promise<T>;
  expectCode: (
    path: string,
    body: Record<string, unknown>,
    expected: number,
    expectedMsg?: string,
  ) => Promise<void>;
  close: () => void;
}

function openWs(token?: string): Promise<WsHarness> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(WS_URL);
    const frames: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (frame: Record<string, unknown>) => boolean;
      resolve: (frame: Record<string, unknown>) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];
    let settled = false;
    let requestSeq = 0;
    const authTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.terminate();
        reject(new Error('WebSocket 鉴权/连接超时'));
      }
    }, 5_000);

    const sendFrame = (frame: Record<string, unknown>): void => {
      socket.send(JSON.stringify(frame));
    };

    const waitFor = (
      predicate: (frame: Record<string, unknown>) => boolean,
      timeoutMs = 5_000,
    ): Promise<Record<string, unknown>> => {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolveFrame, rejectFrame) => {
        const waiter = {
          predicate,
          resolve: resolveFrame,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            rejectFrame(new Error(`等待 WebSocket 帧超时（${timeoutMs}ms）`));
          }, timeoutMs),
        };
        waiters.push(waiter);
      });
    };

    const request = async (
      path: string,
      body: Record<string, unknown> = {},
    ): Promise<RpcResponse> => {
      requestSeq += 1;
      const id = `smoke-ws-${RUN}-${requestSeq}`;
      sendFrame({ type: 'req', protocolVersion: PROTOCOL_VERSION, id, path, data: body });
      const frame = await waitFor((item) => item.type === 'res' && item.id === id);
      assert.equal(frame.protocolVersion, PROTOCOL_VERSION);
      assert.equal(typeof frame.serverTime, 'string', 'res 帧缺少 serverTime');
      return frame as unknown as RpcResponse;
    };

    const call = async <T>(
      path: string,
      body: Record<string, unknown> = {},
    ): Promise<T> => {
      const response = await request(path, body);
      if (response.code !== 200) {
        throw new Error(`WS ${path} 失败: code=${response.code} msg=${response.msg}`);
      }
      return response.data as T;
    };

    const expectCode = async (
      path: string,
      body: Record<string, unknown>,
      expected: number,
      expectedMsg?: string,
    ): Promise<void> => {
      const response = await request(path, body);
      assert.equal(
        response.code,
        expected,
        `WS ${path} 期望 code=${expected}，实际 ${response.code} ${response.msg}`,
      );
      if (expectedMsg !== undefined) {
        assert.equal(
          response.msg,
          expectedMsg,
          `WS ${path} 期望 msg=${expectedMsg}，实际 ${response.msg}`,
        );
      }
    };

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(authTimer);
      resolve({ socket, sendFrame, waitFor, call, expectCode, close: () => socket.terminate() });
    };

    socket.on('open', () => {
      if (token) {
        sendFrame({ type: 'auth', protocolVersion: PROTOCOL_VERSION, token });
      } else {
        finish();
      }
    });
    socket.on('message', (raw: RawData) => {
      const text =
        typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString('utf8')
              : Buffer.from(raw).toString('utf8');
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
        const frame = parsed as Record<string, unknown>;
        frames.push(frame);
        if (frame.type === 'authOk') finish();
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const waiter = waiters[i];
          if (waiter && waiter.predicate(frame)) {
            waiters.splice(i, 1);
            clearTimeout(waiter.timer);
            waiter.resolve(frame);
          }
        }
      }
    });
    socket.on('error', (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(authTimer);
        reject(error);
      }
    });
    socket.on('close', () => {
      clearTimeout(authTimer);
      if (!settled) {
        settled = true;
        reject(new Error('WebSocket 连接已关闭'));
      }
    });
  });
}

function expectWsClose(frame: Record<string, unknown>, expected: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(WS_URL);
    let closeFrame: Record<string, unknown> | null = null;
    let done = false;
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('等待 WebSocket close 帧关闭超时'));
    }, 5_000);
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        assert.ok(closeFrame, '连接关闭前未收到 WebSocket close 帧');
        assert.equal(closeFrame.protocolVersion, PROTOCOL_VERSION);
        assert.equal(closeFrame.type, 'close');
        assert.equal(closeFrame.code, expected);
        assert.equal(typeof closeFrame.msg, 'string');
        assert.equal(typeof closeFrame.serverTime, 'string');
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    socket.on('open', () => socket.send(JSON.stringify(frame)));
    socket.on('message', (raw: RawData) => {
      try {
        const parsed = JSON.parse(
          typeof raw === 'string' ? raw : Buffer.from(raw as Buffer).toString('utf8'),
        ) as Record<string, unknown>;
        if (parsed.type === 'close') closeFrame = parsed;
      } catch {
        // 忽略非法帧
      }
    });
    socket.on('close', finish);
    socket.on('error', (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(error);
    });
  });
}

function at<T>(items: readonly T[], index: number, label: string): T {
  const item = items[index];
  if (item === undefined) assert.fail(`${label} 缺少第 ${index} 项`);
  return item;
}

function assertDecimal(value: unknown, label: string): string {
  if (typeof value !== 'string') assert.fail(`${label} 应为十进制字符串`);
  assert.match(value, /^(0|[1-9][0-9]*)$/, `${label} 应为规范十进制字符串`);
  return value;
}

function expectRevisionIncrease(previous: string, next: string): void {
  assertDecimal(previous, 'previous revision');
  assertDecimal(next, 'next revision');
  assert.ok(BigInt(next) > BigInt(previous), `revision 应递增：${previous} -> ${next}`);
}

function assertNoKeys(value: unknown, keys: readonly string[], label: string): void {
  if (typeof value !== 'object' || value === null) {
    assert.fail(`${label} 应为对象`);
  }
  for (const key of keys) {
    assert.equal(key in value, false, `${label} 不应包含旧字段 ${key}`);
  }
}

function assertUserShape(user: UserInfo, expectedId: string): void {
  assert.equal(user._id, expectedId);
  assert.equal(typeof user.nickname, 'string');
  assert.ok(user.avatarUrl === null || typeof user.avatarUrl === 'string');
  assert.ok(user.role === 'user' || user.role === 'admin' || user.role === 'boss');
  assert.deepEqual(Object.keys(user).sort(), ['_id', 'avatarUrl', 'nickname', 'role']);
  assertNoKeys(user, ['province', 'city', 'isDisableRecover'], 'UserInfo');
}

function assertMemberShape(member: MemberDto): void {
  assert.equal(typeof member.memberId, 'string');
  assert.ok(member.memberId.length > 0, '成员缺少 memberId');
  const realUser = member.kind === 'player' || member.kind === 'onlooker';
  if (realUser) {
    assert.equal(typeof member.userId, 'string', '真实成员必须带 userId');
    assert.notEqual(member.memberId, member.userId, 'memberId 不得等于 userId');
  } else {
    assert.equal(member.userId, null, '虚拟成员 userId 必须为 null');
  }
  assert.equal(member.isActive, member.state === 'active');
  assert.equal(member.isParticipant, realUser && member.userId !== null);
  assert.equal(member.isOnlooker, member.kind === 'onlooker');
  assert.equal(member.isTaiBan, member.userId === TAIBAN_USER_ID);
  assert.equal(member.isVirtual, member.kind === 'virtual');
  assert.equal(typeof member.isMaster, 'boolean');
  assert.equal(typeof member.isAdmin, 'boolean');
  assert.equal(Number.isInteger(member.score), true, '成员 score 应为整数');
  assert.equal(typeof member.joinedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(member.joinedAt)));
  if (member.state === 'active') {
    assert.equal(member.leftAt, null);
  } else {
    assert.equal(typeof member.leftAt, 'string');
  }
}

function assertScoreEventShape(event: ScoreEventDto): void {
  assert.equal(typeof event.eventId, 'string');
  assert.match(event.eventId, /^[1-9][0-9]*$/, 'eventId 应为十进制字符串');
  assert.ok(event.kind === 'give' || event.kind === 'refund');
  assert.equal(typeof event.fromMemberId, 'string');
  assert.ok(event.fromMemberId.length > 0);
  assert.equal(typeof event.toMemberId, 'string');
  assert.ok(event.toMemberId.length > 0);
  assert.notEqual(event.fromMemberId, event.toMemberId);
  assert.equal(Number.isInteger(event.amount), true);
  assert.ok(event.amount > 0);
  if (event.kind === 'give') {
    assert.equal(event.refundOf, null);
  } else {
    assert.equal(typeof event.refundOf, 'string');
    assert.match(event.refundOf ?? '', /^[1-9][0-9]*$/);
  }
  assert.equal(typeof event.actorUserId, 'string');
  assert.ok(event.actorUserId.length > 0);
  assert.equal(typeof event.opId, 'string');
  assert.ok(event.opId.length > 0);
  assert.equal(typeof event.createdAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(event.createdAt)));
}

function assertScores(scores: readonly LiveScoreEntry[]): void {
  assert.ok(scores.length > 0, '分数快照不应为空');
  for (const entry of scores) {
    assert.deepEqual(Object.keys(entry).sort(), ['memberId', 'score']);
    assert.equal(typeof entry.memberId, 'string');
    assert.ok(entry.memberId.length > 0);
    assert.equal(Number.isInteger(entry.score), true, '分数应为整数');
  }
  const ids = scores.map((entry) => entry.memberId);
  assert.equal(new Set(ids).size, ids.length, '分数快照成员不应重复');
}

function scoreOf(scores: readonly LiveScoreEntry[], memberId: string): number {
  const entry = scores.find((item) => item.memberId === memberId);
  if (!entry) assert.fail(`分数快照缺少成员 ${memberId}`);
  return entry.score;
}

function memberOf(members: readonly MemberDto[], memberId: string): MemberDto {
  const member = members.find((item) => item.memberId === memberId);
  if (!member) assert.fail(`成员列表缺少 ${memberId}`);
  return member;
}

async function smokeAdminPanel(userId: string): Promise<void> {
  const origin = (process.env.SMOKE_ADMIN_ORIGIN ?? '').replace(/\/+$/, '');
  const username = process.env.SMOKE_ADMIN_USERNAME ?? '';
  const password = process.env.SMOKE_ADMIN_PASSWORD ?? '';
  if (!origin) {
    console.log('smoke admin skipped: 未设置 SMOKE_ADMIN_ORIGIN');
    return;
  }
  if (!username || !password) {
    throw new Error('设置 SMOKE_ADMIN_ORIGIN 时还必须设置 SMOKE_ADMIN_USERNAME 与 SMOKE_ADMIN_PASSWORD');
  }
  let cookie = '';
  let csrf = '';
  const request = async (
    path: string,
    options: { method?: string; body?: unknown; withCsrf?: boolean } = {},
  ): Promise<{ status: number; payload: Record<string, unknown> }> => {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {
      origin,
      accept: 'application/json',
    };
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    if (options.withCsrf) headers['x-admin-csrf'] = csrf;
    const response = await fetch(`${origin}${path}`, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    let payload: Record<string, unknown> = {};
    try {
      payload = (await response.json()) as Record<string, unknown>;
    } catch {
      payload = {};
    }
    return { status: response.status, payload };
  };

  const anonymous = await fetch(`${origin}/admin/api/session`);
  assert.equal(anonymous.status, 401, '管理接口未登录时必须拒绝');

  const login = await fetch(`${origin}/admin/api/login`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(login.status, 200, '管理台登录失败');
  const setCookie = login.headers.get('set-cookie') ?? '';
  assert.match(setCookie, /HttpOnly/);
  if (origin.startsWith('https://')) {
    assert.match(setCookie, /(?:^|;\s*)Secure(?:;|$)/i, 'HTTPS 管理台 Cookie 必须带 Secure');
  } else {
    assert.doesNotMatch(setCookie, /(?:^|;\s*)Secure(?:;|$)/i);
  }
  assert.match(setCookie, /SameSite=Strict/);
  cookie = setCookie.split(';')[0] ?? '';
  assert.ok(cookie.length > 20);
  const session = (await login.json()) as {
    csrfToken: string;
    capabilities: { dbWrites: boolean };
  };
  csrf = session.csrfToken;
  assert.ok(csrf.length > 20);

  const metrics = await request('/admin/api/metrics');
  assert.equal(metrics.status, 200, '管理台指标接口失败');
  const apiMetrics = metrics.payload.api as
    | {
        available?: unknown;
        onlineUsers?: unknown;
        tcpTraffic?: { total?: { totalBytes?: unknown } };
      }
    | undefined;
  assert.equal(apiMetrics?.available, true, '管理台未读取到 API 指标');
  const onlineUsers = apiMetrics?.onlineUsers;
  assert.ok(Array.isArray(onlineUsers), '管理台未返回在线用户列表');
  assert.ok(
    onlineUsers.some((item) => {
      if (typeof item !== 'object' || item === null) return false;
      const user = item as {
        userId?: unknown;
        connections?: unknown;
        totalBytes?: unknown;
      };
      return (
        user.userId === userId &&
        typeof user.connections === 'number' &&
        user.connections >= 1 &&
        typeof user.totalBytes === 'number' &&
        user.totalBytes > 0
      );
    }),
    '管理台在线用户列表缺少当前冒烟用户或传输数据量',
  );
  const totalTraffic = apiMetrics?.tcpTraffic?.total?.totalBytes;
  assert.ok(
    typeof totalTraffic === 'number' && totalTraffic > 0,
    '管理台缺少业务 TCP 累计传输数据量',
  );

  const overview = await request('/admin/api/overview');
  assert.equal(overview.status, 200, '管理台业务总览接口失败');
  assert.equal(typeof overview.payload.counts, 'object', '管理台业务总览缺少计数');
  assert.ok(Array.isArray(overview.payload.rooms), '管理台业务总览缺少房间列表');
  assert.equal(typeof overview.payload.stream, 'object', '管理台业务总览缺少 stream 状态');

  const sessions = await request('/admin/api/sessions?limit=10');
  assert.equal(sessions.status, 200, '管理台对局列表接口失败');
  assert.ok(Array.isArray(sessions.payload.active), '管理台对局列表缺少进行中对局');
  const history = sessions.payload.history as
    | { items?: unknown; hasMore?: unknown }
    | undefined;
  assert.ok(Array.isArray(history?.items), '管理台对局列表缺少历史对局');

  const directory = await request(`/admin/api/users?search=${encodeURIComponent(userId)}`);
  assert.equal(directory.status, 200, '管理台用户目录接口失败');
  assert.ok(Array.isArray(directory.payload.items), '管理台用户目录缺少用户列表');
  assert.ok(
    (directory.payload.items as Array<Record<string, unknown>>).some(
      (item) => item.id === userId,
    ),
    '管理台用户目录缺少当前冒烟用户',
  );

  const flow = await request('/admin/api/data-flow?limit=10');
  assert.equal(flow.status, 200, '管理台数据流接口失败');
  assert.equal(typeof flow.payload.stream, 'object', '管理台数据流缺少 stream 状态');
  assert.ok(Array.isArray(flow.payload.feedEvents), '管理台数据流缺少 feed 事件');
  assert.ok(Array.isArray(flow.payload.outbox), '管理台数据流缺少 Outbox 消息');
  assert.ok(Array.isArray(flow.payload.recentEvents), '管理台数据流缺少计分事件');

  const logs = await request('/admin/api/connection-logs?limit=200');
  assert.equal(logs.status, 200, '管理台连接日志接口失败');
  assert.equal(logs.payload.available, true, '管理台未读取到 API 连接日志');
  const logEntries = logs.payload.entries;
  assert.ok(Array.isArray(logEntries), '管理台未返回连接日志列表');
  const entries = logEntries as Array<Record<string, unknown>>;
  assert.ok(
    entries.some(
      (entry) =>
        entry.category === 'auth' &&
        entry.outcome === 'success' &&
        entry.userId === userId &&
        typeof entry.ip === 'string' &&
        entry.ip.length > 0,
    ),
    '管理台连接日志缺少用户认证成功记录',
  );
  assert.ok(
    entries.some(
      (entry) =>
        entry.category === 'request' &&
        entry.outcome === 'rejected' &&
        entry.code === 201 &&
        entry.path === '/live/startRoom' &&
        entry.userId === userId &&
        typeof entry.ip === 'string' &&
        entry.ip.length > 0,
    ),
    '管理台连接日志缺少普通用户被拒记录',
  );
  assert.ok(
    entries.some(
      (entry) =>
        entry.category === 'auth' &&
        entry.outcome === 'rejected' &&
        entry.code === 4401,
    ),
    '管理台连接日志缺少认证被拒记录',
  );
  assert.ok(
    entries.some(
      (entry) =>
        entry.category === 'protocol' &&
        entry.outcome === 'rejected' &&
        entry.code === 4402 &&
        typeof entry.ip === 'string' &&
        entry.ip.length > 0,
    ),
    '管理台连接日志缺少协议版本被拒记录',
  );
  assert.ok(
    entries.some(
      (entry) =>
        entry.category === 'request' &&
        entry.outcome === 'success' &&
        entry.userId === userId &&
        typeof entry.path === 'string' &&
        entry.path.startsWith('/') &&
        typeof entry.ip === 'string' &&
        entry.ip.length > 0 &&
        (entry.ipVersion === 4 || entry.ipVersion === 6),
    ),
    '管理台连接日志缺少成功请求或客户端 IP/地址族记录',
  );

  const withoutCsrf = await request('/admin/api/tables/users/query', {
    method: 'POST',
    body: { pageSize: 25, offset: 0 },
  });
  assert.equal(withoutCsrf.status, 403, '缺少 CSRF 的请求必须被拒绝');

  const query = await request('/admin/api/tables/users/query', {
    method: 'POST',
    withCsrf: true,
    body: {
      pageSize: 25,
      offset: 0,
      search: userId,
    },
  });
  assert.equal(query.status, 200, '管理台数据库查询失败');
  const rows = query.payload.rows as Array<{
    values: Record<string, unknown>;
    version: string;
  }>;
  const target = rows.find((row) => row.values.id === userId);
  assert.ok(target, '管理台未查询到冒烟用户');
  assert.ok(target.version);

  const forbidden = await request('/admin/api/tables/users/update', {
    method: 'POST',
    withCsrf: true,
    body: {
      pk: { id: userId },
      version: target.version,
      changes: { role: 'admin' },
    },
  });
  const forbiddenCode = (forbidden.payload.error as { code?: string } | undefined)?.code;
  assert.ok(forbidden.status === 403 || forbidden.status === 422);
  assert.ok(
    forbiddenCode === 'DB_WRITES_DISABLED' || forbiddenCode === 'FIELD_NOT_WRITABLE',
    `非白名单字段未被拒绝: ${String(forbiddenCode)}`,
  );

  if (session.capabilities.dbWrites) {
    const nickname = `改${RUN}`.slice(0, 15);
    const updated = await request('/admin/api/tables/users/update', {
      method: 'POST',
      withCsrf: true,
      body: {
        pk: { id: userId },
        version: target.version,
        changes: { nickname },
      },
    });
    assert.equal(updated.status, 200, '管理台白名单字段修改失败');
    const audit = await request('/admin/api/audit?limit=5');
    assert.equal(audit.status, 200);
    const items = audit.payload.items as Array<{ tableName: string; changedColumns: string[] }>;
    assert.ok(
      items.some((item) => item.tableName === 'users' && item.changedColumns.includes('nickname')),
      '管理台修改未写入审计记录',
    );
  }
  console.log(
    'smoke ok: admin auth, CSRF, v5 data views, database query and controlled update boundary',
  );
}

async function main(): Promise<void> {
  // 冒烟会直接连库校验并写入临时用户/读取账本，只允许的一次性测试库。
  assertTestDatabaseUrl(config.databaseUrl, 'DATABASE_URL');
  const db = new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
  const ids = {
    admin: `sm${RUN}a`,
    u1: `sm${RUN}1`,
    u2: `sm${RUN}2`,
    u3: `sm${RUN}3`,
    outsider: `sm${RUN}4`,
    fresh: `sm${RUN}f`,
  };
  const sockets: SocketHarness[] = [];
  const wsSockets: WsHarness[] = [];
  try {
    const existing = await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM desk.sessions WHERE status = 1',
    );
    assert.equal(existing.rows[0]?.count, '0', '冒烟测试需要独立测试库且没有进行中的场次');
    await db.query(
      `INSERT INTO desk.users (id, openid, nickname, role)
       VALUES ($1, $2, '冒烟管理员', 'admin'),
              ($3, $4, '冒烟甲', 'user'),
              ($5, $6, '冒烟乙', 'user'),
              ($7, $8, '冒烟丙', 'user'),
              ($9, $10, '冒烟局外', 'user')`,
      [
        ids.admin,
        `mock:${ids.admin}`,
        ids.u1,
        `mock:${ids.u1}`,
        ids.u2,
        `mock:${ids.u2}`,
        ids.u3,
        `mock:${ids.u3}`,
        ids.outsider,
        `mock:${ids.outsider}`,
      ],
    );

    // ---- TCP：未认证连接、旧 v4 帧与 close 帧 v5、已移除接口 ----
    const publicSocket = await openSocket();
    sockets.push(publicSocket);
    await expectClose(
      { type: 'auth', protocolVersion: LEGACY_PROTOCOL_VERSION, token: 'old' },
      4402,
    );
    await expectClose({ type: 'auth', protocolVersion: PROTOCOL_VERSION, token: 'bad' }, 4401);
    await publicSocket.expectCode('/live/getRooms', {}, 202);
    await publicSocket.expectCode('/live/getMyRooms', {}, 202);
    await publicSocket.expectCode('/user/closeRecover', {}, 201, '接口不存在');
    await publicSocket.expectCode('/live/getCurrent', {}, 201, '接口不存在');

    const login = async (id: string): Promise<string> => {
      const data = await publicSocket.call<{ jwttoken: string }>('/user/login', { code: id });
      assert.equal(typeof data.jwttoken, 'string');
      assert.ok(data.jwttoken.length > 0);
      return data.jwttoken;
    };
    const admin = await login(ids.admin);
    const u1 = await login(ids.u1);
    const u2 = await login(ids.u2);
    const u3 = await login(ids.u3);
    const outsider = await login(ids.outsider);

    // ---- WebSocket：旧 v4 ping/req 帧 close(4402)，close 帧为 v5；v5 ping/pong 与 RPC ----
    await expectWsClose({ type: 'ping', protocolVersion: LEGACY_PROTOCOL_VERSION }, 4402);
    await expectWsClose(
      {
        type: 'req',
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        id: 'legacy-req',
        path: '/user/login',
        data: {},
      },
      4402,
    );
    await expectWsClose({ type: 'auth', protocolVersion: PROTOCOL_VERSION, token: 'bad' }, 4401);
    const wsU2 = await openWs(u2);
    wsSockets.push(wsU2);
    wsU2.sendFrame({ type: 'ping', protocolVersion: PROTOCOL_VERSION });
    const wsPong = await wsU2.waitFor((frame) => frame.type === 'pong');
    assert.equal(wsPong.protocolVersion, PROTOCOL_VERSION);
    assert.equal(typeof wsPong.serverTime, 'string');
    await wsU2.expectCode('/live/getRooms', {}, 201);
    const wsRooms = await wsU2.call<LiveMyRoomsResult>('/live/getMyRooms', {});
    assert.deepEqual(wsRooms.rooms, []);

    // ---- HTTP 回退：移除接口、未认证、健康检查、用户注册/资料/头像/静态 ----
    const health = await fetch(`${HTTP_BASE_URL}/healthz`);
    assert.equal(health.status, 200, '健康检查失败');
    const httpRemoved = await httpRequest('/user/closeRecover', {});
    assert.equal(httpRemoved.code, 201);
    assert.equal(httpRemoved.msg, '接口不存在');
    const httpRemovedCurrent = await httpRequest('/live/getCurrent', {});
    assert.equal(httpRemovedCurrent.code, 201);
    assert.equal(httpRemovedCurrent.msg, '接口不存在');
    const httpUnauth = await httpRequest('/live/getMyRooms', {});
    assert.equal(httpUnauth.code, 202);

    const register = await httpRequest('/user/register', {
      nickname: '冒烟新人',
      code: ids.fresh,
    });
    assert.equal(register.code, 200, `注册失败: ${register.msg}`);
    const duplicateRegister = await httpRequest('/user/register', {
      nickname: '冒烟新人',
      code: ids.fresh,
    });
    assert.equal(duplicateRegister.code, 201);
    const freshLogin = await httpCall<{ jwttoken: string; memberId: string }>(
      '/user/login',
      { code: ids.fresh },
    );
    const freshToken = freshLogin.jwttoken;
    assert.ok(freshToken.length > 20);
    assert.equal(typeof freshLogin.memberId, 'string');
    assert.ok(freshLogin.memberId.length > 0);
    assert.notEqual(freshLogin.memberId, ids.fresh);
    const freshInfo = await httpCall<UserInfo>('/user/getUserInfo', {}, freshToken);
    assertUserShape(freshInfo, freshLogin.memberId);
    assert.equal(freshInfo.nickname, '冒烟新人');
    assert.equal(freshInfo.avatarUrl, null);
    assert.equal(freshInfo.role, 'user');

    const uploaded = await httpCall<{ url: string }>(
      '/user/uploadAvatar',
      { data: PNG_BASE64 },
      freshToken,
    );
    assert.match(uploaded.url, /\/static\/avatars\/[a-f0-9]{24}\.png$/);
    const avatarResponse = await fetch(`${HTTP_BASE_URL}${new URL(uploaded.url).pathname}`);
    assert.equal(avatarResponse.status, 200, '头像静态资源应可访问');
    assert.match(avatarResponse.headers.get('content-type') ?? '', /^image\/png/);
    assert.deepEqual(Buffer.from(await avatarResponse.arrayBuffer()), PNG_BYTES);
    const afterUpload = await httpCall<UserInfo>('/user/getUserInfo', {}, freshToken);
    assert.equal(afterUpload.avatarUrl, uploaded.url);

    const legacyProfileUpdate = await httpRequest(
      '/user/updateUserInfo',
      { nickname: '冒烟新人改', avatarUrl: 'https://example.com/ignored.png' },
      freshToken,
    );
    assert.equal(legacyProfileUpdate.code, 201);
    assert.equal(legacyProfileUpdate.msg, '参数包含不支持的字段');
    await httpCall<Record<string, never>>(
      '/user/updateUserInfo',
      { nickname: '冒烟新人改' },
      freshToken,
    );
    const updatedInfo = await httpCall<UserInfo>('/user/getUserInfo', {}, freshToken);
    assertUserShape(updatedInfo, freshLogin.memberId);
    assert.equal(updatedInfo.nickname, '冒烟新人改');
    assert.equal(updatedInfo.avatarUrl, uploaded.url, '头像只能由 uploadAvatar 更新');

    const u1Info = await httpCall<UserInfo>('/user/getUserInfo', {}, u1);
    assertUserShape(u1Info, ids.u1);
    assert.equal(u1Info.nickname, '冒烟甲');

    // ---- 建立已认证 TCP 连接 ----
    const openAuthed = async (token: string): Promise<SocketHarness> => {
      const harness = await openSocket(token);
      sockets.push(harness);
      return harness;
    };
    const adminClient = await openAuthed(admin);
    const u1Client = await openAuthed(u1);
    const u2Client = await openAuthed(u2);
    const u3Client = await openAuthed(u3);
    const outsiderClient = await openAuthed(outsider);
    const tcpU1 = u1Client;
    const tcpU3 = u3Client;

    // ---- 开桌 / 加入 / 成员 meta ----
    await u1Client.expectCode('/live/startRoom', { roomNo: 1 }, 201);
    const started = await adminClient.call<LiveStartResult>('/live/startRoom', { roomNo: 1 });
    assert.equal(started.roomNo, 1);
    assert.ok(started.gameId.length > 0);
    assert.equal(started.revision, '1');
    const gameId = started.gameId;
    await adminClient.expectCode('/live/startRoom', { roomNo: 1 }, 201);

    const joinAdmin = await adminClient.call<LiveJoinResult>('/live/join', { gameId });
    const joinU1 = await u1Client.call<LiveJoinResult>('/live/join', { roomNo: 1 });
    const joinU1Again = await u1Client.call<LiveJoinResult>('/live/join', { gameId });
    assert.equal(joinU1Again.memberId, joinU1.memberId);
    assert.equal(joinU1Again.revision, joinU1.revision);
    const joinU2 = await u2Client.call<LiveJoinResult>('/live/join', { gameId });
    const joinU3 = await u3Client.call<LiveJoinResult>('/live/join', { gameId });
    for (const check of [
      { label: '管理员', joined: joinAdmin, userId: ids.admin },
      { label: '甲', joined: joinU1, userId: ids.u1 },
      { label: '乙', joined: joinU2, userId: ids.u2 },
      { label: '丙', joined: joinU3, userId: ids.u3 },
    ]) {
      assert.equal(check.joined.gameId, gameId, `${check.label} 加入的 gameId 不正确`);
      assert.equal(check.joined.roomNo, 1);
      assert.equal(check.joined.status, 1);
      assert.equal(typeof check.joined.memberId, 'string');
      assert.ok(check.joined.memberId.length > 0);
      assert.notEqual(check.joined.memberId, check.userId, `${check.label} 的 memberId 不得等于 userId`);
    }
    expectRevisionIncrease(started.revision, joinAdmin.revision);
    expectRevisionIncrease(joinAdmin.revision, joinU1.revision);
    expectRevisionIncrease(joinU1.revision, joinU2.revision);
    expectRevisionIncrease(joinU2.revision, joinU3.revision);
    const memberIds = [joinAdmin.memberId, joinU1.memberId, joinU2.memberId, joinU3.memberId];
    assert.equal(new Set(memberIds).size, memberIds.length, '成员 memberId 应唯一');

    const structureFrame = await tcpU1.waitFor(
      (frame) =>
        frame.type === 'live.structureChanged' &&
        frame.gameId === gameId &&
        frame.revision === joinU2.revision,
    );
    assert.equal(structureFrame.protocolVersion, PROTOCOL_VERSION);
    assert.equal(typeof structureFrame.serverTime, 'string');

    const rooms = await adminClient.call<LiveRoomsResult>('/live/getRooms', {});
    const room1 = rooms.rooms.find((room) => room.roomNo === 1);
    assert.ok(room1, 'getRooms 缺少 1 号桌');
    const roomLabel = room1.label;
    assert.equal(typeof roomLabel, 'string');
    assert.ok(roomLabel.length > 0);
    for (const room of rooms.rooms) {
      if (room.roomNo !== 1) assert.equal(room.active, null, `房间 ${room.roomNo} 不应有进行中场次`);
    }
    const activeRoom = room1.active;
    assert.ok(activeRoom, '1 号桌应返回进行中摘要');
    assert.equal(activeRoom.gameId, gameId);
    assert.equal(activeRoom.roomNo, 1);
    assert.equal(activeRoom.gameName, roomLabel);
    assert.equal(activeRoom.memberCount, 5);
    assert.equal(activeRoom.eventCount, 0);
    assert.equal(activeRoom.revision, joinU3.revision);
    assert.equal(activeRoom.members.length, 5);
    for (const member of activeRoom.members) assertMemberShape(member);
    assert.equal(memberOf(activeRoom.members, joinU1.memberId).userId, ids.u1);

    const myRooms = await u1Client.call<LiveMyRoomsResult>('/live/getMyRooms', {});
    assert.equal(myRooms.rooms.length, 1);
    const myRoom = at(myRooms.rooms, 0, 'getMyRooms');
    assert.equal(myRoom.gameId, gameId);
    assert.equal(myRoom.roomNo, 1);
    assert.equal(myRoom.status, 1);
    assert.equal(myRoom.gameName, roomLabel);
    assert.equal(myRoom.masterId, ids.admin);
    assert.equal(myRoom.revision, joinU3.revision);
    assert.equal(myRoom.viewerRole, 'user');
    assert.equal(myRoom.isActiveMember, true);
    assert.equal(myRoom.endTime, null);
    assert.equal(typeof myRoom.createTime, 'string');
    assert.ok(!Number.isNaN(Date.parse(myRoom.createTime)));
    assert.equal(myRoom.eventCount, 0);
    assert.equal(myRoom.events.length, 0);
    assert.equal(myRoom.taiBanHadEvent, false);
    assert.equal(myRoom.isShowRevokeBtn, false);
    assert.deepEqual(myRoom.adminIds, [ids.admin]);
    assert.deepEqual(myRoom.canBeKickOutMemberIds, []);
    assert.equal(myRoom.members.length, 5);
    for (const member of myRoom.members) assertMemberShape(member);
    assert.equal(memberOf(myRoom.members, joinU3.memberId).userId, ids.u3);
    assert.equal(memberOf(myRoom.members, joinAdmin.memberId).isMaster, true);
    assert.equal(memberOf(myRoom.members, joinU1.memberId).isMaster, false);
    const taibanMember = myRoom.members.find((member) => member.isTaiBan);
    assert.ok(taibanMember, '开局应自动创建台板成员');
    assert.equal(taibanMember.kind, 'player');
    assert.equal(taibanMember.userId, TAIBAN_USER_ID);
    assert.equal(taibanMember.isParticipant, true);

    const outsiderRooms = await outsiderClient.call<LiveMyRoomsResult>('/live/getMyRooms', {});
    assert.deepEqual(outsiderRooms.rooms, []);
    await outsiderClient.expectCode('/live/getSnapshot', { gameId }, 205);

    // ---- 语音 ----
    const roomVoices = await u1Client.call<RoomVoicesResult>('/voice/getRoomVoices', {
      gameId,
      dialect: 'putonghua',
      voiceVariant: 'female',
    });
    assert.equal(typeof roomVoices.voiceVersion, 'string');
    assert.equal(roomVoices.voiceVariant, 'female');
    assert.ok(Array.isArray(roomVoices.scores));
    for (const score of roomVoices.scores) {
      assert.equal(Number.isInteger(score), true);
      assert.ok(score >= 1 && score <= 99);
    }
    assert.equal(roomVoices.members.length, 5);
    assert.deepEqual(
      roomVoices.members.map((member) => member.userId).sort(),
      [ids.admin, ids.u1, ids.u2, ids.u3, TAIBAN_USER_ID].sort(),
    );
    for (const member of roomVoices.members) {
      assert.equal(typeof member.nameHash, 'string');
      assert.equal(typeof member.giveAvailable, 'boolean');
      assert.equal(typeof member.receiveAvailable, 'boolean');
    }
    await outsiderClient.expectCode(
      '/voice/getRoomVoices',
      { gameId, dialect: 'putonghua', voiceVariant: 'female' },
      205,
    );
    await u1Client.expectCode(
      '/voice/getRoomVoices',
      { gameId, dialect: 'unknown', voiceVariant: 'female' },
      201,
    );
    await u1Client.expectCode(
      '/voice/getRoomVoices',
      { gameId, dialect: 'putonghua', voiceVariant: 'male' },
      201,
    );
    await outsiderClient.expectCode(
      '/voice/getClip',
      {
        kind: 'give',
        gameId,
        userId: ids.u1,
        dialect: 'putonghua',
        voiceVariant: 'female',
        nameHash: 'stale',
      },
      205,
    );
    await u1Client.expectCode(
      '/voice/getClip',
      { kind: 'score', dialect: 'putonghua', voiceVariant: 'female', score: 100 },
      201,
    );
    if (roomVoices.scores.includes(10)) {
      const scoreClip = await u1Client.call<string>('/voice/getClip', {
        kind: 'score',
        dialect: 'putonghua',
        voiceVariant: 'female',
        score: 10,
      });
      assert.equal(typeof scoreClip, 'string');
      assert.ok(Buffer.from(scoreClip, 'base64').length > 0);
    }

    // ---- 邀请二维码（二进制方法） ----
    const invite = await adminClient.call<string>('/live/getInviteCode', { roomNo: 1 });
    assert.equal(typeof invite, 'string');
    assert.ok(invite.length > 0);
    const inviteResFrame = await adminClient.waitFor(
      (frame) => frame.type === 'res' && frame.encoding === 'base64',
    );
    assert.equal(inviteResFrame.code, 200);
    assert.equal(inviteResFrame.data, invite);
    assert.ok(Buffer.from(invite, 'base64').length > 0);
    await u1Client.expectCode('/live/getInviteCode', { roomNo: 1 }, 201);

    // ---- 踢人：仅管理员可踢，不能踢管理员，被踢成员收到 live.kicked ----
    await u1Client.expectCode(
      '/live/kickMembers',
      { gameId, memberIds: [joinU2.memberId] },
      201,
    );
    await adminClient.expectCode(
      '/live/kickMembers',
      { gameId, memberIds: [joinAdmin.memberId] },
      201,
    );
    const kick = await adminClient.call<LiveActionResult>('/live/kickMembers', {
      gameId,
      memberIds: [joinU3.memberId],
    });
    assert.equal(kick.gameId, gameId);
    expectRevisionIncrease(joinU3.revision, kick.revision);
    const kickedFrame = await tcpU3.waitFor(
      (frame) => frame.type === 'live.kicked' && frame.gameId === gameId,
    );
    assert.equal(kickedFrame.protocolVersion, PROTOCOL_VERSION);
    assert.equal(kickedFrame.revision, kick.revision);
    assert.equal(typeof kickedFrame.serverTime, 'string');
    const kickedRooms = await tcpU3.call<LiveMyRoomsResult>('/live/getMyRooms', {});
    assert.deepEqual(kickedRooms.rooms, []);
    await tcpU3.expectCode('/live/join', { gameId }, 205);
    await tcpU3.expectCode('/live/getSnapshot', { gameId }, 205);

    // ---- 事件轮询初始游标 ----
    const pollStart = await httpCall<{ cursor: string; frames: unknown[]; reset: boolean }>(
      '/events/poll',
      { cursor: '' },
      u1,
    );
    assert.equal(pollStart.reset, false);
    assert.deepEqual(pollStart.frames, []);

    // ---- 给分：绝对分数快照 + event/eventCount + 推送同 revision；opId 幂等 ----
    const give1OpId = `smoke-give1-${RUN}`;
    const given1 = await adminClient.call<LiveScoreResult>('/live/giveScore', {
      gameId,
      receiverMemberId: joinU1.memberId,
      score: 10,
      opId: give1OpId,
    });
    assertNoKeys(given1, ['change'], 'giveScore 响应');
    assert.equal(given1.gameId, gameId);
    expectRevisionIncrease(kick.revision, given1.revision);
    assert.equal(given1.cause, 'give');
    assert.equal(given1.duplicate, false);
    assert.equal(given1.isShowRevokeBtn, true);
    assert.equal(given1.eventCount, 1);
    assert.equal(given1.taiBanHadEvent, false);
    assertScores(given1.scores);
    assert.equal(given1.scores.length, 4);
    assert.equal(scoreOf(given1.scores, joinAdmin.memberId), -10);
    assert.equal(scoreOf(given1.scores, joinU1.memberId), 10);
    assertScoreEventShape(given1.event);
    assert.equal(given1.event.kind, 'give');
    assert.equal(given1.event.fromMemberId, joinAdmin.memberId);
    assert.equal(given1.event.toMemberId, joinU1.memberId);
    assert.equal(given1.event.amount, 10);
    assert.equal(given1.event.refundOf, null);
    assert.equal(given1.event.actorUserId, ids.admin);
    assert.equal(given1.event.opId, give1OpId);

    const scorePush1 = await tcpU1.waitFor(
      (frame) =>
        frame.type === 'live.scores' &&
        frame.gameId === gameId &&
        frame.revision === given1.revision,
    );
    assert.equal(scorePush1.protocolVersion, PROTOCOL_VERSION);
    assert.equal(scorePush1.cause, 'give');
    assert.deepEqual(scorePush1.scores, given1.scores);
    assert.deepEqual(scorePush1.event, given1.event);
    assert.equal(scorePush1.eventCount, 1);
    assert.equal(scorePush1.taiBanHadEvent, false);
    assert.equal(typeof scorePush1.serverTime, 'string');
    assert.equal('duplicate' in scorePush1, false);
    assert.equal('isShowRevokeBtn' in scorePush1, false);

    const pollAfter = await httpCall<{
      cursor: string;
      frames: Array<Record<string, unknown>>;
      reset: boolean;
    }>('/events/poll', { cursor: pollStart.cursor }, u1);
    assert.equal(pollAfter.reset, false);
    assert.ok(
      pollAfter.frames.some(
        (frame) =>
          frame.type === 'live.scores' &&
          frame.gameId === gameId &&
          frame.revision === given1.revision &&
          frame.protocolVersion === PROTOCOL_VERSION,
      ),
      'HTTP 事件轮询未收到给分推送帧',
    );
    const pollReset = await httpCall<{ cursor: string; frames: unknown[]; reset: boolean }>(
      '/events/poll',
      { cursor: 'not-a-cursor' },
      u1,
    );
    assert.equal(pollReset.reset, true);

    const duplicateGive = await adminClient.call<LiveScoreResult>('/live/giveScore', {
      gameId,
      receiverMemberId: joinU1.memberId,
      score: 10,
      opId: give1OpId,
    });
    assert.equal(duplicateGive.duplicate, true);
    assert.equal(duplicateGive.revision, given1.revision);
    assert.equal(duplicateGive.event.eventId, given1.event.eventId);
    assert.equal(duplicateGive.eventCount, 1);
    assert.deepEqual(duplicateGive.scores, given1.scores);
    assert.equal(duplicateGive.isShowRevokeBtn, true);
    await adminClient.expectCode(
      '/live/giveScore',
      { gameId, receiverMemberId: joinU1.memberId, score: 11, opId: give1OpId },
      201,
    );
    // opId 必填
    await adminClient.expectCode(
      '/live/giveScore',
      { gameId, receiverMemberId: joinU1.memberId, score: 5 },
      201,
    );
    await adminClient.expectCode(
      '/live/refundScore',
      { gameId, eventId: given1.event.eventId },
      201,
    );

    const adminSnapshot = await adminClient.call<LiveSnapshot>('/live/getSnapshot', { gameId });
    assertNoKeys(adminSnapshot, ['records', 'recordsLength', 'change'], 'LiveSnapshot');
    assert.equal(adminSnapshot.gameId, gameId);
    assert.equal(adminSnapshot.revision, given1.revision);
    assert.equal(adminSnapshot.status, 1);
    assert.equal(adminSnapshot.viewerRole, 'admin');
    assert.equal(adminSnapshot.masterId, ids.admin);
    assert.equal(adminSnapshot.eventCount, 1);
    assert.equal(adminSnapshot.events.length, 1);
    const adminEvent = at(adminSnapshot.events, 0, 'admin snapshot events');
    assertScoreEventShape(adminEvent);
    assert.equal(adminEvent.eventId, given1.event.eventId);
    assert.equal(adminSnapshot.taiBanHadEvent, false);
    assert.equal(adminSnapshot.isShowRevokeBtn, true);
    assert.deepEqual(adminSnapshot.adminIds, [ids.admin]);
    assert.deepEqual(adminSnapshot.canBeKickOutMemberIds, [joinU2.memberId]);
    assert.equal(adminSnapshot.members.length, 4);
    for (const member of adminSnapshot.members) assertMemberShape(member);
    const adminMember = memberOf(adminSnapshot.members, joinAdmin.memberId);
    assert.equal(adminMember.userId, ids.admin);
    assert.equal(adminMember.kind, 'player');
    assert.equal(adminMember.state, 'active');
    assert.equal(adminMember.score, -10);
    assert.equal(adminMember.isMaster, true);
    assert.equal(adminMember.isAdmin, true);
    assert.equal(adminMember.isActive, true);
    assert.equal(adminMember.isParticipant, true);
    const u1Member = memberOf(adminSnapshot.members, joinU1.memberId);
    assert.equal(u1Member.userId, ids.u1);
    assert.equal(u1Member.score, 10);
    assert.equal(u1Member.isMaster, false);
    assert.equal(u1Member.isAdmin, false);
    assert.equal(memberOf(adminSnapshot.members, joinU2.memberId).score, 0);
    assert.equal(adminSnapshot.members.some((member) => member.userId === ids.u3), false);
    const adminTaiban = adminSnapshot.members.find((member) => member.isTaiBan);
    assert.ok(adminTaiban);
    assert.equal(adminTaiban.userId, TAIBAN_USER_ID);
    assert.equal(adminTaiban.kind, 'player');
    assert.equal(adminTaiban.isParticipant, true);
    assert.equal(adminTaiban.score, 0);

    // 已有事件的成员不可被踢
    await adminClient.expectCode(
      '/live/kickMembers',
      { gameId, memberIds: [joinU1.memberId] },
      201,
    );

    // ---- 退分：追加反向 refund 事件，opId 必填/幂等；原 give 事件不变 ----
    await u1Client.expectCode(
      '/live/refundScore',
      { gameId, eventId: given1.event.eventId, opId: `smoke-u1-refund-${RUN}` },
      201,
    );
    const refund1OpId = `smoke-refund1-${RUN}`;
    const refunded1 = await adminClient.call<LiveScoreResult>('/live/refundScore', {
      gameId,
      eventId: given1.event.eventId,
      opId: refund1OpId,
    });
    assert.equal(refunded1.gameId, gameId);
    expectRevisionIncrease(given1.revision, refunded1.revision);
    assert.equal(refunded1.cause, 'refund');
    assert.equal(refunded1.duplicate, false);
    assert.equal(refunded1.isShowRevokeBtn, false);
    assert.equal(refunded1.eventCount, 2);
    assert.equal(refunded1.taiBanHadEvent, false);
    assertScores(refunded1.scores);
    assert.equal(refunded1.scores.length, 4);
    assert.equal(scoreOf(refunded1.scores, joinU1.memberId), 0);
    assert.equal(scoreOf(refunded1.scores, joinAdmin.memberId), 0);
    assertScoreEventShape(refunded1.event);
    assert.equal(refunded1.event.kind, 'refund');
    assert.equal(refunded1.event.fromMemberId, joinU1.memberId);
    assert.equal(refunded1.event.toMemberId, joinAdmin.memberId);
    assert.equal(refunded1.event.amount, 10);
    assert.equal(refunded1.event.refundOf, given1.event.eventId);
    assert.equal(refunded1.event.actorUserId, ids.admin);
    assert.equal(refunded1.event.opId, refund1OpId);
    assert.notEqual(refunded1.event.eventId, given1.event.eventId);

    const scorePush2 = await tcpU1.waitFor(
      (frame) =>
        frame.type === 'live.scores' &&
        frame.gameId === gameId &&
        frame.revision === refunded1.revision,
    );
    assert.equal(scorePush2.protocolVersion, PROTOCOL_VERSION);
    assert.equal(scorePush2.cause, 'refund');
    assert.deepEqual(scorePush2.scores, refunded1.scores);
    assert.deepEqual(scorePush2.event, refunded1.event);
    assert.equal(scorePush2.eventCount, 2);
    assert.equal(scorePush2.taiBanHadEvent, false);
    assert.equal('duplicate' in scorePush2, false);
    assert.equal('isShowRevokeBtn' in scorePush2, false);

    const duplicateRefund = await adminClient.call<LiveScoreResult>('/live/refundScore', {
      gameId,
      eventId: given1.event.eventId,
      opId: refund1OpId,
    });
    assert.equal(duplicateRefund.duplicate, true);
    assert.equal(duplicateRefund.revision, refunded1.revision);
    assert.equal(duplicateRefund.event.eventId, refunded1.event.eventId);
    assert.equal(duplicateRefund.eventCount, 2);
    assert.deepEqual(duplicateRefund.scores, refunded1.scores);
    assert.equal(duplicateRefund.isShowRevokeBtn, false);
    const duplicateRefundOtherOp = await adminClient.call<LiveScoreResult>(
      '/live/refundScore',
      { gameId, eventId: given1.event.eventId, opId: `${refund1OpId}-other` },
    );
    assert.equal(duplicateRefundOtherOp.duplicate, true);
    assert.equal(duplicateRefundOtherOp.revision, refunded1.revision);
    assert.equal(duplicateRefundOtherOp.event.eventId, refunded1.event.eventId);
    await adminClient.expectCode(
      '/live/refundScore',
      { gameId, eventId: refunded1.event.eventId, opId: `${refund1OpId}-refund` },
      201,
    );

    // ---- 再给一分且不退，形成非零最终分（myFinalScore/userScore/totalScore） ----
    const give2OpId = `smoke-give2-${RUN}`;
    const given2 = await adminClient.call<LiveScoreResult>('/live/giveScore', {
      gameId,
      receiverMemberId: joinU1.memberId,
      score: 5,
      opId: give2OpId,
    });
    expectRevisionIncrease(refunded1.revision, given2.revision);
    assert.equal(given2.cause, 'give');
    assert.equal(given2.duplicate, false);
    assert.equal(given2.isShowRevokeBtn, true);
    assert.equal(given2.eventCount, 3);
    assert.equal(given2.taiBanHadEvent, false);
    assertScores(given2.scores);
    assert.equal(given2.scores.length, 4);
    assert.equal(scoreOf(given2.scores, joinU1.memberId), 5);
    assert.equal(scoreOf(given2.scores, joinAdmin.memberId), -5);
    assertScoreEventShape(given2.event);
    assert.equal(given2.event.kind, 'give');
    assert.equal(given2.event.fromMemberId, joinAdmin.memberId);
    assert.equal(given2.event.toMemberId, joinU1.memberId);
    assert.equal(given2.event.amount, 5);
    assert.equal(given2.event.refundOf, null);
    assert.equal(given2.event.actorUserId, ids.admin);
    assert.equal(given2.event.opId, give2OpId);

    const scorePush3 = await tcpU1.waitFor(
      (frame) =>
        frame.type === 'live.scores' &&
        frame.gameId === gameId &&
        frame.revision === given2.revision,
    );
    assert.equal(scorePush3.protocolVersion, PROTOCOL_VERSION);
    assert.equal(scorePush3.cause, 'give');
    assert.deepEqual(scorePush3.scores, given2.scores);
    assert.deepEqual(scorePush3.event, given2.event);
    assert.equal(scorePush3.eventCount, 3);
    assert.equal(scorePush3.taiBanHadEvent, false);
    assert.equal('duplicate' in scorePush3, false);
    assert.equal('isShowRevokeBtn' in scorePush3, false);

    const snapshot = await u1Client.call<LiveSnapshot>('/live/getSnapshot', { gameId });
    assertNoKeys(snapshot, ['records', 'recordsLength', 'change'], 'LiveSnapshot');
    assert.equal(snapshot.gameId, gameId);
    assert.equal(snapshot.roomNo, 1);
    assert.equal(snapshot.status, 1);
    assert.equal(snapshot.gameName, roomLabel);
    assert.equal(snapshot.masterId, ids.admin);
    assert.equal(snapshot.revision, given2.revision);
    assert.equal(snapshot.viewerRole, 'user');
    assert.equal(snapshot.isActiveMember, true);
    assert.equal(snapshot.endTime, null);
    assert.equal(typeof snapshot.createTime, 'string');
    assert.equal(snapshot.eventCount, 3);
    assert.equal(snapshot.events.length, 3);
    for (const event of snapshot.events) assertScoreEventShape(event);
    assert.equal(snapshot.taiBanHadEvent, false);
    assert.equal(snapshot.isShowRevokeBtn, false);
    assert.deepEqual(snapshot.adminIds, [ids.admin]);
    assert.deepEqual(snapshot.canBeKickOutMemberIds, []);
    assert.equal(snapshot.members.length, 4);
    for (const member of snapshot.members) assertMemberShape(member);
    assert.equal(memberOf(snapshot.members, joinU1.memberId).score, 5);
    assert.equal(memberOf(snapshot.members, joinAdmin.memberId).score, -5);
    assert.equal(memberOf(snapshot.members, joinU2.memberId).score, 0);
    assert.equal(snapshot.members.some((member) => member.userId === ids.u3), false);
    const snapshotGive1 = snapshot.events.find((event) => event.eventId === given1.event.eventId);
    assert.ok(snapshotGive1);
    assert.equal(snapshotGive1.kind, 'give');
    const snapshotRefund1 = snapshot.events.find(
      (event) => event.eventId === refunded1.event.eventId,
    );
    assert.ok(snapshotRefund1);
    assert.equal(snapshotRefund1.kind, 'refund');
    assert.equal(snapshotRefund1.refundOf, given1.event.eventId);

    // ---- 结束：Outbox live.gameEnded（v5）与写拒绝 ----
    const ended = await adminClient.call<LiveEndResult>('/live/endGame', { gameId });
    assert.equal(ended.gameId, gameId);
    assert.equal(ended.alreadyEnded, false);
    expectRevisionIncrease(given2.revision, ended.revision);
    assert.equal(typeof ended.endedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(ended.endedAt)));
    const completionSeq = ended.completionSeq;
    assert.equal(typeof completionSeq, 'string');
    assert.ok(completionSeq);
    assert.match(completionSeq, /^[1-9][0-9]*$/);

    const endedRooms = await u1Client.call<LiveMyRoomsResult>('/live/getMyRooms', {});
    assert.deepEqual(endedRooms.rooms, []);
    const endedFrame = await tcpU1.waitFor(
      (frame) => frame.type === 'live.gameEnded' && frame.gameId === gameId,
      8_000,
    );
    assert.equal(endedFrame.protocolVersion, PROTOCOL_VERSION);
    assert.equal(endedFrame.revision, ended.revision);
    assert.equal(endedFrame.completionSeq, completionSeq);
    assert.equal(typeof endedFrame.serverTime, 'string');

    await adminClient.expectCode(
      '/live/giveScore',
      { gameId, receiverMemberId: joinU1.memberId, score: 1, opId: `late-${RUN}` },
      205,
    );
    await u1Client.expectCode('/live/endGame', { gameId }, 201);

    const adminEndedSnapshot = await adminClient.call<LiveSnapshot>('/live/getSnapshot', {
      gameId,
    });
    assert.equal(adminEndedSnapshot.status, 2);
    assert.equal(adminEndedSnapshot.revision, ended.revision);
    assert.equal(typeof adminEndedSnapshot.endTime, 'string');
    assert.equal(adminEndedSnapshot.isShowRevokeBtn, false);
    assert.deepEqual(adminEndedSnapshot.canBeKickOutMemberIds, []);
    assert.equal(adminEndedSnapshot.members.length, 5);
    const endedU3Member = memberOf(adminEndedSnapshot.members, joinU3.memberId);
    assert.equal(endedU3Member.userId, ids.u3);
    assert.equal(endedU3Member.state, 'kicked');
    assert.equal(endedU3Member.isActive, false);
    assert.equal(endedU3Member.isParticipant, true);
    assert.equal(typeof endedU3Member.leftAt, 'string');

    // 空场次结束：无真实用户且无事件，session 被删除并返回 completionSeq: null
    const emptyRoom = await adminClient.call<LiveStartResult>('/live/startRoom', { roomNo: 2 });
    assert.equal(emptyRoom.roomNo, 2);
    assert.equal(emptyRoom.revision, '1');
    const emptyEnded = await adminClient.call<LiveEndResult>('/live/endGame', {
      gameId: emptyRoom.gameId,
    });
    assert.equal(emptyEnded.completionSeq, null);
    assert.equal(emptyEnded.alreadyEnded, false);
    await adminClient.expectCode('/live/getSnapshot', { gameId: emptyRoom.gameId }, 205);
    const emptyHistory = await adminClient.call<AdminHistoryListResult>('/admin/history/list', {
      roomNo: 2,
    });
    assert.equal(emptyHistory.items.some((item) => item.gameId === emptyRoom.gameId), false);

    // 有真实用户成员但没有事件：结束同样删除 session 并返回 completionSeq: null
    const noEventRoom = await adminClient.call<LiveStartResult>('/live/startRoom', { roomNo: 2 });
    const noEventJoin = await u2Client.call<LiveJoinResult>('/live/join', {
      gameId: noEventRoom.gameId,
    });
    assert.equal(noEventJoin.gameId, noEventRoom.gameId);
    const noEventEnded = await adminClient.call<LiveEndResult>('/live/endGame', {
      gameId: noEventRoom.gameId,
    });
    assert.equal(noEventEnded.alreadyEnded, false);
    assert.equal(noEventEnded.completionSeq, null);
    await adminClient.expectCode('/live/getSnapshot', { gameId: noEventRoom.gameId }, 205);
    await u2Client.expectCode('/live/getSnapshot', { gameId: noEventRoom.gameId }, 205);
    const noEventHistory = await adminClient.call<AdminHistoryListResult>(
      '/admin/history/list',
      { roomNo: 2 },
    );
    assert.equal(noEventHistory.items.length, 0);
    const roomsAfterNoEvents = await adminClient.call<LiveRoomsResult>('/live/getRooms', {});
    assert.equal(
      roomsAfterNoEvents.rooms.find((room) => room.roomNo === 2)?.active,
      null,
    );

    // ---- 历史同步（schema 2）与详情（无 contentHash/recordCount/records） ----
    const synced = await u1Client.call<HistorySyncResult>('/history/sync', { cursor: '0' });
    assert.equal(synced.schemaVersion, 2);
    assert.equal(synced.resetRequired, false);
    assert.equal(synced.hasMore, false);
    assertDecimal(synced.snapshotCursor, 'snapshotCursor');
    assert.equal(synced.snapshotCursor, synced.nextCursor);
    assert.equal(synced.events.length, 1);
    const completed = synced.events.find(
      (event): event is HistoryGameCompletedEvent => event.eventType === 'game_completed',
    );
    assert.ok(completed, 'history/sync 缺少 game_completed 事件');
    assert.equal(completed.gameId, gameId);
    assert.equal(completed.schemaVersion, 2);
    const completedPayload = completed.payload;
    assertNoKeys(completedPayload, ['contentHash'], 'game_completed payload');
    assert.equal(completedPayload.gameId, gameId);
    assert.equal(completedPayload.completionSeq, completionSeq);
    assert.equal(completedPayload.roomNo, 1);
    assert.equal(completedPayload.gameName, roomLabel);
    assert.equal(completedPayload.endedAt, ended.endedAt);
    assert.equal(completedPayload.finalRevision, ended.revision);
    assert.equal(completedPayload.participantCount, 5);
    assert.equal(completedPayload.eventCount, 3);
    assert.equal(completedPayload.myFinalScore, 5);

    const detail = await u1Client.call<HistoryDetail>('/history/getGame', { gameId });
    assertNoKeys(detail, ['contentHash', 'recordCount', 'records'], 'HistoryDetail');
    assert.equal(detail.schemaVersion, 2);
    assert.equal(detail.gameId, gameId);
    assert.equal(detail.roomNo, 1);
    assert.equal(detail.gameName, roomLabel);
    assert.equal(typeof detail.startedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(detail.startedAt)));
    assert.equal(detail.completionSeq, completionSeq);
    assert.equal(detail.finalRevision, ended.revision);
    assert.equal(detail.endedAt, ended.endedAt);
    assert.equal(detail.participantCount, 5);
    assert.equal(detail.eventCount, 3);
    assert.equal(detail.members.length, 5);
    assert.equal(detail.events.length, 3);
    for (const member of detail.members) assertMemberShape(member);
    for (const event of detail.events) assertScoreEventShape(event);
    const u3HistoryMember = memberOf(detail.members, joinU3.memberId);
    assert.equal(u3HistoryMember.userId, ids.u3);
    assert.equal(u3HistoryMember.kind, 'player');
    assert.equal(u3HistoryMember.state, 'kicked');
    assert.equal(u3HistoryMember.isActive, false);
    assert.equal(u3HistoryMember.isParticipant, true);
    assert.equal(u3HistoryMember.score, 0);
    assert.equal(typeof u3HistoryMember.leftAt, 'string');
    assert.equal(memberOf(detail.members, joinU1.memberId).score, 5);
    assert.equal(memberOf(detail.members, joinAdmin.memberId).score, -5);
    assert.equal(memberOf(detail.members, joinU2.memberId).score, 0);
    const historyTaiban = detail.members.find((member) => member.isTaiBan);
    assert.ok(historyTaiban);
    assert.equal(historyTaiban.kind, 'player');
    assert.equal(historyTaiban.userId, TAIBAN_USER_ID);
    assert.equal(historyTaiban.isParticipant, true);
    const detailGive1 = detail.events.find((event) => event.eventId === given1.event.eventId);
    assert.ok(detailGive1);
    assert.equal(detailGive1.kind, 'give');
    assert.equal(detailGive1.fromMemberId, joinAdmin.memberId);
    assert.equal(detailGive1.toMemberId, joinU1.memberId);
    assert.equal(detailGive1.amount, 10);
    assert.equal(detailGive1.refundOf, null);
    assert.equal(detailGive1.actorUserId, ids.admin);
    assert.equal(detailGive1.opId, give1OpId);
    assert.equal(detailGive1.createdAt, given1.event.createdAt);
    const detailRefund1 = detail.events.find(
      (event) => event.eventId === refunded1.event.eventId,
    );
    assert.ok(detailRefund1);
    assert.equal(detailRefund1.kind, 'refund');
    assert.equal(detailRefund1.fromMemberId, joinU1.memberId);
    assert.equal(detailRefund1.toMemberId, joinAdmin.memberId);
    assert.equal(detailRefund1.amount, 10);
    assert.equal(detailRefund1.refundOf, given1.event.eventId);
    assert.equal(detailRefund1.opId, refund1OpId);
    const detailGive2 = detail.events.find((event) => event.eventId === given2.event.eventId);
    assert.ok(detailGive2);
    assert.equal(detailGive2.kind, 'give');
    assert.equal(detailGive2.amount, 5);
    assert.equal(detailGive2.opId, give2OpId);

    // 被踢成员仍是参与者，可读历史；局外人不可读/不可改可见性
    const kickedDetail = await tcpU3.call<HistoryDetail>('/history/getGame', { gameId });
    assert.equal(kickedDetail.schemaVersion, 2);
    assert.equal(kickedDetail.gameId, gameId);
    assert.equal(kickedDetail.eventCount, 3);
    assert.equal(kickedDetail.participantCount, 5);
    await outsiderClient.expectCode('/history/getGame', { gameId }, 205);
    await outsiderClient.expectCode(
      '/history/setVisibility',
      { gameId, visible: false },
      205,
    );

    // ---- 管理历史：列表/详情/用户筛选/用户目录 ----
    const adminList = await adminClient.call<AdminHistoryListResult>('/admin/history/list', {
      roomNo: 1,
    });
    const firstItem = at(adminList.items, 0, 'admin/history/list');
    assertNoKeys(firstItem, ['contentHash', 'recordCount'], 'AdminHistoryItem');
    assert.equal(firstItem.gameId, gameId);
    assert.equal(firstItem.completionSeq, completionSeq);
    assert.equal(firstItem.roomNo, 1);
    assert.equal(firstItem.gameName, roomLabel);
    assert.equal(firstItem.finalRevision, ended.revision);
    assert.equal(firstItem.endedAt, ended.endedAt);
    assert.equal(firstItem.participantCount, 5);
    assert.equal(firstItem.eventCount, 3);
    assert.equal(firstItem.userScore, null);
    assert.equal(firstItem.members.length, 5);
    for (const member of firstItem.members) assertMemberShape(member);
    const listedU3 = memberOf(firstItem.members, joinU3.memberId);
    assert.equal(listedU3.userId, ids.u3);
    assert.equal(listedU3.state, 'kicked');

    const adminDetail = await adminClient.call<HistoryDetail>('/admin/history/getGame', {
      gameId,
    });
    assert.equal(adminDetail.schemaVersion, 2);
    assert.equal(adminDetail.gameId, gameId);
    assert.equal(adminDetail.eventCount, 3);
    assert.equal(adminDetail.members.length, 5);
    await u1Client.expectCode('/admin/history/getGame', { gameId }, 201);

    const adminUserList = await adminClient.call<AdminHistoryListResult>(
      '/admin/history/list',
      { roomNo: 1, userId: ids.u1 },
    );
    assert.equal(adminUserList.items.length, 1);
    const u1AdminItem = at(adminUserList.items, 0, 'admin/history/list userId');
    assert.equal(u1AdminItem.gameId, gameId);
    assert.equal(u1AdminItem.userScore, 5);
    const filteredOut = await adminClient.call<AdminHistoryListResult>('/admin/history/list', {
      roomNo: 1,
      userId: ids.u1,
      minScore: 6,
    });
    assert.equal(filteredOut.items.length, 0);
    const outsiderFiltered = await adminClient.call<AdminHistoryListResult>(
      '/admin/history/list',
      { roomNo: 1, userId: ids.outsider },
    );
    assert.equal(outsiderFiltered.items.length, 0);

    const historyUsers = new Map<string, AdminHistoryUsersResult['items'][number]>();
    let beforeCreateTime: string | undefined;
    let beforeUserId: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const query: Record<string, unknown> = { limit: 100 };
      if (beforeCreateTime && beforeUserId) {
        query.beforeCreateTime = beforeCreateTime;
        query.beforeUserId = beforeUserId;
      }
      const pageResult = await adminClient.call<AdminHistoryUsersResult>(
        '/admin/history/users',
        query,
      );
      for (const item of pageResult.items) historyUsers.set(item.id, item);
      if (
        !pageResult.hasMore ||
        !pageResult.nextBeforeCreateTime ||
        !pageResult.nextBeforeUserId
      ) {
        break;
      }
      beforeCreateTime = pageResult.nextBeforeCreateTime;
      beforeUserId = pageResult.nextBeforeUserId;
    }
    const u1Stats = historyUsers.get(ids.u1);
    assert.ok(u1Stats, 'admin/history/users 缺少冒烟用户甲');
    assert.equal(u1Stats.totalNum, 1);
    assert.equal(u1Stats.totalScore, 5);
    const adminStats = historyUsers.get(ids.admin);
    assert.ok(adminStats, 'admin/history/users 缺少冒烟管理员');
    assert.equal(adminStats.totalNum, 1);
    assert.equal(adminStats.totalScore, -5);
    const outsiderStats = historyUsers.get(ids.outsider);
    assert.ok(outsiderStats, 'admin/history/users 缺少局外用户');
    assert.equal(outsiderStats.totalNum, 0);
    assert.equal(outsiderStats.totalScore, 0);

    // ---- 可见性：只影响本人历史同步事件，不影响其他查看 ----
    const hidden = await u1Client.call<HistoryVisibilityResult>('/history/setVisibility', {
      gameId,
      visible: false,
    });
    assert.equal(hidden.gameId, gameId);
    assert.equal(hidden.visible, false);
    assert.equal(hidden.changed, true);
    const hiddenEventSeq = hidden.eventSeq;
    assert.equal(typeof hiddenEventSeq, 'string');
    assert.ok(hiddenEventSeq);
    const afterHide = await u1Client.call<HistorySyncResult>('/history/sync', {
      cursor: synced.snapshotCursor,
    });
    assert.equal(afterHide.schemaVersion, 2);
    assert.equal(afterHide.resetRequired, false);
    const hiddenEvent = afterHide.events.find(
      (event): event is HistoryVisibilityEvent => event.eventType === 'history_hidden',
    );
    assert.ok(hiddenEvent, 'history/sync 缺少 history_hidden 事件');
    assert.equal(hiddenEvent.gameId, gameId);
    assert.equal(hiddenEvent.schemaVersion, 2);
    assert.equal(hiddenEvent.eventSeq, hiddenEventSeq);
    assertNoKeys(hiddenEvent.payload, ['contentHash'], 'history_hidden payload');
    assert.equal(hiddenEvent.payload.gameId, gameId);
    assert.equal(hiddenEvent.payload.visible, false);
    const adminStillSees = await adminClient.call<AdminHistoryListResult>(
      '/admin/history/list',
      { roomNo: 1, userId: ids.u1 },
    );
    assert.equal(adminStillSees.items.length, 1);
    const stillVisibleItem = at(adminStillSees.items, 0, 'admin still sees');
    assert.equal(stillVisibleItem.gameId, gameId);
    assert.equal(stillVisibleItem.userScore, 5);
    await u1Client.expectCode('/admin/history/list', {}, 201);

    // ---- 直接 SQL 校验新表结构（sessions/score_events/session_members/session_feed_events） ----
    const sessionRows = await db.query<{
      status: number;
      revision: string;
      completion_seq: string | null;
      ended_at: Date | null;
    }>(
      'SELECT status, revision, completion_seq, ended_at FROM desk.sessions WHERE id = $1',
      [gameId],
    );
    const sessionRow = at(sessionRows.rows, 0, 'desk.sessions');
    assert.equal(sessionRow.status, 2);
    assert.equal(sessionRow.revision, ended.revision);
    assert.equal(sessionRow.completion_seq, completionSeq);
    assert.ok(sessionRow.ended_at instanceof Date, 'sessions.ended_at 应为时间戳');

    const eventRows = await db.query<{
      id: string;
      kind: string;
      from_member_id: string;
      to_member_id: string;
      amount: number;
      refund_of: string | null;
      actor_user_id: string;
      op_id: string;
    }>(
      `SELECT id::text AS id, kind, from_member_id, to_member_id, amount,
              refund_of::text AS refund_of, actor_user_id, op_id
       FROM desk.score_events
       WHERE session_id = $1
       ORDER BY id ASC`,
      [gameId],
    );
    assert.equal(eventRows.rows.length, 3);
    const firstEvent = at(eventRows.rows, 0, 'score_events');
    assert.equal(firstEvent.id, given1.event.eventId);
    assert.equal(firstEvent.kind, 'give');
    assert.equal(firstEvent.from_member_id, joinAdmin.memberId);
    assert.equal(firstEvent.to_member_id, joinU1.memberId);
    assert.equal(firstEvent.amount, 10);
    assert.equal(firstEvent.refund_of, null);
    assert.equal(firstEvent.actor_user_id, ids.admin);
    assert.equal(firstEvent.op_id, give1OpId);
    const secondEvent = at(eventRows.rows, 1, 'score_events');
    assert.equal(secondEvent.id, refunded1.event.eventId);
    assert.equal(secondEvent.kind, 'refund');
    assert.equal(secondEvent.from_member_id, joinU1.memberId);
    assert.equal(secondEvent.to_member_id, joinAdmin.memberId);
    assert.equal(secondEvent.amount, 10);
    assert.equal(secondEvent.refund_of, given1.event.eventId);
    assert.equal(secondEvent.op_id, refund1OpId);
    const thirdEvent = at(eventRows.rows, 2, 'score_events');
    assert.equal(thirdEvent.id, given2.event.eventId);
    assert.equal(thirdEvent.kind, 'give');
    assert.equal(thirdEvent.from_member_id, joinAdmin.memberId);
    assert.equal(thirdEvent.to_member_id, joinU1.memberId);
    assert.equal(thirdEvent.amount, 5);
    assert.equal(thirdEvent.op_id, give2OpId);

    const memberRows = await db.query<{
      id: string;
      user_id: string | null;
      kind: string;
      state: string;
    }>(
      'SELECT id, user_id, kind, state FROM desk.session_members WHERE session_id = $1',
      [gameId],
    );
    assert.equal(memberRows.rows.length, 5);
    const kickedDbRow = memberRows.rows.find((row) => row.id === joinU3.memberId);
    assert.ok(kickedDbRow, 'session_members 缺少被踢成员');
    assert.equal(kickedDbRow.user_id, ids.u3);
    assert.equal(kickedDbRow.state, 'kicked');
    assert.equal(
      memberRows.rows.filter((row) => row.state === 'active').length,
      4,
      '活动成员应含 3 名玩家与 1 名台板',
    );
    const taibanRows = memberRows.rows.filter((row) => row.user_id === TAIBAN_USER_ID);
    assert.equal(taibanRows.length, 1);
    assert.equal(taibanRows[0]?.kind, 'player');

    const feedRows = await db.query<{
      event_type: string;
      schema_version: number;
      payload: Record<string, unknown>;
    }>(
      `SELECT event_type, schema_version, payload
       FROM desk.session_feed_events
       WHERE session_id = $1 AND user_id = $2
       ORDER BY event_seq ASC`,
      [gameId, ids.u1],
    );
    assert.equal(feedRows.rows.length, 2);
    const completedFeed = at(feedRows.rows, 0, 'session_feed_events');
    assert.equal(completedFeed.event_type, 'game_completed');
    assert.equal(completedFeed.schema_version, 2);
    assert.equal(completedFeed.payload.gameId, gameId);
    assert.equal(completedFeed.payload.completionSeq, completionSeq);
    assert.equal(completedFeed.payload.myFinalScore, 5);
    assert.equal(completedFeed.payload.eventCount, 3);
    assert.equal('contentHash' in completedFeed.payload, false);
    const hiddenFeed = at(feedRows.rows, 1, 'session_feed_events');
    assert.equal(hiddenFeed.event_type, 'history_hidden');
    assert.equal(hiddenFeed.schema_version, 2);
    assert.equal(hiddenFeed.payload.gameId, gameId);
    assert.equal(hiddenFeed.payload.visible, false);
    const feedCountRes = await db.query<{ event_type: string; count: string }>(
      `SELECT event_type, count(*)::text AS count
       FROM desk.session_feed_events
       WHERE session_id = $1
       GROUP BY event_type`,
      [gameId],
    );
    const feedCounts = new Map(feedCountRes.rows.map((row) => [row.event_type, row.count]));
    assert.equal(feedCounts.get('game_completed'), '5');
    assert.equal(feedCounts.get('history_hidden'), '1');

    // ---- 权限实时变更：管理员角色撤销后立即生效 ----
    await db.query(`UPDATE desk.users SET role = 'user' WHERE id = $1`, [ids.admin]);
    await adminClient.expectCode('/admin/history/list', {}, 201);
    await adminClient.expectCode('/admin/history/getGame', { gameId }, 201);
    await adminClient.expectCode('/live/getRooms', {}, 201);
    const afterDemote = await u1Client.call<LiveSnapshot>('/live/getSnapshot', { gameId });
    assert.deepEqual(afterDemote.adminIds, []);
    assert.equal(memberOf(afterDemote.members, joinAdmin.memberId).isAdmin, false);
    assert.equal(memberOf(afterDemote.members, joinAdmin.memberId).isMaster, true);

    // ---- 可选：管理台冒烟（users 只允许改 nickname） ----
    await smokeAdminPanel(ids.u1);

    // ---- 结束 Outbox 直接 SQL 校验（session_id 列 + v5 payload + 已投递） ----
    const outboxRows = await db.query<{
      recipient_user_id: string;
      delivered_at: Date | null;
      failed_at: Date | null;
      payload: {
        gameId?: unknown;
        revision?: unknown;
        completionSeq?: unknown;
        protocolVersion?: unknown;
      };
    }>(
      `SELECT recipient_user_id, delivered_at, failed_at, payload
       FROM desk.outbox_messages
       WHERE session_id = $1 AND topic = 'live.gameEnded'
       ORDER BY id ASC`,
      [gameId],
    );
    assert.equal(outboxRows.rows.length, 5);
    assert.deepEqual(
      outboxRows.rows.map((row) => row.recipient_user_id).sort(),
      [ids.admin, ids.u1, ids.u2, ids.u3, TAIBAN_USER_ID].sort(),
    );
    for (const row of outboxRows.rows) {
      assert.ok(row.delivered_at, `Outbox 未投递给 ${row.recipient_user_id}`);
      assert.equal(row.failed_at, null);
      assert.equal(row.payload.protocolVersion, PROTOCOL_VERSION);
      assert.equal(row.payload.gameId, gameId);
      assert.equal(row.payload.revision, ended.revision);
      assert.equal(row.payload.completionSeq, completionSeq);
    }

    console.log(
      'smoke ok: TCP/WS v5 RPC, memberId ledger, History schema 2 sync/visibility, Outbox, permissions, avatar/static',
    );
  } finally {
    for (const harness of sockets) harness.close();
    for (const harness of wsSockets) harness.close();
    await db.end();
  }
}

void main().catch((error: unknown) => {
  console.error('smoke failed', error);
  process.exitCode = 1;
});
