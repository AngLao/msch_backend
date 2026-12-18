import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { pool } from '../db.js';
import { sanitizeVoiceNickname } from '../domain.js';
import { BizError, CODE_BUSINESS, CODE_GONE } from '../errors.js';
import { synthesizeClip } from '../tts/edge.js';
import {
  VOICE_DIALECT_IDS,
  isVoiceDialect,
  voiceForDialect,
  type VoiceDialect,
} from '../tts/voices.js';
import type {
  LiveGameRow,
  RoomVoiceMember,
  RoomVoicesResult,
  UserVoiceClipRow,
} from '../types.js';
import { getUserRow, requireUser } from './common.js';
import { getLiveMembership, listLiveMembers, requireLiveGame } from './live-core.js';

let voiceQueue: Promise<void> = Promise.resolve();
const pendingUsers = new Set<string>();
const dirtyUsers = new Set<string>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeUserId(userId: string): string {
  const cleaned = userId.replace(/[^A-Za-z0-9_-]/g, '');
  if (!cleaned || cleaned !== userId) throw new Error('无效的用户标识');
  return cleaned;
}

function clipPath(userId: string, dialect: VoiceDialect): string {
  return join(config.staticDir, 'voice', dialect, `${safeUserId(userId)}.mp3`);
}

function nameHashOf(dialect: VoiceDialect, text: string): string {
  return createHash('sha256')
    .update(`${config.tts.voiceVersion}\n${dialect}\n${text}`)
    .digest('hex');
}

async function removeFileIfExists(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // 文件不存在时忽略
  }
}

async function writeAtomic(path: string, buffer: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, buffer);
    await rename(temp, path);
  } catch (error) {
    await removeFileIfExists(temp);
    throw error;
  }
}

async function upsertClip(input: {
  userId: string;
  dialect: VoiceDialect;
  sanitized: string;
  nameHash: string;
  status: 'ready' | 'failed';
  path: string;
  bytes: number;
}): Promise<void> {
  await pool.query(
    `INSERT INTO desk.user_voice_clips
       (user_id, dialect, sanitized_name, name_hash, voice_version, status, path, bytes, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
     ON CONFLICT (user_id, dialect) DO UPDATE SET
       sanitized_name = EXCLUDED.sanitized_name,
       name_hash = EXCLUDED.name_hash,
       voice_version = EXCLUDED.voice_version,
       status = EXCLUDED.status,
       path = EXCLUDED.path,
       bytes = EXCLUDED.bytes,
       updated_at = now()`,
    [
      input.userId,
      input.dialect,
      input.sanitized,
      input.nameHash,
      config.tts.voiceVersion,
      input.status,
      input.path,
      input.bytes,
    ],
  );
}

async function deleteUserVoice(userId: string): Promise<void> {
  const res = await pool.query<UserVoiceClipRow>(
    'SELECT * FROM desk.user_voice_clips WHERE user_id = $1',
    [userId],
  );
  for (const row of res.rows) {
    await removeFileIfExists(row.path);
  }
  await pool.query('DELETE FROM desk.user_voice_clips WHERE user_id = $1', [userId]);
}

export async function generateUserVoice(userId: string): Promise<void> {
  const user = await getUserRow(pool, userId);
  if (!user) {
    await deleteUserVoice(userId);
    return;
  }
  const sanitized = sanitizeVoiceNickname(user.nickname);
  if (!sanitized) {
    await deleteUserVoice(userId);
    return;
  }
  const existingRes = await pool.query<UserVoiceClipRow>(
    'SELECT * FROM desk.user_voice_clips WHERE user_id = $1',
    [userId],
  );
  const existing = new Map(existingRes.rows.map((row) => [row.dialect, row]));

  for (const dialect of VOICE_DIALECT_IDS) {
    const nameHash = nameHashOf(dialect, sanitized);
    const path = clipPath(userId, dialect);
    const row = existing.get(dialect);
    if (
      row &&
      row.sanitized_name === sanitized &&
      row.name_hash === nameHash &&
      row.voice_version === config.tts.voiceVersion &&
      row.status === 'ready' &&
      row.path === path &&
      existsSync(path)
    ) {
      continue;
    }
    if (row && row.path !== path) await removeFileIfExists(row.path);
    await removeFileIfExists(path);
    try {
      const buffer = await synthesizeClip(sanitized, voiceForDialect(dialect));
      await writeAtomic(path, buffer);
      await upsertClip({
        userId,
        dialect,
        sanitized,
        nameHash,
        status: 'ready',
        path,
        bytes: buffer.length,
      });
    } catch (error) {
      await removeFileIfExists(path);
      await upsertClip({
        userId,
        dialect,
        sanitized,
        nameHash,
        status: 'failed',
        path,
        bytes: 0,
      });
      console.error('[voice] 昵称语音生成失败', { userId, dialect, error: errorMessage(error) });
    }
  }
}

