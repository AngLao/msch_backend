# 陌上茶话后端

Node 26 + TypeScript（strict）+ Fastify 5 + PostgreSQL 17 + `node:net` TCP 长连接（UTF-8 JSON 行协议，`protocolVersion: 4`）的单进程模块化单体。本仓库 `msch_backend` 为独立后端仓库（原合并仓库的 `backend/`）；业务已拆分为 **Live、History、Personal Visibility、Admin History、Outbox、用户** 六个职责，接口契约以本仓库 `AGENTS.md` 与 `docs/` 为背景，实际以本目录代码与迁移为准。服务器部署与运维见 [SERVER.md](SERVER.md)，发布记录见 [RELEASE.md](RELEASE.md)；前端仓库为 `msch_frontend`。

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
│  └─ 009_drop_legacy_tables.sql   # 删除已稳定的历史旧表 desks/desk_members/score_records/hidden_desks
├─ src/
│  ├─ admin/                       # 独立管理进程：认证、数据库浏览器、指标与缓存检查
│  ├─ monitor/                     # 主机指标解析、只读 Unix Socket 客户端与 API 指标
│  ├─ sysmon/                      # 宿主机只读指标采集进程
│  ├─ domain/                      # canonical JSON、SHA-256、历史完整性/账本、用户规则
│  ├─ services/                    # live-* / history-* / admin-history / outbox / voice
│  ├─ tts/                         # Edge TTS 请求、音色表、静音裁剪与规范化
│  ├─ realtime/                    # Hub、TCP v4 行协议连接、连接日志环形缓冲、按用户推送
│  ├─ ingress.ts                   # 公网 35338 同端口 TLS/原始 TCP 首字节分流
│  ├─ routes.ts / schemas.ts       # TCP RPC 方法表与 zod 校验
│  └─ db.ts / auth.ts / config.ts
├─ scripts/
│  ├─ migrate.ts                   # DDL 迁移执行器
│  ├─ backup-db.sh                 # backup 容器每 12 小时自动备份数据库并保留最近 3 份
│  ├─ admin-password.ts            # 管理台密码哈希生成（隐藏输入/标准输入）
│  └─ smoke.ts                     # TCP v4 RPC 冒烟，可选管理台冒烟
├─ admin/                          # 管理台静态页面（无构建步骤、无外部 CDN）
└─ test/                           # 领域单测 + 真实 PostgreSQL 17 集成测试
```

- 历史旧表 `desks/desk_members/score_records/hidden_desks` 已由 `009_drop_legacy_tables.sql` 删除；旧数据导入脚本同步移除，当前业务只读写 Live/History/Outbox 等表。
- 历史表 `history_games/history_members/history_records/history_feed_events` 通过触发器拒绝 `UPDATE/DELETE/TRUNCATE`；`history_visibility` 与 `history_stream_state` 可更新。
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

集成测试每个用例会重建 `desk` schema（`001`→`009`），请只把 `TEST_DATABASE_URL` 指向一次性测试库。可用 `docker compose -f compose.dev.yaml up -d` 或本机 PostgreSQL 17，端口不同时设置 `TEST_DATABASE_URL`。管理台相关单元测试不依赖数据库。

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

`npm run smoke` 要求测试库无进行中场次，脚本默认连接 `::1:3101`（可用 `SMOKE_TCP_HOST`、`SMOKE_TCP_PORT` 覆盖），会用 mock 微信身份创建临时用户并走完：TCP v4 行协议连接与 `req`/`res` 帧、`close` 帧 `4401/4402`、未认证连接、固定房间开局/加入/踢人、Live RPC 与实时推送同 revision、给分幂等、退分、结束 Outbox、个人历史同步/哈希、隐藏可见性、权限与管理员角色实时撤销。设置 `SMOKE_ADMIN_ORIGIN`、`SMOKE_ADMIN_USERNAME`、`SMOKE_ADMIN_PASSWORD` 后还会验证管理台登录、Cookie 属性、CSRF、数据库查询、禁止字段写入以及（开启编辑时）白名单修改与审计；普通测试环境未启用管理台时可省略这些变量，设置时 `SMOKE_ADMIN_ORIGIN` 使用 `http://127.0.0.1:<端口>`。

