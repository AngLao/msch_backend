import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import WebSocket, { type RawData } from 'ws';

type AppModule = typeof import('../src/app.js');
type AuthModule = typeof import('../src/auth.js');
type EventsModule = typeof import('../src/realtime/events.js');

let app: Awaited<ReturnType<AppModule['buildApp']>>;
let auth: AuthModule;
let eventsModule: EventsModule;
let wsUrl: string;
let port: number;

class WsFrameClient {
  readonly socket: WebSocket;
  readonly closed: Promise<void>;
  private readonly frames: Record<string, unknown>[] = [];
  private readonly waiters: Array<{
    predicate: (frame: Record<string, unknown>) => boolean;
    resolve: (frame: Record<string, unknown>) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on('error', () => {});
    this.closed = new Promise((resolve) => {
      this.socket.on('close', () => resolve());
    });
    this.socket.on('message', (raw: RawData) => {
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
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          const frame = parsed as Record<string, unknown>;
          this.frames.push(frame);
          this.flush();
        }
      }
    });
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.socket.readyState === WebSocket.OPEN) {
        resolve();
        return;
      }
      this.socket.once('open', () => resolve());
      this.socket.once('error', reject);
      this.socket.once('close', () => reject(new Error('WebSocket 连接已关闭')));
    });
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame));
  }

  sendRaw(text: string): void {
    this.socket.send(text);
  }

  next(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs = 3000,
  ): Promise<Record<string, unknown>> {
    const index = this.frames.findIndex(predicate);
    if (index >= 0) {
      const [frame] = this.frames.splice(index, 1);
      if (frame) return Promise.resolve(frame);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          const pos = this.waiters.indexOf(waiter);
          if (pos >= 0) this.waiters.splice(pos, 1);
          reject(new Error('timed out waiting for WebSocket frame'));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  hasFrame(predicate: (frame: Record<string, unknown>) => boolean): boolean {
    return this.frames.some(predicate);
  }

  waitForClose(timeoutMs = 3000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for WebSocket close')),
        timeoutMs,
      );
      void this.closed.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  close(): void {
    for (const waiter of this.waiters.splice(0)) clearTimeout(waiter.timer);
    try {
      this.socket.terminate();
    } catch {
      // 已关闭
    }
  }

  private flush(): void {
    for (let i = 0; i < this.frames.length; i += 1) {
      const frame = this.frames[i];
      if (!frame) continue;
      const waiterIndex = this.waiters.findIndex((waiter) => waiter.predicate(frame));
      if (waiterIndex < 0) continue;
      this.frames.splice(i, 1);
      i -= 1;
      const [waiter] = this.waiters.splice(waiterIndex, 1);
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      }
    }
  }
}

before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'multiprotocol-test-secret-that-is-long-enough';
  process.env.DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/unused';
  process.env.WX_MOCK = '1';
  process.env.TTS_ENABLED = '0';
  auth = await import('../src/auth.js');
  eventsModule = await import('../src/realtime/events.js');
  const appModule = await import('../src/app.js');
  app = await appModule.buildApp();
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const url = new URL(address);
  port = Number(url.port);
  wsUrl = `ws://127.0.0.1:${port}/ws`;
});

after(async () => {
  await app.close();
});

