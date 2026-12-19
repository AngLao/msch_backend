# 陌上茶话 · 后端开发规范（AGENTS.md）

本文件定义 `msch_backend` 仓库（原合并仓库的 `backend/`）的开发约束与规范。本仓库与前端仓库 `msch_frontend` 通过 WebSocket/TCP 持久连接（`protocolVersion: 5`）、HTTP 业务回退 `/api/v1` 与事件轮询 `/api/v1/events/poll`、以及静态资源 HTTP 契约交互，各自独立演进；服务器部署与运维见 [SERVER.md](SERVER.md)，发布记录见 [RELEASE.md](RELEASE.md)，本次 v5 重构的前端改造要求见 [docs/frontend-v5-migration-report.md](docs/frontend-v5-migration-report.md)，内部契约背景见 [docs/v5-refactor-contract.md](docs/v5-refactor-contract.md)。未被本文件覆盖的情况按「类型安全、职责单一、可测试、不引入遗留」的原则处理。

## 2.0 会话工作边界

- 本仓库的每个会话只能查阅、搜索和修改当前 `msch_backend` 工作区内的文件；未经用户在该会话中明确授权，不得访问前端仓库、上级目录或其他仓库，也不得执行作用于这些位置的读取、搜索或修改命令。
- 前端仓库由自己的会话维护。本仓库发现接口、字段、持久连接帧或 HTTP 回退契约需要前端同步时，只在本仓库 `README.md`、`RELEASE.md` 与 `docs/frontend-v5-migration-report.md` 写清变更内容和同步要求，不直接修改 `msch_frontend` 的代码或文档。

# 后端开发规范

## 2.1 技术栈与结构

