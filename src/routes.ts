import { ZodError, type ZodType } from 'zod';
import { BizError, CODE_AUTH, CODE_BUSINESS } from './errors.js';
import {
  adminHistoryListSchema,
  adminHistoryUsersSchema,
  emptySchema,
  giveScoreSchema,
  historySyncSchema,
  kickOutMembersSchema,
  liveGameSchema,
  liveJoinSchema,
  loginSchema,
  refundScoreSchema,
  registerSchema,
  roomNoSchema,
  roomVoicesSchema,
  setOnlookerSchema,
  setVisibilitySchema,
  shiftMasterSchema,
  updateGameNameSchema,
  updateUserSchema,
  uploadAvatarSchema,
  voiceClipSchema,
  voiceStreamStartSchema,
  voiceStreamStopSchema,
} from './schemas.js';
import * as adminHistoryService from './services/admin-history.js';
import * as historyService from './services/history.js';
import * as liveEndService from './services/live-end.js';
import * as liveManageService from './services/live-manage.js';
import * as liveQueryService from './services/live-query.js';
import * as liveScoreService from './services/live-score.js';
import * as userService from './services/user.js';
import * as voiceService from './services/voice.js';
import { voiceStream } from './voice-stream/manager.js';

export interface RpcResponse {
  code: number;
  msg: string;
  data: unknown;
  encoding?: 'base64';
}