test('WebSocket v4 帧协议支持常驻未认证连接、ping/pong、业务码与 close 帧', async () => {
  const client = new WsFrameClient(wsUrl);
  try {
    await client.open();
    client.send({ type: 'ping', protocolVersion: 4 });
    const pong = await client.next((frame) => frame.type === 'pong');
    assert.equal(pong.protocolVersion, 4);
    assert.equal(typeof pong.serverTime, 'string');

    client.sendRaw(
      '{"type":"ping","protocolVersion":4}\n{"type":"ping","protocolVersion":4}\n',
    );
    await client.next((frame) => frame.type === 'pong');
    await client.next((frame) => frame.type === 'pong');

    client.send({
      type: 'req',
      protocolVersion: 4,
      id: 'unauth-1',
      path: '/live/getRooms',
      data: {},
    });
    const unauth = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'unauth-1',
    );
    assert.equal(unauth.code, 202);
    assert.equal(unauth.data, null);
    assert.equal(client.socket.readyState, WebSocket.OPEN);

    client.send({
      type: 'req',
      protocolVersion: 4,
      id: 'public-1',
      path: '/user/closeRecover',
      data: {},
    });
    const publicRes = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'public-1',
    );
    assert.equal(publicRes.code, 201);
    assert.equal(publicRes.msg, '当前版本不支持账号找回');

    client.send({
      type: 'req',
      protocolVersion: 4,
      id: 'unknown-1',
      path: '/not/exists',
      data: {},
    });
    const unknown = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'unknown-1',
    );
    assert.equal(unknown.code, 201);
    assert.equal(unknown.msg, '接口不存在');

    client.send({
      type: 'req',
      protocolVersion: 4,
      id: 'invalid-data-1',
      path: '/user/login',
      data: 'not-an-object',
    });
    const invalidData = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'invalid-data-1',
    );
    assert.equal(invalidData.code, 201);
    assert.equal(invalidData.msg, '参数错误');

    client.send({
      type: 'req',
      protocolVersion: 4,
      id: 'duplicate-1',
      path: '/not/exists',
      data: {},
    });
    client.send({
      type: 'req',
      protocolVersion: 4,
      id: 'duplicate-1',
      path: '/not/exists',
      data: {},
    });
    await client.next((frame) => frame.type === 'res' && frame.id === 'duplicate-1');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
      client.hasFrame((frame) => frame.type === 'res' && frame.id === 'duplicate-1'),
      false,
    );

    const token1 = await auth.signToken('ws-user-1');
    client.send({ type: 'auth', protocolVersion: 4, token: token1 });
    const authOk = await client.next((frame) => frame.type === 'authOk');
    assert.equal(authOk.userId, 'ws-user-1');
    assert.equal(authOk.protocolVersion, 4);

    const token2 = await auth.signToken('ws-user-2');
    client.send({ type: 'auth', protocolVersion: 4, token: token2 });
    const reauthOk = await client.next((frame) => frame.type === 'authOk');
    assert.equal(reauthOk.userId, 'ws-user-2');
  } finally {
    client.close();
  }

  const mismatch = new WsFrameClient(wsUrl);
  try {
    await mismatch.open();
    mismatch.send({ type: 'ping', protocolVersion: 3 });
    const closeFrame = await mismatch.next((frame) => frame.type === 'close');
    assert.equal(closeFrame.protocolVersion, 4);
    assert.equal(closeFrame.code, 4402);
    assert.equal(typeof closeFrame.msg, 'string');
    assert.equal(typeof closeFrame.serverTime, 'string');
    await mismatch.waitForClose();
  } finally {
    mismatch.close();
  }

  const badToken = new WsFrameClient(wsUrl);
  try {
    await badToken.open();
    badToken.send({ type: 'auth', protocolVersion: 4, token: 'bad' });
    const closeFrame = await badToken.next((frame) => frame.type === 'close');
    assert.equal(closeFrame.protocolVersion, 4);
    assert.equal(closeFrame.code, 4401);
    await badToken.waitForClose();
  } finally {
    badToken.close();
  }
});

