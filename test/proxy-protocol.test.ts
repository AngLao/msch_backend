import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  endpointFromAddress,
  formatProxyProtocolHeader,
  parseProxyProtocolV1,
} from '../src/realtime/proxy-protocol.js';

test('PROXY protocol v1 头按地址族格式化，地址非法时降级为 UNKNOWN', () => {
  const v4 = formatProxyProtocolHeader(
    endpointFromAddress('::ffff:203.0.113.7', 40000),
    endpointFromAddress('::ffff:172.30.0.2', 35338),
  );
  assert.equal(
    v4.toString('latin1'),
    'PROXY TCP4 203.0.113.7 172.30.0.2 40000 35338\r\n',
  );
  const v6 = formatProxyProtocolHeader(
    endpointFromAddress('2409:8a5c:7454:a630:9663:d4b3:fa53:f93a', 40000),
    endpointFromAddress('2409:8a5c:7454:a630::1', 35338),
  );
  assert.equal(
    v6.toString('latin1'),
    'PROXY TCP6 2409:8a5c:7454:a630:9663:d4b3:fa53:f93a 2409:8a5c:7454:a630::1 40000 35338\r\n',
  );
  assert.equal(
    formatProxyProtocolHeader(
      endpointFromAddress('2001:db8::1', 1),
      endpointFromAddress('203.0.113.7', 2),
    ).toString('latin1'),
    'PROXY UNKNOWN\r\n',
  );
  assert.equal(endpointFromAddress('bad-ip', 1), null);
  assert.equal(endpointFromAddress('203.0.113.7', 70000), null);
});

test('PROXY protocol v1 头支持分片、UNKNOWN 并拒绝非法头', () => {
  const source = '2409:8a5c:7454:a630:9663:d4b3:fa53:f93a';
  const destination = '2409:8a5c:7454:a630::1';
  const header = `PROXY TCP6 ${source} ${destination} 40000 35338\r\n`;
  const buffer = Buffer.from(header, 'latin1');
  assert.deepEqual(parseProxyProtocolV1(buffer.subarray(0, 4)), { status: 'incomplete' });
  assert.deepEqual(parseProxyProtocolV1(buffer.subarray(0, 20)), { status: 'incomplete' });
  const parsed = parseProxyProtocolV1(buffer);
  assert.equal(parsed.status, 'ok');
  if (parsed.status === 'ok') {
    assert.equal(parsed.headerLength, buffer.length);
    assert.deepEqual(parsed.source, {
      address: source,
      port: 40000,
      family: 6,
    });
    assert.deepEqual(parsed.destination, {
      address: destination,
      port: 35338,
      family: 6,
    });
  }
  assert.deepEqual(parseProxyProtocolV1(Buffer.from('{"type":"ping"}\n')), {
    status: 'none',
  });
  const unknown = parseProxyProtocolV1(Buffer.from('PROXY UNKNOWN\r\n'));
  assert.equal(unknown.status, 'ok');
  if (unknown.status === 'ok') {
    assert.equal(unknown.source, null);
    assert.equal(unknown.destination, null);
  }
  assert.deepEqual(parseProxyProtocolV1(Buffer.from('PROXY TCP4 bad 1.2.3.4 1 2\r\n')), {
    status: 'invalid',
  });
  assert.equal(
    parseProxyProtocolV1(Buffer.from('PROXY TCP4 1.2.3.4 5.6.7.8 1 2\r\n')).status,
    'ok',
  );
  assert.deepEqual(parseProxyProtocolV1(Buffer.from('PROXY TCP6 ::1 1.2.3.4 1 2\r\n')), {
    status: 'invalid',
  });
  assert.deepEqual(parseProxyProtocolV1(Buffer.from(`PROXY ${'x'.repeat(120)}`)), {
    status: 'invalid',
  });
});