## 管理台（仅服务器本机）

管理台是独立进程，不在公网 API 进程的路由中，也不经过公网 Caddy。Compose 使用 `admin` profile 启动 `admin` 与 `sysmon`；`admin` 在 Docker 内网监听 3200，只把宿主机端口发布到 `127.0.0.1:${ADMIN_LOCAL_PORT:-9443}`，不需要管理域名或 TLS 证书。远程使用时通过 SSH 端口转发，不能从局域网或公网直接访问。完整步骤见 [SERVER.md](SERVER.md)。

- 入口：`http://127.0.0.1:9443/admin/`（端口由 `ADMIN_LOCAL_PORT` 指定）。凭据由 `ADMIN_USERNAME` 与 `ADMIN_PASSWORD_HASH` 配置，独立于小程序 JWT；哈希由 `npm run admin:password:prod` 生成。
- 远程访问：在管理终端执行 `ssh -N -L 9443:127.0.0.1:9443 anglao@服务器`，再打开本机 `http://127.0.0.1:9443/admin/`。也可在服务器本机用浏览器访问。
- 认证：登录后的随机会话只保存在管理进程内存，重启即失效；Cookie 为 `HttpOnly`、`SameSite=Strict`（仅本机 HTTP，不设置 `Secure`），30 分钟空闲过期、8 小时绝对过期。所有修改请求同时校验同源 Origin、会话和 `x-admin-csrf` 请求头。登录失败限速，失败不写数据库。管理接口使用独立 JSON 和真实 HTTP 状态码，不使用小程序统一信封。
- 只读指标：`GET /admin/api/metrics` 返回主机负载（1/5/15 分钟、CPU、内存、交换区、运行时间）、默认路由网卡的上下行速率与累计字节、API 的 TCP 连接/业务长连接/连接池指标、PostgreSQL 连接数与状态；其中业务 TCP 指标包含当前在线用户（用户 ID、昵称、连接数、最早连接时间）、当前连接收发字节与合计、当前进程累计收发字节与合计，以及已认证/未认证连接数。累计值从 API 进程本次启动开始，进程重启后归零；字节数是业务 TCP 应用层收发量（含协议与心跳帧，不含 HTTPS 静态资源）。`GET /admin/api/voice-cache` 返回语音缓存的健康、失败、版本/昵称过期、缺失、大小不符、路径无效和孤儿文件统计。
- 连接日志：管理台「连接日志」页展示业务 TCP 的连接建立/断开、身份认证成功或失败、退出登录、全部业务 RPC 请求（含成功与被拒，展示请求路径/操作、结果码与消息）以及协议版本不匹配 `4402`、单帧超限等协议异常；每条记录包含客户端 IP（IPv4-mapped 地址规范化为 IPv4，不记录端口），支持按类别、结果和关键字（用户、IP、路径、消息）筛选，并在页签可见时每 5 秒刷新。`GET /admin/api/connection-logs?limit=200` 经只读 Unix Socket `/logs` 从 API 进程读取，最多返回最近 500 条，日志只保存在 API 进程内存中，进程重启后清空；不记录 token、openid 或原始报文，消息与路径会清理控制字符并截断，用户昵称由管理进程按用户 ID 从 `desk.users` 解析。该功能不新增数据库表或迁移，也不改变小程序 TCP v4 契约。
- 数据库：`GET /admin/api/tables` 从 `pg_catalog` 读取 `desk` 表结构；`POST /admin/api/tables/:table/query` 支持列筛选、排序、分页，在 `REPEATABLE READ READ ONLY` 事务中执行并设置 5 秒语句超时；不提供任意 SQL、插入或删除。
- 受控修改：`POST /admin/api/tables/users/update` 仅在 `ADMIN_DB_WRITES=1` 时可用，只接受昵称、省份和城市，要求主键与 `xmin` 行版本同时匹配；冲突返回 409。昵称复用服务端昵称校验；改名后由游戏 API 现有的语音哈希检查按需重建，管理台不直接操作游戏进程的 TTS 队列。其余 `desk` 表全部只读。
- 审计：成功的数据修改与审计记录在同一事务写入 `desk.admin_audit_log`，只记录操作者、表、主键、修改列名和时间，不记录字段值；`GET /admin/api/audit` 只返回这些元数据。
- 语音缓存检查只返回聚合统计和方言名，不返回昵称、用户 ID、文件名或音频；校验路径位于 `STATIC_DIR/voice` 内、不跟随符号链接，不提供试听、下载、删除或重建。
- 主机指标由只读 `sysmon` 进程读取宿主机 `/proc` 后经共享卷 Unix Socket 提供；公网 API 的只读指标 Socket 提供连接数、在线用户的用户 ID/连接数/连接时间/收发字节与当前进程累计业务流量，不返回 token、openid 或原始报文，也不新增公网监听端口。在线用户昵称由管理进程按用户 ID 从 `desk.users` 解析；昵称解析失败时仍显示用户 ID 和流量。采集器或指标 Socket 不可用时对应区块显示不可用，登录和数据库功能不受影响。