export function scheduleUserVoice(userId: string): void {
  if (!config.tts.enabled) return;
  if (pendingUsers.has(userId)) {
    dirtyUsers.add(userId);
    return;
  }
  pendingUsers.add(userId);
  voiceQueue = voiceQueue
    .then(() => generateUserVoice(userId))
    .catch((error) => {
      console.error('[voice] 昵称语音任务失败', { userId, error: errorMessage(error) });
    })
    .finally(() => {
      pendingUsers.delete(userId);
      if (dirtyUsers.delete(userId)) scheduleUserVoice(userId);
    });
}

export function waitForVoiceJobs(): Promise<void> {
  return voiceQueue;
}

async function requireGameAccess(viewerId: string, gameId: string): Promise<LiveGameRow> {
  const gameRes = await pool.query<LiveGameRow>(
    'SELECT * FROM desk.live_games WHERE id = $1',
    [gameId],
  );
  const game = requireLiveGame(gameRes.rows[0] ?? null);
  const viewer = await requireUser(pool, viewerId);
  const membership = await getLiveMembership(pool, gameId, viewerId);
  if (viewer.role !== 'admin') {
    if (!membership) throw new BizError(CODE_GONE, '对局不存在或无权访问');
    if (game.status === 1 && membership.left_at !== null) {
      throw new BizError(CODE_GONE, '你已不在该对局中');
    }
  }
  return game;
}

export async function getRoomVoices(
  viewerId: string,
  gameId: string,
  dialectRaw: string,
): Promise<RoomVoicesResult> {
  if (!isVoiceDialect(dialectRaw)) throw new BizError(CODE_BUSINESS, '方言参数无效');
  const dialect = dialectRaw;
  await requireGameAccess(viewerId, gameId);
  const members = await listLiveMembers(pool, gameId, true);
  const candidates = members.filter(
    (member) => !member.is_onlooker && !member.is_tai_ban && !member.is_virtual,
  );
  const ids = candidates.map((member) => member.user_id);
  const usersRes = ids.length
    ? await pool.query<{ id: string; nickname: string }>(
        `SELECT id, nickname FROM desk.users
         WHERE id = ANY($1::varchar[]) AND deleted_at IS NULL`,
        [ids],
      )
    : { rows: [] as Array<{ id: string; nickname: string }> };
  const users = new Map(usersRes.rows.map((row) => [row.id, row.nickname]));
  const clipsRes = ids.length
    ? await pool.query<UserVoiceClipRow>(
        'SELECT * FROM desk.user_voice_clips WHERE user_id = ANY($1::varchar[]) AND dialect = $2',
        [ids, dialect],
      )
    : { rows: [] as UserVoiceClipRow[] };
  const clips = new Map(clipsRes.rows.map((row) => [row.user_id, row]));

  const result: RoomVoiceMember[] = [];
  for (const member of candidates) {
    const nickname = users.get(member.user_id);
    if (!nickname) continue;
    const sanitized = sanitizeVoiceNickname(nickname);
    if (!sanitized) continue;
    const nameHash = nameHashOf(dialect, sanitized);
    const row = clips.get(member.user_id);
    const expectedPath = clipPath(member.user_id, dialect);
    const available = Boolean(
      row &&
        row.status === 'ready' &&
        row.name_hash === nameHash &&
        row.voice_version === config.tts.voiceVersion &&
        row.path === expectedPath &&
        existsSync(expectedPath),
    );
    if (!available) scheduleUserVoice(member.user_id);
    result.push({ userId: member.user_id, nameHash, available });
  }
  return { voiceVersion: config.tts.voiceVersion, members: result };
}

export async function getUserVoiceClip(
  viewerId: string,
  gameId: string,
  targetUserId: string,
  dialectRaw: string,
): Promise<{ buffer: Buffer; contentType: string }> {
  if (!isVoiceDialect(dialectRaw)) throw new BizError(CODE_BUSINESS, '方言参数无效');
  const dialect = dialectRaw;
  await requireGameAccess(viewerId, gameId);
  const membership = await getLiveMembership(pool, gameId, targetUserId);
  if (!membership) throw new BizError(CODE_BUSINESS, '用户不在该对局中');
  const user = await getUserRow(pool, targetUserId);
  if (!user) throw new BizError(CODE_BUSINESS, '语音缓存不可用');
  const sanitized = sanitizeVoiceNickname(user.nickname);
  if (!sanitized) throw new BizError(CODE_BUSINESS, '语音缓存不可用');
  const expectedHash = nameHashOf(dialect, sanitized);
  const res = await pool.query<UserVoiceClipRow>(
    'SELECT * FROM desk.user_voice_clips WHERE user_id = $1 AND dialect = $2',
    [targetUserId, dialect],
  );
  const row = res.rows[0];
  if (
    !row ||
    row.status !== 'ready' ||
    row.name_hash !== expectedHash ||
    row.voice_version !== config.tts.voiceVersion
  ) {
    scheduleUserVoice(targetUserId);
    throw new BizError(CODE_BUSINESS, '语音缓存不可用');
  }
  try {
    const buffer = await readFile(row.path);
    if (buffer.length === 0) throw new Error('empty voice clip');
    return { buffer, contentType: 'audio/mpeg' };
  } catch {
    scheduleUserVoice(targetUserId);
    throw new BizError(CODE_BUSINESS, '语音缓存不可用');
  }
}
