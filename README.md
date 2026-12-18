# 陌上茶话后端

Node 26 + TypeScript（strict）+ Fastify 5 + PostgreSQL 17 + WebSocket（`@fastify/websocket` + `ws`）/ `node:net` TCP 持久连接（`protocolVersion: 4`）+ HTTP 业务回退 `/api/v1` 的单进程模块化单体。本仓库 `msch_backend` 为独立后端仓库（原合并仓库的 `backend/`）；业务已拆分为 **Live、History、Personal Visibility、Admin History、Outbox、用户** 六个职责，接口契约以本仓库 `AGENTS.md` 与 `docs/` 为背景，实际以本目录代码与迁移为准。服务器部署与运维见 [SERVER.md](SERVER.md)，发布记录见 [RELEASE.md](RELEASE.md)；前端仓库为 `msch_frontend`。

## 目录与数据库

```text
msch_backend 仓库根
├─ migrations/
│  ├─ 001_init.sql                 # 用户、旧 desks/desk_members/score_records/hidden_desks
│  ├─ 002_roles_and_fixed_rooms.sql# 用户角色、固定房间、旧自由桌结束
│  ├─ 003_live_history.sql         # Live/History/Visibility/Feed/Outbox 与不可变触发器
│  ├─ 004_default_taiban.sql       # 默认台板成员
│  ├─ 005_drop_empty_histories.sql # 清理空房间历史
│  ├─ 006_user_voice_clips.sql     # 注册用户昵称语音缓存元数据
│  ├─ 007_remove_voice_dialects.sql # 删除已停用方言的昵称语音缓存记录
│  ├─ 008_admin_audit_log.sql      # 管理台数据修改审计（不记录字段值）
│  ├─ 009_drop_legacy_tables.sql   # 删除已稳定的历史旧表 desks/desk_members/score_records/hidden_desks
│  └─ 010_openid_identity.sql      # 用户身份统一为 openid、profile_updated_at、用户标识列扩容与历史数据改写
├─ src/
│  ├─ admin/                       # 独立管理进程：认证、数据库浏览器、指标与缓存检查
│  ├─ monitor/                     # 主机指标解析、只读 Unix Socket 客户端与 API 指标
│  ├─ sysmon/                      # 宿主机只读指标采集进程
│  ├─ domain/                      # canonical JSON、SHA-256、历史完整性/账本、用户规则
│  ├─ services/                    # live-* / history-* / admin-history / outbox / voice
│  ├─ tts/                         # Edge TTS 请求、音色表、静音裁剪与规范化
│  ├─ realtime/                    # Hub、WebSocket/TCP v4 连接、共享会话协议、事件轮询缓冲、连接日志
│  ├─ http-api.ts                  # HTTP 回退 POST /api/v1<path> 与事件轮询 /api/v1/events/poll
│  ├─ ingress.ts                   # 公网 35338 同端口 TLS/原始 TCP 首字节分流
│  ├─ routes.ts / schemas.ts       # TCP RPC 方法表与 zod 校验
│  └─ db.ts / auth.ts / config.ts
├─ scripts/
│  ├─ migrate.ts                   # DDL 迁移执行器
│  ├─ openid-migration.ts          # 迁移 010 的事务内历史哈希重算与语音缓存改名
│  ├─ backup-db.sh                 # backup 容器每 12 小时自动备份数据库并保留最近 3 份
│  ├─ admin-password.ts            # 管理台密码哈希生成（隐藏输入/标准输入）
│  └─ smoke.ts                     # TCP v4 RPC 冒烟，可选管理台冒烟
├─ admin/                          # 管理台静态页面（无构建步骤、无外部 CDN）
└─ test/                           # 领域单测 + 真实 PostgreSQL 17 集成测试
```

