import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { signToken } from '../auth.js';
import { config } from '../config.js';
import { pool } from '../db.js';
import {
  detectImageType,
  MAX_AVATAR_BYTES,
  normalizeAvatarUrl,
  requireNickname,
} from '../domain.js';
import { BizError, CODE_BUSINESS, CODE_UNREGISTERED } from '../errors.js';
import { newId } from '../ids.js';
import type { UserInfo, UserProfile, UserRow } from '../types.js';
import { isUniqueViolation, requireUser } from './common.js';
import { scheduleUserVoice } from './voice.js';
import { code2Openid } from '../wechat.js';

function toUserProfile(row: UserRow): UserProfile {
  return {
    openid: row.openid,
    nickname: row.nickname,
    avatarUrl: row.avatar_url,
    profileUpdatedAt: row.profile_updated_at.toISOString(),
  };
}

function toUserInfo(row: UserRow): UserInfo {
  return {
    ...toUserProfile(row),
    province: row.province,
    city: row.city,
    role: row.role,
    isDisableRecover: row.is_disable_recover,
  };
}

function profileFromQueryRow(row: {
  openid: string;
  nickname: string;
  avatar_url: string | null;
  profile_updated_at: Date;
}): UserProfile {
  return {
    openid: row.openid,
    nickname: row.nickname,
    avatarUrl: row.avatar_url,
    profileUpdatedAt: row.profile_updated_at.toISOString(),
  };
}

function avatarFileName(url: string | null): string | null {
  if (!url) return null;
  // 前端在头像 URL 后追加 ?v=<时间戳> 作为缓存刷新参数，解析文件名时忽略查询参数。
  const clean = url.split('?')[0] ?? '';
  const marker = '/static/avatars/';
  const index = clean.indexOf(marker);
  if (index < 0) return null;
  const name = clean.slice(index + marker.length);
  if (/^[a-f0-9]{24}\.(jpg|png|webp|gif)$/.test(name)) return name;
  return null;
}

async function removeAvatarFile(url: string | null): Promise<void> {
  const name = avatarFileName(url);
  if (!name) return;
  try {
    await unlink(join(config.staticDir, 'avatars', name));
  } catch {
    // 旧头像清理失败不影响主流程
  }
}

export async function login(code: string): Promise<{ jwttoken: string; openid: string }> {
  const openid = await code2Openid(code);
  const res = await pool.query<UserRow>(
    'SELECT * FROM desk.users WHERE openid = $1 AND deleted_at IS NULL',
    [openid],
  );
  const user = res.rows[0];
  if (!user) throw new BizError(CODE_UNREGISTERED, '请先完成注册');
  return { jwttoken: await signToken(user.openid), openid: user.openid };
}

