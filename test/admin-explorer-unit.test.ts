import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import { DomainExplorer } from '../src/admin/explorer.js';
import { TAIBAN_USER_ID } from '../src/ids.js';

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

type RowsFor = (sql: string, params: unknown[]) => Array<Record<string, unknown>> | undefined;

function createFakePool(responder: RowsFor) {
  const recorded: RecordedQuery[] = [];
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      const trimmed = sql.trimStart();
      if (/^(BEGIN|SET LOCAL|COMMIT|ROLLBACK)/.test(trimmed)) {
        return { rows: [], rowCount: 0 };
      }
      recorded.push({ sql, params });
      const rows = responder(sql, params);
      if (rows === undefined) {
        throw new Error(`unexpected explorer query: ${sql.slice(0, 120)}`);
      }
      return { rows, rowCount: rows.length };
    },
    release: () => undefined,
  };
  return {
    pool: { connect: async () => client } as unknown as pg.Pool,
    recorded,
  };
}

function memberRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'm1',
    session_id: 's1',
    user_id: 'u1',
    kind: 'player',
    state: 'active',
    name: '阿茶',
    avatar_url: null,
    color: '#176B5B',
    joined_at: new Date('2026-12-18T00:00:00.000Z'),
    left_at: null,
    total_score: '10',
    user_role: 'user',
    user_deleted_at: null,
    ...overrides,
  };
}

function sessionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 's1',
    room_no: 1,
    room_label: '大房',
    status: 1,
    game_name: '大房',
    master_id: 'u1',
    master_nickname: '阿茶',
    revision: '5',
    completion_seq: null,
    started_at: new Date('2026-12-18T00:00:00.000Z'),
    ended_at: null,
    ...overrides,
  };
}

function eventCountRows(sessionIds: string[] = ['s1']) {
  return sessionIds.map((sessionId) => ({ session_id: sessionId, event_count: 3 }));
}

test('管理台数据总览读取 v5 业务计数、stream 与房间进行中对局', async () => {
  const { pool, recorded } = createFakePool((sql) => {
    if (sql.includes('AS users_total')) {
      return [
        {
          users_total: 4,
          users_active: 3,
          admin_users: 1,
          rooms_total: 3,
          rooms_enabled: 2,
          sessions_active: 1,
          sessions_ended: 9,
          score_events_total: 20,
          feed_events_total: 11,
          visibility_total: 5,
          visibility_hidden: 2,
          outbox_total: 7,
          outbox_pending: 1,
          outbox_failed: 1,
          outbox_delivered: 5,
          voice_ready: 6,
          voice_failed: 2,
        },
      ];
    }
    if (sql.includes('FROM desk.schema_meta')) {
      return [
        {
          version: 1,
          checksum: 'a'.repeat(64),
          applied_at: new Date('2026-12-18T00:00:00.000Z'),
        },
      ];
    }
    if (sql.includes('FROM desk.session_stream_state st')) {
      return [
        {
          last_completion_seq: '9',
          last_event_seq: '11',
          latest_completion_seq: '9',
          latest_event_seq: '11',
        },
      ];
    }
    if (sql.includes('LEFT JOIN desk.sessions s ON s.room_no = r.room_no')) {
      return [
        {
          room_no: 1,
          label: '大房',
          enabled: true,
          created_at: new Date('2026-12-17T00:00:00.000Z'),
          session_id: 's1',
          session_room_no: 1,
          session_status: 1,
          session_name: '大房',
          master_id: 'u1',
          master_nickname: '阿茶',
          revision: '5',
          completion_seq: null,
          started_at: new Date('2026-12-18T00:00:00.000Z'),
          ended_at: null,
        },
        {
          room_no: 2,
          label: '小房',
          enabled: true,
          created_at: new Date('2026-12-17T00:00:00.000Z'),
          session_id: null,
          session_room_no: null,
          session_status: null,
          session_name: null,
          master_id: null,
          master_nickname: null,
          revision: null,
          completion_seq: null,
          started_at: null,
          ended_at: null,
        },
      ];
    }
    if (sql.includes('WHERE m.session_id = ANY($1::text[])')) {
      return [
        memberRow({
          id: 'm0',
          user_id: TAIBAN_USER_ID,
          kind: 'player',
          name: '台板',
          total_score: '0',
          user_role: 'user',
          left_at: null,
        }),
        memberRow({
          id: 'm1',
          user_id: 'u1',
          kind: 'player',
          name: '阿茶',
          total_score: '10',
          user_role: 'admin',
        }),
        memberRow({
          id: 'm2',
          user_id: 'u2',
          kind: 'player',
          name: '阿水',
          state: 'left',
          left_at: new Date('2026-12-18T01:00:00.000Z'),
          total_score: '-10',
          user_role: 'user',
        }),
      ];
    }
    if (sql.includes('GROUP BY session_id')) {
      return eventCountRows();
    }
    return undefined;
  });
  const explorer = new DomainExplorer(pool);
  const overview = await explorer.overview();
  assert.equal(overview.counts.usersTotal, 4);
  assert.equal(overview.counts.usersActive, 3);
  assert.equal(overview.counts.sessionsEnded, 9);
  assert.equal(overview.counts.outboxPending, 1);
  assert.equal(overview.counts.visibilityHidden, 2);
  assert.equal(overview.schema?.version, 1);
  assert.equal(overview.schema?.checksum, 'a'.repeat(64));
  assert.equal(overview.stream.lastCompletionSeq, '9');
  assert.equal(overview.stream.lastEventSeq, '11');
  assert.equal(overview.rooms.length, 2);
  const activeRoom = overview.rooms[0];
  assert.ok(activeRoom?.active);
  assert.equal(activeRoom.active.gameId, 's1');
  assert.equal(activeRoom.active.revision, '5');
  assert.equal(activeRoom.active.eventCount, 3);
  assert.equal(activeRoom.active.memberCount, 3);
  assert.equal(activeRoom.active.activeMemberCount, 2);
  assert.equal(activeRoom.active.participantCount, 3);
  const master = activeRoom.active.members.find((member) => member.memberId === 'm1');
  assert.equal(master?.isMaster, true);
  assert.equal(master?.isAdmin, true);
  assert.equal(master?.isParticipant, true);
  const taiban = activeRoom.active.members.find((member) => member.memberId === 'm0');
  assert.equal(taiban?.isTaiBan, true);
  assert.equal(taiban?.userId, TAIBAN_USER_ID);
  assert.equal(taiban?.isParticipant, true);
  const left = activeRoom.active.members.find((member) => member.memberId === 'm2');
  assert.equal(left?.isActive, false);
  assert.equal(left?.score, -10);
  assert.equal(overview.rooms[1]?.active, null);
  assert.ok(recorded.length > 0);
});

