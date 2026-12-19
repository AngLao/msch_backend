# 陌上茶话 · 后端 Agent 入口（msch_backend）

完整开发规范、运维与契约文档统一维护在 `workflow` 仓库；本仓库只保留 `README.md` 与本入口。以下权限为长期有效，无需每次向用户申请。

## 工作区与读写权限

- 源码：可自由修改当前 `msch_backend` 仓库。
- 文档：可自由读写 `../workflow-backend/docs/backend/**`（位于 `backend` 分支 worktree）与 `../workflow-backend/inbox/backend/**`。
- 共享状态：可自由只读 `../workflow/docs/sync/**`（`main` 上的状态快照与对账表）、`../workflow/docs/contracts/**`、`../workflow/docs/releases/**`，以及前端契约 `../workflow-frontend/docs/frontend/backend-api.md`（只读参考）。
- 禁止：读写任何 `archive/` 目录（`../workflow/archive/`、各 worktree 的 `archive/`）；修改 `docs/frontend/**`、对方分支、`workflow` 的 `main` 分支或前端仓库 `../Score`（除非用户明确扩大授权）。

## 必读文档

- 完整后端规范：`../workflow-backend/docs/backend/development-standards.md`
- 服务器部署、更新、数据库、备份恢复：`../workflow-backend/docs/backend/SERVER.md`
- 后端发布记录：`../workflow-backend/docs/backend/RELEASE.md`
- 前端维护的接口契约：`../workflow-frontend/docs/frontend/backend-api.md`
- 协同与评审流程：`../workflow/docs/workflow/collaboration-and-ownership.md`、`../workflow/docs/workflow/branching-and-merge.md`
- 端到端任务：使用 `../workflow/docs/contracts/` 中的 CHG；完成后写回执 `../workflow-backend/inbox/backend/<CHG-ID>.md`

## 关键门禁与自动化

```bash
npm run typecheck
npm run build
npm test          # 仅保留 db-safety / domain / deployment-config 三个最小测试（不需要数据库）
npm run smoke     # 可选：发布前人工检查
```

- **测试策略**：开发尽可能精简测试，验收以用户真机实测为主（详见 `../workflow-backend/docs/backend/development-standards.md` 2.6 与 CHG-20261219-002）；测试仅保留 `test/db-safety.test.ts`、`test/domain.test.ts`、`test/deployment-config.test.ts`，不再为普通改动补充大型集成/模拟测试；交付必须如实记录真机实测结果与未验证项。
- 数据库唯一结构真相为 `db/schema.sql`（无迁移链）；`db:reset`/`db:reset:prod` 为破坏性操作，必须先停机并完成可恢复离机备份，禁止当常规检查。
- 禁止提交 `dist/`、`node_modules/`、`.env`、密钥、日志；遵循 Conventional Commits；禁止 force push。
- 首次克隆执行 `npm run setup:hooks` 启用 `.githooks/post-commit`：提交后自动 `git push origin <当前分支>` 到 GitHub（不 force；失败只警告；`AUTO_PUSH=0` 可临时关闭）。
- 推送触发 GitHub Actions `.github/workflows/ci.yml`（Node 26：typecheck/build/最小 `npm test`，不需要 PostgreSQL service）。GitHub 上只有后端源码流水线；服务器部署仍由维护者按 `SERVER.md` 手动执行。
- 文档改动提交到 `backend` 分支（在 `../workflow-backend` 内提交），不得直接改 `main`；禁止读写 `archive/`。
- 交付说明必须如实写明已验证与未验证项。
