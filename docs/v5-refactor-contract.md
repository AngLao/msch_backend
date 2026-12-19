# 桌次中心重构（协议 v5）内部实施契约

本文件是本仓库重构期间给并行会话使用的接口与数据模型约定，最终用户文档以 `README.md`、`AGENTS.md`、`SERVER.md`、`RELEASE.md` 和前端改造报告为准。

## 1. 数据模型

数据库定义只保留 `db/schema.sql`，不再使用 `migrations/` 与 `desk.schema_migrations`。测试与本地用 `scripts/db.ts init|reset|check`。

核心表：

- `desk.users`：`id, openid, nickname, avatar_url, role, deleted_at, created_at, updated_at`。`role` 为 `user/admin/boss`；`openid` 通过部分唯一索引仅在 `deleted_at IS NULL` 时唯一；`deleted_at` 表示注销标记，注销保留用户行与资料。删除 `province/city/is_disable_recover`。基线预置台板普通用户（`role='user'`，固定 ID `000000000000000000000001`）。
- `desk.rooms`：`room_no, label, enabled, created_at`，初始化 1/2/3 号桌（大房/小房/四楼）。业务按 `rooms` 查询与校验，不再把 1–3 写死在业务分支。
- `desk.sessions`：`id, room_no, status(1 进行中/2 已结束), name, master_id, revision, completion_seq, started_at, ended_at`。一个房间只允许一个进行中 session；结束的 session 即历史，不再复制数据。
- `desk.session_members`：`id, session_id, user_id(nullable), kind(player/onlooker/virtual), state(active/left/kicked), name, avatar_url, color, joined_at, left_at`。`name/avatar_url/color` 为展示快照；台板成员是普通 `player`，关联台板普通用户；虚拟成员 `user_id` 为 `NULL`。同一用户离桌后重入生成新的成员行，旧行与旧分数保留。活动成员唯一性由部分唯一索引保证。
- `desk.score_events`：`id bigint identity, session_id, kind(give/refund), from_member_id, to_member_id, amount, refund_of, actor_user_id, op_id, created_at`。只追加、不更新、不删除。退分是反向事件，原给分事件不变。`(session_id, actor_user_id, op_id)` 唯一，`refund_of` 唯一。分数由事件求和得到，不再存储 `total_score`、`sbs/sas/rbs/ras`、`is_refunded`。
- `desk.session_feed_events`：历史同步个人事件（`event_seq, user_id, event_type, session_id, schema_version, payload, dedupe_key, created_at`），由状态行触发器分配序号。
- `desk.session_visibility`：按用户隐藏/恢复历史。
- `desk.session_stream_state`：单行 `last_completion_seq/last_event_seq`。
- `desk.outbox_messages`：列 `session_id` 取代 `game_id`。
- `desk.user_voice_clips` 按 `(user_id, dialect, voice_variant, kind)` 存储昵称 `给/收到` 片段；新增 `desk.voice_score_clips` 存储 `(dialect, voice_variant, score)` 的 1–99 分整句；`desk.admin_audit_log` 保留。
- `desk.schema_meta`：单行 schema version/checksum/applied_at。

不可变约束：`score_events` 拒绝 UPDATE/DELETE/TRUNCATE；已结束 session 拒绝 UPDATE/DELETE/TRUNCATE，其成员拒绝插入/更新/删除，事件拒绝插入；session/FEED 的 UPDATE/DELETE/TRUNCATE 规则按报告实现。结束操作只冻结 session、写个人 feed 事件与 outbox，不再复制成员/流水。没有真实用户成员或没有任何事件的活动 session 结束时可删除，返回 `completionSeq: null`；只有同时存在真实用户成员与至少一条事件时才保留为历史。

## 2. 协议 v5

