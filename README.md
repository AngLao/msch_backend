# 陌上茶话后端

Node 26 + TypeScript（strict）+ Fastify 5 + PostgreSQL 17 + WebSocket（`@fastify/websocket` + `ws`）的单进程模块化单体。本仓库 `msch_backend` 为独立后端仓库（原合并仓库的 `backend/`）；业务已拆分为 **Live、History、Personal Visibility、Admin History、Outbox、用户** 六个职责，接口契约以本仓库 `AGENTS.md` 与 `docs/` 为背景，实际以本目录代码与迁移为准。服务器部署与运维见 [SERVER.md](SERVER.md)，发布记录见 [RELEASE.md](RELEASE.md)；前端仓库为 `msch_frontend`。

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
│  └─ 008_admin_audit_log.sql      # 管理台数据修改审计（不记录字段值）
├─ src/
│  ├─ admin/                       # 独立管理进程：认证、数据库浏览器、指标与缓存检查
│  ├─ monitor/                     # 主机指标解析、只读 Unix Socket 客户端与 API 指标
│  ├─ sysmon/                      # 宿主机只读指标采集进程
│  ├─ domain/                      # canonical JSON、SHA-256、历史完整性/账本、用户规则
│  ├─ services/                    # live-* / history-* / admin-history / outbox / legacy-migration / voice
│  ├─ tts/                         # Edge TTS 请求、音色表、静音裁剪与规范化
│  ├─ realtime/                    # Hub、WS v2、按用户推送
│  ├─ routes.ts / schemas.ts       # 新 HTTP 契约与 zod 校验
│  └─ db.ts / auth.ts / config.ts
├─ scripts/
│  ├─ migrate.ts                   # DDL 迁移执行器
│  ├─ migrate-data-preflight.ts    # 旧数据预检（只读）
│  ├─ migrate-data-import.ts       # 旧数据导入（需 --confirm）
│  ├─ migrate-data-verify.ts       # 导入后校验（只读）
│  ├─ admin-password.ts            # 管理台密码哈希生成（隐藏输入/标准输入）
│  └─ smoke.ts                     # HTTP + WS 冒烟，可选管理台冒烟
├─ admin/                          # 管理台静态页面（无构建步骤、无外部 CDN）
└─ test/                           # 领域单测 + 真实 PostgreSQL 17 集成测试
```

- 旧表 `desks/desk_members/score_records/hidden_desks` 仅用于数据迁移，不再被新接口读写；生产旧表在主链路稳定前不得删除。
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

集成测试每个用例会重建 `desk` schema（`001`→`008`），请只把 `TEST_DATABASE_URL` 指向一次性测试库。可用 `docker compose -f compose.dev.yaml up -d` 或本机 PostgreSQL 17，端口不同时设置 `TEST_DATABASE_URL`。管理台相关单元测试不依赖数据库。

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

`npm run smoke` 要求测试库无进行中场次，脚本会用 mock 微信身份创建临时用户并走完：固定房间开局/加入/踢人、Live HTTP 与 WS v2 同 revision、给分幂等、退分、结束 Outbox、个人历史同步/哈希、隐藏可见性、权限与管理员角色实时撤销。设置 `SMOKE_ADMIN_ORIGIN`、`SMOKE_ADMIN_USERNAME`、`SMOKE_ADMIN_PASSWORD` 后还会验证管理台登录、Cookie 安全属性、CSRF、数据库查询、禁止字段写入以及（开启编辑时）白名单修改与审计；普通测试环境未启用管理台时可省略这些变量。

## 管理台（仅局域网）

管理台是独立进程，不在公网 API 的 `/api/v1` 路由中，也不经过公网 Caddy。Compose 使用 `admin` profile 启动 `admin`、`caddy-admin` 与 `sysmon`：`admin` 只在 Docker 内网监听 3200，`caddy-admin` 是把管理端口绑定到宿主机局域网地址的独立 TLS 入口。未设置 `ADMIN_BIND_IP` 时只绑定 `127.0.0.1`；完整启用、DNS 和防火墙步骤见 [SERVER.md](SERVER.md)。

- 入口：`https://<ADMIN_DOMAIN>:<ADMIN_PUBLIC_PORT>/admin/`，只提供 HTTPS。凭据由 `ADMIN_USERNAME` 与 `ADMIN_PASSWORD_HASH` 配置，独立于小程序 JWT；哈希由 `npm run admin:password:prod` 生成。
- 认证：登录后的随机会话只保存在管理进程内存，重启即失效；Cookie 为 `HttpOnly`、`Secure`、`SameSite=Strict`，30 分钟空闲过期、8 小时绝对过期。所有修改请求同时校验 HTTPS 同源 Origin、会话和 `x-admin-csrf` 请求头。登录失败限速，失败不写数据库。管理接口使用独立 JSON 和真实 HTTP 状态码，不使用小程序统一信封。
- 只读指标：`GET /admin/api/metrics` 返回主机负载（1/5/15 分钟、CPU、内存、交换区、运行时间）、默认路由网卡的上下行速率与累计字节、API 的 TCP/WebSocket/连接池指标、PostgreSQL 连接数与状态；`GET /admin/api/voice-cache` 返回语音缓存的健康、失败、版本/昵称过期、缺失、大小不符、路径无效和孤儿文件统计。
- 数据库：`GET /admin/api/tables` 从 `pg_catalog` 读取 `desk` 表结构；`POST /admin/api/tables/:table/query` 支持列筛选、排序、分页，在 `REPEATABLE READ READ ONLY` 事务中执行并设置 5 秒语句超时；不提供任意 SQL、插入或删除。
- 受控修改：`POST /admin/api/tables/users/update` 仅在 `ADMIN_DB_WRITES=1` 时可用，只接受昵称、省份和城市，要求主键与 `xmin` 行版本同时匹配；冲突返回 409。昵称复用服务端昵称校验；改名后由游戏 API 现有的语音哈希检查按需重建，管理台不直接操作游戏进程的 TTS 队列。其余 `desk` 表全部只读。
- 审计：成功的数据修改与审计记录在同一事务写入 `desk.admin_audit_log`，只记录操作者、表、主键、修改列名和时间，不记录字段值；`GET /admin/api/audit` 只返回这些元数据。
- 语音缓存检查只返回聚合统计和方言名，不返回昵称、用户 ID、文件名或音频；校验路径位于 `STATIC_DIR/voice` 内、不跟随符号链接，不提供试听、下载、删除或重建。
- 主机指标由只读 `sysmon` 进程读取宿主机 `/proc` 后经共享卷 Unix Socket 提供；公网 API 的只读指标 Socket 只提供连接数等聚合值，不新增监听端口。采集器或指标 Socket 不可用时对应区块显示不可用，登录和数据库功能不受影响。

