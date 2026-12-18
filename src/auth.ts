import { SignJWT, jwtVerify } from 'jose';
import { config } from './config.js';
import { BizError, CODE_AUTH } from './errors.js';

const secret = new TextEncoder().encode(config.jwtSecret);

export async function signToken(userId: string): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime('30d')
    .sign(secret);
}

export async function verifyToken(token: string): Promise<string> {
  try {
    const result = await jwtVerify(token, secret, { algorithms: ['HS256'] });
    if (!result.payload.sub) throw new Error('missing subject');
    return result.payload.sub;
  } catch {
    throw new BizError(CODE_AUTH, '登录已失效，请重新登录');
  }
}
