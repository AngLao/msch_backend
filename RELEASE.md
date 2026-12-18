# 服务器后端更新记录

本仓库为独立后端仓库 `msch_backend`；服务器部署、更新、备份与恢复、凭据轮换和故障排查以 [SERVER.md](SERVER.md) 为准。拆分前合并仓库时期的历史发布记录见 [docs/legacy-release-notes.md](docs/legacy-release-notes.md)。

## 2026-12-18 用户身份统一为 openid、资料目录接口与邀请二维码落地页

本次发布提交：
- 代码、迁移、测试与文档：`253283b`（`feat(user): 用户身份统一为 openid 并新增资料目录接口`）。
- 邀请二维码落地页：`99db732`（`fix(live): 邀请二维码落地页改为首页`）。
- 发布记录：本次发布记录提交（`docs(release): 记录 openid 身份迁移与资料目录接口`）。

### 内容与数据影响

- 用户身份统一为微信 openid（`/^[A-Za-z0-9_-]{1,64}$/`）：`/user/login` 返回 `{ jwttoken, openid }`（不再返回 `memberId`）；JWT 以 openid 为 subject 并携带 openid 声明，旧版以内部成员 id 签发的 token 按登录失效处理（持久连接 `close` 帧 `4401`、HTTP 业务码 `202`），由前端静默重登；`/user/getUserInfo` 返回 `UserInfo`（`openid`、`nickname`、`avatarUrl`、`profileUpdatedAt`、`province`、`city`、`role`、`isDisableRecover`，不再返回 `_id`）；`/user/register` 与 `/user/updateUserInfo` 改为返回 `UserProfile`；新增 `/user/getProfiles`（登录，请求 `{ openids }` 1–100 个合法 openid，去重后返回 `{ profiles: UserProfile[] }`，省略不存在用户且不返回角色/地区等私有字段）。
- 资料更新时间：`desk.users` 新增 `profile_updated_at`（`profileUpdatedAt`，ISO 8601 UTC）；注册、昵称/头像实际变更（含 `/user/uploadAvatar` 头像变化与管理台修改昵称）推进该时间，仅改省份/城市或提交相同昵称/头像不推进；`avatarUrl` 仍按字符串原样保存与返回（含 `?v=<时间戳>`）。
- 实时、历史、语音、管理员与 Outbox 中的用户标识字段（`userId`、`senderId`、`receiverId`、`masterId`、`AdminHistoryUser.id`、查询参数 `userId` 等）取值统一为 openid；数据库对应列存储 openid，`/admin/history/users` 键集分页游标改为 `(create_time, openid)`，管理台连接日志/在线用户指标与语音缓存检查也按 openid 关联用户。
- `/user/logOff` 注销时把 openid 改写为合法标识 `deleted_<内部 id>`（不再使用不符合 openid 格式的 `deleted:<id>`），已注销用户在历史快照中的原 openid 保留、资料目录不再返回。
- 迁移 `010_openid_identity.sql`：新增 `desk.users.profile_updated_at`；规范化旧已注销用户 openid；把实时/历史/语音/管理员/Outbox 各表用户标识列从内部成员 id 改写为 openid 并扩展到 `varchar(64)`。迁移执行器在同一事务内执行后置步骤（`scripts/openid-migration.ts`）：重算全部历史快照 `content_hash`、同步 `history_feed_events.payload.contentHash`、把 `desk.user_voice_clips` 的语音缓存文件从内部 id 重命名为 openid 并更新 `path`。历史不可变触发器在迁移事务中临时关闭后恢复。数据库与 `static` 卷均需在迁移前备份；必须通过 `npm run migrate` / `npm run migrate:prod` 执行，不能只手工运行 SQL 文件。
- `/live/getInviteCode` 的官方小程序码 `page` 与降级标准二维码内容由 `pages/multi-person/join/join?scene=<roomNo>` 改为 `pages/home/index?scene=<roomNo>`；`scene` 仍为 1–3，`/live/join` 接口与业务码不变。
- 首帧/协议/HTTP 回退、`protocolVersion: 4`、`/api/v1/events/poll` 与其余业务字段、幂等与事务语义不变；`WX_MOCK=1` 测试身份的 openid 改为按 code 规范化得到的合法 openid 格式标识。
- 前端同步：破坏性变更，必须同步发布。服务器先用新镜像完成迁移 010（先备份数据库与 `static` 卷）并上线后端，再发布已切换 openid、资料目录与新版二维码落地页的小程序；旧版小程序与旧 token 不兼容。前端需改为读取 `/user/login.openid`、`/user/getUserInfo.openid` 与 `profileUpdatedAt`、调用 `/user/getProfiles` 获取最新昵称头像，并以 openid 作为本地缓存与历史归属主键。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：更新前先确认数据库备份与 static 卷备份可用
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build api
# 仅当已启用管理台 profile 时重建并更新管理进程与采集器：
# docker compose --profile admin build
# docker compose --profile admin up -d
# 先迁移（010 会改写用户标识、重算历史哈希并重命名语音缓存文件），失败时不要启动新代码
docker compose run --rm --no-deps api npm run migrate:prod
docker compose up -d
docker compose ps
docker compose logs --tail=100 api
curl -fsS https://anglaoworkshop.xyz/healthz
```

迁移完成后在服务器确认：`SELECT count(*) FROM desk.users WHERE openid !~ '^[A-Za-z0-9_-]{1,64}$'` 为 `0`；登录接口返回 `openid`；`/user/getProfiles` 返回公开资料；历史详情 `contentHash` 前端校验通过；语音缓存无大范围 `pathInvalid`/`missing`。本次未修改 `Caddyfile`、`compose.yaml`、`Dockerfile*`，Caddy 与数据库配置无需变更；管理台静态页面未变，但管理台按 openid 解析昵称/语音缓存的改动需要重建并更新 `admin` 进程（启用 profile 时）。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test        # 需要独立 PostgreSQL 17 测试库
npm run smoke   # 需要独立测试环境与 WX_MOCK 配置
```

- 已验证（开发机，Node `v24.22.3` 与仓库依赖）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 通过；不依赖数据库的 49 项测试中 46 项通过、3 项因 Windows 无 Unix Socket 跳过，包含 `test/qr.test.ts` 对 `pages/home/index?scene=<roomNo>` 的断言与 `test/multiprotocol.test.ts`、`test/tcp-protocol.test.ts` 的 v4/HTTP 回退/事件轮询回归。
- 未验证（开发机没有 PostgreSQL 17 测试库、Docker/Caddy 与真实小程序）：`test/integration.test.ts`（已纳入迁移 010 并新增 openid 登录/资料/getProfiles、资料更新时间与实时/历史/管理员标识使用 openid 的集成用例）、`npm run migrate:prod` 在已有数据上的 010 数据改写与历史哈希重算、`npm run smoke`、真实微信登录与旧 token 失效、二维码扫码落地 `pages/home/index`，均需在独立测试环境或服务器更新后验证；发布前务必确认备份可用。

## 2026-12-18 适配三通道（WebSocket / TCP / HTTP 回退）与事件轮询

本次发布提交：
- 代码、测试与文档：`4fde5a9`（`feat(realtime): 适配前端三通道与 HTTP 事件轮询`）。
- 发布记录：本次发布记录提交（`docs(release): 记录三通道与 HTTP 事件轮询适配`）。

### 内容与数据影响

