# 陌上茶话 · 后端开发规范（AGENTS.md）

本文件定义 `msch_backend` 仓库（原合并仓库的 `backend/`）的开发约束与规范。本仓库与前端仓库 `msch_frontend` 通过 WebSocket/TCP 持久连接（`protocolVersion: 4`）、HTTP 业务回退 `/api/v1` 与事件轮询 `/api/v1/events/poll`、以及静态资源 HTTP 契约交互，各自独立演进；服务器部署与运维见 [SERVER.md](SERVER.md)，发布记录见 [RELEASE.md](RELEASE.md)。未被本文件覆盖的情况按「类型安全、职责单一、可测试、不引入遗留」的原则处理。

## 2.0 会话工作边界

- 本仓库的每个会话只能查阅、搜索和修改当前 `msch_backend` 工作区内的文件；未经用户在该会话中明确授权，不得访问前端仓库、上级目录或其他仓库，也不得执行作用于这些位置的读取、搜索或修改命令。
- 前端仓库由自己的会话维护。本仓库发现接口、字段、持久连接帧或 HTTP 回退契约需要前端同步时，只在本仓库 `README.md` 与 `RELEASE.md` 写清变更内容和同步要求，不直接修改 `msch_frontend` 的代码或文档。

# 后端开发规范

## 2.1 技术栈与结构

- Node 26、TypeScript（strict）、ESM、Fastify 5、PostgreSQL 17、`@fastify/websocket` + `ws` WebSocket 长连接、`node:net` TCP 长连接（UTF-8 JSON 行协议），持久连接统一为 `protocolVersion: 4`；`jose` 签发/校验 JWT；`zod` 用于入参校验。
- 分层：`routes.ts`（业务 RPC 方法表、统一鉴权/异常包装与 `req`/`res` 分发）→ `services/*`（业务与事务）→ `db.ts`（连接池、事务、行锁）；`realtime/*` 负责 WebSocket/TCP 连接、行分帧、共享会话协议 `session.ts`、`req`/`res` 帧、Hub 推送与事件轮询缓冲 `events.ts`；`http-api.ts` 负责 HTTP 回退 `/api/v1<path>` 与 `/api/v1/events/poll`；`ingress.ts` 负责公网 35338 入口的 TLS/原始 TCP 首字节分流；`tts/*` 封装外部语音合成与音色表；`wechat.ts` 封装微信开放接口；`config.ts` 集中环境变量。
- 禁止在路由/RPC 方法表层写业务逻辑；禁止在服务层拼接传输响应帧；禁止引入未使用依赖。
- 数据库对象统一位于 `desk` schema；所有变更必须有顺序迁移文件 `migrations/00N_*.sql`。
- 数据库命名规则：生产数据库固定为 `moshang`，测试使用独立数据库 `moshang_test`（通过 `TEST_DATABASE_URL` 指定，禁止指向生产）；表名统一小写 snake_case 并按领域加前缀（`live_*`、`history_*`、`outbox_*`、`user_*`、`admin_*`），索引使用 `idx_<表名>_<用途>`、唯一索引使用 `uq_<表名>_<用途>`；迁移文件按 `migrations/00N_snake_case.sql` 顺序命名，已应用迁移不得修改；历史旧表已由 `009_drop_legacy_tables.sql` 删除，不得重新引入 legacy 表或依赖旧表的迁移脚本。
- 数据库自动备份由 `compose.yaml` 的 `backup` 服务执行：每 12 小时（`43200` 秒）用 `pg_dump -Fc` 导出并在校验后写入 `backups` 卷，文件名固定为 `moshang-YYYYMMDDTHHMMSSZ.dump`（UTC），仅保留最近 3 份；自动备份只覆盖本机卷，异地复制与恢复演练仍由运维执行。

## 2.2 接口契约与错误