- 历史旧表 `desks/desk_members/score_records/hidden_desks` 已由 `009_drop_legacy_tables.sql` 删除；旧数据导入脚本同步移除，当前业务只读写 Live/History/Outbox 等表。
- 历史表 `history_games/history_members/history_records/history_feed_events` 通过触发器拒绝 `UPDATE/DELETE/TRUNCATE`；`history_visibility` 与 `history_stream_state` 可更新。
- 迁移 `010_openid_identity.sql` 会把实时、历史、语音、管理员与 Outbox 中的用户标识从内部成员 id 改写为微信 openid，并把所有用户标识列扩到 `varchar(64)`；同一迁移还需由迁移执行器（`scripts/migrate.ts`）在事务内重算全部历史 `content_hash`、同步 `history_feed_events.payload.contentHash` 并重命名昵称语音缓存文件。生产升级必须先备份数据库与静态资源卷，并只通过 `npm run migrate` / `npm run migrate:prod` 执行，不要只手工执行 SQL 文件。
- `history_stream_state` 单行锁负责 `completionSeq` 与 `eventSeq`；历史事件序号由触发器串行分配，提交前对外不可见。
- 对局结束在同一事务内生成不可变历史、每个参与者的 `game_completed` 事件和 Outbox 消息；Outbox Worker 在 API 进程内以租约、退避、`FOR UPDATE SKIP LOCKED` 投递，不等待客户端 ACK。
- 历史表不依赖 `desk.users` 外键；未注册/注销不会破坏历史快照。

## 运行与质量门禁

需要 PostgreSQL 17。接口测试使用真实数据库，不使用 PGlite 替代：

```bash
npm install
npm run typecheck
npm run build
npm test             # 默认 TEST_DATABASE_URL=postgresql://moshang@127.0.0.1:55432/moshang_test
npm run smoke        # 需要另行启动 API，且目标是独立测试库
```

集成测试每个用例会重建 `desk` schema（`001`→`010`），请只把 `TEST_DATABASE_URL` 指向一次性测试库。可用 `docker compose -f compose.dev.yaml up -d` 或本机 PostgreSQL 17，端口不同时设置 `TEST_DATABASE_URL`。管理台相关单元测试不依赖数据库。

本地启动 API（`WX_MOCK=1` 仅用于测试）：

```dotenv
NODE_ENV=development
PORT=3100
DATABASE_URL=postgresql://moshang:moshang-local@127.0.0.1:5432/moshang
JWT_SECRET=<至少 32 字符>
WX_MOCK=1
PUBLIC_BASE_URL=http://127.0.0.1:3100
STATIC_DIR=./data/static
# 本地测试可用假音频，不访问外部 TTS
TTS_ENABLED=1
TTS_MOCK=1
TTS_VOICE_VERSION=edge-1
```

```bash
npm run migrate
npm run dev
npm run smoke
```

`npm run smoke` 要求测试库无进行中场次，脚本默认连接 TCP `::1:3101`（可用 `SMOKE_TCP_HOST`、`SMOKE_TCP_PORT` 覆盖）、HTTP `http://127.0.0.1:3100` 与 WebSocket `ws://127.0.0.1:3100/ws`（可用 `SMOKE_HTTP_BASE_URL`、`SMOKE_WS_URL` 覆盖），会用 mock 微信身份创建临时用户并走完：TCP/WebSocket v4 连接与 `req`/`res` 帧、`close` 帧 `4401/4402`、未认证连接、HTTP 回退信封与 Bearer 鉴权、事件轮询、头像 URL 查询参数原样保存、固定房间开局/加入/踢人、Live RPC 与实时推送同 revision、给分幂等、退分、结束 Outbox、个人历史同步/哈希、隐藏可见性、权限与管理员角色实时撤销。设置 `SMOKE_ADMIN_ORIGIN`、`SMOKE_ADMIN_USERNAME`、`SMOKE_ADMIN_PASSWORD` 后还会验证管理台登录、Cookie 属性、CSRF、数据库查询、禁止字段写入以及（开启编辑时）白名单修改与审计；普通测试环境未启用管理台时可省略这些变量，设置时 `SMOKE_ADMIN_ORIGIN` 使用 `http://127.0.0.1:<端口>`。

## 管理台（仅服务器本机）

管理台是独立进程，不在公网 API 进程的路由中，也不经过公网 Caddy。Compose 使用 `admin` profile 启动 `admin` 与 `sysmon`；`admin` 在 Docker 内网监听 3200，只把宿主机端口发布到 `127.0.0.1:${ADMIN_LOCAL_PORT:-9443}`，不需要管理域名或 TLS 证书。远程使用时通过 SSH 端口转发，不能从局域网或公网直接访问。完整步骤见 [SERVER.md](SERVER.md)。