export async function register(input: {
  nickname: string;
  avatarUrl: string;
  code: string;
}): Promise<UserProfile> {
  const nickname = requireNickname(input.nickname);
  const avatarUrl = normalizeAvatarUrl(input.avatarUrl);
  const openid = await code2Openid(input.code);

  const existing = await pool.query<{ id: string }>(
    'SELECT id FROM desk.users WHERE openid = $1 AND deleted_at IS NULL',
    [openid],
  );
  if (existing.rowCount && existing.rowCount > 0) {
    throw new BizError(CODE_BUSINESS, '该微信已注册，请直接登录');
  }

  const id = newId();
  let created: UserRow | undefined;
  try {
    const inserted = await pool.query<UserRow>(
      `INSERT INTO desk.users (id, openid, nickname, avatar_url)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [id, openid, nickname, avatarUrl],
    );
    created = inserted.rows[0];
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new BizError(CODE_BUSINESS, '该微信已注册，请直接登录');
    }
    throw error;
  }
  if (!created) throw new Error('user register did not return a row');
  scheduleUserVoice(openid);
  return toUserProfile(created);
}

export async function getUserInfo(userId: string): Promise<UserInfo> {
  return toUserInfo(await requireUser(pool, userId));
}

export async function getProfiles(openids: string[]): Promise<{ profiles: UserProfile[] }> {
  const unique = [...new Set(openids)];
  if (unique.length === 0) return { profiles: [] };
  const res = await pool.query<{
    openid: string;
    nickname: string;
    avatar_url: string | null;
    profile_updated_at: Date;
  }>(
    `SELECT openid, nickname, avatar_url, profile_updated_at
     FROM desk.users
     WHERE openid = ANY($1::varchar[]) AND deleted_at IS NULL`,
    [unique],
  );
  const byOpenid = new Map(res.rows.map((row) => [row.openid, profileFromQueryRow(row)]));
  const profiles: UserProfile[] = [];
  for (const openid of unique) {
    const profile = byOpenid.get(openid);
    if (profile) profiles.push(profile);
  }
  return { profiles };
}

export async function updateUserInfo(
  userId: string,
  input: { nickname: string; avatarUrl: string; province?: string; city?: string },
): Promise<UserProfile> {
  const nickname = requireNickname(input.nickname);
  const avatarUrl = normalizeAvatarUrl(input.avatarUrl);
  const province = input.province?.trim() || null;
  const city = input.city?.trim() || null;
  const current = await requireUser(pool, userId);
  const profileChanged = current.nickname !== nickname || current.avatar_url !== avatarUrl;
  const res = await pool.query<UserRow>(
    `UPDATE desk.users
     SET nickname = $2,
         avatar_url = $3,
         province = COALESCE($4, province),
         city = COALESCE($5, city),
         profile_updated_at = CASE WHEN $6 THEN now() ELSE profile_updated_at END,
         update_time = now()
     WHERE openid = $1 AND deleted_at IS NULL
     RETURNING *`,
    [userId, nickname, avatarUrl, province, city, profileChanged],
  );
  if (res.rowCount === 0) throw new BizError(CODE_UNREGISTERED, '请先完成注册');
  const updated = res.rows[0];
  if (!updated) throw new Error('user update did not return a row');
  if (current.nickname !== nickname) scheduleUserVoice(userId);
  return toUserProfile(updated);
}

export async function uploadAvatar(userId: string, data: string): Promise<{ url: string }> {
  const user = await requireUser(pool, userId);
  const base64 = data.replace(/^data:image\/[a-zA-Z0-9+.-]+;base64,/, '').replace(/\s+/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length > Math.ceil((MAX_AVATAR_BYTES * 4) / 3) + 4) {
    throw new BizError(CODE_BUSINESS, '图片数据无效或过大');
  }
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.byteLength === 0) throw new BizError(CODE_BUSINESS, '图片数据无效');
  if (buffer.byteLength > MAX_AVATAR_BYTES) throw new BizError(CODE_BUSINESS, '图片不能超过 5MB');
  const ext = detectImageType(buffer);
  if (!ext) throw new BizError(CODE_BUSINESS, '仅支持 JPG、PNG、WebP、GIF 图片');

  const dir = join(config.staticDir, 'avatars');
  await mkdir(dir, { recursive: true });
  const fileName = `${newId()}.${ext}`;
  await writeFile(join(dir, fileName), buffer, { flag: 'wx' });
  const url = `${config.publicBaseUrl}/static/avatars/${fileName}`;
  try {
    await pool.query(
      `UPDATE desk.users
       SET avatar_url = $2,
           profile_updated_at = CASE WHEN avatar_url IS DISTINCT FROM $2 THEN now() ELSE profile_updated_at END,
           update_time = now()
       WHERE openid = $1`,
      [userId, url],
    );
  } catch (error) {
    try {
      await unlink(join(dir, fileName));
    } catch {
      // 忽略清理失败
    }
    throw error;
  }
  await removeAvatarFile(user.avatar_url);
  return { url };
}

export async function logOff(userId: string): Promise<Record<string, never>> {
  const user = await requireUser(pool, userId);
  await pool.query(
    `UPDATE desk.users
     SET deleted_at = now(),
         openid = $2,
         nickname = '已注销用户',
         avatar_url = null,
         is_disable_recover = false,
         update_time = now()
     WHERE openid = $1 AND deleted_at IS NULL`,
    [userId, `deleted_${user.id}`],
  );
  await removeAvatarFile(user.avatar_url);
  return {};
}

export async function closeRecover(): Promise<Record<string, never>> {
  throw new BizError(CODE_BUSINESS, '当前版本不支持账号找回');
}
