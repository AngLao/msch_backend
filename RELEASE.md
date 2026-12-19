# 服务器后端更新记录

本仓库为独立后端仓库 `msch_backend`；服务器部署、更新、数据库初始化/重置、备份与恢复、凭据轮换和故障排查以 [SERVER.md](SERVER.md) 为准。拆分前合并仓库时期的历史发布记录已归档，不再随本仓库维护。

## 2026-12-19 保留用户数据的语音 edge-2 原地结构升级

本次发布提交：
- 代码、脚本与文档：`6747fb9`（`feat(db): 增加语音 edge-2 原地结构升级脚本`），依赖前次 `34806ce` 的语音 edge-2 变更。
- 发布记录：本文件本次提交（`docs(release): 记录语音 edge-2 原地升级脚本`）。

### 内容与数据影响

- 新增 `scripts/upgrade-voice-schema.ts` 与命令 `npm run upgrade:voice` / `npm run upgrade:voice:prod`：适用于**当前库已是 v5 基线、仅本次语音 edge-2 结构变化**（`user_voice_clips` 为旧结构、尚无 `voice_score_clips`）。脚本先校验 `schema_meta`、所需业务表与旧语音表字段，支持 `--dry-run`（不写库）与 `--yes`（必须显式确认后才写库），连接串默认取容器内 `DATABASE_URL`，也可传 `--database-url`。
- 升级在单事务内只 `DROP TABLE desk.user_voice_clips` 后按新基线重建该表并 `CREATE TABLE desk.voice_score_clips`，再把 `desk.schema_meta` 的 `version/checksum/applied_at` 更新为当前 `db/schema.sql`；同时逐表核对升级前后行数。**用户、房间、场次、成员、分数流水、历史同步事件、可见性、outbox、审计与序列数据全部保留，不执行 `db:reset`**。目标库已升级时直接提示无需升级；结构不符合预期或已有漂移时拒绝执行，避免误删业务表。
- 语音缓存属于派生数据：旧 `user_voice_clips` 记录与旧 `STATIC_DIR/voice` 文件不复用（旧文件不删除也不再读取），新服务端启动/查询时按 `female` 四种方言重新生成 `给/收到` 与 1–99 分整句；可在备份后清理旧 `voice` 目录。管理台语音缓存检查会忽略旧布局文件并按新表统计。
- 保留数据的另一路径 `npm run migrate:data:prod`（复制旧库到按当前基线初始化的新空库）保留：旧 `edge-1` 语音缓存不迁移，其余用户/场次/历史/流水/outbox/审计按脚本校验复制，详见 SERVER.md 2.7。文档同步更新 [SERVER.md](SERVER.md)（新增 4.3 原地升级步骤并修正旧“无迁移脚本”说明）与 [README.md](README.md) 命令表。
- 协议仍为 `protocolVersion: 5`，帧与业务码不变；前端需同步发布以使用 edge-2 语音新字段/`getClip` 新请求（旧端语音请求失败会自动回退本地固定拼接，不影响计分）。前端仓库 `docs/backend-api.md` 由前端会话更新。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

cd /home/anglao/msch_backend
git pull --ff-only origin main

# 0. 先按 SERVER.md 第 5 节停机/备份，并把备份复制到服务器之外并校验可恢复
docker compose build api

# 1. 停止写入入口和自动备份（db 保持运行；启用管理台时同时停止 admin/sysmon）
docker compose stop api caddy backup
# docker compose stop admin sysmon

# 2. 先 dry-run 核对结构与将保留的行数
docker compose run --rm --no-deps api npm run upgrade:voice:prod -- --dry-run

# 3. 原地升级（保留全部业务数据，只重建派生语音缓存表并更新 schema_meta）
docker compose run --rm --no-deps api npm run upgrade:voice:prod -- --yes

# 4. 校验基线与启动
docker compose run --rm --no-deps api npm run db:check:prod
docker compose up -d
# 启用管理台时：
# docker compose --profile admin build && docker compose --profile admin up -d
curl -fsS https://anglaoworkshop.xyz:35338/healthz
```

> 若目标库不是上述旧语音结构（例如仍是 v4 或其他结构漂移），不要使用原地脚本，改用 SERVER.md 2.7 的 `migrate:data:prod` 迁入当前基线空库，或按 4.1 停机备份后 `db:reset:prod -- --yes`（会清空旧数据）。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test          # 需要独立 PostgreSQL 17 测试库；目标库名必须 _test 结尾
npm run smoke     # 需要独立测试环境与 WX_MOCK 配置
```

- 已验证（开发机，Node `v24.22.3`）：`tsc --noEmit`、`tsc -p tsconfig.json` 构建通过；`scripts/upgrade-voice-schema.ts --dry-run` 在缺少 `DATABASE_URL` 时按预期拒绝并输出中文错误；不依赖数据库的单元测试沿用本次提交前结果（17 个文件 74 项中 71 通过、3 项 Windows Unix Socket 跳过、0 失败）。
- 未验证：本机无 PostgreSQL 17、Docker 与生产数据副本，原地升级脚本尚未在真实旧 v5 库上执行 `--dry-run`/`--yes` 与 `db:check:prod`；上线前必须在独立 `_test` 库或生产备份恢复出的测试库验证行数保留、`db:check` 通过、服务启动与语音重新生成，再执行生产。

## 2026-12-19 语音 edge-2 契约与 Live 契约细节补全

本次发布提交：
- 代码、测试与文档：`34806ce`（`feat(voice): 升级语音 edge-2 契约并补全 Live 契约细节`）。
- 发布记录：本文件本次提交（`docs(release): 记录语音 edge-2 与 Live 契约补全`）。

### 内容与数据影响

- 语音升级到 `edge-2`（`VOICE_VERSION`/`TTS_VOICE_VERSION` 默认 `edge-2`，`config.ts`、`.env.example`、`compose.yaml`、管理台配置默认值同步）：新增 `voiceVariant` 维度，当前仅支持 `female`；四种方言统一女声（普通话 `zh-CN-XiaoxiaoNeural`、东北话 `zh-CN-liaoning-XiaobeiNeural`、陕西话 `zh-CN-shaanxi-XiaoniNeural`、粤语 `zh-HK-HiuGaaiNeural`）。
- `/voice/getRoomVoices` 改为请求 `{gameId, dialect, voiceVariant}`（方言默认 `putonghua`、音色方案默认 `female`；停用/未知方言返回 `201`「方言参数无效」，未知音色方案返回 `201`「音色方案无效」），返回 `{voiceVersion, voiceVariant, scores, members:[{userId, nameHash, giveAvailable, receiveAvailable}]}`；`scores` 为已就绪的 1–99 分整句分值列表，`members` 仅包含当前活动 `player` 且 `userId !== null` 的真实成员（含台板、不含旁观与 `virtual`）。
- `/voice/getClip` 改为按 `kind` 区分：`{kind:'score', dialect, voiceVariant, score}` 返回全局 `{score}分` 整句；`{kind:'give'|'receive', dialect, voiceVariant, gameId, userId, nameHash}` 返回 `给{昵称}`/`收到{昵称}` 整句，校验场次访问权、目标用户成员关系与当前昵称哈希（按账号 `userId`，不使用 `memberId`）；未就绪返回 `201` 错误 `res`（无 `encoding`）并后台重建。成功仍为 `code:200, encoding:'base64'` MP3。注册/改名生成四种方言 × `female` 的 `给/收到` 片段；服务启动与房间查询后台生成并缓存四种方言 `female` 1–99 分整句。
- `db/schema.sql` 基线变更：`desk.user_voice_clips` 增加 `voice_variant`、`kind` 并改主键为 `(user_id, dialect, voice_variant, kind)`；新增 `desk.voice_score_clips (dialect, voice_variant, score, voice_version, status, path, bytes, updated_at)` 存储分值整句缓存。**生产必须按 SERVER.md 先停机并完成可恢复离机备份再重建基线（`db:reset:prod -- --yes` 会丢失当前数据）；需保留数据时按迁移脚本迁入新基线空库（目标库为空），旧 `edge-1`/旧昵称语音缓存与 edge-2 不兼容，迁移脚本不再复制 `user_voice_clips`，新服务端会重新生成**；旧 `STATIC_DIR/voice` 文件不再被新布局引用，可在备份后清理（管理台会显示为孤儿文件）。测试/本地按新 `db/schema.sql` 重建。
- 语音缓存路径改为 `STATIC_DIR/voice/<voiceVariant>/<dialect>/<give|receive|score>/...`；管理台语音缓存检查同时统计 `user_voice_clips` 与 `voice_score_clips`，用户详情增加音色方案/片段类型列。
- Live 契约细节补全：`/live/join` 指定不存在或已停用房间（含按 `gameId` 加入停用房间）返回 `205`；`/live/getRooms` 的 `active.members` 按加入时间排序；`/live/giveScore`、`/live/refundScore` 的响应与 `live.scores` 推送中 `scores` 除全部当前活动成员行外，还包含本次事件涉及的已离桌/被踢历史成员行分数，保证退分作用于历史行时前端可合并。
- 前端需同步发布以使用 edge-2 语音新字段与 `getClip` 新请求结构（旧端请求缺 `kind` 会得到 `201` 并自动回退本地固定拼接，不影响计分；`protocolVersion` 仍为 5）。后端 `README.md`、`AGENTS.md`、`SERVER.md`、`docs/v5-refactor-contract.md` 已同步；前端仓库 `docs/backend-api.md` 由前端会话更新。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

