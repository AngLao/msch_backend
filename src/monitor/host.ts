export interface CpuCounters {
  total: number;
  idle: number;
}

export interface MemoryCounters {
  totalBytes: number;
  availableBytes: number;
  swapTotalBytes: number;
  swapFreeBytes: number;
}

export interface NetworkCounters {
  interfaceName: string;
  rxBytes: number;
  txBytes: number;
}

export interface NetworkRate {
  interfaceName: string;
  rxBytesPerSec: number | null;
  txBytesPerSec: number | null;
  rxBytesTotal: number;
  txBytesTotal: number;
}

export interface MemorySummary {
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  usedPercent: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
}

export interface HostSnapshot {
  capturedAt: string;
  available: boolean;
  load: { one: number; five: number; fifteen: number } | null;
  cpuPercent: number | null;
  memory: MemorySummary | null;
  network: NetworkRate | null;
  uptimeSeconds: number | null;
}

export function parseCpuStat(text: string): CpuCounters | null {
  const line = text.split('\n').find((candidate) => candidate.startsWith('cpu '));
  if (!line) return null;
  const values = line
    .trim()
    .split(/\s+/)
    .slice(1, 9)
    .map(Number);
  if (values.length < 4 || values.some((value) => !Number.isFinite(value))) return null;
  const idle = (values[3] ?? 0) + (values[4] ?? 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  return { total, idle };
}

export function cpuPercentBetween(previous: CpuCounters, current: CpuCounters): number | null {
  const totalDelta = current.total - previous.total;
  const idleDelta = current.idle - previous.idle;
  if (totalDelta <= 0 || idleDelta < 0 || idleDelta > totalDelta) return null;
  return Math.round(((totalDelta - idleDelta) / totalDelta) * 1000) / 10;
}

export function parseMeminfo(text: string): MemoryCounters | null {
  const values = new Map<string, number>();
  for (const line of text.split('\n')) {
    const match = /^([A-Za-z()_]+):\s+(\d+)\s+kB/.exec(line);
    if (match) values.set(match[1] ?? '', Number(match[2]));
  }
  const total = values.get('MemTotal');
  const available = values.get('MemAvailable') ?? values.get('MemFree');
  if (total === undefined || available === undefined) return null;
  return {
    totalBytes: total * 1024,
    availableBytes: available * 1024,
    swapTotalBytes: (values.get('SwapTotal') ?? 0) * 1024,
    swapFreeBytes: (values.get('SwapFree') ?? 0) * 1024,
  };
}

export function parseNetDev(text: string): Map<string, { rxBytes: number; txBytes: number }> {
  const result = new Map<string, { rxBytes: number; txBytes: number }>();
  for (const line of text.split('\n').slice(2)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    const fields = line.slice(colon + 1).trim().split(/\s+/);
    const rx = Number(fields[0]);
    const tx = Number(fields[8]);
    if (!name || !Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    result.set(name, { rxBytes: rx, txBytes: tx });
  }
  return result;
}

export function parseDefaultRouteInterface(text: string): string | null {
  let selected: { name: string; metric: number } | null = null;
  for (const line of text.split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8) continue;
    const name = fields[0] ?? '';
    const destination = fields[1];
    const flags = Number.parseInt(fields[3] ?? '', 16);
    const metric = Number(fields[6]);
    const mask = fields[7];
    if (!name || destination !== '00000000' || mask !== '00000000') continue;
    if (!Number.isFinite(flags) || (flags & 0x1) === 0) continue;
    if (!Number.isFinite(metric)) continue;
    if (!selected || metric < selected.metric) selected = { name, metric };
  }
  return selected?.name ?? null;
}

export function parseLoadavg(text: string): { one: number; five: number; fifteen: number } | null {
  const values = text.trim().split(/\s+/).slice(0, 3).map(Number);
  if (values.length !== 3 || values.some((value) => !Number.isFinite(value))) return null;
  return { one: values[0] ?? 0, five: values[1] ?? 0, fifteen: values[2] ?? 0 };
}

export function parseUptimeSeconds(text: string): number | null {
  const value = Number(text.trim().split(/\s+/)[0]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export function parseNetworkCounters(
  netDevText: string,
  routeText: string,
): NetworkCounters | null {
  const interfaceName = parseDefaultRouteInterface(routeText);
  if (!interfaceName) return null;
  const counters = parseNetDev(netDevText).get(interfaceName);
  if (!counters) return null;
  return { interfaceName, rxBytes: counters.rxBytes, txBytes: counters.txBytes };
}

export function computeNetworkRate(
  previous: { counters: NetworkCounters; monotonicMs: number } | null,
  current: { counters: NetworkCounters; monotonicMs: number },
): NetworkRate {
  const { counters } = current;
  if (
    !previous ||
    previous.counters.interfaceName !== counters.interfaceName ||
    current.monotonicMs <= previous.monotonicMs ||
    counters.rxBytes < previous.counters.rxBytes ||
    counters.txBytes < previous.counters.txBytes
  ) {
    return {
      interfaceName: counters.interfaceName,
      rxBytesPerSec: null,
      txBytesPerSec: null,
      rxBytesTotal: counters.rxBytes,
      txBytesTotal: counters.txBytes,
    };
  }
  const seconds = (current.monotonicMs - previous.monotonicMs) / 1000;
  return {
    interfaceName: counters.interfaceName,
    rxBytesPerSec: Math.max(0, Math.round((counters.rxBytes - previous.counters.rxBytes) / seconds)),
    txBytesPerSec: Math.max(0, Math.round((counters.txBytes - previous.counters.txBytes) / seconds)),
    rxBytesTotal: counters.rxBytes,
    txBytesTotal: counters.txBytes,
  };
}

export function memorySummary(counters: MemoryCounters): MemorySummary {
  const usedBytes = counters.totalBytes - counters.availableBytes;
  return {
    totalBytes: counters.totalBytes,
    availableBytes: counters.availableBytes,
    usedBytes,
    usedPercent: Math.round((usedBytes / counters.totalBytes) * 1000) / 10,
    swapTotalBytes: counters.swapTotalBytes,
    swapUsedBytes: counters.swapTotalBytes - counters.swapFreeBytes,
  };
}
