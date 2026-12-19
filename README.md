# 陌上茶话后端

Node 26 + TypeScript（strict）+ Fastify 5 + PostgreSQL 17 + WebSocket（`@fastify/websocket` + `ws`）/ `node:net` TCP 持久连接（`protocolVersion: 5`）+ HTTP 业务回退 `/api/v1` 的单进程模块化单体。本仓库 `msch_backend` 为独立后端仓库（原合并仓库的 `backend/`）；业务已拆分为 **Live、History、Personal Visibility、Admin History、Outbox、用户** 六个职责，并统一到「桌次（session）中心」数据模型：`sessions` 同时承载进行中牌桌与已结束历史，成员与分数直接来自 `session_members` 与 `score_events` 事件账本。接口契约与开发约束见 `AGENTS.md` 与 `../workflow/docs/backend/development-standards.md`，实际以本目录代码与 `db/schema.sql` 为准。服务器部署与运维见 [SERVER.md](../workflow/docs/backend/SERVER.md)，发布记录见 [RELEASE.md](../workflow/docs/backend/RELEASE.md)，本次协议 v5 的前端改造要求见 [前端契约与同步说明](../workflow/docs/frontend/backend-api.md)；前端仓库为 `msch_frontend`。完整开发规范、契约、运维与发布文档已统一迁移至同步文档仓库 `workflow`：后端活跃文档位于 `../workflow-backend/docs/backend/`（`backend` 分支 worktree），合并基线位于 `../workflow/docs/`；本仓库只保留本 README 与精简 `AGENTS.md` 入口。提交后自动推送 GitHub 并触发 `.github/workflows/ci.yml`（GitHub 只保留后端源码流水线）。

> **当前基线提示**：协议为 `protocolVersion: 5`，数据库为单基线 `db/schema.sql` 与 `sessions/session_members/score_events` 事件账本（不再维护 `migrations/` 顺序迁移链），语音为 `edge-2`。旧 v4 持久连接会收到 `close` 帧（`4402`）并被关闭；旧 v4/edge-1 不再提供自动迁移或升级路径，结构变更须另开 CHG。发布、备份与恢复按 [SERVER.md](../workflow/docs/backend/SERVER.md) 与 [RELEASE.md](../workflow/docs/backend/RELEASE.md) 执行；当前前端契约见 [前端契约与同步说明](../workflow/docs/frontend/backend-api.md)。

## 目录与数据库

```text
msch_backend 仓库根
├─ db/
│  └─ schema.sql                    # 唯一 DDL 基线：desk schema、表、索引、不可变触发器与初始房间/台板/流状态
├─ assets/voice-stream/             # 后台语音连续流离线固定资产与 manifest（按 voiceVersion/female/<dialect>）
├─ src/
│  ├─ admin/                        # 独立管理进程：认证、v5 业务数据浏览（对局/用户/数据流）、数据库浏览器、指标与缓存检查
│  ├─ monitor/                      # 主机指标解析、只读 Unix Socket 客户端与 API 指标
│  ├─ sysmon/                       # 宿主机只读指标采集进程
│  ├─ domain/                       # 共享领域规则与校验（含历史 schema 2 的成员/事件账本校验）
│  ├─ services/                     # live-* / history-* / admin-history / outbox / voice / user
│  ├─ tts/                          # Edge TTS 请求、音色表、静音裁剪与规范化
│  ├─ voice-stream/                 # 严格 MP3 帧校验/缓存、离线资产加载、ticket 流管理与 GET /voice/stream/:ticket
│  ├─ realtime/                     # Hub、WebSocket/TCP v5 连接、共享会话协议、事件轮询缓冲、连接日志
│  ├─ http-api.ts                   # HTTP 回退 POST /api/v1<path> 与事件轮询 /api/v1/events/poll
│  ├─ ingress.ts                    # 公网 35338 同端口 TLS/原始 TCP 首字节分流
│  ├─ routes.ts / schemas.ts        # TCP RPC 方法表与 zod 校验
│  └─ db.ts / auth.ts / config.ts
├─ scripts/
│  ├─ db.ts                         # 单基线数据库初始化/重置/校验（init/reset/check）
│  ├─ backup-db.sh                  # backup 容器每 12 小时自动备份数据库并保留最近 3 份
│  ├─ admin.ts                      # 管理命令行：用户列表与按 openid 授权/撤销管理员/老板
│  ├─ admin-password.ts             # 管理台密码哈希生成（隐藏输入/标准输入）
│  ├─ generate-voice-assets.ts      # 离线生成 voice-stream 固定回退/试听资产与 manifest（不参与运行时）
│  └─ smoke.ts                      # TCP v5 RPC 冒烟，可选管理台冒烟
├─ admin/                           # 管理台静态页面（无构建步骤、无外部 CDN）
└─ test/                            # 最小自动化测试：db-safety / domain / deployment-config
```

- **单基线数据库**：`db/schema.sql` 是唯一结构真相，不再有 `migrations/`、`001`–`009` 迁移文件或 `desk.schema_migrations`。`schema.sql` 创建 `desk` schema、全部表/索引/不可变触发器/外键与初始数据（`rooms` 的 1/2/3 号桌、`session_stream_state` 单行等）。结构变更须另开 CHG 并在停机、完成并验证离机备份后执行；测试/本地可用 `db:init` 或 `db:reset --yes` 重建，生产环境只能执行 `db:reset:prod -- --yes`（会丢弃全部旧数据），详见 [SERVER.md](../workflow/docs/backend/SERVER.md) 第 4、5 节。
- `desk.schema_meta` 单行记录 `version`（当前基线 `1`）、`checksum`（`db/schema.sql` 的 SHA-256）与 `applied_at`；`db:init`/`db:reset` 写入，`db:check` 同时比较版本与校验和。不要手工修改 `schema_meta` 绕过校验。
- `desk.rooms`：`room_no, label, enabled, created_at`，基线初始化 `1` 大房、`2` 小房、`3` 四楼。业务按 `desk.rooms` 查询与校验（`enabled=true` 且按 `room_no` 排序），不再把 1–3 写死在业务分支；`/live/getInviteCode` 的 scene 仍为房间编号 `roomNo`。
- `desk.sessions`：`id, room_no, status(1 进行中/2 已结束), name, master_id, revision, completion_seq, started_at, ended_at`。部分唯一索引保证同一房间同时只有一个进行中 session；结束的 session 即历史，`ended_at`/`completion_seq` 仅结束事务写入，不再复制历史快照。
- `desk.session_members`：`id, session_id, user_id(nullable), kind(player/onlooker/virtual), state(active/left/kicked), name, avatar_url, color, joined_at, left_at`。`id` 即对外 `memberId`，是成员唯一标识；`player/onlooker` 必须关联 `users` 行，`virtual` 的 `user_id` 为 `NULL`。`name/avatar_url/color` 是成员展示快照，历史展示不依赖当前 `users` 资料。部分唯一索引保证每 session 每用户最多一个 `active` 行。台板是预置的普通 `user` 账号（固定 ID `000000000000000000000001`，昵称「台板」），其成员行为普通 `player`，不再有 `kind='taiban'`；`isTaiBan` 与 `taiBanHadEvent` 由台板用户 ID 派生。同一用户离桌后重入会新建成员行，旧行保留 `state='left'` 与旧分数。
- `desk.score_events`：`id bigint identity, session_id, kind(give/refund), from_member_id, to_member_id, amount, refund_of, actor_user_id, op_id, created_at`。只追加、不更新、不删除；分数由事件账本求和得到，不再存储 `total_score`、`sbs/sas/rbs/ras`、`is_refunded`；`(session_id, actor_user_id, op_id)` 唯一，`refund_of` 唯一；退分是反向事件，原 give 事件保持不变。
- 不可变约束（`db/schema.sql` 触发器/外键）：`score_events` 拒绝 `UPDATE/DELETE/TRUNCATE`，只能追加到进行中 session，退分必须反向引用同 session 的原 give 事件；已结束 session 拒绝 `UPDATE/DELETE/TRUNCATE`，其成员拒绝插入/更新/删除，事件拒绝插入；`session_feed_events` 拒绝 `UPDATE/DELETE/TRUNCATE`；`session_visibility` 与 `session_stream_state` 可更新。没有真实用户成员（`player/onlooker` 行）或没有事件的活动 session 结束时会被删除，返回 `completionSeq: null`；只有同时存在真实用户成员与至少一条事件时才保留为历史。
- `desk.session_feed_events`：历史同步个人事件（`event_seq, user_id, event_type, session_id, schema_version, payload, dedupe_key, created_at`），`event_seq` 由 `desk.session_stream_state` 单行锁触发器串行分配；`game_completed` 每个参与者用户一条（payload 含聚合后的 `myFinalScore`），隐藏/恢复为 `history_hidden`/`history_restored`。`desk.session_visibility` 保存按用户的隐藏/恢复状态；`desk.session_stream_state` 保存 `last_completion_seq/last_event_seq`。
- `desk.outbox_messages`：列 `session_id` 取代旧 `game_id`；结束事务为每个参与者用户写入 `live.gameEnded` 消息。Outbox Worker 在 API 进程内以租约、退避、`FOR UPDATE SKIP LOCKED` 投递，不等待客户端 ACK。
- 其余表：`users`（`role` 为 `user/admin/boss`；`openid` 通过部分唯一索引 `uq_users_active_openid` 仅在 `deleted_at IS NULL` 时唯一；`deleted_at` 为注销标记；删除 `province/city/is_disable_recover`）、`user_voice_clips`（昵称「给{昵称}」「收到{昵称}」片段缓存元数据，按方言/音色方案/片段类型分行）、`voice_score_clips`（四种方言女声 1–99 分整句缓存元数据）、`admin_audit_log`（管理台修改审计，不记录字段值）、`schema_meta`（基线版本与校验和）。台板普通用户随基线初始化写入。用户注销只写 `deleted_at`，不删除 `users` 行或历史、成员、流水、头像，昵称头像与 `openid` 保持；正在房间内（有进行中场次活动成员行）或担任进行中场次桌主的用户不能注销。注销后同一 `openid` 重新注册会插入新的 `users.id`（`role='user'`、昵称取本次输入、头像为 `NULL` 需重新上传），旧注销行继续保留供历史引用，新账号因 `userId` 不同看不到旧账号的成员行、分数、历史同步与管理筛选记录。

