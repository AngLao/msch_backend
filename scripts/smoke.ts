import assert from 'node:assert/strict';
import pg from 'pg';
import { WebSocket } from 'ws';
import { config } from '../src/config.js';

const BASE_URL = (process.env.SMOKE_BASE_URL ?? 'http://127.0.0.1:3100/api/v1').replace(/\/+$/, '');
const WS_URL = process.env.SMOKE_WS_URL ?? 'ws://127.0.0.1:3100/ws';
const RUN = Date.now().toString(36);

interface Envelope<T> {
  code: number;
  msg: string;
  data: T;
}

async function call<T>(
  path: string,
  body: Record<string, unknown> = {},
  token?: string,
): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.jwttoken = token;
  const response = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let payload: Envelope<T>;
  try {
    payload = JSON.parse(text) as Envelope<T>;
  } catch {
    throw new Error(`${path} 返回非 JSON: HTTP ${response.status} ${text.slice(0, 200)}`);
  }
  if (payload.code !== 200) {
    throw new Error(`${path} 失败: code=${payload.code} msg=${payload.msg}`);
  }
  return payload.data;
}

async function expectCode(
  path: string,
  body: Record<string, unknown>,
  expected: number,
  token?: string,
): Promise<void> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.jwttoken = token;
  const response = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as Envelope<unknown>;
  assert.equal(payload.code, expected, `${path} 期望 code=${expected}，实际 ${payload.code} ${payload.msg}`);
}

interface SocketHarness {
  socket: WebSocket;
  waitFor: (
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ) => Promise<Record<string, unknown>>;
  close: () => void;
}