- 持久连接恢复 WebSocket 路由 `wss://anglaoworkshop.xyz/ws`（`@fastify/websocket` + `ws`，`protocolVersion: 4`），与 TCP `anglaoworkshop.xyz:35338` 共用 `src/realtime/session.ts` 的 `auth`/`authOk`/`ping`/`pong`/`req`/`res`/`close` 帧语义、Hub 按用户推送与业务服务；WebSocket 每条文本消息为一帧 JSON，支持换行兼容，单帧 `maxPayload` 12 MiB；协议/鉴权失败先下发 JSON `close` 帧（`4402`/`4401`）再关闭连接。TCP 仍为 UTF-8 JSON 行协议，IPv6 双栈监听不变。
- 新增 HTTP 业务回退 `POST /api/v1<path>`（复用 `dispatchRpc` 业务方法、业务码与二进制 `encoding: 'base64'` 信封，HTTP 一律返回 200 业务信封；`Authorization: Bearer <jwttoken>` 认证，公开方法无需认证；bodyLimit 12 MiB；非 2xx/解析失败由客户端按传输失败处理）。新增事件轮询 `POST /api/v1/events/poll`（需认证，`{cursor}` → `{cursor, frames, reset}`）：首次空游标返回当前游标、不回放历史；推送帧在发送 Hub 的同时按用户写入内存缓冲（每用户最多 500 帧，最多 10 位十进制游标），游标失效、缓冲溢出或用户重新认证（WebSocket/TCP `authOk`）时返回 `reset: true` 与可用游标。`/user/logOff` 成功响应后通过共享 Hub 关闭该用户全部已认证 WebSocket/TCP 连接，HTTP 回退在响应完成后触发同一关闭逻辑。
- 同一用户可在 WebSocket/TCP/HTTP 通道与切换探测期间短暂并存，连接建立/关闭不改变登录态、房间成员状态或触发离开房间；写操作仍共享原有事务与 `opId` 幂等。`/live/getMyRooms` 等既有业务接口字段与业务码不变。
- 头像缓存刷新：`/user/updateUserInfo` 继续原样保存并返回带 `?v=<时间戳>` 的 `avatarUrl`，头像地址校验与旧头像清理均忽略查询参数，静态头像路由继续忽略查询参数；`/user/getUserInfo` 原样返回保存值。
- 部署：`Caddyfile` 站点改为 `https://{$DOMAIN}`（容器内 443），`compose.yaml` 将 `caddy` 发布 `443:443`、`INGRESS_TLS_TARGET=caddy:443`、`PUBLIC_BASE_URL` 默认改为 `https://anglaoworkshop.xyz`；`api` 继续发布 `35338:35338` 承载原始 TCP，同端口 TLS 仍转发到 `caddy:443` 以兼容带端口 HTTPS。`.env.example` 同步更新；安全组/系统防火墙需放行 TCP 443 与 35338，`.env` 中 `PUBLIC_BASE_URL` 改为 `https://anglaoworkshop.xyz`。
- 管理台观测：连接日志合并记录 TCP/WebSocket 连接、认证、请求与协议异常（HTTP 回退业务请求以连接 ID `0` 记录，高频事件轮询不逐条记录），IP 优先取受信 Caddy 的 `X-Forwarded-For`；API 指标合并统计 TCP/WebSocket 在线用户与流量；Fastify 日志脱敏 `Authorization` 请求头。不记录 token/openid/原始报文。
- 数据库：无新增迁移，无表结构或业务数据变更；事件轮询缓冲与连接日志均在 API 进程内存中，进程重启后清空。
- 前端同步：前端更新已按 `wss://anglaoworkshop.xyz/ws` → `anglaoworkshop.xyz:35338`（IPv6）→ `https://anglaoworkshop.xyz/api/v1` 自动切换并调用 `/api/v1/events/poll`；微信公众平台需配置 socket 合法域名 `wss://anglaoworkshop.xyz`、request 合法域名 `https://anglaoworkshop.xyz`、TCP 合法域名 `anglaoworkshop.xyz`（不填端口）。后端先上线后再发布新版小程序；旧版仅用 TCP v4 的前端继续可用。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：更新前先确认数据库备份可用，并放行 TCP 443 与 35338
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
chmod 600 .env
# 编辑 .env：PUBLIC_BASE_URL=https://anglaoworkshop.xyz（不要保留 :35338 后缀）
docker compose build api
docker compose up -d
docker compose ps
docker compose logs --tail=100 api caddy
curl -fsS https://anglaoworkshop.xyz/healthz
curl -fsS https://anglaoworkshop.xyz:35338/healthz
ss -ltn | grep -E ':(443|35338)\b'
```

未启用管理台 profile 时可跳过管理台相关命令；本次未修改 `admin/` 静态文件与管理进程，无需重建管理台镜像。Caddy 容器因发布端口与站点地址变化需要随 `docker compose up -d` 重建；`Dockerfile.caddy` 未变，无需重新构建 Caddy 镜像。API 重启会使既有连接按客户端重连机制恢复；连接日志与事件轮询缓冲从零开始属于预期行为。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test        # 需要独立 PostgreSQL 17 测试库
npm run smoke   # 需要独立测试环境与 WX_MOCK 配置
```

- 已验证（开发机，Node `v26` 运行时）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 通过；不依赖数据库的 49 项测试中 46 项通过、3 项因 Windows 无 Unix Socket 跳过，新增 `test/multiprotocol.test.ts` 覆盖 WebSocket v4 帧/常驻未认证连接/ping-pong/业务码/`close` 帧 `4401`/`4402`/重复 `id`、HTTP 回退信封与 Bearer 鉴权/未知路径/参数错误/事件轮询首次空游标/增量帧/无效游标 reset/重新认证 reset/缓冲溢出、头像 URL 查询参数校验；同时复核既有 TCP v4、行分帧、公网入口、领域与连接日志测试通过。
- 未验证（开发机没有 PostgreSQL 17 测试库、Docker/Caddy 运行环境与真实小程序）：`test/integration.test.ts` 的数据库集成用例、`npm run smoke`（含新增 WebSocket/HTTP/事件轮询与头像 URL 断言）、真实 443 端口证书/WSS/HTTP 回退与微信公众平台域名校验、管理台合并指标在浏览器中的展示，均需在独立测试环境或服务器更新后验证。

## 2026-12-18 连接日志记录客户端 IP 与全部业务请求

本次发布提交：
- 代码、测试与文档：`88f5a77`（`feat(admin): 连接日志记录客户端 IP 与全部业务请求`）。

### 内容与数据影响