## 运行与质量门禁

自动化测试采用精简策略（只保留 `test/db-safety.test.ts`、`test/domain.test.ts`、`test/deployment-config.test.ts`），运行 `npm test` 不需要数据库；以用户真机实测为主要验收方式（`npm run smoke` 为可选人工检查，仍要求独立测试库且无进行中场次）：

```bash
npm install
npm run typecheck
npm run build
npm test             # 仅运行最小自动化测试（不需要 PostgreSQL）
npm run smoke        # 可选：需要另行启动 API，且目标是独立测试库
```

- **提交与自动推送**：首次克隆执行 `npm run setup:hooks` 启用 `.githooks/post-commit`，每次提交后自动执行 `git push origin <当前分支>`（不 force push；推送失败只警告、不丢提交）。推送触发 GitHub Actions `.github/workflows/ci.yml`（Node 26 运行 typecheck/build/最小 `npm test`，不需要 PostgreSQL service）。服务器部署仍由维护者按 `../workflow/docs/backend/SERVER.md` 手动执行；完整 CI/CD 说明见 `../workflow/docs/workflow/ci-cd.md`。

- **测试保护**：数据库相关脚本与测试辅助代码仍强制校验目标数据库名必须以 `_test` 结尾（默认 `moshang_test`），不满足时直接拒绝运行，禁止把 `TEST_DATABASE_URL` 指向生产库。原大型集成/管理台/协议测试已按 CHG-20261219-002 删除，日常验收以用户真机实测为准。
- 本地/测试库首次初始化用 `npm run db:init`（空 `desk` schema）或按需 `npm run db:reset -- --yes`（重建并清空 `desk` schema）；`db:reset` 没有 `--yes` 会直接拒绝。`npm run db:check` 校验 `schema_meta` 版本与校验和。生产环境使用 `:prod` 变体，见 [SERVER.md](../workflow/docs/backend/SERVER.md)。
- **数据库结构与迁移边界**：当前仅维护单基线 `db/schema.sql`（v5 + 语音 `edge-2`），不提供历史数据迁移或原地升级脚本/命令；旧 v4 库与旧 `edge-1` 语音缓存不再提供自动迁移或升级路径。任何结构变更须另开 CHG，并按 [SERVER.md](../workflow/docs/backend/SERVER.md) 第 4、5 节停机、完成并验证离机备份后执行；`db:reset:prod -- --yes` 会清空旧数据，不能当作常规升级手段。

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
TTS_VOICE_VERSION=edge-2
```

```bash
npm run db:init      # 空库初始化；已有旧结构或需清空重建时改用 npm run db:reset -- --yes
npm run dev
npm run smoke
```

`npm run smoke` 要求测试环境为独立测试库且无进行中场次，脚本默认连接 TCP `::1:3101`（可用 `SMOKE_TCP_HOST`、`SMOKE_TCP_PORT` 覆盖）、HTTP `http://127.0.0.1:3100` 与 WebSocket `ws://127.0.0.1:3100/ws`（可用 `SMOKE_HTTP_BASE_URL`、`SMOKE_WS_URL` 覆盖），会用 mock 微信身份创建临时用户并走完：TCP/WebSocket `v5` 连接与 `req`/`res` 帧、`close` 帧 `4401/4402`、未认证连接、HTTP 回退信封与 Bearer 鉴权、事件轮询、头像上传与返回 URL、房间开局/加入/踢人、Live RPC 与实时推送同 revision、给分/退分 `opId` 幂等与反向事件、结束 Outbox、个人历史同步（schema 2）、隐藏可见性、权限与管理员角色实时撤销。设置 `SMOKE_ADMIN_ORIGIN`、`SMOKE_ADMIN_USERNAME`、`SMOKE_ADMIN_PASSWORD` 后还会验证管理台登录、Cookie 属性、CSRF、数据库查询、禁止字段写入以及（开启编辑时）白名单修改与审计；普通测试环境未启用管理台时可省略这些变量，设置时 `SMOKE_ADMIN_ORIGIN` 使用 `http://127.0.0.1:<端口>`。

## Web 管理台（仅局域网访问）

管理台是独立进程，不占用 API 进程路由，也不经过公网 Caddy 或 35338 入口。Compose 使用 `admin` profile 启动 `admin` 与 `sysmon`；`admin` 在 Docker 内网监听 3200，宿主机只把 3200 发布到 `.env` 指定的服务器局域网地址 `ADMIN_BIND_IP` 和端口 `ADMIN_LOCAL_PORT`（默认兜底 `127.0.0.1:9443`）。未启用 profile 时不映射管理端口，小程序接口不受影响。公网 `https://anglaoworkshop.xyz:35338/admin/` 不提供管理台，管理台不对外网开放。完整步骤见 [SERVER.md](../workflow/docs/backend/SERVER.md)。