## 接口契约（TCP v4）

- **破坏性变更**：所有业务方法统一经唯一 TCP 长连接（生产 `anglaoworkshop.xyz:35338`）的 UTF-8 JSON 行协议 `req`/`res` 帧调用（`protocolVersion: 4`）；每帧一行 JSON、以 `\n` 结尾，需处理任意分片/粘包、忽略空行并兼容 `\r\n`，单帧上限 12 MiB。`req.path` 为业务方法路径（如 `/live/giveScore`，以 `/` 开头、无旧 `/api/v1` 前缀），`req.data` 为请求体；HTTP 仅保留 `/healthz` 与 `/static/avatars/*` 静态资源。前后端必须同步发布。
- 响应 `res` 帧的 `code` / `msg` / `data` 语义与旧信封一致：`200` 成功、`201` 业务失败（`msg` 可直接展示）、`202` 登录失效、`203` 未注册、`205` 对局不存在/已结束/无权访问、`206` 业务拒绝；`data` 失败时为 `null`。
- 二进制方法（`/live/getInviteCode`、`/voice/getClip`）成功时返回 `code: 200`、`encoding: 'base64'` 且 `data` 为 base64 字符串；失败时返回普通错误 `res`（`data: null`，无 `encoding`）。
- 版本类 BIGINT（`revision`、`completionSeq`、`eventSeq`、游标）在 JSON 中均为十进制字符串。

### User

- `/user/login`（公开）、`/user/register`（公开）、`/user/closeRecover`（公开，当前返回 `201`「当前版本不支持账号找回」）。
- `/user/getUserInfo`、`/user/updateUserInfo`、`/user/uploadAvatar`（`req.data.data` 为 base64，可带 data URL 前缀；服务端单帧上限 12 MiB）、`/user/logOff`（成功响应送达后服务端通过 TCP 关闭该用户已认证连接，客户端以未认证连接重连常驻）。

### Live

`req.path`：`/live/getSnapshot`、`/live/getMyRooms`（当前用户全部进行中房间快照，按 `roomNo` 升序）、`/live/getCurrent`（旧版单房间兼容接口，新前端不再调用）、`/live/getRooms`（管理员）、`/live/startRoom`（管理员）、`/live/join`、`/live/giveScore`（`opId` 幂等）、`/live/refundScore`、`/live/endGame`、`/live/renameGame`、`/live/shiftMaster`、`/live/setOnlookers`、`/live/kickMembers`、`/live/addTaiBan`、`/live/closeTaiBan`、`/live/getInviteCode`（管理员，PNG 以 base64 返回）。

