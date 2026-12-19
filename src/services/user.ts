import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { signToken } from '../auth.js';
import { config } from '../config.js';
import { pool, withTransaction } from '../db.js';
import {
  detectImageType,
  MAX_AVATAR_BYTES,
  requireNickname,
} from '../domain.js';
import { BizError, CODE_BUSINESS, CODE_UNREGISTERED } from '../errors.js';
import { newId } from '../ids.js';
import type { UserRole, UserRow } from '../types.js';
import { isUniqueViolation, requireUser } from './common.js';
import { scheduleUserVoice } from './voice.js';
import { code2Openid } from '../wechat.js';
import { voiceStream } from '../voice-stream/manager.js';

export interface PublicUser {
  _id: string;
  nickname: string;
  avatarUrl: string | null;
  role: UserRole;
}

function toPublicUser(row: UserRow): PublicUser {
  return {
    _id: row.id,
    nickname: row.nickname,
    avatarUrl: row.avatar_url,
    role: row.role,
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
    const refs = await pool.query(
      'SELECT 1 FROM desk.session_members WHERE avatar_url = $1 LIMIT 1',
      [url],
    );
    if ((refs.rowCount ?? 0) > 0) return;
  } catch {
    // 无法确认历史引用时保守保留文件，避免历史头像变成死链
    return;
  }
  try {
    await unlink(join(config.staticDir, 'avatars', name));
  } catch {
    // 旧头像清理失败不影响主流程
  }
}

export async function login(code: string): Promise<{ jwttoken: string; memberId: string }> {
  const openid = await code2Openid(code);
  const res = await pool.query<UserRow>(
    'SELECT * FROM desk.users WHERE openid = $1 AND deleted_at IS NULL',
    [openid],
  );
  const user = res.rows[0];
  if (!user) throw new BizError(CODE_UNREGISTERED, '请先完成注册');
  return { jwttoken: await signToken(user.id), memberId: user.id };
}

export async function register(input: {
  nickname: string;
  code: string;
}): Promise<Record<string, never>> {
  const nickname = requireNickname(input.nickname);
  const openid = await code2Openid(input.code);

  const existing = await pool.query<{ id: string }>(
    'SELECT id FROM desk.users WHERE openid = $1 AND deleted_at IS NULL',
    [openid],
  );
  if (existing.rowCount && existing.rowCount > 0) {
    throw new BizError(CODE_BUSINESS, '该微信已注册，请直接登录');
  }

  const id = newId();
  try {
    await pool.query(
      `INSERT INTO desk.users (id, openid, nickname)
       VALUES ($1, $2, $3)`,
      [id, openid, nickname],
    );
  } catch (error) {
    if (isUniqueViolation(error)) {
      throw new BizError(CODE_BUSINESS, '该微信已注册，请直接登录');
    }
    throw error;
  }
  scheduleUserVoice(id);
  return {};
}

export async function getUserInfo(userId: string): Promise<PublicUser> {
  return toPublicUser(await requireUser(pool, userId));
}

export async function updateUserInfo(
  userId: string,
  input: { nickname: string },
): Promise<Record<string, never>> {
  const nickname = requireNickname(input.nickname);
  const changed = await withTransaction(async (client) => {
    const current = await requireUser(client, userId);
    const res = await client.query(
      `UPDATE desk.users
       SET nickname = $2,
           updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL`,
      [userId, nickname],
    );
    if (res.rowCount === 0) throw new BizError(CODE_UNREGISTERED, '请先完成注册');
    if (current.nickname !== nickname) {
      await client.query(
        `UPDATE desk.session_members m
         SET name = $2
         FROM desk.sessions s
         WHERE m.session_id = s.id
           AND m.user_id = $1
           AND m.state = 'active'
           AND s.status = 1`,
        [userId, nickname],
      );
      return true;
    }
    return false;
  });
  if (changed) scheduleUserVoice(userId);
  return {};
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
    await withTransaction(async (client) => {
      const res = await client.query(
        'UPDATE desk.users SET avatar_url = $2, updated_at = now() WHERE id = $1 AND deleted_at IS NULL',
        [userId, url],
      );
      if (res.rowCount === 0) throw new BizError(CODE_UNREGISTERED, '请先完成注册');
      await client.query(
        `UPDATE desk.session_members m
         SET avatar_url = $2
         FROM desk.sessions s
         WHERE m.session_id = s.id
           AND m.user_id = $1
           AND m.state = 'active'
           AND s.status = 1`,
        [userId, url],
      );
    });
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
  await withTransaction(async (client) => {
    const locked = await client.query<{ id: string }>(
      'SELECT id FROM desk.users WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
      [userId],
    );
    if (!locked.rows[0]) throw new BizError(CODE_UNREGISTERED, '请先完成注册');
    const activeInRoom = await client.query(
      `SELECT 1
       FROM desk.session_members m
       JOIN desk.sessions s ON s.id = m.session_id
       WHERE m.user_id = $1
         AND m.kind IN ('player', 'onlooker')
         AND m.state = 'active'
         AND s.status = 1
       LIMIT 1`,
      [userId],
    );
    if ((activeInRoom.rowCount ?? 0) > 0) {
      throw new BizError(CODE_BUSINESS, '正在房间内，请先离开当前房间后再注销');
    }
    const activeMaster = await client.query(
      'SELECT 1 FROM desk.sessions WHERE master_id = $1 AND status = 1 LIMIT 1',
      [userId],
    );
    if ((activeMaster.rowCount ?? 0) > 0) {
      throw new BizError(CODE_BUSINESS, '正在房间内，请先结束当前场次或转移桌主后再注销');
    }
    await client.query(
      `UPDATE desk.users
       SET deleted_at = now(),
           updated_at = now()
       WHERE id = $1 AND deleted_at IS NULL`,
      [userId],
    );
  });
  voiceStream.closeUser(userId);
  return {};
}
