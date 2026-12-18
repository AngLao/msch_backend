import { pool, withTransaction, type Db } from '../db.js';
import { buildHistoryDetail, completedPayloadOf, loadHistoryDetail } from './history-core.js';
import { insertHistorySnapshot } from './history-write.js';
import { iso, isoRequired } from './common.js';
import type {
  HistoryDetail,
  HistoryDetailMember,
  HistoryDetailRecord,
  HistoryGameRow,
  LiveGameRow,
  LiveMemberRow,
  LiveRecordRow,
} from '../types.js';

interface LegacyDeskRow {
  id: string;
  mode: number;
  status: number;
  desk_name: string;
  master_id: string;
  room_no: number | null;
  create_time: Date;
  end_time: Date | null;
}

interface LegacyMemberRow {
  desk_id: string;
  user_id: string;
  name: string;
  avatar_url: string | null;
  color: string | null;
  total_score: number;
  is_onlooker: boolean;
  is_virtual: boolean;
  is_tai_ban: boolean;
  joined_at: Date;
  left_at: Date | null;
  left_reason: string | null;
}

interface LegacyRecordRow {
  id: string;
  desk_id: string;
  sender_id: string;
  receiver_id: string;
  score: number;
  sbs: number;
  sas: number;
  rbs: number;
  ras: number;
  cause: string;
  op_id: string | null;
  is_refunded: boolean;
  refund_at: Date | null;
  create_time: Date;
}

interface LegacyHiddenRow {
  user_id: string;
  desk_id: string;
  hidden_at: Date;
}

interface LegacyData {
  desks: LegacyDeskRow[];
  membersByDesk: Map<string, LegacyMemberRow[]>;
  recordsByDesk: Map<string, LegacyRecordRow[]>;
  hiddenByDesk: Map<string, LegacyHiddenRow[]>;
}

export interface MigrationIssue {
  code: string;
  message: string;
  gameId?: string;
  userId?: string;
  recordId?: string;
  details?: Record<string, unknown>;
}

export interface LegacyCounts {
  desks: number;
  ongoingDesks: number;
  endedDesks: number;
  deskMembers: number;
  scoreRecords: number;
  refundedRecords: number;
  hiddenDesks: number;
}

export interface PreflightReport {
  ok: boolean;
  counts: LegacyCounts;
  targetExisting: {
    historyGames: number;
    liveGames: number;
    outboxMessages: number;
  };
  issues: MigrationIssue[];
}

export interface ImportReport {
  endedGames: number;
  ongoingGames: number;
  historyMembers: number;
  historyRecords: number;
  historyEvents: number;
  visibilityRows: number;
  liveMembers: number;
  liveRecords: number;
}

export interface VerifyReport {
  ok: boolean;
  counts: {
    endedDesks: number;
    historyGames: number;
    ongoingDesks: number;
    liveGames: number;
    historyEvents: number;
    visibilityRows: number;
  };
  issues: MigrationIssue[];
}

async function loadLegacyData(db: Db): Promise<LegacyData> {
  const desks = await db.query<LegacyDeskRow>(
    `SELECT id, mode, status, desk_name, master_id, create_time, end_time,
            room_no
     FROM desk.desks
     ORDER BY create_time ASC, id ASC`,
  );
  const members = await db.query<LegacyMemberRow>(
    `SELECT desk_id, user_id, name, avatar_url, color, total_score,
            is_onlooker, is_virtual, is_tai_ban, joined_at, left_at, left_reason
     FROM desk.desk_members
     ORDER BY desk_id, joined_at ASC, user_id ASC`,
  );
  const records = await db.query<LegacyRecordRow>(
    `SELECT id, desk_id, sender_id, receiver_id, score, sbs, sas, rbs, ras,
            cause, op_id, is_refunded, refund_at, create_time
     FROM desk.score_records
     ORDER BY desk_id, create_time ASC, id ASC`,
  );
  const hidden = await db.query<LegacyHiddenRow>(
    `SELECT user_id, desk_id, hidden_at
     FROM desk.hidden_desks
     ORDER BY desk_id, user_id`,
  );
  const membersByDesk = new Map<string, LegacyMemberRow[]>();
  for (const row of members.rows) {
    const list = membersByDesk.get(row.desk_id) ?? [];
    list.push(row);
    membersByDesk.set(row.desk_id, list);
  }
  const recordsByDesk = new Map<string, LegacyRecordRow[]>();
  for (const row of records.rows) {
    const list = recordsByDesk.get(row.desk_id) ?? [];
    list.push(row);
    recordsByDesk.set(row.desk_id, list);
  }
  const hiddenByDesk = new Map<string, LegacyHiddenRow[]>();
  for (const row of hidden.rows) {
    const list = hiddenByDesk.get(row.desk_id) ?? [];
    list.push(row);
    hiddenByDesk.set(row.desk_id, list);
  }
  return { desks: desks.rows, membersByDesk, recordsByDesk, hiddenByDesk };
}

