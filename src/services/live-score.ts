import type pg from 'pg';
import { withTransaction } from '../db.js';
import { requireGiveScore } from '../domain.js';
import { BizError, CODE_BUSINESS, CODE_GONE } from '../errors.js';
import { notifyLiveScores } from '../realtime/notify.js';
import type {
  LiveScoreResult,
  ScoreEventRow,
  SessionMemberScoredRow,
  UserRow,
} from '../types.js';
import {
  voiceStream,
  type VoiceAnnouncementMember,
  type VoiceAnnouncementSource,
} from '../voice-stream/manager.js';
import { isAdminRole, requireAdmin, requireUser } from './common.js';
import {
  activeScores,
  eventStats,
  getActiveMembershipByUser,
  getMemberById,
  incrementSessionRevision,
  lockSession,
  requireRunningSession,
  toScoreEventDto,
} from './live-core.js';

export interface GiveScoreInput {
  gameId: string;
  receiverMemberId: string;
  score: number;
  opId: string;
}

async function resultForEvent(
  client: pg.PoolClient,
  gameId: string,
  revision: string,
  eventRow: ScoreEventRow,
  cause: ScoreEventRow['kind'],
  viewer: UserRow,
  duplicate: boolean,
): Promise<LiveScoreResult> {
  const event = toScoreEventDto(eventRow);
  const stats = await eventStats(client, gameId);
  return {
    gameId,
    revision,
    cause,
    scores: await activeScores(client, gameId, [
      eventRow.from_member_id,
      eventRow.to_member_id,
    ]),
    event,
    eventCount: stats.eventCount,
    taiBanHadEvent: stats.taiBanHadEvent,
    duplicate,
    isShowRevokeBtn: isAdminRole(viewer.role) && stats.hasUnrefundedGive,
  };
}

async function findEventByOp(
  client: pg.PoolClient,
  gameId: string,
  actorUserId: string,
  opId: string,
): Promise<ScoreEventRow | null> {
  const res = await client.query<ScoreEventRow>(
    `SELECT * FROM desk.score_events
     WHERE session_id = $1 AND actor_user_id = $2 AND op_id = $3`,
    [gameId, actorUserId, opId],
  );
  return res.rows[0] ?? null;
}

