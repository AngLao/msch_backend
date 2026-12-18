import { config } from './config.js';
import { BizError, CODE_BUSINESS } from './errors.js';
import { JOIN_PAGE_PATH } from './qr.js';

interface WxSessionResponse {
  openid?: string;
  errcode?: number;
  errmsg?: string;
}

interface WxTokenResponse {
  access_token?: string;
  expires_in?: number;
  errcode?: number;
  errmsg?: string;
}

const MOCK_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

let tokenCache: { token: string; expiresAt: number } | null = null;

function assertConfig(): void {
  if (!config.wxAppId || !config.wxSecret) {
    throw new BizError(CODE_BUSINESS, '服务端微信配置缺失，请检查环境变量');
  }
}

export async function code2Openid(code: string): Promise<string> {
  if (config.wxMock) {
    // 仅测试/冒烟使用：mock 身份同样满足 openid 格式，便于覆盖 openid 契约。
    const sanitized = code.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
    return sanitized.length > 0 ? sanitized : 'mock_user';
  }
  assertConfig();
  const query = new URLSearchParams({
    appid: config.wxAppId,
    secret: config.wxSecret,
    js_code: code,
    grant_type: 'authorization_code',
  });
  let data: WxSessionResponse;
  try {
    const response = await fetch(`https://api.weixin.qq.com/sns/jscode2session?${query.toString()}`, {
      signal: AbortSignal.timeout(10_000),
    });
    data = (await response.json()) as WxSessionResponse;
  } catch (error) {
    console.error('[wechat] jscode2session failed', error instanceof Error ? error.message : error);
    throw new BizError(CODE_BUSINESS, '微信登录失败，请检查网络后重试');
  }
  if (!data.openid) {
    console.error('[wechat] jscode2session rejected', data.errcode ?? 0, data.errmsg ?? '');
    throw new BizError(CODE_BUSINESS, '微信登录失败，请重试');
  }
  return data.openid;
}

async function getAccessToken(): Promise<string> {
  assertConfig();
  const now = Date.now();
  if (tokenCache && tokenCache.expiresAt > now) return tokenCache.token;
  const query = new URLSearchParams({
    grant_type: 'client_credential',
    appid: config.wxAppId,
    secret: config.wxSecret,
  });
  const response = await fetch(`https://api.weixin.qq.com/cgi-bin/token?${query.toString()}`, {
    signal: AbortSignal.timeout(10_000),
  });
  const data = (await response.json()) as WxTokenResponse;
  if (!data.access_token) {
    console.error('[wechat] access_token rejected', data.errcode ?? 0, data.errmsg ?? '');
    throw new BizError(CODE_BUSINESS, '小程序码生成失败，请稍后重试');
  }
  const expiresIn = Number(data.expires_in ?? 7200);
  tokenCache = {
    token: data.access_token,
    expiresAt: now + Math.max(60, expiresIn - 300) * 1000,
  };
  return tokenCache.token;
}

export async function getUnlimitedQr(scene: string): Promise<Buffer> {
  if (config.wxMock) return Buffer.from(MOCK_PNG_BASE64, 'base64');
  const token = await getAccessToken();
  let response: Response;
  try {
    response = await fetch(
      `https://api.weixin.qq.com/wxa/getwxacodeunlimit?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scene,
          page: JOIN_PAGE_PATH,
          check_path: false,
          width: 430,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
  } catch (error) {
    console.error('[wechat] getwxacodeunlimit failed', error instanceof Error ? error.message : error);
    throw new BizError(CODE_BUSINESS, '小程序码生成失败，请稍后重试');
  }
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok || contentType.includes('application/json')) {
    const detail = Buffer.from(await response.arrayBuffer()).toString('utf8').slice(0, 300);
    console.error('[wechat] getwxacodeunlimit rejected', response.status, contentType, detail);
    throw new BizError(CODE_BUSINESS, '小程序码生成失败，请稍后重试');
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength < 100) {
    throw new BizError(CODE_BUSINESS, '小程序码生成失败，请稍后重试');
  }
  return buffer;
}