- 入口：局域网内访问 `http://<ADMIN_BIND_IP>:<ADMIN_LOCAL_PORT>/admin/`（默认端口 `9443`）。凭据由 `ADMIN_USERNAME` 与 `ADMIN_PASSWORD_HASH` 配置，独立于小程序 JWT；哈希由 `npm run admin:password:prod` 生成。不要将 `ADMIN_BIND_IP` 设为 `0.0.0.0`、公网 IP，也不要在公网反向代理或隧道上增加 `/admin` 路由。
- 认证：登录后的随机会话只保存在管理进程内存，重启即失效；Cookie 为 `HttpOnly`、`SameSite=Strict`，局域网 HTTP 访问时不设置 `Secure`，若经受控 TLS 转发并带 `X-Forwarded-Proto: https` 则自动附加 `Secure`，30 分钟空闲过期、8 小时绝对过期。所有修改请求同时校验同源 Origin、会话和 `x-admin-csrf` 请求头。登录失败限速，失败不写数据库。管理接口使用独立 JSON 和真实 HTTP 状态码，不使用小程序统一信封。
- v5 业务数据页：`GET /admin/api/overview` 返回业务数据总量、schema 基线、stream 游标与房间/进行中对局；`GET /admin/api/sessions`（支持 `roomNo/userId/search/beforeCompletionSeq/limit`）返回房间选项、进行中对局与历史对局；`GET /admin/api/sessions/:id` 返回 session 摘要、全部成员行（`MemberDto` 口径含离桌/被踢历史行）、计分事件账本（含 from/to 成员名、`refundOf`、被哪个退分事件引用、`opId`、操作者）、个人 feed 事件、历史可见性与 Outbox；`GET /admin/api/users`（`search/includeDeleted/limit/offset`）与 `GET /admin/api/users/:id` 按 v5 口径给用户目录、语音缓存与参与场次；`GET /admin/api/data-flow` 返回 stream 游标、feed/visibility/outbox 流水与最近计分事件。以上接口均需管理台登录会话，只读，并在 `REPEATABLE READ READ ONLY` 事务中执行，语句超时 5 秒。
- 界面栏目：运行总览（业务数据总览与房间/进行中对局 + 主机/网络/API/PG/在线用户/语音缓存）、对局与账本、用户、数据流、连接日志、数据库、修改记录。对局、用户与数据流页在页签可见时约每 5 秒自动刷新；筛选条件按房间、用户 ID、对局 ID/名称/房主、用户目录搜索等提供。数据库页只提供按值筛选（在任意列中按包含匹配）和分页，不再提供筛选列、条件运算符、排序列或方向选择。
- 只读指标：`GET /admin/api/metrics` 返回主机负载（1/5/15 分钟、CPU、内存、交换区、运行时间）、默认路由网卡的上下行速率与累计字节、API 的连接/业务长连接/连接池指标、PostgreSQL 连接数与状态；其中业务长连接指标合并统计 TCP 与 WebSocket，包含当前在线用户（用户 ID、昵称、连接数、最早连接时间）、当前连接收发字节与合计、当前进程累计收发字节与合计，以及已认证/未认证连接数。累计值从 API 进程本次启动开始，进程重启后归零；字节数是业务长连接应用层收发量（含协议与心跳帧，不含 HTTPS 静态资源）。`GET /admin/api/voice-cache` 返回语音缓存的健康、失败、版本/昵称过期、缺失、大小不符、路径无效和孤儿文件统计。
- 连接日志：管理台「连接日志」页展示业务 TCP/WebSocket 的连接建立/断开、身份认证成功或失败、退出登录、业务 RPC 请求（含成功与被拒，展示请求路径/操作、结果码与消息；HTTP 回退业务请求以连接 ID `0` 记录，高频事件轮询不逐条记录）以及协议版本不匹配 `4402`、单帧超限等协议异常；每条记录包含客户端 IP 与 `ipVersion`（`4` 或 `6`；IPv4-mapped 地址规范化为 IPv4，不记录端口）并在管理台以「地址族」列展示 IPv4/IPv6。真实地址由宿主机网络命名空间的 `edge` 入口（`network_mode: host`，直接监听宿主机 `35338`）获得：它把客户端源/目标地址以 PROXY protocol v1 头传给只绑定宿主机回环 `127.0.0.1:35339` 的 `api` 容器入口；入口解析并剥离该头后，原始 TCP 直接使用其中的真实客户端 IP，TLS 流转发到 Caddy 时继续携带同一 PROXY protocol 头，Caddy 再以 `X-Forwarded-For` 交给 API（API 仅在来源为受信内网/回环代理时读取该头并从右向左取真实客户端地址）。容器内网保持 Docker 默认 IPv4 配置。支持按类别、结果和关键字（用户、IP、路径、消息）筛选，并在页签可见时每 5 秒刷新。`GET /admin/api/connection-logs?limit=200` 经只读 Unix Socket `/logs` 从 API 进程读取，最多返回最近 500 条，日志只保存在 API 进程内存中，进程重启后清空；不记录 token、openid 或原始报文，消息与路径会清理控制字符并截断，用户昵称由管理进程按用户 ID 从 `desk.users` 解析。连接日志与 v5 契约解耦，不改变小程序接口。
- 数据库：`GET /admin/api/tables` 从 `pg_catalog` 读取 `desk` 表结构（随单基线 schema 自动呈现 `sessions/session_members/score_events` 等新表）；`POST /admin/api/tables/:table/query` 请求体为 `{pageSize, offset, search?}`，`search` 在所有列上按包含匹配筛选（不区分大小写、转义 `%`/`_` 通配符），结果按主键升序并分页，在 `REPEATABLE READ READ ONLY` 事务中执行并设置 5 秒语句超时；不提供任意 SQL、插入或删除。
- 受控修改：`POST /admin/api/tables/users/update` 仅在 `ADMIN_DB_WRITES=1` 时可用，只接受昵称（`nickname`），不再允许修改头像、省份或城市；要求主键与 `xmin` 行版本同时匹配，冲突返回 409。昵称复用服务端昵称校验；改名后由游戏 API 现有的语音哈希检查按需重建，管理台不直接操作游戏进程的 TTS 队列；更新时间写 `users.updated_at`。其余 `desk` 表全部只读。
- 审计：成功的数据修改与审计记录在同一事务写入 `desk.admin_audit_log`，只记录操作者、表、主键、修改列名和时间，不记录字段值；`GET /admin/api/audit` 只返回这些元数据。
- 语音缓存检查只返回聚合统计和方言名，不返回昵称、用户 ID、文件名或音频；校验路径位于 `STATIC_DIR/voice` 内、不跟随符号链接，不提供试听、下载、删除或重建。
- 主机指标由只读 `sysmon` 进程读取宿主机 `/proc` 后经共享卷 Unix Socket 提供；公网 API 的只读指标 Socket 提供连接数、在线用户的用户 ID/连接数/连接时间/收发字节与当前进程累计业务流量，不返回 token、openid 或原始报文，也不新增公网监听端口。在线用户昵称由管理进程按用户 ID 从 `desk.users` 解析；昵称解析失败时仍显示用户 ID 和流量。采集器或指标 Socket 不可用时对应区块显示不可用，登录和数据库功能不受影响。

文档迁移说明：本 README 中的 `SERVER.md`、`RELEASE.md` 均指 `../workflow/docs/backend/` 下对应文件；完整文档以 `workflow` 仓库为准。

## 接口契约（WebSocket/TCP v5 与 HTTP 回退）

