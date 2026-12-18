import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';

const KEY_LENGTH = 64;
const N = 16384;
const R = 8;
const P = 1;
const MAX_MEMORY = 64 * 1024 * 1024;

interface ParsedHash {
  salt: Buffer;
  hash: Buffer;
}

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, KEY_LENGTH, { N, r: R, p: P, maxmem: MAX_MEMORY }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function parseHash(encoded: string): ParsedHash | null {
  const parts = encoded.split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  if (parts[1] !== String(N) || parts[2] !== String(R) || parts[3] !== String(P)) return null;
  try {
    const salt = Buffer.from(parts[4] ?? '', 'base64url');
    const hash = Buffer.from(parts[5] ?? '', 'base64url');
    if (salt.length < 16 || hash.length !== KEY_LENGTH) return null;
    return { salt, hash };
  } catch {
    return null;
  }
}

export function isValidPasswordHash(encoded: string): boolean {
  return parseHash(encoded) !== null;
}

export async function hashPassword(password: string): Promise<string> {
  if (Array.from(password).length < 12) throw new Error('管理台密码至少 12 个字符');
  if (Array.from(password).length > 256) throw new Error('管理台密码过长');
  const salt = randomBytes(16);
  const derived = await derive(password, salt);
  return `scrypt:${N}:${R}:${P}:${salt.toString('base64url')}:${derived.toString('base64url')}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parseHash(encoded);
  if (!parsed) return false;
  const derived = await derive(password, parsed.salt);
  return derived.length === parsed.hash.length && timingSafeEqual(derived, parsed.hash);
}

export function constantTimeEqual(left: string, right: string): boolean {
  const leftDigest = Buffer.from(left);
  const rightDigest = Buffer.from(right);
  const length = Math.max(leftDigest.length, rightDigest.length, 1);
  const leftPadded = Buffer.alloc(length);
  const rightPadded = Buffer.alloc(length);
  leftDigest.copy(leftPadded);
  rightDigest.copy(rightPadded);
  return timingSafeEqual(leftPadded, rightPadded) && leftDigest.length === rightDigest.length;
}