- `/live/getMyRooms`：登录后请求 `{}`，返回 `{ rooms: LiveSnapshot[] }`；仅包含当前用户已加入（`left_at IS NULL` 且非台板/虚拟成员）的 `status: 1` 对局，含在座与旁观成员，排除被踢/已退出/已结束，按 `roomNo` 升序；全部快照在同一 `REPEATABLE READ READ ONLY` 事务内构建。前端同步：新前端首页与后台改用该接口替代 `/live/getCurrent`，旧后端会返回 `201`「接口不存在」，需后端先上线再发布小程序。
- `/live/getCurrent` 保留用于兼容旧前端，返回单个当前进行中对局快照或 `null`。
- `/live/endGame` 结束时若没有任何真实用户成员（仅有台板/虚拟成员也算空房间）且没有给分流水，会删除该 `live_games` 记录且不生成历史，返回的 `completionSeq` 为 `null`。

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

- `/voice/getRoomVoices`：鉴权；请求 `{ gameId, dialect }`，校验调用者可访问该场次，返回 `{ voiceVersion, members: [{ userId, nameHash, available }] }`（在座且可计分的普通成员；台板/虚拟/旁观不生成）。
- `/voice/getClip`：鉴权，返回 `encoding: 'base64'` 的 MP3 base64；请求 `{ gameId, userId, dialect }`，仅当该用户当前注册昵称的缓存已生成（`status=ready`、哈希与版本匹配）时返回，否则错误 `res`（`code: 201`，`data: null`）由客户端回退默认无名播报。
- 用户注册与改名后异步触发：昵称清洗只保留中文、英文、数字，按 4 种音色（普通话、东北话、陕西话、粤语）用 Edge TTS 生成片段，写入 `STATIC_DIR/voice/<dialect>/<userId>.mp3` 与 `desk.user_voice_clips`；改名先删除旧文件/记录再生成，清洗后为空则只删除。失败记录为 `failed`，房间查询会再次排队生成。
- 配置见 `.env.example` 的 `TTS_*` 与 `FFMPEG_PATH`；`TTS_MOCK=1` 仅用于测试/冒烟，生产拒绝启动。昵称片段不通过公开静态路由暴露。

### TCP v4

- 生产入口 `anglaoworkshop.xyz:35338` 同时承载 HTTPS（`/healthz`、`/static/avatars/*`）与原始 TCP 业务长连接：入口按连接首字节分流，TLS（`0x16`）转发到 Caddy 内部 `3443`，其余字节与空闲连接直接交给同进程业务 TCP 服务（保留真实客户端地址，便于连接日志记录客户端 IP）。容器内 `PORT=3100`（HTTP）、`TCP_PORT=3101`（业务 TCP，IPv6 双栈 `::`，仍监听供本机直连与冒烟）、`INGRESS_PORT=35338`（公网入口）；本地开发可设 `INGRESS_PORT=0` 关闭入口，直接连接 `TCP_PORT`。
- 所有客户端与服务端帧均携带 `protocolVersion: 4`，帧为一行 JSON + `\n`。版本不匹配时服务端先下发 `close` 帧（`code: 4402`）再关闭连接（客户端停止重连）；token 无效/过期时先下发 `close` 帧（`code: 4401`）再关闭连接并清除认证状态；未知帧忽略。服务器单帧上限 12 MiB。
- 连接建立后保持常驻（不因未认证或未发送 `auth` 关闭）；有 token 时发送 `{type:'auth', protocolVersion:4, token}`，`auth` 可在任意时刻再次发送以绑定或刷新连接身份，成功返回 `authOk`；公开方法可在未认证连接调用，受保护方法返回 `code: 202` 且不关闭连接。
- 业务请求帧 `{type:'req', protocolVersion:4, id, path, data}`（`id` 满足 `/^[A-Za-z0-9_-]{1,64}$/`，同连接内唯一）；服务端对每个 `id` 至多返回一个 `res` 帧，未知 `path` 返回 `201`「接口不存在」；并发请求可乱序响应。
- 服务端帧：`authOk`、`ping`、`pong`、`res`、`close`、`live.scores`、`live.structureChanged`、`live.gameEnded`、`live.kicked`；所有帧带 `protocolVersion: 4`，其中 `authOk`/`ping`/`pong`/`res`/`close` 与业务推送带 `serverTime`。服务端每 30 秒向所有打开连接（含未认证连接）发送 `ping`，收到 `ping` 回复 `pong`。
- `live.scores` 以绝对总分 + `revision` 合并，给分/退分响应的 `revision` 与推送相同；`live.structureChanged` 仅作为刷新信号；TCP 帧不传历史详情，`live.gameEnded` 只触发个人历史同步；`live.kicked` 要求被踢者离开房间。
- 客户端请求超时（默认 10 秒、`/user/login` 20 秒、`/user/uploadAvatar` 30 秒）由客户端本地处理，服务端保证每个 `id` 至多一次 `res`。
- 前端需同步发布：旧 HTTP `/api/v1` 业务接口、WebSocket `/ws` 与 v3 帧不再可用；新前端必须使用 `protocolVersion: 4` 的 TCP 行协议与 `req`/`res` 帧，并在微信公众平台服务器域名配置 `anglaoworkshop.xyz`（不填端口）。

