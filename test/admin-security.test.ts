import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import type pg from 'pg';
import { buildAdminApp, SESSION_COOKIE } from '../src/admin/app.js';
import type { AdminConfig } from '../src/admin/config.js';
import {
  collectConnectionLogs,
  normalizeConnectionLogs,
} from '../src/admin/connection-logs.js';
import { collectMetrics, normalizeApiMetrics } from '../src/admin/metrics.js';
import { startApiMetricsServer } from '../src/monitor/api-metrics.js';
import { requestUnixJson } from '../src/monitor/unix-client.js';
import { hashPassword, isValidPasswordHash, verifyPassword } from '../src/admin/password.js';
import { SessionStore, csrfMatches } from '../src/admin/session.js';
import {
  computeNetworkRate,
  cpuPercentBetween,
  memorySummary,
  parseCpuStat,
  parseDefaultRouteInterface,
  parseLoadavg,
  parseMeminfo,
  parseNetDev,
  parseNetworkCounters,
} from '../src/monitor/host.js';
import { safeClipUserId, voiceClipPath, voiceNameHash } from '../src/tts/cache.js';

test('密码哈希使用 scrypt 且校验不匹配时返回 false', async () => {
  const hash = await hashPassword('correct horse battery staple');
  assert.equal(isValidPasswordHash(hash), true);
  assert.equal(hash.startsWith('scrypt:16384:8:1:'), true);
  assert.equal(await verifyPassword('correct horse battery staple', hash), true);
  assert.equal(await verifyPassword('wrong password value', hash), false);
  assert.equal(await verifyPassword('anything', 'not-a-hash'), false);
  assert.equal(isValidPasswordHash('scrypt:1:1:1:abc:def'), false);
  await assert.rejects(hashPassword('too-short'), /至少 12 个字符/);
});

test('会话按空闲时间与绝对时间过期', () => {
  let now = 1_000_000;
  const store = new SessionStore(() => now);
  const created = store.create('admin');
  assert.equal(store.get(created.token)?.username, 'admin');

  now += 31 * 60 * 1000;
  assert.equal(store.get(created.token), null);

  const second = store.create('admin');
  now += 7 * 60 * 60 * 1000;
  for (let index = 0; index < 20; index += 1) {
    now += 10 * 60 * 1000;
    if (now - second.session.createdAt >= 8 * 60 * 60 * 1000) break;
    store.get(second.token);
  }
  assert.equal(store.get(second.token), null);
  assert.equal(csrfMatches('token', 'token'), true);
  assert.equal(csrfMatches('token', 'other'), false);
});