cd /home/anglao/msch_backend
git pull --ff-only origin main

# 1. 停机并完成、校验可恢复的离机备份
# 2. 二选一：保留数据时按 SERVER.md 2.7 迁移到新基线空库；否则重建基线（会清空当前数据）
docker compose exec api npm run db:reset:prod -- --yes
docker compose exec api npm run db:check:prod
# 3. 备份后清理旧语音缓存目录（新布局为 voice/<variant>/<dialect>/...）
# 4. 重建并启动
docker compose build api
docker compose up -d --no-deps api
docker compose --profile admin build admin
docker compose --profile admin up -d --no-deps admin
```

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test          # 需要独立 PostgreSQL 17 测试库；目标库名必须 _test 结尾
npm run smoke     # 需要独立测试环境与 WX_MOCK 配置
```

- 已验证（开发机，使用环境自带 Node `v24.22.3` 执行等价命令）：`tsc --noEmit`、`tsc -p tsconfig.json` 通过；不依赖数据库的 17 个测试文件共 74 项中 71 项通过、3 项 Windows Unix Socket 用例跳过、0 失败，包含语音缓存路径/哈希、管理台语音缓存检查、`edge`/协议/入口与既有单元测试。
- 未验证（开发机没有 PostgreSQL 17 测试库、Docker 与真实微信/TTS）：`test/integration.test.ts`（已同步更新用于 edge-2 语音与 Live 契约细节的用例）、`npm run smoke`、数据库重建/迁移脚本实际演练、真实 Edge TTS 语音生成与小程序真机语音播报；上线前必须在独立 `_test` 测试库执行 `npm test`，并在测试服务器/发布窗口执行 `npm run smoke`、基线与迁移演练。

## 2026-12-19 新增旧库数据迁移到新基线的脚本

本次发布提交：
- 代码与文档：`b3e1559`（`feat(db): 增加旧库数据按需迁移脚本`）。
- 发布记录：本次发布记录提交（`docs(release): 记录旧库数据迁移脚本`）。

### 内容与数据影响

- 新增 `scripts/migrate-data.ts` 与命令 `npm run migrate:data`（开发）/`npm run migrate:data:prod`（编译产物 `dist/scripts/migrate-data.js`，无需 `tsx`）：
  - 从 `--source-url`/`SOURCE_DATABASE_URL` 读取源库，写入 `--target-url`/`TARGET_DATABASE_URL` 指定的**已按当前 `db/schema.sql` 初始化的空目标库**；
  - 支持 `--dry-run`（只校验并输出源库统计）、必填 `--yes`（目标库写入确认），以及 `--skip-voice-clips`、`--skip-outbox`、`--skip-audit-log` 按需跳过附属数据；
  - 校验目标库 `schema_meta` 的版本与校验和、台板基线用户、空库状态；校验源库所需表和字段；源/目标使用 `REPEATABLE READ READ ONLY` 读取快照与目标单事务写入，失败整体回滚；
  - 迁移 `rooms/users/sessions/session_members/score_events/session_feed_events/session_visibility/session_stream_state`，并默认迁移 `outbox_messages/user_voice_clips/admin_audit_log`；
  - 源库旧 `session_members.kind='taiban'` 行转换为普通 `player` 成员并关联基线台板用户（固定 ID `000000000000000000000001`），保留原 `memberId`、名称/头像快照、状态、加入/离开时间与全部 `score_events` 流水；保留旧用户行（含注销标记、旧 `userId`）、旧历史与旧流水；
  - 保留 `score_events.id`、`outbox_messages.id`、`admin_audit_log.id` 并校准对应序列；结束场次先临时按进行中写入成员/流水再更新为 `status=2` 以通过数据库不可变触发器与 `score_events` 插入守卫；迁移后核对各表行数；
  - 不复制静态文件：需单独同步源环境的 `STATIC_DIR/avatars` 与 `STATIC_DIR/voice`（同卷挂载则无需处理）。
- 文档：README 增加脚本说明，SERVER.md 新增“2.7 旧库数据迁移到新基线（保留数据时）”操作步骤与约束。
- 数据库结构无新增变更（`db/schema.sql` 未在本提交修改），不需要为该脚本单独重建目标库；目标库仍须按当前基线新建空库。迁移脚本只读源库、不删除源库数据。
- 已验证：`tsc --noEmit`、`tsc -p tsconfig.json` 通过，`dist/scripts/migrate-data.js` 生成；无参数调用按预期返回“缺少源库连接串”并退出码 1；非集成单元测试 `71` 通过、`3` 个 Unix Socket 平台用例跳过、`0` 失败。
- 未验证：本机无 PostgreSQL 17/Docker，迁移脚本尚未在真实源库→目标库上执行，也未执行 `test/integration.test.ts` 与 `npm run smoke`；上线前必须在独立测试库用真实数据副本执行 `--dry-run` 和实际迁移，并核对行数、日志、历史详情、台板流水与静态头像/语音文件。

## 2026-12-19 台板普通用户化、老板角色与注销隔离

本次发布提交：
- 代码、测试与文档：`609d768`（`feat(role): 台板普通用户化、老板角色与注销隔离`）。
- 发布记录：本次发布记录提交（`docs(release): 记录台板普通用户、老板角色与注销隔离`）。

### 内容与数据影响

- 角色：`desk.users.role` 扩展为 `user/admin/boss`；`boss` 拥有 `admin` 全部业务 RPC 权限（老板可通过现有 `/admin/history/list` 按台板 `userId` 查阅全部历史），不新增专属接口；Web 管理台仍使用独立环境变量账号密码。`scripts/admin.ts` 新增 `grant-boss`/`revoke-boss` 命令，`admin.js` 显示老板角色。
- 台板：基线预置普通用户「台板」（固定 ID `000000000000000000000001`，`role='user'`，`openid='system:taiban'`）；`session_members.kind` 移除 `taiban`，台板成员为普通 `player`，参与人数/参与者统计、给分退分、历史与管理历史筛选；`isTaiBan`、`taiBanHadEvent` 按台板用户 ID 派生。`/live/addTaiBan` 以普通 `player` 加入；`/live/closeTaiBan` 将活动成员行改为 `state='left'` 保留成员与全部流水，不再删除或要求无事件；重新开启生成新成员行。
- 成员展示：保留 `session_members.name/avatar_url/color` 快照；改名/换头像同步更新进行中场次活动成员快照；旧头像文件仅在没有任何 `session_members.avatar_url` 引用时清理。
- 注销：`/user/logOff` 只写 `deleted_at` 注销标记，不删除 `users` 行、昵称、头像、历史、成员行、流水或头像文件；正在进行中场次有活动成员行或为桌主时返回 `201` 禁止注销；`/live/join` 以用户行 `FOR SHARE` 与注销串行化。注销后同一 `openid` 可重新注册：`desk.users.openid` 唯一的全局约束改为部分唯一索引 `uq_users_active_openid (openid) WHERE deleted_at IS NULL`，新注册生成新的 `users.id`（`role='user'`，昵称重新设置，头像为 `NULL` 需重新上传）；旧历史保留旧 `userId` 与成员快照，新账号因 `userId` 不同无法读取旧历史，其他用户与管理员/老板查看旧历史不受影响。
- `db/schema.sql` 结构变更：`users.role` CHECK、`openid` 部分唯一索引、台板普通用户 seed、`session_members.kind` 去掉 `taiban` 并删除 `uq_session_members_active_taiban`；其余表结构不变。因为单基线结构变化，**生产必须先停机、完成并验证离机备份，再执行 `db:reset:prod -- --yes` 重建（会丢弃旧数据）**；测试环境从新基线重建。
- 契约：协议仍为 `protocolVersion: 5`，无新增接口/帧；用户 `role` 新增 `boss`；`MemberDto.kind` 不再返回 `taiban`，台板成员 `kind='player'` 且 `userId` 非空，`isTaiBan` 仍保留；历史 schema 2 字段结构不变。小程序需同步识别 `role='boss'`、台板普通玩家语义与注销后重新注册的新 `userId` 行为；前端仓库 `docs/backend-api.md` 由前端自己的会话更新，需同步发布前端以展示老板身份并适配台板成员字段。
- 已验证：`tsc --noEmit`、`tsc -p tsconfig.json` 构建通过；非集成单元测试 `71` 通过、`3` 个依赖 Unix Socket 的平台用例跳过、`0` 失败（Node 24.22.3 运行，Node 26 环境建议在服务器/CI 复跑）。
- 未验证：本机无 PostgreSQL 17 测试库与 Docker，`test/integration.test.ts`（已同步更新台板/老板/注销隔离用例）与 `npm run smoke` 未执行；上线前必须在独立 `_test` 测试库执行 `npm test` 与 `npm run smoke`。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