- 连接日志新增客户端 IP 字段：公网入口把原始 TCP 连接直接交给同进程业务 TCP 服务，保留真实客户端地址（不再因入口回环转发显示为 `127.0.0.1/::1` 或依赖代理头）；IPv4-mapped 地址统一规范化为 IPv4，不记录端口。`TCP_PORT=3101` 仍单独监听供本机直连与冒烟。
- 请求日志补全：每个已完成的业务 RPC（`req`/`res`）都会记录一条 `request` 事件，包含操作路径（如 `/live/giveScore`）、成功/被拒结果、响应码、用户 ID 与消息；成功响应记为 `success`/`200`，失败保持各业务错误码。连接建立/断开、认证、`/user/logOff` 与协议异常等原有事件也统一附带客户端 IP。
- 管理台「连接日志」新增「IP」列、「操作路径」列，关键字筛选支持 IP；日志仍只保存在 API 进程内存（最近 500 条），API 重启清空。不记录 token、openid、请求体或原始报文，IP 不写入数据库，也不落盘。
- 数据库：无新增迁移，无表结构或业务数据变更。
- 前端：无需同步发布，小程序 TCP v4 契约、业务接口字段与推送未变化。部署时需重建 API 与管理台镜像，使入口握手、日志采集与管理台页面同步生效。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：更新代码并重建 API 与管理台镜像
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build api
docker compose --profile admin build
docker compose up -d api
docker compose --profile admin up -d admin
docker compose ps
```

未启用管理台 profile 时可跳过 `--profile admin` 相关命令；Caddy 与数据库配置未变，无需重建或迁移。API 重启后连接日志从零开始属于预期行为。

### 验证步骤与本次结果

- 已验证（开发机，Node `v24.22.3`）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 通过；`node --check admin/admin.js` 通过；不依赖数据库的测试 46 项中 43 项通过、3 项跳过（Windows 上的 Unix Socket 用例），覆盖连接日志 IP 规范化与校验、全部连接/请求事件附带 IP、公网入口直接交接与真实 IP 保留（IPv4 映射地址）、管理台日志归一化含 IP 等新增用例。
- 未验证（开发机没有 PostgreSQL 17 测试库、Docker/管理台运行环境和浏览器自动化）：`npm test` 中需要数据库的集成用例（含新增的成功请求日志断言）、`npm run smoke`（含管理台日志断言）、真实 Compose 重建后公网入口客户端 IP 记录以及管理台 IP 列/操作路径列的浏览器展示，需在测试环境或服务器更新后确认。

## 2026-12-18 Live 新增 getMyRooms 多房间快照接口

本次发布提交：
- 代码、测试与文档：`81d966c`（`feat(live): 新增 getMyRooms 返回全部进行中房间快照`）。
- 发布记录：本次发布记录提交（`docs(release): 记录 Live getMyRooms 接口`）。

### 内容与数据影响

- 新增 TCP v4 RPC 方法 `/live/getMyRooms`（需登录，`req.data: {}`，`res.data: { rooms: LiveSnapshot[] }`）：返回当前用户已加入的全部进行中对局（`status: 1`，含在座与旁观成员，排除被踢/已退出/已结束），按 `roomNo` 升序；全部 `LiveSnapshot` 在同一 `REPEATABLE READ READ ONLY` 事务内构建，实现位于 `src/services/live-query.ts`。
- 保留 `/live/getCurrent` 兼容旧前端；新前端改用 `/live/getMyRooms` 获取多房间快照。
- 数据库：无新增迁移，无表结构或业务数据变更。
- 前端需同步发布：新前端首页与后台语音/实时同步改用 `/live/getMyRooms`；旧后端调用该路径会返回 `201`「接口不存在」，需先上线本后端版本再发布小程序。旧前端继续调用 `/live/getCurrent` 仍可用。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：更新代码并重建 API 镜像
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build api
docker compose up -d api
docker compose ps
curl -fsS https://anglaoworkshop.xyz:35338/healthz
```

本次无数据库迁移，无需重建管理台镜像；API 重启后既有连接会按客户端重连机制恢复。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test
npm run smoke   # 独立测试库与环境
```

- 已验证（开发机，Node `v26.15.0`）：`npm run typecheck` 与 `npm run build` 通过；`npm test` 中不依赖 PostgreSQL 的用例通过（共 `61` 项：`40` 项通过、`3` 项因 Windows Unix Socket 跳过）。
- 未验证（开发机没有 PostgreSQL 17 测试库与运行中的 API 服务）：`test/integration.test.ts` 的 `18` 项均因 `127.0.0.1:55432` `ECONNREFUSED` 失败（包含新增的 `/live/getMyRooms` 服务与 TCP 断言）；`npm run smoke` 未运行。需在独立测试库/测试环境执行 `npm test` 与 `npm run smoke` 验证新接口全链路后再推送发布。

## 2026-12-18 管理台新增连接操作与被拒日志

本次发布提交：
- 代码、测试与文档：`c5504e3`（`feat(admin): 管理台新增连接操作与被拒日志`）。
- 发布记录：本次发布记录提交（`docs(release): 记录管理台连接与被拒日志`）。

### 内容与数据影响

- API 进程新增连接日志环形缓冲（`src/realtime/connection-log.ts`，默认保留最近 500 条）：记录业务 TCP 的建立/断开、身份认证成功、缺少/无效 token 被拒（`4401`）、协议版本不匹配被拒（`4402`）、单帧超限断开、`/user/logOff` 成功退出登录，以及所有非 `200` 的 RPC 被拒响应（路径、`userId`、响应码与消息，覆盖 `201/202/203/205/206`）。日志只保存在 API 进程内存中，API 进程或容器重启后清空；不记录 token、openid、IP 或原始报文，路径与消息清理控制字符并截断，事件与请求内容不落库。
- 只读指标 Unix Socket 新增 `GET /logs?limit=1..500`（默认 `200`）返回连接日志快照；管理台新增需登录的 `GET /admin/api/connection-logs?limit=...`，经该 Socket 读取日志并按用户 ID 从 `desk.users` 解析昵称（解析失败不影响日志展示）。管理台新增「连接日志」页签，展示时间、类别、事件、结果、用户、路径、错误码与详情，支持按类别、结果和关键字筛选，页签可见时每 5 秒自动刷新。
- 数据库：无新增迁移，无表结构或业务数据变更；管理进程只新增只读昵称查询。
- 前端：无同步发布要求，小程序 TCP v4 契约、业务接口字段与推送均未变化。部署时需重建 API 与管理台镜像，使日志采集、`/logs` Socket 端点和管理台静态页面同步生效；仅重建 API 不会让旧管理台出现新页签。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：更新代码并重建 API 与管理台镜像
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build api
docker compose --profile admin build
docker compose up -d api
docker compose --profile admin up -d admin
docker compose ps
```

