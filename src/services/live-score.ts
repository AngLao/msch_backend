import type pg from 'pg';
import { withTransaction } from '../db.js';
import { requireGiveScore } from '../domain.js';
import { BizError, CODE_BUSINESS, CODE_GONE } from '../errors.js';
import { newId } from '../ids.js';
import { notifyLiveScores } from '../realtime/notify.js';
import type {
  LiveRecordRow,
  LiveScoreResult,
  LiveScoreChange,
  UserRow,
} from '../types.js';
import { isoRequired, requireAdmin, requireUser } from './common.js';
import {
  activeLiveScores,
  getLiveMembership,
  incrementLiveRevision,
  liveRecordStats,
  lockLiveGame,
  requireRunningLiveGame,
  toLiveRecordDto,
} from './live-core.js';

export interface GiveScoreInput {
  gameId: string;
  receiverId: string;
  score: number;
  opId?: string | undefined;
}

async function buildDuplicateGiveResult(
  client: pg.PoolClient,
  gameId: string,
  revision: string,
  prior: LiveRecordRow,
  viewer: UserRow,
): Promise<LiveScoreResult> {
  const stats = await liveRecordStats(client, gameId);
  return {
    gameId,
    revision,
    cause: 'give',
    scores: await activeLiveScores(client, gameId),
    senderId: prior.sender_id,
    receiverId: prior.receiver_id,
    score: prior.score,
    recordsLength: stats.recordsLength,
    isTaiBanHadRecord: stats.taiBanHadRecord,
    isShowRevokeBtn: viewer.role === 'admin' && stats.hasUnrefunded,
    duplicate: true,
    change: { kind: 'none' },
  };
}

async function adjustMemberScores(
  client: pg.PoolClient,
  gameId: string,
  senderId: string,
  receiverId: string,
  senderDelta: number,
  receiverDelta: number,
): Promise<void> {
  const senderRes = await client.query(
    `UPDATE desk.live_members SET total_score = total_score + $3
     WHERE game_id = $1 AND user_id = $2 AND left_at IS NULL`,
    [gameId, senderId, senderDelta],
  );
  const receiverRes = await client.query(
    `UPDATE desk.live_members SET total_score = total_score + $3
     WHERE game_id = $1 AND user_id = $2 AND left_at IS NULL`,
    [gameId, receiverId, receiverDelta],
  );
  if (senderRes.rowCount !== 1 || receiverRes.rowCount !== 1) {
    throw new BizError(CODE_BUSINESS, '成员状态已变化，请刷新后重试');
  }
}