- Node 26、TypeScript（strict）、ESM、Fastify 5、PostgreSQL 17、`@fastify/websocket` + `ws` WebSocket 长连接、`node:net` TCP 长连接（UTF-8 JSON 行协议），持久连接统一为 `protocolVersion: 5`；`jose` 签发/校验 JWT；`zod` 用于入参校验。
- 分层：`routes.ts`（业务 RPC 方法表、统一鉴权/异常包装与 `req`/`res` 分发）→ `services/*`（业务与事务）→ `db.ts`（连接池、事务、行锁）；`realtime/*` 负责 WebSocket/TCP 连接、行分帧、共享会话协议 `session.ts`、`req`/`res` 帧、Hub 推送与事件轮询缓冲 `events.ts`；`http-api.ts` 负责 HTTP 回退 `/api/v1<path>` 与 `/api/v1/events/poll`；`ingress.ts` 负责公网 35338 入口的 TLS/原始 TCP 首字节分流；`tts/*` 封装外部语音合成与音色表；`wechat.ts` 封装微信开放接口；`config.ts` 集中环境变量；`domain/` 只放跨服务共享的纯规则与校验。
- 禁止在路由/RPC 方法表层写业务逻辑；禁止在服务层拼接传输响应帧；禁止引入未使用依赖。
- 数据库对象统一位于 `desk` schema；**唯一结构真相是单基线 `db/schema.sql`**，不再维护 `migrations/` 顺序迁移链、不再有 `desk.schema_migrations`。DDL 初始化/重置/校验由 `scripts/db.ts` 提供：`db:init`（仅允许空 `desk` schema，写入 `desk.schema_meta` 的 `version/checksum/applied_at`）、`db:reset`（必须显式 `--yes`，`DROP SCHEMA desk CASCADE` 后按 `db/schema.sql` 重建并写入校验和）、`db:check`（比较 `schema_meta` 的版本与校验和）；`:prod` 变体在镜像内运行编译产物（`db:init:prod`、`db:reset:prod`、`db:check:prod`）。Docker 镜像复制 `db/`，不再复制 `migrations/`。
- 数据库命名规则：生产数据库固定为 `moshang`，测试使用独立数据库 `moshang_test`（通过 `TEST_DATABASE_URL` 指定，禁止指向生产）。**集成测试/测试辅助代码在 `DROP SCHEMA desk CASCADE` 与重建前必须校验目标数据库名以 `_test` 结尾（默认 `moshang_test`），否则直接拒绝运行**；测试每次从 `db/schema.sql` 重建，不依赖迁移链。
- 表名统一小写 snake_case 并按领域命名：会话中心为 `sessions`、`session_members`、`score_events`、`session_feed_events`、`session_visibility`、`session_stream_state`；其余为 `users`、`rooms`、`outbox_messages`、`user_voice_clips`、`voice_score_clips`、`admin_audit_log`、`schema_meta`。索引使用 `idx_<表名>_<用途>`、唯一索引使用 `uq_<表名>_<用途>`。不得重新引入旧 `live_*`、`history_*` 表、历史复制表、`migrations/` 或 legacy 表。
- 房间来自 `desk.rooms`（`room_no, label, enabled, created_at`），基线初始化 1/2/3 号桌（大房/小房/四楼）。业务按 `desk.rooms` 查询与校验房间存在且启用，不得把 1–3 号桌写死在业务分支；同一房间同时只允许一个进行中 session（部分唯一索引保证）。
- 会话中心模型：`desk.sessions` 的 `status` 为 `1`（进行中）或 `2`（已结束）；结束的 session 即历史，直接复用其成员与事件账本，不再复制历史快照。禁止重新引入 `history_games/history_members/history_records` 复制表、`contentHash`、`recordCount`、`records`、`recordsLength` 等旧字段。`score_events` 只追加、不更新、不删除；成员分数由事件求和得到，不再存储 `total_score`、`sbs/sas/rbs/ras`、`is_refunded`。
- 不可变与账本约束（`db/schema.sql` 触发器/外键）：`score_events` 拒绝 UPDATE/DELETE/TRUNCATE，且只能追加到进行中的 session；退分必须引用同 session 内反向的原 give 事件（`refund_of` 唯一）。已结束 session 拒绝 UPDATE/DELETE/TRUNCATE，其成员拒绝插入/更新/删除，事件拒绝插入；`session_feed_events` 拒绝 UPDATE/DELETE/TRUNCATE。`session_visibility` 与 `session_stream_state` 可更新。没有真实用户成员或没有任何事件的活动 session 结束时可删除，返回 `completionSeq: null`；只有同时存在真实用户成员和至少一条事件时才保留为历史。
- 数据库自动备份由 `compose.yaml` 的 `backup` 服务执行：每 12 小时（`43200` 秒）用 `pg_dump -Fc` 导出并在校验后写入 `backups` 卷，文件名固定为 `moshang-YYYYMMDDTHHMMSSZ.dump`（UTC），仅保留最近 3 份；自动备份只覆盖本机卷，异地复制与恢复演练仍由运维执行。单基线结构下的破坏性重建（`db:reset:prod -- --yes`）必须先停机并完成可恢复备份，见 [SERVER.md](SERVER.md)。

## 2.2 接口契约与错误