- 入口：`http://127.0.0.1:9443/admin/`（端口由 `ADMIN_LOCAL_PORT` 指定）。凭据由 `ADMIN_USERNAME` 与 `ADMIN_PASSWORD_HASH` 配置，独立于小程序 JWT；哈希由 `npm run admin:password:prod` 生成。
- 远程访问：在管理终端执行 `ssh -N -L 9443:127.0.0.1:9443 anglao@服务器`，再打开本机 `http://127.0.0.1:9443/admin/`。也可在服务器本机用浏览器访问。
- 认证：登录后的随机会话只保存在管理进程内存，重启即失效；Cookie 为 `HttpOnly`、`SameSite=Strict`（仅本机 HTTP，不设置 `Secure`），30 分钟空闲过期、8 小时绝对过期。所有修改请求同时校验同源 Origin、会话和 `x-admin-csrf` 请求头。登录失败限速，失败不写数据库。管理接口使用独立 JSON 和真实 HTTP 状态码，不使用小程序统一信封。
- 只读指标：`GET /admin/api/metrics` 返回主机负载（1/5/15 分钟、CPU、内存、交换区、运行时间）、默认路由网卡的上下行速率与累计字节、API 的连接/业务长连接/连接池指标、PostgreSQL 连接数与状态；其中业务长连接指标合并统计 TCP 与 WebSocket，包含当前在线用户（用户 ID、昵称、连接数、最早连接时间）、当前连接收发字节与合计、当前进程累计收发字节与合计，以及已认证/未认证连接数。累计值从 API 进程本次启动开始，进程重启后归零；字节数是业务长连接应用层收发量（含协议与心跳帧，不含 HTTPS 静态资源）。`GET /admin/api/voice-cache` 返回语音缓存的健康、失败、版本/昵称过期、缺失、大小不符、路径无效和孤儿文件统计。
- 连接日志：管理台「连接日志」页展示业务 TCP/WebSocket 的连接建立/断开、身份认证成功或失败、退出登录、业务 RPC 请求（含成功与被拒，展示请求路径/操作、结果码与消息；HTTP 回退业务请求以连接 ID `0` 记录，高频事件轮询不逐条记录）以及协议版本不匹配 `4402`、单帧超限等协议异常；每条记录包含客户端 IP（IPv4-mapped 地址规范化为 IPv4，不记录端口；经 Caddy 的 WebSocket/HTTP 连接优先取受信反向代理提供的客户端 IP），支持按类别、结果和关键字（用户、IP、路径、消息）筛选，并在页签可见时每 5 秒刷新。`GET /admin/api/connection-logs?limit=200` 经只读 Unix Socket `/logs` 从 API 进程读取，最多返回最近 500 条，日志只保存在 API 进程内存中，进程重启后清空；不记录 token 或原始报文，指标与日志中的用户 ID 为 openid，消息与路径会清理控制字符并截断，用户昵称由管理进程按 openid 从 `desk.users` 解析。该功能不新增数据库表或迁移，也不改变小程序 v4 契约。
- 数据库：`GET /admin/api/tables` 从 `pg_catalog` 读取 `desk` 表结构；`POST /admin/api/tables/:table/query` 支持列筛选、排序、分页，在 `REPEATABLE READ READ ONLY` 事务中执行并设置 5 秒语句超时；不提供任意 SQL、插入或删除。
- 受控修改：`POST /admin/api/tables/users/update` 仅在 `ADMIN_DB_WRITES=1` 时可用，只接受昵称、省份和城市，要求主键与 `xmin` 行版本同时匹配；冲突返回 409。昵称复用服务端昵称校验；改名后由游戏 API 现有的语音哈希检查按需重建，管理台不直接操作游戏进程的 TTS 队列。其余 `desk` 表全部只读。
- 审计：成功的数据修改与审计记录在同一事务写入 `desk.admin_audit_log`，只记录操作者、表、主键、修改列名和时间，不记录字段值；`GET /admin/api/audit` 只返回这些元数据。
- 语音缓存检查只返回聚合统计和方言名，不返回昵称、用户 ID、文件名或音频；校验路径位于 `STATIC_DIR/voice` 内、不跟随符号链接，不提供试听、下载、删除或重建。
- 主机指标由只读 `sysmon` 进程读取宿主机 `/proc` 后经共享卷 Unix Socket 提供；公网 API 的只读指标 Socket 提供连接数、在线用户的用户 ID/连接数/连接时间/收发字节与当前进程累计业务流量，不返回 token、openid 或原始报文，也不新增公网监听端口。在线用户昵称由管理进程按用户 ID 从 `desk.users` 解析；昵称解析失败时仍显示用户 ID 和流量。采集器或指标 Socket 不可用时对应区块显示不可用，登录和数据库功能不受影响。

