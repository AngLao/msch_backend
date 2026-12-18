# 陌上茶话小程序后端开发与部署方案报告

> 历史设计资料：本文写于拆分前的合并仓库时期，文中 `Score/`、`backend/` 等路径与方案背景以当时仓库为准；当前独立后端仓库结构与运维方式见 [README.md](../README.md) 与 [SERVER.md](../SERVER.md)。

日期：2026-12-16

## 一、结论

建议采用 **「Node.js + Fastify + PostgreSQL 的模块化单体」** 开发，**「单台云服务器 + Docker Compose + Caddy + PostgreSQL」** 部署。

- **开发方式**：一个后端仓库、一个 Node 进程，同时提供 HTTP API 和 WebSocket；按业务域拆 `services`，不拆微服务。Node 26、TypeScript strict、Fastify 5、PostgreSQL 17、`jose`、`zod` 是项目 `AGENTS.md` 已经确定的技术约束，本报告沿用，不重新选型。
- **部署方式**：一台 Linux 云服务器上运行三个容器：`caddy`（HTTPS/WSS 与反向代理）、`api`（Node 服务）、`db`（PostgreSQL）；数据库和上传文件放在 Docker 数据卷中，数据库每天自动备份到服务器之外。客户端断线会自动重连，单机重启造成的短暂中断可以接受。
- **不建议**：微信云开发/云托管、Serverless、微服务、Kubernetes、Redis、消息队列。当前只有一个客户端、单桌串行计分和小范围用户，以上方案增加成本或与既定技术栈冲突，没有实际收益。

这个方案的核心考虑不是“技术先进”，而是三件事：**计分数据不能错、部署步骤少、出问题能恢复**。单台服务器不是高可用架构，因此备份和恢复演练必须和部署一起做，不能留到以后。

## 二、现状与必须遵守的契约

本报告编写时工作区只有 `Score/` 前端，没有 `backend/` 目录；现在已按同一契约在根目录 `backend/` 创建了后端实现（运行与部署方法见 `backend/README.md`）。前端已经把后端契约固化，后端应按现成契约实现：

| 项目 | 当前约定 |
|---|---|
| 业务地址 | `https://anglaoworkshop.xyz:8443/api/v1`，本地为 `http://127.0.0.1:3100/api/v1` |
| 业务接口形式 | 全部 `POST /api/v1/<domain>/<action>`，JSON 入参 |
| 鉴权 | 请求头 `jwttoken`，不用 Cookie，也不把 token 放进 URL |
| 响应 | HTTP 状态码恒 200，响应体 `{ code, msg, data }` |
| 业务码 | `200` 成功、`201` 业务失败、`202` 登录失效、`203` 未注册、`205` 牌局不存在/已结束、`206` 业务拒绝 |
| WebSocket | `wss://<域名>/ws`，连接后首帧发送 `{ type: 'auth', token }` |
| 静态资源 | `STATIC_BASE` 为 `/static`，头像与邀请码由后端提供 |
| 登录 | `wx.login` 取 code，后端换取 openid 并返回 `{ jwttoken, memberId }` |

前端接口分布在四个域：

- `user`：`login`、`register`、`getUserInfo`、`updateUserInfo`、`uploadAvatar`、`logOff`、`closeRecover`
- `desk`：`openDesk`、`joinDesk`、`getDeskInfoByIdOfMultiPerson`、`getDeskInfoByIdOfRecord`、`giveScoreOfManyPeople`、`addTaiBan`、`closeTaiBan`、`endDesk`、`updateDeskName`、`shiftMaster`、`setOnlooker`、`kickOutMembers`、`getOutDesk`、`getRecordOfManyPeople`、`getInviteCode`、`delRecord`、`delSearchRecords`、`delAnyRecords`
- `multi`：`setSelfLooker`、`cancelLooker`、`refundScore`、`getScoreDetail`
- `record`：`getRecordList`、`getRecordCount`

WebSocket 帧以 `Score/miniprogram/types/ws.ts` 为准：`scoresChanged` 携带绝对总分、给分流水的必要条件、`scoresAt` 与 `serverTime`；`deskUpdate` / `poolUpdate` 只是刷新信号；`deskKicked` 要求被踢者离开房间；客户端每 30 秒检查连接活性，并以 `4401` 作为鉴权失败关闭码。

