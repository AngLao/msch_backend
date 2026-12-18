import assert from 'node:assert/strict';
import net from 'node:net';
import pg from 'pg';
import { config } from '../src/config.js';

const TCP_HOST = process.env.SMOKE_TCP_HOST ?? '::1';
const TCP_PORT = Number(process.env.SMOKE_TCP_PORT ?? '3101');
const PROTOCOL_VERSION = 4;
const RUN = Date.now().toString(36);

interface RpcResponse {
  code: number;
  msg: string;
  data: unknown;
  encoding?: 'base64';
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
  ) => Promise<void>;
  close: () => void;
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
    ): Promise<void> => {
      const response = await request(path, body);
      assert.equal(
        response.code,
        expected,
        `${path} 期望 code=${expected}，实际 ${response.code} ${response.msg}`,
      );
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
  assert.doesNotMatch(setCookie, /(?:^|;\s*)Secure(?:;|$)/i);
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
        entry.ip.length > 0,
    ),
    '管理台连接日志缺少成功请求或客户端 IP 记录',
  );

  const withoutCsrf = await request('/admin/api/tables/users/query', {
    method: 'POST',
    body: { pageSize: 25, offset: 0, filter: [] },
  });
  assert.equal(withoutCsrf.status, 403, '缺少 CSRF 的请求必须被拒绝');

  const query = await request('/admin/api/tables/users/query', {
    method: 'POST',
    withCsrf: true,
    body: {
      pageSize: 25,
      offset: 0,
      filters: [{ column: 'id', op: 'eq', value: userId }],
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
  console.log('smoke ok: admin auth, CSRF, database query and controlled update boundary');
}

async function main(): Promise<void> {
  const db = new pg.Pool({ connectionString: config.databaseUrl, max: 2 });
  const ids = {
    admin: `sm${RUN}a`,
    u1: `sm${RUN}1`,
    u2: `sm${RUN}2`,
    u3: `sm${RUN}3`,
    outsider: `sm${RUN}4`,
  };
  const sockets: SocketHarness[] = [];
  try {
    const existing = await db.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM desk.live_games WHERE status = 1',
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

    const publicSocket = await openSocket();
    sockets.push(publicSocket);
    await expectClose({ type: 'auth', protocolVersion: 3, token: 'old' }, 4402);
    await expectClose({ type: 'auth', protocolVersion: PROTOCOL_VERSION, token: 'bad' }, 4401);
    await publicSocket.expectCode('/live/getRooms', {}, 202);
    await publicSocket.expectCode('/live/getMyRooms', {}, 202);

    const login = async (id: string): Promise<string> => {
      const data = await publicSocket.call<{ jwttoken: string }>('/user/login', { code: id });
      return data.jwttoken;
    };
    const admin = await login(ids.admin);
    const u1 = await login(ids.u1);
    const u2 = await login(ids.u2);
    const u3 = await login(ids.u3);
    const outsider = await login(ids.outsider);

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

    await u1Client.expectCode('/live/startRoom', { roomNo: 1 }, 201);
    const started = await adminClient.call<{ gameId: string; roomNo: number; revision: string }>(
      '/live/startRoom',
      { roomNo: 1 },
    );
    assert.equal(started.revision, '1');
    for (const client of [adminClient, u1Client, u2Client, u3Client]) {
      const joined = await client.call<{ gameId: string; status: number }>('/live/join', {
        gameId: started.gameId,
      });
      assert.equal(joined.gameId, started.gameId);
    }
    const myRooms = await u1Client.call<{
      rooms: Array<{
        gameId: string;
        roomNo: number;
        viewerRole: string;
        isActiveMember: boolean;
      }>;
    }>('/live/getMyRooms', {});
    assert.deepEqual(
      myRooms.rooms.map((room) => ({ gameId: room.gameId, roomNo: room.roomNo })),
      [{ gameId: started.gameId, roomNo: 1 }],
    );
    assert.equal(myRooms.rooms[0]?.viewerRole, 'user');
    assert.equal(myRooms.rooms[0]?.isActiveMember, true);
    const outsiderRooms = await outsiderClient.call<{ rooms: unknown[] }>('/live/getMyRooms', {});
    assert.deepEqual(outsiderRooms.rooms, []);

    const roomVoices = await u1Client.call<{
      voiceVersion: string;
      members: Array<{ userId: string; nameHash: string; available: boolean }>;
    }>('/voice/getRoomVoices', { gameId: started.gameId, dialect: 'putonghua' });
    assert.equal(typeof roomVoices.voiceVersion, 'string');
    assert.ok(roomVoices.members.some((member) => member.userId === ids.u1));
    await outsiderClient.expectCode(
      '/voice/getRoomVoices',
      { gameId: started.gameId, dialect: 'putonghua' },
      205,
    );
    await u1Client.expectCode(
      '/voice/getRoomVoices',
      { gameId: started.gameId, dialect: 'unknown' },
      201,
    );

    const tcpU1 = u1Client;
    const tcpU3 = u3Client;
    assert.equal(
      (await tcpU1.waitFor((frame) => frame.type === 'authOk')).protocolVersion,
      PROTOCOL_VERSION,
    );

    const invite = await adminClient.call<unknown>('/live/getInviteCode', { roomNo: 1 });
    assert.equal(typeof invite, 'string');
    assert.ok((invite as string).length > 0);
    const inviteResFrame = await adminClient.waitFor(
      (frame) => frame.type === 'res' && frame.encoding === 'base64',
    );
    assert.equal(inviteResFrame.code, 200);

    const kick = await adminClient.call<{ revision: string }>('/live/kickMembers', {
      gameId: started.gameId,
      kickIdArr: [ids.u3],
    });
    const kicked = await tcpU3.waitFor(
      (frame) => frame.type === 'live.kicked' && frame.gameId === started.gameId,
    );
    assert.equal(kicked.revision, kick.revision);
    assert.equal(kicked.protocolVersion, PROTOCOL_VERSION);
    const kickedRooms = await tcpU3.call<{ rooms: unknown[] }>('/live/getMyRooms', {});
    assert.deepEqual(kickedRooms.rooms, []);

    const opId = `smoke-give-${RUN}`;
    const given = await adminClient.call<{
      revision: string;
      change: { kind: string; record?: { recordId: string } };
      scores: Array<{ userId: string; totalScore: number }>;
    }>('/live/giveScore', { gameId: started.gameId, receiverId: ids.u1, score: 10, opId });
    const scoreFrame = await tcpU1.waitFor(
      (frame) =>
        frame.type === 'live.scores' &&
        frame.gameId === started.gameId &&
        frame.revision === given.revision,
    );
    assert.equal(scoreFrame.cause, 'give');
    assert.deepEqual(scoreFrame.scores, given.scores);
    assert.equal(given.scores.find((item) => item.userId === ids.u1)?.totalScore, 10);

    const duplicate = await adminClient.call<{ duplicate: boolean; revision: string }>(
      '/live/giveScore',
      { gameId: started.gameId, receiverId: ids.u1, score: 10, opId },
    );
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.revision, given.revision);
    await adminClient.expectCode(
      '/live/giveScore',
      { gameId: started.gameId, receiverId: ids.u1, score: 100, opId },
      201,
    );

    const recordId = given.change.record?.recordId ?? '';
    assert.ok(recordId);
    const refunded = await adminClient.call<{
      revision: string;
      scores: Array<{ userId: string; totalScore: number }>;
    }>('/live/refundScore', { gameId: started.gameId, recordId });
    const refundFrame = await tcpU1.waitFor(
      (frame) =>
        frame.type === 'live.scores' &&
        frame.gameId === started.gameId &&
        frame.revision === refunded.revision,
    );
    assert.equal(refundFrame.cause, 'refund');
    assert.equal(refunded.scores.find((item) => item.userId === ids.u1)?.totalScore, 0);

    const snapshot = await u1Client.call<{
      revision: string;
      members: Array<{ userId: string }>;
      recordsLength: number;
    }>('/live/getSnapshot', { gameId: started.gameId });
    assert.equal(snapshot.revision, refunded.revision);
    assert.equal(snapshot.recordsLength, 1);

    const ended = await adminClient.call<{ revision: string; completionSeq: string }>(
      '/live/endGame',
      { gameId: started.gameId },
    );
    const endedRooms = await u1Client.call<{ rooms: unknown[] }>('/live/getMyRooms', {});
    assert.deepEqual(endedRooms.rooms, []);
    const endedFrame = await tcpU1.waitFor(
      (frame) => frame.type === 'live.gameEnded' && frame.gameId === started.gameId,
      8_000,
    );
    assert.equal(endedFrame.revision, ended.revision);
    assert.equal(endedFrame.completionSeq, ended.completionSeq);

    await adminClient.expectCode(
      '/live/giveScore',
      { gameId: started.gameId, receiverId: ids.u1, score: 1, opId: `late-${RUN}` },
      205,
    );
    await u1Client.expectCode('/live/endGame', { gameId: started.gameId }, 201);

    const synced = await u1Client.call<{
      snapshotCursor: string;
      events: Array<{ eventType: string; payload: { contentHash?: string } }>;
    }>('/history/sync', { cursor: '0' });
    const completed = synced.events.find((event) => event.eventType === 'game_completed');
    assert.ok(completed?.payload.contentHash);
    const detail = await u1Client.call<{ contentHash: string; participantCount: number }>(
      '/history/getGame',
      { gameId: started.gameId },
    );
    assert.equal(detail.participantCount, 4);
    assert.equal(detail.contentHash, completed.payload.contentHash);
    await outsiderClient.expectCode('/history/getGame', { gameId: started.gameId }, 205);
    await outsiderClient.expectCode(
      '/history/setVisibility',
      { gameId: started.gameId, visible: false },
      205,
    );

    const adminList = await adminClient.call<{ items: Array<{ gameId: string }> }>(
      '/admin/history/list',
      { roomNo: 1 },
    );
    assert.equal(adminList.items[0]?.gameId, started.gameId);
    const hidden = await u1Client.call<{ visible: boolean }>('/history/setVisibility', {
      gameId: started.gameId,
      visible: false,
    });
    assert.equal(hidden.visible, false);
    const afterHide = await u1Client.call<{ events: Array<{ eventType: string }> }>(
      '/history/sync',
      { cursor: synced.snapshotCursor },
    );
    assert.ok(afterHide.events.some((event) => event.eventType === 'history_hidden'));
    const adminStillSees = await adminClient.call<{ items: Array<{ gameId: string }> }>(
      '/admin/history/list',
      { roomNo: 1, userId: ids.u1 },
    );
    assert.equal(adminStillSees.items[0]?.gameId, started.gameId);
    await u1Client.expectCode('/admin/history/list', {}, 201);

    const emptyRoom = await adminClient.call<{ gameId: string }>('/live/startRoom', { roomNo: 2 });
    const emptyEnded = await adminClient.call<{ completionSeq: string | null }>('/live/endGame', {
      gameId: emptyRoom.gameId,
    });
    assert.equal(emptyEnded.completionSeq, null);
    await adminClient.expectCode('/live/getSnapshot', { gameId: emptyRoom.gameId }, 205);
    const emptyHistory = await adminClient.call<{ items: Array<{ gameId: string }> }>(
      '/admin/history/list',
      { roomNo: 2 },
    );
    assert.equal(emptyHistory.items.some((item) => item.gameId === emptyRoom.gameId), false);

    await db.query(`UPDATE desk.users SET role = 'user' WHERE id = $1`, [ids.admin]);
    await adminClient.expectCode('/admin/history/list', {}, 201);

    await smokeAdminPanel(ids.u1);

    const outbox = await db.query<{ undelivered: string }>(
      `SELECT count(*)::text AS undelivered FROM desk.outbox_messages
       WHERE game_id = $1 AND delivered_at IS NULL AND failed_at IS NULL`,
      [started.gameId],
    );
    assert.equal(outbox.rows[0]?.undelivered, '0');

    console.log('smoke ok: TCP v4 RPC, Live revision, History hash/sync, Outbox, permissions, hidden visibility');
  } finally {
    for (const harness of sockets) harness.close();
    await db.end();
  }
}

void main().catch((error: unknown) => {
  console.error('smoke failed', error);
  process.exitCode = 1;
});
