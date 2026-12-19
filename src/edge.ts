import { createProxyGateway } from './edge-server.js';

function readPort(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`${name} 配置无效`);
  }
  return port;
}

async function main(): Promise<void> {
  const gateway = createProxyGateway({
    listenHost: process.env.EDGE_LISTEN_HOST ?? '::',
    listenPort: readPort('EDGE_LISTEN_PORT', 35338),
    upstreamHost: process.env.EDGE_UPSTREAM_HOST ?? '127.0.0.1',
    upstreamPort: readPort('EDGE_UPSTREAM_PORT', 35339),
  });
  try {
    await gateway.listen();
  } catch (error) {
    console.error(
      `edge listen failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    try {
      await gateway.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

void main();