- 业务方法支持三种通道并共享同一套业务实现、业务码与幂等语义：WebSocket（`wss://anglaoworkshop.xyz:35338/ws`，`protocolVersion: 5`）→ TCP（`anglaoworkshop.xyz:35338`，IPv6 套接字族，UTF-8 JSON 行协议）→ HTTP（`POST https://anglaoworkshop.xyz:35338/api/v1<path>`）。前端按该优先级自动切换；服务端允许同一用户在多通道/多端短暂并存，任一连接建立或关闭都不改变登录态、房间成员状态或触发离开房间。
- 持久连接业务调用：`req.path` 为业务方法路径（如 `/live/giveScore`，以 `/` 开头），`req.data` 为请求体；响应 `res` 帧的 `code / msg / data` 语义：`200` 成功、`201` 业务失败（`msg` 可直接展示）、`202` 登录失效/未认证、`203` 未注册、`205` 对局不存在/已结束/无权访问、`206` 业务拒绝；失败时 `data` 为 `null`。
- 版本类字段在 JSON 中均为十进制字符串：`revision`、`completionSeq`、`eventSeq`、`eventId`、`refundOf`、同步游标与事件轮询 `cursor`。`memberId` 为不透明字符串，不得与 `userId` 混用。
- HTTP 回退：`POST /api/v1<path>` 请求体为 JSON 对象，需认证方法携带 `Authorization: Bearer <jwttoken>`；服务端始终以 HTTP 200 返回 `{ code, msg, data, encoding?, serverTime? }` 业务信封，字段语义与持久连接一致；业务失败也返回 HTTP 200 + 业务码。二进制方法（`/live/getInviteCode`、`/voice/getClip`）成功时 `code: 200`、`encoding: 'base64'` 且 `data` 为 base64 字符串，失败时 `data: null` 且无 `encoding`。`/user/uploadAvatar` 的 base64 放在 `data.data`，HTTP bodyLimit 与持久连接单帧上限均为 12 MiB。
- 事件轮询：`POST /api/v1/events/poll`（需认证，请求 `{ cursor: string }`，响应 `data: { cursor, frames, reset }`）。首次 `cursor: ""` 返回当前游标、`frames: []`、`reset: false` 且不回放历史；后续返回游标之后的 `live.scores` / `live.structureChanged` / `live.gameEnded` / `live.kicked` 推送帧（结构与持久连接推送相同，带 `protocolVersion: 5`）；游标失效、缓冲溢出或用户重新认证返回 `reset: true` 与新的可用游标。
- **相对旧版删除/改名的契约**：删除 `/user/closeRecover`、`/live/getCurrent`；用户对象删除 `province/city/isDisableRecover`；`/user/register` 与 `/user/updateUserInfo` 不再接收 `avatarUrl`；`/live/setOnlookers` 入参改为 `{toOnlookerMemberIds, toPlayerMemberIds}`（旧字段 `isOnlooker/notOnlooker` 移除）；`/live/kickMembers` 入参改为 `{memberIds}`（旧 `kickIdArr` 移除）；`/live/giveScore` 入参改为 `{receiverMemberId, score, opId}`（旧 `receiverId` 移除，`opId` 必填）；`/live/refundScore` 入参改为 `{eventId, opId}`（旧 `recordId` 移除，`opId` 必填）；Live 快照与历史删除 `records/recordsLength/isTaiBanHadRecord/change/contentHash/recordCount` 及旧 `senderId/receiverId/score/totalScore/finalScore` 字段。上述注册/资料更新/给分/退分/旁观/踢人请求体为严格对象校验，携带已删除或未知字段会返回 `201`「参数包含不支持的字段」，不会静默忽略。完整前后对照与前端缓存/同步策略见 [前端契约与同步说明](../workflow/docs/frontend/backend-api.md)。
- 旧客户端不兼容：旧 v4 持久连接在握手帧/认证帧/请求帧收到后先下发 `close`（`4402`）再关闭；当前仅支持 v5 客户端，发布与回退按 [SERVER.md](../workflow/docs/backend/SERVER.md) 与 [RELEASE.md](../workflow/docs/backend/RELEASE.md) 执行。

### 公共 DTO

用户对象（`/user/getUserInfo` 等返回）：

```ts
{ _id: string; nickname: string; avatarUrl: string | null; role: 'user' | 'admin' | 'boss' }
```

`MemberDto`（Live 快照、历史详情、管理历史列表统一使用）：

```ts
{
  memberId: string;                 // 成员行唯一标识；给分/退分/踢人/旁观切换一律使用它
  userId: string | null;            // 关联账号；virtual 为 null，台板成员为台板普通用户 id
  name: string;
  avatarUrl: string | null;
  color: string | null;
  kind: 'player' | 'onlooker' | 'virtual';
  state: 'active' | 'left' | 'kicked';
  score: number;                    // 该成员行由事件账本求和得到的总分
  isMaster: boolean;
  isAdmin: boolean;
  isOnlooker: boolean;
  isVirtual: boolean;
  isTaiBan: boolean;                // userId 等于台板普通用户 id
  isActive: boolean;
  isParticipant: boolean;           // 真实用户成员行（player/onlooker 且 userId 非空，台板计入）
  joinedAt: string;
  leftAt: string | null;
}
```

`ScoreEventDto`（事件账本，Live 快照面与历史统一使用）：

```ts
{
  eventId: string;                  // 十进制字符串，对应 score_events.id
  kind: 'give' | 'refund';
  fromMemberId: string;
  toMemberId: string;
  amount: number;                   // 正整数
  refundOf: string | null;          // refund 时指向原 give 的 eventId
  actorUserId: string;
  opId: string;
  createdAt: string;
}
```

`LiveSnapshot`（`/live/getSnapshot`、`/live/getMyRooms` 的单场快照，`/live/getRooms` 的 `active` 摘要字段为其子集）：

```ts
{
  gameId: string;                   // session id
  roomNo: number;
  status: 1 | 2;
  gameName: string;
  masterId: string;                 // 桌主用户 id
  revision: string;
  createTime: string;
  endTime: string | null;
  viewerRole: 'user' | 'admin' | 'boss';
  isActiveMember: boolean;
  members: MemberDto[];             // 进行中仅活动成员；已结束含全部历史成员行（含 left/kicked 与重入旧行）
  adminIds: string[];               // 在座真实管理员/老板的用户 id
  canBeKickOutMemberIds: string[];  // 查看者为管理员时可踢的成员 memberId
  events: ScoreEventDto[];          // 按 eventId 升序
  eventCount: number;               // score_events 总行数（give + refund）
  taiBanHadEvent: boolean;          // 任一事件涉及台板普通用户的成员行
  isShowRevokeBtn: boolean;         // 查看者为管理员/老板、session 进行中且存在尚未 refund 的 give 事件
}
```

### User

- `/user/login`（公开，`{code}` → `{jwttoken, memberId}`）、`/user/register`（公开，只接收 `{nickname, code}`）。`/user/closeRecover` 已删除。登录响应的 `memberId` 是历史字段名，值等于用户 `_id`（账号 id），不是场次成员 `MemberDto.memberId`；场次成员身份以 `/live/join` 返回或快照/历史中的 `memberId` 为准。
- `/user/getUserInfo` 返回用户对象 `{_id, nickname, avatarUrl, role}`，`role` 为 `user/admin/boss`；`/user/updateUserInfo` 只接收 `{nickname}`，不再更新头像 URL、省份或城市；`/user/uploadAvatar`（`req.data.data` 为 base64，可带 data URL 前缀；服务端单帧上限 12 MiB）是唯一头像更新入口，返回 `{url}`；更新昵称/头像会同步更新该用户进行中场次的活动成员快照，旧头像文件仅在没有任何 `session_members.avatar_url` 引用时清理。`/user/logOff` 仅写 `deleted_at` 注销标记，不删除用户行、资料、历史或头像；正在房间内或为进行中场次桌主时返回业务失败；成功响应送达后服务端关闭该用户全部已认证持久连接，WebSocket 与 TCP 均关闭。
- 注销后重新注册：`/user/register` 只按 `openid` 查找未注销用户；已注销旧行保留，因此同一微信再次注册会生成新的 `users.id`（`role='user'`、头像 `NULL`）并重新设置昵称，需要重新上传头像；旧账号历史与流水保留，管理员/老板仍可按旧 `userId` 筛选查看。
- 昵称由服务端清洗/校验（去首尾空白、非空、最多 15 个字）；注册后异步触发昵称语音缓存生成，改名后按需重建。

### Live

`req.path`：`/live/getSnapshot`、`/live/getMyRooms`、`/live/getRooms`（管理员）、`/live/startRoom`（管理员）、`/live/join`、`/live/giveScore`、`/live/refundScore`（管理员）、`/live/endGame`（管理员）、`/live/renameGame`（管理员）、`/live/shiftMaster`（管理员）、`/live/setOnlookers`（管理员）、`/live/kickMembers`（管理员）、`/live/addTaiBan`（管理员）、`/live/closeTaiBan`（管理员）、`/live/getInviteCode`（管理员，PNG 以 base64 返回）。`/live/getCurrent` 已删除，新前端统一使用 `/live/getMyRooms`。

