import { mkdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { config } from '../config.js';
import { pool } from '../db.js';
import { sanitizeVoiceNickname } from '../domain.js';
import { BizError, CODE_BUSINESS, CODE_GONE } from '../errors.js';
import { synthesizeClip } from '../tts/edge.js';
import { invalidateClipCache, loadValidatedVoiceClip } from '../voice-stream/mp3.js';
import {
  voiceClipPath,
  voiceNameHash,
  voiceScoreClipPath,
  VOICE_CLIP_KINDS,
  type VoiceClipKind,
} from '../tts/cache.js';
import {
  DEFAULT_VOICE_DIALECT,
  DEFAULT_VOICE_VARIANT,
  VOICE_DIALECT_IDS,
  VOICE_VARIANT_IDS,
  isVoiceDialect,
  isVoiceVariant,
  voiceForDialect,
  type VoiceDialect,
  type VoiceVariant,
} from '../tts/voices.js';
import type {
  RoomVoiceMember,
  RoomVoicesResult,
  SessionRow,
  UserVoiceClipRow,
  VoiceScoreClipRow,
} from '../types.js';
import { getUserRow, isAdminRole, requireUser } from './common.js';
import {
  getActiveMembershipByUser,
  getAnyMembershipByUser,
  listMembers,
  requireSession,
} from './live-core.js';

export interface VoiceClipInput {
  kind?: string | undefined;
  dialect?: string | undefined;
  voiceVariant?: string | undefined;
  score?: number | undefined;
  gameId?: string | undefined;
  userId?: string | undefined;
  nameHash?: string | undefined;
}

export interface RoomVoicesOptions {
  dialect?: string | undefined;
  voiceVariant?: string | undefined;
}

const MIN_SCORE = 1;
const MAX_SCORE = 99;

let voiceQueue: Promise<void> = Promise.resolve();
const pendingUsers = new Set<string>();
const dirtyUsers = new Set<string>();
let scoreJobPending = false;
let scoreJobDirty = false;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resolveVoiceOptions(
  dialectRaw: string | undefined,
  variantRaw: string | undefined,
): { dialect: VoiceDialect; voiceVariant: VoiceVariant } {
  const dialectText =
    dialectRaw === undefined ? DEFAULT_VOICE_DIALECT : dialectRaw.trim();
  if (!isVoiceDialect(dialectText)) {
    throw new BizError(CODE_BUSINESS, '方言参数无效');
  }
  const variantText =
    variantRaw === undefined ? DEFAULT_VOICE_VARIANT : variantRaw.trim();
  if (!isVoiceVariant(variantText)) {
    throw new BizError(CODE_BUSINESS, '音色方案无效');
  }
  return { dialect: dialectText, voiceVariant: variantText };
}

function clipPath(
  userId: string,
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
  kind: VoiceClipKind,
): string {
  return voiceClipPath(config.staticDir, userId, dialect, voiceVariant, kind);
}

function scorePath(
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
  score: number,
): string {
  return voiceScoreClipPath(config.staticDir, dialect, voiceVariant, score);
}

function nameHashOf(
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
  text: string,
): string {
  return voiceNameHash(config.tts.voiceVersion, dialect, voiceVariant, text);
}

function clipText(kind: VoiceClipKind, sanitizedNickname: string): string {
  return kind === 'give' ? `给${sanitizedNickname}` : `收到${sanitizedNickname}`;
}

function scoreText(score: number): string {
  return `${score}分`;
}

async function removeFileIfExists(path: string): Promise<void> {
  invalidateClipCache(path);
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
    invalidateClipCache(path);
  } catch (error) {
    await removeFileIfExists(temp);
    throw error;
  }
}

