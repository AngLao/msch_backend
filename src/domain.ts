import { BizError, CODE_BUSINESS } from './errors.js';

export const MAX_NICKNAME_LENGTH = 15;
export const MAX_DESK_NAME_LENGTH = 20;
export const MAX_GIVE_SCORE = 99;
export const MIN_GIVE_SCORE = 1;
export const MAX_DESK_MEMBERS = 50;
export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
export const DEFAULT_AVATAR_PATH = '/images/my132.jpg';
export const OPENID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidOpenid(value: string): boolean {
  return OPENID_PATTERN.test(value);
}

export const FIXED_ROOM_NUMBERS = [1, 2, 3] as const;
export type FixedRoomNo = (typeof FIXED_ROOM_NUMBERS)[number];

export function isFixedRoomNo(value: number): value is FixedRoomNo {
  return value === 1 || value === 2 || value === 3;
}

export function roomLabelOf(roomNo: number): string {
  if (roomNo === 1) return '大房';
  if (roomNo === 2) return '小房';
  if (roomNo === 3) return '四楼';
  return `${roomNo}号桌`;
}

export type ImageExt = 'jpg' | 'png' | 'webp' | 'gif';

export function charLength(value: string): number {
  return Array.from(value).length;
}

export function requireNickname(raw: string): string {
  const value = raw.trim();
  if (!value) throw new BizError(CODE_BUSINESS, '请填写昵称');
  if (charLength(value) > MAX_NICKNAME_LENGTH) {
    throw new BizError(CODE_BUSINESS, `昵称最多 ${MAX_NICKNAME_LENGTH} 个字`);
  }
  return value;
}

export function requireDeskName(raw: string): string {
  const value = raw.trim();
  if (!value) throw new BizError(CODE_BUSINESS, '请填写牌桌名称');
  if (charLength(value) > MAX_DESK_NAME_LENGTH) {
    throw new BizError(CODE_BUSINESS, `牌桌名称最多 ${MAX_DESK_NAME_LENGTH} 个字`);
  }
  return value;
}

export function requireGiveScore(raw: number): number {
  if (!Number.isInteger(raw) || raw < MIN_GIVE_SCORE || raw > MAX_GIVE_SCORE) {
    throw new BizError(CODE_BUSINESS, `分数须为 ${MIN_GIVE_SCORE}-${MAX_GIVE_SCORE} 的整数`);
  }
  return raw;
}

export function sanitizeVoiceNickname(raw: string): string {
  const cleaned = raw.replace(/[^\p{Script=Han}A-Za-z0-9]/gu, '');
  return Array.from(cleaned).slice(0, MAX_NICKNAME_LENGTH).join('');
}

export function normalizeAvatarUrl(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  if (value === DEFAULT_AVATAR_PATH) return value;
  if (/^https?:\/\//i.test(value)) {
    if (value.length > 512) throw new BizError(CODE_BUSINESS, '头像地址过长');
    return value;
  }
  if (/^\/static\/avatars\/[a-f0-9]{24}\.(jpg|png|webp|gif)(?:\?[^\s]*)?$/.test(value)) {
    return value;
  }
  throw new BizError(CODE_BUSINESS, '头像地址无效');
}

export function detectImageType(buffer: Buffer): ImageExt | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }
  if (buffer.length >= 6) {
    const head = buffer.subarray(0, 6).toString('ascii');
    if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  }
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

export function canRefundRecord(params: {
  deskStatus: number;
  isRefunded: boolean;
  isAdmin: boolean;
}): boolean {
  return params.isAdmin && params.deskStatus === 1 && !params.isRefunded;
}

export function parseOrder(value: string): 'ASC' | 'DESC' {
  return value === 'ASC' ? 'ASC' : 'DESC';
}
