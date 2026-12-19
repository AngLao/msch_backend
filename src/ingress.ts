import net, { type AddressInfo } from 'node:net';
import { normalizeClientIp } from './realtime/connection-log.js';
import {
  endpointFromAddress,
  formatProxyProtocolHeader,
  parseProxyProtocolV1,
  type ProxyEndpoint,
} from './realtime/proxy-protocol.js';

export interface IngressRawInfo {
  clientIp: string | null;
}

export interface IngressOptions {
  tlsHost: string;
  tlsPort: number;
  rawHost?: string;
  rawPort?: number;
  handleRaw?: (client: net.Socket, info: IngressRawInfo) => void;
  holdMs?: number;
}

export interface IngressServer {
  listen(port: number, host?: string): Promise<AddressInfo>;
  address(): AddressInfo | null;
  close(): Promise<void>;
  connectionCount(): number;
}

export function createIngressServer(options: IngressOptions): IngressServer {
  if (
    !options.handleRaw &&
    (options.rawHost === undefined || options.rawPort === undefined)
  ) {
    throw new Error('ingress raw handler or raw upstream is required');
  }
  const holdMs = options.holdMs ?? 100;
  const sockets = new Set<net.Socket>();
  const handedOff = new Set<net.Socket>();

  const server = net.createServer({ allowHalfOpen: false }, (client) => {
    sockets.add(client);
    client.setNoDelay(true);
    const pending: Buffer[] = [];
    let routed = false;
    let proxyHeaderConsumed = false;
    let proxySource: ProxyEndpoint | null = null;
    let proxyDestination: ProxyEndpoint | null = null;

    const cleanup = (): void => {
      sockets.delete(client);
      handedOff.delete(client);
    };

    const pendingHead = (): Buffer => {
      if (pending.length === 0) return Buffer.alloc(0);
      if (pending.length === 1) return pending[0] ?? Buffer.alloc(0);
      return Buffer.concat(pending);
    };

    const consumePending = (count: number): void => {
      let remaining = count;
      while (remaining > 0) {
        const first = pending[0];
        if (!first) break;
        if (first.length <= remaining) {
          pending.shift();
          remaining -= first.length;
        } else {
          pending[0] = first.subarray(remaining);
          remaining = 0;
        }
      }
    };

    const kindOf = (head: Buffer): 'tls' | 'raw' =>
      head[0] === 0x16 ? 'tls' : 'raw';

    const route = (kind: 'tls' | 'raw'): void => {
      if (routed || client.destroyed) return;
      routed = true;
      clearTimeout(timer);
      client.off('data', onData);
      client.pause();

      const buffered = pending.splice(0);
      if (kind === 'raw' && options.handleRaw) {
        handedOff.add(client);
        for (let index = buffered.length - 1; index >= 0; index -= 1) {
          const chunk = buffered[index];
          if (chunk) client.unshift(chunk);
        }
        const clientIp = proxySource
          ? normalizeClientIp(proxySource.address)
          : null;
        try {
          options.handleRaw(client, { clientIp });
          client.resume();
        } catch {
          client.destroy();
        }
        return;
      }
      const rawHost = options.rawHost;
      const rawPort = options.rawPort;
      let upstream: net.Socket;
      if (kind === 'tls') {
        upstream = net.connect({ host: options.tlsHost, port: options.tlsPort });
      } else {
        if (rawHost === undefined || rawPort === undefined) {
          client.destroy();
          return;
        }
        upstream = net.connect({ host: rawHost, port: rawPort });
      }
      upstream.once('connect', () => {
        if (kind === 'tls') {
          const source =
            proxySource ??
            endpointFromAddress(client.remoteAddress, client.remotePort);
          const destination =
            proxyDestination ??
            endpointFromAddress(client.localAddress, client.localPort);
          upstream.write(formatProxyProtocolHeader(source, destination));
        }
        for (const chunk of buffered) upstream.write(chunk);
        client.pipe(upstream);
        upstream.pipe(client);
        client.resume();
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
      client.on('close', () => {
        cleanup();
        upstream.destroy();
      });
      upstream.on('close', () => client.destroy());
    };

    const processPending = (): void => {
      if (routed || client.destroyed) return;
      const head = pendingHead();
      if (head.length === 0) return;
      if (proxyHeaderConsumed) {
        route(kindOf(head));
        return;
      }
      const parsed = parseProxyProtocolV1(head);
      if (parsed.status === 'none') {
        route(kindOf(head));
        return;
      }
      if (parsed.status === 'incomplete') return;
      if (parsed.status === 'invalid') {
        client.destroy();
        return;
      }
      proxyHeaderConsumed = true;
      proxySource = parsed.source;
      proxyDestination = parsed.destination;
      consumePending(parsed.headerLength);
      const remaining = pendingHead();
      if (remaining.length > 0) route(kindOf(remaining));
    };

    let timer: ReturnType<typeof setTimeout>;
    const onData = (chunk: Buffer): void => {
      pending.push(chunk);
      processPending();
    };
    timer = setTimeout(() => {
      if (routed || client.destroyed) return;
      if (proxyHeaderConsumed) {
        route(pending.length > 0 ? kindOf(pendingHead()) : 'raw');
        return;
      }
      const head = pendingHead();
      if (head.length === 0) {
        route('raw');
        return;
      }
      const parsed = parseProxyProtocolV1(head);
      if (parsed.status === 'ok') {
        proxyHeaderConsumed = true;
        proxySource = parsed.source;
        proxyDestination = parsed.destination;
        consumePending(parsed.headerLength);
        route(pending.length > 0 ? kindOf(pendingHead()) : 'raw');
        return;
      }
      if (parsed.status === 'none') {
        route(kindOf(head));
        return;
      }
      // PROXY header 不完整或非法：不把半截头交给业务 TCP 解析。
      client.destroy();
    }, holdMs);

    client.on('data', onData);
    client.on('error', cleanup);
    client.on('close', cleanup);
  });

  return {
    listen: (port, host = '::') =>
      new Promise<AddressInfo>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          const address = server.address();
          if (typeof address === 'object' && address !== null) resolve(address);
          else reject(new Error('ingress server address unavailable'));
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen({ port, host, ipv6Only: false });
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
    connectionCount: () => sockets.size - handedOff.size,
  };
}