## 接口契约（WebSocket/TCP v4 与 HTTP 回退）

- 业务方法支持三种通道并共享同一套业务实现、业务码与幂等语义：WebSocket（`wss://anglaoworkshop.xyz/ws`，`protocolVersion: 4`）→ TCP（`anglaoworkshop.xyz:35338`，IPv6 套接字族，UTF-8 JSON 行协议）→ HTTP（`POST https://anglaoworkshop.xyz/api/v1<path>`）。前端按该优先级自动切换；服务端允许同一用户在多通道/多端短暂并存，任一连接建立或关闭都不改变登录态、房间成员状态或触发离开房间。
- 持久连接业务调用：`req.path` 为业务方法路径（如 `/live/giveScore`，以 `/` 开头），`req.data` 为请求体；响应 `res` 帧的 `code / msg / data` 语义：`200` 成功、`201` 业务失败（`msg` 可直接展示）、`202` 登录失效/未认证、`203` 未注册、`205` 对局不存在/已结束/无权访问、`206` 业务拒绝；失败时 `data` 为 `null`。
- HTTP 回退：`POST /api/v1<path>` 请求体为 JSON 对象，需认证方法携带 `Authorization: Bearer <jwttoken>`；服务端始终以 HTTP 200 返回 `{ code, msg, data, encoding?, serverTime? }` 业务信封，字段语义与持久连接一致；业务失败也返回 HTTP 200 + 业务码。二进制方法（`/live/getInviteCode`、`/voice/getClip`）成功时 `code: 200`、`encoding: 'base64'` 且 `data` 为 base64 字符串，失败时 `data: null` 且无 `encoding`。`/user/uploadAvatar` 的 base64 仍放在 `data.data`，HTTP bodyLimit 与持久连接单帧上限均为 12 MiB。
- 事件轮询：`POST /api/v1/events/poll`（需认证，请求 `{ cursor: string }`，响应 `data: { cursor, frames, reset }`）。首次 `cursor: ""` 返回当前游标、`frames: []`、`reset: false` 且不回放历史；后续返回游标之后的 `live.scores` / `live.structureChanged` / `live.gameEnded` / `live.kicked` 推送帧（结构与持久连接推送相同，带 `protocolVersion: 4`）；游标失效、缓冲溢出或用户重新认证返回 `reset: true` 与新的可用游标。
- 版本类 BIGINT（`revision`、`completionSeq`、`eventSeq`、同步游标）在 JSON 中均为十进制字符串；事件轮询 `cursor` 也是十进制字符串。

### User

- `/user/login`（公开）、`/user/register`（公开）、`/user/closeRecover`（公开，当前返回 `201`「当前版本不支持账号找回」）。
- 用户身份统一为微信 openid（`/^[A-Za-z0-9_-]{1,64}$/`）：`/user/login` 返回 `{ jwttoken, openid }`；JWT 的 subject 为 openid 且包含 openid 声明（旧版以内部成员 id 签发的 token 会按登录失效处理，由前端静默重新登录）；`/user/getUserInfo` 返回 `UserInfo`（含 `openid`、`nickname`、`avatarUrl`、`profileUpdatedAt`、`province`、`city`、`role`、`isDisableRecover`），不再返回 `_id`；`/user/register` 与 `/user/updateUserInfo` 返回 `UserProfile`（`openid`、`nickname`、`avatarUrl`、`profileUpdatedAt`）。
- 新增 `/user/getProfiles`（登录）：请求 `{ openids }`（1–100 个合法 openid，按 openid 去重），返回 `{ profiles: UserProfile[] }`；只返回存在且未注销用户的公开展示资料，不存在的 openid 省略，不返回角色、省份、城市等私有字段，保持请求顺序。
- `profileUpdatedAt`（数据库 `desk.users.profile_updated_at`，ISO 8601 UTC）在注册、昵称或头像实际变更（含管理台修改昵称）时推进；仅改省份/城市或提交相同昵称/头像不推进。
- `/user/updateUserInfo` 将 `avatarUrl` 按字符串原样保存（允许带 `?v=<时间戳>` 查询参数）并由 `/user/getUserInfo`、`/user/getProfiles` 原样返回；静态头像路由忽略查询参数，旧头像清理同样忽略查询参数；头像实际变更（含 `/user/uploadAvatar`）也会推进 `profileUpdatedAt`。
- `/user/uploadAvatar`（`req.data.data` 为 base64，可带 data URL 前缀；服务端单帧上限 12 MiB）、`/user/logOff`（成功响应送达后服务端关闭该用户全部已认证持久连接，WebSocket 与 TCP 均关闭；客户端清空连接认证状态并继续维护未认证连接或 HTTP 通道；注销时 openid 改写为合法标识 `deleted_<内部 id>`，历史快照保留原 openid）。
- 实时、历史、语音、管理员与 Outbox 中的 `userId`、`senderId`、`receiverId`、`masterId`、`AdminHistoryUser.id` 以及查询参数 `userId` 等用户标识字段取值均为 openid；数据库各表对应列存储 openid（迁移 010 完成旧数据改写）。`/admin/history/users` 的键集分页游标使用 `(create_time, openid)`。