async function insertEvent(
  client: pg.PoolClient,
  input: {
    sessionId: string;
    kind: ScoreEventRow['kind'];
    fromMemberId: string;
    toMemberId: string;
    amount: number;
    refundOf: string | null;
    actorUserId: string;
    opId: string;
  },
): Promise<ScoreEventRow> {
  const res = await client.query<ScoreEventRow>(
    `INSERT INTO desk.score_events
       (session_id, kind, from_member_id, to_member_id, amount, refund_of, actor_user_id, op_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [
      input.sessionId,
      input.kind,
      input.fromMemberId,
      input.toMemberId,
      input.amount,
      input.refundOf,
      input.actorUserId,
      input.opId,
    ],
  );
  const row = res.rows[0];
  if (!row) throw new Error('score event insert failed');
  return row;
}

export async function giveScore(userId: string, input: GiveScoreInput): Promise<LiveScoreResult> {
  const score = requireGiveScore(input.score);
  const receiverMemberId = input.receiverMemberId.trim();
  const opId = input.opId.trim();
  if (!receiverMemberId) throw new BizError(CODE_BUSINESS, '请选择收分人');
  if (!opId) throw new BizError(CODE_BUSINESS, '缺少幂等键');

  const outcome = await withTransaction<GiveScoreOutcome>(async (client) => {
    const viewer = await requireUser(client, userId);
    const session = requireRunningSession(await lockSession(client, input.gameId));

    const prior = await findEventByOp(client, session.id, userId, opId);
    if (prior) {
      if (
        prior.kind !== 'give' ||
        prior.to_member_id !== receiverMemberId ||
        Number(prior.amount) !== score
      ) {
        throw new BizError(CODE_BUSINESS, '幂等键已被其他请求使用，请重试');
      }
      return {
        result: await resultForEvent(
          client,
          session.id,
          session.revision,
          prior,
          'give',
          viewer,
          true,
        ),
        notify: false,
      };
    }

    const sender = await getActiveMembershipByUser(client, session.id, userId);
    if (!sender) {
      throw new BizError(CODE_GONE, '你已不在该对局中');
    }
    if (sender.kind !== 'player') {
      throw new BizError(CODE_BUSINESS, '当前成员状态不能给分');
    }
    if (sender.id === receiverMemberId) {
      throw new BizError(CODE_BUSINESS, '不能给自己给分');
    }
    const receiver = await getMemberById(client, session.id, receiverMemberId);
    if (!receiver || receiver.state !== 'active') {
      throw new BizError(CODE_BUSINESS, '收分人不在本桌');
    }
    if (receiver.kind === 'onlooker') {
      throw new BizError(CODE_BUSINESS, '旁观者不能收分');
    }

    const eventRow = await insertEvent(client, {
      sessionId: session.id,
      kind: 'give',
      fromMemberId: sender.id,
      toMemberId: receiver.id,
      amount: score,
      refundOf: null,
      actorUserId: userId,
      opId,
    });
    const revision = await incrementSessionRevision(client, session.id);
    const voice: VoiceAnnouncementSource = {
      gameId: session.id,
      revision,
      eventId: eventRow.id,
      amount: score,
      from: voiceMemberSnapshot(sender),
      to: voiceMemberSnapshot(receiver),
    };
    return {
      result: await resultForEvent(client, session.id, revision, eventRow, 'give', viewer, false),
      notify: true,
      voice,
    };
  });
  if (outcome.voice) voiceStream.onGive(outcome.voice);
  if (outcome.notify) {
    await notifyLiveScores(scoreNotification(outcome.result)).catch((error: unknown) => {
      console.error('[notify] live scores failed', error);
    });
  }
  return outcome.result;
}

interface GiveScoreOutcome {
  result: LiveScoreResult;
  notify: boolean;
  voice?: VoiceAnnouncementSource;
}

function voiceMemberSnapshot(row: SessionMemberScoredRow): VoiceAnnouncementMember {
  return {
    memberId: row.id,
    userId: row.user_id,
    name: row.name,
    kind: row.kind,
    state: row.state,
  };
}

export interface RefundScoreInput {
  gameId: string;
  eventId: string;
  opId: string;
}

function canonicalEventId(value: string): string {
  if (!/^[1-9][0-9]{0,18}$/.test(value)) {
    throw new BizError(CODE_BUSINESS, '事件编号格式不正确');
  }
  return value;
}

export async function refundScore(
  userId: string,
  input: RefundScoreInput,
): Promise<LiveScoreResult> {
  const eventId = canonicalEventId(input.eventId.trim());
  const opId = input.opId.trim();
  if (!opId) throw new BizError(CODE_BUSINESS, '缺少幂等键');

  const outcome = await withTransaction(async (client) => {
    const viewer = await requireAdmin(client, userId);
    const session = requireRunningSession(await lockSession(client, input.gameId));

    const priorOp = await findEventByOp(client, session.id, userId, opId);
    if (priorOp) {
      if (priorOp.kind !== 'refund' || priorOp.refund_of !== eventId) {
        throw new BizError(CODE_BUSINESS, '幂等键已被其他请求使用，请重试');
      }
      return {
        result: await resultForEvent(
          client,
          session.id,
          session.revision,
          priorOp,
          'refund',
          viewer,
          true,
        ),
        notify: false,
      };
    }

    const originalRes = await client.query<ScoreEventRow>(
      `SELECT * FROM desk.score_events
       WHERE session_id = $1 AND id = $2`,
      [session.id, eventId],
    );
    const original = originalRes.rows[0];
    if (!original) throw new BizError(CODE_BUSINESS, '流水不存在');
    if (original.kind !== 'give') {
      throw new BizError(CODE_BUSINESS, '只能退还给分事件');
    }

    const existingRefundRes = await client.query<ScoreEventRow>(
      'SELECT * FROM desk.score_events WHERE refund_of = $1',
      [original.id],
    );
    const existingRefund = existingRefundRes.rows[0];
    if (existingRefund) {
      return {
        result: await resultForEvent(
          client,
          session.id,
          session.revision,
          existingRefund,
          'refund',
          viewer,
          true,
        ),
        notify: false,
      };
    }

    const eventRow = await insertEvent(client, {
      sessionId: session.id,
      kind: 'refund',
      fromMemberId: original.to_member_id,
      toMemberId: original.from_member_id,
      amount: Number(original.amount),
      refundOf: original.id,
      actorUserId: userId,
      opId,
    });
    const revision = await incrementSessionRevision(client, session.id);
    return {
      result: await resultForEvent(client, session.id, revision, eventRow, 'refund', viewer, false),
      notify: true,
    };
  });
  if (outcome.notify) {
    await notifyLiveScores(scoreNotification(outcome.result)).catch((error: unknown) => {
      console.error('[notify] live scores failed', error);
    });
  }
  return outcome.result;
}

export type { GiveScoreInput as GiveScoreRequest };
export function scoreNotification(result: LiveScoreResult) {
  const { duplicate: _duplicate, isShowRevokeBtn: _viewerFlag, ...payload } = result;
  return payload;
}