## 三、技术选型

| 部分 | 选型 | 理由 |
|---|---|---|
| 运行时 | Node 26 + TypeScript strict + ESM | 与前端同语言、同类型思维；严格类型配合 `zod` 管住外部输入 |
| HTTP 框架 | Fastify 5 | 轻量、插件体系成熟；现有规范已指定 |
| WebSocket | `@fastify/websocket` + `ws` | 与 Fastify 同一进程、同一端口，不需要单独网关 |
| 数据库 | PostgreSQL 17 | 事务、行锁、唯一约束和 `timestamptz` 足以支撑计分核心；正好匹配“同桌写操作串行化” |
| 数据访问 | `pg` 连接池 + 手写参数化 SQL + 顺序 SQL 迁移 | 不引 ORM。行锁、原子更新和转账事务需要明确写出，ORM 会让锁和事务边界变得不直观 |
| 鉴权 | `jose` 签发/校验 JWT | 无状态、跨请求简单；客户端已实现 202 后静默重登 |
| 校验 | `zod` | 每个接口的入参有单一校验入口，错误统一转为 `201` |
| 测试 | `node:test` + 真实 PostgreSQL 测试库 | 计分、权限、幂等和并发必须用真实数据库验证，不能只 mock |

不需要 Redis：当前推送只按用户连接做内存映射，单进程即可；不需要消息队列：写库成功后再推送，推丢由客户端重连拉取兜底。

## 四、开发方式

### 4.1 模块化单体

HTTP API 和 WebSocket 跑在同一个进程里，按业务域分模块，不按“用户服务、牌桌服务、推送服务”拆成独立部署单元。

```text
backend/
├─ src/
│  ├─ server.ts          # 进程启动、优雅退出
│  ├─ app.ts             # Fastify 实例、插件、错误处理
│  ├─ routes.ts          # 路由表、统一鉴权与响应信封包装
│  ├─ config.ts          # 环境变量集中读取与生产环境校验
│  ├─ db.ts              # 连接池、事务、行锁、迁移执行
│  ├─ ids.ts             # 业务 ID 生成
│  ├─ auth.ts            # JWT 签发与校验
│  ├─ wechat.ts          # jscode2session、access_token 缓存、小程序码
│  ├─ schemas.ts         # zod 入参定义
│  ├─ services/          # user、desk、score、record 等业务与事务
│  └─ realtime/          # Hub、连接鉴权、心跳、推送
├─ migrations/           # 001_init.sql、002_xxx.sql，顺序执行
├─ scripts/smoke.ts      # 端到端冒烟
├─ test/                 # 单元与数据库集成测试
├─ Dockerfile
├─ compose.yaml
├─ Caddyfile
├─ .env.example
└─ deploy/               # 备份、部署脚本与运维说明
```

约束：路由层只做校验、鉴权和调用；业务规则、事务、权限都在 `services/`；SQL 只在 `db.ts` 和 `services/` 出现；HTTP 响应结构和业务码只在路由包装层转换，服务层不拼响应。

### 4.2 登录、注册与鉴权

1. `/user/login` 用 `code` 调微信 `jscode2session` 换 `openid`，查询用户；未注册返回 `203`，已注册返回 `{ jwttoken, memberId }`。
2. `/user/register` 用新的 `code` 换 `openid` 后建用户。昵称必填、去首尾空白并限长，头像地址做格式校验；`code` 由微信保证一次性使用，服务端不缓存它。
3. JWT 放在 `jwttoken` 头，载荷只放用户 ID 和必要的签发/过期时间，不放昵称、openid 等个人信息。有效期建议 30 天；过期或无效统一返回 `202`，由前端触发重新登录。
4. 除 `login`、`register` 外全部接口先鉴权再进业务。`202` 后前端最多自动重试一次，所以重试目标本身也必须安全，计分接口尤其需要幂等键（见第五节）。
5. 生产环境不允许 mock 身份；`WX_MOCK=1` 只能在本地和冒烟环境使用，生产启动检测到即拒绝启动。

