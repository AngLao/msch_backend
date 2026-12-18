import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConnectionLog, normalizeClientIp } from '../src/realtime/connection-log.js';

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
});

test('连接日志校验并规范化客户端 IP', () => {
  assert.equal(normalizeClientIp('::ffff:127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeClientIp('203.0.113.7'), '203.0.113.7');
  assert.equal(normalizeClientIp(' 2001:db8::1 '), '2001:db8::1');
  assert.equal(normalizeClientIp('bad-ip'), null);
  assert.equal(normalizeClientIp(''), null);
  assert.equal(normalizeClientIp(null), null);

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
  const invalid = log.append({
    connectionId: 2,
    category: 'connection',
    event: 'connect',
    outcome: 'info',
    ip: 'not-an-ip',
    message: 'TCP 连接已建立',
  });
  assert.equal(invalid.ip, null);
});
