import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';

type AppModule = typeof import('../src/app.js');
type AuthModule = typeof import('../src/auth.js');
type DbModule = typeof import('../src/db.js');

let app: FastifyInstance;
let appModule: AppModule;
let auth: AuthModule;
let db: DbModule;
let wsUrl: string;

class FrameClient {
  readonly socket: WebSocket;
  readonly closed: Promise<number>;
  private readonly frames: Record<string, unknown>[] = [];
  private readonly waiters: Array<{
    predicate: (frame: Record<string, unknown>) => boolean;
    resolve: (frame: Record<string, unknown>) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.closed = new Promise((resolve) => {
      this.socket.on('close', (code) => resolve(code));
    });
    this.socket.on('message', (data) => {
      let frame: unknown;
      try {
        frame = JSON.parse(String(data));
      } catch {
        return;
      }
      if (typeof frame !== 'object' || frame === null) return;
      const record = frame as Record<string, unknown>;
      this.frames.push(record);
      this.flush();
    });
  }

  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.once('open', () => resolve());
      this.socket.once('error', reject);
    });
  }

  send(frame: unknown): void {
    this.socket.send(JSON.stringify(frame));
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

  close(): void {
    for (const waiter of this.waiters.splice(0)) clearTimeout(waiter.timer);
    try {
      this.socket.close();
    } catch {
      // 已关闭
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForClose(socket: WebSocket, timeoutMs = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('close timeout')), timeoutMs);
    socket.once('close', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
}

before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'ws-protocol-test-secret-that-is-long-enough';
  process.env.DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/unused';
  process.env.WX_MOCK = '1';
  process.env.TTS_ENABLED = '0';
  appModule = await import('../src/app.js');
  auth = await import('../src/auth.js');
  db = await import('../src/db.js');
  app = await appModule.buildApp();
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  wsUrl = `ws://127.0.0.1:${new URL(address).port}/ws`;
});

after(async () => {
  await app.close();
  await db.closeDb();
});

test('协议版本不匹配以 4402 关闭，无效 token 以 4401 关闭', async () => {
  const mismatch = new WebSocket(wsUrl);
  const mismatchClosed = waitForClose(mismatch);
  mismatch.once('open', () => {
    mismatch.send(JSON.stringify({ type: 'auth', protocolVersion: 2, token: 'x' }));
  });
  assert.equal(await mismatchClosed, 4402);
  mismatch.close();

  const badToken = new WebSocket(wsUrl);
  const badClosed = waitForClose(badToken);
  badToken.once('open', () => {
    badToken.send(JSON.stringify({ type: 'auth', protocolVersion: 3, token: 'bad' }));
  });
  assert.equal(await badClosed, 4401);
  badToken.close();
});

test('未认证连接保持常驻，受保护方法返回 202，公开方法与未知方法返回业务码', async () => {
  const client = new FrameClient(wsUrl);
  try {
    await client.open();
    client.send({ type: 'ping', protocolVersion: 3 });
    const pong = await client.next((frame) => frame.type === 'pong');
    assert.equal(pong.protocolVersion, 3);
    assert.equal(typeof pong.serverTime, 'string');

    client.send({
      type: 'req',
      protocolVersion: 3,
      id: 'unauth-1',
      path: '/live/getRooms',
      data: {},
    });
    const unauth = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'unauth-1',
    );
    assert.equal(unauth.code, 202);
    assert.equal(unauth.msg, '登录已失效，请重新登录');
    assert.equal(unauth.data, null);
    assert.equal(client.socket.readyState, WebSocket.OPEN);

    client.send({
      type: 'req',
      protocolVersion: 3,
      id: 'public-1',
      path: '/user/closeRecover',
      data: {},
    });
    const publicRes = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'public-1',
    );
    assert.equal(publicRes.code, 201);
    assert.equal(publicRes.msg, '当前版本不支持账号找回');
    assert.equal(client.socket.readyState, WebSocket.OPEN);

    client.send({
      type: 'req',
      protocolVersion: 3,
      id: 'unknown-1',
      path: '/not/exists',
      data: {},
    });
    const unknown = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'unknown-1',
    );
    assert.equal(unknown.code, 201);
    assert.equal(unknown.msg, '接口不存在');
    assert.equal(unknown.data, null);

    client.send({
      type: 'req',
      protocolVersion: 3,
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
      protocolVersion: 3,
      id: 'invalid-schema-1',
      path: '/user/login',
      data: { code: '' },
    });
    const invalidSchema = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'invalid-schema-1',
    );
    assert.equal(invalidSchema.code, 201);
    assert.equal(invalidSchema.msg, '缺少登录凭证');
    assert.equal(invalidSchema.data, null);

    client.send({
      type: 'req',
      protocolVersion: 3,
      id: 'duplicate-1',
      path: '/not/exists',
      data: {},
    });
    client.send({
      type: 'req',
      protocolVersion: 3,
      id: 'duplicate-1',
      path: '/not/exists',
      data: {},
    });
    const duplicate = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'duplicate-1',
    );
    assert.equal(duplicate.code, 201);
    await delay(150);
    assert.equal(
      client.hasFrame((frame) => frame.type === 'res' && frame.id === 'duplicate-1'),
      false,
    );
    assert.equal(client.socket.readyState, WebSocket.OPEN);
  } finally {
    client.close();
  }
});

test('auth 可在认证后再次发送刷新身份，重复失败认证以 4401 关闭', async () => {
  const client = new FrameClient(wsUrl);
  try {
    await client.open();
    const token1 = await auth.signToken('u1');
    client.send({ type: 'auth', protocolVersion: 3, token: token1 });
    const first = await client.next((frame) => frame.type === 'authOk');
    assert.equal(first.userId, 'u1');
    assert.equal(first.protocolVersion, 3);

    const token2 = await auth.signToken('u2');
    client.send({ type: 'auth', protocolVersion: 3, token: token2 });
    const second = await client.next((frame) => frame.type === 'authOk');
    assert.equal(second.userId, 'u2');
    assert.equal(second.protocolVersion, 3);

    client.send({ type: 'auth', protocolVersion: 3, token: 'bad' });
    assert.equal(await client.closed, 4401);
  } finally {
    client.close();
  }
});