未启用管理台 profile 时可跳过 `--profile admin` 相关命令；数据库无需执行迁移。API 重启后连接日志从零开始属于预期行为，管理台「连接日志」页可查看之后的连接、退出与被拒记录。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test
npm run smoke   # 独立测试库与环境
```

- 已验证（开发机，随环境提供的 Node `v24.22.3`）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 通过；`node --check admin/admin.js` 通过；管理台脚本引用的 DOM ID 与 `admin/index.html` 全部匹配（47 个）。不依赖数据库的测试共 `42` 项，`39` 项通过、`3` 项因 Windows 跳过（Unix Socket 回环与依赖 API Socket 的管理台用例），包含新增的连接日志环形缓冲单测、TCP 协议连接/认证/被拒/断开且不泄露 token 的日志用例，以及管理台连接日志归一化、接口未登录拒绝与 Socket 不可用降级用例。
- 未验证（开发机没有 PostgreSQL 17 测试库、Docker/Compose、管理台运行环境与浏览器自动化）：`test/integration.test.ts`（含新增的注销后连接日志断言）与 `npm run smoke` 未运行（`127.0.0.1:55432` 无 PostgreSQL）；真实 Unix Socket 下 `/logs` 读取与昵称解析用例在 Windows 跳过，需在 Linux 测试环境或服务器执行；管理台「连接日志」页在真实浏览器中的筛选、自动刷新与 Compose 重建后的展示需在更新后打开管理台确认。

## 2026-12-18 清理历史旧表并增加数据库自动备份

本次发布提交：
- 迁移、部署、测试与文档：`4293fd8`（`feat(db): 清理历史旧表并增加数据库自动备份`）。
- 发布记录：`2df850c`（`docs(release): 记录旧表清理与数据库自动备份`）。

### 内容与数据影响

- **删除历史旧表（不可逆）**：新增迁移 `009_drop_legacy_tables.sql`，按依赖顺序删除 `desk.hidden_desks`、`desk.score_records`、`desk.desk_members`、`desk.desks`。当前 Live/History/Outbox 等业务表与数据不受影响；旧表不再用于核对或回退，执行迁移前必须先完成数据库备份。
- 移除仅用于旧数据导入的历史代码与脚本：`src/services/legacy-migration.ts`、`scripts/migrate-data-preflight.ts`、`scripts/migrate-data-import.ts`、`scripts/migrate-data-verify.ts`，并从 `package.json` 删除全部 `migrate:data:*` 命令；`README.md`、`SERVER.md`、`AGENTS.md` 同步移除旧数据导入说明。
- 规范数据库命名：生产库固定 `moshang`、生产角色 `moshang`，测试库使用独立 `moshang_test`（`TEST_DATABASE_URL`），禁止测试指向生产；对象统一位于 `desk` schema，表名小写 snake_case 并按领域前缀命名，索引使用 `idx_<表名>_<用途>`、唯一索引使用 `uq_<表名>_<用途>`，迁移按 `migrations/00N_snake_case.sql` 顺序编号且已应用迁移不可修改；备份文件固定 `moshang-YYYYMMDDTHHMMSSZ.dump`（UTC）。
- 自动备份：`compose.yaml` 新增 `backup` 服务（`postgres:17-alpine`）与命名卷 `backups`。服务在 `db` 健康后立即备份一次，之后每 12 小时（`BACKUP_INTERVAL_SECONDS=43200`）执行 `pg_dump -Fc`，经 `pg_restore --list` 校验后写入 `/backups`；只保留最近 3 份（`BACKUP_KEEP=3`），失败时清理临时文件并保留已有备份。备份脚本为 `scripts/backup-db.sh`，支持 `--once` 手动补做一次。`backups` 卷与数据库同机同盘，异地复制与恢复演练仍需运维执行，详见 `SERVER.md` 第 5 节。
- 数据库迁移变更：新增 `009_drop_legacy_tables.sql`，会删除旧表及其数据，不可逆；发布前先备份，迁移失败时不要启动不兼容版本，必要时按 `SERVER.md` 第 5 节恢复备份。
- 前端无需同步发布：TCP v4 契约、接口字段、业务错误码与实时推送均无变更。

### 更新到 `2df850c` 的服务器指引（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器（/home/anglao/msch_backend）：确认目录、提交与 .env，再备份数据库
cd /home/anglao/msch_backend
git status --short
git log --oneline -3
test -f .env && echo ".env exists"
git pull --ff-only origin main
# 2df850c 是本次目标发布提交，应包含 4293fd8 的代码、迁移与 compose 变更
git merge-base --is-ancestor 2df850c HEAD && echo "已包含 2df850c"

install -d -m 700 /home/anglao/msch-backups
backup="/home/anglao/msch-backups/moshang-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T db pg_dump -U moshang -d moshang -Fc > "$backup"
docker compose exec -T db pg_restore --list < "$backup" > /dev/null
ls -lh "$backup"

# 重建 API 镜像并执行迁移 009（删除历史旧表，不可逆）
docker compose build api
docker compose run --rm --no-deps api npm run migrate:prod
# 启动/重建全部服务，包含新增的 backup 服务与 backups 卷
docker compose up -d
docker compose ps
docker compose logs --tail=100 api
docker compose logs --tail=100 backup

docker compose exec backup ls -lh /backups
docker compose exec -T db psql -U moshang -d moshang -v ON_ERROR_STOP=1 -c \
  "SELECT to_regclass('desk.desks') AS desks, to_regclass('desk.desk_members') AS desk_members, to_regclass('desk.score_records') AS score_records, to_regclass('desk.hidden_desks') AS hidden_desks;"
curl -fsS https://anglaoworkshop.xyz:35338/healthz
```

- 若当前服务器未运行 `db`，先执行 `docker compose up -d db` 等其健康后再备份；首次执行 `docker compose up -d` 后 `backup` 会生成第一份自动备份。
- `2df850c` 只修改发布文档，实际代码、迁移与 Compose 变更来自其父提交 `4293fd8`；服务器拉取到 `2df850c` 即可同时获得两者。若服务器尚未运行 `backup` 服务，执行 `docker compose up -d` 会按新 `compose.yaml` 创建它。
- `migrate:prod` 已应用过 `009` 后再次执行会跳过；不要手工修改 `desk.schema_migrations` 或删除旧表迁移记录。
- 需要立即验证自动备份可执行 `docker compose exec backup /bin/sh /usr/local/bin/backup-db.sh --once`，再查看 `docker compose logs --tail=50 backup` 与 `/backups` 列表；保留策略按文件名时间倒序最多 3 份。
- 回退边界：`009` 删除的旧表不可恢复；如需回退到迁移前状态，按 `SERVER.md` 第 5.3 节使用发布前备份恢复，恢复后将被覆盖迁移后的数据。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test
npm run smoke   # 独立测试库与环境
```

- 已验证（开发机，Node `v24.22.3`）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 通过；数据库无关单测通过（`34` 项中 `32` 项通过、`2` 项平台相关 Unix Socket 用例跳过）；新增集成测试断言 `009` 后四个旧表均不存在且当前业务表保留（代码与类型检查通过）。
- 未验证（开发机没有 PostgreSQL 17 测试库、Docker/Compose、真实服务器环境）：`npm test` 的数据库集成用例因 `127.0.0.1:55432` 无 PostgreSQL 连接失败；`npm run smoke` 未运行；`009` 迁移在真实 PostgreSQL 17 上的执行与旧表清理结果、`compose.yaml` 的 `backup` 服务启动/12 小时循环/首次备份/校验/保留 3 份与恢复流程均未实际执行，必须在服务器或独立测试环境按上述命令验证。

## 2026-12-18 管理台展示当前连接用户与业务流量

本次发布提交：
- 代码、测试与文档：`bb4523d`（`feat(admin): 展示当前连接用户与业务 TCP 流量`）。

### 内容与数据影响

- 管理台运行总览新增「当前连接用户与业务流量」卡片：展示当前在线用户（昵称、用户 ID、连接数、最早连接时间）、当前业务 TCP 连接收发字节与合计、当前 API 进程累计传输总量、已认证/未认证连接数；随总览每 5 秒刷新。
- 统计口径：业务 TCP 长连接的应用层收发字节（`auth`/`req`/`res`/`ping`/`pong` 等协议与心跳帧计入），不含公网入口分流、HTTPS 静态资源、PostgreSQL 或管理台流量。累计值从 API 进程本次启动开始，API 容器重建或进程重启后归零。在线用户表只列已认证连接，未认证连接只计入连接数。
- 指标链路：API 在现有 `monitor` 卷只读 Unix Socket 快照中新增在线用户与会话流量字段，不返回 token、openid、原始报文或 IP；管理进程按用户 ID 查询 `desk.users` 解析昵称，昵称查询失败时仍显示用户 ID 与流量。`GET /admin/api/metrics` 的 `api` 新增 `tcpAuthenticatedSockets`、`tcpAnonymousSockets`、`tcpTraffic`（`current`/`total` 的 `rxBytes`/`txBytes`/`totalBytes`）与 `onlineUsers`（`userId`/`nickname`/`connections`/`connectedAt`/`rxBytes`/`txBytes`/`totalBytes`），原有字段保留。
- 数据库：无新增迁移，无表结构或业务数据变更；管理进程只新增只读昵称查询。
- 前端：无需同步发布，小程序 TCP v4 契约未变化。部署时需重建 API 与管理台镜像，使指标快照与静态页面同步生效。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：更新代码并重建 API 与管理台镜像
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build api
docker compose --profile admin build
docker compose up -d api
docker compose --profile admin up -d admin
docker compose ps
```

