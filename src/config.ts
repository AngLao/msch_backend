import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const envPath = resolve(process.cwd(), '.env');
if (existsSync(envPath)) process.loadEnvFile(envPath);

const nodeEnv = process.env.NODE_ENV ?? 'development';
const isProduction = nodeEnv === 'production';
const wxMock = process.env.WX_MOCK === '1';

if (isProduction && wxMock) {
  throw new Error('生产环境禁止开启 WX_MOCK');
}

const jwtSecret = process.env.JWT_SECRET ?? '';
if (jwtSecret.length < 32) {
  throw new Error('JWT_SECRET 必须至少 32 个字符，可用 openssl rand -hex 32 生成');
}

const wxAppId = process.env.WX_APPID ?? '';
const wxSecret = process.env.WX_SECRET ?? '';
if (isProduction && !wxMock && (!wxAppId || !wxSecret)) {
  throw new Error('生产环境必须配置 WX_APPID 与 WX_SECRET');
}

const port = Number(process.env.PORT ?? '3100');
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  throw new Error('PORT 配置无效');
}

const tcpPort = Number(process.env.TCP_PORT ?? '3101');
if (!Number.isInteger(tcpPort) || tcpPort <= 0 || tcpPort > 65535) {
  throw new Error('TCP_PORT 配置无效');
}

const ingressPort = Number(process.env.INGRESS_PORT ?? '0');
if (!Number.isInteger(ingressPort) || ingressPort < 0 || ingressPort > 65535) {
  throw new Error('INGRESS_PORT 配置无效');
}

const ingressTlsTarget = process.env.INGRESS_TLS_TARGET ?? 'caddy:3443';
let ingressTlsHost: string;
let ingressTlsPortText: string;
if (ingressTlsTarget.startsWith('[')) {
  const closing = ingressTlsTarget.indexOf(']');
  if (closing <= 1 || ingressTlsTarget[closing + 1] !== ':') {
    throw new Error('INGRESS_TLS_TARGET 配置无效，格式应为 [host]:port 或 host:port');
  }
  ingressTlsHost = ingressTlsTarget.slice(1, closing);
  ingressTlsPortText = ingressTlsTarget.slice(closing + 2);
} else {
  const separator = ingressTlsTarget.lastIndexOf(':');
  if (separator <= 0 || separator === ingressTlsTarget.length - 1) {
    throw new Error('INGRESS_TLS_TARGET 配置无效，格式应为 [host]:port 或 host:port');
  }
  ingressTlsHost = ingressTlsTarget.slice(0, separator);
  ingressTlsPortText = ingressTlsTarget.slice(separator + 1);
}
if (ingressTlsHost.length === 0 || ingressTlsPortText.length === 0) {
  throw new Error('INGRESS_TLS_TARGET 配置无效，格式应为 [host]:port 或 host:port');
}
const ingressTlsPort = Number(ingressTlsPortText);
if (!Number.isInteger(ingressTlsPort) || ingressTlsPort <= 0 || ingressTlsPort > 65535) {
  throw new Error('INGRESS_TLS_TARGET 端口无效');
}