- 全部业务方法可在 WebSocket（`wss://anglaoworkshop.xyz:35338/ws`）或 TCP（`anglaoworkshop.xyz:35338`，IPv6 套接字族）持久连接上经 `req`/`res` 帧调用（`protocolVersion: 5`）：客户端 `{ type:'req', protocolVersion:5, id, path, data }`，服务端 `{ type:'res', protocolVersion:5, id, code, msg, data, encoding?, serverTime }`；`path` 为业务方法路径（如 `/live/giveScore`，以 `/` 开头），`data` 为请求体。所有帧必须携带 `protocolVersion: 5`，版本不匹配下发 `close` 帧（`4402`）后关闭连接；token 无效下发 `close` 帧（`4401`）后关闭连接。除明确的契约升级外不得破坏。
- 协议 v5 删除 `/user/closeRecover` 与 `/live/getCurrent`，公开方法只有 `/user/login`、`/user/register`。其余业务路径保留（`/live/*`、`/history/*`、`/voice/*`、`/admin/history/*`），响应里的 `gameId` 继续表示 session id；`/live/getRooms` 以启用房间列表为准（含 `label` 与 `active` 摘要），`/live/getMyRooms` 返回当前用户已加入的进行中 `LiveSnapshot[]`。
- HTTP 回退：同一业务方法映射为 `POST /api/v1<path>`（如 `/api/v1/live/giveScore`），请求体为 JSON 对象，需认证方法在请求头携带 `Authorization: Bearer <jwttoken>`；服务端始终以 HTTP 200 返回业务信封 `{ code, msg, data, encoding?, serverTime? }`，`code/msg/data/encoding` 语义与持久连接 `res` 帧一致。HTTP 另保留 `/healthz`、静态头像 `/static/avatars/*`、事件轮询 `POST /api/v1/events/poll` 与独立管理台进程；除上述回退与轮询外不得新增业务 HTTP 路由。
- 事件轮询：`POST /api/v1/events/poll` 需认证，请求 `{ cursor: string }`，响应 `data: { cursor, frames, reset }`；首次 `cursor: ""` 返回当前游标且不回放历史，后续返回游标之后的 `live.scores` / `live.structureChanged` / `live.gameEnded` / `live.kicked` 推送帧（结构同持久连接推送，全部带 `protocolVersion: 5`）；游标失效、缓冲溢出或用户重新认证时返回 `reset: true` 与可用游标。客户端约每 2 秒轮询一次。
- 响应码语义固定：`200` 成功、`201` 业务失败（`msg` 可直接展示）、`202` token 失效/连接未认证、`203` 未注册、`205` 牌局不存在/已结束/无权访问、`206` 业务拒绝（如人数上限）；失败时 `data` 为 `null`。
- 框架层异常也必须返回统一 `res` 信封；5xx 细节只进日志，不返回给客户端；未知 `path` 返回 `201`「接口不存在」，且业务错误不得关闭连接。
- 入参必须校验（zod 或显式校验函数）；非法输入返回 `201` 与可读文案。版本类字段（`revision/completionSeq/eventSeq/cursor/eventId/refundOf`）在 JSON 中均为十进制字符串；`MemberDto.memberId`、`ScoreEventDto.eventId` 为不透明标识，不得与数字比较。
- 公开方法（`/user/login`、`/user/register`）可在未认证连接或 HTTP 无 Authorization 时调用；其余方法在进入业务逻辑前统一认证，未认证或 token 无效返回 `202`（持久连接不关闭，HTTP 由客户端静默重登后最多重试一次）。
- 二进制方法（`/live/getInviteCode`、`/voice/getClip`）成功时返回 `code:200`、`encoding:'base64'` 且 `data` 为 base64 字符串；失败时返回普通错误 `res`（`data:null`，无 `encoding`）。`/user/uploadAvatar` 仍以 base64 放在 `data`，服务端单帧上限不小于 12 MiB。
- 用户契约：用户对象固定为 `{ _id, nickname, avatarUrl, role }`（`role` 为 `user|admin|boss`），删除 `province`、`city`、`isDisableRecover` 字段。`/user/register` 只接收 `{nickname, code}`；`/user/updateUserInfo` 只接收 `{nickname}`，不再更新头像 URL 或地区；头像只由 `/user/uploadAvatar` 更新（返回 `{url}`，旧文件仅在没有成员快照引用时清理）；管理台 `users` 可写字段只有 `nickname`。注册门槛（昵称非空）在服务端强制校验。注销只写 `deleted_at` 注销标记，不删除 `users` 行、资料、头像或历史；房间内（进行中场次活动成员或桌主）禁止注销；同一 `openid` 注销后重新注册生成新的 `users.id`（`role='user'`、头像为空需重新上传），旧历史保留但新账号不可见。
- 成员与事件 DTO 统一：`MemberDto` 使用 `memberId` 作为成员唯一标识，`userId` 仅表示关联账号（`virtual` 为 `null`；台板成员为预置普通台板用户 id），并带 `kind`（`player|onlooker|virtual`）、`state`（`active|left|kicked`）、`score`、`isActive`、`isParticipant` 等派生布尔；`MemberDto.name/avatarUrl/color` 为成员行展示快照，历史不因用户后续资料变化而改变；台板为普通用户，成员行 `kind='player'`，`isTaiBan` 按 `userId` 等于台板用户 id 派生。`ScoreEventDto` 使用 `eventId`、`kind`（`give|refund`）、`fromMemberId`、`toMemberId`、`amount`、`refundOf`、`actorUserId`、`opId`、`createdAt`。不得恢复旧 `recordId/senderId/receiverId/totalScore/finalScore/records` 字段。
- 给分/退分入参与响应：`/live/giveScore` 为 `{gameId, receiverMemberId, score, opId}`，`/live/refundScore` 为 `{gameId, eventId, opId}`（`eventId` 为原 give 事件），`opId` 均必填。响应与 `live.scores` 推送共用 `{gameId, revision, cause, scores:[{memberId, score}], event, eventCount, taiBanHadEvent}`；响应额外含 `duplicate` 与 `isShowRevokeBtn`，推送不含这两个查看者相关字段。重复发分/退分返回原结果且 `duplicate: true`。
- 语音接口（`VOICE_VERSION=edge-2`，`voiceVariant` 当前仅 `female`）：`/voice/getRoomVoices` 请求 `{gameId, dialect, voiceVariant}`，返回 `{voiceVersion, voiceVariant, scores, members}`，`scores` 为已就绪的 1–99 整句分值，`members` 仅返回当前活动 `player` 且 `userId !== null` 的真实成员（含台板、不含旁观与 `virtual`），每项为 `{userId, nameHash, giveAvailable, receiveAvailable}`；`/voice/getClip`（base64 mp3，成功带 `encoding: 'base64'`）按 `kind` 区分：`{kind:'score', dialect, voiceVariant, score}` 返回全局 `{score}分` 整句，`{kind:'give'|'receive', dialect, voiceVariant, gameId, userId, nameHash}` 返回 `给{昵称}`/`收到{昵称}` 整句并校验场次访问权、目标成员关系与当前昵称哈希；片段未就绪返回 `201` 错误 `res`（无 `encoding`）并触发后台重建。`dialect` 仅支持 `putonghua/dongbei/shaanxi/cantonese`（默认 `putonghua`），已停用 `taiwan/sichuan` 与其他值返回 `201`「方言参数无效」；未知 `voiceVariant` 返回 `201`「音色方案无效」。返回仍按账号 `userId` 提供，不使用 `memberId`。
- 历史：`HISTORY_SCHEMA_VERSION = 2`、`HISTORY_FEED_SCHEMA_VERSION = 2`。`HistoryDetail` 为 `{schemaVersion: 2, gameId, roomNo, gameName, startedAt, completionSeq, finalRevision, endedAt, participantCount, eventCount, members, events}`，不含 `contentHash/recordCount/records`；`/history/getGame` 仅参与者可读，不再生成或校验内容哈希；`/history/sync` 返回 `{schemaVersion: 2, snapshotCursor, nextCursor, hasMore, resetRequired, events}`，`game_completed` payload 为 `{gameId, completionSeq, roomNo, gameName, endedAt, finalRevision, participantCount, eventCount, myFinalScore}`，隐藏/恢复 payload 仍为 `{gameId, visible}`；`/history/setVisibility` 语义不变。
- 管理历史：`/admin/history/list` 列表项为 `{gameId, completionSeq, roomNo, gameName, startedAt, endedAt, finalRevision, participantCount, eventCount, userScore, members}`，不含 `contentHash/recordCount`；`members` 为 `MemberDto[]`，包含该场次全部成员行（含离桌/被踢历史行）。管理员详情就是 `HistoryDetail`。`userId/minScore/maxScore` 筛选按该用户在该 session 所有参与者成员行分数之和计算，`userId` 需有参与者行；用户目录 `totalNum` 按有该用户参与者行的已完成 session 数（`DISTINCT session`）统计，`totalScore` 按该用户所有参与者成员行分数之和统计。
- 语义规则：`isParticipant` 指真实用户成员行（`kind` 为 `player/onlooker`、`userId` 非空，含 `left/kicked` 历史行与台板普通用户）；`participantCount` 为参与者成员行数；`eventCount` 为该 session 的 `score_events` 总行数（give + refund）；`taiBanHadEvent` 表示任一事件涉及台板普通用户；`myFinalScore` 与 `userScore` 为该用户在 session 内所有参与者成员行分数之和；`isShowRevokeBtn` 仅当查看者为管理员/老板、session 进行中且存在尚未被 refund 的 give 事件时为 `true`。

