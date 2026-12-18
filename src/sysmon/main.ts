import { chmod, mkdir, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  computeNetworkRate,
  cpuPercentBetween,
  memorySummary,
  parseCpuStat,
  parseLoadavg,
  parseMeminfo,
  parseNetworkCounters,
  parseUptimeSeconds,
  type CpuCounters,
  type HostSnapshot,
  type NetworkCounters,
  type NetworkRate,
} from '../monitor/host.js';

const socketPath = process.env.SYSMON_SOCKET ?? '/data/monitor/sysmon.sock';

async function readOptional(path: string): Promise<string> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return '';
  }
}

let previousCpu: CpuCounters | null = null;
let previousNetwork: { counters: NetworkCounters; monotonicMs: number } | null = null;
let latest: HostSnapshot = {
  capturedAt: new Date().toISOString(),
  available: false,
  load: null,
  cpuPercent: null,
  memory: null,
  network: null,
  uptimeSeconds: null,
};

async function sample(): Promise<void> {
  const [statText, memText, loadText, uptimeText, netText, routeText] = await Promise.all([
    readOptional('/proc/stat'),
    readOptional('/proc/meminfo'),
    readOptional('/proc/loadavg'),
    readOptional('/proc/uptime'),
    readOptional('/proc/net/dev'),
    readOptional('/proc/net/route'),
  ]);

  const cpu = parseCpuStat(statText);
  const memory = parseMeminfo(memText);
  const load = parseLoadavg(loadText);
  const uptimeSeconds = parseUptimeSeconds(uptimeText);
  const counters = parseNetworkCounters(netText, routeText);
  const monotonicMs = performance.now();

  const cpuPercent = cpu && previousCpu ? cpuPercentBetween(previousCpu, cpu) : null;
  if (cpu) previousCpu = cpu;

  let network: NetworkRate | null = null;
  if (counters) {
    const current = { counters, monotonicMs };
    network = computeNetworkRate(previousNetwork, current);
    previousNetwork = current;
  } else {
    previousNetwork = null;
  }

  latest = {
    capturedAt: new Date().toISOString(),
    available: Boolean(load && memory && cpu),
    load,
    cpuPercent,
    memory: memory ? memorySummary(memory) : null,
    network,
    uptimeSeconds,
  };
}

async function main(): Promise<void> {
  await mkdir(dirname(socketPath), { recursive: true });
  await rm(socketPath, { force: true });
  await sample();

  const server = http.createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/snapshot') {
      const body = JSON.stringify(latest);
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
      });
      response.end(body);
      return;
    }
    response.writeHead(404);
    response.end();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });
  await chmod(socketPath, 0o660);

  const timer = setInterval(() => {
    void sample().catch((error: unknown) => {
      console.error('[sysmon] 采样失败', error instanceof Error ? error.message : 'unknown');
    });
  }, 2000);

  const shutdown = (): void => {
    clearInterval(timer);
    server.close(() => {
      void rm(socketPath, { force: true }).finally(() => process.exit(0));
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void main().catch((error: unknown) => {
  console.error('[sysmon] 启动失败', error instanceof Error ? error.message : 'unknown');
  process.exit(1);
});