async function upsertUserClip(input: {
  userId: string;
  dialect: VoiceDialect;
  voiceVariant: VoiceVariant;
  kind: VoiceClipKind;
  sanitized: string;
  nameHash: string;
  status: 'ready' | 'failed';
  path: string;
  bytes: number;
}): Promise<void> {
  await pool.query(
    `INSERT INTO desk.user_voice_clips
       (user_id, dialect, voice_variant, kind, sanitized_name, name_hash,
        voice_version, status, path, bytes, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     ON CONFLICT (user_id, dialect, voice_variant, kind) DO UPDATE SET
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
      input.voiceVariant,
      input.kind,
      input.sanitized,
      input.nameHash,
      config.tts.voiceVersion,
      input.status,
      input.path,
      input.bytes,
    ],
  );
}

async function upsertScoreClip(input: {
  dialect: VoiceDialect;
  voiceVariant: VoiceVariant;
  score: number;
  status: 'ready' | 'failed';
  path: string;
  bytes: number;
}): Promise<void> {
  await pool.query(
    `INSERT INTO desk.voice_score_clips
       (dialect, voice_variant, score, voice_version, status, path, bytes, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (dialect, voice_variant, score) DO UPDATE SET
       voice_version = EXCLUDED.voice_version,
       status = EXCLUDED.status,
       path = EXCLUDED.path,
       bytes = EXCLUDED.bytes,
       updated_at = now()`,
    [
      input.dialect,
      input.voiceVariant,
      input.score,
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

async function userClipRowHealthy(
  row: UserVoiceClipRow | undefined,
  input: {
    userId: string;
    dialect: VoiceDialect;
    voiceVariant: VoiceVariant;
    kind: VoiceClipKind;
    sanitized: string;
    nameHash: string;
  },
): Promise<boolean> {
  if (!row || row.status !== 'ready') return false;
  if (row.voice_version !== config.tts.voiceVersion) return false;
  if (row.sanitized_name !== input.sanitized) return false;
  if (row.name_hash !== input.nameHash) return false;
  const expectedPath = clipPath(
    input.userId,
    input.dialect,
    input.voiceVariant,
    input.kind,
  );
  if (row.path !== expectedPath) return false;
  if (row.bytes <= 0) return false;
  try {
    const info = await stat(expectedPath);
    if (!info.isFile() || info.size !== row.bytes) return false;
    const clip = await loadValidatedVoiceClip(expectedPath);
    return clip.bytes === row.bytes;
  } catch {
    return false;
  }
}

async function scoreClipRowHealthy(
  row: VoiceScoreClipRow | undefined,
  expectedPath: string,
): Promise<boolean> {
  if (!row || row.status !== 'ready') return false;
  if (row.voice_version !== config.tts.voiceVersion) return false;
  if (row.path !== expectedPath || row.bytes <= 0) return false;
  try {
    const info = await stat(expectedPath);
    if (!info.isFile() || info.size !== row.bytes) return false;
    const clip = await loadValidatedVoiceClip(expectedPath);
    return clip.bytes === row.bytes;
  } catch {
    return false;
  }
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
  const existing = new Map(
    existingRes.rows.map((row) => [
      `${row.dialect}:${row.voice_variant}:${row.kind}`,
      row,
    ]),
  );

  for (const voiceVariant of VOICE_VARIANT_IDS) {
    for (const dialect of VOICE_DIALECT_IDS) {
      const nameHash = nameHashOf(dialect, voiceVariant, sanitized);
      for (const kind of VOICE_CLIP_KINDS) {
        const path = clipPath(userId, dialect, voiceVariant, kind);
        const row = existing.get(`${dialect}:${voiceVariant}:${kind}`);
        if (
          await userClipRowHealthy(row, {
            userId,
            dialect,
            voiceVariant,
            kind,
            sanitized,
            nameHash,
          })
        ) {
          continue;
        }
        if (row && row.path !== path) await removeFileIfExists(row.path);
        await removeFileIfExists(path);
        try {
          const buffer = await synthesizeClip(
            clipText(kind, sanitized),
            voiceForDialect(dialect, voiceVariant),
          );
          await writeAtomic(path, buffer);
          await upsertUserClip({
            userId,
            dialect,
            voiceVariant,
            kind,
            sanitized,
            nameHash,
            status: 'ready',
            path,
            bytes: buffer.length,
          });
        } catch (error) {
          await removeFileIfExists(path);
          await upsertUserClip({
            userId,
            dialect,
            voiceVariant,
            kind,
            sanitized,
            nameHash,
            status: 'failed',
            path,
            bytes: 0,
          });
          console.error('[voice] 昵称语音生成失败', {
            userId,
            dialect,
            voiceVariant,
            kind,
            error: errorMessage(error),
          });
        }
      }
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

async function ensureScoreClip(
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
  score: number,
  existing: VoiceScoreClipRow | undefined,
): Promise<void> {
  const path = scorePath(dialect, voiceVariant, score);
  if (await scoreClipRowHealthy(existing, path)) {
    return;
  }
  if (existing && existing.path !== path) await removeFileIfExists(existing.path);
  await removeFileIfExists(path);
  try {
    const buffer = await synthesizeClip(
      scoreText(score),
      voiceForDialect(dialect, voiceVariant),
    );
    await writeAtomic(path, buffer);
    await upsertScoreClip({
      dialect,
      voiceVariant,
      score,
      status: 'ready',
      path,
      bytes: buffer.length,
    });
  } catch (error) {
    await removeFileIfExists(path);
    await upsertScoreClip({
      dialect,
      voiceVariant,
      score,
      status: 'failed',
      path,
      bytes: 0,
    });
    console.error('[voice] 分值语音生成失败', {
      dialect,
      voiceVariant,
      score,
      error: errorMessage(error),
    });
  }
}

async function generateScoreVoiceClipsFor(
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
): Promise<void> {
  const existingRes = await pool.query<VoiceScoreClipRow>(
    'SELECT * FROM desk.voice_score_clips WHERE dialect = $1 AND voice_variant = $2',
    [dialect, voiceVariant],
  );
  const existing = new Map(
    existingRes.rows.map((row) => [Number(row.score), row]),
  );
  for (let score = MIN_SCORE; score <= MAX_SCORE; score += 1) {
    await ensureScoreClip(dialect, voiceVariant, score, existing.get(score));
  }
}

export async function generateAllScoreVoiceClips(): Promise<void> {
  for (const voiceVariant of VOICE_VARIANT_IDS) {
    for (const dialect of VOICE_DIALECT_IDS) {
      await generateScoreVoiceClipsFor(dialect, voiceVariant);
    }
  }
}

export function scheduleScoreVoiceClips(): void {
  if (!config.tts.enabled) return;
  if (scoreJobPending) {
    scoreJobDirty = true;
    return;
  }
  scoreJobPending = true;
  voiceQueue = voiceQueue
    .then(() => generateAllScoreVoiceClips())
    .catch((error) => {
      console.error('[voice] 分值语音任务失败', { error: errorMessage(error) });
    })
    .finally(() => {
      scoreJobPending = false;
      if (scoreJobDirty) {
        scoreJobDirty = false;
        scheduleScoreVoiceClips();
      }
    });
}

export async function waitForVoiceJobs(): Promise<void> {
  let current: Promise<void>;
  do {
    current = voiceQueue;
    await current;
  } while (current !== voiceQueue);
}

async function requireGameAccess(viewerId: string, gameId: string): Promise<SessionRow> {
  const gameRes = await pool.query<SessionRow>(
    'SELECT * FROM desk.sessions WHERE id = $1',
    [gameId],
  );
  const game = requireSession(gameRes.rows[0] ?? null);
  const viewer = await requireUser(pool, viewerId);
  if (!isAdminRole(viewer.role)) {
    if (game.status === 1) {
      const active = await getActiveMembershipByUser(pool, gameId, viewerId);
      if (!active) throw new BizError(CODE_GONE, '你已不在该对局中');
    } else {
      const any = await getAnyMembershipByUser(pool, gameId, viewerId);
      if (!any) throw new BizError(CODE_GONE, '对局不存在或无权访问');
    }
  }
  return game;
}

async function readyScores(
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
): Promise<number[]> {
  const res = await pool.query<VoiceScoreClipRow>(
    `SELECT * FROM desk.voice_score_clips
     WHERE dialect = $1 AND voice_variant = $2 AND status = 'ready'
     ORDER BY score ASC`,
    [dialect, voiceVariant],
  );
  const scores: number[] = [];
  for (const row of res.rows) {
    const score = Number(row.score);
    if (!Number.isInteger(score) || score < MIN_SCORE || score > MAX_SCORE) continue;
    if (row.voice_version !== config.tts.voiceVersion) continue;
    const expectedPath = scorePath(dialect, voiceVariant, score);
    if (row.path !== expectedPath || row.bytes <= 0) continue;
    if (!(await scoreClipRowHealthy(row, expectedPath))) continue;
    scores.push(score);
  }
  return scores;
}

export async function getRoomVoices(
  viewerId: string,
  gameId: string,
  dialectRaw?: string,
  voiceVariantRaw?: string,
): Promise<RoomVoicesResult> {
  const { dialect, voiceVariant } = resolveVoiceOptions(dialectRaw, voiceVariantRaw);
  await requireGameAccess(viewerId, gameId);
  const members = await listMembers(pool, gameId, true);
  const candidates = members.filter(
    (member) => member.kind === 'player' && member.user_id !== null,
  );
  const ids = [...new Set(candidates.map((member) => member.user_id as string))];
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
        `SELECT * FROM desk.user_voice_clips
         WHERE user_id = ANY($1::varchar[]) AND dialect = $2 AND voice_variant = $3`,
        [ids, dialect, voiceVariant],
      )
    : { rows: [] as UserVoiceClipRow[] };
  const clips = new Map(
    clipsRes.rows.map((row) => [`${row.user_id}:${row.kind}`, row]),
  );

  const result: RoomVoiceMember[] = [];
  for (const member of candidates) {
    if (member.user_id === null) continue;
    const memberUserId = member.user_id;
    const nickname = users.get(memberUserId);
    if (!nickname) continue;
    const sanitized = sanitizeVoiceNickname(nickname);
    if (!sanitized) continue;
    const nameHash = nameHashOf(dialect, voiceVariant, sanitized);
    const giveAvailable = await userClipRowHealthy(clips.get(`${memberUserId}:give`), {
      userId: memberUserId,
      dialect,
      voiceVariant,
      kind: 'give',
      sanitized,
      nameHash,
    });
    const receiveAvailable = await userClipRowHealthy(
      clips.get(`${memberUserId}:receive`),
      {
        userId: memberUserId,
        dialect,
        voiceVariant,
        kind: 'receive',
        sanitized,
        nameHash,
      },
    );
    if (!giveAvailable || !receiveAvailable) scheduleUserVoice(memberUserId);
    result.push({ userId: memberUserId, nameHash, giveAvailable, receiveAvailable });
  }

  const scores = await readyScores(dialect, voiceVariant);
  if (scores.length < MAX_SCORE - MIN_SCORE + 1) scheduleScoreVoiceClips();
  return {
    voiceVersion: config.tts.voiceVersion,
    voiceVariant,
    scores,
    members: result,
  };
}

async function readClipBuffer(path: string): Promise<Buffer> {
  try {
    const clip = await loadValidatedVoiceClip(path);
    if (clip.frames.length === 0) throw new Error('empty voice clip');
    return Buffer.concat(clip.frames);
  } catch {
    throw new BizError(CODE_BUSINESS, '语音缓存不可用');
  }
}

async function getScoreClip(
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
  score: number,
): Promise<{ buffer: Buffer; contentType: string }> {
  const expectedPath = scorePath(dialect, voiceVariant, score);
  const res = await pool.query<VoiceScoreClipRow>(
    `SELECT * FROM desk.voice_score_clips
     WHERE dialect = $1 AND voice_variant = $2 AND score = $3`,
    [dialect, voiceVariant, score],
  );
  const row = res.rows[0];
  if (!(await scoreClipRowHealthy(row, expectedPath))) {
    scheduleScoreVoiceClips();
    throw new BizError(CODE_BUSINESS, '语音缓存不可用');
  }
  try {
    return { buffer: await readClipBuffer(expectedPath), contentType: 'audio/mpeg' };
  } catch (error) {
    scheduleScoreVoiceClips();
    throw error;
  }
}

async function getUserVoiceClip(
  viewerId: string,
  gameId: string,
  targetUserId: string,
  dialect: VoiceDialect,
  voiceVariant: VoiceVariant,
  kind: VoiceClipKind,
  nameHashRaw: string,
): Promise<{ buffer: Buffer; contentType: string }> {
  await requireGameAccess(viewerId, gameId);
  const membership = await getAnyMembershipByUser(pool, gameId, targetUserId);
  if (!membership) throw new BizError(CODE_BUSINESS, '用户不在该对局中');
  const user = await getUserRow(pool, targetUserId);
  if (!user) throw new BizError(CODE_BUSINESS, '语音缓存不可用');
  const sanitized = sanitizeVoiceNickname(user.nickname);
  if (!sanitized) throw new BizError(CODE_BUSINESS, '语音缓存不可用');
  const expectedHash = nameHashOf(dialect, voiceVariant, sanitized);
  if (nameHashRaw !== expectedHash) {
    scheduleUserVoice(targetUserId);
    throw new BizError(CODE_BUSINESS, '语音缓存不可用');
  }
  const res = await pool.query<UserVoiceClipRow>(
    `SELECT * FROM desk.user_voice_clips
     WHERE user_id = $1 AND dialect = $2 AND voice_variant = $3 AND kind = $4`,
    [targetUserId, dialect, voiceVariant, kind],
  );
  const row = res.rows[0];
  if (
    !(await userClipRowHealthy(row, {
      userId: targetUserId,
      dialect,
      voiceVariant,
      kind,
      sanitized,
      nameHash: expectedHash,
    }))
  ) {
    scheduleUserVoice(targetUserId);
    throw new BizError(CODE_BUSINESS, '语音缓存不可用');
  }
  const expectedPath = clipPath(targetUserId, dialect, voiceVariant, kind);
  try {
    return { buffer: await readClipBuffer(expectedPath), contentType: 'audio/mpeg' };
  } catch (error) {
    scheduleUserVoice(targetUserId);
    throw error;
  }
}

export async function getClip(
  viewerId: string,
  input: VoiceClipInput,
): Promise<{ buffer: Buffer; contentType: string }> {
  await requireUser(pool, viewerId);
  const { dialect, voiceVariant } = resolveVoiceOptions(
    input.dialect,
    input.voiceVariant,
  );
  const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
  if (kind === 'score') {
    const score = input.score;
    if (
      typeof score !== 'number' ||
      !Number.isInteger(score) ||
      score < MIN_SCORE ||
      score > MAX_SCORE
    ) {
      throw new BizError(CODE_BUSINESS, '分值参数无效');
    }
    return getScoreClip(dialect, voiceVariant, score);
  }
  if (kind === 'give' || kind === 'receive') {
    const gameId = input.gameId?.trim() ?? '';
    const targetUserId = input.userId?.trim() ?? '';
    const nameHash = input.nameHash?.trim() ?? '';
    if (!gameId) throw new BizError(CODE_BUSINESS, '缺少对局参数');
    if (!targetUserId) throw new BizError(CODE_BUSINESS, '缺少用户参数');
    if (!nameHash) throw new BizError(CODE_BUSINESS, '缺少昵称哈希');
    return getUserVoiceClip(
      viewerId,
      gameId,
      targetUserId,
      dialect,
      voiceVariant,
      kind,
      nameHash,
    );
  }
  throw new BizError(CODE_BUSINESS, '语音片段类型无效');
}