## 2.3 业务与并发规则

- 同桌写操作必须经事务 + 行锁（`SELECT ... FROM desk.sessions WHERE id = $1 FOR UPDATE` 锁定 session 行）串行化；跨资源竞争（如按房间开局）必要时使用 `pg_advisory_xact_lock`。
- 多人给分是原子转账，桌内净分之和恒为 0；分数由事件账本求和得到，不在成员行存储总分。每次给分/退分必须在同一事务内校验成员状态、追加 `score_events` 事件并递增 session `revision`；不得更新或删除已有事件。
- 退分是反向事件：为原 give 事件追加 `kind='refund'`、`fromMemberId/toMemberId` 互换、`amount` 相同、`refundOf` 指向原 give 的事件；原 give 事件保持不变。`refund_of` 唯一，同一 give 事件只能被退一次。
- 幂等必须基于明确的幂等键（客户端 `opId`）或可证明安全的机制：`opId` 对给分/退分均必填，`(session_id, actor_user_id, op_id)` 唯一；同一 `opId` 重复请求且参数一致时返回原结果并标记 `duplicate: true`，参数不一致时明确拒绝；不得让正常的连续合法操作被隐式吞掉。同一 `eventId` 已退分时不追加新事件，返回已存在的退分结果并标记 `duplicate: true`。
- 权限必须在服务端校验：管理操作以 `desk.users.role IN ('admin','boss')` 为准，老板拥有管理员全部权限但无专属台板接口，普通用户只能加入房间、给分和查看自己参与过的对局；普通用户退分、开桌、结束、改桌主、旁观切换、踢人、开/关台板和管理写操作一律拒绝；旁观者限制、已离桌/被踢成员限制与已结束 session 拒绝写入同样在服务端校验。管理员/老板身份每次请求从数据库读取，不信任 token 内角色。
- 管理员/老板唯一标识使用小程序身份的微信 `openid`（`desk.users` 通过部分唯一索引保证未注销用户 `openid` 唯一），授权与撤销按 `openid` 定位，不使用内部成员 `id`；角色仍存于该用户记录的 `role` 字段。
- 房间与场次：房间列表与标签来自 `desk.rooms WHERE enabled` 并按 `room_no` 排序，业务不得写死 1–3；只有管理员能开始/结束房间；每次开始生成新 session，同一房间同时只允许一场进行中，上一场成员和分数不得带入新场次，已结束 session 即历史并保留按参与者可见性过滤。房间二维码使用房间编号 `roomNo` 作为 scene，不绑定单场 `gameId`；管理员可提前生成打印，成员扫码或打开分享卡片时按房间编号解析当前进行中的场次，未开局或已结束返回明确不可加入提示。微信官方小程序码接口不可用时降级为标准二维码，内容编码固定加入路径，供小程序内“扫码加入”识别；官方码可用时优先使用官方码。
- 成员身份与状态机：session 状态（1 进行中/2 已结束）、成员 `kind`（`player/onlooker/virtual`）与 `state`（`active/left/kicked`）转换必须在服务端集中实现，前端校验只是体验优化。`memberId` 是成员唯一标识；同一用户在同一 session 可能因离桌后重入而拥有多个成员行（旧行保留 `state='left'` 与旧分数，新行重新计分），活动成员唯一性由部分唯一索引保证（每 session 每用户最多一个 active 行）。`/live/join` 对已存在活动成员复用原 `memberId`；此前被踢出该场返回 `205`；否则新建成员行，不得清零旧行。台板是基线预置的普通 `user` 账号（固定 ID `000000000000000000000001`），成员行按普通 `player` 参与；`virtual` 成员 `user_id IS NULL`。`/live/addTaiBan`/`/live/closeTaiBan` 以普通成员行加入/离桌（`state='left'` 保留旧行与流水），不再删除台板成员行。
- 踢人只允许踢无事件、非管理员/老板、活动真实成员（`player/onlooker`）；台板作为普通玩家适用普通规则，虚拟成员不参与踢人。管理员/老板 ID 列表（`adminIds`）、可踢列表（`canBeKickOutMemberIds`）与成员派生标记均由服务端计算，前端不自行推断。
- 历史可见性：删除记录采用按用户隐藏（`session_visibility` + 个人 feed 事件），不得影响其他用户数据；隐藏/恢复只写可见性状态与个人事件，不修改 session、成员或事件账本。
- 时间统一使用 timestamptz（UTC）；ID 统一由 `ids.ts` 生成（session/member 等字符串 ID；`score_events.id` 为 bigint identity，对外以十进制字符串 `eventId` 返回）；禁止用 `userId` 冒充 `memberId` 或把版本字符串当数字比较。