interface RpcMethod {
  auth: boolean;
  binary: boolean;
  execute: (
    userId: string,
    data: Record<string, unknown>,
    clientIp: string | null,
  ) => Promise<unknown>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defineMethod<TBody>(
  options: { auth?: boolean; binary?: boolean; schema: ZodType<TBody> },
  handler: (context: { userId: string; data: TBody; clientIp: string | null }) => Promise<unknown>,
): RpcMethod {
  return {
    auth: options.auth ?? true,
    binary: options.binary ?? false,
    execute: async (userId, data, clientIp) => {
      const parsed = options.schema.parse(data) as TBody;
      return handler({ userId, data: parsed, clientIp });
    },
  };
}

const methods = new Map<string, RpcMethod>();

function register<TBody>(
  path: string,
  options: { auth?: boolean; binary?: boolean; schema: ZodType<TBody> },
  handler: (context: { userId: string; data: TBody; clientIp: string | null }) => Promise<unknown>,
): void {
  methods.set(path, defineMethod(options, handler));
}

register('/user/login', { auth: false, schema: loginSchema }, ({ data }) =>
  userService.login(data.code),
);
register('/user/register', { auth: false, schema: registerSchema }, ({ data }) =>
  userService.register(data),
);
register('/user/getUserInfo', { schema: emptySchema }, ({ userId }) =>
  userService.getUserInfo(userId),
);
register('/user/updateUserInfo', { schema: updateUserSchema }, ({ userId, data }) =>
  userService.updateUserInfo(userId, data),
);
register('/user/uploadAvatar', { schema: uploadAvatarSchema }, ({ userId, data }) =>
  userService.uploadAvatar(userId, data.data),
);
register('/user/logOff', { schema: emptySchema }, ({ userId }) => userService.logOff(userId));

register('/live/getSnapshot', { schema: liveGameSchema }, ({ userId, data }) =>
  liveQueryService.getSnapshot(userId, data.gameId),
);
register('/live/getMyRooms', { schema: emptySchema }, ({ userId }) =>
  liveQueryService.getMyRooms(userId),
);
register('/live/getRooms', { schema: emptySchema }, ({ userId }) =>
  liveQueryService.getRooms(userId),
);
register('/live/startRoom', { schema: roomNoSchema }, ({ userId, data }) =>
  liveQueryService.startRoom(userId, data.roomNo),
);
register('/live/join', { schema: liveJoinSchema }, ({ userId, data }) =>
  liveQueryService.joinGame(userId, data),
);
register('/live/giveScore', { schema: giveScoreSchema }, ({ userId, data }) =>
  liveScoreService.giveScore(userId, data),
);
register('/live/refundScore', { schema: refundScoreSchema }, ({ userId, data }) =>
  liveScoreService.refundScore(userId, data),
);
register('/live/endGame', { schema: liveGameSchema }, ({ userId, data }) =>
  liveEndService.endGame(userId, data.gameId),
);
register('/live/renameGame', { schema: updateGameNameSchema }, ({ userId, data }) =>
  liveManageService.renameGame(userId, data.gameId, data.gameName),
);
register('/live/shiftMaster', { schema: shiftMasterSchema }, ({ userId, data }) =>
  liveManageService.shiftMaster(userId, data.gameId, data.newMasterId),
);
register('/live/setOnlookers', { schema: setOnlookerSchema }, ({ userId, data }) =>
  liveManageService.setOnlookers(
    userId,
    data.gameId,
    data.toOnlookerMemberIds,
    data.toPlayerMemberIds,
  ),
);
register('/live/kickMembers', { schema: kickOutMembersSchema }, ({ userId, data }) =>
  liveManageService.kickMembers(userId, data.gameId, data.memberIds),
);
register('/live/addTaiBan', { schema: liveGameSchema }, ({ userId, data }) =>
  liveManageService.addTaiBan(userId, data.gameId),
);
register('/live/closeTaiBan', { schema: liveGameSchema }, ({ userId, data }) =>
  liveManageService.closeTaiBan(userId, data.gameId),
);
register(
  '/live/getInviteCode',
  { binary: true, schema: roomNoSchema },
  ({ userId, data }) => liveQueryService.getInviteCode(userId, data.roomNo),
);

register('/voice/getRoomVoices', { schema: roomVoicesSchema }, ({ userId, data }) =>
  voiceService.getRoomVoices(userId, data.gameId, data.dialect, data.voiceVariant),
);
register(
  '/voice/getClip',
  { binary: true, schema: voiceClipSchema },
  ({ userId, data }) => voiceService.getClip(userId, data),
);
register('/voice/startStream', { schema: voiceStreamStartSchema }, ({ userId, data, clientIp }) =>
  voiceStream.startStream(userId, data, clientIp),
);
register('/voice/stopStream', { schema: voiceStreamStopSchema }, async ({ userId, data }) =>
  voiceStream.stopStream(userId, data.streamId),
);

register('/history/sync', { schema: historySyncSchema }, ({ userId, data }) =>
  historyService.syncHistory(userId, data),
);
register('/history/getGame', { schema: liveGameSchema }, ({ userId, data }) =>
  historyService.getHistoryGame(userId, data.gameId),
);
register('/history/setVisibility', { schema: setVisibilitySchema }, ({ userId, data }) =>
  historyService.setHistoryVisibility(userId, data.gameId, data.visible),
);

register('/admin/history/list', { schema: adminHistoryListSchema }, ({ userId, data }) =>
  adminHistoryService.adminListHistory(userId, data),
);
register('/admin/history/getGame', { schema: liveGameSchema }, ({ userId, data }) =>
  adminHistoryService.adminGetHistoryGame(userId, data.gameId),
);
register('/admin/history/users', { schema: adminHistoryUsersSchema }, ({ userId, data }) =>
  adminHistoryService.adminListHistoryUsers(userId, data),
);

export function rpcRequiresAuth(path: string): boolean | null {
  const method = methods.get(path);
  return method ? method.auth : null;
}

export async function dispatchRpc(input: {
  path: string;
  data: unknown;
  userId: string | null;
  clientIp?: string | null;
}): Promise<RpcResponse> {
  const method = methods.get(input.path);
  if (!method) return { code: CODE_BUSINESS, msg: '接口不存在', data: null };
  if (method.auth && !input.userId) {
    return { code: CODE_AUTH, msg: '登录已失效，请重新登录', data: null };
  }
  const data = input.data === undefined ? {} : input.data;
  if (!isPlainObject(data)) return { code: CODE_BUSINESS, msg: '参数错误', data: null };
  try {
    const result = await method.execute(input.userId ?? '', data, input.clientIp ?? null);
    if (method.binary) {
      const buffer = Buffer.isBuffer(result)
        ? result
        : isPlainObject(result) && Buffer.isBuffer(result.buffer)
          ? result.buffer
          : null;
      if (!buffer) throw new Error(`binary handler ${input.path} returned invalid payload`);
      return { code: 200, msg: 'ok', data: buffer.toString('base64'), encoding: 'base64' };
    }
    return { code: 200, msg: 'ok', data: result === undefined ? {} : result };
  } catch (error) {
    if (error instanceof BizError) {
      return { code: error.code, msg: error.message, data: null };
    }
    if (error instanceof ZodError) {
      const issue = error.issues[0];
      return {
        code: CODE_BUSINESS,
        msg:
          issue?.code === 'unrecognized_keys'
            ? '参数包含不支持的字段'
            : issue?.message ?? '参数错误',
        data: null,
      };
    }
    console.error('[rpc] request failed', input.path, error);
    return { code: CODE_BUSINESS, msg: '服务暂时不可用，请稍后重试', data: null };
  }
}