## 接口契约（v2）

- 业务 POST 路径仍为 `/api/v1/<domain>/<action>`，请求头 `jwttoken`，响应 `{code,msg,data}`，HTTP 恒 200（二进制二维码除外）。
- 业务码：`200` 成功、`201` 业务失败、`202` 登录失效、`203` 未注册、`205` 对局不存在/已结束/无权访问、`206` 业务拒绝。
- 版本类 BIGINT（`revision`、`completionSeq`、`eventSeq`、游标）在 JSON 中均为十进制字符串。

### Live

`POST /api/v1/live/*`：`getSnapshot`、`getCurrent`、`getRooms`（管理员）、`startRoom`（管理员）、`join`、`giveScore`（`opId` 幂等）、`refundScore`、`endGame`、`renameGame`、`shiftMaster`、`setOnlookers`、`kickMembers`、`addTaiBan`、`closeTaiBan`、`getInviteCode`（管理员，PNG 二进制）。

- `live/endGame` 结束时若没有任何真实用户成员（仅有台板/虚拟成员也算空房间）且没有给分流水，会删除该 `live_games` 记录且不生成历史，返回的 `completionSeq` 为 `null`。

- 所有写操作在事务中锁定 `live_games` 行、校验管理员/成员权限、修改成员/流水并递增 `revision`；结束后拒绝任何 Live 写操作。
- `live/getSnapshot` 在 `REPEATABLE READ READ ONLY` 单事务内读取对局、成员、流水、角色，避免跨快照版本不一致。
- 管理员身份每次请求从 `desk.users.role` 读取，不信任 token 内角色。

### History

- `POST /api/v1/history/sync`：请求 `{cursor, snapshotCursor?, limit?}`，返回 `{schemaVersion, snapshotCursor, nextCursor, hasMore, resetRequired, events}`。同一轮分页固定 `snapshotCursor`；`resetRequired` 要求客户端从游标 0 重建本地索引。
- `POST /api/v1/history/getGame`：仅参与者可读；服务端校验 schema、哈希、排序、退款一致性、成员账本净额与总分和为 0。
- `POST /api/v1/history/setVisibility`：只允许参与者隐藏/恢复自己的历史，写入可见性状态并生成个人事件，不改历史快照。

### Admin History（独立入口）

