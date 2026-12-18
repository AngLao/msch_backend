import type { FastifyInstance } from 'fastify';
import { post, postBinary } from './http.js';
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
} from './schemas.js';
import * as adminHistoryService from './services/admin-history.js';
import * as historyService from './services/history.js';
import * as liveManageService from './services/live-manage.js';
import * as liveEndService from './services/live-end.js';
import * as liveQueryService from './services/live-query.js';
import * as liveScoreService from './services/live-score.js';
import * as userService from './services/user.js';
import * as voiceService from './services/voice.js';

const AVATAR_BODY_LIMIT = 8 * 1024 * 1024;

export function registerRoutes(app: FastifyInstance): void {
  post(app, '/api/v1/user/login', { auth: false, schema: loginSchema }, ({ body }) =>
    userService.login(body.code),
  );
  post(app, '/api/v1/user/register', { auth: false, schema: registerSchema }, ({ body }) =>
    userService.register(body),
  );
  post(app, '/api/v1/user/getUserInfo', { schema: emptySchema }, ({ userId }) =>
    userService.getUserInfo(userId),
  );
  post(app, '/api/v1/user/updateUserInfo', { schema: updateUserSchema }, ({ userId, body }) =>
    userService.updateUserInfo(userId, body),
  );
  post(
    app,
    '/api/v1/user/uploadAvatar',
    { schema: uploadAvatarSchema, bodyLimit: AVATAR_BODY_LIMIT },
    ({ userId, body }) => userService.uploadAvatar(userId, body.data),
  );
  post(app, '/api/v1/user/logOff', { schema: emptySchema }, ({ userId }) =>
    userService.logOff(userId),
  );
  post(app, '/api/v1/user/closeRecover', { schema: emptySchema }, () =>
    userService.closeRecover(),
  );

  post(app, '/api/v1/live/getSnapshot', { schema: liveGameSchema }, ({ userId, body }) =>
    liveQueryService.getSnapshot(userId, body.gameId),
  );
  post(app, '/api/v1/live/getCurrent', { schema: emptySchema }, ({ userId }) =>
    liveQueryService.getCurrentGame(userId),
  );
  post(app, '/api/v1/live/getRooms', { schema: emptySchema }, ({ userId }) =>
    liveQueryService.getRooms(userId),
  );
  post(app, '/api/v1/live/startRoom', { schema: roomNoSchema }, ({ userId, body }) =>
    liveQueryService.startRoom(userId, body.roomNo),
  );
  post(app, '/api/v1/live/join', { schema: liveJoinSchema }, ({ userId, body }) =>
    liveQueryService.joinGame(userId, body),
  );
  post(app, '/api/v1/live/giveScore', { schema: giveScoreSchema }, ({ userId, body }) =>
    liveScoreService.giveScore(userId, body),
  );
  post(app, '/api/v1/live/refundScore', { schema: refundScoreSchema }, ({ userId, body }) =>
    liveScoreService.refundScore(userId, body),
  );
  post(app, '/api/v1/live/endGame', { schema: liveGameSchema }, ({ userId, body }) =>
    liveEndService.endGame(userId, body.gameId),
  );
  post(app, '/api/v1/live/renameGame', { schema: updateGameNameSchema }, ({ userId, body }) =>
    liveManageService.renameGame(userId, body.gameId, body.gameName),
  );
  post(app, '/api/v1/live/shiftMaster', { schema: shiftMasterSchema }, ({ userId, body }) =>
    liveManageService.shiftMaster(userId, body.gameId, body.newMasterId),
  );
  post(app, '/api/v1/live/setOnlookers', { schema: setOnlookerSchema }, ({ userId, body }) =>
    liveManageService.setOnlookers(userId, body.gameId, body.isOnlooker, body.notOnlooker),
  );
  post(app, '/api/v1/live/kickMembers', { schema: kickOutMembersSchema }, ({ userId, body }) =>
    liveManageService.kickMembers(userId, body.gameId, body.kickIdArr),
  );
  post(app, '/api/v1/live/addTaiBan', { schema: liveGameSchema }, ({ userId, body }) =>
    liveManageService.addTaiBan(userId, body.gameId),
  );
  post(app, '/api/v1/live/closeTaiBan', { schema: liveGameSchema }, ({ userId, body }) =>
    liveManageService.closeTaiBan(userId, body.gameId),
  );
  postBinary(app, '/api/v1/live/getInviteCode', { schema: roomNoSchema }, ({ userId, body }) =>
    liveQueryService.getInviteCode(userId, body.roomNo),
  );

  post(
    app,
    '/api/v1/voice/getRoomVoices',
    { schema: roomVoicesSchema },
    ({ userId, body }) => voiceService.getRoomVoices(userId, body.gameId, body.dialect),
  );
  postBinary(
    app,
    '/api/v1/voice/getClip',
    { schema: voiceClipSchema },
    ({ userId, body }) =>
      voiceService.getUserVoiceClip(userId, body.gameId, body.userId, body.dialect),
  );

  post(app, '/api/v1/history/sync', { schema: historySyncSchema }, ({ userId, body }) =>
    historyService.syncHistory(userId, body),
  );
  post(app, '/api/v1/history/getGame', { schema: liveGameSchema }, ({ userId, body }) =>
    historyService.getHistoryGame(userId, body.gameId),
  );
  post(
    app,
    '/api/v1/history/setVisibility',
    { schema: setVisibilitySchema },
    ({ userId, body }) =>
      historyService.setHistoryVisibility(userId, body.gameId, body.visible),
  );

  post(
    app,
    '/api/v1/admin/history/list',
    { schema: adminHistoryListSchema },
    ({ userId, body }) => adminHistoryService.adminListHistory(userId, body),
  );
  post(
    app,
    '/api/v1/admin/history/getGame',
    { schema: liveGameSchema },
    ({ userId, body }) => adminHistoryService.adminGetHistoryGame(userId, body.gameId),
  );
  post(
    app,
    '/api/v1/admin/history/users',
    { schema: adminHistoryUsersSchema },
    ({ userId, body }) => adminHistoryService.adminListHistoryUsers(userId, body),
  );
}