### 4.3 数据模型

数据库对象统一放在 `desk` schema，所有时间用 `timestamptz`，统一由数据库以 UTC 写入。

| 表 | 作用 | 关键约束 |
|---|---|---|
| `users` | 账号、openid、昵称、头像、地区、注销状态、找回相关设置 | `openid` 唯一；注销用软删除/匿名化，不物理删除历史引用 |
| `desks` | 牌桌状态、桌主、模式、创建/结束时间、当前分数快照的版本时间 | 状态只允许“进行中/已结束”；`scores_at` 用于推送 |
| `desk_members` | 桌内成员、角色、成员状态、加入/离开时间、总分 | 同一牌桌同一用户唯一；成员状态集中映射在座、旁观、被踢、虚拟、台板 |
| `score_records` | 每笔给分流水、给分双方与前后分数、退款关系 | 不可变追加；退款用关联原流水表达，不覆盖原记录 |
| `hidden_desks` | 某用户对某牌桌的隐藏记录 | `(user_id, desk_id)` 唯一；只影响本人查询，不影响他人和流水 |

`MemberDto` 同时有 `id`、`name`、`avatarUrl`、`totalScore`、`isMaster`、`isOnlooker`、`isVirtual`、`isTaiBan` 等字段，后端返回时按前端 DTO 一次组装，历史记录使用成员昵称/头像快照，避免用户改资料或注销后历史无法显示。台板固定 ID 与业务限制使用与前端一致的全局常量，只能出现在一处。

### 4.4 计分事务与并发（核心）

所有同桌写操作都按以下顺序执行：

1. 开启事务，`select ... from desks where id = $1 for update` 锁住牌桌。
2. 校验牌桌未结束、操作者在桌、角色权限、接收者状态、分值范围等。权限以服务端为准：桌主管理操作、收分人本人退分、旁观者限制都必须在事务内再检查。
3. 在一个事务内更新双方成员总分并写入给分流水；流水记录双方变动前后值（对应前端的 `sbs`、`sas`、`rbs`、`ras`），无需事后重算。
4. 验证桌内总分净额仍然为 0，然后提交。
5. **提交成功之后**再读取受影响用户并推送 `scoresChanged`。事务内推送会让客户端收到随后被回滚的数据，必须禁止。

`now()` 在 PostgreSQL 里是事务开始时间，不是取得锁的时间。两个并发给分请求等待同一把桌锁时，后到的事务可能拿着更早的 `now()`，导致 `scoresAt` 倒退，而前端会按契约丢弃更早的帧。因此 `scoresAt` 应在持有桌锁后取数据库时钟（`clock_timestamp()`），并保证一台数据库、NTP 正常；如果后续需要更强保证，再增加桌级单调版本号，但不能只靠应用服务器本地时间。

历史删除一律写入 `hidden_desks`，不得删除 `score_records` 或影响其他用户。清空、按条件批量删除也只对当前用户生效。

### 4.5 幂等与退分（现有契约的缺口）

这是开工前最需要先改的地方：

- 前端 `giveScore(deskId, receiverId, score)` 没有幂等键。网络超时后用户重试，后端无法区分“新的一笔”和“同一笔重发”，可能重复给分。
- 前端 `refundScore` 用 `senderId + receiverId + score + createTime` 找原流水，无法可靠区分同一秒内相同金额的多笔流水，也无法直接定位唯一记录。

建议同步升级前后端契约：

- 给分和退分请求增加客户端生成的 `opId`，由用户在确认操作时生成，重试沿用同一个值；数据库对 `(desk_id, sender_id, op_id)` 建唯一约束，重复请求返回原结果而不是再记一笔。
- 退分直接传 `recordId`；服务端校验该流水存在、未被退过、当前用户是收分人。退款作为一条关联原流水的补偿流水保存，原流水标记已退。
- 不要用“短时间内的相同金额”做隐式去重，它会吞掉合法的连续操作，不符合项目规范。

这需要修改前端 `types/`、`services/` 与对应页面，再实现后端；不能只在后端“猜”重复。

### 4.6 WebSocket 实现