test('HTTP 回退复用业务信封、Bearer 鉴权与事件轮询', async () => {
  const publicReply = await app.inject({
    method: 'POST',
    url: '/api/v1/user/closeRecover',
    payload: {},
  });
  assert.equal(publicReply.statusCode, 200);
  const publicBody = publicReply.json() as Record<string, unknown>;
  assert.equal(publicBody.code, 201);
  assert.equal(publicBody.msg, '当前版本不支持账号找回');
  assert.equal(publicBody.data, null);
  assert.equal(typeof publicBody.serverTime, 'string');

  const unauth = await app.inject({
    method: 'POST',
    url: '/api/v1/live/getMyRooms',
    payload: {},
  });
  assert.equal(unauth.statusCode, 200);
  assert.equal((unauth.json() as Record<string, unknown>).code, 202);

  const invalidToken = await app.inject({
    method: 'POST',
    url: '/api/v1/live/getMyRooms',
    headers: { authorization: 'Bearer not-a-valid-token' },
    payload: {},
  });
  assert.equal(invalidToken.statusCode, 200);
  assert.equal((invalidToken.json() as Record<string, unknown>).code, 202);

  const unknown = await app.inject({
    method: 'POST',
    url: '/api/v1/not/exists',
    payload: {},
  });
  assert.equal(unknown.statusCode, 200);
  const unknownBody = unknown.json() as Record<string, unknown>;
  assert.equal(unknownBody.code, 201);
  assert.equal(unknownBody.msg, '接口不存在');

  const invalidData = await app.inject({
    method: 'POST',
    url: '/api/v1/user/closeRecover',
    headers: { 'content-type': 'application/json' },
    payload: '"not-an-object"',
  });
  assert.equal(invalidData.statusCode, 200);
  assert.equal((invalidData.json() as Record<string, unknown>).code, 201);
  assert.equal((invalidData.json() as Record<string, unknown>).msg, '参数错误');

  const token = await auth.signToken('poll-http-user');
  const poll = async (body: Record<string, unknown>, bearer?: string) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/events/poll',
      headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
      payload: body,
    });

  const pollUnauth = await poll({ cursor: '' });
  assert.equal(pollUnauth.statusCode, 200);
  assert.equal((pollUnauth.json() as Record<string, unknown>).code, 202);

  const pollBadBody = await poll({}, token);
  assert.equal(pollBadBody.statusCode, 200);
  assert.equal((pollBadBody.json() as Record<string, unknown>).code, 201);

  const firstPoll = await poll({ cursor: '' }, token);
  assert.equal(firstPoll.statusCode, 200);
  const firstEnvelope = firstPoll.json() as {
    code: number;
    data: { cursor: string; frames: unknown[]; reset: boolean };
  };
  assert.equal(firstEnvelope.code, 200);
  assert.equal(firstEnvelope.data.reset, false);
  assert.deepEqual(firstEnvelope.data.frames, []);
  assert.equal(typeof firstEnvelope.data.cursor, 'string');

  const frame = {
    type: 'live.structureChanged',
    protocolVersion: 4,
    gameId: 'game-poll-1',
    revision: '7',
    serverTime: new Date().toISOString(),
  };
  eventsModule.eventStreams.append('poll-http-user', frame);
  const secondPoll = await poll({ cursor: firstEnvelope.data.cursor }, token);
  const secondEnvelope = secondPoll.json() as {
    code: number;
    data: { cursor: string; frames: Record<string, unknown>[]; reset: boolean };
  };
  assert.equal(secondEnvelope.code, 200);
  assert.equal(secondEnvelope.data.reset, false);
  assert.equal(secondEnvelope.data.frames.length, 1);
  assert.equal(secondEnvelope.data.frames[0]?.type, 'live.structureChanged');
  assert.equal(secondEnvelope.data.frames[0]?.protocolVersion, 4);
  assert.equal(secondEnvelope.data.frames[0]?.gameId, 'game-poll-1');

  const resetPoll = await poll({ cursor: 'not-a-cursor' }, token);
  const resetEnvelope = resetPoll.json() as {
    code: number;
    data: { cursor: string; frames: unknown[]; reset: boolean };
  };
  assert.equal(resetEnvelope.code, 200);
  assert.equal(resetEnvelope.data.reset, true);
  assert.deepEqual(resetEnvelope.data.frames, []);

  eventsModule.eventStreams.resetUser('poll-http-user');
  const afterReauth = await poll({ cursor: secondEnvelope.data.cursor }, token);
  const afterReauthEnvelope = afterReauth.json() as {
    code: number;
    data: { cursor: string; frames: unknown[]; reset: boolean };
  };
  assert.equal(afterReauthEnvelope.code, 200);
  assert.equal(afterReauthEnvelope.data.reset, true);

  const bounded = new eventsModule.EventStreamStore(2);
  bounded.append('bounded-user', { type: 'live.structureChanged', protocolVersion: 4, n: 1 });
  bounded.append('bounded-user', { type: 'live.structureChanged', protocolVersion: 4, n: 2 });
  bounded.append('bounded-user', { type: 'live.structureChanged', protocolVersion: 4, n: 3 });
  const overflowCursor = bounded.poll('bounded-user', '');
  assert.equal(overflowCursor.reset, false);
  const retained = bounded.poll('bounded-user', '1');
  assert.equal(retained.reset, false);
  assert.deepEqual(
    retained.frames.map((item) => item.n),
    [2, 3],
  );
  const overflowReset = bounded.poll('bounded-user', '0');
  assert.equal(overflowReset.reset, true);
});

test('HTTP 头像地址允许携带查询参数并保持原样', async () => {
  const suggestion = await import('../src/domain.js');
  const withQuery =
    'https://anglaoworkshop.xyz/static/avatars/0123456789abcdef01234567.png?v=1766000000000';
  assert.equal(suggestion.normalizeAvatarUrl(withQuery), withQuery);
  assert.equal(
    suggestion.normalizeAvatarUrl(
      '/static/avatars/0123456789abcdef01234567.png?v=1766000000000',
    ),
    '/static/avatars/0123456789abcdef01234567.png?v=1766000000000',
  );
});
