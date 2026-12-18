import { SignJWT, jwtVerify } from 'jose';
import { config } from './config.js';
import { isValidOpenid } from './domain.js';
import { BizError, CODE_AUTH } from './errors.js';

const secret = new TextEncoder().encode(config.jwtSecret);

export async function signToken(openid: string): Promise<string> {
  if (!isValidOpenid(openid)) {
    throw new Error('无效的用户标识');
  }
  return new SignJWT({ openid })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(openid)
    .setIssuedAt()
    .setExpirationTime('30d')
    .sign(secret);
}

export async function verifyToken(token: string): Promise<string> {
  try {
    const result = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    const openid = result.payload.sub;
    // 旧版 token 以内部成员 id 作为 subject 且没有 openid 声明，统一按失效处理，
    // 由客户端静默重新登录换取新 token。
    if (!openid || !isValidOpenid(openid) || result.payload.openid !== openid) {
      throw new Error('missing openid subject');
    }
    return openid;
  } catch {
    throw new BizError(CODE_AUTH, '登录已失效，请重新登录');
  }
}