- 进程内维护 `userId → Set<连接>` 的 Hub，一个用户可有多端连接。连接不按房间广播；推送前查询该桌当前成员的用户 ID，再逐个用户的连接发送。
- 连接后 10 秒内未完成首帧鉴权，以 `4401` 关闭；token 只从首帧读取，不进入 URL、query 或日志。连接关闭或异常时清理映射。
- 服务端每 30 秒发送 `ping`，并响应客户端 `ping`。客户端重连后主动重新拉取快照，服务端不保存离线消息队列。
- 给分响应与 `scoresChanged` 使用同一份提交后的数据，避免两处计算不一致；给分推送绝对总分和 `scoresAt`。结构性操作（加入、退出、改名、旁观、踢人、台板、结束等）只发 `deskUpdate`，客户端重新拉取。
- 被踢时额外向被踢者发送 `deskKicked`；退分、给分等操作如果触发语音提示，`receiveScore` 的发送者名称与分值也在服务端从同一事务结果中取。

### 4.7 微信接口、头像与内容安全

- 微信 `AppSecret` 只存在服务器环境变量中。`access_token` 在服务端缓存并提前刷新，不能每次请求都重新获取。
- 邀请码调用微信小程序码接口生成，落地页路径固定为 `pages/multi-person/join/join`；`scene` 只放 `deskId`。微信 `scene` 上限 32 个字符，因此业务 ID 不应使用 36 字符 UUID，建议使用 24 位十六进制 ID，且与前端台板固定 ID 风格一致。生成结果按牌桌缓存，避免重复调用微信配额。
- 头像上传当前是 JSON 内的 base64：仅该路由放宽体积限制，按文件魔数判断图片类型，限制大小和像素尺寸，服务端生成随机文件名存储。静态文件路由必须校验文件名、拒绝 `..` 和绝对路径，禁止目录穿越。旧头像清理失败只记日志，不影响主流程。
- 昵称、桌名、头像属于用户内容，正式上线前接入微信文本/图片内容安全接口，并明确失败策略；在接入前不能对外宣称已完成内容审核。
- 注销账号采用匿名化/墓碑化：标记注销、解除或替换可识别信息、清理头像文件，同时保留历史牌局和流水对其他用户的可读性；是否允许同一微信再次注册要作为产品规则明确。

### 4.8 质量保证

- 单元测试覆盖纯业务规则；集成测试连接真实 PostgreSQL，重点覆盖：并发给分不超发、净分恒为 0、非法角色被拒、重复 `opId` 不重复记账、已结束牌桌拒绝写入、隐藏记录不影响他人、WS 鉴权与推送范围。
- 所有 SQL 参数化；错误日志脱敏，禁止记录 token、openid。5xx 只向客户端返回通用文案，细节进日志。
- 提交前跑 `typecheck`、`build`、`smoke`；数据库测试和冒烟使用独立数据库，绝不指向生产。

## 五、几个必须先定下的契约细节

1. **幂等键与退款定位**：按 4.5 增加 `opId`、以 `recordId` 退分。这是计分正确性问题，优先级最高。
2. **邀请码二进制响应**：`getInviteCode` 前端按字节读取，不会解包 `{code,msg,data}`。建议把它写成明确的契约例外：成功返回 HTTP 200 的 PNG 字节，`Content-Type: image/png`；失败返回非 200 JSON，由前端现有逻辑提示“资源获取失败”（如需更精确文案再改前端解析）。不要把 JSON 错误包在 HTTP 200 里，否则前端会把错误文本当图片数据。
3. **ID 格式**：统一生成、不可猜测、长度不超过 32 个字符；台板使用固定常量 ID。对外 DTO 中历史遗留的 `_id` 与 `id` 双字段要按前端实际读取的字段返回，不能自行只保留一种。
4. **端口与域名**：建议正式环境使用 443，证书和网络兼容性最好。当前前端写的是 `anglaoworkshop.xyz:8443`，若改 443，必须同时修改 `Score/miniprogram/config/env.ts` 和小程序后台的 request/socket 合法域名；如果先用 8443 跑通，则 Caddy、防火墙、小程序后台三处都必须是 8443，不能只改一处。
5. **注销与找回策略**：明确注销后数据保留范围、是否允许重新注册，以及 `closeRecover` 的具体语义，再写迁移和接口。