test('主机指标解析与网络速率计算', () => {
  const stat = 'cpu  100 0 50 800 50 0 0 0 0 0\ncpu0 1 2 3';
  const first = parseCpuStat(stat);
  assert.deepEqual(first, { total: 1000, idle: 850 });
  const second = parseCpuStat('cpu  200 0 100 1650 50 0 0 0 0 0');
  assert.ok(first && second);
  assert.equal(cpuPercentBetween(first, second), 15);

  const memory = parseMeminfo('MemTotal:       1000 kB\nMemAvailable:     400 kB\nSwapTotal:       200 kB\nSwapFree:        50 kB');
  assert.ok(memory);
  assert.deepEqual(memorySummary(memory), {
    totalBytes: 1000 * 1024,
    availableBytes: 400 * 1024,
    usedBytes: 600 * 1024,
    usedPercent: 60,
    swapTotalBytes: 200 * 1024,
    swapUsedBytes: 150 * 1024,
  });

  assert.deepEqual(parseLoadavg('0.50 0.40 0.30 1/100 123'), { one: 0.5, five: 0.4, fifteen: 0.3 });

  const route = [
    'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask',
    'eth0\t00000000\t0100A8C0\t0003\t0\t0\t600\t00000000',
    'eth1\t00000000\t0100A8C0\t0003\t0\t0\t100\t00000000',
  ].join('\n');
  assert.equal(parseDefaultRouteInterface(route), 'eth1');

  const netDev = [
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    ' eth0: 1000 0 0 0 0 0 0 0 2000 0 0 0 0 0 0 0',
    ' eth1: 3000 0 0 0 0 0 0 0 2500 0 0 0 0 0 0 0',
  ].join('\n');
  assert.equal(parseNetDev(netDev).get('eth0')?.txBytes, 2000);

  const previousCounters = parseNetworkCounters(netDev, route);
  assert.deepEqual(previousCounters, { interfaceName: 'eth1', rxBytes: 3000, txBytes: 2500 });
  const rate = computeNetworkRate(
    { counters: previousCounters, monotonicMs: 1000 },
    { counters: { interfaceName: 'eth1', rxBytes: 5000, txBytes: 3000 }, monotonicMs: 3000 },
  );
  assert.deepEqual(rate, {
    interfaceName: 'eth1',
    rxBytesPerSec: 1000,
    txBytesPerSec: 250,
    rxBytesTotal: 5000,
    txBytesTotal: 3000,
  });
  const reset = computeNetworkRate(
    { counters: { interfaceName: 'eth1', rxBytes: 5000, txBytes: 3000 }, monotonicMs: 3000 },
    { counters: { interfaceName: 'eth1', rxBytes: 10, txBytes: 20 }, monotonicMs: 5000 },
  );
  assert.equal(reset.rxBytesPerSec, null);
  assert.equal(reset.txBytesPerSec, null);
});

test('语音缓存路径与哈希约束', () => {
  assert.equal(safeClipUserId('abc_123-Z'), 'abc_123-Z');
  assert.throws(() => safeClipUserId('../abc'));
  assert.throws(() => safeClipUserId(''));
  assert.equal(
    resolve(voiceClipPath('/data/static', 'abc', 'putonghua', 'female', 'give')),
    resolve('/data/static/voice/female/putonghua/give/abc.mp3'),
  );
  assert.notEqual(
    voiceNameHash('v1', 'putonghua', 'female', '张三'),
    voiceNameHash('v2', 'putonghua', 'female', '张三'),
  );
  assert.notEqual(
    voiceNameHash('v1', 'putonghua', 'female', '张三'),
    voiceNameHash('v1', 'cantonese', 'female', '张三'),
  );
});

test('管理台前端不硬编码已删除的用户字段与旧表名', () => {
  const html = readFileSync(resolve('admin/index.html'), 'utf8');
  const script = readFileSync(resolve('admin/admin.js'), 'utf8');
  const forbidden =
    /\b(?:province|city)\b|live_games|live_records|live_members|live_events|history_games|history_members|history_records|history_visibility|history_feed_events|history_stream_state|is_disable_recover/;
  for (const content of [html, script]) {
    assert.doesNotMatch(content, forbidden);
  }
  for (const endpoint of [
    '/admin/api/overview',
    '/admin/api/sessions',
    '/admin/api/users',
    '/admin/api/data-flow',
  ]) {
    assert.ok(script.includes(endpoint), `管理台前端未调用 ${endpoint}`);
  }
  assert.match(html, /对局与账本/);
  assert.match(html, /数据流/);
  assert.match(html, /id="db-filter-value"/);
  assert.match(html, /<th>地址族<\/th>/);
  assert.doesNotMatch(
    html,
    /id="(?:filter-column|filter-op|sort-column|sort-direction|filter-chips)"/,
  );
});

