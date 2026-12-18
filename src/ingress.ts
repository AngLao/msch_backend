import net, { type AddressInfo } from 'node:net';

export interface IngressOptions {
  tlsHost: string;
  tlsPort: number;
  rawHost?: string;
  rawPort?: number;
  handleRaw?: (client: net.Socket) => void;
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

    const cleanup = (): void => {
      sockets.delete(client);
      handedOff.delete(client);
    };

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
        try {
          options.handleRaw(client);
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

    let timer: ReturnType<typeof setTimeout>;
    const onData = (chunk: Buffer): void => {
      pending.push(chunk);
      if (chunk.length > 0 && !routed) {
        route(chunk[0] === 0x16 ? 'tls' : 'raw');
      }
    };
    timer = setTimeout(() => route('raw'), holdMs);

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
