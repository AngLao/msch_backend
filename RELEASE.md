# 服务器后端更新记录

本仓库为独立后端仓库 `msch_backend`；服务器部署、更新、备份与恢复、凭据轮换和故障排查以 [SERVER.md](SERVER.md) 为准。拆分前合并仓库时期的历史发布记录见 [docs/legacy-release-notes.md](docs/legacy-release-notes.md)。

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