## 2.4 持久连接与 HTTP 回退规范（protocolVersion: 5）

- 公网拓扑：服务器安全组/防火墙只开放 TCP 35338 入站，HTTPS/WSS、HTTP 回退、事件轮询、静态头像与原始 TCP 业务长连接全部复用该端口，不再假设 443 或 22 入站。`edge` 服务使用 `network_mode: host` 直接监听宿主机 `35338`（IPv4/IPv6 双栈），在连接前写入 PROXY protocol v1 头并转发到只绑定宿主机回环 `127.0.0.1:35339` 的 `api` 入口；Docker 容器内网保持默认 IPv4，不要求启用容器 IPv6 网络。`api` 入口解析并剥离 PROXY 头后按首字节把 TLS（`0x16`）转发到容器内 Caddy（`caddy:443`，继续携带 PROXY protocol），其余流量与空闲连接进入业务 TCP 服务并记录真实客户端 IP；Caddy 不做宿主机端口发布，承载 `https://anglaoworkshop.xyz:35338` / `wss://anglaoworkshop.xyz:35338/ws`，只反向代理 `/ws`、`/api/v1`、`/healthz`、`/static/avatars/*` 到 `api:3100`，不代理管理台。Web 管理台只在 `admin` profile 下运行，仅允许局域网访问：宿主机只把 `admin:3200` 发布到 `.env` 指定的局域网地址 `ADMIN_BIND_IP:ADMIN_LOCAL_PORT`（默认 `127.0.0.1:9443` 仅兜底），公网 35338 不提供 `/admin`，不得通过公网 Caddy、隧道或 `0.0.0.0` 暴露。业务 TCP 监听使用 IPv6 套接字族（IPv6 双栈 `::`，可接受 IPv4-mapped 连接），内部端口为 `TCP_PORT`，容器内入口端口为 `INGRESS_PORT`，`INGRESS_PORT=0` 可关闭入口。连接日志记录客户端 IP 与 `ipVersion`（4/6）。`PUBLIC_BASE_URL` 生产默认带 `:35338`。token 不得放入 URL、路径或日志（Fastify 日志必须脱敏 `Authorization`/jwttoken 请求头）。
- 协议一致：WebSocket 与 TCP 共用 `realtime/session.ts` 的帧类型、`authOk`/`ping`/`pong`/`res`/`close` 语义与 `protocolVersion: 5`；两者通过共享 Hub 按用户维度推送，允许同一用户多端/多通道短暂并存，任一连接建立或关闭都不得改变登录态、房间成员状态或触发离开房间。WebSocket 每条文本消息承载一帧 JSON（不要求 `\n`，服务端兼容换行分隔的消息），关闭前必须先下发 JSON `close` 帧再关闭 WebSocket。
- TCP 帧边界为 UTF-8 JSON 行协议：每帧一行 JSON，以 `\n` 结尾，帧内不得有未转义换行；接收端必须按字节流处理任意分片与粘包，忽略空行并兼容 `\r\n`。WebSocket 使用 `@fastify/websocket` + `ws`，`maxPayload` 设为 12 MiB；HTTP 路由 `bodyLimit` 同为 12 MiB。所有通道单帧/单请求体上限不小于 12 MiB（`MAX_FRAME_BYTES = 12 MiB`），超限断开/拒绝。所有帧必须携带 `protocolVersion: 5`，版本不匹配（含旧 v4 帧）时先下发 `close` 帧（`code: 4402`）再关闭连接；未知帧忽略。
- 连接建立后保持常驻，不因未认证或未发送 `auth` 而关闭；客户端有 token 时发送 `{"type":"auth","protocolVersion":5,"token":"..."}`，`auth` 可在任意时刻再次发送以绑定或刷新连接身份，成功返回 `authOk`；token 无效/过期时先下发 `close` 帧（`code: 4401`）再关闭连接，并解除该连接的已认证绑定。公开方法（仅 `/user/login`、`/user/register`）可在未认证连接调用，其余方法在未认证时返回 `res` 业务码 `202` 且不关闭连接。用户认证成功时清空该用户的 HTTP 事件轮询缓冲并推进游标，使旧游标失效。
- 服务端帧固定为 `authOk`、`ping`、`pong`、`res`、`close`、`live.scores`、`live.structureChanged`、`live.gameEnded`、`live.kicked`，均携带 `protocolVersion: 5`；`authOk`/`ping`/`pong`/`res`/`close` 及业务推送带 `serverTime`。服务端每 30 秒向所有打开连接（含未认证连接）发送 `ping`，收到 `ping` 回复 `pong`；客户端按 75 秒无消息自行判定连接失效。
- `req` 帧：`id` 满足 `/^[A-Za-z0-9_-]{1,64}$/` 且同连接唯一，服务端对每个 `id` 必须且只能返回一个 `res` 帧，重复 `id` 忽略；并发请求可乱序完成；响应与推送业务语义共用 `services/*`。`/live/endGame` 的 Outbox `live.gameEnded` 帧同样使用 `protocolVersion: 5`。
- 推送帧字段：`live.scores` 为 `{type, protocolVersion:5, gameId, revision, cause, scores, event, eventCount, taiBanHadEvent, serverTime}`（`scores` 为 `[{memberId, score}]` 绝对总分快照，`event` 为本次新事件或幂等命中的原事件）；`live.structureChanged` 与 `live.kicked` 为 `{type, protocolVersion:5, gameId, revision, serverTime}`；`live.gameEnded` 为 `{type, protocolVersion:5, gameId, revision, completionSeq, serverTime}`。给分/退分响应体与 `live.scores` 推送使用同一份增量数据，响应额外携带 `duplicate`、`isShowRevokeBtn`，推送不携带这两个查看者相关字段。
- 分数变动推送绝对总分快照 + `revision` + 必要聚合字段（`event`, `eventCount`, `taiBanHadEvent`）；客户端据此幂等合并；收到更低或相同 `revision` 的旧帧不得覆盖新状态。
- 结构性写操作只推送刷新信号 `live.structureChanged`；`live.gameEnded` 只触发客户端历史同步；`live.kicked` 要求被踢者离开房间。
- `/user/logOff` 仅写注销标记；正在房间内（进行中场次活动成员或桌主）时返回业务失败；成功响应送达后关闭该用户全部已认证持久连接（WebSocket 与 TCP，不发 `close` 帧；HTTP 回退由响应完成回调触发同一 Hub 关闭）；其余业务失败与框架异常统一以 `res` 业务码返回，不关闭连接。
- 事件轮询缓冲由 `realtime/events.ts` 按用户维护，推送帧在发送到 Hub 的同时写入缓冲；`notify.ts` 必须同时完成两件事，不得只广播给持久连接而漏掉 HTTP 轮询。
- 连接关闭/出错必须清理 Hub 映射；服务停止时正确关闭所有连接（含未认证连接）与连接池。