cd /home/anglao/msch_backend
git pull --ff-only origin main

# 1. 先停机并完成、校验可恢复的离机数据库备份
# 2. 按单基线重建数据库（会清空旧用户、场次、历史与账本）
docker compose exec api npm run db:reset:prod -- --yes
docker compose exec api npm run db:check:prod

# 3. 重建并启动 API/管理台（如启用 admin profile）
docker compose build api
docker compose up -d --no-deps api
docker compose --profile admin build admin
docker compose --profile admin up -d --no-deps admin

# 4. 初始化后重新注册管理员并授权（老板用 grant-boss）
docker compose exec api npm run admin -- grant '<openid>'
```

> 重建后基线仅含房间与台板普通用户；旧数据如需保留必须按 SERVER.md 备份恢复流程评估，不得把 `db:reset` 当常规操作。前端与后端需在升级窗口同步发布并回归台板、老板历史、注销/复注册与历史查看。

## 2026-12-19 宿主入口代理保留真实 IPv4/IPv6 地址并记录地址族

本次发布提交：
- 代码、测试与文档：`a68b08a`（`feat(network): 使用宿主入口代理保留真实客户端 IPv4/IPv6 地址`）。
- 发布记录：本次发布记录提交（`docs(release): 记录宿主机入口代理与地址族日志`）。

### 内容与数据影响

- 撤销容器内网 IPv6 方案：当前主机上 Docker IPv6 容器网络存在宿主机到容器的 IPv6 邻居发现问题，导致客户端无法连接且半开连接在管理台长期显示在线。`compose.yaml` 的 `internal` 网络恢复 Docker 默认 IPv4 配置，不要求容器启用 IPv6 或 `ip6tables`；Docker daemon 可使用默认配置。
- 新增 host-network 的 `edge` 服务（`src/edge.ts`、`src/edge-server.ts`）：以 `network_mode: host` 直接监听宿主机 `[::]:35338` 取得客户端真实 IPv4/IPv6 源地址，在连接前写入 PROXY protocol v1 头并转发到只绑定宿主机回环的 `api` 入口 `127.0.0.1:35339`（Compose `ports: "127.0.0.1:35339:35338"`）。`api` 容器不再发布公网 `35338`。
- 入口与业务 TCP：`src/realtime/proxy-protocol.ts` 统一格式化/解析 PROXY protocol v1 并校验地址族；`src/ingress.ts` 在首字节分流前解析并剥离 PROXY 头，支持分片头；原始 TCP 把解析出的真实客户端 IP 交给业务 TCP 记录（`RealtimeServer.acceptConnection` 支持客户端 IP 覆盖），TLS 流转发 Caddy 时继续携带原始 PROXY 头，Caddy 再用解析出的地址覆盖 `X-Forwarded-For`；API 仍只在受信内网/回环代理后读取该头。
- 连接日志新增 `ipVersion` 字段（`4`/`6`，按规范化后的 IP 计算；`/admin/api/connection-logs` 返回同字段），管理台「连接日志」新增「地址族」列显示 IPv4/IPv6，用于区分客户端是经 IPv4 还是 IPv6 连接；原有 IP 列记录完整地址。
- 数据库结构无变化：`db/schema.sql` 未修改，不需要执行 `db:init`、`db:reset:prod -- --yes` 或停机重建。
- 前端小程序无需同步发布，业务协议、DTO 与错误码不变；管理台静态资源随 `api`/`admin` 镜像构建，需重建 `api`、`edge`；启用管理台 profile 时还需重建 `admin` 镜像（`admin` 页面新增地址族列）。Caddy 继续使用已包含内置 `proxy_protocol` 的镜像与当前 `Caddyfile`。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
chmod 600 .env

# 1. 恢复 Docker daemon 默认配置（若之前添加了 ipv6/ip6tables 则删除，保留合法 JSON）
vim /etc/docker/daemon.json
python3 -m json.tool /etc/docker/daemon.json >/dev/null && echo "JSON OK"
# 仅在修改了 daemon.json 时重启 Docker：
# sudo systemctl restart docker

# 2. 重建 api、edge（以及可选的 admin）镜像；确保 Caddy 使用内置 PROXY protocol 版本
docker compose build api edge
# 已启用管理台 profile 时：
# docker compose --profile admin build admin

# 3. 清理旧 IPv6 网络并重建容器（不要使用 -v）
docker compose --profile admin down --remove-orphans
docker network rm backend_internal 2>/dev/null || true
docker compose up -d
docker compose --profile admin up -d

# 4. 验证入口与真实地址
docker compose ps
ss -ltnp | grep -E ':(35338|35339)\b'
curl -fsS https://anglaoworkshop.xyz:35338/healthz
docker compose logs --tail=100 api
docker compose logs --tail=100 caddy
```

- 更新后应满足：`edge` 容器运行且以 host 网络监听宿主机 `35338`；`api` 只发布 `127.0.0.1:35339->35338/tcp`；公网 `35338` 不再由 `api` 容器发布（否则 `edge` 会端口冲突或流量绕过入口代理）。从外网 IPv4 和 IPv6 分别连接后，管理台「连接日志」应显示客户端真实公网地址及「地址族」为 IPv4/IPv6，而不是 `172.x`/`127.0.0.1`。管理台页签需加载重建后的静态页后才会出现「地址族」列。
- 安全组/路由器仍需放行 TCP 35338（IPv4/IPv6 按域名记录）；宿主机需有 IPv6 套接字/路由。宿主机与 Docker 的 IPv6 转发配置可保留，但不再用于容器内网。
- 本次无需数据库初始化/重建，也不需要修改小程序业务协议。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
node --check admin/admin.js
npm test          # 需要独立 PostgreSQL 17 测试库；目标库名必须 _test 结尾
npm run smoke     # 需要独立测试环境与 WX_MOCK 配置
```

- 已验证（开发机，使用环境自带 Node `v24.22.3` 执行等价命令）：`tsc --noEmit`、`tsc -p tsconfig.json` 与 `node --check admin/admin.js` 通过；不依赖数据库的 17 个测试文件共 74 项中 71 项通过、3 项 Windows Unix Socket 用例跳过、0 失败，覆盖 PROXY protocol 格式化/分片解析/非法头、`edge` 真实 IPv4/IPv6 转发、入口解析 PROXY 头后的原始 TCP 真实 IP 与 TLS 上游转发、连接日志 `ipVersion`、部署配置与既有单元测试。
- 未验证（开发机没有 PostgreSQL 17 测试库、Docker 与浏览器自动化）：`npm test` 中依赖数据库的 `test/integration.test.ts`、`npm run smoke`、`docker compose build api edge admin` 实际构建、真实宿主机 host-network `edge` 与 IPv4/IPv6 外部连接、Caddy PROXY protocol 实链路以及管理台「地址族」列的浏览器展示；需在服务器更新后按上述命令确认。

## 2026-12-19 无真实用户成员或无事件的场次结束时删除 session

本次发布提交：
- 代码、测试与文档：`de6d4fc`（`feat(live): 结束无真实用户或无事件的场次时删除 session`）。
- 发布记录：本次发布记录提交（`docs(release): 记录无事件场次结束删除规则`）。

### 内容与数据影响

- `/live/endGame` 的空场次判定从“既无真实用户成员行（`player/onlooker`）也无 `score_events`”改为“没有真实用户成员行（`player/onlooker`）或没有任何事件”：任一条件成立即在同一事务内删除该 session 的成员行与 session，不分配 `completionSeq`、不写个人 feed 与 `live.gameEnded` Outbox，返回 `completionSeq: null`；只有同时存在真实用户成员行（含 `left/kicked` 历史行）和至少一条事件时才冻结为历史。实现位于 `src/services/live-end.ts`，同步更新 `README.md`、`AGENTS.md`、`docs/v5-refactor-contract.md`、`scripts/smoke.ts` 与 `test/integration.test.ts`。
- 结束与给分并发时语义仍按 session 行锁串行：给分先成功则场次有事件并保留历史；结束先成功则场次因无事件被删除，后续给分返回 `205`。
- 数据库结构无变化：`db/schema.sql` 未修改，不需要执行 `db:init`、`db:reset:prod -- --yes` 或停机重建，也不需要迁移历史数据。
- 前端接口字段与协议未变化，但行为变化需前端知悉：有真实用户成员但没有给分/退分事件的场次结束后不再生成历史，也不会收到对应 `live.gameEnded` 推送，`/live/endGame` 返回 `completionSeq: null`；前端应继续按既有可空 `completionSeq` 处理并刷新房间（已按可空处理的版本无需强制同步发布，否则需同步确认）。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main

docker compose build api
docker compose up -d api

curl -fsS https://anglaoworkshop.xyz:35338/healthz
docker compose logs --tail=100 api
```