test('管理台对局详情聚合成员、退分状态与 session 数据流', async () => {
  const { pool } = createFakePool((sql) => {
    if (sql.includes('JOIN desk.rooms r ON r.room_no = s.room_no') && sql.includes('WHERE s.id = $1')) {
      return [
        sessionRow({
          status: 2,
          completion_seq: '9',
          ended_at: new Date('2026-12-18T02:00:00.000Z'),
          revision: '6',
        }),
      ];
    }
    if (sql.includes('WHERE m.session_id = ANY($1::text[])')) {
      return [
        memberRow({ id: 'm1', user_id: 'u1', total_score: '-10', user_role: 'admin' }),
        memberRow({ id: 'm2', user_id: 'u2', name: '阿水', total_score: '10' }),
        memberRow({
          id: 'm3',
          user_id: TAIBAN_USER_ID,
          kind: 'player',
          name: '台板',
          total_score: '0',
          user_role: 'user',
        }),
      ];
    }
    if (sql.includes('GROUP BY session_id')) return eventCountRows();
    if (sql.includes('FROM desk.score_events e') && sql.includes('ORDER BY e.id ASC')) {
      return [
        {
          id: '10',
          kind: 'give',
          from_member_id: 'm3',
          to_member_id: 'm1',
          amount: 5,
          refund_of: null,
          actor_user_id: 'u1',
          actor_nickname: '阿茶',
          op_id: 'op-1',
          created_at: new Date('2026-12-18T00:01:00.000Z'),
        },
        {
          id: '11',
          kind: 'give',
          from_member_id: 'm1',
          to_member_id: 'm2',
          amount: 10,
          refund_of: null,
          actor_user_id: 'u1',
          actor_nickname: '阿茶',
          op_id: 'op-2',
          created_at: new Date('2026-12-18T00:02:00.000Z'),
        },
        {
          id: '12',
          kind: 'refund',
          from_member_id: 'm1',
          to_member_id: 'm3',
          amount: 5,
          refund_of: '10',
          actor_user_id: 'u1',
          actor_nickname: '阿茶',
          op_id: 'op-3',
          created_at: new Date('2026-12-18T00:03:00.000Z'),
        },
      ];
    }
    if (sql.includes('FROM desk.session_feed_events f') && sql.includes('WHERE f.session_id = $1')) {
      return [
        {
          event_seq: '11',
          user_id: 'u1',
          nickname: '阿茶',
          event_type: 'game_completed',
          session_id: 's1',
          session_name: '大房',
          room_no: 1,
          room_label: '大房',
          schema_version: 2,
          payload: { gameId: 's1', myFinalScore: -10 },
          dedupe_key: 'game_completed:s1:u1',
          created_at: new Date('2026-12-18T02:00:01.000Z'),
        },
      ];
    }
    if (sql.includes('FROM desk.session_visibility v') && sql.includes('WHERE v.session_id = $1')) {
      return [
        {
          owner_user_id: 'u1',
          nickname: '阿茶',
          session_id: 's1',
          session_name: '大房',
          room_no: 1,
          room_label: '大房',
          visible: false,
          hidden_at: new Date('2026-12-18T03:00:00.000Z'),
          updated_at: new Date('2026-12-18T03:00:00.000Z'),
        },
      ];
    }
    if (sql.includes('FROM desk.outbox_messages o') && sql.includes('WHERE o.session_id = $1')) {
      return [
        {
          id: '7',
          topic: 'live.gameEnded',
          recipient_user_id: 'u1',
          nickname: '阿茶',
          session_id: 's1',
          session_name: '大房',
          completion_seq: '9',
          dedupe_key: 'game_ended:s1:u1',
          payload: { revision: '6' },
          attempts: 1,
          available_at: new Date('2026-12-18T02:00:01.000Z'),
          locked_until: null,
          delivered_at: new Date('2026-12-18T02:00:02.000Z'),
          failed_at: null,
          last_error: null,
          created_at: new Date('2026-12-18T02:00:01.000Z'),
        },
      ];
    }
    return undefined;
  });
  const explorer = new DomainExplorer(pool);
  const detail = await explorer.getSession('s1');
  assert.equal(detail.session.status, 2);
  assert.equal(detail.session.completionSeq, '9');
  assert.equal(detail.session.members.length, 3);
  assert.equal(detail.stats.giveCount, 2);
  assert.equal(detail.stats.refundCount, 1);
  assert.equal(detail.stats.taiBanHadEvent, true);
  assert.equal(detail.stats.unrefundedGiveCount, 1);
  const give = detail.events.find((event) => event.eventId === '10');
  assert.equal(give?.fromName, '台板');
  assert.equal(give?.toName, '阿茶');
  assert.equal(give?.refundedBy, '12');
  const plainGive = detail.events.find((event) => event.eventId === '11');
  assert.equal(plainGive?.refundedBy, null);
  const refund = detail.events.find((event) => event.eventId === '12');
  assert.equal(refund?.kind, 'refund');
  assert.equal(refund?.refundOf, '10');
  assert.equal(detail.feedEvents[0]?.eventType, 'game_completed');
  assert.equal(detail.visibility[0]?.visible, false);
  assert.equal(detail.outbox[0]?.status, 'delivered');
});

