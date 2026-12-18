import type { Db } from '../db.js';
import { BizError, CODE_BUSINESS, CODE_UNREGISTERED } from '../errors.js';
import type { UserRole, UserRow } from '../types.js';

const PALETTE = ['#176B5B', '#367C9C', '#B7791F', '#C34F4F', '#64834B', '#7B6CA8', '#B05F86', '#5C8D89'];

export function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function isoRequired(value: Date | string): string {
  return iso(value) ?? new Date(0).toISOString();
}

export function colorFor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return PALETTE[hash % PALETTE.length] ?? '#CBD8D1';
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === '23505'
  );
}

export async function getUserRow(db: Db, userId: string): Promise<UserRow | null> {
  const res = await db.query<UserRow>(
    'SELECT * FROM desk.users WHERE openid = $1 AND deleted_at IS NULL',
    [userId],
  );
  return res.rows[0] ?? null;
}

export async function requireUser(db: Db, userId: string): Promise<UserRow> {
  const user = await getUserRow(db, userId);
  if (!user) throw new BizError(CODE_UNREGISTERED, '请先完成注册');
  return user;
}

export async function requireAdmin(db: Db, userId: string): Promise<UserRow> {
  const user = await requireUser(db, userId);
  if (user.role !== 'admin') throw new BizError(CODE_BUSINESS, '仅管理员可执行此操作');
  return user;
}

export async function rolesOf(db: Db, userIds: string[]): Promise<Map<string, UserRole>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Map();
  const res = await db.query<{ id: string; role: UserRole }>(
    `SELECT openid AS id, role FROM desk.users
     WHERE openid = ANY($1::varchar[]) AND deleted_at IS NULL`,
    [unique],
  );
  return new Map(res.rows.map((row) => [row.id, row.role]));
}

export async function adminUserIds(db: Db, userIds: string[]): Promise<Set<string>> {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return new Set();
  const res = await db.query<{ id: string }>(
    `SELECT openid AS id FROM desk.users
     WHERE openid = ANY($1::varchar[]) AND role = 'admin' AND deleted_at IS NULL`,
    [unique],
  );
  return new Set(res.rows.map((row) => row.id));
}