### Live

`req.path`：`/live/getSnapshot`、`/live/getMyRooms`（当前用户全部进行中房间快照，按 `roomNo` 升序）、`/live/getCurrent`（旧版单房间兼容接口，新前端不再调用）、`/live/getRooms`（管理员）、`/live/startRoom`（管理员）、`/live/join`、`/live/giveScore`（`opId` 幂等）、`/live/refundScore`、`/live/endGame`、`/live/renameGame`、`/live/shiftMaster`、`/live/setOnlookers`、`/live/kickMembers`、`/live/addTaiBan`、`/live/closeTaiBan`、`/live/getInviteCode`（管理员，PNG 以 base64 返回）。

- `/live/getMyRooms`：登录后请求 `{}`，返回 `{ rooms: LiveSnapshot[] }`；仅包含当前用户已加入（`left_at IS NULL` 且非台板/虚拟成员）的 `status: 1` 对局，含在座与旁观成员，排除被踢/已退出/已结束，按 `roomNo` 升序；全部快照在同一 `REPEATABLE READ READ ONLY` 事务内构建。前端同步：新前端首页与后台改用该接口替代 `/live/getCurrent`，旧后端会返回 `201`「接口不存在」，需后端先上线再发布小程序。
- `/live/getCurrent` 保留用于兼容旧前端，返回单个当前进行中对局快照或 `null`。
- `/live/endGame` 结束时若没有任何真实用户成员（仅有台板/虚拟成员也算空房间）且没有给分流水，会删除该 `live_games` 记录且不生成历史，返回的 `completionSeq` 为 `null`。
- `/live/getInviteCode` 的官方小程序码 `page` 与降级标准二维码内容统一为 `pages/home/index?scene=<roomNo>`（原独立加入页已删除，`scene` 仍为 1–3）。

- 所有写操作在事务中锁定 `live_games` 行、校验管理员/成员权限、修改成员/流水并递增 `revision`；结束后拒绝任何 Live 写操作。
- `/live/getSnapshot` 在 `REPEATABLE READ READ ONLY` 单事务内读取对局、成员、流水、角色，避免跨快照版本不一致。
- 管理员身份每次请求从 `desk.users.role` 读取，不信任 token 内角色。

### History

- `/history/sync`：请求 `{cursor, snapshotCursor?, limit?}`，返回 `{schemaVersion, snapshotCursor, nextCursor, hasMore, resetRequired, events}`。同一轮分页固定 `snapshotCursor`；`resetRequired` 要求客户端从游标 0 重建本地索引。
- `/history/getGame`：仅参与者可读；服务端校验 schema、哈希、排序、退款一致性、成员账本净额与总分和为 0。
- `/history/setVisibility`：只允许参与者隐藏/恢复自己的历史，写入可见性状态并生成个人事件，不改历史快照。

### Admin History（独立入口）

- `/admin/history/list`：支持 `roomNo/endedFrom/endedTo/userId/minScore/maxScore/beforeCompletionSeq/limit`，使用 `completionSeq` 键集分页，禁止 OFFSET；不读取个人隐藏状态。每项附带 `startedAt`（原场次开始时间，旧数据回退到最早成员加入时间）和当前展示用非旁观成员 `members`（含最终分数）。
- `/admin/history/getGame`：管理员在线获取任意历史详情，并附带 `startedAt`。
- `/admin/history/users`：管理员用户目录（按创建时间键集分页）。
- 管理员角色被撤销后，下一次管理员请求立即返回业务失败；普通历史接口仍要求参与者关系。

### Voice（昵称语音缓存）