- `/live/getSnapshot`：请求 `{gameId}`；在 `REPEATABLE READ READ ONLY` 单事务内读取 session、成员、事件与角色。普通用户进行中仅可读取自己为活动成员的场次，已结束场次可读取自己参与过（含 `left/kicked` 历史行）的场次；管理员可读取任意场次。无权限/不存在返回 `205`。
- `/live/getMyRooms`：请求 `{}`，返回 `{rooms: LiveSnapshot[]}`；仅包含当前用户已加入（`session_members.user_id=当前用户`、`state='active'`、`kind IN ('player','onlooker')`）的 `status: 1` 场次，含在座与旁观成员，排除被踢/已离桌/已结束，按 `roomNo` 升序；全部快照在同一 `REPEATABLE READ READ ONLY` 事务内构建。
- `/live/getRooms`（管理员/老板）：返回 `{rooms: [{roomNo, label, active: LiveRoomSummary | null}]}`，房间来自 `desk.rooms WHERE enabled` 按 `room_no` 升序。`active` 为 `{gameId, roomNo, gameName, createTime, memberCount, eventCount, revision, members}`：`memberCount` 为活动真实成员（`player/onlooker`）数，`members` 为活动非旁观成员 `MemberDto[]`（含台板普通用户/虚拟），`eventCount` 为事件总数。
- `/live/startRoom`（管理员/老板）：请求 `{roomNo}`；房间必须存在于 `desk.rooms` 且 `enabled=true`；同一房间进行中时返回业务失败。成功后生成新 session，名称取房间 `label`，并创建默认活动台板成员（台板普通用户的 `kind='player'` 成员行），返回 `{roomNo, gameId, revision}`（`revision` 为 `'1'`）。
- `/live/join`：请求 `{gameId?, roomNo?}`。仅给 `roomNo` 时解析该房间当前进行中 session，未开局/已结束返回 `205`；同时给 `roomNo` 与 `gameId` 且不一致返回业务失败。返回 `{gameId, roomNo, revision, status, memberId}`。同一用户活动成员已存在时复用原成员行与 `memberId`（不改 revision、不广播）；若此前被踢出该场（存在 `state='kicked'` 行）返回 `205`；人数达到上限（活动真实成员 50）返回 `206`；否则新建 `player` 成员行并递增 revision、广播 `live.structureChanged`。离桌后重入会新建成员行，旧行与旧分数保留。
- `/live/giveScore`：请求 `{gameId, receiverMemberId, score, opId}`；`score` 为 1–99 整数，`opId` 必填（1–64 字符）。给分方必须是当前用户在该场的活动 `player` 成员，收分方必须是同场活动成员且非旁观者，不能给自己给分。成功追加 `give` 事件、递增 revision，返回给分响应（见下）并推送 `live.scores`。
- `/live/refundScore`（管理员）：请求 `{gameId, eventId, opId}`；`eventId` 为原 `give` 事件 id，`opId` 必填。只能退 give 事件，追加反向 `refund` 事件（`from/to` 互换、`amount` 相同、`refundOf=eventId`），原事件不变；同一 give 只可退一次。重复退分（同 `opId` 或该 give 已存在 refund）不追加新事件，返回已存在退款事件、当前总分与 revision，`duplicate: true`。
- 给分/退分响应与 `live.scores` 推送共用字段：

```ts
{
  gameId: string;
  revision: string;
  cause: 'give' | 'refund';
  scores: Array<{ memberId: string; score: number }>;  // 当前活动成员绝对总分快照
  event: ScoreEventDto;                                // 本次新事件或幂等命中的原事件
  eventCount: number;
  taiBanHadEvent: boolean;
}
```

  响应额外包含 `duplicate: boolean` 与 `isShowRevokeBtn: boolean`；推送不含这两个查看者相关字段。幂等：同一用户在同一 session 使用相同 `opId` 重复请求且参数一致时返回原事件与当前状态并标记 `duplicate: true`，参数不一致返回业务失败「幂等键已被其他请求使用，请重试」。退分响应同样适用。

- `/live/endGame`（管理员）：请求 `{gameId}`；返回 `{gameId, revision, completionSeq, endedAt, alreadyEnded}`。已结束 session 再次结束返回原 `completionSeq` 与 `alreadyEnded: true`。若 session 没有真实用户成员行（`player/onlooker`）或没有任何事件，结束会删除该 session 且不生成历史，返回 `completionSeq: null`；只有同时存在真实用户成员行与至少一条事件时，才在同一事务内分配 `completionSeq`、更新 `status=2/ended_at/revision`，为每个参与者用户（按 `user_id` 聚合其在参与者成员行上的分数）写入一条 `game_completed` 个人 feed 事件与一条 `live.gameEnded` Outbox 消息；不复制成员或流水。
- `/live/renameGame`（管理员）：`{gameId, gameName}`，名称去首尾空白、非空、最多 20 个字；返回 `{gameId, revision}`。
- `/live/shiftMaster`（管理员/老板）：`{gameId, newMasterId}`；`newMasterId` 为目标用户 id，目标必须是当前场次活动真实 `player` 成员且 `role='admin'` 或 `'boss'`，不能是当前桌主；返回 `{gameId, revision}`。
- `/live/setOnlookers`（管理员）：`{gameId, toOnlookerMemberIds, toPlayerMemberIds}`，数组元素为成员 `memberId`；仅可切换活动真实成员，两个数组不可重叠；返回 `{gameId, revision}`。
- `/live/kickMembers`（管理员/老板）：`{gameId, memberIds}`，元素为成员 `memberId`；仅可踢当前无事件、非管理员、活动真实成员（`player/onlooker`）；台板是普通用户，按普通玩家规则参与；虚拟成员不在可踢列表。被踢成员行改为 `state='kicked', left_at=now()`；返回 `{gameId, revision}`，向被踢用户推送 `live.kicked` 并向其余活动成员广播 `live.structureChanged`。被踢用户不可再加入该场（`205`）。
- `/live/addTaiBan` / `/live/closeTaiBan`（管理员/老板）：请求 `{gameId}`；`addTaiBan` 在台板普通用户当前无活动成员时新增普通 `player` 成员行；`closeTaiBan` 将台板当前活动成员行改为 `state='left', left_at=now()`，不删除成员行，不因已有分数/事件拒绝，历史流水完整保留；重新开启会新建成员行。均返回 `{gameId, revision}` 并广播结构变化。
- `/live/getInviteCode`（管理员）：请求 `{roomNo}`；房间必须存在且启用；返回 PNG 的 base64。二维码 scene 使用房间编号 `roomNo`，不绑定单场 `gameId`；管理员可提前生成打印，扫码按房间编号解析当前进行中 session；官方小程序码不可用时降级标准二维码。
- 所有 Live 写操作在事务中锁定 `desk.sessions` 行、校验管理员/成员权限、追加事件或变更成员并递增 `revision`；已结束 session 拒绝任何 Live 写操作；管理员/老板身份每次请求从 `desk.users.role` 读取，不信任 token 内角色。`boss` 拥有 `admin` 全部权限但不新增专属接口；管理台独立登录仍使用环境变量账号。

### History

- `/history/sync`：请求 `{cursor?, snapshotCursor?, limit?}`（`cursor` 默认 `'0'`，`limit` 1–100 默认 50），返回 `{schemaVersion: 2, snapshotCursor, nextCursor, hasMore, resetRequired, events}`。同一轮分页固定 `snapshotCursor`；`resetRequired` 为 `true` 时客户端应从游标 `'0'` 全量重建本地历史索引。`events` 项为 `{eventSeq, eventType, gameId, schemaVersion: 2, payload, createdAt}`：`game_completed` 的 payload 为 `{gameId, completionSeq, roomNo, gameName, endedAt, finalRevision, participantCount, eventCount, myFinalScore}`；`history_hidden`/`history_restored` 的 payload 为 `{gameId, visible}`。
- `/history/getGame`：请求 `{gameId}`；仅参与者（该场次任意真实用户成员行 `player/onlooker`，含 `left/kicked` 历史行）可读，否则 `205`。返回 `HistoryDetail`（schema 2）：