## 2.5 安全与数据

- 密钥与凭据只来自环境变量/受保护的环境文件，不写入代码、不提交仓库；`.env.example` 只保留占位值。
- 微信登录必须用 `wx.login` 的 code 换取 openid，不允许生产环境接受 mock 身份。
- 头像与静态资源访问必须校验文件名、防目录穿越；上传文件按魔数识别类型并限制大小；旧头像清理失败不影响主流程；头像只允许通过 `/user/uploadAvatar` 更新。
- 错误日志不得包含 token、openid 等敏感信息；Fastify 日志必须脱敏 `Authorization` 与 jwttoken 请求头；用户输入仅做长度/空白校验，接入内容安全前不得宣称已完成内容审核。
- SQL 全部使用参数化查询；禁止拼接用户输入。
- 语音缓存：外部 TTS 只允许服务端调用，地址/版本等来自环境变量；仅合成清洗后的注册用户昵称（`给{昵称}`/`收到{昵称}`）与固定分值模板（`{score}分`），不接受客户端自由文本；生产环境禁止 `TTS_MOCK`；日志不得输出昵称；改名时删除旧文件与记录后再生成新片段；缓存目录只位于 `STATIC_DIR/voice`（`<voiceVariant>/<dialect>/<give|receive|score>/`），不通过公开静态路由暴露；`edge-1` 旧缓存不迁移不沿用，服务启动与房间查询后台生成 `female` 四种方言 1–99 分整句。
- 数据库重建安全：`db:reset`/`db:reset:prod` 没有 `--yes` 必须直接拒绝；生产只允许在停机、完成并验证离机备份后执行 `db:reset:prod -- --yes`，它会 `DROP SCHEMA desk CASCADE` 并丢弃全部旧用户、场次、历史与账本数据。`db:init` 只允许空 `desk` schema。集成测试/测试辅助脚本必须拒绝非 `_test` 数据库。不得手工修改 `desk.schema_meta` 来绕过 `db:check`；不得重新引入迁移链或历史复制表。
- 新增/修改接口必须同步更新本仓库 `README.md`、`RELEASE.md` 与冒烟脚本；接口定义变化还须在本仓库 `README.md`、`RELEASE.md` 与前端改造报告（涉及 v5 时）写明前端需要同步的内容，并由前端仓库自己的会话更新 `msch_frontend` 的 `docs/backend-api.md`。本仓库会话不得越界修改前端仓库。