- 全部业务方法可在 WebSocket（`wss://anglaoworkshop.xyz/ws`）或 TCP（`anglaoworkshop.xyz:35338`，IPv6 套接字族）持久连接上经 `req`/`res` 帧调用（`protocolVersion: 4`）：客户端 `{ type:'req', protocolVersion:4, id, path, data }`，服务端 `{ type:'res', protocolVersion:4, id, code, msg, data, encoding?, serverTime }`；`path` 为业务方法路径（如 `/live/giveScore`，以 `/` 开头），`data` 为请求体。所有帧必须携带 `protocolVersion: 4`，版本不匹配下发 `close` 帧（`4402`）后关闭连接；token 无效下发 `close` 帧（`4401`）后关闭连接。除明确的契约升级外不得破坏。
- HTTP 回退：同一业务方法映射为 `POST /api/v1<path>`（如 `/api/v1/live/giveScore`），请求体为 JSON 对象，需认证方法在请求头携带 `Authorization: Bearer <jwttoken>`；服务端始终以 HTTP 200 返回业务信封 `{ code, msg, data, encoding?, serverTime? }`，`code/msg/data/encoding` 语义与持久连接 `res` 帧一致。HTTP 另保留 `/healthz`、静态头像 `/static/avatars/*`、事件轮询 `POST /api/v1/events/poll` 与独立管理台进程；除上述回退与轮询外不得新增业务 HTTP 路由。
- 事件轮询：`POST /api/v1/events/poll` 需认证，请求 `{ cursor: string }`，响应 `data: { cursor, frames, reset }`；首次 `cursor: ""` 返回当前游标且不回放历史，后续返回游标之后的 `live.scores` / `live.structureChanged` / `live.gameEnded` / `live.kicked` 推送帧（结构同持久连接推送）；游标失效、缓冲溢出或用户重新认证时返回 `reset: true` 与可用游标。客户端约每 2 秒轮询一次。
- 响应码语义固定：`200` 成功、`201` 业务失败（`msg` 可直接展示）、`202` token 失效/连接未认证、`203` 未注册、`205` 牌局不存在/已结束/无权访问、`206` 业务拒绝（如人数上限）；失败时 `data` 为 `null`。
- 框架层异常也必须返回统一 `res` 信封；5xx 细节只进日志，不返回给客户端；未知 `path` 返回 `201`「接口不存在」，且业务错误不得关闭连接。
- 入参必须校验（zod 或显式校验函数）；非法输入返回 `201` 与可读文案。
- 公开方法（`/user/login`、`/user/register`、`/user/closeRecover`）可在未认证连接或 HTTP 无 Authorization 时调用；其余方法在进入业务逻辑前统一认证，未认证或 token 无效返回 `202`（持久连接不关闭，HTTP 由客户端静默重登后最多重试一次）。
- 二进制方法（`/live/getInviteCode`、`/voice/getClip`）成功时返回 `code:200`、`encoding:'base64'` 且 `data` 为 base64 字符串；失败时返回普通错误 `res`（`data:null`，无 `encoding`）。`/user/uploadAvatar` 仍以 base64 放在 `data`，服务端单帧上限不小于 12 MiB。
- 注册门槛（昵称非空）在服务端强制校验；不得保留无实现的占位接口；无法支持的操作返回明确错误码。
- 语音接口：`/voice/getRoomVoices` 返回 `voiceVersion` 与当前在座成员的 `nameHash/available`；`/voice/getClip`（base64 mp3）只返回已生成的注册昵称缓存，两者均须校验调用者可访问该场次；`dialect` 必须属于 `tts/voices.ts` 的音色表。

## 2.3 业务与并发规则

- 同桌写操作必须经事务 + 行锁（`lockLiveGame` 的 `select ... for update`）串行化；跨资源竞争必要时使用 `pg_advisory_xact_lock`。
- 多人给分是原子转账，桌内净分之和恒为 0；分数变动必须在同一事务内更新成员总分并写入流水。
- 幂等必须基于明确的幂等键（如客户端 `opId`）或可证明安全的机制；不得让正常的连续合法操作被隐式吞掉。
- 权限必须在服务端校验：管理操作以 `desk.users.role='admin'` 为准，普通用户只能加入房间、给分和查看自己参与过的对局；普通用户退分、开桌和管理写操作一律拒绝，旁观者限制与已结束房间拒绝写入同样在服务端校验。
- 管理员唯一标识使用小程序身份的微信 `openid`（`desk.users.openid` 已有唯一约束），授权与撤销按 `openid` 定位，不使用内部成员 `id`；角色仍存于该用户记录的 `role` 字段。
- 固定 3 个计分桌（1 至 3 号桌），只有管理员能开始/结束房间；每次开始生成新场次，同一房间同时只允许一场进行中，上一场成员和分数不得带入新场次，历史场次保留并按参与者可见性过滤。房间二维码使用固定房间编号（1–3）作为 scene，不绑定单场 `deskId`；管理员可提前生成打印，成员扫码或打开分享卡片时按房间编号解析当前进行中的场次，未开局或已结束返回明确不可加入提示。微信官方小程序码接口不可用时降级为标准二维码，内容编码固定加入路径，供小程序内“扫码加入”识别；官方码可用时优先使用官方码。
- 牌桌状态机（进行中/已结束）、成员状态（在座/旁观/被踢/虚拟/台板）转换必须在服务端集中实现，前端校验只是体验优化。
- 台板等特殊成员的 ID、规则属于全局业务常量，禁止散落在各处。
- 删除记录采用按用户隐藏（`history_visibility` + 个人事件），不得影响其他用户数据。
- 时间统一使用 timestamptz（UTC）；ID 统一由 `ids.ts` 生成。