- 本次只涉及 API 业务逻辑与文档/测试，数据库无结构变更；如服务器同时运行 `admin` profile 管理台，无需重建数据库。
- 可验证：管理员在有真实用户成员但没有给分/退分事件的房间结束对局，应返回 `completionSeq: null`，之后 `/live/getSnapshot` 返回 `205`，管理历史与个人历史不出现该场次。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test          # 需要独立 PostgreSQL 17 测试库；目标库名必须 _test 结尾
npm run smoke     # 需要独立测试环境与 WX_MOCK 配置
```

- 已验证（开发机，使用环境自带 Node `v24.22.3` 执行等价命令）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 通过；不依赖数据库的 15 个测试文件共 67 项中 64 项通过、3 项 Windows Unix Socket 用例跳过、0 失败。
- 未验证（开发机没有 PostgreSQL 17 测试库与 Docker）：`npm test` 中依赖数据库的 `test/integration.test.ts`（已更新空场次、仅真实用户无事件删除、并发结束与保留历史用例）与 `npm run smoke`（已新增“有真实用户但无事件结束删除”冒烟校验）未执行；需在测试环境或服务器更新后执行确认。

## 2026-12-19 修复客户端真实 IP 记录并简化数据库按值筛选

本次发布提交：
- 真实客户端 IP：`3955770`（`fix(realtime): 保留 IPv6 与 TLS 客户端真实 IP`）、`b9b92dd`（`fix(compose): IPv6 内网同时声明 IPv4 子网`）与 `88cae39`（`fix(caddy): 使用内置 PROXY protocol 监听器`）。
- 管理台数据库按值筛选：`58a5cdc`（`refactor(admin): 数据库界面改为按值筛选`）。
- 发布记录：本次发布记录提交（`docs(release): 记录真实客户端 IP 修复与数据库按值筛选`）。

### 内容与数据影响

- 真实客户端 IP：原问题由两处叠加导致。生产域名当前只有 AAAA 记录，客户端经 IPv6 访问 35338；Compose `internal` 网络此前仅启用 IPv4，Docker 发布 IPv6 端口时退回 userland proxy 转发到容器 IPv4，TCP/入口 socket 看到的是 IPv4 桥接网关 `172.18.0.1`；TLS 流再经 `api` 入口转发到 `caddy:443` 时，Caddy 只能看到 `api` 容器地址 `172.18.0.3`。本次在 `compose.yaml` 为 `internal` 网络同时声明 IPv4（`172.30.0.0/24`）与 IPv6（`enable_ipv6: true`、`fd00:6d73:6368::/64` 子网），让 IPv6 发布端口经 Docker NAT 直接映射到容器并保留客户端源地址；入口转发 TLS 时写入 PROXY protocol v1 头；`Caddyfile` 在 443 监听器使用 Caddy 2.7+ 内置的 `proxy_protocol` 监听器包装解析 PROXY protocol，并显式用解析出的客户端地址覆盖 `X-Forwarded-For`；API 的 HTTP/WebSocket 只在直连来源为内网/回环受信代理时读取 `X-Forwarded-For`，从右向左取第一个非代理地址，公网直连忽略该头，IPv4-mapped 地址仍规范化为 IPv4。原始 TCP 直连本就使用 socket 源地址，启用 IPv6 网络后 IPv6 连接同样保留真实源地址。`Dockerfile.caddy` 不引入第三方 `caddy2-proxyprotocol` 插件，避免与 Caddy 内置同名模块重复注册导致构建/运行失败。
- 真实客户端 IP 的运行前提：宿主机 Docker Engine 需启用 IPv6 转发与 `ip6tables`/IPv6 NAT。若 Docker 仍回退到 userland proxy，连接日志会继续显示桥接网关地址；更新后需从外网 IPv6 复测连接日志与 Caddy 日志。该修复不改变小程序协议、DTO 或鉴权语义。
- 管理台数据库页：`POST /admin/api/tables/:table/query` 请求体改为严格 `{pageSize, offset, search?}`，不再接受 `filters`/`sort`（旧字段会返回 422）；`search` 对所有列做不区分大小写、转义 `%`/`_` 的包含匹配，结果按主键升序分页。页面移除筛选列、条件运算符、排序列/方向与条件 chips，只保留单个「筛选值」输入框、每页条数与查询按钮/分页。
- 数据库结构无变化：`db/schema.sql` 未修改，不需要执行 `db:init`、`db:reset:prod -- --yes` 或停机重建。
- 前端小程序不需因本次改动同步发布；管理台静态资源由 `api` 镜像提供，需重建 `api` 镜像；Caddy 需使用新增 PROXY protocol 插件的新镜像。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
chmod 600 .env

# 1. 确认 Docker 支持 IPv6 NAT（不要关闭 ip6tables；必要时在 /etc/docker/daemon.json 保留/设置 "ip6tables": true 后重启 Docker）
docker info | sed -n '1,40p'
# 2. 重建 api（管理台静态页与后端）和带 PROXY protocol 插件的 caddy
docker compose build api caddy
# 3. 应用新网络与镜像（internal 网络 IPv6 配置变化会重建网络；不要使用 -v）
docker compose up -d
# 如 Compose 因已有网络配置不同拒绝重建网络，先停止容器但保留数据卷：
# docker compose down
# docker compose up -d

# 4. 验证：network 有 IPv6 子网；公网健康检查正常
docker network inspect backend_internal --format '{{json .IPAM.Config}}'
curl -fsS https://anglaoworkshop.xyz:35338/healthz
docker compose logs --tail=100 api
docker compose logs --tail=100 caddy
```

