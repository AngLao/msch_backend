import { isIP } from 'node:net';
import { normalizeClientIp } from './connection-log.js';

export interface ProxyEndpoint {
  address: string;
  port: number;
  family: 4 | 6;
}

export type ProxyProtocolParseResult =
  | { status: 'none' }
  | { status: 'incomplete' }
  | { status: 'invalid' }
  | {
      status: 'ok';
      source: ProxyEndpoint | null;
      destination: ProxyEndpoint | null;
      headerLength: number;
    };

const PROXY_PREFIX = 'PROXY ';
const MAX_HEADER_LENGTH = 108;

export function endpointFromAddress(
  address: string | null | undefined,
  port: number | null | undefined,
): ProxyEndpoint | null {
  const normalized = normalizeClientIp(address);
  if (!normalized) return null;
  const version = isIP(normalized);
  if (version !== 4 && version !== 6) return null;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    return null;
  }
  return { address: normalized, port, family: version };
}

export function formatProxyProtocolHeader(
  source: ProxyEndpoint | null,
  destination: ProxyEndpoint | null,
): Buffer {
  if (
    !source ||
    !destination ||
    source.family !== destination.family ||
    source.port <= 0 ||
    destination.port <= 0
  ) {
    return Buffer.from('PROXY UNKNOWN\r\n', 'latin1');
  }
  const family = source.family === 4 ? 'TCP4' : 'TCP6';
  return Buffer.from(
    `PROXY ${family} ${source.address} ${destination.address} ${source.port} ${destination.port}\r\n`,
    'latin1',
  );
}

/**
 * 解析 PROXY protocol v1 文本头。首字节不是 `PROXY ` 时返回 `none`，
 * 便于入口在直连（测试/本地）与经宿主机代理转发两种场景下共用。
 */
export function parseProxyProtocolV1(buffer: Buffer): ProxyProtocolParseResult {
  if (buffer.length === 0) return { status: 'incomplete' };
  const prefixLength = Math.min(buffer.length, PROXY_PREFIX.length);
  if (
    buffer.subarray(0, prefixLength).toString('latin1') !==
    PROXY_PREFIX.slice(0, prefixLength)
  ) {
    return { status: 'none' };
  }
  if (buffer.length < PROXY_PREFIX.length) return { status: 'incomplete' };
  const lineEnd = buffer.indexOf('\r\n');
  if (lineEnd < 0) {
    return buffer.length > MAX_HEADER_LENGTH
      ? { status: 'invalid' }
      : { status: 'incomplete' };
  }
  if (lineEnd > MAX_HEADER_LENGTH) return { status: 'invalid' };
  const parts = buffer.subarray(0, lineEnd).toString('latin1').split(' ');
  if (parts[0] !== 'PROXY' || parts.length < 2) return { status: 'invalid' };
  if (parts[1] === 'UNKNOWN') {
    return {
      status: 'ok',
      source: null,
      destination: null,
      headerLength: lineEnd + 2,
    };
  }
  if (parts.length !== 6) return { status: 'invalid' };
  const familyText = parts[1];
  const family = familyText === 'TCP4' ? 4 : familyText === 'TCP6' ? 6 : null;
  if (family === null) return { status: 'invalid' };
  const sourceAddress = parts[2] ?? '';
  const destinationAddress = parts[3] ?? '';
  if (isIP(sourceAddress) !== family || isIP(destinationAddress) !== family) {
    return { status: 'invalid' };
  }
  const sourcePortText = parts[4] ?? '';
  const destinationPortText = parts[5] ?? '';
  if (!/^\d{1,5}$/.test(sourcePortText) || !/^\d{1,5}$/.test(destinationPortText)) {
    return { status: 'invalid' };
  }
  const sourcePort = Number(sourcePortText);
  const destinationPort = Number(destinationPortText);
  if (sourcePort > 65535 || destinationPort > 65535) return { status: 'invalid' };
  return {
    status: 'ok',
    source: { address: sourceAddress, port: sourcePort, family },
    destination: { address: destinationAddress, port: destinationPort, family },
    headerLength: lineEnd + 2,
  };
}