## 数据库命名与自动备份

- 数据库命名：生产库固定 `moshang`，测试库使用独立 `moshang_test`（`TEST_DATABASE_URL`），禁止把测试指向生产库。对象统一位于 `desk` schema，表名小写 snake_case 并按领域前缀（`live_*`、`history_*`、`outbox_*`、`user_*`、`admin_*`），索引 `idx_<表名>_<用途>`、唯一索引 `uq_<表名>_<用途>`，迁移文件按 `migrations/00N_snake_case.sql` 顺序编号且已应用迁移不可修改。
- 自动备份：`compose.yaml` 的 `backup` 服务使用 PostgreSQL 17 客户端每 12 小时（`BACKUP_INTERVAL_SECONDS=43200`）执行一次 `pg_dump -Fc`，校验通过后写入命名卷 `backups`；文件名为 `moshang-YYYYMMDDTHHMMSSZ.dump`（UTC），只保留最近 3 份（`BACKUP_KEEP=3`），失败时保留已有备份并在日志中记录。
- 迁移 `009_drop_legacy_tables.sql` 会删除历史旧表，执行前必须先完成数据库备份；备份卷与恢复步骤、异地保存要求见 [SERVER.md](SERVER.md) 第 5 节。

## 已知验证边界

- 当前仓库已在本机真实 PostgreSQL 17.6 上验证 DDL、并发、触发器、事件序号、同步分页、Outbox、权限、迁移导入/校验和冒烟；验证环境不是 Docker Compose/Caddy。
- TCP v4 协议层（IPv6 双栈监听、行分帧/分片/粘包/CRLF、`close` 帧 `4401/4402`、鉴权、未认证连接、`req`/`res`、业务码、重复 `id` 去重）由 `test/tcp-protocol.test.ts`、`test/framing.test.ts` 覆盖；公网入口分流由 `test/ingress.test.ts` 覆盖；依赖 PostgreSQL 的业务链路以 `test/integration.test.ts` 与 `npm run smoke` 为准。
- 管理台改动在开发机通过类型检查、构建和不依赖数据库的管理单元测试；开发机没有 PostgreSQL、Docker 和 Node 26，数据库集成测试、完整 `npm test`、`npm run smoke` 以及本机管理台/SSH 转发的 Compose 部署仍需在测试服务器按 `RELEASE.md` 验证。
- 微信开发者工具编译、真机离线文件 API/存储预算、真实微信 `jscode2session` 与官方小程序码未在本机验证，发布前必须人工完成。