- 更新后从外网（IPv6）连接小程序 TCP/WebSocket，并在管理台「连接日志」确认记录的 IP 为客户端公网地址，而非 `172.18.0.1`/`172.18.0.3`。管理台需通过 `docker compose --profile admin build`（或重建 api 后启动 admin profile）加载新数据库页面，验证数据库页只有「筛选值」输入框并按值筛选分页。
- 若宿主机无法提供 IPv6 NAT（Docker 日志或 `docker network inspect` 显示未启用实际 IPv6 端口转发），需先按 Linux/Docker 文档启用 IPv6 与 `ip6tables`；否则发布端口会退回 userland proxy，TCP 路径仍无法得到真实源地址。该环境问题不能通过应用层代码修复。
- 本次无需数据库初始化/重建，也不需要修改小程序业务协议。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
node --check admin/admin.js
npm test          # 需要独立 PostgreSQL 17 测试库；目标库名必须 _test 结尾
npm run smoke     # 需要独立测试环境与 WX_MOCK 配置
```

- 已验证（开发机，使用环境自带 Node `v24.22.3` 执行等价命令）：`tsc --noEmit`、`tsc -p tsconfig.json` 与 `node --check admin/admin.js` 通过；不依赖数据库的 15 个测试文件共 67 项中 64 项通过、3 项 Windows Unix Socket 用例跳过、0 失败，覆盖新增客户端 IP 解析/伪造链测试、入口 PROXY protocol 头测试、部署配置（IPv6 网络、Caddy PROXY/ X-Forwarded-For、管理台移除旧筛选控件）与数据库按值筛选 SQL/前端断言。
- 未验证（开发机没有 PostgreSQL 17 测试库、Docker 与浏览器自动化）：`npm test` 中依赖数据库的 `test/integration.test.ts`（已同步更新为按值筛选调用，但未执行）、`npm run smoke`、`docker compose build caddy` 实际构建、真实 IPv6 Docker 网络下的源地址保留与 Caddy PROXY protocol 解析、管理台数据库页面浏览器展示；需在测试环境或服务器更新后按上述命令确认。

## 2026-12-19 管理台改为仅局域网访问（修正上一发布的管理台公网路径）

本次发布提交：
- 代码、测试与文档：`6aace91`（`fix(admin): 管理台仅绑定局域网地址且不再经公网入口暴露`）。
- 发布记录：本次发布记录提交（`docs(release): 记录管理台仅局域网访问`）。

### 内容与数据影响

- 撤销上一提交 `fb7b29e` 中把 `/admin*` 经公网 35338/Caddy 反代到 `admin:3200` 的做法：`Caddyfile` 只反代小程序业务到 `api:3100`，公网 `https://anglaoworkshop.xyz:35338/admin/` 不再提供管理台页面。
- 管理台改为仅局域网访问：`compose.yaml` 在 `admin` profile 下只把容器 3200 发布到 `${ADMIN_BIND_IP:-127.0.0.1}:${ADMIN_LOCAL_PORT:-9443}:3200`。`.env` 必须把 `ADMIN_BIND_IP` 设为服务器局域网 IPv4 地址（例如 `192.168.1.10`；IPv6 需写成 `[地址]`），不要填 `0.0.0.0`、公网 IP，也不要通过公网反向代理/隧道暴露；未设置时默认只绑定 `127.0.0.1` 作为本机兜底。`ADMIN_LOCAL_PORT` 默认 `9443`。
- 管理台页面访问地址为 `http://<ADMIN_BIND_IP>:<ADMIN_LOCAL_PORT>/admin/`；凭据仍由 `ADMIN_USERNAME`/`ADMIN_PASSWORD_HASH` 独立配置，`ADMIN_DB_WRITES` 默认 `0`，保留同源、CSRF、`HttpOnly`、`SameSite=Strict` 与登录限速；直接局域网 HTTP 访问不设置 `Secure`，经受控 TLS 转发并带 `X-Forwarded-Proto: https` 时自动设置 `Secure`。
- v5 管理台业务数据视图与新增只读接口（总览/对局账本/用户/数据流）不变，仍按上一发布的接口工作。
- 公网唯一入站端口仍为 TCP 35338，`PUBLIC_BASE_URL` 仍为 `https://anglaoworkshop.xyz:35338`；上一发布关于小程序 35338 三通道地址、前端同步要求和微信合法域名核对的说明继续有效。
- 数据库结构无变化：`db/schema.sql` 未修改，不需要 `db:init`、`db:reset:prod -- --yes` 或停机重建。
- 前端小程序无需因本次修正额外改动（仍按上一发布同步到 `:35338`）；只需确保不把管理台地址暴露给小程端或公网。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
chmod 600 .env

# 1. 必须编辑 .env：
#    ADMIN_BIND_IP=<服务器局域网 IPv4，例如 192.168.1.10；不要写 0.0.0.0 或公网 IP>
#    ADMIN_LOCAL_PORT=9443
#    PUBLIC_BASE_URL=https://anglaoworkshop.xyz:35338
vim .env

# 2. 重建镜像（管理台静态页提示更新）并启动/更新服务
docker compose build api
# 已启用管理台 profile 时：
# docker compose --profile admin build
# docker compose --profile admin up -d
docker compose up -d

# 3. 公网 Caddy 移除 /admin 路由（Caddyfile 为挂载文件）
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile

# 4. 验证：管理端口只绑定局域网地址；公网入口不再返回管理台
docker compose ps
ss -ltn | grep -E ':(35338|9443|443)\b' || true
curl -sS -o /dev/null -w '%{http_code}\n' http://<ADMIN_BIND_IP>:9443/admin/
curl -fsS https://anglaoworkshop.xyz:35338/healthz
# 从公网访问 https://anglaoworkshop.xyz:35338/admin/ 应不是管理台页面
```

- 安全组/系统防火墙公网仍只放行 TCP 35338，不要为管理台开放公网端口或 9443；局域网内按需只允许内网网段访问 `ADMIN_BIND_IP:ADMIN_LOCAL_PORT`。
- `ss -ltn` 中管理端口应显示为 `ADMIN_BIND_IP:9443`，不能是 `0.0.0.0:9443`、`*:9443` 或公网 IP；如未设置 `ADMIN_BIND_IP` 会回退到 `127.0.0.1:9443`，此时局域网其他机器无法访问，需正确填写服务器内网地址后执行 `docker compose --profile admin up -d admin`。
- 本次无需数据库初始化/重建，也不需要修改小程序业务协议。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test          # 需要独立 PostgreSQL 17 测试库；目标库名必须 _test 结尾
npm run smoke     # 需要独立测试环境与 WX_MOCK 配置
```

- 已验证（开发机，使用环境自带 Node 执行等价命令）：`tsc --noEmit` 与 `tsc -p tsconfig.json` 退出码 0；`node --check admin/admin.js` 通过；排除 `test/integration.test.ts` 的其余测试 66 项中 63 通过、3 项 Windows Unix Socket 用例跳过、0 失败；其中 `test/deployment-config.test.ts` 已断言 Caddyfile 不再包含 `/admin` 反代、`compose.yaml` 的管理端口只绑定 `${ADMIN_BIND_IP:-127.0.0.1}:${ADMIN_LOCAL_PORT:-9443}:3200`、`.env.example` 配置局域网地址。
- 未验证：真实 PostgreSQL 17 上的 `npm test`（含 `test/integration.test.ts`）、`npm run smoke`、真实 Docker Compose 重建与局域网/公网访问实测、浏览器管理台页面与 `msch_frontend` 同步。发布前需在服务器按上述命令验证管理台仅局域网可达、公网 35338 不提供管理台。

## 2026-12-19 Web 管理台 v5 数据流重构与仅 35338 入站

本次发布提交：
- 代码、测试与文档：`fb7b29e`（`refactor(admin): 重构 v5 管理台数据视图并收敛 35338 单端口入站`）。
- 发布记录：本次发布记录提交（`docs(release): 记录管理台 v5 数据流重构与 35338 单端口入站`）。

### 内容与数据影响

