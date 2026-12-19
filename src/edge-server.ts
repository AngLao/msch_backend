import net, { type AddressInfo } from 'node:net';
import { endpointFromAddress, formatProxyProtocolHeader } from './realtime/proxy-protocol.js';

export interface ProxyGatewayOptions {
  listenPort: number;
  listenHost?: string;
  upstreamHost: string;
  upstreamPort: number;
}

export interface ProxyGateway {
  listen(): Promise<AddressInfo>;
  address(): AddressInfo | null;
  close(): Promise<void>;
}

/**
 * 宿主机网络命名空间中的轻量 TCP 入口：直接接受公网 IPv4/IPv6 连接，
 * 在连接前写入 PROXY protocol v1 头（携带真实源/目标地址），再转发到
 * 只绑定宿主机回环地址的 api 入口。容器内部仍使用 Docker 默认 IPv4 网络。
 */
export function createProxyGateway(options: ProxyGatewayOptions): ProxyGateway {
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ allowHalfOpen: false }, (client) => {
    sockets.add(client);
    client.setNoDelay(true);
    const pending: Buffer[] = [];
    const upstream = net.connect({
      host: options.upstreamHost,
      port: options.upstreamPort,
    });
    const onData = (chunk: Buffer): void => {
      pending.push(chunk);
    };
    client.on('data', onData);
    const cleanup = (): void => {
      sockets.delete(client);
    };
    upstream.once('connect', () => {
      client.off('data', onData);
      upstream.setNoDelay(true);
      upstream.write(
        formatProxyProtocolHeader(
          endpointFromAddress(client.remoteAddress, client.remotePort),
          endpointFromAddress(client.localAddress, client.localPort),
        ),
      );
      for (const chunk of pending.splice(0)) upstream.write(chunk);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('error', () => {
      cleanup();
      client.destroy();
    });
    client.on('error', () => {
      cleanup();
      upstream.destroy();
    });
    client.on('close', () => {
      cleanup();
      upstream.destroy();
    });
    upstream.on('close', () => {
      cleanup();
      client.destroy();
    });
  });

  return {
    listen: () =>
      new Promise<AddressInfo>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address();
          if (typeof address === 'object' && address !== null) resolve(address);
          else reject(new Error('edge server address unavailable'));
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({
          port: options.listenPort,
          host: options.listenHost ?? '::',
          ipv6Only: false,
        });
      }),
    address: () => {
      const address = server.address();
      return typeof address === 'object' && address !== null ? address : null;
    },
    close: async () => {
      if (server.listening) {
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        for (const socket of sockets) socket.destroy();
        await closed;
      } else {
        for (const socket of sockets) socket.destroy();
      }
    },
  };
}