- `POST /api/v1/admin/history/list`：支持 `roomNo/endedFrom/endedTo/userId/minScore/maxScore/beforeCompletionSeq/limit`，使用 `completionSeq` 键集分页，禁止 OFFSET；不读取个人隐藏状态。每项附带 `startedAt`（原场次开始时间，旧数据回退到最早成员加入时间）和当前展示用非旁观成员 `members`（含最终分数）。
- `POST /api/v1/admin/history/getGame`：管理员在线获取任意历史详情，并附带 `startedAt`。
- `POST /api/v1/admin/history/users`：管理员用户目录（按创建时间键集分页）。
- 管理员角色被撤销后，下一次管理员请求立即返回业务失败；普通历史接口仍要求参与者关系。

### Voice（昵称语音缓存）

- `POST /api/v1/voice/getRoomVoices`：鉴权；请求 `{ gameId, dialect }`，校验调用者可访问该场次，返回 `{ voiceVersion, members: [{ userId, nameHash, available }] }`（在座且可计分的普通成员；台板/虚拟/旁观不生成）。
- `POST /api/v1/voice/getClip`：鉴权，二进制返回 mp3；请求 `{ gameId, userId, dialect }`，仅当该用户当前注册昵称的缓存已生成（`status=ready`、哈希与版本匹配）时返回，否则错误信封（HTTP 400/201 语义）由客户端回退默认无名播报。
- 用户注册与改名后异步触发：昵称清洗只保留中文、英文、数字，按 4 种音色（普通话、东北话、陕西话、粤语）用 Edge TTS 生成片段，写入 `STATIC_DIR/voice/<dialect>/<userId>.mp3` 与 `desk.user_voice_clips`；改名先删除旧文件/记录再生成，清洗后为空则只删除。失败记录为 `failed`，房间查询会再次排队生成。
- 配置见 `.env.example` 的 `TTS_*` 与 `FFMPEG_PATH`；`TTS_MOCK=1` 仅用于测试/冒烟，生产拒绝启动。昵称片段不通过公开静态路由暴露。

### WebSocket v2

- 路径 `/ws`；首帧必须 `{type:'auth', protocolVersion:2, token}`；协议不匹配以 `4402` 关闭，未认证/无效 token 以 `4401` 关闭，10 秒认证超时。
- 服务端帧：`authOk`、`ping`、`pong`、`live.scores`、`live.structureChanged`、`live.gameEnded`、`live.kicked`；所有帧带 `protocolVersion:2`。
- WebSocket 不传历史详情；客户端仅用 `live.gameEnded` 触发个人历史同步，最终可通过事件流恢复。
- 客户端按 `structureRevision/structureTargetRevision`、`scoresRevision`、`lifecycleRevision` 分切片合并；HTTP 响应与 WS 帧携带相同 `revision`。

## 旧数据迁移（生产必须走维护窗口）

DDL 迁移 `003_live_history.sql` 与 Node 数据脚本分离，历史规范化、账本校验与 SHA-256 均在 Node 侧完成：

```bash
# 先只读预检：输出旧对局/成员/流水/退款/隐藏映射问题和具体 ID
npm run migrate:data:preflight

# 停止旧系统写入、备份并确认无在途事务后（必须显式 --confirm）
npm run migrate:data:import -- --confirm

# 导入后只读校验数量、账本、哈希、事件、隐藏状态与不可变触发器
npm run migrate:data:verify
```

- 预检不会自动修平任何数据；存在 `unmapped_room`（旧自由桌无 1–3 房间号）、`hidden_for_active_game`、账本不一致、重复记录、不支持的 cause 等问题时预检非零退出，导入拒绝执行，必须由业务确认处理规则。
- 已结束旧对局生成 `history_games/members/records`、`game_completed` 事件与旧隐藏映射；进行中旧对局导入 `live_games/live_members/live_records`。旧表在验证通过前保留。
- 导入后历史 `finalRevision` 初始化为 `'1'`，`completionSeq` 按旧 `end_time`、`create_time`、`id` 顺序分配；`hidden_desks` 映射为 `history_visibility.visible=false` 和 `history_hidden` 事件。
- 生产脚本镜像入口：`migrate:data:preflight:prod`、`migrate:data:import:prod`、`migrate:data:verify:prod`。

## 已知验证边界

- 当前仓库已在本机真实 PostgreSQL 17.6 上验证 DDL、并发、触发器、事件序号、同步分页、Outbox、权限、迁移导入/校验和冒烟；验证环境不是 Docker Compose/Caddy。
- 管理台改动在开发机通过类型检查、构建和不依赖数据库的管理单元测试；开发机没有 PostgreSQL、Docker 和 Node 26，数据库集成测试、完整 `npm test`、`npm run smoke` 以及局域网 Compose/Caddy 部署仍需在测试服务器按 `RELEASE.md` 验证。
- 微信开发者工具编译、真机离线文件 API/存储预算、真实微信 `jscode2session` 与官方小程序码未在本机验证，发布前必须人工完成。