- 管理台业务视图重构：新增只读接口 `GET /admin/api/overview`（业务计数、schema 基线、stream 游标、房间与进行中对局）、`GET /admin/api/sessions`（`roomNo/userId/search/beforeCompletionSeq/limit`，返回房间选项、进行中对局与历史对局）、`GET /admin/api/sessions/:id`（session 摘要、全部成员行及派生标记、计分事件账本、个人 feed 事件、历史可见性、Outbox）、`GET /admin/api/users`（`search/includeDeleted/limit/offset`，按 v5 口径统计已完成场次/累计分数/进行中场次/语音缓存/最近参与）、`GET /admin/api/users/:id`（用户资料、语音缓存、参与场次、个人 feed）与 `GET /admin/api/data-flow`（stream 游标、feed/visibility/outbox 流水与全局最近计分事件）。这些接口均要求管理台登录会话，读事务使用 `REPEATABLE READ READ ONLY` 和 5 秒语句超时，只读、不提供任意 SQL。
- 管理台页面改为「运行总览 / 对局与账本 / 用户 / 数据流 / 连接日志 / 数据库 / 修改记录」七个栏目：总览展示业务数据概览与房间/进行中对局；对局页支持按房间、用户、对局 ID/名称/房主筛选，查看成员行（含离桌/被踢历史行）、give/refund 事件及退款引用、feed、可见性与 Outbox；用户页支持搜索、查看语音缓存与参与场次，并复用既有 `/admin/api/tables/users/update` 白名单昵称修改（仍要求 `ADMIN_DB_WRITES=1`、`xmin` 行版本与 CSRF）；数据流页展示完整流水线；对局/数据流/总览/连接日志在页签可见时约每 5 秒刷新。原主机、网络、API/PG、在线用户流量与语音缓存区块保留。
- 部署入口收敛为唯一入站 TCP `35338`：`compose.yaml` 只让 `api` 发布宿主机 `35338:35338`，`caddy`、`admin`、`db` 均不再发布宿主机端口；`Caddyfile` 在容器内 443 上把 `/admin*` 反代到 `admin:3200`，其余路径仍反代 `api:3100`；35338 的 TLS 流入仍由 `api` 入口按首字节转发到 `caddy:443`。`PUBLIC_BASE_URL` 默认改为 `https://anglaoworkshop.xyz:35338`。移除 `ADMIN_LOCAL_PORT` 及管理台宿主机回环映射。
- 管理台经 Caddy HTTPS 转发时（`X-Forwarded-Proto: https`）会话 Cookie 自动附加 `Secure`，本地 HTTP 开发仍不设置 `Secure`；保留 `HttpOnly`、`SameSite=Strict`、同源 Origin、CSRF 与登录限速。
- 数据库结构无变化：`db/schema.sql` 未修改，不需要执行 `db:init`、`db:reset:prod -- --yes` 或停机重建。管理台新接口读取现有 v5 基线表；如数据库仍为旧 v4 结构，应先按上一发布记录完成 v5 升级。
- 前端同步：**必须同步发布**或至少同步更新部署配置，因为服务器不再发布 443。小程序生产配置需改为 `WS_URL=wss://anglaoworkshop.xyz:35338/ws`、`HTTP_BASE_URL=https://anglaoworkshop.xyz:35338`、`STATIC_BASE=https://anglaoworkshop.xyz:35338/static`，TCP 仍为 `anglaoworkshop.xyz:35338`；微信公众平台合法域名需按实际支持方式配置并真机验证。后端返回的头像等静态 URL 将带 `:35338`。小程序业务协议、DTO 与错误码本身不变（仍为 `protocolVersion: 5`）；详见 [docs/frontend-v5-migration-report.md](docs/frontend-v5-migration-report.md) 第 13 节。
- 管理台不发布宿主机端口后，只能经 `https://anglaoworkshop.xyz:35338/admin/` 访问；启用 `admin` profile 前该路径无上游。管理台凭据仍独立于小程序，`ADMIN_DB_WRITES` 默认 `0`。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：拉取并构建包含新管理台页面的镜像
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
chmod 600 .env

# 1. 必须更新 .env：PUBLIC_BASE_URL 带 :35338；可删除 ADMIN_LOCAL_PORT
#    PUBLIC_BASE_URL=https://anglaoworkshop.xyz:35338
vim .env

# 2. 重建镜像与容器（api 镜像同时包含管理台静态页与进程）
docker compose build api
# 已启用管理台 profile 时：
# docker compose --profile admin build

# 3. 让 Compose 移除 caddy/admin 的宿主机端口映射并应用新镜像/环境
docker compose up -d
# docker compose --profile admin up -d
docker compose ps

