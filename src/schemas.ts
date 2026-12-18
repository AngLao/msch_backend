import { z } from 'zod';
import { OPENID_PATTERN } from './domain.js';

const idSchema = z.string().trim().min(1, '缺少对局参数').max(64, '参数过长');
const decimalSchema = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,18})$/, '游标格式不正确');

function isIsoDateTime(value: string): boolean {
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

const isoDateTimeSchema = z
  .string()
  .refine(isIsoDateTime, '时间格式不正确');

const openidSchema = z
  .string()
  .regex(OPENID_PATTERN, '用户标识无效');

export const loginSchema = z.object({
  code: z.string().min(1, '缺少登录凭证'),
});

export const registerSchema = z.object({
  nickname: z.string().max(100, '昵称过长'),
  avatarUrl: z.string().max(512, '头像地址过长').default(''),
  code: z.string().min(1, '缺少登录凭证'),
});

export const updateUserSchema = z.object({
  nickname: z.string().max(100, '昵称过长'),
  avatarUrl: z.string().max(512, '头像地址过长').default(''),
  province: z.string().max(64, '省份过长').optional(),
  city: z.string().max(64, '城市过长').optional(),
});

export const uploadAvatarSchema = z.object({
  data: z.string().min(1, '缺少图片数据'),
});

export const getProfilesSchema = z.object({
  openids: z
    .array(openidSchema)
    .min(1, '缺少用户标识')
    .max(100, '一次最多查询 100 个用户'),
});

export const emptySchema = z.object({});

export const roomNoSchema = z.object({
  roomNo: z.coerce.number().int('房间编号无效').min(1, '房间编号无效').max(3, '房间编号无效'),
});

export const liveGameSchema = z.object({
  gameId: idSchema,
});

export const liveJoinSchema = z.object({
  gameId: idSchema.optional(),
  roomNo: z.coerce.number().int('房间编号无效').min(1, '房间编号无效').max(3, '房间编号无效').optional(),
});

export const giveScoreSchema = z.object({
  gameId: idSchema,
  receiverId: z.string().trim().min(1, '请选择收分人').max(64, '参数过长'),
  score: z.number().int('分数须为整数'),
  opId: z.string().trim().max(64, '参数过长').optional(),
});

export const refundScoreSchema = z.object({
  gameId: idSchema,
  recordId: z.string().trim().min(1, '缺少流水编号').max(64, '参数过长'),
});

export const roomVoicesSchema = z.object({
  gameId: idSchema,
  dialect: z.string().trim().min(1, '缺少方言参数').max(16, '方言参数过长'),
});

export const voiceClipSchema = z.object({
  gameId: idSchema,
  userId: z.string().trim().min(1, '缺少用户参数').max(64, '参数过长'),
  dialect: z.string().trim().min(1, '缺少方言参数').max(16, '方言参数过长'),
});

export const updateGameNameSchema = z.object({
  gameId: idSchema,
  gameName: z.string().max(100, '名称过长'),
});

export const shiftMasterSchema = z.object({
  gameId: idSchema,
  newMasterId: z.string().trim().min(1, '请选择新桌主').max(64, '参数过长'),
});

export const setOnlookerSchema = z.object({
  gameId: idSchema,
  isOnlooker: z.array(z.string().max(64, '参数过长')).default([]),
  notOnlooker: z.array(z.string().max(64, '参数过长')).default([]),
});

export const kickOutMembersSchema = z.object({
  gameId: idSchema,
  kickIdArr: z.array(z.string().max(64, '参数过长')).min(1, '请选择要踢出的玩家'),
});

export const historySyncSchema = z.object({
  cursor: decimalSchema.optional(),
  snapshotCursor: decimalSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export const setVisibilitySchema = z.object({
  gameId: idSchema,
  visible: z.boolean(),
});

export const adminHistoryListSchema = z.object({
  roomNo: z.coerce.number().int('房间编号无效').min(1, '房间编号无效').max(3, '房间编号无效').optional(),
  endedFrom: isoDateTimeSchema.optional(),
  endedTo: isoDateTimeSchema.optional(),
  userId: z.string().trim().min(1, '用户参数无效').max(64, '参数过长').optional(),
  minScore: z.number().int().min(-2147483648).max(2147483647).optional(),
  maxScore: z.number().int().min(-2147483648).max(2147483647).optional(),
  beforeCompletionSeq: decimalSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

export const adminHistoryUsersSchema = z.object({
  beforeCreateTime: isoDateTimeSchema.optional(),
  beforeUserId: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});
