import assert from 'node:assert/strict';
import net from 'node:net';
import { test } from 'node:test';
import { createProxyGateway } from '../src/edge-server.js';

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ port: 0, host: '127.0.0.1' }, () => {
      const address = server.address();
      if (typeof address === 'object' && address !== null) resolve(address.port);
      else reject(new Error('server address unavailable'));
    });
  });
}

async function exchange(
  host: string,
  payload: string,
): Promise<{ request: string; response: string }> {
  let requestText = '';
  const upstream = net.createServer((socket) => {
    socket.on('data', (chunk: Buffer) => {
      requestText += chunk.toString('latin1');
      if (requestText.endsWith(payload)) socket.write('pong\n');
    });
  });
  const upstreamPort = await listen(upstream);
  const gateway = createProxyGateway({
    listenHost: '::',
    listenPort: 0,
    upstreamHost: '127.0.0.1',
    upstreamPort,
  });
  const gatewayAddress = await gateway.listen();
  const client = net.createConnection({ host, port: gatewayAddress.port });
  try {
    await new Promise<void>((resolve, reject) => {
      client.once('connect', () => resolve());
      client.once('error', reject);
    });
    client.write(payload);
    const response = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for pong')), 2000);
      let buffered = '';
      client.on('data', (chunk: Buffer) => {
        buffered += chunk.toString('utf8');
        if (buffered.includes('pong\n')) {
          clearTimeout(timer);
          resolve(buffered);
        }
      });
      client.once('error', reject);
    });
    return { request: requestText, response };
  } finally {
    client.destroy();
    await gateway.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
}

test('edge 入口在宿主机网络监听并把真实 IPv6 客户端地址通过 PROXY protocol 传给上游', async () => {
  const { request, response } = await exchange('::1', 'ping\n');
  assert.match(response, /pong/);
  assert.match(request, /^PROXY TCP6 ::1 ::1 \d+ \d+\r\nping\n$/);
});

test('edge 入口保留真实 IPv4 源地址并转发客户端数据', async () => {
  const { request, response } = await exchange('127.0.0.1', 'ping\n');
  assert.match(response, /pong/);
  assert.match(request, /^PROXY TCP4 127\.0\.0\.1 127\.0\.0\.1 \d+ \d+\r\nping\n$/);
});