test('只读 Unix Socket 只提供聚合指标并可正常关闭清理', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'msch-admin-'));
  const socketPath = join(directory, 'metrics.sock');
  try {
    const server = await startApiMetricsServer({
      socketPath,
      getSnapshot: async () => ({
        capturedAt: '2026-12-18T00:00:00.000Z',
        api: {
          tcpConnections: 3,
          tcpSockets: 2,
          tcpUsers: 1,
          tcpAuthenticatedSockets: 1,
          tcpAnonymousSockets: 1,
          tcpTraffic: {
            current: { rxBytes: 10, txBytes: 20, totalBytes: 30 },
            total: { rxBytes: 100, txBytes: 200, totalBytes: 300 },
          },
          onlineUsers: [
            {
              userId: 'u1',
              connections: 1,
              connectedAt: '2026-12-18T00:00:00.000Z',
              rxBytes: 10,
              txBytes: 20,
              totalBytes: 30,
            },
          ],
          pool: { total: 4, idle: 3, waiting: 0 },
          uptimeSeconds: 120,
          rssBytes: 1024,
        },
      }),
    });
    assert.equal(existsSync(socketPath), true);
    const snapshot = await requestUnixJson(socketPath, '/snapshot', 1000);
    assert.deepEqual(snapshot, {
      capturedAt: '2026-12-18T00:00:00.000Z',
      api: {
        tcpConnections: 3,
        tcpSockets: 2,
        tcpUsers: 1,
        tcpAuthenticatedSockets: 1,
        tcpAnonymousSockets: 1,
        tcpTraffic: {
          current: { rxBytes: 10, txBytes: 20, totalBytes: 30 },
          total: { rxBytes: 100, txBytes: 200, totalBytes: 300 },
        },
        onlineUsers: [
          {
            userId: 'u1',
            connections: 1,
            connectedAt: '2026-12-18T00:00:00.000Z',
            rxBytes: 10,
            txBytes: 20,
            totalBytes: 30,
          },
        ],
        pool: { total: 4, idle: 3, waiting: 0 },
        uptimeSeconds: 120,
        rssBytes: 1024,
      },
    });
    await assert.rejects(requestUnixJson(socketPath, '/other', 1000));
    await server.close();
    assert.equal(existsSync(socketPath), false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('管理台归一化在线用户与业务流量并解析昵称', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'msch-admin-'));
  const socketPath = join(directory, 'metrics.sock');
  const server = await startApiMetricsServer({
    socketPath,
    getSnapshot: async () => ({
      capturedAt: '2026-12-18T00:00:00.000Z',
      api: {
        tcpConnections: 7,
        tcpSockets: 3,
        tcpUsers: 2,
        tcpAuthenticatedSockets: 2,
        tcpAnonymousSockets: 1,
        tcpTraffic: {
          current: { rxBytes: 10, txBytes: 20, totalBytes: 30 },
          total: { rxBytes: 100, txBytes: 200, totalBytes: 300 },
        },
        onlineUsers: [
          {
            userId: 'u1',
            connections: 2,
            connectedAt: '2026-12-18T00:00:00.000Z',
            rxBytes: 4,
            txBytes: 6,
            totalBytes: 10,
          },
          {
            userId: 'u2',
            connections: 1,
            connectedAt: '2026-12-18T00:00:01.000Z',
            rxBytes: 1,
            txBytes: 2,
            totalBytes: 3,
          },
        ],
        pool: { total: 2, idle: 1, waiting: 0 },
        uptimeSeconds: 10,
        rssBytes: 1000,
      },
    }),
  });
  try {
    const config: AdminConfig = {
      enabled: true,
      host: '127.0.0.1',
      port: 3200,
      databaseUrl: 'postgresql://unused:unused@127.0.0.1:1/unused',
      username: 'admin',
      passwordHash: 'unused',
      dbWrites: false,
      staticDir: resolve('data/static-unused'),
      assetsDir: resolve('admin'),
      apiMetricsSocket: socketPath,
      sysmonSocket: join(tmpdir(), 'msch-missing-sysmon.sock'),
      voiceVersion: 'edge-1',
    };
    const queries: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        queries.push([sql, params]);
        return { rows: [{ id: 'u1', nickname: '张三' }] };
      },
      connect: async () => {
        throw new Error('database unavailable');
      },
    } as unknown as pg.Pool;
    const metrics = await collectMetrics(config, pool);
    assert.equal(metrics.api.available, true);
    assert.deepEqual(metrics.api.tcpTraffic, {
      current: { rxBytes: 10, txBytes: 20, totalBytes: 30 },
      total: { rxBytes: 100, txBytes: 200, totalBytes: 300 },
    });
    assert.equal(metrics.api.tcpAuthenticatedSockets, 2);
    assert.equal(metrics.api.tcpAnonymousSockets, 1);
    assert.equal(metrics.api.onlineUsers.length, 2);
    assert.equal(metrics.api.onlineUsers[0]?.nickname, '张三');
    assert.equal(metrics.api.onlineUsers[1]?.nickname, null);
    assert.equal(queries.length, 1);
    assert.deepEqual(queries[0]?.[1], [['u1', 'u2']]);
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('管理台归一化连接日志并过滤非法条目', () => {
  const normalized = normalizeConnectionLogs({
    capturedAt: '2026-12-18T00:00:00.000Z',
    capacity: 500,
    totalRecorded: 6,
    entries: [
      {
        id: 2,
        occurredAt: '2026-12-18T00:00:01.000Z',
        connectionId: 1,
        category: 'auth',
        event: 'auth',
        outcome: 'rejected',
        userId: null,
        ip: '203.0.113.7',
        path: null,
        code: 4401,
        message: '登录凭证无效或已过期',
      },
      {
        id: 1,
        occurredAt: 'bad-date',
        connectionId: 1,
        category: 'auth',
        event: 'auth',
        outcome: 'success',
        userId: 'u1',
        path: null,
        code: null,
        message: '身份认证成功',
      },
      {
        id: 3,
        occurredAt: '2026-12-18T00:00:02.000Z',
        connectionId: 1,
        category: 'unknown',
        event: 'auth',
        outcome: 'success',
        userId: null,
        path: null,
        code: null,
        message: 'x',
      },
      {
        id: 4,
        occurredAt: '2026-12-18T00:00:03.000Z',
        connectionId: 1,
        category: 'request',
        event: 'bad\nevent',
        outcome: 'rejected',
        userId: null,
        path: '/x',
        code: 201,
        message: 'x',
      },
      {
        id: 5,
        occurredAt: '2026-12-18T00:00:04.000Z',
        connectionId: 1,
        category: 'request',
        event: 'request',
        outcome: 'rejected',
        userId: 'u1',
        ip: '::ffff:192.0.2.1',
        path: '/live/getRooms',
        code: 202,
        message: '登录已失效，请重新登录',
      },
      {
        id: 6,
        occurredAt: '2026-12-18T00:00:05.000Z',
        connectionId: 1,
        category: 'request',
        event: 'request',
        outcome: 'rejected',
        userId: 'u1',
        ip: 'not-an-ip',
        path: '/live/getRooms',
        code: 202,
        message: '登录已失效，请重新登录',
      },
    ],
  });
  assert.equal(normalized.available, true);
  assert.equal(normalized.capturedAt, '2026-12-18T00:00:00.000Z');
  assert.equal(normalized.capacity, 500);
  assert.equal(normalized.totalRecorded, 6);
  assert.deepEqual(
    normalized.entries.map((entry) => entry.id),
    [2, 5],
  );
  assert.equal(normalized.entries[0]?.nickname, null);
  assert.equal(normalized.entries[0]?.ip, '203.0.113.7');
  assert.equal(normalized.entries[0]?.ipVersion, 4);
  assert.equal(normalized.entries[1]?.ip, '192.0.2.1');
  assert.equal(normalized.entries[1]?.ipVersion, 4);

  const invalid = normalizeConnectionLogs({ entries: 'not-an-array' });
  assert.equal(invalid.available, false);
  assert.equal(invalid.reason, 'api_logs_invalid');
  assert.deepEqual(invalid.entries, []);
});