## 2.4 持久连接与 HTTP 回退规范（protocolVersion: 4）

- 公网拓扑：`https://anglaoworkshop.xyz` / `wss://anglaoworkshop.xyz/ws` 由宿主机 443 发布到 Caddy（`https://{$DOMAIN}`），Caddy 反向代理到 `api:3100`，承载 WebSocket `/ws`、HTTP `/api/v1`、`/healthz` 与 `/static/avatars/*`。`anglaoworkshop.xyz:35338` 由 `api` 公网入口直接接受原始 TCP 业务长连接，入口按首字节把 TLS（`0x16`）转发到 Caddy `caddy:443`，其余流量与空闲连接进入业务 TCP 服务；业务 TCP 监听使用 IPv6 套接字族（IPv6 双栈 `::`，可接受 IPv4-mapped 连接），内部端口为 `TCP_PORT`，公网入口端口为 `INGRESS_PORT`，`INGRESS_PORT=0` 可关闭入口。token 不得放入 URL、路径或日志（Fastify 日志必须脱敏 `Authorization`/jwttoken 请求头）。
- 协议一致：WebSocket 与 TCP 共用 `realtime/session.ts` 的帧类型、`authOk`/`ping`/`pong`/`res`/`close` 语义与 `protocolVersion: 4`；两者通过共享 Hub 按用户维度推送，允许同一用户多端/多通道短暂并存，任一连接建立或关闭都不得改变登录态、房间成员状态或触发离开房间。WebSocket 每条文本消息承载一帧 JSON（不要求 `\n`，服务端兼容换行分隔的消息），关闭前必须先下发 JSON `close` 帧再关闭 WebSocket。
- TCP 帧边界为 UTF-8 JSON 行协议：每帧一行 JSON，以 `\n` 结尾，帧内不得有未转义换行；接收端必须按字节流处理任意分片与粘包，忽略空行并兼容 `\r\n`。WebSocket 使用 `@fastify/websocket` + `ws`，`maxPayload` 设为 12 MiB；HTTP 路由 `bodyLimit` 同为 12 MiB。所有通道单帧/单请求体上限不小于 12 MiB（`MAX_FRAME_BYTES = 12 MiB`），超限断开/拒绝。所有帧必须携带 `protocolVersion: 4`，版本不匹配时先下发 `close` 帧（`code: 4402`）再关闭连接；未知帧忽略。
- 连接建立后保持常驻，不因未认证或未发送 `auth` 而关闭；客户端有 token 时发送 `{"type":"auth","protocolVersion":4,"token":"..."}`，`auth` 可在任意时刻再次发送以绑定或刷新连接身份，成功返回 `authOk`；token 无效/过期时先下发 `close` 帧（`code: 4401`）再关闭连接，并解除该连接的已认证绑定。公开方法（`/user/login`、`/user/register`、`/user/closeRecover`）可在未认证连接调用，其余方法在未认证时返回 `res` 业务码 `202` 且不关闭连接。用户认证成功时清空该用户的 HTTP 事件轮询缓冲并推进游标，使旧游标失效。
- 服务端帧固定为 `authOk`、`ping`、`pong`、`res`、`close`、`live.scores`、`live.structureChanged`、`live.gameEnded`、`live.kicked`，均携带 `protocolVersion: 4`；`authOk`/`ping`/`pong`/`res`/`close` 及业务推送带 `serverTime`。服务端每 30 秒向所有打开连接（含未认证连接）发送 `ping`，收到 `ping` 回复 `pong`；客户端按 75 秒无消息自行判定连接失效。
- `req` 帧：`id` 满足 `/^[A-Za-z0-9_-]{1,64}$/` 且同连接唯一，服务端对每个 `id` 必须且只能返回一个 `res` 帧，重复 `id` 忽略；并发请求可乱序完成；响应与推送业务语义共用 `services/*`。`/live/endGame` 的 Outbox `live.gameEnded` 帧同样使用 `protocolVersion: 4`。
- 分数变动推送绝对总分快照 + `revision` + 必要聚合字段；客户端据此幂等合并；给分类接口的响应体与推送使用同一份增量数据。
- 结构性写操作只推送刷新信号 `live.structureChanged`；`live.gameEnded` 只触发客户端历史同步，`live.kicked` 要求被踢者离开房间。
- `/user/logOff` 成功响应送达后关闭该用户全部已认证持久连接（WebSocket 与 TCP，不发 `close` 帧；HTTP 回退由响应完成回调触发同一 Hub 关闭）；其余业务失败与框架异常统一以 `res` 业务码返回，不关闭连接。
- 事件轮询缓冲由 `realtime/events.ts` 按用户维护，推送帧在发送到 Hub 的同时写入缓冲；`notify.ts` 必须同时完成两件事，不得只广播给持久连接而漏掉 HTTP 轮询。
- 连接关闭/出错必须清理 Hub 映射；服务停止时正确关闭所有连接（含未认证连接）与连接池。