```ts
{
  schemaVersion: 2;
  gameId: string;
  roomNo: number;
  gameName: string;
  startedAt: string;                // session.started_at
  completionSeq: string;
  finalRevision: string;
  endedAt: string;
  participantCount: number;         // 参与者成员行数（重入多行分别计数）
  eventCount: number;               // score_events 总行数（give + refund）
  members: MemberDto[];             // 全部成员行（含旁观/台板/虚拟/离桌/被踢/重入旧行）
  events: ScoreEventDto[];          // 按 eventId 升序
}
```

  不再返回 `contentHash/recordCount/records`，服务端不再生成或校验历史内容哈希；账本一致性由数据库不可变约束、外键与领域校验（每个成员 `score` 等于其事件净额、桌内净分和为 0、退分反向引用等）保证。
- `/history/setVisibility`：请求 `{gameId, visible}`；只允许参与者隐藏/恢复自己的历史，写入 `desk.session_visibility` 并生成个人 feed 事件，不改 session、成员或事件账本；返回 `{gameId, visible, changed, eventSeq}`（幂等未变化时 `changed:false, eventSeq:null`）。

### Admin History（独立入口）

- `/admin/history/list`：管理员；支持 `roomNo/endedFrom/endedTo/userId/minScore/maxScore/beforeCompletionSeq/limit`，使用 `completionSeq` 键集分页（降序，禁止 OFFSET），不读取个人隐藏状态。返回 `{items, hasMore, nextBeforeCompletionSeq}`；每项为 `{gameId, completionSeq, roomNo, gameName, startedAt, endedAt, finalRevision, participantCount, eventCount, userScore, members}`，`startedAt` 为原 session 开始时间，`members` 为 `MemberDto[]`（全部成员行，含重入历史行），不含 `contentHash/recordCount`。`userId/minScore/maxScore` 使用该用户在该 session 所有参与者成员行的分数之和：`userId` 需在该 session 存在参与者行；仅指定 `minScore/maxScore` 而缺少 `userId` 返回业务失败；`userScore` 在无 `userId` 时为 `null`，否则为该聚合分数。
- `/admin/history/getGame`：管理员在线获取任意历史详情，返回 `HistoryDetail`（与 `/history/getGame` 相同结构，含 `startedAt`）。
- `/admin/history/users`：管理员/老板用户目录（仅未注销用户），按 `created_at/id` 键集分页（`beforeCreateTime` 与 `beforeUserId` 必须成对出现）。每项为 `{id, nickname, avatarUrl, role, totalNum, totalScore, lastPlayedAt}`，`role` 为 `user/admin/boss`；`totalNum` 为有该用户参与者行的已完成 session 数（`DISTINCT session`），`totalScore` 为该用户所有参与者成员行分数之和（重入累加），`lastPlayedAt` 为这些已完成 session 的最晚 `ended_at`；返回 `{items, hasMore, nextBeforeCreateTime, nextBeforeUserId}`。台板普通用户也在目录中，可按其 `userId` 筛选全部台板参与历史。
- 管理员角色被撤销后，下一次管理员请求立即返回业务失败；普通历史接口仍要求参与者关系。

### Voice（昵称语音缓存）

- 语音协议版本为 `edge-2`（`config.tts.voiceVersion` 默认，可经 `TTS_VOICE_VERSION` 覆盖）；`voiceVariant` 当前仅支持 `female`（女声），四种方言统一女声模型：普通话 `zh-CN-XiaoxiaoNeural`、东北话 `zh-CN-liaoning-XiaobeiNeural`、陕西话 `zh-CN-shaanxi-XiaoniNeural`、粤语 `zh-HK-HiuGaaiNeural`。
- `/voice/getRoomVoices`：鉴权；请求 `{ gameId, dialect, voiceVariant }`（`dialect` 默认 `putonghua`，`voiceVariant` 默认 `female`），按新表校验调用者可访问该场次（管理员/老板或该场次成员），返回 `{ voiceVersion, voiceVariant, scores, members: [{ userId, nameHash, giveAvailable, receiveAvailable }] }`。`dialect` 仅支持 `putonghua/dongbei/shaanxi/cantonese`（已停用的 `taiwan/sichuan` 与其他值返回 `201`「方言参数无效」），未知 `voiceVariant` 返回 `201`「音色方案无效」。`scores` 为已就绪的 `{n}分`（1–99）分值列表；`members` 仅包含当前活动 `player` 且 `userId !== null` 的真实成员（不含旁观与 `virtual`；台板作为普通 `player` 参与），未就绪片段由服务端后台生成。
- `/voice/getClip`：鉴权，返回 `encoding: 'base64'` 的 MP3 base64；请求按 `kind` 区分：`{ kind: 'score', dialect, voiceVariant, score }` 返回全局 `{score}分` 整句（`score` 为 1–99 整数）；`{ kind: 'give' | 'receive', dialect, voiceVariant, gameId, userId, nameHash }` 返回 `给{昵称}` / `收到{昵称}` 整句，校验调用者 `gameId` 访问权、目标 `userId` 在该场次的成员关系与 `nameHash` 等于当前昵称哈希（`userId` 为账号 ID，不使用 `memberId`；台板按 `userId` 参与，`virtual` 无 `userId` 不请求）。片段未就绪（`status=failed`、哈希/版本/路径不匹配或文件缺失）时返回错误 `res`（`code: 201`，`data: null`，无 `encoding`）并触发后台重建，由客户端回退本地固定拼接；成功响应为 `code: 200`、`encoding: 'base64'`。
- 严格片段校验：新旧片段在读取/生成时均按 MPEG-2 Layer III / 24000Hz / mono / 48kbps、完整帧到 EOF、无 ID3/Xing/Info/LAME 头、首帧 `main_data_begin=0` 校验（静音帧为 8kbps 且全部 `main_data_begin=0`）；解析结果按字节上限 LRU 缓存。`trimMp3` 统一使用 `-reservoir 0`，`synthesizeClip` 不再把未通过严格校验的原始音频当作成功，校验失败走 `failed` 并触发按需重建；不强制全量重建旧缓存，旧合法 `edge-2` 缓存继续可用。
- 后台语音连续流（`BackgroundAudioManager`）：新增鉴权 RPC 与流路由（详见下节），由 `VOICE_STREAM_ENABLED` 控制，**代码与 `.env.example` 默认关闭**；关闭或离线资产/manifest 不合法时仅禁用语音流并记录错误/指标，不影响计分 API 启动与旧 `/voice/getRoomVoices`、`/voice/getClip`。`GET /voice/stream/:ticket` 是对“除回退/轮询外不得新增业务 HTTP 路由”的显式例外：ticket 放在 URL 路径中属于对“token 不得进 URL/日志”规则的受控例外（256-bit 随机不透明短期能力凭证，仅绑定单个用户流，可撤销；内存只存 SHA-256 哈希，不记录完整 URL/ticket/token/openid/昵称）。
- 用户注册/改名后异步触发：昵称清洗只保留中文、英文、数字（最多 15 字），按 4 种方言 × `female` 音色方案用 Edge TTS 生成 `给{昵称}` 与 `收到{昵称}` 整句片段，写入 `STATIC_DIR/voice/<voiceVariant>/<dialect>/<kind>/<userId>.mp3` 与 `desk.user_voice_clips`（主键 `user_id, dialect, voice_variant, kind`）；改名先删除旧文件/记录再生成，清洗后为空则只删除。分值整句写入 `STATIC_DIR/voice/<voiceVariant>/<dialect>/score/<score>.mp3` 与 `desk.voice_score_clips`（主键 `dialect, voice_variant, score`），服务启动及房间查询/片段请求时后台补齐 1–99 分全部缓存。失败记录为 `failed`，后续查询会再次排队生成；当前只使用 `edge-2` 缓存与路径，旧 `edge-1` 缓存与旧路径不读取、不迁移、不复用，由服务端按当前版本重新生成。
- 配置见 `.env.example` 的 `TTS_*` 与 `FFMPEG_PATH`；`TTS_MOCK=1` 仅用于测试/冒烟，生产拒绝启动。昵称片段不通过公开静态路由暴露。

