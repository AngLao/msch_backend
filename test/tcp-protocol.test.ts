import assert from 'node:assert/strict';
import net from 'node:net';
import { after, before, test } from 'node:test';
import { createIngressServer } from '../src/ingress.js';
import { TcpFrameClient } from './tcp-client.js';

type AuthModule = typeof import('../src/auth.js');
type RealtimeModule = typeof import('../src/realtime/tcp.js');
type RealtimeServer = ReturnType<RealtimeModule['createRealtimeServer']>;

let realtime: RealtimeServer;
let auth: AuthModule;
let host: string;
let port: number;

async function expectCloseFrame(client: TcpFrameClient, code: number): Promise<void> {
  const frame = await client.next((item) => item.type === 'close');
  assert.equal(frame.protocolVersion, 5);
  assert.equal(frame.code, code);
  assert.equal(typeof frame.serverTime, 'string');
  await client.waitForClose();
}

before(async () => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'tcp-protocol-test-secret-that-is-long-enough';
  process.env.DATABASE_URL = 'postgresql://unused:unused@127.0.0.1:1/unused';
  process.env.WX_MOCK = '1';
  process.env.TTS_ENABLED = '0';
  auth = await import('../src/auth.js');
  const realtimeModule = await import('../src/realtime/tcp.js');
  realtime = realtimeModule.createRealtimeServer();
  const address = await realtime.listen(0);
  assert.equal(address.family, 'IPv6');
  assert.equal(address.address, '::');
  host = '::1';
  port = address.port;
});

after(async () => {
  await realtime.close();
});

test('协议版本不匹配（旧版本 4）以 close 帧 4402 断开，无效 token 以 close 帧 4401 断开', async () => {
  const mismatch = new TcpFrameClient(host, port);
  await mismatch.open();
  mismatch.send({ type: 'auth', protocolVersion: 4, token: 'x' });
  await expectCloseFrame(mismatch, 4402);
  mismatch.close();

  const badToken = new TcpFrameClient(host, port);
  await badToken.open();
  badToken.send({ type: 'auth', protocolVersion: 5, token: 'bad' });
  await expectCloseFrame(badToken, 4401);
  badToken.close();
});

