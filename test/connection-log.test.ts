import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ConnectionLog,
  clientIpVersion,
  isTrustedProxyIp,
  normalizeClientIp,
  resolveClientIp,
} from '../src/realtime/connection-log.js';

test('连接日志保留最近容量并按新到旧返回快照副本', () => {
  let now = Date.parse('2026-12-18T00:00:00.000Z');
  const log = new ConnectionLog({ capacity: 3, now: () => now });
  for (let index = 1; index <= 5; index += 1) {
    now += 1000;
    log.append({
      connectionId: index,
      category: 'connection',
      event: 'connect',
      outcome: 'info',
      message: `entry-${index}`,
    });
  }
  const snapshot = log.snapshot(10);
  assert.equal(snapshot.capacity, 3);
  assert.equal(snapshot.totalRecorded, 5);
  assert.deepEqual(
    snapshot.entries.map((entry) => entry.id),
    [5, 4, 3],
  );
  assert.deepEqual(
    snapshot.entries.map((entry) => entry.message),
    ['entry-5', 'entry-4', 'entry-3'],
  );
  assert.equal(snapshot.entries[0]?.occurredAt, '2026-12-18T00:00:05.000Z');
  assert.equal(snapshot.capturedAt, '2026-12-18T00:00:05.000Z');
  assert.deepEqual(
    log.snapshot(2).entries.map((entry) => entry.id),
    [5, 4],
  );
  assert.deepEqual(
    log.snapshot(0).entries.map((entry) => entry.id),
    [5, 4, 3],
  );
  const first = snapshot.entries[0];
  assert.ok(first);
  first.message = 'mutated';
  assert.equal(log.snapshot(1).entries[0]?.message, 'entry-5');
});

test('连接日志清理控制字符并截断超长路径、消息与事件名', () => {
  const log = new ConnectionLog({ capacity: 10 });
  const longPath = `/${'a'.repeat(300)}`;
  const entry = log.append({
    connectionId: 7,
    category: 'request',
    event: 'request\nbad',
    outcome: 'rejected',
    userId: ' u1 ',
    path: `${longPath}\r\n`,
    code: 201,
    message: `错误\n${'长'.repeat(300)}`,
  });
  assert.equal(entry.event, 'request bad');
  assert.equal(entry.path?.length, 200);
  assert.equal(entry.message.includes('\n'), false);
  assert.equal(entry.message.length, 240);
  assert.equal(entry.message.startsWith('错误 长'), true);
  assert.equal(entry.userId, 'u1');
  assert.equal(entry.code, 201);
  assert.equal(entry.ip, null);
  assert.equal(entry.ipVersion, null);

  const empty = log.append({
    connectionId: 8,
    category: 'auth',
    event: 'auth',
    outcome: 'rejected',
    userId: '   ',
    path: '',
    code: 123.5,
    message: 'ok',
  });
  assert.equal(empty.userId, null);
  assert.equal(empty.path, null);
  assert.equal(empty.code, null);
  assert.equal(empty.ip, null);
  assert.equal(empty.ipVersion, null);
});

test('连接日志校验并规范化客户端 IP', () => {
  assert.equal(normalizeClientIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeClientIp('203.0.113.7'), '203.0.113.7');
  assert.equal(normalizeClientIp(' 2001:db8::1 '), '2001:db8::1');
  assert.equal(normalizeClientIp('bad-ip'), null);
  assert.equal(normalizeClientIp(''), null);
  assert.equal(normalizeClientIp(null), null);
  assert.equal(clientIpVersion('198.51.100.8'), 4);
  assert.equal(clientIpVersion('::ffff:198.51.100.8'), 4);
  assert.equal(clientIpVersion('2001:db8::1'), 6);
  assert.equal(clientIpVersion('bad-ip'), null);

  const log = new ConnectionLog({ capacity: 5 });
  const mapped = log.append({
    connectionId: 1,
    category: 'connection',
    event: 'connect',
    outcome: 'info',
    ip: '::ffff:198.51.100.8',
    message: 'TCP 连接已建立',
  });
  assert.equal(mapped.ip, '198.51.100.8');
  assert.equal(mapped.ipVersion, 4);
  const ipv6 = log.append({
    connectionId: 3,
    category: 'connection',
    event: 'connect',
    outcome: 'info',
    ip: '2409:8a5c:7454:a630:9663:d4b3:fa53:f93a',
    message: 'TCP 连接已建立',
  });
  assert.equal(ipv6.ip, '2409:8a5c:7454:a630:9663:d4b3:fa53:f93a');
  assert.equal(ipv6.ipVersion, 6);
  const invalid = log.append({
    connectionId: 2,
    category: 'connection',
    event: 'connect',
    outcome: 'info',
    ip: 'not-an-ip',
    message: 'TCP 连接已建立',
  });
  assert.equal(invalid.ip, null);
  assert.equal(invalid.ipVersion, null);
});

test('客户端 IP 仅在受信反向代理后读取 X-Forwarded-For，并从右向左取真实客户端地址', () => {
  assert.equal(isTrustedProxyIp('127.0.0.1'), true);
  assert.equal(isTrustedProxyIp('::1'), true);
  assert.equal(isTrustedProxyIp('::ffff:172.30.0.5'), true);
  assert.equal(isTrustedProxyIp('fd00:6d73:6368::2'), true);
  assert.equal(isTrustedProxyIp('203.0.113.7'), false);
  assert.equal(isTrustedProxyIp('2409:8a5c:7454:a630::1'), false);
  assert.equal(isTrustedProxyIp('bad-ip'), false);

  // 公网客户端直连时忽略客户端伪造的 X-Forwarded-For。
  assert.equal(resolveClientIp('203.0.113.7', '198.51.100.1'), '203.0.113.7');
  assert.equal(resolveClientIp('::ffff:203.0.113.7', '198.51.100.1'), '203.0.113.7');

  // 经受信代理（容器内 Caddy）时读取代理写入的真实客户端地址。
  assert.equal(
    resolveClientIp('172.30.0.4', '2409:8a5c:7454:a630:9663:d4b3:fa53:f93a'),
    '2409:8a5c:7454:a630:9663:d4b3:fa53:f93a',
  );
  assert.equal(
    resolveClientIp('::ffff:172.30.0.4', '198.51.100.9'),
    '198.51.100.9',
  );
  // 伪造链首地址时取右侧由最近代理追加的真实地址。
  assert.equal(
    resolveClientIp('127.0.0.1', '198.51.100.1, 203.0.113.8'),
    '203.0.113.8',
  );
  // 代理链中存在非法值时跳过。
  assert.equal(
    resolveClientIp('127.0.0.1', 'bad, 203.0.113.9'),
    '203.0.113.9',
  );
  assert.equal(resolveClientIp('127.0.0.1', undefined), '127.0.0.1');
  assert.equal(resolveClientIp('127.0.0.1', 'bad-ip'), '127.0.0.1');
  assert.equal(resolveClientIp('::ffff:127.0.0.1', undefined), '127.0.0.1');
});