- `PROTOCOL_VERSION = 5`，所有 req/res/push/close/authOk/ping/pong 帧与 outbox 推送都用 v5，旧版本以 `close 4402` 拒绝。
- 删除 `/user/closeRecover`。公开方法只有 `/user/login`、`/user/register`。
- 删除 `/live/getCurrent`。
- 业务路径其余保留（`/live/*`、`/history/*`、`/voice/*`、`/admin/history/*`），响应里的 `gameId` 继续表示 session id。
- `HISTORY_SCHEMA_VERSION = 2`，`HISTORY_FEED_SCHEMA_VERSION = 2`。

## 3. 公共 DTO 与入参

版本类字段仍是十进制字符串：`revision/completionSeq/eventSeq/cursor/eventId`。

用户对象：`{ _id, nickname, avatarUrl, role }`。
- `/user/register` 只接收 `{nickname, code}`。
- `/user/updateUserInfo` 只接收 `{nickname}`，不再更新头像 URL。
- 头像只由 `/user/uploadAvatar` 更新。
- 管理台 `users` 可写字段只有 `nickname`。
- 注册、资料更新、给分、退分、旁观切换、踢人请求体为严格对象校验；携带旧字段或未知字段返回业务码 `201`「参数包含不支持的字段」，不静默忽略。

统一成员对象 `MemberDto`：

```ts
{
  memberId: string;
  userId: string | null;
  name: string;
  avatarUrl: string | null;
  color: string | null;
  kind: 'player' | 'onlooker' | 'virtual';
  state: 'active' | 'left' | 'kicked';
  score: number;
  isMaster: boolean;
  isAdmin: boolean;
  isOnlooker: boolean;
  isVirtual: boolean;
  isTaiBan: boolean; // userId === 台板普通用户 ID
  isActive: boolean;
  isParticipant: boolean;
  joinedAt: string;
  leftAt: string | null;
}
```

统一事件对象 `ScoreEventDto`：

```ts
{
  eventId: string;
  kind: 'give' | 'refund';
  fromMemberId: string;
  toMemberId: string;
  amount: number;
  refundOf: string | null;
  actorUserId: string;
  opId: string;
  createdAt: string;
}
```

Live 快照 `LiveSnapshot`：

```ts
{
  gameId, roomNo, status, gameName, masterId, revision, createTime, endTime,
  viewerRole, isActiveMember,
  members: MemberDto[],
  adminIds: string[],                 // 在座真实管理员的用户 id
  canBeKickOutMemberIds: string[],
  events: ScoreEventDto[],
  eventCount: number,
  taiBanHadEvent: boolean,
  isShowRevokeBtn: boolean
}
```

房间管理摘要（`/live/getRooms`）：`rooms: [{ roomNo, label, active: LiveRoomSummary | null }]`；`active` 含 `gameId, roomNo, gameName, createTime, memberCount, eventCount, revision, members`。房间列表来自 `desk.rooms WHERE enabled` 并按 `room_no` 排序；`/live/getMyRooms` 返回 `{rooms: LiveSnapshot[]}` 按 `roomNo` 升序。

- `/live/startRoom`：`{roomNo}`，房间必须存在且启用。返回 `{roomNo, gameId, revision}`。
- `/live/join`：`{gameId?, roomNo?}`，返回 `{gameId, roomNo, revision, status, memberId}`。同一用户活动成员已存在则复用；若此前被踢出该场则 205；否则新建成员行（离桌重入不清零旧行）。
- `/live/giveScore`：`{gameId, receiverMemberId, score, opId}`，`opId` 必填。
- `/live/refundScore`：`{gameId, eventId, opId}`，`eventId` 为原 give 事件 id，`opId` 必填；退分追加反向 refund 事件。重复发分/退分返回原结果且 `duplicate: true`。
- `/live/renameGame`：`{gameId, gameName}`。
- `/live/shiftMaster`：`{gameId, newMasterId}`，新桌主是活动真实管理员成员的用户 id。
- `/live/setOnlookers`：`{gameId, toOnlookerMemberIds, toPlayerMemberIds}`。
- `/live/kickMembers`：`{gameId, memberIds}`。仅可踢无事件、非管理员、活动真实成员。
- `/live/addTaiBan`、`/live/closeTaiBan`：`{gameId}`。
- `/live/getInviteCode`：`{roomNo}`。