test('未认证连接保持常驻，支持分片/粘包/CRLF/空行、业务码信封与已移除公开方法', async () => {
  const client = new TcpFrameClient(host, port);
  try {
    await client.open();
    const ping = Buffer.from('{"type":"ping","protocolVersion":5}\n', 'utf8');
    client.sendRaw(ping.subarray(0, 7));
    client.sendRaw(ping.subarray(7, 19));
    client.sendRaw(ping.subarray(19));
    const pong = await client.next((frame) => frame.type === 'pong');
    assert.equal(pong.protocolVersion, 5);
    assert.equal(typeof pong.serverTime, 'string');

    client.sendRaw(
      Buffer.from(
        '\r\n{"type":"unknown","protocolVersion":5}\r\n\n' +
          '{"type":"ping","protocolVersion":5}\r\n',
        'utf8',
      ),
    );
    const pong2 = await client.next((frame) => frame.type === 'pong');
    assert.equal(pong2.protocolVersion, 5);

    client.send({
      type: 'req',
      protocolVersion: 5,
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
    assert.equal(client.socket.destroyed, false);

    client.send({
      type: 'req',
      protocolVersion: 5,
      id: 'removed-1',
      path: '/user/closeRecover',
      data: {},
    });
    const removed = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'removed-1',
    );
    // 已移除的公开方法与未知方法行为一致：业务码 201「接口不存在」，且不关闭连接。
    assert.equal(removed.code, 201);
    assert.equal(removed.msg, '接口不存在');
    assert.equal(removed.data, null);
    assert.equal(client.socket.destroyed, false);

    client.send({
      type: 'req',
      protocolVersion: 5,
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
    assert.equal(client.socket.destroyed, false);

    client.send({
      type: 'req',
      protocolVersion: 5,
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
      protocolVersion: 5,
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
      protocolVersion: 5,
      id: 'duplicate-1',
      path: '/not/exists',
      data: {},
    });
    client.send({
      type: 'req',
      protocolVersion: 5,
      id: 'duplicate-1',
      path: '/not/exists',
      data: {},
    });
    const duplicate = await client.next(
      (frame) => frame.type === 'res' && frame.id === 'duplicate-1',
    );
    assert.equal(duplicate.code, 201);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(
      client.hasFrame((frame) => frame.type === 'res' && frame.id === 'duplicate-1'),
      false,
    );
    assert.equal(client.socket.destroyed, false);
  } finally {
    client.close();
  }
});

test('auth 可在认证后再次发送刷新身份，重复失败认证以 close 帧 4401 断开', async () => {
  const client = new TcpFrameClient(host, port);
  try {
    await client.open();
    const token1 = await auth.signToken('u1');
    client.send({ type: 'auth', protocolVersion: 5, token: token1 });
    const first = await client.next((frame) => frame.type === 'authOk');
    assert.equal(first.userId, 'u1');
    assert.equal(first.protocolVersion, 5);

    const token2 = await auth.signToken('u2');
    client.send({ type: 'auth', protocolVersion: 5, token: token2 });
    const second = await client.next((frame) => frame.type === 'authOk');
    assert.equal(second.userId, 'u2');
    assert.equal(second.protocolVersion, 5);

    client.send({ type: 'auth', protocolVersion: 5, token: 'bad' });
    await expectCloseFrame(client, 4401);
  } finally {
    client.close();
  }
});

test('业务 TCP 统计当前在线用户、当前连接传输量与进程累计传输量', async () => {
  const userId = 'traffic-user-a';
  const token = await auth.signToken(userId);
  const before = realtime.trafficStats();
  const first = new TcpFrameClient(host, port);
  let second: TcpFrameClient | null = null;
  try {
    await first.open();
    first.send({ type: 'ping', protocolVersion: 5 });
    await first.next((frame) => frame.type === 'pong');
    first.send({ type: 'auth', protocolVersion: 5, token });
    await first.next((frame) => frame.type === 'authOk');

    let snapshot = realtime.trafficStats();
    assert.equal(snapshot.currentTotalBytes, snapshot.currentRxBytes + snapshot.currentTxBytes);
    assert.equal(snapshot.totalTotalBytes, snapshot.totalRxBytes + snapshot.totalTxBytes);
    assert.equal(
      snapshot.authenticatedSockets + snapshot.anonymousSockets,
      snapshot.sockets,
    );
    assert.ok(snapshot.totalRxBytes >= before.totalRxBytes);
    assert.ok(snapshot.totalTxBytes >= before.totalTxBytes);
    const single = snapshot.onlineUsers.find((user) => user.userId === userId);
    assert.ok(single);
    assert.equal(single.connections, 1);
    assert.ok(single.rxBytes > 0);
    assert.ok(single.txBytes > 0);
    assert.equal(single.totalBytes, single.rxBytes + single.txBytes);
    assert.equal(Number.isNaN(Date.parse(single.connectedAt)), false);

    second = new TcpFrameClient(host, port);
    await second.open();
    second.send({ type: 'auth', protocolVersion: 5, token });
    await second.next((frame) => frame.type === 'authOk');
    snapshot = realtime.trafficStats();
    const both = snapshot.onlineUsers.find((user) => user.userId === userId);
    assert.ok(both);
    assert.equal(both.connections, 2);
    assert.ok(both.totalBytes >= single.totalBytes);
    const cumulativeTotal = snapshot.totalTotalBytes;

    first.close();
    second.close();
    await first.waitForClose();
    await second.waitForClose();
    let after = realtime.trafficStats();
    for (
      let attempt = 0;
      attempt < 50 && after.onlineUsers.some((user) => user.userId === userId);
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      after = realtime.trafficStats();
    }
    assert.equal(
      after.onlineUsers.some((user) => user.userId === userId),
      false,
    );
    assert.ok(after.totalTotalBytes >= cumulativeTotal);
  } finally {
    first.close();
    second?.close();
  }
});

test('连接日志记录连接、认证、请求被拒与断开且不泄露 token', async () => {
  const token = await auth.signToken('log-user');
  const baseId = realtime.recentLogs(500).entries[0]?.id ?? 0;
  const client = new TcpFrameClient(host, port);
  try {
    await client.open();
    client.send({
      type: 'req',
      protocolVersion: 5,
      id: 'log-unauth',
      path: '/live/getRooms',
      data: {},
    });
    await client.next((frame) => frame.type === 'res' && frame.id === 'log-unauth');
    client.send({ type: 'auth', protocolVersion: 5, token });
    await client.next((frame) => frame.type === 'authOk');
    client.send({
      type: 'req',
      protocolVersion: 5,
      id: 'log-unknown',
      path: '/not/exists',
      data: {},
    });
    await client.next((frame) => frame.type === 'res' && frame.id === 'log-unknown');
  } finally {
    client.close();
    await client.waitForClose();
  }

  const badToken = new TcpFrameClient(host, port);
  await badToken.open();
  badToken.send({ type: 'auth', protocolVersion: 5, token: 'invalid-token-value' });
  await expectCloseFrame(badToken, 4401);
  badToken.close();

  const mismatch = new TcpFrameClient(host, port);
  await mismatch.open();
  mismatch.send({ type: 'ping', protocolVersion: 4 });
  await expectCloseFrame(mismatch, 4402);
  mismatch.close();

  let fresh = realtime.recentLogs(500).entries.filter((entry) => entry.id > baseId);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (
      fresh.some(
        (entry) =>
          entry.category === 'connection' &&
          entry.event === 'disconnect' &&
          entry.userId === 'log-user',
      )
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    fresh = realtime.recentLogs(500).entries.filter((entry) => entry.id > baseId);
  }
  const snapshot = realtime.recentLogs(500);

  const authOkEntry = fresh.find(
    (entry) =>
      entry.category === 'auth' &&
      entry.outcome === 'success' &&
      entry.userId === 'log-user',
  );
  assert.ok(authOkEntry);
  assert.equal(authOkEntry.ip, '::1');
  assert.ok(
    fresh.some(
      (entry) =>
        entry.category === 'connection' &&
        entry.event === 'connect' &&
        entry.connectionId === authOkEntry.connectionId,
    ),
  );
  assert.ok(
    fresh.some(
      (entry) =>
        entry.category === 'connection' &&
        entry.event === 'disconnect' &&
        entry.connectionId === authOkEntry.connectionId &&
        entry.userId === 'log-user',
    ),
  );
  const unauthRejected = fresh.find(
    (entry) =>
      entry.category === 'request' &&
      entry.outcome === 'rejected' &&
      entry.path === '/live/getRooms' &&
      entry.code === 202,
  );
  assert.ok(unauthRejected);
  assert.equal(unauthRejected.userId, null);
  assert.equal(unauthRejected.ip, '::1');
  const unknownPath = fresh.find(
    (entry) =>
      entry.category === 'request' &&
      entry.outcome === 'rejected' &&
      entry.path === '/not/exists' &&
      entry.code === 201 &&
      entry.userId === 'log-user',
  );
  assert.ok(unknownPath);
  assert.equal(unknownPath.message, '接口不存在');
  assert.equal(unknownPath.ip, '::1');
  assert.ok(fresh.every((entry) => entry.ip === '::1'));
  assert.ok(
    fresh.some(
      (entry) =>
        entry.category === 'auth' &&
        entry.outcome === 'rejected' &&
        entry.code === 4401,
    ),
  );
  assert.ok(
    fresh.some(
      (entry) =>
        entry.category === 'protocol' &&
        entry.outcome === 'rejected' &&
        entry.code === 4402,
    ),
  );
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes(token), false);
  assert.equal(serialized.includes('invalid-token-value'), false);
});

test('公网入口原始 TCP 直接交给业务服务并保留真实客户端 IP', async () => {
  const ingress = createIngressServer({
    tlsHost: '::1',
    tlsPort: 1,
    handleRaw: (client) => realtime.acceptConnection(client),
    holdMs: 50,
  });
  const address = await ingress.listen(0);
  const baseId = realtime.recentLogs(500).entries[0]?.id ?? 0;
  const socket = net.createConnection({ host: '127.0.0.1', port: address.port });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    socket.write('{"type":"ping","protocolVersion":5}\n');
    const reply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for pong')), 3000);
      let buffered = '';
      socket.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        if (buffered.includes('\n')) {
          clearTimeout(timer);
          resolve(buffered);
        }
      });
      socket.once('error', reject);
    });
    assert.match(reply, /"type":"pong"/);

    let connectEntry: ReturnType<RealtimeServer['recentLogs']>['entries'][number] | undefined;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      connectEntry = realtime
        .recentLogs(500)
        .entries.find(
          (entry) =>
            entry.id > baseId &&
            entry.category === 'connection' &&
            entry.event === 'connect' &&
            entry.ip === '127.0.0.1',
        );
      if (connectEntry) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(connectEntry, '连接日志应记录经公网入口进入的真实客户端 IP');
  } finally {
    socket.destroy();
    await ingress.close();
  }
});

