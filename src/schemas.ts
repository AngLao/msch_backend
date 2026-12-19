import { z } from 'zod';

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

export const loginSchema = z.object({
  code: z.string().min(1, '缺少登录凭证'),
});

export const registerSchema = z.object({
  nickname: z.string().max(100, '昵称过长'),
  code: z.string().min(1, '缺少登录凭证'),
}).strict();

export const updateUserSchema = z.object({
  nickname: z.string().max(100, '昵称过长'),
}).strict();

export const uploadAvatarSchema = z.object({
  data: z.string().min(1, '缺少图片数据'),
});

export const emptySchema = z.object({});

export const roomNoSchema = z.object({
  roomNo: z.coerce.number().int('房间编号无效').min(1, '房间编号无效').max(32767, '房间编号无效'),
});

export const liveGameSchema = z.object({
  gameId: idSchema,
});

export const liveJoinSchema = z.object({
  gameId: idSchema.optional(),
  roomNo: z.coerce.number().int('房间编号无效').min(1, '房间编号无效').max(32767, '房间编号无效').optional(),
});

export const giveScoreSchema = z.object({
  gameId: idSchema,
  receiverMemberId: z.string().trim().min(1, '请选择收分人').max(64, '参数过长'),
  score: z.number().int('分数须为整数'),
  opId: z.string().trim().min(1, '缺少幂等键').max(64, '参数过长'),
}).strict();

export const refundScoreSchema = z.object({
  gameId: idSchema,
  eventId: decimalSchema.refine((value) => value !== '0', '缺少事件编号'),
  opId: z.string().trim().min(1, '缺少幂等键').max(64, '参数过长'),
}).strict();

const voiceDialectSchema = z
  .string()
  .trim()
  .min(1, '方言参数无效')
  .max(16, '方言参数过长')
  .optional();
const voiceVariantSchema = z
  .string()
  .trim()
  .min(1, '音色方案无效')
  .max(16, '音色方案过长')
  .optional();

export const roomVoicesSchema = z.object({
  gameId: idSchema,
  dialect: voiceDialectSchema,
  voiceVariant: voiceVariantSchema,
});

export const voiceClipSchema = z.object({
  dialect: voiceDialectSchema,
  voiceVariant: voiceVariantSchema,
  kind: z.string().trim().min(1, '缺少片段类型').max(16, '片段类型无效'),
  score: z.number().int('分值参数无效').optional(),
  gameId: idSchema.optional(),
  userId: z.string().trim().min(1, '缺少用户参数').max(64, '参数过长').optional(),
  nameHash: z.string().trim().min(1, '缺少昵称哈希').max(128, '参数过长').optional(),
});

const voiceStreamModeSchema = z
  .string()
  .trim()
  .min(1, '模式参数无效')
  .max(16, '模式参数无效')
  .refine((value) => value === 'broadcast' || value === 'preview', '模式参数无效');

export const voiceStreamStartSchema = z.object({
  dialect: z.string().trim().min(1, '方言参数无效').max(16, '方言参数过长'),
  voiceVariant: voiceVariantSchema,
  mode: voiceStreamModeSchema,
  preview: z.boolean().optional(),
}).strict();

export const voiceStreamStopSchema = z.object({
  streamId: z.string().trim().min(1, '缺少流标识').max(64, '参数过长'),
}).strict();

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
  toOnlookerMemberIds: z.array(z.string().max(64, '参数过长')).default([]),
  toPlayerMemberIds: z.array(z.string().max(64, '参数过长')).default([]),
}).strict();

export const kickOutMembersSchema = z.object({
  gameId: idSchema,
  memberIds: z.array(z.string().max(64, '参数过长')).min(1, '请选择要踢出的玩家'),
}).strict();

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
  roomNo: z.coerce.number().int('房间编号无效').min(1, '房间编号无效').max(32767, '房间编号无效').optional(),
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