test('管理台用户目录按 v5 口径映射并拒绝非法分页参数', async () => {
  const { pool } = createFakePool((sql) => {
    if (sql.includes('SELECT count(*)::int AS total FROM desk.users u')) {
      return [{ total: 1 }];
    }
    if (sql.includes('FROM desk.users u') && sql.includes('LEFT JOIN LATERAL')) {
      return [
        {
          id: 'u1',
          nickname: '阿茶',
          avatar_url: null,
          role: 'admin',
          version: '42',
          created_at: new Date('2026-12-17T00:00:00.000Z'),
          updated_at: new Date('2026-12-18T00:00:00.000Z'),
          deleted_at: null,
          total_num: 3,
          total_score: 15,
          last_played_at: new Date('2026-12-18T02:00:00.000Z'),
          active_sessions: 1,
          voice_ready: 2,
          voice_failed: 1,
          voice_bytes: 1024,
        },
      ];
    }
    return undefined;
  });
  const explorer = new DomainExplorer(pool);
  const result = await explorer.listUsers({ search: '阿', limit: 25, offset: 0 });
  assert.equal(result.total, 1);
  assert.equal(result.items.length, 1);
  const user = result.items[0];
  assert.equal(user?.id, 'u1');
  assert.equal(user?.role, 'admin');
  assert.equal(user?.version, '42');
  assert.equal(user?.totalNum, 3);
  assert.equal(user?.totalScore, 15);
  assert.equal(user?.activeSessions, 1);
  assert.equal(user?.voiceReady, 2);
  assert.equal(user?.voiceFailed, 1);
  assert.equal(user?.voiceBytes, 1024);
  assert.equal(result.hasMore, false);

  await assert.rejects(
    explorer.listUsers({ limit: 0 }),
    (error: unknown) => (error as { status?: number }).status === 422,
  );
  await assert.rejects(
    explorer.getSession('bad id'),
    (error: unknown) => (error as { status?: number }).status === 422,
  );
  await assert.rejects(
    explorer.listSessions({ beforeCompletionSeq: '01' }),
    (error: unknown) => (error as { status?: number }).status === 422,
  );
});

