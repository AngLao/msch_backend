import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { createIngressServer, type IngressServer } from '../src/ingress.js';

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port: 0, host: '::', ipv6Only: false }, () => {
      const address = server.address();
      if (typeof address === 'object' && address !== null) resolve(address.port);
      else reject(new Error('server address unavailable'));
    });
  });
}

function connect(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '::1', port });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function readAtLeast(socket: net.Socket, expected: Buffer, timeoutMs = 2000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => {
      socket.off('data', onData);
      reject(new Error('timed out reading ingress data'));
    }, timeoutMs);
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      total += chunk.length;
      const all = Buffer.concat(chunks, total);
      if (all.includes(expected)) {
        clearTimeout(timer);
        socket.off('data', onData);
        resolve(all);
      }
    };
    socket.on('data', onData);
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('公网入口使用 IPv6 套接字并按首字节区分 TLS 与原始 TCP', async () => {
  let rawConnections = 0;
  let tlsConnections = 0;
  const tlsBytes: Buffer[] = [];
  const rawServer = net.createServer((socket) => {
    rawConnections += 1;
    socket.write(Buffer.from('raw-ready\n'));
    socket.on('data', (chunk) => socket.write(chunk));
  });
  const tlsServer = net.createServer((socket) => {
    tlsConnections += 1;
    socket.write(Buffer.from('tls-ready\n'));
    socket.on('data', (chunk: Buffer) => tlsBytes.push(chunk));
  });
  const rawPort = await listen(rawServer);
  const tlsPort = await listen(tlsServer);
  const ingress: IngressServer = createIngressServer({
    tlsHost: '::1',
    tlsPort,
    rawHost: '::1',
    rawPort,
    holdMs: 50,
  });
  const ingressAddress = await ingress.listen(0);
  assert.equal(ingressAddress.family, 'IPv6');
  assert.equal(ingress.address()?.address, '::');

  const sockets: net.Socket[] = [];
  try {
    const idle = await connect(ingressAddress.port);
    sockets.push(idle);
    assert.match((await readAtLeast(idle, Buffer.from('raw-ready\n'))).toString('utf8'), /raw-ready/);
    assert.equal(rawConnections, 1);

    const plain = await connect(ingressAddress.port);
    sockets.push(plain);
    plain.write(Buffer.from('hello\n'));
    const plainReply = await readAtLeast(plain, Buffer.from('hello\n'));
    assert.match(plainReply.toString('utf8'), /raw-ready/);
    assert.equal(tlsConnections, 0);

    const tls = await connect(ingressAddress.port);
    sockets.push(tls);
    tls.write(Buffer.from([0x16, 0x03, 0x03, 0x00, 0x01]));
    const tlsReply = await readAtLeast(tls, Buffer.from('tls-ready\n'));
    assert.match(tlsReply.toString('utf8'), /tls-ready/);
    assert.equal(tlsConnections, 1);
    await waitFor(() => Buffer.concat(tlsBytes).length > 0);
    const tlsData = Buffer.concat(tlsBytes);
    const headerEnd = tlsData.indexOf('\r\n');
    assert.ok(headerEnd > 0, 'TLS 上游应先收到 PROXY protocol 头');
    assert.match(
      tlsData.subarray(0, headerEnd).toString('latin1'),
      /^PROXY TCP6 ::1 ::1 \d+ \d+$/,
    );
    assert.deepEqual(
      [...tlsData.subarray(headerEnd + 2)],
      [0x16, 0x03, 0x03, 0x00, 0x01],
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    await ingress.close();
    await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    await new Promise<void>((resolve) => tlsServer.close(() => resolve()));
  }
});

test('公网入口可将原始 TCP 直接交给进程内处理器并保留缓冲数据', async () => {
  const received: Buffer[] = [];
  let remoteAddress = '';
  const ingress: IngressServer = createIngressServer({
    tlsHost: '::1',
    tlsPort: 1,
    handleRaw: (client) => {
      remoteAddress = client.remoteAddress ?? '';
      client.on('data', (chunk: Buffer) => {
        received.push(chunk);
        client.write(chunk);
      });
    },
    holdMs: 50,
  });
  const ingressAddress = await ingress.listen(0);
  const socket = net.createConnection({ host: '127.0.0.1', port: ingressAddress.port });
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    socket.write('hello-raw\n');
    const echoed = await readAtLeast(socket, Buffer.from('hello-raw\n'));
    assert.match(echoed.toString('utf8'), /hello-raw/);
    assert.deepEqual(
      received.map((chunk) => chunk.toString('utf8')),
      ['hello-raw\n'],
    );
    assert.match(remoteAddress, /127\.0\.0\.1$/);
    assert.equal(
      ingress.connectionCount(),
      0,
      '直接交给业务服务后的原始连接不计入入口自身连接数',
    );
  } finally {
    socket.destroy();
    await ingress.close();
  }
});
