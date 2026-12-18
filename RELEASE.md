# 服务器后端更新记录

本仓库为独立后端仓库 `msch_backend`；服务器部署、更新、备份与恢复、凭据轮换和故障排查以 [SERVER.md](SERVER.md) 为准。拆分前合并仓库时期的历史发布记录见 [docs/legacy-release-notes.md](docs/legacy-release-notes.md)。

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