test('管理台数据流聚合 feed、可见性、Outbox 并补全事件成员名称', async () => {
  const { pool } = createFakePool((sql) => {
    if (sql.includes('FROM desk.session_stream_state st')) {
      return [
        {
          last_completion_seq: '3',
          last_event_seq: '4',
          latest_completion_seq: '3',
          latest_event_seq: '4',
        },
      ];
    }
    if (sql.includes('AS feed_events_total')) {
      return [
        {
          feed_events_total: 4,
          visibility_rows: 2,
          visibility_hidden: 1,
          outbox_total: 3,
          outbox_delivered: 2,
          outbox_pending: 1,
          outbox_failed: 0,
          score_events_total: 9,
        },
      ];
    }
    if (sql.includes('FROM desk.session_feed_events f')) {
      return [
        {
          event_seq: '4',
          user_id: 'u1',
          nickname: '阿茶',
          event_type: 'history_hidden',
          session_id: 's1',
          session_name: '大房',
          room_no: 1,
          room_label: '大房',
          schema_version: 2,
          payload: { gameId: 's1', visible: false },
          dedupe_key: 'hidden:s1:u1',
          created_at: new Date('2026-12-18T03:00:00.000Z'),
        },
      ];
    }
    if (sql.includes('FROM desk.session_visibility v')) {
      return [
        {
          owner_user_id: 'u1',
          nickname: '阿茶',
          session_id: 's1',
          session_name: '大房',
          room_no: 1,
          room_label: '大房',
          visible: false,
          hidden_at: new Date('2026-12-18T03:00:00.000Z'),
          updated_at: new Date('2026-12-18T03:00:00.000Z'),
        },
      ];
    }
    if (sql.includes('FROM desk.outbox_messages o')) {
      return [
        {
          id: '9',
          topic: 'live.gameEnded',
          recipient_user_id: 'u1',
          nickname: '阿茶',
          session_id: 's1',
          session_name: '大房',
          completion_seq: '3',
          dedupe_key: 'ended:s1:u1',
          payload: { revision: '2' },
          attempts: 2,
          available_at: new Date('2026-12-18T02:00:00.000Z'),
          locked_until: new Date('2099-01-01T00:00:00.000Z'),
          delivered_at: null,
          failed_at: null,
          last_error: 'temporary failure',
          created_at: new Date('2026-12-18T02:00:00.000Z'),
        },
      ];
    }
    if (sql.includes('FROM desk.score_events e') && sql.includes('ORDER BY e.id DESC')) {
      return [
        {
          session_id: 's1',
          session_name: '大房',
          room_no: 1,
          room_label: '大房',
          id: '20',
          kind: 'give',
          from_member_id: 'm3',
          to_member_id: 'm1',
          amount: 5,
          refund_of: null,
          actor_user_id: 'u1',
          actor_nickname: '阿茶',
          op_id: 'op-20',
          created_at: new Date('2026-12-18T00:05:00.000Z'),
        },
      ];
    }
    if (sql.includes('SELECT session_id, id, name FROM desk.session_members')) {
      return [
        { session_id: 's1', id: 'm1', name: '阿茶' },
        { session_id: 's1', id: 'm3', name: '台板' },
      ];
    }
    if (sql.includes('SELECT id::text AS id, refund_of::text AS refund_of')) {
      return [];
    }
    return undefined;
  });
  const explorer = new DomainExplorer(pool);
  const flow = await explorer.dataFlow(50);
  assert.equal(flow.stream.lastCompletionSeq, '3');
  assert.equal(flow.summary.outboxPending, 1);
  assert.equal(flow.summary.visibilityHidden, 1);
  assert.equal(flow.feedEvents[0]?.eventType, 'history_hidden');
  assert.equal(flow.visibility[0]?.visible, false);
  assert.equal(flow.outbox[0]?.status, 'locked');
  assert.equal(flow.recentEvents[0]?.fromName, '台板');
  assert.equal(flow.recentEvents[0]?.toName, '阿茶');
  assert.equal(flow.recentEvents[0]?.refundedBy, null);
});