- `/voice/getRoomVoices`：鉴权；请求 `{ gameId, dialect }`，校验调用者可访问该场次，返回 `{ voiceVersion, members: [{ userId, nameHash, available }] }`（`userId` 为 openid；在座且可计分的普通成员；台板/虚拟/旁观不生成）。
- `/voice/getClip`：鉴权，返回 `encoding: 'base64'` 的 MP3 base64；请求 `{ gameId, userId, dialect }`，仅当该用户当前注册昵称的缓存已生成（`status=ready`、哈希与版本匹配）时返回，否则错误 `res`（`code: 201`，`data: null`）由客户端回退默认无名播报。
- 用户注册与改名后异步触发：昵称清洗只保留中文、英文、数字，按 4 种音色（普通话、东北话、陕西话、粤语）用 Edge TTS 生成片段，写入 `STATIC_DIR/voice/<dialect>/<userId>.mp3` 与 `desk.user_voice_clips`；改名先删除旧文件/记录再生成，清洗后为空则只删除。失败记录为 `failed`，房间查询会再次排队生成。
- 配置见 `.env.example` 的 `TTS_*` 与 `FFMPEG_PATH`；`TTS_MOCK=1` 仅用于测试/冒烟，生产拒绝启动。昵称片段不通过公开静态路由暴露。

### 持久连接（WebSocket / TCP，protocolVersion: 4）

- 生产地址：WebSocket `wss://anglaoworkshop.xyz/ws` 由宿主机 443 发布到 Caddy 并反代 `api:3100`（Caddy 同时承载 `https://anglaoworkshop.xyz` 的 `/api/v1`、`/healthz` 与 `/static/avatars/*`）；TCP 为 `anglaoworkshop.xyz:35338`。`api` 公网入口在同一 35338 端口按首字节把 TLS（`0x16`）转发到 Caddy `caddy:443`，其余流量进入原始 TCP 业务服务（保留真实客户端地址）；容器内 `PORT=3100`、`TCP_PORT=3101`（业务 TCP，IPv6 双栈 `::`）、`INGRESS_PORT=35338`；本地开发可设 `INGRESS_PORT=0` 关闭入口，直接连接 `TCP_PORT`。
- WebSocket 每条文本消息承载一帧 JSON（不要求 `\n`，服务端兼容换行分隔的消息）；TCP 为 UTF-8 JSON 行协议，每帧一行 JSON + `\n`，按字节流处理任意分片/粘包、忽略空行并兼容 `\r\n`。两者单帧上限均不小于 12 MiB（`MAX_FRAME_BYTES = 12 MiB`）。
- `session.ts` 统一两通道的帧处理：所有客户端与服务端帧均携带 `protocolVersion: 4`；版本不匹配时先下发 JSON `close` 帧（`code: 4402`）再关闭连接；token 无效/过期时先下发 `close` 帧（`code: 4401`）再关闭连接并清除认证状态；未知帧忽略。WebSocket 关闭码不承载业务语义，业务码在 JSON `close` 帧中。
- 连接建立后保持常驻（不因未认证或未发送 `auth` 关闭）；有 token 时发送 `{type:'auth', protocolVersion:4, token}`，`auth` 可在任意时刻再次发送以绑定或刷新连接身份，成功返回 `authOk`（并重置该用户事件轮询缓冲）；公开方法可在未认证连接调用，受保护方法返回 `code: 202` 且不关闭连接。
- 业务请求帧 `{type:'req', protocolVersion:4, id, path, data}`（`id` 满足 `/^[A-Za-z0-9_-]{1,64}$/`，同连接内唯一）；服务端对每个 `id` 至多返回一个 `res` 帧，未知 `path` 返回 `201`「接口不存在」；并发请求可乱序响应。
- 服务端帧：`authOk`、`ping`、`pong`、`res`、`close`、`live.scores`、`live.structureChanged`、`live.gameEnded`、`live.kicked`；所有帧带 `protocolVersion: 4`，其中 `authOk`/`ping`/`pong`/`res`/`close` 与业务推送带 `serverTime`。服务端每 30 秒向所有打开连接（含未认证连接）发送 `ping`，收到 `ping` 回复 `pong`。
- 推送由共享 Hub 按用户维度发送，并同时写入该用户的事件轮询缓冲：`live.scores` 以绝对总分 + `revision` 合并，给分/退分响应的 `revision` 与推送相同；`live.structureChanged` 仅作为刷新信号；持久连接帧不传历史详情，`live.gameEnded` 只触发个人历史同步；`live.kicked` 要求被踢者离开房间。
- 客户端请求超时（默认 10 秒、`/user/login` 20 秒、`/user/uploadAvatar` 30 秒）由客户端本地处理，服务端保证每个 `id` 至多一次 `res`。