未启用管理台 profile 时可跳过 `--profile admin` 相关命令；Caddy 与数据库配置未变，无需重建。更新 API 后累计传输量从零开始属于预期行为。

### 验证步骤与本次结果

- 已验证（开发机，Node `v24.22.3`）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 通过；`node --check admin/admin.js` 通过；不依赖数据库的测试 38 项中 36 项通过、2 项跳过（Windows 上的 Unix Socket 用例，含新增的指标 Socket 与昵称解析用例）；覆盖新增的 `test/tcp-protocol.test.ts` 在线用户/当前流量/累计流量用例与 `test/admin-security.test.ts` 指标归一化用例，并验证新建管理台页面元素与脚本绑定。
- 未验证（开发机没有 PostgreSQL 测试库、Docker/管理台测试环境和浏览器自动化）：完整 `npm test` 数据库集成用例、`npm run smoke` 中管理台指标断言、真实浏览器渲染与 Compose 重建后的管理台页面，需在测试环境或服务器更新后打开管理台确认。

## 2026-12-18 TCP v4 长连接协议迁移

本次发布提交：
- 代码、测试与文档：`bd3af1c`（`refactor(realtime): 业务长连接迁移到 TCP v4 行协议`）。

### 内容与数据影响

- **破坏性契约升级**：移除 WebSocket `/ws`（`protocolVersion: 3`）与 `@fastify/websocket` / `ws` 依赖；全部业务方法改为经唯一 TCP 长连接（生产 `anglaoworkshop.xyz:35338`）的 UTF-8 JSON 行协议调用，`protocolVersion: 4`，每帧一行 JSON 以 `\n` 结尾，支持任意分片/粘包、忽略空行、兼容 `\r\n`，单帧上限 12 MiB。
- 帧语义：新增服务端 `close` 帧承载 `4401`（token 无效/过期）与 `4402`（协议版本不匹配），二者均先发 `close` 帧再关闭 TCP；未认证连接保持常驻，公开方法仍为 `/user/login`、`/user/register`、`/user/closeRecover`，受保护方法未认证返回 `code: 202` 且不关闭连接；`auth` 可重复发送刷新绑定；服务端每 30 秒向所有连接（含未认证）发送 `ping`，收到 `ping` 回复 `pong`；`/user/logOff` 成功响应送达后关闭该用户已认证连接，客户端以未认证连接重连常驻。
- 推送与 Outbox：`live.scores`、`live.structureChanged`、`live.gameEnded`、`live.kicked` 与 `/live/endGame` 写入的 Outbox 帧统一使用 `protocolVersion: 4` 和 `serverTime`；业务码、字段、历史与权限语义不变。
- **IPv6 套接字族**：API 的 HTTP、公网入口、业务 TCP 监听均绑定 IPv6 双栈 `::`（`ipv6Only: false`，可接受 IPv4-mapped 连接）；容器内 HTTP `PORT=3100`、业务 TCP `TCP_PORT=3101`、公网入口 `INGRESS_PORT=35338`，入口到本机业务 TCP 使用 `::1`。
- 部署分流：公网 `35338` 发布从 `caddy` 移到 `api`；API 入口按连接首字节分流，TLS（`0x16`）转发到 `caddy:3443`，其余与空闲连接进入业务 TCP `3101`。Caddy 改为仅在 Docker 内网监听 `{$DOMAIN}:3443` 并反代到 `api:3100`，继续承载 `https://anglaoworkshop.xyz:35338/healthz` 与 `/static/avatars/*`；`PUBLIC_BASE_URL` 保持 `https://anglaoworkshop.xyz:35338`。
- 配置与文档：`.env.example` 新增 `TCP_PORT`、`INGRESS_PORT`、`INGRESS_TLS_TARGET`；同步更新 `compose.yaml`、`Caddyfile`、`Dockerfile`、`AGENTS.md`、`README.md`、`SERVER.md`、冒烟脚本与协议/入口测试。管理台连接指标字段由 `wsSockets`/`wsUsers` 改为 `tcpSockets`/`tcpUsers`。
- 数据库：无新增迁移，无表结构或业务数据变更；旧 Outbox 行由 Worker 按当前协议版本 `4` 发送，无需数据回填。角色、计分、历史、语音缓存逻辑保持原语义。
- **前端必须同步发布**：`msch_frontend` 需使用 `protocolVersion: 4` 与 TCP 行协议 `req`/`res` 帧，前端 `config/env.ts` 使用 `TCP_HOST=anglaoworkshop.xyz`、`TCP_PORT=35338`，微信公众平台服务器域名配置 `anglaoworkshop.xyz`（不填端口）；旧 WebSocket `/ws`、v3 帧与 HTTP `/api/v1` 均不可用，前后端必须在同一窗口切换。前端仓库文档与代码由前端会话更新，本次未修改前端仓库。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：先按 SERVER.md 第 5 节备份数据库；确认宿主机与 Docker 容器启用 IPv6 套接字
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build api
docker compose up -d
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
docker compose ps
docker compose logs --tail=100 api
docker compose logs --tail=100 caddy

# 验证公网 35338 由 api 发布、healthz 正常、IPv6 监听存在
ss -ltn | grep ':35338'
curl -fsS https://anglaoworkshop.xyz:35338/healthz
```

本次无数据库迁移，可不执行 `npm run migrate:prod`；上线时必须与前端新版小程序同步生效。若旧 `caddy` 容器仍占用 35338，确认 `docker compose ps` 已把端口切到 `api`，必要时执行 `docker compose up -d --force-recreate api caddy`（不要执行 `docker compose down -v`）。

### 验证步骤与本次结果

- 已验证（开发机，Node `v24.22.3`）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 通过；不依赖数据库的 32 项测试通过 31 项、跳过 1 项（Windows 上的 Unix Socket 用例），覆盖 `test/tcp-protocol.test.ts`（IPv6 双栈监听、分片/粘包/CRLF/空行、`4401/4402` close 帧、未认证连接、业务码、重复 id、重复 auth）、`test/framing.test.ts`、`test/ingress.test.ts`（首字节 TLS/原始 TCP 分流与空闲连接）及管理台/领域单测；使用构建产物启动 `dist/src/server.js` 验证公网入口 `38138` 与业务 TCP `38101` 均返回 `pong`（数据库未连接产生的 Outbox 报错为预期环境差异）。
- 未验证（开发机没有 PostgreSQL 测试库、Docker/Caddy 与真实微信/域名环境）：完整 `npm test` 中的数据库集成用例（已同步改为 TCP v4，但未实际执行）、`npm run smoke`、Compose/Caddy 实际重建与 TLS 分流、真实小程序 TCP 长连接与 IPv6 外部访问，需按上述命令在服务器和测试环境确认。

## 2026-12-18 公网入口端口改为 35338

本次发布提交：
- 部署配置与文档：`d81372e`（`chore(deploy): 公网入口端口改为 35338`）。

### 内容与数据影响

- 公网 HTTPS/WSS 入口端口由 `8443` 改为 `35338`：`Caddyfile` 监听 `{$DOMAIN}:35338`，`compose.yaml` 仅将 `caddy` 发布为 `35338:35338`，`PUBLIC_BASE_URL` 默认值、`.env.example` 与 `SERVER.md` 同步更新。
- 内部端口保持原样：API 仍为容器内 `3100`（不发布到宿主机），管理台仍通过宿主机回环 `127.0.0.1:${ADMIN_LOCAL_PORT:-9443}` 访问。
- 无数据库迁移、无表结构或数据变更；WebSocket 帧协议本身无变化。
- **前端必须同步发布**：前端仓库 `msch_frontend` 需把 `miniprogram/config/env.ts` 的生产 `WS_URL`、`STATIC_BASE` 改为 `:35338`，并把微信公众平台的 request、socket、downloadFile 合法域名同步改为 `https://anglaoworkshop.xyz:35338`、`wss://anglaoworkshop.xyz:35338`。前后端端口不一致会导致小程序无法请求、订阅和加载头像。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：先备份数据库；更新 .env 中 PUBLIC_BASE_URL=https://anglaoworkshop.xyz:35338，
# 并在安全组与系统防火墙放行 TCP 35338
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose up -d
docker compose ps