## 2.5 安全与数据

- 密钥与凭据只来自环境变量/受保护的环境文件，不写入代码、不提交仓库；`.env.example` 只保留占位值。
- 微信登录必须用 `wx.login` 的 code 换取 openid，不允许生产环境接受 mock 身份。
- 头像与静态资源访问必须校验文件名、防目录穿越；上传文件按魔数识别类型并限制大小；旧头像清理失败不影响主流程。
- 错误日志不得包含 token、openid 等敏感信息；Fastify 日志必须脱敏 `Authorization` 与 jwttoken 请求头；用户输入仅做长度/空白校验，接入内容安全前不得宣称已完成内容审核。
- SQL 全部使用参数化查询；禁止拼接用户输入。
- 语音缓存：外部 TTS 只允许服务端调用，地址/版本等来自环境变量；仅合成清洗后的注册用户昵称与固定模板，不接受客户端自由文本；生产环境禁止 `TTS_MOCK`；日志不得输出昵称；改名时删除旧文件与记录后再生成新片段；缓存目录只位于 `STATIC_DIR/voice`，不通过公开静态路由暴露。
- 新增/修改接口必须同步更新本仓库 `README.md`、`RELEASE.md` 与冒烟脚本；接口定义变化还须在本仓库文档写明前端需要同步的内容，并由前端仓库自己的会话更新 `msch_frontend` 的 `docs/backend-api.md`。本仓库会话不得越界修改前端仓库。

## 2.6 后端质量门禁

```bash
npm run typecheck
npm run build
npm test          # 需要 PostgreSQL 17 测试库
npm run smoke     # 需要可用的测试环境与 WX_MOCK 配置
```

- 涉及计分、权限、状态机、幂等、并发安全的改动必须补充或更新端到端冒烟用例。
- 不得通过关闭校验、跳过鉴权、放宽事务隔离来绕过问题。
- 不得提交 `dist/`、`node_modules/`、`.env`、密钥文件或日志。

---

# 通用约定

- Git 仓库：`msch_backend` 为独立后端仓库，`main` 为稳定分支；前端位于独立仓库 `msch_frontend`。功能分支开发后合并，本仓库不保留合并前旧仓库的 Git 历史。
- 提交信息使用 Conventional Commits：`feat(scope):`、`fix(scope):`、`refactor(scope):`、`chore(scope):`、`docs(scope):`；中文描述可以，scope 用英文小写。
- 一次提交只做一件事，每阶段可独立回退；不得提交密钥、个人数据、日志、`dist/`、`node_modules/`。
- 不得 force push 或重写已推送历史；不修改 `.gitattributes` 已声明的二进制类型策略。
- 任何功能改动完成后，必须通过本节质量门禁，并在交付说明中如实写明已验证与未验证的内容。
- 服务器后端维护手册：`SERVER.md` 是部署、日常更新、数据库备份与恢复、凭据轮换和故障排查的统一入口；`compose.yaml`、`Caddyfile`、`Dockerfile*`、`.env.example` 变更时必须同步修订 `SERVER.md`。
- 接口文档：本仓库 `README.md` 维护后端接口契约实现细节；需要前端消费的接口、字段、错误码、WebSocket/TCP 帧或 HTTP 回退/事件轮询变更时，在该文件和 `RELEASE.md` 标明前端需同步的内容与是否必须同步发布；前端仓库的 `docs/backend-api.md` 由前端仓库独立会话更新，本仓库会话不得直接修改。
- 发布约定：每次后端相关更新完成并通过质量门禁后，把本次相关的代码、迁移、测试和文档提交到本地 Git，**不执行 `git push`**；只提交本次相关改动，不混入工作区中原有的无关修改。提交后更新 `RELEASE.md`，记录发布代码提交、迁移文件及数据影响、前端是否需同步发布、推送与服务器更新命令、初始化或验证步骤，并提交该文档。推送和服务器执行由维护者手动完成。