## 六、部署方案

### 6.1 拓扑

```text
微信小程序
   │ HTTPS / WSS（443，或先沿用 8443）
   ▼
Caddy（自动 TLS、反向代理，唯一对外入口）
   │ Docker 内网 http://api:3100
   ▼
api 容器（Node 26 + Fastify，HTTP + WebSocket）
   │ Docker 内网 5432
   ▼
db 容器（PostgreSQL 17，数据卷 pgdata）
```

`api` 和 `db` 都不向公网发布端口。头像存放在独立数据卷，由 `api` 挂载；Caddy 只做代理，不直接读取上传目录，减少路径暴露面。

### 6.2 服务器与容器

- 起步用一台 2 核 4 GB、40 GB 以上 SSD 的 Linux 云服务器（Ubuntu 24.04 LTS 即可），安装 Docker Engine 和 Compose 插件。这个规模对当前牌局人数足够；单桌写操作被行锁串行化，瓶颈不在全局吞吐。
- `compose.yaml` 固定三个服务：`caddy`、`api`、`db`；加一个可选的备份任务。镜像和 PostgreSQL 大版本固定，不用 `latest`。配置 `restart: unless-stopped`、健康检查和日志轮转。
- `api` 镜像使用多阶段构建：构建阶段装全部依赖并编译 TypeScript，运行阶段只装生产依赖、以非 root 用户运行 `dist/`。`db` 使用官方 PostgreSQL 17 镜像，`POSTGRES_PASSWORD` 由环境文件注入。
- 启动顺序：`db` 健康后启动 `api`，`api` 健康后 Caddy 已可代理。`api` 提供 `/healthz`，检查进程与数据库连接；它不套业务信封。

### 6.3 域名、HTTPS 与微信后台

- 需要一个已解析到服务器的域名。沿用 `anglaoworkshop.xyz` 改动最少；如果该域名还承载其他网站，改用 `api.anglaoworkshop.xyz` 更清晰，但要同步前端配置。
- Caddy 自动申请和续期 Let's Encrypt 证书，并原生支持 WebSocket 转发；域名解析生效后，ACME 校验通常要放行 80/443，业务端口若仍用 8443 还要额外放行 8443。服务器若已有宝塔/Nginx 在占用端口，就不要再起 Caddy，改为在现有 Nginx 上反代 `api:3100`，同时保留 WebSocket 的 Upgrade 头和足够长的读超时。
- 国内服务器上的域名需要完成 ICP 备案，并提供有效 HTTPS 证书；不能使用 IP 或自签名证书。小程序后台要配置 request 合法域名和 socket 合法域名；头像/静态资源的域名按后台要求加入 downloadFile 合法域名。域名、证书、前端 `env.ts`、小程序后台四处必须一致。
- 用 443 时前端配置改为 `https://<域名>/api/v1`、`wss://<域名>/ws`；保留 8443 时确保安全组、Caddy 监听和小程序后台端口一致。

### 6.4 发布流程

数据库迁移是独立一步，不放进每个 API 实例的启动逻辑，也不在发布时自动回滚。迁移应向前兼容（先加列/表，再切代码，最后清理），这样应用回滚不会立即被数据库卡住。

```bash
# 在服务器上，以 compose 项目目录为工作目录
docker compose pull
docker compose build api
docker compose run --rm --no-deps api npm run migrate
docker compose up -d
curl -fsS https://<域名>/healthz
```

发布前先做一次数据库备份；发布后执行冒烟脚本，检查登录、开桌、给分、WebSocket 推送和历史查询。单实例更新会有几秒中断，客户端会自动重连并重新拉取；现阶段不值得为此引入蓝绿部署或编排系统。镜像按 Git 提交打标签，保留上一版镜像，应用问题可立即回退；数据库问题靠备份恢复，不靠回滚迁移。

开发期可以直接用 Compose 只启动 PostgreSQL，API 用 `npm run dev` 热重载；生产环境配方与开发一致，避免“本地能跑、上线缺文件”。