function openSocket(token: string): Promise<SocketHarness> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(WS_URL);
    const frames: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (frame: Record<string, unknown>) => boolean;
      resolve: (frame: Record<string, unknown>) => void;
    }> = [];
    const authTimer = setTimeout(() => reject(new Error('WebSocket 鉴权超时')), 5_000);

    const waitFor = (
      predicate: (frame: Record<string, unknown>) => boolean,
      timeoutMs = 5_000,
    ): Promise<Record<string, unknown>> => {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolveFrame, rejectFrame) => {
        const waiter = { predicate, resolve: resolveFrame };
        waiters.push(waiter);
        setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) waiters.splice(index, 1);
          rejectFrame(new Error(`等待 WebSocket 帧超时（${timeoutMs}ms）`));
        }, timeoutMs);
      });
    };

    socket.on('open', () => {
      socket.send(JSON.stringify({ type: 'auth', protocolVersion: 2, token }));
    });
    socket.on('message', (raw) => {
      const frame = JSON.parse(String(raw)) as Record<string, unknown>;
      frames.push(frame);
      if (frame.type === 'authOk') {
        clearTimeout(authTimer);
        resolve({
          socket,
          waitFor,
          close: () => socket.close(),
        });
      }
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i];
        if (waiter && waiter.predicate(frame)) {
          waiters.splice(i, 1);
          waiter.resolve(frame);
        }
      }
    });
    socket.on('error', (error) => {
      clearTimeout(authTimer);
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
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /SameSite=Strict/);
  cookie = setCookie.split(';')[0] ?? '';
  assert.ok(cookie.length > 20);
  const session = (await login.json()) as {
    csrfToken: string;
    capabilities: { dbWrites: boolean };
  };
  csrf = session.csrfToken;
  assert.ok(csrf.length > 20);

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
    const login = async (id: string): Promise<string> => {
      const data = await call<{ jwttoken: string }>('/user/login', { code: id });
      return data.jwttoken;
    };
    const admin = await login(ids.admin);
    const u1 = await login(ids.u1);
    const u2 = await login(ids.u2);
    const u3 = await login(ids.u3);
    const outsider = await login(ids.outsider);

    await expectCode('/live/startRoom', { roomNo: 1 }, 201, u1);
    const started = await call<{ gameId: string; roomNo: number; revision: string }>(
      '/live/startRoom',
      { roomNo: 1 },
      admin,
    );
    assert.equal(started.revision, '1');
    for (const token of [admin, u1, u2, u3]) {
      const joined = await call<{ gameId: string; status: number }>(
        '/live/join',
        { gameId: started.gameId },
        token,
      );
      assert.equal(joined.gameId, started.gameId);
    }

    const roomVoices = await call<{
      voiceVersion: string;
      members: Array<{ userId: string; nameHash: string; available: boolean }>;
    }>('/voice/getRoomVoices', { gameId: started.gameId, dialect: 'putonghua' }, u1);
    assert.equal(typeof roomVoices.voiceVersion, 'string');
    assert.ok(roomVoices.members.some((member) => member.userId === ids.u1));
    await expectCode(
      '/voice/getRoomVoices',
      { gameId: started.gameId, dialect: 'putonghua' },
      205,
      outsider,
    );
    await expectCode(
      '/voice/getRoomVoices',
      { gameId: started.gameId, dialect: 'unknown' },
      201,
      u1,
    );

    const wsU1 = await openSocket(u1);
    sockets.push(wsU1);
    const wsU3 = await openSocket(u3);
    sockets.push(wsU3);
    assert.equal(
      (await wsU1.waitFor((frame) => frame.type === 'authOk')).protocolVersion,
      2,
    );

    const kick = await call<{ revision: string }>(
      '/live/kickMembers',
      { gameId: started.gameId, kickIdArr: [ids.u3] },
      admin,
    );
    const kicked = await wsU3.waitFor(
      (frame) => frame.type === 'live.kicked' && frame.gameId === started.gameId,
    );
    assert.equal(kicked.revision, kick.revision);
    assert.equal(kicked.protocolVersion, 2);

    const opId = `smoke-give-${RUN}`;
    const given = await call<{
      revision: string;
      change: { kind: string; record?: { recordId: string } };
      scores: Array<{ userId: string; totalScore: number }>;
    }>(
      '/live/giveScore',
      { gameId: started.gameId, receiverId: ids.u1, score: 10, opId },
      admin,
    );
    const scoreFrame = await wsU1.waitFor(
      (frame) =>
        frame.type === 'live.scores' &&
        frame.gameId === started.gameId &&
        frame.revision === given.revision,
    );
    assert.equal(scoreFrame.cause, 'give');
    assert.deepEqual(scoreFrame.scores, given.scores);
    assert.equal(given.scores.find((item) => item.userId === ids.u1)?.totalScore, 10);

    const duplicate = await call<{ duplicate: boolean; revision: string }>(
      '/live/giveScore',
      { gameId: started.gameId, receiverId: ids.u1, score: 10, opId },
      admin,
    );
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.revision, given.revision);
    await expectCode(
      '/live/giveScore',
      { gameId: started.gameId, receiverId: ids.u1, score: 100, opId },
      201,
      admin,
    );

    const recordId = given.change.record?.recordId ?? '';
    assert.ok(recordId);
    const refunded = await call<{ revision: string; scores: Array<{ userId: string; totalScore: number }> }>(
      '/live/refundScore',
      { gameId: started.gameId, recordId },
      admin,
    );
    const refundFrame = await wsU1.waitFor(
      (frame) =>
        frame.type === 'live.scores' &&
        frame.gameId === started.gameId &&
        frame.revision === refunded.revision,
    );
    assert.equal(refundFrame.cause, 'refund');
    assert.equal(refunded.scores.find((item) => item.userId === ids.u1)?.totalScore, 0);

    const snapshot = await call<{
      revision: string;
      members: Array<{ userId: string }>;
      recordsLength: number;
    }>('/live/getSnapshot', { gameId: started.gameId }, u1);
    assert.equal(snapshot.revision, refunded.revision);
    assert.equal(snapshot.recordsLength, 1);

    const ended = await call<{ revision: string; completionSeq: string }>(
      '/live/endGame',
      { gameId: started.gameId },
      admin,
    );
    const endedFrame = await wsU1.waitFor(
      (frame) => frame.type === 'live.gameEnded' && frame.gameId === started.gameId,
      8_000,
    );
    assert.equal(endedFrame.revision, ended.revision);
    assert.equal(endedFrame.completionSeq, ended.completionSeq);

    await expectCode('/live/giveScore', { gameId: started.gameId, receiverId: ids.u1, score: 1, opId: `late-${RUN}` }, 205, admin);
    await expectCode('/live/endGame', { gameId: started.gameId }, 201, u1);

    const synced = await call<{
      snapshotCursor: string;
      events: Array<{ eventType: string; payload: { contentHash?: string } }>;
    }>('/history/sync', { cursor: '0' }, u1);
    const completed = synced.events.find((event) => event.eventType === 'game_completed');
    assert.ok(completed?.payload.contentHash);
    const detail = await call<{ contentHash: string; participantCount: number }>(
      '/history/getGame',
      { gameId: started.gameId },
      u1,
    );
    assert.equal(detail.participantCount, 4);
    assert.equal(detail.contentHash, completed.payload.contentHash);
    await expectCode('/history/getGame', { gameId: started.gameId }, 205, outsider);
    await expectCode(
      '/history/setVisibility',
      { gameId: started.gameId, visible: false },
      205,
      outsider,
    );

    const adminList = await call<{ items: Array<{ gameId: string }> }>(
      '/admin/history/list',
      { roomNo: 1 },
      admin,
    );
    assert.equal(adminList.items[0]?.gameId, started.gameId);
    const hidden = await call<{ visible: boolean }>(
      '/history/setVisibility',
      { gameId: started.gameId, visible: false },
      u1,
    );
    assert.equal(hidden.visible, false);
    const afterHide = await call<{ events: Array<{ eventType: string }> }>(
      '/history/sync',
      { cursor: synced.snapshotCursor },
      u1,
    );
    assert.ok(afterHide.events.some((event) => event.eventType === 'history_hidden'));
    const adminStillSees = await call<{ items: Array<{ gameId: string }> }>(
      '/admin/history/list',
      { roomNo: 1, userId: ids.u1 },
      admin,
    );
    assert.equal(adminStillSees.items[0]?.gameId, started.gameId);
    await expectCode('/admin/history/list', {}, 201, u1);

    const emptyRoom = await call<{ gameId: string }>('/live/startRoom', { roomNo: 2 }, admin);
    const emptyEnded = await call<{ completionSeq: string | null }>(
      '/live/endGame',
      { gameId: emptyRoom.gameId },
      admin,
    );
    assert.equal(emptyEnded.completionSeq, null);
    await expectCode('/live/getSnapshot', { gameId: emptyRoom.gameId }, 205, admin);
    const emptyHistory = await call<{ items: Array<{ gameId: string }> }>(
      '/admin/history/list',
      { roomNo: 2 },
      admin,
    );
    assert.equal(emptyHistory.items.some((item) => item.gameId === emptyRoom.gameId), false);

    await db.query(`UPDATE desk.users SET role = 'user' WHERE id = $1`, [ids.admin]);
    await expectCode('/admin/history/list', {}, 201, admin);

    await smokeAdminPanel(ids.u1);

    const outbox = await db.query<{ undelivered: string }>(
      `SELECT count(*)::text AS undelivered FROM desk.outbox_messages
       WHERE game_id = $1 AND delivered_at IS NULL AND failed_at IS NULL`,
      [started.gameId],
    );
    assert.equal(outbox.rows[0]?.undelivered, '0');

    console.log('smoke ok: Live revision v2, History hash/sync, Outbox, permissions, hidden visibility');
  } finally {
    for (const harness of sockets) harness.close();
    await db.end();
  }
}

void main().catch((error: unknown) => {
  console.error('smoke failed', error);
  process.exitCode = 1;
});