# 4. 验证：宿主机只发布 35338，HTTPS/WSS/健康检查均走 35338
docker compose run --rm --no-deps api npm run db:check:prod
curl -fsS https://anglaoworkshop.xyz:35338/healthz
# 启用管理台后访问 https://anglaoworkshop.xyz:35338/admin/ 验证登录与各数据页
```

- 安全组/系统防火墙只保留 TCP 35338 入站，确认已关闭 443、9443 等旧入口；不要为管理台额外映射端口。`Caddyfile` 为只读挂载，`docker compose up -d` 会重建容器并加载新配置。
- 本次无需数据库初始化/重建，也无需修改 `db/schema.sql`；`db:check:prod` 仅做只读校验。不要对生产执行 `db:reset:prod -- --yes`。
- 若服务器 `.env` 仍保留旧 `PUBLIC_BASE_URL=https://anglaoworkshop.xyz`，会覆盖 Compose 新默认值并导致头像 URL 仍指向 443，务必改为带 `:35338` 的值。
- 小程序侧需同步改为 35338 后重新发布；仅更新后端而不更新小程序会导致旧地址（443）无法访问。旧 v4 协议客户端仍会被 `close 4402` 拒绝。
- 管理台启用后首次登录与数据页为真实浏览器手工验证项；`ADMIN_DB_WRITES` 非必要保持 `0`。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test          # 需要独立 PostgreSQL 17 测试库；目标库名必须 _test 结尾
npm run smoke     # 需要独立测试环境与 WX_MOCK 配置
```

- 已验证（开发机，使用环境自带 Node 执行等价命令；环境 PATH 无 `node`/`npm`）：`tsc --noEmit`（类型检查）与 `tsc -p tsconfig.json`（构建）退出码 0；`node --check admin/admin.js` 退出码 0；管理台 HTML/JS 元素 ID 引用检查无缺失。
- 已验证（不依赖数据库的测试）：排除 `test/integration.test.ts` 后运行其余全部测试文件，管理台前后端/数据浏览/部署配置等用例通过；其中本次新增 `test/admin-explorer-unit.test.ts`（模拟数据库验证总览、对局详情、用户目录与数据流聚合）与 `test/deployment-config.test.ts`（仅发布 35338、Caddy `/admin*` 路由、`.env.example` 地址）全部通过，3 个 Windows Unix Socket 平台用例跳过。随后对 `admin-explorer-unit`、`admin-security`、`deployment-config` 复跑仍通过。
- 未验证：真实 PostgreSQL 17 上的 `npm test`（含 `test/integration.test.ts` 与新增管理台查询在真实 v5 schema 上的执行结果）、`npm run smoke`（含管理台可选链路与新数据接口断言）、真实浏览器管理台页面、`docker compose` 重建与 35338 单端口 TLS/WSS/HTTP/TCP 真机联调、微信公众平台带端口合法域名配置、`msch_frontend` 同步改造。开发机无 PostgreSQL 17 测试库、Docker/Caddy 与真实小程序，本次不得宣称已完成真实数据库集成测试或线上冒烟；发布前需在独立测试环境重跑 `npm test`、`npm run smoke` 并补记真实结果。

## 2026-12-19 桌次中心破坏性重构：协议 v5 与单基线事件账本数据库

本次发布提交：
- 代码、测试与文档：`7584d9d`（`refactor(core): 桌次中心重构与协议 v5`）。
- 发布记录：本次发布记录提交（`docs(release): 记录桌次中心重构与协议 v5`）。

### 内容与数据影响

#### 破坏性数据模型与数据库重建

- 数据库改为**单一基线 `db/schema.sql`**：删除 `migrations/` 顺序迁移链、`desk.schema_migrations` 与全部旧 `001`–`009` 迁移文件；Docker 镜像改为复制 `db/`，不再复制 `migrations/`。新增 `scripts/db.ts` 与 npm 脚本：`db:init`（仅允许空 `desk` schema，写 `desk.schema_meta`）、`db:reset`（必须显式 `--yes`，`DROP SCHEMA desk CASCADE` 后按基线重建）、`db:check`（比较 `schema_meta` 的版本与校验和），以及对应编译产物变体 `db:init:prod`、`db:reset:prod`、`db:check:prod`。当前基线 `schema_meta.version=1`、`checksum` 为 `db/schema.sql` 的 SHA-256。
- 表结构改为「桌次（session）中心」：`sessions` 同时承载进行中牌桌（`status=1`）与已结束历史（`status=2`），历史直接复用同一份 `session_members` 与 `score_events` 事件账本，不再复制 `history_games/history_members/history_records`，不再生成或校验 `contentHash`，不再维护 `recordCount`/`records`。旧 `live_*`、`history_*` 表与 legacy 表均不再存在。
- 新表：`rooms`（`room_no, label, enabled`，基线初始化 1/2/3 号桌大房/小房/四楼；业务按表读取与校验，不再写死 1–3）、`sessions`、`session_members`、`score_events`、`session_feed_events`、`session_visibility`、`session_stream_state`、`outbox_messages`（`session_id` 取代 `game_id`）、`user_voice_clips`、`admin_audit_log`、`schema_meta`；`users` 删除 `province/city/is_disable_recover`，并改用 `created_at/updated_at`。
- 成员与账本语义：`session_members.id` 即对外 `memberId`，是成员唯一标识；`kind` 为 `player/onlooker/taiban/virtual`，`state` 为 `active/left/kicked`；台板/虚拟成员 `user_id=null`，不再依赖固定 `userId`。同一用户离桌后重入会新建成员行，旧行保留 `state='left'` 与旧分数；`/live/join` 复用活动成员、被踢者返回 `205`、否则新建成员行。`score_events` 只追加、不更新、不删除，成员分数由事件求和得到，不再存储 `total_score`、`sbs/sas/rbs/ras`、`is_refunded`；给分/退分均必填 `opId`，`(session_id, actor_user_id, op_id)` 与 `refund_of` 唯一，退分追加反向 `refund` 事件且原 give 事件不变；重复请求返回原结果并标记 `duplicate: true`。数据库触发器/外键继续拒绝修改已结束 session、已结束 session 的成员与事件、`score_events` 更新/删除/截断与 `session_feed_events` 变更。
- **数据丢失边界**：v4→v5 不提供旧用户、进行中场次、历史或流水的搬运/导入脚本，v5 不读取旧 v4 表结构。生产升级必须先停机并完成可恢复的离机备份，再执行 `db:reset:prod -- --yes` 把 `desk` schema 重建为空 v5 基线；旧用户、场次、历史、成员、流水、可见性与旧管理员全部丢弃。自动备份卷只保留最近 3 份，升级后新备份会滚动覆盖旧备份，因此升级前必须把 v4 备份复制到服务器之外并验证可读取；如需回退 v4，只能同时恢复该旧备份并部署旧版代码。
- 测试保护：集成测试/测试辅助代码启动前必须校验目标数据库名以 `_test` 结尾（默认 `moshang_test`），否则拒绝运行；测试每次 `DROP SCHEMA desk CASCADE` 后用 `db/schema.sql` 重建。`db:init` 仅允许空 `desk` schema；`db:reset` 没有 `--yes` 直接拒绝，不做交互确认；生产只允许在停机、备份并验证后执行 `db:reset:prod -- --yes`。

#### 协议 v5、DTO 与接口变更

- 持久连接协议升级为 `protocolVersion: 5`：WebSocket/TCP 的 `req`/`res`、`auth`/`authOk`、`ping`/`pong`、`close`、全部业务推送与 Outbox `live.gameEnded` 均使用 v5；旧 v4 帧在握手/认证/请求时先收到 `close` 帧（`4402`）再被关闭，token 无效仍为 `4401`。HTTP 回退 `/api/v1<path>` 与事件轮询 `/api/v1/events/poll` 保留，轮询返回的推送帧同样为 v5。
- 删除接口与字段：删除 `/user/closeRecover`、`/live/getCurrent`；公开方法只剩 `/user/login`、`/user/register`；`/user/register` 只接收 `{nickname, code}`；`/user/updateUserInfo` 只接收 `{nickname}`，头像只由 `/user/uploadAvatar` 更新（返回 `{url}` 并清理旧头像）；用户对象固定为 `{_id, nickname, avatarUrl, role}`，不再有 `province/city/isDisableRecover`；管理台 `users` 只允许修改 `nickname`。其余业务路径保留，响应里的 `gameId` 仍表示 session id。
- 统一 DTO：`MemberDto` 使用 `memberId`、`userId`（可空）、`kind`、`state`、`score`、`isMaster/isAdmin/isOnlooker/isVirtual/isTaiBan/isActive/isParticipant`、`joinedAt/leftAt`；`ScoreEventDto` 使用 `eventId`（十进制字符串）、`kind`、`fromMemberId`、`toMemberId`、`amount`、`refundOf`、`actorUserId`、`opId`、`createdAt`。`LiveSnapshot` 以 `members: MemberDto[]`、`events: ScoreEventDto[]`、`eventCount`、`taiBanHadEvent`、`canBeKickOutMemberIds` 替代旧 `records/recordsLength/isTaiBanHadRecord/canBeKickOutIds`；`isShowRevokeBtn` 仅当查看者为管理员、session 进行中且存在尚未被 refund 的 give 事件时为 `true`。`eventCount` 为 give+refund 事件总行数。
- 给分/退分：`/live/giveScore` 入参改为 `{gameId, receiverMemberId, score, opId}`（旧 `receiverId` 移除，`opId` 必填）；`/live/refundScore` 入参改为 `{gameId, eventId, opId}`（旧 `recordId` 移除，`opId` 必填，`eventId` 为原 give 事件）。响应与 `live.scores` 推送共用 `{gameId, revision, cause, scores: [{memberId, score}], event, eventCount, taiBanHadEvent}`；响应额外含 `duplicate` 与 `isShowRevokeBtn`，推送不含这两个查看者字段。给分/退分响应体与推送使用同一份增量数据。
- 其他 Live 入参：`/live/setOnlookers` 改为 `{gameId, toOnlookerMemberIds, toPlayerMemberIds}`（成员 `memberId` 数组，旧 `isOnlooker/notOnlooker` 移除）；`/live/kickMembers` 改为 `{gameId, memberIds}`（旧 `kickIdArr` 移除）；`/live/shiftMaster` 的 `newMasterId` 为活动真实管理员成员的用户 id；`/live/startRoom` 校验 `desk.rooms` 存在且启用，创建新 session 并带默认活动台板成员；`/live/endGame` 对既无真实用户成员行也无事件的 session 删除之并返回 `completionSeq: null`，否则只冻结 session、写个人 feed 事件与 Outbox，不复制历史。
- 历史 schema 2：`HISTORY_SCHEMA_VERSION = 2`、`HISTORY_FEED_SCHEMA_VERSION = 2`。`HistoryDetail` 为 `{schemaVersion: 2, gameId, roomNo, gameName, startedAt, completionSeq, finalRevision, endedAt, participantCount, eventCount, members, events}`，不再含 `contentHash/recordCount/records`；`/history/getGame` 仅参与者（真实用户成员行，含 `left/kicked` 历史行）可读；`/history/sync` 的 `game_completed` payload 改为 `{gameId, completionSeq, roomNo, gameName, endedAt, finalRevision, participantCount, eventCount, myFinalScore}`，隐藏/恢复 payload 仍为 `{gameId, visible}`。`myFinalScore` 与 `userScore` 为该用户在 session 内所有参与者成员行分数之和；`participantCount` 为参与者成员行数（重入多行分别计数）。
- 管理历史：`/admin/history/list` 列表项改为 `{gameId, completionSeq, roomNo, gameName, startedAt, endedAt, finalRevision, participantCount, eventCount, userScore, members}`，不含 `contentHash/recordCount`；`members` 为 `MemberDto[]`（全部成员行，含重入历史行）；管理员详情即 `HistoryDetail`；`userId/minScore/maxScore` 按该用户在该 session 所有参与者成员行分数之和筛选；`/admin/history/users` 的 `totalNum` 按有该用户参与者行的已完成 session 数（`DISTINCT session`）统计，`totalScore` 按参与者成员行分数之和统计。管理员身份仍以 `desk.users.openid` 定位、`role` 从数据库读取，撤销后立即生效。
- 推送帧：`live.scores` 为 `{type, protocolVersion: 5, gameId, revision, cause, scores, event, eventCount, taiBanHadEvent, serverTime}`；`live.structureChanged`/`live.kicked` 为 `{type, protocolVersion: 5, gameId, revision, serverTime}`；`live.gameEnded` 为 `{type, protocolVersion: 5, gameId, revision, completionSeq, serverTime}`。`live.gameEnded` 只触发历史同步，`live.kicked` 要求被踢者离开房间，结构变化仅推送刷新信号。
- 语音接口路径与 `{gameId, dialect}` / `{gameId, userId, dialect}` 不变，访问检查改查新表，`/voice/getRoomVoices` 只返回当前在座可计分普通成员（活动 `player`）的 `userId/nameHash/available`，`/voice/getClip` 返回仍按 `userId`。

#### 前端必须同步发布

- 本次是后端协议与业务契约的破坏性升级：旧 v4 小程序在 v5 后端上会收到 `close 4402`，无法继续使用；必须与前端 v5 同窗口切换。上线顺序为：服务器停机备份 → 执行 v5 数据库重建 → 启动 v5 API → 立即发布并验证 v5 小程序。旧版前端不需要也不能单独连接 v5 后端。
- 前端改造报告见 [docs/frontend-v5-migration-report.md](docs/frontend-v5-migration-report.md)，至少覆盖：协议版本 5，本地缓存/离线格式版本建议由 `1` 升到 `2`（按用户与格式版本隔离、持久缓存、`invalid`/epoch/`pendingOps`、缓存失效与刷新、冷启动/前台/重连/各推送/轮询 `reset`/登录登出）；`records→events`、`totalScore/finalScore→score`、`contentHash/recordCount` 移除、历史 schema 2、推送帧字段；成员以 `memberId` 标识（同一用户在同一场次可能因离桌重入拥有多个成员行，旧行保留）、台板/虚拟成员 `userId` 为 `null`；给分/退分必填 `opId` 且退分传 `eventId`；头像只能通过 `/user/uploadAvatar` 更新；`/live/getCurrent` 改 `/live/getMyRooms`，不依赖 `adminIds`/`isMaster` 等前端自算；乐观更新必须按 `revision` 单调合并并以服务端绝对 `scores` 校准；多设备与重连后的收敛策略；迁移步骤与回归测试清单。
- 前端仓库 `msch_frontend` 独立发布，本次后端改动不修改前端仓库；前端仓库的 `docs/backend-api.md` 由前端仓库自己的会话同步更新。注意 `/user/login` 响应仍为 `{jwttoken, memberId}`，其中 `memberId` 是历史字段名、值等于用户 `_id`（账号 id），不是场次成员 `MemberDto.memberId`；场次成员身份以 `/live/join` 或快照/历史中的 `memberId` 为准。

### 推送与服务器更新命令（维护者手动执行）

本次为破坏性升级，`db:reset:prod -- --yes` 会清空全部旧数据；**未完成可恢复离机备份与验证前不得执行**。更完整的首次部署、回滚与恢复说明见 [SERVER.md](SERVER.md) 第 4、5 节。

```bash
# 本地：推送（本次提交不自动推送）
git push origin main

