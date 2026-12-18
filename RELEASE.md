# 服务器后端更新记录

本仓库为独立后端仓库 `msch_backend`；服务器部署、更新、备份与恢复、凭据轮换和故障排查以 [SERVER.md](SERVER.md) 为准。拆分前合并仓库时期的历史发布记录见 [docs/legacy-release-notes.md](docs/legacy-release-notes.md)。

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
cd /home/anglao/moshang_backend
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
cd /home/anglao/moshang_backend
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
cd /home/anglao/moshang_backend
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
cd /home/anglao/moshang_backend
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
cd /home/anglao/moshang_backend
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
cd /home/anglao/moshang_backend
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
- 服务器部署目录由 `/home/anglao/moshang/backend`（旧合并仓库）调整为 `/home/anglao/moshang_backend`（本仓库根目录），切换步骤见下方命令。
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

git clone git@github.com:AngLao/msch_backend.git /home/anglao/moshang_backend
cp /home/anglao/.moshang-backend.env.bak /home/anglao/moshang_backend/.env
chmod 600 /home/anglao/moshang_backend/.env
cd /home/anglao/moshang_backend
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
cd /home/anglao/moshang_backend
npm run typecheck && npm run build
npm test          # 需要 PostgreSQL 17 测试库（TEST_DATABASE_URL）
docker compose ps
curl -fsS https://anglaoworkshop.xyz:8443/healthz
```

- 本次拆分已验证（开发机）：`npm run typecheck`、`npm run build` 通过；前端 `npm run check` 通过。
- 未验证（开发机无 PostgreSQL 测试库、未操作生产服务器）：`npm test` 集成测试、`npm run smoke`、服务器上的 Compose 切换与数据卷沿用验证；发布前由维护者按 SERVER.md 完成备份并在服务器逐项确认。
- 切换后重点确认：`desk` 中用户、进行中对局与历史数据仍在；头像/语音静态文件仍可访问；WebSocket v2 正常；原 `backend_*` 数据卷未被替换为空卷。