给分/退分响应与 `live.scores` 推送共用的字段：

```ts
{
  gameId, revision, cause: 'give' | 'refund',
  scores: [{ memberId, score }],
  event: ScoreEventDto,       // 本次新事件或幂等命中的原事件
  eventCount, taiBanHadEvent
}
```

响应额外含 `duplicate: boolean` 和 `isShowRevokeBtn: boolean`；推送不含这两个查看者相关字段。推送帧：

- `live.scores`：`{ type, protocolVersion: 5, gameId, revision, cause, scores, event, eventCount, taiBanHadEvent, serverTime }`
- `live.structureChanged`：`{ type, protocolVersion: 5, gameId, revision, serverTime }`
- `live.kicked`：`{ type, protocolVersion: 5, gameId, revision, serverTime }`
- `live.gameEnded`：`{ type, protocolVersion: 5, gameId, revision, completionSeq, serverTime }`

历史：

- `HistoryDetail`：`{ schemaVersion: 2, gameId, roomNo, gameName, startedAt, completionSeq, finalRevision, endedAt, participantCount, eventCount, members: MemberDto[], events: ScoreEventDto[] }`，没有 `contentHash/recordCount/records`。
- `/history/sync` 返回 `{schemaVersion: 2, snapshotCursor, nextCursor, hasMore, resetRequired, events}`；`game_completed` payload 为 `{gameId, completionSeq, roomNo, gameName, endedAt, finalRevision, participantCount, eventCount, myFinalScore}`；隐藏/恢复 payload 仍为 `{gameId, visible}`。
- `/history/getGame` 仅参与者可读；`/history/setVisibility` 语义不变。
- 管理历史列表项：`{gameId, completionSeq, roomNo, gameName, startedAt, endedAt, finalRevision, participantCount, eventCount, userScore, members}`，没有 `contentHash/recordCount`。管理员详情就是 `HistoryDetail`。用户目录 `totalNum` 按有该用户参与者行的已完成 session 数（`DISTINCT session`）统计，`totalScore` 按该用户所有参与者成员行分数之和统计。
- 管理历史筛选 `userId/minScore/maxScore` 使用该用户在该 session 所有参与者成员行的分数之和；`userId` 需有参与者行。

语音升级为 `edge-2`、`voiceVariant` 当前仅 `female`（四种方言统一女声）：`/voice/getRoomVoices` 请求 `{gameId,dialect,voiceVariant}` 返回 `{voiceVersion,voiceVariant,scores,members:[{userId,nameHash,giveAvailable,receiveAvailable}]}`；`/voice/getClip` 按 `kind` 区分 `{kind:'score',dialect,voiceVariant,score}`（全局 `{score}分`）与 `{kind:'give'|'receive',dialect,voiceVariant,gameId,userId,nameHash}`（`给{昵称}`/`收到{昵称}`）；未就绪返回 `201` 并后台生成；旧 `edge-1` 缓存不复用。

## 4. 测试与运维

- 集成测试启动前必须校验目标数据库名以 `_test` 结尾（默认 `moshang_test`），否则拒绝运行。测试每次 `DROP SCHEMA desk CASCADE` 后用 `db/schema.sql` 重建。
- `npm run typecheck`、`npm run build`、`npm test`、`npm run smoke` 为质量门禁。
- `db:init` 仅允许空 desk schema；`db:reset --yes` 才可 DROP SCHEMA desk CASCADE 后重建并计算校验和；`db:check` 校验 schema_meta 版本/校验和。
- Docker 镜像复制 `db/`，不再复制 `migrations/`。
- 旧客户端不兼容：必须同时发布前端 v5，前端缓存格式版本建议从 1 升到 2；缓存见前端改造报告。
