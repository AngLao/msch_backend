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
});