# 服务器：拉取并构建 v5 镜像（此时不要启动新 api）
cd /home/anglao/msch_backend
git status --short
git pull --ff-only origin main
chmod 600 .env
docker compose build api
# 已启用管理台 profile 时取消下面两行注释：
# docker compose --profile admin build
# docker compose --profile admin up -d

# 停机并做可恢复的离机备份（必须在服务器之外保留并验证副本）
docker compose stop api caddy backup
install -d -m 700 /home/anglao/msch-backups
backup="/home/anglao/msch-backups/moshang-pre-v5-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T db pg_dump -U moshang -d moshang -Fc > "$backup"
docker compose exec -T db pg_restore --list < "$backup" > /dev/null
ls -lh "$backup"
# 将 "$backup" 复制到另一台机器/对象存储并确认可读取；仅留在本机不算可恢复备份
# 如还需保留升级前自动备份卷内容，先按 SERVER.md 5.1 复制到宿主机目录再离机保存

# 用新镜像重建空 v5 数据库并校验（破坏性；没有 --yes 直接拒绝；不会自动备份）
docker compose run --rm --no-deps api npm run db:reset:prod -- --yes
docker compose run --rm --no-deps api npm run db:check:prod

# 启动并验证
docker compose up -d
docker compose ps
docker compose logs --tail=100 api backup
curl -fsS https://anglaoworkshop.xyz/healthz

# 新库没有管理员：管理员微信注册后按 openid 授权
docker compose exec api npm run admin -- grant '<openid>'
```

- 首次部署（空 `pgdata` 数据卷）不使用 `db:reset:prod`，改为 `docker compose run --rm --no-deps api npm run db:init:prod`，再执行 `db:check:prod` 和 `docker compose up -d`。
- 本次无新增必填环境变量、无 Caddyfile 必改项；构建镜像即可。未启用管理台 profile 时跳过管理台相关命令。API 重启后既有连接由客户端重连机制恢复；协议 v4 客户端会被 `4402` 拒绝，请在升级窗口立即发布并验证 v5 小程序。
- 旧 v4 数据没有自动搬运：如需留档，保留升级前离机备份离线存放；v5 不可直接读取该备份。回退 v4 只能恢复升级前备份并部署旧版代码，恢复后写入的 v5 数据会丢失。
- `db:reset`/`db:reset:prod` 没有 `--yes` 会直接拒绝，生产只允许停机、完成并验证离机备份后执行。不要手工修改 `desk.schema_meta`，也不要把旧 `migrate` 命令用于本次或后续部署。

### 验证步骤与本次结果

```bash
npm run typecheck
npm run build
npm test          # 需要独立 PostgreSQL 17 测试库；目标库名必须 _test 结尾
npm run smoke     # 需要独立测试环境与 WX_MOCK 配置
npm run db:check  # 本地库基线校验；生产环境用 db:check:prod
```

- 已验证（开发机，随环境 Node `v24.22.3`；通过其自带的 `tsc`/`tsx` 直接执行等价命令，环境 PATH 中无 `node`/`npm` 命令）：`tsc --noEmit`（类型检查）与 `tsc -p tsconfig.json`（构建）均退出码 0。文档 `AGENTS.md`、`README.md`、`SERVER.md`、`RELEASE.md` 与 `docs/frontend-v5-migration-report.md` 已按 v5 契约更新并完成文档自检，清除了当前操作指南中的旧迁移链/v4 描述（历史发布记录除外）；文档自检不能替代真机验证。
- 已验证（开发机，临时嵌入式 PostgreSQL 引擎 PGlite 0.6.3 通过 TCP `127.0.0.1:55432` 提供，仅用于本次验证，不是仓库依赖）：`db/schema.sql` 在新库可执行，`db:reset` 无 `--yes` 拒绝、`db:reset --yes` 重建、`db:check` 通过、`db:init` 可在无 schema 时初始化且非空 schema 拒绝；旧表/旧字段不存在；约束/触发器拒绝修改历史账本与已结束 session。集成测试共 `25` 项：排除 3 项需要真实并发事务阻塞语义的用例后，连同全部单元测试共 `83` 项，`80` 通过、`3` 项 Windows Unix Socket 平台用例跳过、`0` 失败；`并发结束只产生一条 completionSeq 与一组 feed/outbox…` 单独实跑通过；`eventSeq 由 session_stream_state 行锁…` 与 `getSnapshot 在单一 REPEATABLE READ…` 两项在 PGlite 单后端下阻塞连接池，**未在本次验证通过**。由 API（tsx 启动）+ PGlite 运行 `scripts/smoke.ts` 退出码 0，覆盖 TCP/WebSocket v5 帧与关闭码、鉴权、HTTP 回退/事件轮询、注册/登录/头像、房间/成员 `memberId`、给分退分与幂等、`live.scores/live.gameEnded` 推送、Outbox、历史 schema 2 同步与可见性、权限与踢人；管理台数据库直接经真实新 schema 验证了只允许改 `nickname`、版本冲突、审计及非白名单拒绝；可选管理台冒烟因未配置独立管理进程与 Unix Socket 跳过。
- 未验证：真实 PostgreSQL 17 服务/Docker Compose 上的完整 `npm test`（尤其上述 2 项行锁/事务隔离并发用例）、`db:init:prod`/`db:reset:prod` 容器执行、`npm run smoke` 的管理台可选链路（API 指标 Unix Socket）、真实浏览器管理台、Compose 构建、生产备份/恢复与 v4→v5 切换演练、真实微信 `jscode2session`/官方小程序码、`msch_frontend` 实际编译与真机联调。**本次不得宣称已在真实 PostgreSQL 17 上通过完整 `npm test` 或真实三通道冒烟**；发布前必须在独立 PostgreSQL 17 测试库重跑完整 `npm test` 和独立测试环境冒烟，补记真实结果后再推送上线；如失败先修复。
- 发布前补记要求：在独立 PostgreSQL 17 测试库执行 `npm test`（确认 `_test` 保护生效）、在独立测试环境执行 `npm run smoke`，并记录真实结果；如任一失败，不得推送或上线，修复后再补记。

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