const ttsMock = process.env.TTS_MOCK === '1';
if (isProduction && ttsMock) {
  throw new Error('生产环境禁止开启 TTS_MOCK');
}
const ttsEnabledEnv = process.env.TTS_ENABLED;
const ttsEnabled = ttsEnabledEnv === undefined ? isProduction || ttsMock : ttsEnabledEnv === '1';
const ttsTimeoutMs = Number(process.env.TTS_TIMEOUT_MS ?? '60000');
if (!Number.isInteger(ttsTimeoutMs) || ttsTimeoutMs < 1000 || ttsTimeoutMs > 180_000) {
  throw new Error('TTS_TIMEOUT_MS 配置无效');
}

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} 配置无效`);
  }
  return value;
}

const voiceStreamEnabledRaw = process.env.VOICE_STREAM_ENABLED;
if (
  voiceStreamEnabledRaw !== undefined &&
  voiceStreamEnabledRaw !== '0' &&
  voiceStreamEnabledRaw !== '1'
) {
  throw new Error('VOICE_STREAM_ENABLED 配置无效');
}
const voiceStreamEnabled = voiceStreamEnabledRaw === '1';
const voiceStreamLeadMs = intEnv('VOICE_STREAM_LEAD_MS', 300, 50, 2000);
const voiceStreamMaxLeadMs = intEnv('VOICE_STREAM_MAX_LEAD_MS', 800, 50, 10_000);
if (voiceStreamMaxLeadMs < voiceStreamLeadMs) {
  throw new Error('VOICE_STREAM_MAX_LEAD_MS 不能小于 VOICE_STREAM_LEAD_MS');
}
const voiceStreamPreviewTtlMs = intEnv('VOICE_STREAM_PREVIEW_TTL_MS', 30_000, 1000, 30_000);

export const config = Object.freeze({
  nodeEnv,
  isProduction,
  port,
  tcpPort,
  ingressPort,
  ingressTlsHost,
  ingressTlsPort,
  databaseUrl: process.env.DATABASE_URL ?? 'postgresql://moshang:moshang-local@127.0.0.1:5432/moshang',
  jwtSecret,
  wxAppId,
  wxSecret,
  wxMock,
  publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? 'http://127.0.0.1:3100').replace(/\/+$/, ''),
  staticDir: resolve(process.env.STATIC_DIR ?? './data/static'),
  apiMetricsSocket: process.env.API_METRICS_SOCKET ?? '',
  tts: Object.freeze({
    enabled: ttsEnabled,
    mock: ttsMock,
    baseUrl: (process.env.TTS_BASE_URL ?? 'https://edge-tts.dayax.net').replace(/\/+$/, ''),
    voiceVersion: process.env.TTS_VOICE_VERSION ?? 'edge-2',
    timeoutMs: ttsTimeoutMs,
    ffmpegPath: process.env.FFMPEG_PATH ?? 'ffmpeg',
  }),
  voiceStream: Object.freeze({
    enabled: voiceStreamEnabled,
    assetsDir: resolve(process.env.VOICE_STREAM_ASSETS_DIR ?? './assets/voice-stream'),
    tickMs: intEnv('VOICE_STREAM_TICK_MS', 50, 10, 1000),
    leadMs: voiceStreamLeadMs,
    maxLeadMs: voiceStreamMaxLeadMs,
    chunkFrames: intEnv('VOICE_STREAM_CHUNK_FRAMES', 8, 1, 32),
    queueMax: intEnv('VOICE_STREAM_QUEUE_MAX', 8, 1, 64),
    queueMaxAgeMs: intEnv('VOICE_STREAM_QUEUE_MAX_AGE_MS', 20_000, 1000, 120_000),
    maxBroadcastStreamsPerUser: intEnv('VOICE_STREAM_MAX_BROADCAST_PER_USER', 3, 1, 20),
    maxPreviewStreamsPerUser: intEnv('VOICE_STREAM_MAX_PREVIEW_PER_USER', 1, 1, 5),
    maxStreams: intEnv('VOICE_STREAM_MAX_STREAMS', 1000, 1, 100_000),
    maxConnections: intEnv('VOICE_STREAM_MAX_CONNECTIONS', 1000, 1, 100_000),
    maxStreamBytes: intEnv('VOICE_STREAM_MAX_STREAM_BYTES', 512 * 1024 * 1024, 1024, 10_000_000_000),
    maxStreamFrames: intEnv('VOICE_STREAM_MAX_STREAM_FRAMES', 24_000_000, 1, 1_000_000_000),
    idleTimeoutMs: intEnv('VOICE_STREAM_IDLE_TIMEOUT_MS', 60_000, 1000, 3_600_000),
    maxLifetimeMs: intEnv('VOICE_STREAM_MAX_LIFETIME_MS', 12 * 60 * 60 * 1000, 60_000, 172_800_000),
    previewTtlMs: voiceStreamPreviewTtlMs,
    resolveTimeoutMs: intEnv('VOICE_STREAM_RESOLVE_TIMEOUT_MS', 40, 5, 500),
    resolveConcurrency: intEnv('VOICE_STREAM_RESOLVE_CONCURRENCY', 4, 1, 32),
    reconcileIntervalMs: intEnv('VOICE_STREAM_RECONCILE_INTERVAL_MS', 45_000, 5000, 300_000),
    slowClientTimeoutMs: intEnv('VOICE_STREAM_SLOW_CLIENT_TIMEOUT_MS', 60_000, 1000, 600_000),
    startRateUserPerMinute: intEnv('VOICE_STREAM_START_RATE_USER_PER_MINUTE', 10, 1, 10_000),
    startRatePerIpPerMinute: intEnv('VOICE_STREAM_START_RATE_IP_PER_MINUTE', 30, 1, 100_000),
    unknownTicketRatePerIpPerMinute: intEnv(
      'VOICE_STREAM_UNKNOWN_TICKET_RATE_IP_PER_MINUTE',
      120,
      1,
      100_000,
    ),
    clipCacheBytes: intEnv('VOICE_STREAM_CLIP_CACHE_BYTES', 32 * 1024 * 1024, 1024, 1_000_000_000),
    maxClipBytes: intEnv('VOICE_STREAM_MAX_CLIP_BYTES', 64 * 1024, 1024, 1024 * 1024),
    maxClipFrames: intEnv('VOICE_STREAM_MAX_CLIP_FRAMES', 2048, 1, 100_000),
    rebuildThrottleMs: intEnv('VOICE_STREAM_REBUILD_THROTTLE_MS', 60_000, 1000, 3_600_000),
  }),
});