### 后台语音连续流（/voice/startStream、/voice/stopStream、GET /voice/stream/:ticket）

- `/voice/startStream`：鉴权，严格字段 `{ dialect, voiceVariant?, mode: 'broadcast' | 'preview', preview?: boolean }`；`voiceVariant` 仅 `female`（默认），`dialect` 为现有四种方言。`mode='broadcast'` 要求当前用户至少有一个 `status=1` 场次中的活动 `player` 成员关系，否则返回业务错误 `201`；`mode='preview'` 不要求房间/语音开关。`preview: true` 仅 broadcast 可用（新广播流首句前插入一次固定试听句，同一 ticket 重连不重播）；向 preview 模式传 `preview: true` 返回 `201`。成功返回 `{ streamId, url, expiresAt, mode }`，`url = PUBLIC_BASE_URL + '/voice/stream/<ticket>'`。功能关闭/资产不合法/资格不足返回 `201`，限流/设备数或全局容量上限返回 `206`。
- `/voice/stopStream`：鉴权，严格字段 `{ streamId }`；仅本人可停（非本人/未知按幂等成功处理且不影响他人流），撤销并关闭该流所有连接，返回 `{}`。
- 流路由 `GET /voice/stream/:ticket`：不要求 `Authorization`、不经过 `/api/v1` 信封；未知/已撤销返回 `404`，过期返回 `410`，未知 ticket 按 IP 限速（超限 `429`），全局连接上限 `503`，均带 `Cache-Control: no-store`。成功响应 `200`、`Content-Type: audio/mpeg`、`Cache-Control: no-store`、无 `Content-Length`（chunked）、不压缩、忽略 `Range` 始终返回 `200` 全流、`X-Content-Type-Options: nosniff`、`Accept-Ranges: none`；`HEAD` 返回同样的 200 头后立即结束，不建立长流。无压缩与立即 flush 由 Caddy 的 `/voice/stream/*` 独立 `handle`（`flush_interval -1`、`transport http { compression off }`）保证；流路由在 Fastify 路由级关闭请求日志（`logLevel: silent`），管理台连接日志不记录该路由。
- 流与 ticket 生命周期：ticket 为 256-bit 随机值，内存仅存哈希；同一 ticket 重连可用且新连接替换旧连接（旧连接与已开始句丢弃，未开始队列保留）；每流同时最多一个连接。每账号默认最多 3 条 broadcast 流（超限优先淘汰无连接空流，仍超限返回 `206`），preview 每用户默认 1 条。无连接空闲 60s、最长 12h、预览最长 30s；`/user/logOff` 成功撤销该用户全部流；被踢/转旁观/关闭台板/结束场次清理该场次待播句子并异步对账，无活跃 `player` 房间时撤销 broadcast 流；另有 45s 周期批量对账兜底（短查询、单条批量 SQL）。API 停机在 `app.close()` 前调用 `voiceStream.closeAll()`，停止后旧 ticket 全部失效，前端需在前台重新 `startStream`；重启/多副本不在状态保持范围（单进程内存态）。
- 播报语义：仅在 `giveScore` 新 `give` 事务内用已加载的 sender/receiver、事件行与递增后的 `revision` 构造内部播报源（不进入公共响应、不新增事务内查询）；事务提交返回后同步无 `await` 入队，再执行原 `notifyLiveScores`。仅事件双方（给分者播“给{对方}{分值}分”、收分者播“收到{对方}{分值}分”），`duplicate`/`refund` 不播；按 `eventId` 去重并按 session `revision` 防御排序。昵称片段按事件快照清洗名/哈希与缓存行（`sanitized_name/name_hash/voice_version/path/bytes`）及文件严格匹配，不匹配回退固定词（台板优先“给台板/收到台板”，否则“给/收到”）再接分值片段；分值片段缺失/非法整句跳过并计数，绝不播半句、不等实时 TTS；所有解析设短 deadline（默认 40ms，可配置）并复用 `scheduleUserVoice`/`scheduleScoreVoiceClips` 限流触发后台重建。
- 调度与背压：单全局 scheduler（默认 50ms tick）；`lead=300ms`、`chunk=8` 帧（192ms）可配置；空闲发送 8kbps 静音帧（约 1KB/s），事件到达插入 48kbps 语音整帧；每流待播上限 8 句、最长年龄 20s，超限/过期只丢未开始整句并计数；慢客户端/暂停时按整帧跳过静音追赶墙钟，`res.write` 返回 false 停止写入等 `drain`，慢连接超时断开；每流累计字节/帧数、连接数、流数有限额。
- 离线资产：`assets/voice-stream/<voiceVersion>/female/<dialect>/` 下 `fallback-give.mp3`、`fallback-receive.mp3`、`fallback-give-taiban.mp3`、`fallback-receive-taiban.mp3`、`preview-receive-5.mp3` 与 `manifest.json`（含 `voiceVersion`、`variant`、`dialect`、`bytes`、`sha256`、帧数/时长）；另有 `silence-8kbps.mp3`。资产由 `npm run voice:assets`（`scripts/generate-voice-assets.ts`）用同音色 Edge TTS 离线生成并严格校验；Dockerfile 复制 `assets`，`.dockerignore` 不排除。运行时不依赖 TTS/ffmpeg 生成这些资产；manifest/资产不合法或与 `voiceVersion` 不一致时仅禁用语音流并记录错误/指标，不影响计分 API 启动。
- 配置见 `.env.example` 的 `VOICE_STREAM_*`（`VOICE_STREAM_ENABLED=0` 默认关闭；`VOICE_STREAM_LEAD_MS`、`VOICE_STREAM_CHUNK_FRAMES`、队列/流/连接/字节/帧上限、LRU 缓存、解析超时、对账间隔、限流与慢连接超时等均可配置）。

### 持久连接（WebSocket / TCP，protocolVersion: 5）

- 生产地址：服务器公网仅开放 TCP 35338，业务协议复用该端口。宿主机 `edge` 服务使用 `network_mode: host` 直接监听公网 `35338`（IPv4/IPv6 双栈），在每个连接前写入 PROXY protocol v1 头并通过 `127.0.0.1:35339` 转发到 `api` 容器内的入口；Docker `internal` 网络保持默认 IPv4，不要求容器启用 IPv6。WebSocket `wss://anglaoworkshop.xyz:35338/ws`、HTTP `https://anglaoworkshop.xyz:35338`（`/api/v1`、`/api/v1/events/poll`、`/voice/stream/*`、`/healthz`、`/static/avatars/*`）与原始 TCP `anglaoworkshop.xyz:35338` 均由 `api` 入口解析 PROXY protocol 后按首字节分流：TLS（`0x16`）转发到容器内 Caddy `caddy:443` 并继续携带 PROXY protocol（Caddy 内网只反代 `api:3100`，不代理管理台），其余流量进入原始 TCP 业务服务并记录真实客户端 IP。公网入口不提供 `/admin/`；启用 `admin` profile 时管理台只绑定 `.env` 的局域网地址 `ADMIN_BIND_IP:ADMIN_LOCAL_PORT`，不经过 Caddy。`caddy`、`db` 不发布宿主机端口；容器内 `PORT=3100`、`TCP_PORT=3101`（业务 TCP，IPv6 双栈 `::`）、`INGRESS_PORT=35338`、`INGRESS_TLS_TARGET=caddy:443`；本地开发可设 `INGRESS_PORT=0` 关闭入口，直接连接 `TCP_PORT`。
- WebSocket 每条文本消息承载一帧 JSON（不要求 `\n`，服务端兼容换行分隔的消息）；TCP 为 UTF-8 JSON 行协议，每帧一行 JSON + `\n`，按字节流处理任意分片/粘包、忽略空行并兼容 `\r\n`。两者单帧上限均不小于 12 MiB（`MAX_FRAME_BYTES = 12 MiB`）。
- `session.ts` 统一两通道的帧处理：所有客户端与服务端帧均携带 `protocolVersion: 5`；版本不匹配（包括旧 v4 帧）时先下发 JSON `close` 帧（`code: 4402`）再关闭连接；token 无效/过期时先下发 `close` 帧（`code: 4401`）再关闭连接并清除认证状态；未知帧忽略。WebSocket 关闭码不承载业务语义，业务码在 JSON `close` 帧中。
- 连接建立后保持常驻（不因未认证或未发送 `auth` 关闭）；有 token 时发送 `{type:'auth', protocolVersion:5, token}`，`auth` 可在任意时刻再次发送以绑定或刷新连接身份，成功返回 `authOk`（并重置该用户事件轮询缓冲）；公开方法（仅 `/user/login`、`/user/register`）可在未认证连接调用，受保护方法返回 `code: 202` 且不关闭连接。
- 业务请求帧 `{type:'req', protocolVersion:5, id, path, data}`（`id` 满足 `/^[A-Za-z0-9_-]{1,64}$/`，同连接内唯一）；服务端对每个 `id` 至多返回一个 `res` 帧，未知 `path` 返回 `201`「接口不存在」；并发请求可乱序响应。
- 服务端帧：`authOk`、`ping`、`pong`、`res`、`close`、`live.scores`、`live.structureChanged`、`live.gameEnded`、`live.kicked`；所有帧带 `protocolVersion: 5`，其中 `authOk`/`ping`/`pong`/`res`/`close` 与业务推送带 `serverTime`。服务端每 30 秒向所有打开连接（含未认证连接）发送 `ping`，收到 `ping` 回复 `pong`。
- 推送帧：
  - `live.scores`：`{type:'live.scores', protocolVersion:5, gameId, revision, cause, scores, event, eventCount, taiBanHadEvent, serverTime}`，`scores` 为 `[{memberId, score}]` 绝对总分快照；`event` 为 `ScoreEventDto`。给分/退分响应的 `revision` 与本次推送相同。
  - `live.structureChanged`：`{type:'live.structureChanged', protocolVersion:5, gameId, revision, serverTime}`，仅作为刷新信号。
  - `live.gameEnded`：`{type:'live.gameEnded', protocolVersion:5, gameId, revision, completionSeq, serverTime}`，由 Outbox Worker 投递，只触发客户端个人历史同步。
  - `live.kicked`：`{type:'live.kicked', protocolVersion:5, gameId, revision, serverTime}`，要求被踢者离开房间。