export async function giveScore(userId: string, input: GiveScoreInput): Promise<LiveScoreResult> {
  const score = requireGiveScore(input.score);
  const receiverId = input.receiverId.trim();
  if (!receiverId) throw new BizError(CODE_BUSINESS, '请选择收分人');
  if (receiverId === userId) throw new BizError(CODE_BUSINESS, '不能给自己给分');
  const opId = input.opId?.trim() || null;

  const result = await withTransaction(async (client) => {
    const viewer = await requireUser(client, userId);
    const game = requireRunningLiveGame(await lockLiveGame(client, input.gameId));

    if (opId) {
      const priorRes = await client.query<LiveRecordRow>(
        `SELECT * FROM desk.live_records
         WHERE game_id = $1 AND sender_id = $2 AND op_id = $3`,
        [game.id, userId, opId],
      );
      const prior = priorRes.rows[0];
      if (prior) {
        if (prior.receiver_id !== receiverId || prior.score !== score) {
          throw new BizError(CODE_BUSINESS, '幂等键已被其他请求使用，请重试');
        }
        return {
          response: await buildDuplicateGiveResult(
            client,
            game.id,
            game.revision,
            prior,
            viewer,
          ),
          notify: null,
        };
      }
    }

    const sender = await getLiveMembership(client, game.id, userId);
    if (!sender || sender.left_at !== null) {
      throw new BizError(CODE_GONE, '你已不在该对局中');
    }
    if (sender.is_tai_ban || sender.is_virtual || sender.is_onlooker) {
      throw new BizError(CODE_BUSINESS, '当前成员状态不能给分');
    }
    const receiver = await getLiveMembership(client, game.id, receiverId);
    if (!receiver || receiver.left_at !== null) {
      throw new BizError(CODE_BUSINESS, '收分人不在本桌');
    }
    if (receiver.is_onlooker) throw new BizError(CODE_BUSINESS, '旁观者不能收分');

    const senderBefore = Number(sender.total_score);
    const receiverBefore = Number(receiver.total_score);
    await adjustMemberScores(client, game.id, userId, receiverId, -score, score);

    const inserted = await client.query<LiveRecordRow>(
      `INSERT INTO desk.live_records
         (id, game_id, sender_id, receiver_id, score, sbs, sas, rbs, ras, op_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        newId(),
        game.id,
        userId,
        receiverId,
        score,
        senderBefore,
        senderBefore - score,
        receiverBefore,
        receiverBefore + score,
        opId,
      ],
    );
    const record = inserted.rows[0];
    if (!record) throw new Error('live record insert failed');
    const revision = await incrementLiveRevision(client, game.id);
    const stats = await liveRecordStats(client, game.id);
    const response: LiveScoreResult = {
      gameId: game.id,
      revision,
      cause: 'give',
      scores: await activeLiveScores(client, game.id),
      senderId: userId,
      receiverId,
      score,
      recordsLength: stats.recordsLength,
      isTaiBanHadRecord: stats.taiBanHadRecord,
      isShowRevokeBtn: viewer.role === 'admin' && stats.hasUnrefunded,
      duplicate: false,
      change: { kind: 'give', record: toLiveRecordDto(record) },
    };
    return { response, notify: response };
  });

  if (result.notify) {
    const { isShowRevokeBtn: _viewerFlag, duplicate: _duplicate, ...notification } = result.notify;
    await notifyLiveScores(notification).catch((error: unknown) => {
      console.error('[notify] live scores failed', error);
    });
  }
  return result.response;
}

export interface RefundScoreInput {
  gameId: string;
  recordId: string;
}

export async function refundScore(
  userId: string,
  input: RefundScoreInput,
): Promise<LiveScoreResult> {
  const recordId = input.recordId.trim();
  if (!recordId) throw new BizError(CODE_BUSINESS, '缺少流水编号');

  const result = await withTransaction(async (client) => {
    const viewer = await requireAdmin(client, userId);
    const game = requireRunningLiveGame(await lockLiveGame(client, input.gameId));
    const found = await client.query<LiveRecordRow>(
      `SELECT * FROM desk.live_records
       WHERE game_id = $1 AND id = $2
       FOR UPDATE`,
      [game.id, recordId],
    );
    const record = found.rows[0];
    if (!record) throw new BizError(CODE_BUSINESS, '流水不存在');
    const stats = await liveRecordStats(client, game.id);

    if (record.is_refunded) {
      return {
        response: {
          gameId: game.id,
          revision: game.revision,
          cause: 'refund',
          scores: await activeLiveScores(client, game.id),
          senderId: record.sender_id,
          receiverId: record.receiver_id,
          score: record.score,
          recordsLength: stats.recordsLength,
          isTaiBanHadRecord: stats.taiBanHadRecord,
          isShowRevokeBtn: viewer.role === 'admin' && stats.hasUnrefunded,
          duplicate: true,
          change: { kind: 'none' },
        } satisfies LiveScoreResult,
        notify: null as LiveScoreResult | null,
      };
    }

    await adjustMemberScores(
      client,
      game.id,
      record.sender_id,
      record.receiver_id,
      record.score,
      -record.score,
    );
    const updatedRes = await client.query<LiveRecordRow>(
      `UPDATE desk.live_records
       SET is_refunded = true, refunded_at = clock_timestamp()
       WHERE game_id = $1 AND id = $2
       RETURNING *`,
      [game.id, record.id],
    );
    const updated = updatedRes.rows[0];
    if (!updated || !updated.refunded_at) throw new Error('live record refund failed');
    const revision = await incrementLiveRevision(client, game.id);
    const nextStats = await liveRecordStats(client, game.id);
    const change: LiveScoreChange = {
      kind: 'refund',
      recordId: updated.id,
      refundedAt: isoRequired(updated.refunded_at),
      senderId: updated.sender_id,
      receiverId: updated.receiver_id,
      score: updated.score,
    };
    const response: LiveScoreResult = {
      gameId: game.id,
      revision,
      cause: 'refund',
      scores: await activeLiveScores(client, game.id),
      senderId: updated.sender_id,
      receiverId: updated.receiver_id,
      score: updated.score,
      recordsLength: nextStats.recordsLength,
      isTaiBanHadRecord: nextStats.taiBanHadRecord,
      isShowRevokeBtn: viewer.role === 'admin' && nextStats.hasUnrefunded,
      duplicate: false,
      change,
    };
    return { response, notify: response };
  });

  if (result.notify) {
    const { isShowRevokeBtn: _viewerFlag, duplicate: _duplicate, ...notification } = result.notify;
    await notifyLiveScores(notification).catch((error: unknown) => {
      console.error('[notify] live scores failed', error);
    });
  }
  return result.response;
}