test('入口解析 PROXY protocol 后原始 TCP 记录真实客户端 IPv6 地址', async () => {
  const realIp = '2409:8a5c:7454:a630:9663:d4b3:fa53:f93a';
  const ingress = createIngressServer({
    tlsHost: '::1',
    tlsPort: 1,
    handleRaw: (client, info) =>
      realtime.acceptConnection(client, info.clientIp),
    holdMs: 50,
  });
  const address = await ingress.listen(0);
  const baseId = realtime.recentLogs(500).entries[0]?.id ?? 0;
  const socket = net.createConnection({ host: '127.0.0.1', port: address.port });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    socket.write(
      `PROXY TCP6 ${realIp} 2409:8a5c:7454:a630::1 40000 35338\r\n` +
        '{"type":"ping","protocolVersion":5}\n',
    );
    const reply = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for pong')), 3000);
      let buffered = '';
      socket.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        if (buffered.includes('\n')) {
          clearTimeout(timer);
          resolve(buffered);
        }
      });
      socket.once('error', reject);
    });
    assert.match(reply, /"type":"pong"/);

    let connectEntry: ReturnType<RealtimeServer['recentLogs']>['entries'][number] | undefined;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      connectEntry = realtime
        .recentLogs(500)
        .entries.find(
          (entry) =>
            entry.id > baseId &&
            entry.category === 'connection' &&
            entry.event === 'connect' &&
            entry.ip === realIp &&
            entry.ipVersion === 6,
        );
      if (connectEntry) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(connectEntry, '连接日志应记录 PROXY protocol 传入的真实客户端 IPv6 地址');
  } finally {
    socket.destroy();
    await ingress.close();
  }
});