test('管理台从 API Socket 读取连接日志并解析昵称', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'msch-admin-'));
  const socketPath = join(directory, 'metrics.sock');
  let requestedLimit = 0;
  const server = await startApiMetricsServer({
    socketPath,
    getSnapshot: async () => ({
      capturedAt: '2026-12-18T00:00:00.000Z',
      api: {
        tcpConnections: 0,
        tcpSockets: 0,
        tcpUsers: 0,
        tcpAuthenticatedSockets: 0,
        tcpAnonymousSockets: 0,
        tcpTraffic: {
          current: { rxBytes: 0, txBytes: 0, totalBytes: 0 },
          total: { rxBytes: 0, txBytes: 0, totalBytes: 0 },
        },
        onlineUsers: [],
        pool: { total: 0, idle: 0, waiting: 0 },
        uptimeSeconds: 0,
        rssBytes: 0,
      },
    }),
    getConnectionLogs: (limit) => {
      requestedLimit = limit;
      return {
        capturedAt: '2026-12-18T00:00:00.000Z',
        capacity: 500,
        totalRecorded: 1,
        entries: [
          {
            id: 1,
            occurredAt: '2026-12-18T00:00:00.000Z',
            connectionId: 1,
            category: 'request',
            event: 'request',
            outcome: 'rejected',
            userId: 'u1',
            ip: '198.51.100.9',
            ipVersion: 4,
            path: '/live/getRooms',
            code: 202,
            message: '登录已失效，请重新登录',
          },
        ],
      };
    },
  });
  try {
    const config: AdminConfig = {
      enabled: true,
      host: '127.0.0.1',
      port: 3200,
      databaseUrl: 'postgresql://unused:unused@127.0.0.1:1/unused',
      username: 'admin',
      passwordHash: 'unused',
      dbWrites: false,
      staticDir: resolve('data/static-unused'),
      assetsDir: resolve('admin'),
      apiMetricsSocket: socketPath,
      sysmonSocket: join(tmpdir(), 'msch-missing-sysmon.sock'),
      voiceVersion: 'edge-1',
    };
    const queries: unknown[][] = [];
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        queries.push([sql, params]);
        return { rows: [{ id: 'u1', nickname: '阿茶' }] };
      },
    } as unknown as pg.Pool;
    const result = await collectConnectionLogs(config, pool, 25);
    assert.equal(requestedLimit, 25);
    assert.equal(result.available, true);
    assert.equal(result.entries[0]?.nickname, '阿茶');
    assert.equal(result.entries[0]?.userId, 'u1');
    assert.equal(result.entries[0]?.path, '/live/getRooms');
    assert.equal(result.entries[0]?.ip, '198.51.100.9');
    assert.equal(queries.length, 1);
    assert.deepEqual(queries[0]?.[1], [['u1']]);

    await assert.rejects(requestUnixJson(socketPath, '/logs?limit=0', 1000));
    await assert.rejects(requestUnixJson(socketPath, '/logs?limit=501', 1000));
  } finally {
    await server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('采集器不可用或数据库连接失败时指标分区降级而不使接口失败', async () => {
  const config: AdminConfig = {
    enabled: true,
    host: '127.0.0.1',
    port: 3200,
    databaseUrl: 'postgresql://unused:unused@127.0.0.1:1/unused',
    username: 'admin',
    passwordHash: 'unused',
    dbWrites: false,
    staticDir: resolve('data/static-unused'),
    assetsDir: resolve('admin'),
    apiMetricsSocket: join(tmpdir(), 'msch-missing-api.sock'),
    sysmonSocket: join(tmpdir(), 'msch-missing-sysmon.sock'),
    voiceVersion: 'edge-1',
  };
  const pool = {
    connect: async () => {
      throw new Error('database unavailable');
    },
  } as unknown as pg.Pool;
  const metrics = await collectMetrics(config, pool);
  assert.equal(metrics.host.available, false);
  assert.equal(metrics.host.reason, 'collector_unavailable');
  assert.equal(metrics.api.available, false);
  assert.equal(metrics.postgres.available, false);
  assert.equal(metrics.postgres.database, null);
});

test('管理台指标归一化在线用户、当前流量与累计流量', () => {
  const normalized = normalizeApiMetrics({
    api: {
      tcpConnections: 7,
      tcpSockets: 3,
      tcpUsers: 2,
      tcpAuthenticatedSockets: 2,
      tcpAnonymousSockets: 1,
      tcpTraffic: {
        current: { rxBytes: 10, txBytes: 20, totalBytes: 999 },
        total: { rxBytes: 100, txBytes: 200, totalBytes: 999 },
      },
      onlineUsers: [
        {
          userId: 'u1',
          connections: 2,
          connectedAt: '2026-12-18T00:00:00.000Z',
          rxBytes: 4,
          txBytes: 6,
          totalBytes: 999,
        },
        {
          userId: '',
          connections: 1,
          connectedAt: '2026-12-18T00:00:01.000Z',
          rxBytes: 1,
          txBytes: 2,
        },
        {
          userId: 'u2',
          connections: 1,
          connectedAt: 'not-a-date',
          rxBytes: 1,
          txBytes: 2,
        },
      ],
      pool: { total: 2, idle: 1, waiting: 0 },
      uptimeSeconds: 10,
      rssBytes: 1000,
    },
  });
  assert.equal(normalized.available, true);
  assert.deepEqual(normalized.tcpTraffic, {
    current: { rxBytes: 10, txBytes: 20, totalBytes: 30 },
    total: { rxBytes: 100, txBytes: 200, totalBytes: 300 },
  });
  assert.equal(normalized.onlineUsers.length, 1);
  assert.deepEqual(normalized.onlineUsers[0], {
    userId: 'u1',
    nickname: null,
    connections: 2,
    connectedAt: '2026-12-18T00:00:00.000Z',
    rxBytes: 4,
    txBytes: 6,
    totalBytes: 10,
  });
});

test('管理接口拒绝跨站来源、缺少 CSRF 的修改和无会话访问', async () => {
  const passwordHash = await hashPassword('correct horse battery staple');
  const config: AdminConfig = {
    enabled: true,
    host: '127.0.0.1',
    port: 3200,
    databaseUrl: 'postgresql://unused:unused@127.0.0.1:1/unused',
    username: 'admin',
    passwordHash,
    dbWrites: false,
    staticDir: resolve('data/static-unused'),
    assetsDir: resolve('admin'),
    apiMetricsSocket: '/nonexistent/api.sock',
    sysmonSocket: '/nonexistent/sysmon.sock',
    voiceVersion: 'edge-1',
  };
  const pool = {
    query: () => {
      throw new Error('database must not be called in these checks');
    },
  } as unknown as pg.Pool;
  const app = buildAdminApp({ config, pool, logger: false });
  await app.ready();
  try {
    const origin = 'http://127.0.0.1:9443';
    const host = { host: '127.0.0.1:9443', origin };
    const noOrigin = await app.inject({
      method: 'POST',
      url: '/admin/api/login',
      headers: { host: '127.0.0.1:9443' },
      payload: { username: 'admin', password: 'correct horse battery staple' },
    });
    assert.equal(noOrigin.statusCode, 403);
    assert.equal(noOrigin.json().error.code, 'ORIGIN_REJECTED');

    const login = await app.inject({
      method: 'POST',
      url: '/admin/api/login',
      headers: host,
      payload: { username: 'admin', password: 'correct horse battery staple' },
    });
    assert.equal(login.statusCode, 200);
    const setCookie = login.headers['set-cookie'];
    assert.equal(typeof setCookie, 'string');
    assert.match(String(setCookie), /HttpOnly/);
    assert.doesNotMatch(String(setCookie), /(?:^|;\s*)Secure(?:;|$)/i);
    assert.match(String(setCookie), /SameSite=Strict/);
    const cookie = String(setCookie).split(';')[0] ?? '';
    assert.equal(cookie.startsWith(`${SESSION_COOKIE}=`), true);
    const csrfToken = login.json().csrfToken as string;
    assert.ok(csrfToken.length > 20);

    const unauthorized = await app.inject({
      method: 'GET',
      url: '/admin/api/metrics',
      headers: { host: '127.0.0.1:9443' },
    });
    assert.equal(unauthorized.statusCode, 401);

    const unauthorizedLogs = await app.inject({
      method: 'GET',
      url: '/admin/api/connection-logs',
      headers: { host: '127.0.0.1:9443' },
    });
    assert.equal(unauthorizedLogs.statusCode, 401);

    for (const url of [
      '/admin/api/overview',
      '/admin/api/sessions',
      '/admin/api/sessions/abc',
      '/admin/api/users',
      '/admin/api/users/u1',
      '/admin/api/data-flow',
    ]) {
      const guarded = await app.inject({
        method: 'GET',
        url,
        headers: { host: '127.0.0.1:9443' },
      });
      assert.equal(guarded.statusCode, 401, url);
    }

    const httpsLogin = await app.inject({
      method: 'POST',
      url: '/admin/api/login',
      headers: {
        host: 'anglaoworkshop.xyz:35338',
        origin: 'https://anglaoworkshop.xyz:35338',
        'x-forwarded-proto': 'https',
      },
      payload: { username: 'admin', password: 'correct horse battery staple' },
    });
    assert.equal(httpsLogin.statusCode, 200);
    const httpsCookie = httpsLogin.headers['set-cookie'];
    assert.equal(typeof httpsCookie, 'string');
    assert.match(String(httpsCookie), /(?:^|;\s*)Secure(?:;|$)/i);

    const session = await app.inject({
      method: 'GET',
      url: '/admin/api/session',
      headers: { host: '127.0.0.1:9443', cookie },
    });
    assert.equal(session.statusCode, 200);
    assert.equal(session.json().username, 'admin');

    const unavailableLogs = await app.inject({
      method: 'GET',
      url: '/admin/api/connection-logs?limit=50',
      headers: { host: '127.0.0.1:9443', cookie },
    });
    assert.equal(unavailableLogs.statusCode, 200);
    assert.equal(unavailableLogs.json().available, false);
    assert.deepEqual(unavailableLogs.json().entries, []);

    const noCsrf = await app.inject({
      method: 'POST',
      url: '/admin/api/tables/users/update',
      headers: { ...host, cookie },
      payload: { pk: { id: 'u1' }, version: '1', changes: { nickname: '测试' } },
    });
    assert.equal(noCsrf.statusCode, 403);
    assert.equal(noCsrf.json().error.code, 'CSRF_FAILED');

    const disabled = await app.inject({
      method: 'POST',
      url: '/admin/api/tables/users/update',
      headers: { ...host, cookie, 'x-admin-csrf': csrfToken },
      payload: { pk: { id: 'u1' }, version: '1', changes: { nickname: '测试' } },
    });
    assert.equal(disabled.statusCode, 403);
    assert.equal(disabled.json().error.code, 'DB_WRITES_DISABLED');

    const page = await app.inject({ method: 'GET', url: '/admin/', headers: { host: '127.0.0.1:9443' } });
    assert.equal(page.statusCode, 200);
    assert.match(String(page.body), /<th>IP<\/th>/);
    assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'none'/);
    assert.match(String(page.headers['content-security-policy']), /script-src 'self'/);
    const script = await app.inject({
      method: 'GET',
      url: '/admin/admin.js',
      headers: { host: '127.0.0.1:9443' },
    });
    assert.equal(script.statusCode, 200);
    assert.match(String(script.headers['content-type']), /javascript/);
  } finally {
    await app.close();
  }
});