## 2.6 后端质量门禁

```bash
npm run typecheck
npm run build
npm test          # 需要 PostgreSQL 17 测试库；目标库名必须 _test 结尾
npm run smoke     # 需要可用的测试环境与 WX_MOCK 配置
```

- 集成测试启动前必须校验目标数据库名以 `_test` 结尾（默认 `moshang_test`，`TEST_DATABASE_URL`），否则拒绝运行；每个用例/运行前 `DROP SCHEMA desk CASCADE` 后用 `db/schema.sql` 重建，不再执行迁移链。
- 涉及计分、退分、幂等、并发安全、成员离桌重入、历史同步、权限、状态机、推送的改动必须补充或更新端到端冒烟用例。
- 不得通过关闭校验、跳过鉴权、放宽事务隔离来绕过问题。
- 不得提交 `dist/`、`node_modules/`、`.env`、密钥文件或日志。
- 发布前可用 `npm run db:check`（`:prod` 环境用 `db:check:prod`）核对目标库 `schema_meta` 的版本与校验和；不得把 `db:reset` 当作常规检查手段。

---

# 通用约定

- Git 仓库：`msch_backend` 为独立后端仓库，`main` 为稳定分支；前端位于独立仓库 `msch_frontend`。功能分支开发后合并，本仓库不保留合并前旧仓库的 Git 历史。
- 提交信息使用 Conventional Commits：`feat(scope):`、`fix(scope):`、`refactor(scope):`、`chore(scope):`、`docs(scope):`；中文描述可以，scope 用英文小写。
- 一次提交只做一件事，每阶段可独立回退；不得提交密钥、个人数据、日志、`dist/`、`node_modules/`。
- 不得 force push 或重写已推送历史；不修改 `.gitattributes` 已声明的二进制类型策略。
- 任何功能改动完成后，必须通过本节质量门禁，并在交付说明中如实写明已验证与未验证的内容。
- 服务器后端维护手册：`SERVER.md` 是部署、日常更新、数据库初始化/重置、备份与恢复、凭据轮换和故障排查的统一入口；`compose.yaml`、`Caddyfile`、`Dockerfile*`、`.env.example`、`db/schema.sql` 或 `package.json` 的数据库脚本变更时必须同步修订 `SERVER.md`。
- 接口文档：本仓库 `README.md` 维护后端接口契约实现细节；需要前端消费的接口、字段、错误码、WebSocket/TCP 帧或 HTTP 回退/事件轮询变更时，在该文件和 `RELEASE.md` 标明前端需同步的内容与是否必须同步发布；v5 及后续破坏性契约变化还须在 `docs/frontend-v5-migration-report.md`（或对应的新迁移报告）说明缓存、同步、乐观更新与回归要求。前端仓库的 `docs/backend-api.md` 由前端仓库独立会话更新，本仓库会话不得直接修改。
- 发布约定：每次后端相关更新完成并通过质量门禁后，把本次相关的代码、测试和文档提交到本地 Git，**不执行 `git push`**；只提交本次相关改动，不混入工作区中原有的无关修改。提交后更新 `RELEASE.md`，记录发布代码提交、`db/schema.sql` 结构/数据影响（是否需要 `db:init` 或停机备份后的 `db:reset:prod -- --yes`）、前端是否需同步发布、推送与服务器更新命令、初始化或验证步骤，并提交该文档。推送和服务器执行由维护者手动完成。
