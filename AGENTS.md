# 陌上茶话 · 后端 Agent 入口（msch_backend）

本仓库只保留精简入口；**完整开发规范、契约、运维与发布文档统一位于同步文档仓库 `workflow`**（本地同级目录 `../workflow/`）。

## 工作区边界

- 默认只能查阅、修改当前 `msch_backend` 工作区；读取或写入 `../workflow/`、前端仓库 `../Score/` 或其他路径前，必须由用户在当前会话中明确授权。
- 未经授权不得修改前端仓库；即使获授权读取/写入 `workflow`，也不得直接修改前端契约正文（由前端在 `frontend` 分支维护），需要对方配合时写提案或回执。

## 必读约束（按需读取，完整内容以 `workflow` 为准）

- 后端完整开发规范：`../workflow/docs/backend/development-standards.md`
- 服务器部署、更新、数据库、备份与恢复：`../workflow/docs/backend/SERVER.md`
- 后端发布记录与前端同步要求：`../workflow/docs/backend/RELEASE.md`
- v5 重构内部契约背景：`../workflow/docs/backend/v5-refactor-contract.md`
- 前端维护的接口契约：`../workflow/docs/frontend/backend-api.md`
- 分支/合并/协同/CI-CD：`../workflow/README.md`、`../workflow/docs/workflow/branching-and-merge.md`、`../workflow/docs/workflow/ci-cd.md`
- 契约提案、发布协同单、状态对账：`../workflow/docs/contracts/`、`../workflow/docs/releases/`、`../workflow/docs/sync/`、`../workflow/STATUS.md`

## 关键门禁（完整规则见上述规范）

```bash
npm run typecheck
npm run build
npm test          # 需要 PostgreSQL 17 测试库，库名必须以 _test 结尾
npm run smoke     # 需要可用的独立测试环境与 WX_MOCK 配置
```

- 数据库结构唯一真相为 `db/schema.sql`（无顺序迁移链）；`db:reset`/`db:reset:prod` 为破坏性操作，生产必须先停机并完成可恢复离机备份，禁止把 `db:reset` 当常规检查。
- 禁止提交 `dist/`、`node_modules/`、`.env`、密钥、日志；提交遵循 Conventional Commits；禁止 force push。
- 文档迁移后，修改代码/接口/运维配置只更新 `workflow` 中对应文档（经授权或写回执 `inbox/backend/`），本仓库不再新增其他文档文件。
- 提交后自动推送：首次克隆执行 `npm run setup:hooks` 启用 `.githooks/post-commit`（自动 `git push origin <当前分支>`，不 force；设置 `AUTO_PUSH=0` 可临时关闭）。推送触发 `.github/workflows/ci.yml` 运行 typecheck/build/test；服务器部署仍由维护者按 `docs/backend/SERVER.md` 手动执行。
- 交付说明必须如实写明已验证与未验证项。