### 6.5 配置与安全

| 环境变量 | 用途 |
|---|---|
| `DATABASE_URL` | API 连接内部 `db:5432` 的连接串 |
| `POSTGRES_PASSWORD` | 数据库密码，仅供 `db` 初始化/使用 |
| `JWT_SECRET` | JWT 签名密钥，至少 32 字节随机值，泄露后必须可轮换 |
| `WX_APPID`、`WX_SECRET` | 小程序凭据，仅服务端持有 |
| `WX_MOCK` | 仅开发/冒烟可设为 1，生产强制为 0 |
| `PUBLIC_BASE_URL` | 生成头像、静态资源绝对地址 |
| `STATIC_DIR` | 头像上传目录，挂载数据卷 |
| `PORT` | API 容器内监听端口，默认 3100 |

`.env` 只放服务器，权限 `chmod 600`，不进 Git；仓库只留 `.env.example` 占位值。Fastify 日志开启敏感字段脱敏。Caddy 负责 TLS 和 HSTS，限制请求体大小；Fastify 对登录、上传等路由再做体积和频率限制。数据库端口绝不暴露公网。

### 6.6 备份、监控与恢复

- **备份**：每天用 `pg_dump -Fc` 导出，保留 7 份日备和 4 份周备，并复制到另一台机器或对象存储；只留在同一台服务器上不算备份。头像卷体积小可一并备份，但头像丢失可接受的优先级低于数据库。
- **恢复演练**：上线前至少完整恢复一次到临时数据库并跑冒烟；之后每季度或每次变更备份脚本后演练。没有验证过的备份不能当成可用备份。
- **监控**：外部每 1–5 分钟访问 `/healthz`，告警到微信/邮件；检查磁盘余量、容器重启次数、证书到期时间。日志交给 Docker 轮转，避免写满磁盘。
- **应急**：应用故障用上一版镜像回滚；数据库损坏则停 API、恢复最近备份、验证后重启。明确可接受的备份间隔（例如最多丢失一天数据），若不能接受再考虑持续归档或托管 PostgreSQL。

### 6.7 扩展边界

现阶段不横向扩容 API。WS 连接保存在单进程内存里，一旦运行多个 API 实例，用户连接可能落在不同实例，需要 Redis 发布订阅或粘性会话；到时再引入，不要提前架设。先升级服务器规格和数据库，再考虑拆分。单机故障是主要风险，用备份和快速重建脚本把恢复时间压到可接受范围。

## 七、实施顺序

1. **骨架与身份**：仓库结构、配置校验、迁移器、`users` 表、登录/注册、JWT、`/healthz`；用真实微信 code 在开发环境验证一次。
2. **牌桌与计分**：开桌/加入/查询、成员与角色、台板、给分/退分、结束牌桌。先完成 `opId` 与 `recordId` 的前后端契约升级，再做这一阶段。
3. **实时推送**：Hub、首帧鉴权、心跳、提交后推送、重连后全量刷新、踢人通知。
4. **记录与统计**：流水分页筛选、分数来源、个人战绩、按用户隐藏和批量删除；确认任何删除都不影响其他用户。
5. **媒体与合规**：头像上传与静态访问、邀请小程序码、账号注销、内容安全接口。
6. **上线**：Compose 部署、HTTPS、合法域名、备份脚本、监控与恢复演练，跑通完整冒烟后再发布小程序。

## 八、开工前需要确认的外部条件

- 云服务器提供方、登录方式，以及服务器上是否已有 Nginx/宝塔占用 80/443；这决定用 Caddy 还是复用现有反向代理。
- 最终域名与端口：沿用 8443 还是改 443；域名是否已备案，证书如何签发。
- 小程序 AppID/AppSecret 是否已可交付，以及开发/生产环境是否使用不同小程序或不同配置。
- 第 5 节五项契约细节，尤其是 `opId`、`recordId` 与邀请码错误返回方式。

这些条件中，服务器和域名只影响部署步骤，不阻塞后端骨架、数据模型和计分核心的开发；契约细节则建议在后端实现给分功能之前定稿，避免做完再改前后端。