### HTTP 回退与事件轮询

- `POST /api/v1<path>` 映射表与第 2 节路径一致（如 `/api/v1/admin/history/list`）；`Authorization: Bearer <jwttoken>` 认证，token 无效/未携带时受保护方法返回业务码 `202`（HTTP 200 信封），公开方法不携带 Authorization 也可调用。`/user/logOff` 成功响应完成后通过 Hub 关闭该用户全部已认证 WebSocket/TCP 连接。
- `POST /api/v1/events/poll` 需认证，请求体 `{ "cursor": "string" }`；响应 `data: { cursor, frames, reset }`。首次 `cursor: ""` 返回当前游标、`frames: []`、`reset: false`、不回放历史；后续返回该游标之后的推送帧与新游标；缓冲失效、缓冲溢出或用户重新认证时返回 `reset: true` 与可用游标，客户端应做一次全量刷新。推送帧只包含当前用户有权限接收的对局事件。
- 微信公众平台服务器域名需配置：socket 合法域名 `wss://anglaoworkshop.xyz`、request 合法域名 `https://anglaoworkshop.xyz`、TCP 合法域名 `anglaoworkshop.xyz`（不填端口；TCP 实际连接端口 `35338` 由代码维护）。前端升级后如仍连接旧后端（缺少 `/ws`、`/api/v1` 或 `/events/poll`）会降级失败或无法收到 HTTP 推送；本次后端必须先上线再发布新版小程序。

## 数据库命名与自动备份

- 数据库命名：生产库固定 `moshang`，测试库使用独立 `moshang_test`（`TEST_DATABASE_URL`），禁止把测试指向生产库。对象统一位于 `desk` schema，表名小写 snake_case 并按领域前缀（`live_*`、`history_*`、`outbox_*`、`user_*`、`admin_*`），索引 `idx_<表名>_<用途>`、唯一索引 `uq_<表名>_<用途>`，迁移文件按 `migrations/00N_snake_case.sql` 顺序编号且已应用迁移不可修改。
- 自动备份：`compose.yaml` 的 `backup` 服务使用 PostgreSQL 17 客户端每 12 小时（`BACKUP_INTERVAL_SECONDS=43200`）执行一次 `pg_dump -Fc`，校验通过后写入命名卷 `backups`；文件名为 `moshang-YYYYMMDDTHHMMSSZ.dump`（UTC），只保留最近 3 份（`BACKUP_KEEP=3`），失败时保留已有备份并在日志中记录。
- 迁移 `009_drop_legacy_tables.sql` 会删除历史旧表，执行前必须先完成数据库备份；备份卷与恢复步骤、异地保存要求见 [SERVER.md](SERVER.md) 第 5 节。

## 已知验证边界

- 当前仓库已在本机真实 PostgreSQL 17.6 上验证 DDL、并发、触发器、事件序号、同步分页、Outbox、权限、迁移导入/校验和冒烟；验证环境不是 Docker Compose/Caddy。
- 持久连接与回退协议层由 `test/tcp-protocol.test.ts`、`test/framing.test.ts`、`test/multiprotocol.test.ts` 覆盖：TCP/WebSocket v4 帧、行分帧/分片/粘包/CRLF、`close` 帧 `4401/4402`、鉴权、未认证连接、并发/重复 `id`、HTTP 回退信封与 Bearer 鉴权、事件轮询游标与 reset、头像 URL 查询参数；公网入口分流由 `test/ingress.test.ts` 覆盖；依赖 PostgreSQL 的业务链路以 `test/integration.test.ts` 与 `npm run smoke` 为准。
- 管理台改动在开发机通过类型检查、构建和不依赖数据库的管理单元测试；开发机没有 PostgreSQL、Docker 和 Node 26，数据库集成测试、完整 `npm test`、`npm run smoke` 以及本机管理台/SSH 转发的 Compose 部署仍需在测试服务器按 `RELEASE.md` 验证。
- 微信开发者工具编译、真机离线文件 API/存储预算、真实微信 `jscode2session` 与官方小程序码未在本机验证，发布前必须人工完成。