function isParticipant(member: LegacyMemberRow): boolean {
  return !member.is_tai_ban && !member.is_virtual;
}

export async function preflightLegacy(db: Db): Promise<PreflightReport> {
  const data = await loadLegacyData(db);
  const issues: MigrationIssue[] = [];
  const counts: LegacyCounts = {
    desks: data.desks.length,
    ongoingDesks: data.desks.filter((desk) => desk.status === 1).length,
    endedDesks: data.desks.filter((desk) => desk.status === 2).length,
    deskMembers: [...data.membersByDesk.values()].reduce((sum, list) => sum + list.length, 0),
    scoreRecords: [...data.recordsByDesk.values()].reduce((sum, list) => sum + list.length, 0),
    refundedRecords: 0,
    hiddenDesks: [...data.hiddenByDesk.values()].reduce((sum, list) => sum + list.length, 0),
  };
  for (const records of data.recordsByDesk.values()) {
    counts.refundedRecords += records.filter((record) => record.is_refunded).length;
  }

  const targetCounts = await db.query<{
    history_games: number;
    live_games: number;
    outbox_messages: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM desk.history_games) AS history_games,
       (SELECT count(*)::int FROM desk.live_games) AS live_games,
       (SELECT count(*)::int FROM desk.outbox_messages) AS outbox_messages`,
  );
  const targetExisting = {
    historyGames: Number(targetCounts.rows[0]?.history_games ?? 0),
    liveGames: Number(targetCounts.rows[0]?.live_games ?? 0),
    outboxMessages: Number(targetCounts.rows[0]?.outbox_messages ?? 0),
  };
  if (
    targetExisting.historyGames > 0 ||
    targetExisting.liveGames > 0 ||
    targetExisting.outboxMessages > 0
  ) {
    issues.push({
      code: 'target_not_empty',
      message: '新 Live/History 目标表已有数据，不能重复导入',
      details: { ...targetExisting },
    });
  }

  const duplicateRecords = await db.query<{
    desk_id: string;
    sender_id: string;
    receiver_id: string;
    score: number;
    create_time: Date;
    cause: string;
    is_refunded: boolean;
    ids: string[];
  }>(
    `SELECT desk_id, sender_id, receiver_id, score, create_time, cause, is_refunded,
            array_agg(id ORDER BY id) AS ids
     FROM desk.score_records
     GROUP BY desk_id, sender_id, receiver_id, score, create_time, cause, is_refunded
     HAVING count(*) > 1
     ORDER BY desk_id, create_time, sender_id, receiver_id`,
  );
  for (const row of duplicateRecords.rows) {
    issues.push({
      code: 'duplicate_records',
      message: '存在字段完全相同的重复流水，需业务确认',
      gameId: row.desk_id,
      recordId: row.ids[0],
      details: {
        recordIds: row.ids,
        senderId: row.sender_id,
        receiverId: row.receiver_id,
        score: row.score,
        createTime: isoRequired(row.create_time),
        cause: row.cause,
        isRefunded: row.is_refunded,
      },
    });
  }

  for (const desk of data.desks) {
    if (desk.mode !== 1) {
      issues.push({
        code: 'unsupported_mode',
        message: '旧对局 mode 无法映射到新 Live 模型',
        gameId: desk.id,
        details: { mode: desk.mode },
      });
    }
    if (desk.status !== 1 && desk.status !== 2) {
      issues.push({
        code: 'invalid_status',
        message: '旧对局状态无效',
        gameId: desk.id,
        details: { status: desk.status },
      });
    }
    if (desk.room_no === null || desk.room_no < 1 || desk.room_no > 3) {
      issues.push({
        code: 'unmapped_room',
        message: '旧对局没有可映射的 1-3 固定房间编号，必须由业务确认映射规则',
        gameId: desk.id,
        details: { roomNo: desk.room_no, status: desk.status },
      });
    }
    if (!desk.desk_name.trim()) {
      issues.push({
        code: 'empty_game_name',
        message: '旧对局名称为空',
        gameId: desk.id,
      });
    }
    if (desk.status === 2 && desk.end_time === null) {
      issues.push({
        code: 'missing_end_time',
        message: '已结束旧对局缺少 end_time',
        gameId: desk.id,
      });
    }

    const members = data.membersByDesk.get(desk.id) ?? [];
    const records = data.recordsByDesk.get(desk.id) ?? [];
    const memberMap = new Map(members.map((member) => [member.user_id, member]));
    const ledger = new Map<string, number>();
    for (const member of members) ledger.set(member.user_id, 0);
    let totalScore = 0;
    for (const member of members) {
      totalScore += Number(member.total_score);
      if (!member.name.trim()) {
        issues.push({
          code: 'empty_member_name',
          message: '成员快照名称为空',
          gameId: desk.id,
          userId: member.user_id,
        });
      }
    }
    if (totalScore !== 0) {
      issues.push({
        code: 'score_sum_not_zero',
        message: '旧对局成员总分之和不为 0',
        gameId: desk.id,
        details: { totalScore },
      });
    }

    for (const record of records) {
      if (record.cause !== 'give') {
        issues.push({
          code: 'unsupported_record_cause',
          message: '旧流水 cause 非 give，无法按当前退分语义映射',
          gameId: desk.id,
          recordId: record.id,
          details: { cause: record.cause },
        });
      }
      if (!memberMap.has(record.sender_id) || !memberMap.has(record.receiver_id)) {
        issues.push({
          code: 'record_member_missing',
          message: '流水发送者或接收者不在成员快照中',
          gameId: desk.id,
          recordId: record.id,
          details: { senderId: record.sender_id, receiverId: record.receiver_id },
        });
      }
      if (record.is_refunded !== (record.refund_at !== null)) {
        issues.push({
          code: 'refund_state_mismatch',
          message: '流水退款标记与 refund_at 不一致',
          gameId: desk.id,
          recordId: record.id,
          details: { isRefunded: record.is_refunded, refundAt: iso(record.refund_at) },
        });
      }
      if (record.sbs - record.score !== record.sas || record.rbs + record.score !== record.ras) {
        issues.push({
          code: 'record_score_math_mismatch',
          message: '流水前后分数与分值不一致',
          gameId: desk.id,
          recordId: record.id,
          details: { score: record.score, sbs: record.sbs, sas: record.sas, rbs: record.rbs, ras: record.ras },
        });
      }
      if (record.cause === 'give' && !record.is_refunded) {
        ledger.set(record.sender_id, (ledger.get(record.sender_id) ?? 0) - Number(record.score));
        ledger.set(record.receiver_id, (ledger.get(record.receiver_id) ?? 0) + Number(record.score));
      }
    }

    for (const member of members) {
      const expected = ledger.get(member.user_id) ?? 0;
      if (expected !== Number(member.total_score)) {
        issues.push({
          code: 'member_ledger_mismatch',
          message: '成员总分与有效流水净额不一致',
          gameId: desk.id,
          userId: member.user_id,
          details: { totalScore: Number(member.total_score), ledgerNet: expected },
        });
      }
    }

    for (const hidden of data.hiddenByDesk.get(desk.id) ?? []) {
      const member = memberMap.get(hidden.user_id);
      if (desk.status !== 2) {
        issues.push({
          code: 'hidden_for_active_game',
          message: '进行中对局存在 hidden_desks 记录，迁移语义需业务确认',
          gameId: desk.id,
          userId: hidden.user_id,
        });
      }
      if (!member) {
        issues.push({
          code: 'hidden_user_not_member',
          message: 'hidden_desks 用户不在该对局成员中',
          gameId: desk.id,
          userId: hidden.user_id,
        });
      } else if (!isParticipant(member)) {
        issues.push({
          code: 'hidden_for_nonparticipant',
          message: 'hidden_desks 作用于台板或虚拟成员，无法映射为个人可见性',
          gameId: desk.id,
          userId: hidden.user_id,
        });
      }
    }
  }

  for (const [deskId, hiddenList] of data.hiddenByDesk) {
    if (!data.desks.some((desk) => desk.id === deskId)) {
      for (const hidden of hiddenList) {
        issues.push({
          code: 'hidden_desk_missing',
          message: 'hidden_desks 引用的对局不存在',
          gameId: deskId,
          userId: hidden.user_id,
        });
      }
    }
  }

  return {
    ok: issues.length === 0,
    counts,
    targetExisting,
    issues,
  };
}

export class LegacyMigrationError extends Error {
  readonly report: PreflightReport;

  constructor(report: PreflightReport) {
    super(`旧数据预检未通过，共 ${report.issues.length} 项问题`);
    this.name = 'LegacyMigrationError';
    this.report = report;
  }
}

function historyMemberOf(row: LegacyMemberRow): HistoryDetailMember {
  return {
    userId: row.user_id,
    name: row.name,
    avatarUrl: row.avatar_url,
    color: row.color,
    finalScore: Number(row.total_score),
    isParticipant: isParticipant(row),
    isOnlooker: row.is_onlooker,
    isVirtual: row.is_virtual,
    isTaiBan: row.is_tai_ban,
    joinedAt: isoRequired(row.joined_at),
    leftAt: iso(row.left_at),
    leftReason: row.left_reason,
  };
}

function historyRecordOf(row: LegacyRecordRow): HistoryDetailRecord {
  return {
    recordId: row.id,
    senderId: row.sender_id,
    receiverId: row.receiver_id,
    score: Number(row.score),
    senderScoreBefore: Number(row.sbs),
    senderScoreAfter: Number(row.sas),
    receiverScoreBefore: Number(row.rbs),
    receiverScoreAfter: Number(row.ras),
    createdAt: isoRequired(row.create_time),
    isRefunded: row.is_refunded,
    refundedAt: iso(row.refund_at),
  };
}

export async function importLegacy(db: typeof pool = pool): Promise<ImportReport> {
  return withTransaction(async (client) => {
    const preflight = await preflightLegacy(client);
    if (!preflight.ok) throw new LegacyMigrationError(preflight);
    const data = await loadLegacyData(client);
    const report: ImportReport = {
      endedGames: 0,
      ongoingGames: 0,
      historyMembers: 0,
      historyRecords: 0,
      historyEvents: 0,
      visibilityRows: 0,
      liveMembers: 0,
      liveRecords: 0,
    };

    const ended = data.desks
      .filter((desk) => desk.status === 2)
      .slice()
      .sort((a, b) => {
        const at = a.end_time?.getTime() ?? 0;
        const bt = b.end_time?.getTime() ?? 0;
        if (at !== bt) return at - bt;
        const ac = a.create_time.getTime() - b.create_time.getTime();
        if (ac !== 0) return ac;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });

    for (const desk of ended) {
      const seqRes = await client.query<{ last_completion_seq: string }>(
        `UPDATE desk.history_stream_state
         SET last_completion_seq = last_completion_seq + 1
         WHERE id = 1
         RETURNING last_completion_seq`,
      );
      const completionSeq = seqRes.rows[0]?.last_completion_seq;
      if (!completionSeq) throw new Error('completion sequence unavailable');
      const members = (data.membersByDesk.get(desk.id) ?? []).map(historyMemberOf);
      const records = (data.recordsByDesk.get(desk.id) ?? []).map(historyRecordOf);
      const detail = buildHistoryDetail({
        schemaVersion: 1,
        gameId: desk.id,
        roomNo: desk.room_no ?? 0,
        gameName: desk.desk_name.trim(),
        completionSeq,
        finalRevision: '1',
        endedAt: isoRequired(desk.end_time ?? desk.create_time),
        members,
        records,
      });
      await insertHistorySnapshot(client, detail, desk.master_id);
      report.endedGames += 1;
      report.historyMembers += detail.members.length;
      report.historyRecords += detail.records.length;

      const participantEvents = detail.members
        .filter((member) => member.isParticipant)
        .map((member) => ({
          user_id: member.userId,
          payload: completedPayloadOf(detail, member.finalScore),
          dedupe_key: `game_completed:${detail.gameId}:${member.userId}`,
        }));
      if (participantEvents.length > 0) {
        await client.query(
          `INSERT INTO desk.history_feed_events
             (user_id, event_type, game_id, schema_version, payload, dedupe_key)
           SELECT x.user_id, 'game_completed', $1, 1, x.payload, x.dedupe_key
           FROM jsonb_to_recordset($2::jsonb) AS x(
             user_id varchar(32), payload jsonb, dedupe_key text
           )`,
          [detail.gameId, JSON.stringify(participantEvents)],
        );
        report.historyEvents += participantEvents.length;
      }

      for (const hidden of data.hiddenByDesk.get(desk.id) ?? []) {
        await client.query(
          `INSERT INTO desk.history_visibility
             (owner_user_id, game_id, visible, hidden_at, updated_at)
           VALUES ($1, $2, false, $3, $3)`,
          [hidden.user_id, desk.id, hidden.hidden_at],
        );
        const payload = { gameId: desk.id, visible: false };
        await client.query(
          `INSERT INTO desk.history_feed_events
             (user_id, event_type, game_id, schema_version, payload, dedupe_key)
           VALUES ($1, 'history_hidden', $2, 1, $3::jsonb, $4)`,
          [
            hidden.user_id,
            desk.id,
            JSON.stringify(payload),
            `visibility_migration:${desk.id}:${hidden.user_id}`,
          ],
        );
        report.visibilityRows += 1;
        report.historyEvents += 1;
      }
    }

    const ongoing = data.desks
      .filter((desk) => desk.status === 1)
      .slice()
      .sort((a, b) => {
        const delta = a.create_time.getTime() - b.create_time.getTime();
        if (delta !== 0) return delta;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    for (const desk of ongoing) {
      const roomNo = desk.room_no;
      if (roomNo === null) throw new Error(`legacy ongoing game ${desk.id} has no room`);
      await client.query(
        `INSERT INTO desk.live_games
           (id, room_no, status, game_name, master_id, revision, create_time)
         VALUES ($1, $2, 1, $3, $4, 1, $5)`,
        [desk.id, roomNo, desk.desk_name.trim(), desk.master_id, desk.create_time],
      );
      report.ongoingGames += 1;
      for (const member of data.membersByDesk.get(desk.id) ?? []) {
        await client.query(
          `INSERT INTO desk.live_members
             (game_id, user_id, name, avatar_url, color, total_score, is_onlooker,
              is_virtual, is_tai_ban, joined_at, left_at, left_reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            desk.id,
            member.user_id,
            member.name,
            member.avatar_url,
            member.color,
            Number(member.total_score),
            member.is_onlooker,
            member.is_virtual,
            member.is_tai_ban,
            member.joined_at,
            member.left_at,
            member.left_reason,
          ],
        );
        report.liveMembers += 1;
      }
      for (const record of data.recordsByDesk.get(desk.id) ?? []) {
        await client.query(
          `INSERT INTO desk.live_records
             (id, game_id, sender_id, receiver_id, score, sbs, sas, rbs, ras,
              op_id, is_refunded, refunded_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            record.id,
            desk.id,
            record.sender_id,
            record.receiver_id,
            Number(record.score),
            Number(record.sbs),
            Number(record.sas),
            Number(record.rbs),
            Number(record.ras),
            record.op_id,
            record.is_refunded,
            record.refund_at,
            record.create_time,
          ],
        );
        report.liveRecords += 1;
      }
    }
    return report;
  });
}

export async function verifyLegacy(db: Db = pool): Promise<VerifyReport> {
  const issues: MigrationIssue[] = [];
  const data = await loadLegacyData(db);
  const ended = data.desks.filter((desk) => desk.status === 2);
  const ongoing = data.desks.filter((desk) => desk.status === 1);
  const historyGames = await db.query<HistoryGameRow>(
    'SELECT * FROM desk.history_games ORDER BY completion_seq ASC',
  );
  const liveGames = await db.query<LiveGameRow>('SELECT * FROM desk.live_games');
  const eventCountRes = await db.query<{ count: string }>(
    'SELECT count(*)::text AS count FROM desk.history_feed_events',
  );
  const visibilityRes = await db.query<{
    owner_user_id: string;
    game_id: string;
    visible: boolean;
  }>('SELECT owner_user_id, game_id, visible FROM desk.history_visibility');

  if (historyGames.rows.length !== ended.length) {
    issues.push({
      code: 'history_game_count_mismatch',
      message: '历史对局数量与旧已结束对局不一致',
      details: { expected: ended.length, actual: historyGames.rows.length },
    });
  }
  if (liveGames.rows.length !== ongoing.length) {
    issues.push({
      code: 'live_game_count_mismatch',
      message: 'Live 对局数量与旧进行中对局不一致',
      details: { expected: ongoing.length, actual: liveGames.rows.length },
    });
  }

  const historyById = new Map(historyGames.rows.map((row) => [row.game_id, row]));
  const liveById = new Map(liveGames.rows.map((row) => [row.id, row]));
  const endedIds = new Set(ended.map((desk) => desk.id));
  const ongoingIds = new Set(ongoing.map((desk) => desk.id));
  for (const row of historyGames.rows) {
    if (!endedIds.has(row.game_id)) {
      issues.push({
        code: 'unexpected_history_game',
        message: '历史表包含旧库不存在或未结束的对局',
        gameId: row.game_id,
      });
    }
  }
  for (const row of liveGames.rows) {
    if (!ongoingIds.has(row.id)) {
      issues.push({
        code: 'unexpected_live_game',
        message: 'Live 表包含旧库不存在或已结束的对局',
        gameId: row.id,
      });
    }
  }

  const expectedCompletions = new Set<string>();
  for (const desk of ended) {
    const game = historyById.get(desk.id);
    if (!game) {
      issues.push({
        code: 'history_game_missing',
        message: '已结束旧对局没有生成历史快照',
        gameId: desk.id,
      });
      continue;
    }
    expectedCompletions.add(desk.id);
    if (game.room_no !== desk.room_no) {
      issues.push({
        code: 'history_room_mismatch',
        message: '历史房间编号与旧对局不一致',
        gameId: desk.id,
        details: { expected: desk.room_no, actual: game.room_no },
      });
    }
    if (game.game_name !== desk.desk_name.trim() || game.master_id !== desk.master_id) {
      issues.push({
        code: 'history_metadata_mismatch',
        message: '历史对局名称或桌主与旧对局不一致',
        gameId: desk.id,
      });
    }
    if (desk.end_time && game.ended_at.getTime() !== desk.end_time.getTime()) {
      issues.push({
        code: 'history_ended_at_mismatch',
        message: '历史结束时间与旧对局不一致',
        gameId: desk.id,
        details: { expected: isoRequired(desk.end_time), actual: isoRequired(game.ended_at) },
      });
    }
    let detail: HistoryDetail | null = null;
    try {
      detail = await loadHistoryDetail(db, desk.id);
    } catch (error) {
      issues.push({
        code: 'history_integrity_failed',
        message: '历史详情完整性或哈希校验失败',
        gameId: desk.id,
        details: { error: error instanceof Error ? error.message : String(error) },
      });
    }
    if (!detail) continue;

    const oldMembers = data.membersByDesk.get(desk.id) ?? [];
    if (detail.members.length !== oldMembers.length) {
      issues.push({
        code: 'history_member_count_mismatch',
        message: '历史成员数量与旧成员不一致',
        gameId: desk.id,
        details: { expected: oldMembers.length, actual: detail.members.length },
      });
    }
    const oldMemberMap = new Map(oldMembers.map((member) => [member.user_id, member]));
    for (const member of detail.members) {
      const old = oldMemberMap.get(member.userId);
      if (!old) {
        issues.push({
          code: 'unexpected_history_member',
          message: '历史成员在旧成员表中不存在',
          gameId: desk.id,
          userId: member.userId,
        });
        continue;
      }
      if (
        member.finalScore !== Number(old.total_score) ||
        member.name !== old.name ||
        member.isOnlooker !== old.is_onlooker ||
        member.isVirtual !== old.is_virtual ||
        member.isTaiBan !== old.is_tai_ban ||
        member.isParticipant !== isParticipant(old)
      ) {
        issues.push({
          code: 'history_member_mismatch',
          message: '历史成员快照与旧成员数据不一致',
          gameId: desk.id,
          userId: member.userId,
        });
      }
    }

    const oldRecords = data.recordsByDesk.get(desk.id) ?? [];
    if (detail.records.length !== oldRecords.length) {
      issues.push({
        code: 'history_record_count_mismatch',
        message: '历史流水数量与旧流水不一致',
        gameId: desk.id,
        details: { expected: oldRecords.length, actual: detail.records.length },
      });
    }
    const oldRecordMap = new Map(oldRecords.map((record) => [record.id, record]));
    for (const record of detail.records) {
      const old = oldRecordMap.get(record.recordId);
      if (!old) {
        issues.push({
          code: 'unexpected_history_record',
          message: '历史流水在旧流水表中不存在',
          gameId: desk.id,
          recordId: record.recordId,
        });
        continue;
      }
      if (
        record.senderId !== old.sender_id ||
        record.receiverId !== old.receiver_id ||
        record.score !== Number(old.score) ||
        record.senderScoreBefore !== Number(old.sbs) ||
        record.senderScoreAfter !== Number(old.sas) ||
        record.receiverScoreBefore !== Number(old.rbs) ||
        record.receiverScoreAfter !== Number(old.ras) ||
        record.isRefunded !== old.is_refunded ||
        record.createdAt !== isoRequired(old.create_time) ||
        record.refundedAt !== iso(old.refund_at)
      ) {
        issues.push({
          code: 'history_record_mismatch',
          message: '历史流水字段与旧流水不一致',
          gameId: desk.id,
          recordId: record.recordId,
        });
      }
    }

    const expectedParticipants = oldMembers.filter(isParticipant);
    const completionEvents = await db.query<{ user_id: string; count: string }>(
      `SELECT user_id, count(*)::text AS count
       FROM desk.history_feed_events
       WHERE game_id = $1 AND event_type = 'game_completed'
       GROUP BY user_id`,
      [desk.id],
    );
    const completionMap = new Map(
      completionEvents.rows.map((row) => [row.user_id, Number(row.count)]),
    );
    if (completionMap.size !== expectedParticipants.length) {
      issues.push({
        code: 'history_event_user_mismatch',
        message: '完成事件参与者集合与旧对局不一致',
        gameId: desk.id,
      });
    }
    for (const member of expectedParticipants) {
      if (completionMap.get(member.user_id) !== 1) {
        issues.push({
          code: 'history_completion_event_missing',
          message: '参与者缺少唯一的 game_completed 事件',
          gameId: desk.id,
          userId: member.user_id,
          details: { count: completionMap.get(member.user_id) ?? 0 },
        });
      }
    }

    const hiddenUsers = new Set(
      (data.hiddenByDesk.get(desk.id) ?? []).map((row) => row.user_id),
    );
    const hiddenEvents = await db.query<{ user_id: string; count: string }>(
      `SELECT user_id, count(*)::text AS count
       FROM desk.history_feed_events
       WHERE game_id = $1 AND event_type = 'history_hidden'
       GROUP BY user_id`,
      [desk.id],
    );
    const hiddenEventMap = new Map(
      hiddenEvents.rows.map((row) => [row.user_id, Number(row.count)]),
    );
    if (hiddenEventMap.size !== hiddenUsers.size) {
      issues.push({
        code: 'history_hidden_event_user_mismatch',
        message: '隐藏事件用户集合与 hidden_desks 不一致',
        gameId: desk.id,
      });
    }
    for (const userId of hiddenUsers) {
      if (hiddenEventMap.get(userId) !== 1) {
        issues.push({
          code: 'history_hidden_event_missing',
          message: '隐藏记录缺少历史隐藏事件',
          gameId: desk.id,
          userId,
        });
      }
    }
  }

  for (const desk of ongoing) {
    const live = liveById.get(desk.id);
    if (!live) {
      issues.push({
        code: 'live_game_missing',
        message: '进行中旧对局没有导入 Live 表',
        gameId: desk.id,
      });
      continue;
    }
    if (
      live.room_no !== desk.room_no ||
      live.game_name !== desk.desk_name.trim() ||
      live.master_id !== desk.master_id ||
      live.status !== 1
    ) {
      issues.push({
        code: 'live_metadata_mismatch',
        message: 'Live 对局元数据与旧对局不一致',
        gameId: desk.id,
      });
    }
    if (live.create_time.getTime() !== desk.create_time.getTime()) {
      issues.push({
        code: 'live_create_time_mismatch',
        message: 'Live 开始时间与旧对局不一致',
        gameId: desk.id,
      });
    }
    const liveMembersRes = await db.query<LiveMemberRow>(
      'SELECT * FROM desk.live_members WHERE game_id = $1',
      [desk.id],
    );
    const oldMembers = data.membersByDesk.get(desk.id) ?? [];
    const oldMemberMap = new Map(oldMembers.map((member) => [member.user_id, member]));
    if (liveMembersRes.rows.length !== oldMembers.length) {
      issues.push({
        code: 'live_member_count_mismatch',
        message: 'Live 成员数量与旧成员不一致',
        gameId: desk.id,
      });
    }
    for (const member of liveMembersRes.rows) {
      const old = oldMemberMap.get(member.user_id);
      if (
        !old ||
        member.name !== old.name ||
        Number(member.total_score) !== Number(old.total_score) ||
        member.is_onlooker !== old.is_onlooker ||
        member.is_virtual !== old.is_virtual ||
        member.is_tai_ban !== old.is_tai_ban ||
        iso(member.left_at) !== iso(old.left_at) ||
        member.left_reason !== old.left_reason
      ) {
        issues.push({
          code: 'live_member_mismatch',
          message: 'Live 成员与旧成员不一致',
          gameId: desk.id,
          userId: member.user_id,
        });
      }
    }
    const liveRecordsRes = await db.query<LiveRecordRow>(
      'SELECT * FROM desk.live_records WHERE game_id = $1',
      [desk.id],
    );
    const oldRecords = data.recordsByDesk.get(desk.id) ?? [];
    const oldRecordMap = new Map(oldRecords.map((record) => [record.id, record]));
    if (liveRecordsRes.rows.length !== oldRecords.length) {
      issues.push({
        code: 'live_record_count_mismatch',
        message: 'Live 流水数量与旧流水不一致',
        gameId: desk.id,
      });
    }
    for (const record of liveRecordsRes.rows) {
      const old = oldRecordMap.get(record.id);
      if (
        !old ||
        record.game_id !== desk.id ||
        record.sender_id !== old.sender_id ||
        record.receiver_id !== old.receiver_id ||
        Number(record.score) !== Number(old.score) ||
        Number(record.sbs) !== Number(old.sbs) ||
        Number(record.sas) !== Number(old.sas) ||
        Number(record.rbs) !== Number(old.rbs) ||
        Number(record.ras) !== Number(old.ras) ||
        record.is_refunded !== old.is_refunded ||
        iso(record.refunded_at) !== iso(old.refund_at) ||
        isoRequired(record.created_at) !== isoRequired(old.create_time)
      ) {
        issues.push({
          code: 'live_record_mismatch',
          message: 'Live 流水与旧流水不一致',
          gameId: desk.id,
          recordId: record.id,
        });
      }
    }
  }

  const hiddenPairs = new Set<string>();
  for (const desk of ended) {
    for (const hidden of data.hiddenByDesk.get(desk.id) ?? []) {
      hiddenPairs.add(`${desk.id}:${hidden.user_id}`);
    }
  }
  const seenVisibility = new Set<string>();
  for (const row of visibilityRes.rows) {
    const key = `${row.game_id}:${row.owner_user_id}`;
    if (row.visible || !hiddenPairs.has(key)) {
      issues.push({
        code: 'unexpected_visibility_row',
        message: '历史可见性记录与旧 hidden_desks 不一致',
        gameId: row.game_id,
        userId: row.owner_user_id,
        details: { visible: row.visible },
      });
    }
    seenVisibility.add(key);
  }
  for (const key of hiddenPairs) {
    if (!seenVisibility.has(key)) {
      const [gameId, userId] = key.split(':');
      issues.push({
        code: 'visibility_row_missing',
        message: '旧 hidden_desks 未映射为历史可见性',
        gameId,
        userId,
      });
    }
  }

  const triggerRes = await db.query<{ table_name: string; tgname: string }>(
    `SELECT c.relname AS table_name, t.tgname AS tgname
     FROM pg_trigger t
     JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'desk'
       AND c.relname = ANY($1::text[])
       AND NOT t.tgisinternal
       AND t.tgenabled = 'O'`,
    [['history_games', 'history_members', 'history_records', 'history_feed_events']],
  );
  const triggerNames = new Set(triggerRes.rows.map((row) => row.tgname));
  for (const expected of [
    'history_games_immutable',
    'history_members_immutable',
    'history_records_immutable',
    'history_feed_events_immutable',
  ]) {
    if (!triggerNames.has(expected)) {
      issues.push({
        code: 'immutable_trigger_missing',
        message: '历史不可变触发器缺失或未启用',
        details: { trigger: expected },
      });
    }
  }

  return {
    ok: issues.length === 0,
    counts: {
      endedDesks: ended.length,
      historyGames: historyGames.rows.length,
      ongoingDesks: ongoing.length,
      liveGames: liveGames.rows.length,
      historyEvents: Number(eventCountRes.rows[0]?.count ?? 0),
      visibilityRows: visibilityRes.rows.length,
    },
    issues,
  };
}