# 验证新端口
curl -fsS https://anglaoworkshop.xyz:35338/healthz
ss -ltn | grep ':35338'

# 前端同步切换并验证可用后，再关闭旧的 8443 入站规则
```

### 验证步骤与本次结果

- 已验证（开发机）：`tsc --noEmit`、`tsc -p tsconfig.json` 通过；不依赖数据库的 31 项单元测试通过（另 1 项 Unix Socket 用例在 Windows 上跳过）；仓库中当前运维配置与文档已无 `8443` 残留（`RELEASE.md` 历史记录除外）。
- 未验证（开发机没有 PostgreSQL、Docker 与真实域名环境）：18 项数据库集成测试因 `127.0.0.1:55432` 无 PostgreSQL 而未通过；未实际重建 Caddy 容器、未验证 35338 端口证书与外部访问，需按上述命令在服务器确认。`npm run smoke` 未运行。

## 2026-12-18 管理台改为仅本机回环访问

本次发布提交：
- 管理台、部署与文档：`e852cda`（`refactor(admin): 管理台改为仅本机回环访问`）。

### 内容与数据影响

- 移除 `caddy-admin` 服务、`Caddyfile.admin` 和管理域名/管理员证书流程；`admin` 端口只发布到宿主机 `127.0.0.1:${ADMIN_LOCAL_PORT:-9443}`，不经过公网 Caddy。本机浏览器直接访问，远程通过 SSH 本地端口转发。
- `.env` 不再需要 `ADMIN_DOMAIN`、`ADMIN_BIND_IP`、`ADMIN_PUBLIC_PORT`；新增可选 `ADMIN_LOCAL_PORT`（默认 `9443`）。旧变量和旧 `caddy-admin` 容器可以清理，不影响数据库、静态资源与公网 Caddy 证书卷。
- 管理台会话 Cookie 改名为 `msch_admin_session`；由于只通过本机 HTTP 访问，不再设置 `Secure`，保留 `HttpOnly`、`SameSite=Strict`、30 分钟空闲与 8 小时绝对过期。修改请求继续校验同源 Origin（允许 HTTP）与 CSRF 令牌；管理进程默认监听地址改为回环，Compose 仅在容器内设为 `0.0.0.0` 供回环端口映射使用。
- 无新增迁移、无数据库数据变更；小程序 WebSocket v3 契约无变化，前端无需同步发布。
- 本机访问地址为 `http://127.0.0.1:9443/admin/`；远程访问示例：

  ```bash
  ssh -N -L 127.0.0.1:9443:127.0.0.1:9443 anglao@ANGLAO-desktop
  ```

  然后在本机浏览器打开同一地址。不要将管理端口改绑到 `0.0.0.0`、局域网地址或反向代理。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：合入稳定分支并推送（本次提交不自动推送）
git switch main
git merge --ff-only admin-local-only
git push origin main

# 服务器：先备份数据库；更新 .env，删除 ADMIN_DOMAIN、ADMIN_BIND_IP、ADMIN_PUBLIC_PORT，
# 需要时设置 ADMIN_LOCAL_PORT（默认 9443）
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build api

# 已启用管理台时
docker compose --profile admin build
docker compose run --rm --no-deps api npm run migrate:prod
docker compose --profile admin up -d --remove-orphans

# 在服务器本机验证；应返回 200，且端口只绑定 127.0.0.1
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9443/admin/
ss -ltn | grep ':9443'
```

- 若旧 `caddy-admin` 仍在运行，`--remove-orphans` 会按新配置移除该孤儿容器。旧的 `caddy_admin_data`、`caddy_admin_config` 卷不再使用，可在确认无其他用途后清理。
- 若服务端限制了 SSH 登录来源，SSH 端口转发仍走现有的 22 端口规则；不需要放行 9443 到局域网或公网。

### 验证步骤与本次结果

- 已验证（开发机）：`tsc --noEmit`、`tsc -p tsconfig.json` 通过；管理认证与同源/CSRF、数据库查询与审计构造、语音缓存检查的单元测试通过；测试确认管理登录在 HTTP 同源下成功且 Cookie 不含 `Secure`。Unix Socket 回环用例在 Windows 上按平台跳过。
- 未验证（开发机没有 Docker、PostgreSQL 和浏览器隧道环境）：Docker 端口只绑定回环、Compose 更新与旧 `caddy-admin` 清理、真实浏览器登录、SSH 端口转发、数据库集成测试和完整 `npm test`。发布前需在服务器按上述验证命令确认。

## 2026-12-18 Caddy 镜像 Go 模块代理

本次发布提交：
- 构建与运维文档：`6e91e58`（`fix(docker): Caddy 构建使用国内 Go 代理`）。

### 内容与数据影响

- `Dockerfile.caddy` 的 builder 阶段新增 `ENV GOPROXY=https://goproxy.cn,direct` 与 `ENV GOSUMDB=sum.golang.google.cn`，避免 `xcaddy build` 在国内服务器下载 Go 模块与校验和失败；`SERVER.md` 同步说明。
- 无迁移、无数据库结构或业务数据变更，无接口或 WebSocket 帧变化；前端无需同步发布。`compose.yaml`、`.env.example` 与 `Caddyfile` 未变。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：重建并重启 Caddy
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build caddy
docker compose up -d
docker compose ps
docker compose logs --tail=100 caddy
curl -fsS https://anglaoworkshop.xyz:8443/healthz
```

### 验证步骤与本次结果

- 已验证（开发机）：对比 `Dockerfile.caddy` 插入位置与 `ENV` 语法正确；`SERVER.md` 已同步说明。
- 未验证（开发机无 Docker）：未实际执行 `docker compose build caddy`，Caddy 镜像构建需在服务器确认。

## 2026-12-18 Docker 镜像构建修复

本次发布提交：
- 构建与运维文档：`cbe4d39`（`fix(docker): 不再复制被忽略的测试目录`）。

### 内容与数据影响

- 修复 `docker compose build` 在 `.dockerignore` 排除 `test/` 后仍执行 `COPY test ./test` 导致的 `"/test": not found` 错误。生产镜像不再复制或编译测试，测试继续通过本地或 CI 的 `npm test` 执行。
- 无迁移、无数据库结构或业务数据变更，无接口或 WebSocket 帧变化；前端无需同步发布。`compose.yaml`、`.env.example` 与 Caddy 配置未变。
- 服务器若此前按临时指引手工删除了该 `COPY` 行，拉取本提交前先确认 `Dockerfile` 只有该行本地修改；必要时还原该文件后再拉取，避免与上游提交冲突。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：合入稳定分支并推送（本次提交不自动推送）
git switch main
git merge --ff-only fix/docker-build-context
git push origin main

# 服务器：先确认没有未处理的本地上游冲突，再重建 API
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build api
docker compose up -d
docker compose ps
docker compose logs --tail=100 api
curl -fsS https://anglaoworkshop.xyz:8443/healthz
```