- 推送由共享 Hub 按用户维度发送（同一用户多端/多通道都会收到），并同时写入该用户的事件轮询缓冲：`live.scores` 以绝对总分 + `revision` 合并；持久连接帧不传历史详情；`notify.ts` 同时完成 Hub 广播与轮询缓冲写入，不得只广播而不入缓冲。
- 客户端请求超时（默认 10 秒、`/user/login` 20 秒、`/user/uploadAvatar` 30 秒）由客户端本地处理，服务端保证每个 `id` 至多一次 `res`。

### HTTP 回退与事件轮询

- `POST /api/v1<path>` 映射表与上节路径一致（如 `/api/v1/admin/history/list`）；`Authorization: Bearer <jwttoken>` 认证，token 无效/未携带时受保护方法返回业务码 `202`（HTTP 200 信封），公开方法不携带 Authorization 也可调用。`/user/logOff` 成功响应完成后通过 Hub 关闭该用户全部已认证 WebSocket/TCP 连接。
- `POST /api/v1/events/poll` 需认证，请求体 `{ "cursor": "string" }`；响应 `data: { cursor, frames, reset }`。首次 `cursor: ""` 返回当前游标、`frames: []`、`reset: false`、不回放历史；后续返回该游标之后的推送帧（均为 `protocolVersion: 5`）与新游标；缓冲失效、缓冲溢出或用户重新认证时返回 `reset: true` 与可用游标，客户端应做一次全量刷新。推送帧只包含当前用户有权限接收的对局事件。
- 微信公众平台服务器域名需配置：socket/request 合法域名指向 `anglaoworkshop.xyz:35338` 的 HTTPS/WSS 地址、TCP 合法域名 `anglaoworkshop.xyz`（不填端口；TCP 端口 35338 由代码维护）。若微信后台只接受不带端口的合法域名，需要由前端/运维在微信公众平台实际配置中确认可用性，代码与后端监听保持 35338 不变。当前仅支持 `protocolVersion: 5` 的 v5 小程序；旧 v4 客户端会收到 `close 4402`。

## 数据库基线、重置与自动备份

- 结构唯一来源为 `db/schema.sql`；不再维护 `migrations/` 顺序迁移文件或 `desk.schema_migrations`。数据库脚本：

  | 命令 | 实现 | 行为 |
  |---|---|---|
  | `npm run db:init` | `tsx scripts/db.ts init` | 仅允许空 `desk` schema；按 `db/schema.sql` 创建并写入 `schema_meta` |
  | `npm run db:init:prod` | `node dist/scripts/db.js init` | 镜像内首次部署初始化，规则同上 |
  | `npm run db:reset` | `tsx scripts/db.ts reset` | 必须显式 `--yes`，否则直接拒绝；`DROP SCHEMA desk CASCADE` 后按基线重建并写校验和 |
  | `npm run db:reset:prod` | `node dist/scripts/db.js reset` | 生产重置；只有在停机、完成并验证可恢复离机备份后才可执行 `-- --yes` |
  | `npm run db:check` | `tsx scripts/db.ts check` | 校验 `desk.schema_meta` 的 `version` 与 `checksum` 是否与 `db/schema.sql` 一致 |
  | `npm run db:check:prod` | `node dist/scripts/db.js check` | 镜像内的只读校验 |

- `db:init` 不删除已有对象；目标库已存在 `desk` 表时会被拒绝，需要清空重建只能使用 `db:reset -- --yes`（会丢失当前 `desk` schema 全部数据）。`db:reset`/`db:reset:prod` 不会自动备份，也不会交互确认；生产执行前必须按 [SERVER.md](../workflow/docs/backend/SERVER.md) 第 5 节完成停机备份与可恢复性验证，否则可能丢失全部用户、场次、历史与账本数据。
- 数据库命名：生产库固定 `moshang`，测试库使用独立 `moshang_test`（`TEST_DATABASE_URL`），禁止把测试指向生产库；数据库脚本/测试辅助代码（如有）强制校验目标库名以 `_test` 结尾。对象统一位于 `desk` schema；会话中心为 `sessions/session_*`，其余为 `users/rooms/score_events/outbox_messages/user_voice_clips/voice_score_clips/admin_audit_log/schema_meta`；索引 `idx_<表名>_<用途>`、唯一索引 `uq_<表名>_<用途>`。
- 自动备份：`compose.yaml` 的 `backup` 服务使用 PostgreSQL 17 客户端每 12 小时（`BACKUP_INTERVAL_SECONDS=43200`）执行一次 `pg_dump -Fc`，校验通过后写入命名卷 `backups`；文件名为 `moshang-YYYYMMDDTHHMMSSZ.dump`（UTC），只保留最近 3 份（`BACKUP_KEEP=3`），失败时保留已有备份并在日志中记录。自动备份只覆盖本机卷；v5 转换或 `db:reset:prod` 前必须另行复制到离机位置并验证可恢复。
- 备份卷与恢复步骤、生产重建和回退流程见 [SERVER.md](../workflow/docs/backend/SERVER.md) 第 5 节与第 4 节。

## 已知验证边界

- 自动化测试已精简为 `test/db-safety.test.ts`、`test/domain.test.ts`、`test/deployment-config.test.ts`（不依赖数据库）；业务功能与页面以用户微信真机实测为主要验收依据。`npm run smoke`、v5 三通道真实长连接、`db:reset:prod -- --yes` 停机重建、35338 单端口 TLS/WSS/HTTP 回退/管理台页面与完整 Compose 部署，仍需按 [SERVER.md](../workflow/docs/backend/SERVER.md) 在独立测试环境或服务器发布窗口验证；不得用精简后的自动化测试替代真机验证。
- 微信开发者工具编译、真机离线文件 API/存储预算、真实微信 `jscode2session` 与官方小程序码未在本机验证，发布前必须人工完成。