### 验证步骤与本次结果

- 已验证（开发机）：`tsc --noEmit` 通过；移除 `COPY test ./test` 后，不包含 `test/` 的 TypeScript 配置仍可正常编译 `src/` 与 `scripts/`。
- 未验证（开发机无 Docker）：未实际执行 `docker compose build api`。该修复直接消除了报错中的 `COPY test ./test`，但镜像构建和容器启动需在服务器确认。

## 2026-12-18 WebSocket v3 接口重构

本次发布提交：
- 代码、测试与文档：`5ecbdf1`（`refactor(ws): 将业务接口迁移到 WebSocket v3 RPC`）。

### 内容与数据影响

- **破坏性契约升级**：全部业务方法改为通过唯一 WebSocket `/ws` 的 `req`/`res` 帧调用（`protocolVersion: 3`），`req.path` 使用 `/user/*`、`/live/*`、`/voice/*`、`/history/*`、`/admin/history/*` 等路径，不再有 `/api/v1` 前缀；原 HTTP `POST /api/v1/<domain>/<action>` 业务路由全部移除，HTTP 仅保留 `/healthz`、`/static/avatars/*` 静态头像与独立管理台进程。
- 连接与鉴权语义：未认证连接保持常驻且不设认证超时；`auth` 可在任意时刻重复发送以绑定或刷新身份；token 无效/过期以 `4401` 关闭，协议版本不匹配以 `4402` 关闭；未认证连接调用受保护方法返回 `res` 业务码 `202` 且不关闭连接；公开方法为 `/user/login`、`/user/register`、`/user/closeRecover`。
- `req`/`res` 帧：`id` 规则 `/^[A-Za-z0-9_-]{1,64}$/`，同一 `id` 至多返回一个 `res`；业务失败/框架异常返回业务码且不关闭连接，未知 `path` 返回 `201`「接口不存在」；`/live/getInviteCode` 与 `/voice/getClip` 成功时返回 `encoding:'base64'` 与 base64 字符串，失败时返回普通错误 `res`（`data:null`、无 `encoding`）；服务器单帧上限 12 MiB。
- `/user/logOff` 成功响应送达后关闭该用户已认证的 WebSocket 连接；服务端每 30 秒向所有打开连接（含未认证连接）发送 `ping`；结束对局的 Outbox `live.gameEnded` 帧使用 `protocolVersion: 3`（旧 Outbox 行由 Worker 按当前协议版本发送，无需数据回填或迁移）。
- 数据库：无新增迁移，无数据结构或业务数据变更；`live_games`/`live_members`/`live_records`/历史/outbox/语音缓存逻辑保持原语义。
- 部署配置：`compose.yaml`、`Caddyfile`、`Dockerfile*`、`.env.example` 无变更；Caddy 继续将 `/ws`、`/healthz`、`/static/*` 反代到 `api:3100`，旧 `/api/v1` 请求会得到业务码 `201`「接口不存在」。
- **前端必须同步发布**：`msch_frontend` 需更新 `docs/backend-api.md`、`miniprogram/types/`、`miniprogram/core/`、`miniprogram/services/` 与调用方，使用 `protocolVersion: 3` 与 `req`/`res` 帧；旧前端调用 HTTP 业务接口或 v2 帧将不可用，前后端需在同一发布窗口切换。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：确认已合并到稳定分支并推送（本次提交不自动推送）
git switch main
git merge --ff-only feat/admin-console   # 如当前提交位于其他分支，按实际分支处理
git push origin main

# 服务器：先按 SERVER.md 第 5 节备份数据库
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build api
docker compose up -d
docker compose logs --tail=100 api
curl -fsS https://anglaoworkshop.xyz:8443/healthz
```

本次无数据库迁移，可不执行 `npm run migrate:prod`（执行也无害）；上线时必须与前端新版小程序同步生效，避免旧前端继续访问已移除的 HTTP 业务接口或 v2 WebSocket 帧。

### 验证步骤与本次结果

```bash
# 需要 Node 26、PostgreSQL 17 测试库与可用测试环境
npm run typecheck
npm run build
npm test
npm run smoke
```

- 已验证（开发机）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 通过；领域、历史完整性、二维码、语音 TTS、管理台单元测试全部通过；新增 `test/ws-protocol.test.ts` 通过，覆盖 `4402` 协议版本关闭、`4401` 无效 token 关闭、未认证常驻连接、受保护方法 `202`、公开/未知/非法参数业务码、重复 `id` 去重、可重复 `auth` 与重新绑定。
- 未验证（开发机无 PostgreSQL 测试库、Docker 与 Node 26）：完整 `npm test` 中的真实 PostgreSQL 集成测试（含更新后的 WebSocket v3 端到端用例与注销连接关闭用例）、`npm run smoke`、服务器 Compose 构建与真实微信/TPNS 环境；发布前必须在独立测试环境补齐并确认前后端同步发布。
- 重点回归：确认小程序仅使用 `/ws` 调用业务方法、无 HTTP `/api/v1` 调用；确认 `protocolVersion: 3` 握手、二进制 base64 解码、给分/退分同 revision、注销后重连、历史同步与管理员历史正常。

## 2026-12-18 局域网后端管理台

本次发布提交：
- 功能、迁移、测试与部署文档：`c074f0f`（`feat(admin): 增加仅局域网可访问的后端管理台`）。
- 会话工作边界：`065e41d`（`docs(agents): 限定会话只操作后端仓库`）；本功能会话未读取或修改前端仓库。

### 内容与数据影响

- 新增独立管理进程 `/admin`：会话认证、CSRF/同源校验、`desk` 数据表浏览与筛选排序、用户昵称/省份/城市受控修改、主机与连接指标、语音缓存只读统计。它不加入公网 API 路由，默认不启动。
- 新增 `admin` Compose profile：`admin`（只在 Docker 内网监听 3200）、`caddy-admin`（绑定明确配置的宿主机局域网地址，HTTPS 使用管理域名，不发布公网端口）、`sysmon`（只读采集宿主机 `/proc`，不发布端口）。默认部署流程和公网 Caddy 入口不变。
- 新迁移 `008_admin_audit_log.sql`：只新增 `desk.admin_audit_log` 表及索引，记录成功的管理性数据修改的操作者、表、主键、修改列名和时间，不保存字段值，不修改现有业务数据。旧数据无需回填。
- 数据库编辑默认关闭；`ADMIN_DB_WRITES=1` 时只允许 `users` 的昵称、省份、城市，且要求主键与 `xmin` 匹配。计分、历史、成员、outbox、序号和语音缓存表保持只读。
- 语音缓存检查只提供聚合统计，不暴露昵称、用户标识、文件名或音频；改名后的片段仍由公网 API 的现有哈希检查按需重建。
- 公网 API 增加只在监控卷内可访问的聚合指标 Unix Socket，并挂载 `monitor` 卷；不增加任何公开 HTTP 路由。公网 Caddyfile 未改动。
- 配置：`.env` 只新增管理台相关可选变量（`ADMIN_USERNAME`、`ADMIN_PASSWORD_HASH`、`ADMIN_DB_WRITES`、`ADMIN_DOMAIN`、`ADMIN_BIND_IP`、`ADMIN_PUBLIC_PORT`），不启用管理台时无需配置这些值；`ADMIN_BIND_IP` 默认仅本机回环，不是 `0.0.0.0`。
- 前端：无需同步发布。小程序 `/api/v1` 与 `/ws` 契约未变化；管理接口仅供局域网管理台使用。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：合入稳定分支并推送（先确认已审阅分支与完整测试结果）
git switch main
git merge --ff-only feat/admin-console
git push origin main

# 服务器：先按 SERVER.md 第 5 节备份数据库
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
docker compose build api
docker compose run --rm --no-deps api npm run migrate:prod
docker compose up -d
docker compose logs --tail=100 api
curl -fsS https://anglaoworkshop.xyz:8443/healthz

# 仅首次启用局域网管理台时继续（详细前置条件见 SERVER.md 3.1）
# 1) 生成密码哈希；将输出手动写入权限 600 的 .env，并填写 ADMIN_USERNAME、
#    ADMIN_PASSWORD_HASH、ADMIN_DOMAIN、ADMIN_BIND_IP（宿主机局域网 IP）、ADMIN_PUBLIC_PORT
docker compose run --rm api npm run admin:password:prod
# 2) .env 填写完成后，构建并启动管理 profile
docker compose --profile admin build
docker compose --profile admin up -d
docker compose --profile admin ps
docker compose --profile admin logs --tail=100 admin caddy-admin sysmon
```

启用管理台后：

- 从管理网段打开 `https://<ADMIN_DOMAIN>:<ADMIN_PUBLIC_PORT>/admin/` 登录，确认运行总览、数据库和修改记录页面正常。
- 用 `ss -ltn | grep ':9443'` 确认管理端口绑定在具体局域网地址；从公网或非管理网段确认不可达；`https://anglaoworkshop.xyz:8443/admin/` 不应返回管理台页面。
- 首次启用默认只读。确认要开放逐行编辑后再设 `ADMIN_DB_WRITES=1` 并重建 `admin`。不要在公网 Caddy、路由器或云安全组开放管理端口。

### 验证步骤与本次结果

```bash
# 需要 Node 26、PostgreSQL 17 测试库与可用测试环境
npm run typecheck
npm run build
npm test
npm run smoke   # 独立测试库；如需覆盖管理台，另设 SMOKE_ADMIN_ORIGIN/USERNAME/PASSWORD
```

- 已验证（开发机，随环境提供的 Node 24.22.3）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 通过；管理认证/会话/Origin/CSRF、指标解析、数据库查询与审计构造、语音缓存检查的单元测试通过；原有 `domain`、`qr`、`history`、`voice-tts` 单元测试通过；管理页面元素引用与脚本语法检查通过。管理接口测试还验证了跨站来源拒绝、Secure/HttpOnly/SameSite Cookie、缺少 CSRF 拒绝和无会话拒绝。Unix Socket 回环用例在 Windows 上按平台跳过。
- 未验证（开发机没有 PostgreSQL 测试库、Docker 和 Node 26，也不具备局域网 TLS 测试环境）：完整 `npm test`（含真实 PostgreSQL 集成测试）、`npm run smoke`、Docker/Compose 构建与 `sysmon` 宿主机指标实测、Caddy 证书与局域网可达性、真实浏览器登录与页面交互。发布前必须在测试服务器或维护窗口补齐，不得将本次发布视为已完成生产验证。
- 管理台冒烟需要测试环境启用 `admin` profile，并由测试环境提供对应的 `SMOKE_ADMIN_*` 凭据；普通 `npm run smoke` 未设置这些变量时只执行既有业务冒烟并打印跳过提示。生产环境不要运行冒烟或开启 `WX_MOCK`。

## 2026-12-18 仓库拆分：后端独立为 msch_backend

本次发布提交：
- 代码与文档：`5935fe4`（`chore(repo): 从原合并仓库拆分后端独立仓库`，从原合并仓库 `msch` 的 `main` 版本拆分，不保留旧 Git 历史）。

### 内容与数据影响

- 拆分：原合并仓库的 `backend/` 作为本仓库根目录；`SERVER.md`、`RELEASE.md` 与设计报告迁入本仓库；`test-vectors/history-detail.json` 随仓库保留以供 `test/history.test.ts` 使用。
- 接口与迁移：无接口契约变更，无新增迁移（最新迁移仍为 `007_remove_voice_dialects.sql`），无数据库结构或数据变更。
- 部署配置：`compose.yaml` 顶层增加 `name: backend`，固定 Compose 项目名，沿用原服务器数据卷（`backend_pgdata`、`backend_static`、`backend_caddy_data`、`backend_caddy_config`）；`.env` 无需新增变量。
- 服务器部署目录由 `/home/anglao/moshang/backend`（旧合并仓库）调整为 `/home/anglao/msch_backend`（本仓库根目录），切换步骤见下方命令。
- 前端：无需随本次拆分发布；前端独立仓库为 `msch_frontend`，其所需接口文档与版本变更由前端仓库 `docs/backend-api.md` 维护。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送独立的 main 分支
git push -u origin main

# 服务器：先按 SERVER.md 第 5 节备份数据库，再切换部署目录
cd /home/anglao/moshang/backend
docker compose down                       # 只停容器，不要执行 down -v，保留数据卷
cp .env /home/anglao/.moshang-backend.env.bak
chmod 600 /home/anglao/.moshang-backend.env.bak

git clone git@github.com:AngLao/msch_backend.git /home/anglao/msch_backend
cp /home/anglao/.moshang-backend.env.bak /home/anglao/msch_backend/.env
chmod 600 /home/anglao/msch_backend/.env
cd /home/anglao/msch_backend
docker compose config --services          # 确认项目名为 backend，数据卷沿用 backend_*
docker compose build api
docker compose up -d
docker compose ps
docker compose logs --tail=100 api
curl -fsS https://anglaoworkshop.xyz:8443/healthz
```

- 确认服务、数据和镜像正常后，再删除旧目录 `/home/anglao/moshang` 与临时备份 `/home/anglao/.moshang-backend.env.bak`；旧 GitHub 仓库 `AngLao/msch` 仅保留作历史归档，不再用于部署。
- 不要执行 `docker compose down -v`、不要删除或重建已有数据卷；迁移失败或容器异常时先查看日志与备份，不要启动不兼容版本。

### 验证步骤

```bash
cd /home/anglao/msch_backend
npm run typecheck && npm run build
npm test          # 需要 PostgreSQL 17 测试库（TEST_DATABASE_URL）
docker compose ps
curl -fsS https://anglaoworkshop.xyz:8443/healthz
```

- 本次拆分已验证（开发机）：`npm run typecheck`、`npm run build` 通过；前端 `npm run check` 通过。
- 未验证（开发机无 PostgreSQL 测试库、未操作生产服务器）：`npm test` 集成测试、`npm run smoke`、服务器上的 Compose 切换与数据卷沿用验证；发布前由维护者按 SERVER.md 完成备份并在服务器逐项确认。
- 切换后重点确认：`desk` 中用户、进行中对局与历史数据仍在；头像/语音静态文件仍可访问；WebSocket v2 正常；原 `backend_*` 数据卷未被替换为空卷。
