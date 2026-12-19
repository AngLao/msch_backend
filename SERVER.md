# 陌上茶话 · 服务器后端维护手册

更新日期：2026-12-19

本文是 `msch_backend` 仓库对应的服务器部署、日常更新、数据库初始化/重置、备份与恢复、凭据轮换和故障排查的统一入口。本机开发与接口说明见 [README.md](README.md)；本次协议 v5 与单基线数据库重构的内部契约见 [docs/v5-refactor-contract.md](docs/v5-refactor-contract.md)，前端同步改造要求见 [docs/frontend-v5-migration-report.md](docs/frontend-v5-migration-report.md)，具体运维以本文和仓库实际配置为准。前端小程序位于独立仓库 `msch_frontend`，不在本仓库部署范围内。

以下命令默认由具备 Docker 权限、并能写入 `/home/anglao/msch_backend` 与 `/home/anglao/msch-backups` 的部署用户执行；权限不足时只对相应命令使用 `sudo`。

若文档与 `compose.yaml`、`Caddyfile`、`Dockerfile*`、`.env.example` 或前端仓库 `msch_frontend` 的域名配置不一致，以仓库实际配置为准，并同步修订本文。每次具体发布记录见 [RELEASE.md](RELEASE.md)。

## 1. 部署拓扑与固定约定

```text
微信小程序
   唯一公网入站 TCP 35338（edge 服务以 host 网络直接监听 IPv4/IPv6 双栈）
   │ PROXY protocol v1（真实客户端 IPv4/IPv6 地址与端口）
   ▼
api 入口（宿主机 127.0.0.1:35339 → 容器 35338；解析并剥离 PROXY 头后按首字节分流）
   ├─ TLS（0x16）→ caddy:443（继续携带 PROXY protocol；阿里云 DNS-01 自动申请/续期证书）
   │      └─ /ws、/api/v1、/api/v1/events/poll、/healthz、/static/avatars/* → api:3100
   └─ 原始 TCP 业务长连接 → 同进程业务 TCP（记录 PROXY 头中的真实客户端 IP；TCP_PORT=3101 仅容器内网供健康检查/测试）
   ▼
api（Node 26 + Fastify + WebSocket/TCP 长连接，HTTP 与业务同进程）
   │ Docker 内网 5432
   ▼
db（PostgreSQL 17）
   ▲
   │ Docker 内网 5432
backup（PostgreSQL 17 客户端，每 12 小时 pg_dump 到 backups 卷）
```

以下可选链路只在使用 `admin` profile 时启动；管理台只绑定服务器局域网地址，不经过公网 Caddy，也不对外网发布：

```text
局域网浏览器 http://<ADMIN_BIND_IP>:<ADMIN_LOCAL_PORT>/admin/
   │ 宿主机仅在该局域网 IPv4/IPv6 地址与端口监听，不发布 0.0.0.0/公网
   ▼
admin（独立管理进程；容器内监听 3200，仅经宿主机局域网地址映射访问）
   ├─ PostgreSQL（只读查询与白名单更新）
   ├─ monitor 卷：读取公网 API 指标 Socket 与 sysmon Socket
   └─ static 卷（只读）：检查语音缓存

sysmon（宿主机网络命名空间、只读根文件系统、非 root、无发布端口）
   └─ 读取宿主机 /proc，通过 monitor 卷输出指标
```

| 项目 | 当前约定 |
|---|---|
| 仓库与后端目录 | 后端独立仓库 `msch_backend`，服务器目录 `/home/anglao/msch_backend`，即仓库根目录；除特别说明外，`docker compose` 命令都在该目录执行 |
| Compose 项目名 | `compose.yaml` 顶层 `name: backend`，与原合并仓库时代的项目名一致，用于沿用已有数据卷（`backend_pgdata`、`backend_static`、`backend_caddy_data`、`backend_caddy_config`）；不要修改或删除卷名 |
| 对外入口 | 公网只开放 TCP 35338：原始 TCP 长连接使用 `anglaoworkshop.xyz:35338`（UTF-8 JSON 行协议、`protocolVersion: 5`）；同端口 TLS 流向 Caddy，提供 `https://anglaoworkshop.xyz:35338` / `wss://anglaoworkshop.xyz:35338/ws`，承载 WebSocket 业务长连接、HTTP 回退 `/api/v1<path>`、事件轮询 `/api/v1/events/poll`、`/healthz` 与静态头像 `/static/avatars/*`。持久连接与 HTTP 回退共用业务状态与业务码；旧 v4 客户端会收到 `close 4402` 并被关闭。公网入口**不提供管理台页面** |
| 健康检查 | `https://anglaoworkshop.xyz:35338/healthz`，正常返回 `{"status":"ok"}`；数据库不可用返回 HTTP 503 与 `{"status":"error"}` |
| 入站端口 | 服务器公网安全组/防火墙**只放行 TCP 35338**；不要开放 80、443、22、5432、3100、3101 等业务端口（运维 SSH 入口由基础设施另行控制）。管理台只绑定服务器局域网地址，仅允许局域网内访问，不能从公网访问，也不能经公网 Caddy/35338 代理。服务器需启用 IPv6 套接字支持（`edge` 与业务 TCP 监听 `::` 双栈，可接受 IPv4-mapped 连接） |
| 出站 | 不做限制；构建需要访问镜像源、npm、Go 模块和 GitHub，运行需要访问微信 API 与阿里云 DNS API |
| 反向代理与分流 | `edge` 服务使用 `network_mode: host` 直接监听宿主机 `[::]:35338`（IPv4/IPv6 双栈），取得客户端真实源地址后在连接前写入 PROXY protocol v1 头，转发到只绑定宿主机回环地址的 `api` 入口 `127.0.0.1:35339`（Compose 中 `ports: "127.0.0.1:35339:35338"`）。Docker `internal` 网络保持默认 IPv4 配置，容器内不要求启用 IPv6；`caddy`、`db` 不发布宿主机端口。`api` 入口解析并剥离 PROXY 头后按连接首字节分流：TLS 转发到容器内 `caddy:443` 时继续携带原 PROXY protocol 头传递真实客户端地址，其余直接交给同进程业务 TCP 处理并使用其中的真实客户端 IP。Caddy 使用内置的 `proxy_protocol` 监听器包装（Caddy 2.7+ 已内置，不需要第三方插件）解析该头，并显式用解析出的客户端地址覆盖 `X-Forwarded-For` 交给 API；API 只在直连来源为内网/回环代理时读取该头。连接日志记录客户端 IP 与 `ipVersion`（4/6），管理台以「地址族」列展示。Caddy 站点 `https://{$DOMAIN}` 只反代 `/ws`、`/api/v1`、`/api/v1/events/poll`、`/healthz` 与静态头像到 `api:3100`，不代理管理台。`admin` profile 的 `admin` 服务只额外把容器 3200 发布到 `.env` 指定的服务器局域网地址 `ADMIN_BIND_IP:ADMIN_LOCAL_PORT`（默认兜底 `127.0.0.1:9443`），不经过 Caddy |
| 证书 | 通过 `github.com/caddy-dns/alidns` 做 DNS-01 验证，不依赖 80/443 入站，也不需要手工创建 TXT 记录；`DOMAIN` 的 DNS 必须托管在阿里云云解析 |
| API 配置 | `compose.yaml` 固定 `NODE_ENV=production`、`WX_MOCK=0`、`PORT=3100`、`TCP_PORT=3101`、`INGRESS_PORT=35338`、`INGRESS_TLS_TARGET=caddy:443`、`STATIC_DIR=/data/static`，并从 `POSTGRES_PASSWORD` 生成 `DATABASE_URL`。`PUBLIC_BASE_URL` 默认 `https://anglaoworkshop.xyz:35338`。API 进程的 HTTP、容器内入口与业务 TCP 均监听 IPv6 双栈 `::`；宿主机公网入口由 `edge` 服务（`EDGE_LISTEN_PORT=35338`、`EDGE_UPSTREAM_PORT=35339`）承担 |
| 数据卷 | `pgdata`（数据库）、`backups`（数据库自动备份，最多 3 份）、`static`（上传头像）、`caddy_data`（证书与 ACME 状态）、`caddy_config`；实际卷名带 Compose 项目名前缀，操作时不要依赖手写卷名 |
| 数据库命名与备份 | 生产库固定 `moshang`、生产角色 `moshang`，测试库使用独立 `moshang_test`；`backup` 服务每 12 小时执行一次 `pg_dump -Fc` 并校验，文件名为 `moshang-YYYYMMDDTHHMMSSZ.dump`（UTC），只保留最近 3 份；自动备份只保存到本机 `backups` 卷，异地复制仍需人工执行 |
| 配置文件 | `Caddyfile` 以只读方式挂载；`.env` 只存在于服务器并被 Git 忽略，权限设为 `600` |
| 管理台（可选） | 使用 Compose `admin` profile 时才启动管理进程与宿主机指标采集器；管理进程只监听 Docker 内网 `admin:3200`，宿主机端口只发布到 `.env` 指定的局域网地址 `ADMIN_BIND_IP`（`ADMIN_LOCAL_PORT`，默认回环兜底 `127.0.0.1:9443`）。仅局域网浏览器可访问 `http://<ADMIN_BIND_IP>:<ADMIN_LOCAL_PORT>/admin/`，不经过公网 Caddy、不对外网开放，仍使用独立登录凭据、同源校验、CSRF、登录限速与 Cookie 保护 |

当前仓库的自动化边界：

- 前端地址固定在前端仓库 `msch_frontend` 的 `miniprogram/config/env.ts` 生产配置中；更换域名或端口时，必须同步该文件、微信公众平台的 request/socket/TCP/downloadFile 合法域名并重新发布小程序。
- 业务 TCP 长连接与 `edge` 监听使用 IPv6 套接字族（`::` 双栈，`ipv6Only: false`）；服务器或容器若禁用 IPv6 套接字，入口与业务 TCP 将无法启动，需先在操作系统层启用 IPv6 套接字支持。容器内网保持 Docker 默认 IPv4 配置即可，不需要启用 Docker IPv6 网络或 `ip6tables`；真实客户端 IPv4/IPv6 地址由 host-network 的 `edge` 通过 PROXY protocol 传入。
- `compose.yaml` 的 `backup` 服务每 12 小时自动备份一次数据库并保留最近 3 份，但没有异地复制、外部监控告警和日志轮转配置。第 5 节的异地复制与恢复演练仍需人工执行。
- 健康检查用于启动顺序和状态展示；容器进入 `unhealthy` 不会自动重启，需要按本文人工处理。
- 生产镜像由 Docker 构建并按 Compose 服务名管理，没有按 Git 提交保留的镜像标签；代码回滚靠重新构建稳定提交，不能假设旧镜像仍在本地可用。
- 管理台默认关闭（未启用 `admin` profile 时不监听/不映射管理端口）；启用后只绑定 `.env` 指定的局域网地址，仅局域网可访问，公网 35338 不提供管理台页面。管理台不是公网小程序接口的一部分，仍使用独立登录凭据、同源校验、CSRF、登录限速和会话 Cookie 保护。
- 数据库结构只由 `db/schema.sql` 定义，不再有 `migrations/` 顺序迁移链或旧 `migrate` 命令。结构变化默认需停机、完成并验证离机备份后执行 `db:reset:prod -- --yes` 重建（旧数据丢弃）；需要保留数据时：仅本次语音 edge-2 结构变化用 `npm run upgrade:voice:prod -- --yes` 原地重建派生语音缓存表（保留用户、场次、历史、流水、outbox 与审计，见 4.3），跨基线/旧库到新空库用 `npm run migrate:data:prod` 复制迁移（见 2.7）。旧结构不被新版本直接读写。

## 2. 首次部署

### 2.1 前置条件

- Linux 云服务器（Ubuntu 24.04 LTS 即可），已安装 Docker Engine 和 Docker Compose 插件；宿主机需启用 IPv6 套接字/路由（`edge` 以 host 网络直接监听 `[::]:35338`）。Docker daemon 使用默认配置即可，不需要开启容器 IPv6 网络；`/etc/docker/daemon.json` 保持合法 JSON。
- 域名 A/AAAA 记录已指向服务器公网 IPv4/IPv6 地址（只有 AAAA 时客户端仅经 IPv6 访问），DNS 托管在阿里云云解析；中国大陆服务器还需完成 ICP 备案。
- 安全组和系统防火墙公网只放行 TCP 35338。HTTPS/WSS、HTTP 回退、事件轮询、静态头像与原始 TCP 业务长连接全部复用该端口，不依赖 443 或 80 入站；管理台使用局域网地址上的独立端口，只允许内网访问，不要在公网安全组放行。
- 已准备小程序 AppID、AppSecret，以及只授予云解析 DNS 权限的阿里云 RAM 子账号 AccessKey。不要使用阿里云主账号 AccessKey，也不要把凭据提交到仓库。
- 服务器能够拉取 GitHub 仓库，建议使用只读 Deploy Key 或受保护的 HTTPS 凭据；不要把 GitHub Token 拼进克隆 URL 或写入脚本。

### 2.2 拉取仓库

以下使用 `AngLao/msch_backend` 的 SSH 地址为例；仓库为私有或 SSH 未配置时，先在服务器准备好只读访问方式：

```bash
git clone git@github.com:AngLao/msch_backend.git /home/anglao/msch_backend
cd /home/anglao/msch_backend
```

如果服务器上仍是拆分前的合并仓库 `/home/anglao/moshang`，按以下顺序切换到独立后端仓库；全程不要执行 `docker compose down -v`：

```bash
# 1. 先按第 5 节备份数据库，并确认旧目录中的 .env 可用
cd /home/anglao/moshang/backend
docker compose down                      # 只停容器，保留数据卷
cp /home/anglao/moshang/backend/.env /home/anglao/.moshang-backend.env.bak
chmod 600 /home/anglao/.moshang-backend.env.bak

# 2. 克隆独立后端仓库并复制 .env
git clone git@github.com:AngLao/msch_backend.git /home/anglao/msch_backend
cp /home/anglao/.moshang-backend.env.bak /home/anglao/msch_backend/.env
chmod 600 /home/anglao/msch_backend/.env
cd /home/anglao/msch_backend
docker compose config --services          # 确认项目名为 backend，数据卷名沿用 backend_*
docker compose up -d
docker compose ps
curl -fsS https://anglaoworkshop.xyz:35338/healthz
```

确认服务与数据正常、观察一段时间后，再删除旧目录 `/home/anglao/moshang` 和临时备份 `.moshang-backend.env.bak`；旧 GitHub 仓库 `AngLao/msch` 仅作历史归档，不再用于部署。

> 上述从合并仓库切换到独立后端仓库的步骤仅用于历史环境。如果服务器上仍保留 v4 的 `pgdata` 并要升级到当前 v5，克隆后不能直接 `docker compose up -d` 期待旧数据可用，必须按第 4.1 节先停机备份；如需保留旧数据按 2.7 迁移到新基线空库，否则执行 `db:reset:prod -- --yes` 重建数据库并启动 v5。

### 2.3 配置 `.env`

```bash
cd /home/anglao/msch_backend
cp .env.example .env
chmod 600 .env
vim .env
```

生产 Compose 实际使用的变量如下，其余 `.env.example` 中的项留给本地开发；生产环境不要依赖 `.env` 覆盖 `compose.yaml` 里固定的值。

| 变量 | 要求 |
|---|---|
| `POSTGRES_PASSWORD` | PostgreSQL 用户 `moshang` 的密码。Compose 会直接把它拼进 `DATABASE_URL`，请使用字母、数字或十六进制等 URL 安全字符，例如 `openssl rand -hex 24`；密码中的 `@`、`:`、`/`、`#` 等字符可能破坏连接串。它只在首次初始化 `pgdata` 时生效，之后不会因修改 `.env` 自动变更角色密码 |
| `JWT_SECRET` | 至少 32 个字符，例如 `openssl rand -hex 32` |
| `WX_APPID` / `WX_SECRET` | 真实小程序凭据，仅保存在服务器；缺失时生产 API 拒绝启动 |
| `PUBLIC_BASE_URL` | 当前对外地址，生产为 `https://anglaoworkshop.xyz:35338`（唯一入站端口），用于拼接头像等静态资源 URL；必须与前端 request/static 地址一致 |
| `TCP_PORT` / `INGRESS_PORT` / `INGRESS_TLS_TARGET` | 生产 Compose 固定为容器内业务 TCP `3101`、公网入口 `35338` 与 Caddy 内部 HTTPS 上游 `caddy:443`；`.env.example` 保留同名项供本地或非 Compose 运行参考，本地不启用公网入口时设 `INGRESS_PORT=0` |
| `DOMAIN` | 纯域名，不带协议和端口，例如 `anglaoworkshop.xyz`；用于 Caddy 站点与证书 |
| `ALIYUN_ACCESS_KEY_ID` / `ALIYUN_ACCESS_KEY_SECRET` | RAM 子账号凭据，供 Caddy 通过 DNS-01 增删验证记录 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD_HASH` | 管理台独立登录凭据。只在启用 `admin` profile 时需要；密码哈希用 `admin:password:prod` 生成，`.env` 不保存明文密码 |
| `ADMIN_DB_WRITES` | 管理台数据库编辑开关，默认 `0`；只有确认需要浏览器修改白名单字段时才设为 `1` |
| `ADMIN_BIND_IP` / `ADMIN_LOCAL_PORT` | 管理台宿主机监听地址与端口，只在启用 `admin` profile 时使用。`ADMIN_BIND_IP` 必须填写服务器**局域网** IPv4 地址（例如 `192.168.1.10`；IPv6 需写成 `[地址]`），默认 `127.0.0.1` 只作本机兜底；不要填 `0.0.0.0`、公网 IP，也不要让公网 Caddy 代理 `/admin`。启用后局域网访问 `http://<ADMIN_BIND_IP>:<ADMIN_LOCAL_PORT>/admin/`，凭据与数据库账号独立 |

`.env` 是敏感文件：只在服务器维护，权限 `600`，不要提交、不要随数据库备份外传；如确需留副本，应单独加密保存。更换服务器或重新初始化数据卷时，必须重新准备一份有效的 `.env`。

### 2.4 构建、数据库初始化/重建、启动

首次部署（空库/全新数据卷）：

```bash
cd /home/anglao/msch_backend
docker compose build
docker compose up -d db
# 等 docker compose ps 中 db 显示 healthy 后再初始化数据库
docker compose run --rm --no-deps api npm run db:init:prod
docker compose run --rm --no-deps api npm run db:check:prod
docker compose up -d
docker compose ps
docker compose logs --tail=100 api
docker compose logs --tail=100 caddy
docker compose logs --tail=100 backup
```

- 首次 `docker compose build` 会构建 `api` 和内置阿里云 DNS 插件的 Caddy 镜像，后者要拉取 Go 模块，可能较慢。中途失败先检查出站网络和 Docker 构建日志。
- 生产镜像构建不复制 `test/`（`.dockerignore` 已排除测试目录），测试通过本地或 CI 的 `npm test` 执行。不要在 `Dockerfile` 中恢复 `COPY test ./test`，否则构建上下文缺少该目录时会报 `"/test": not found`。
- 数据库结构唯一真相是 `db/schema.sql`（镜像已复制 `db/`，不再复制 `migrations/`）。`db:init:prod` 只允许空 `desk` schema，创建表、索引、触发器、初始房间与 `desk.schema_meta`（`version=1`、`checksum=db/schema.sql` 的 SHA-256、`applied_at`）；`db:check:prod` 校验 `schema_meta` 的版本与校验和；`db:reset:prod` 必须显式追加 `-- --yes`，会 `DROP SCHEMA desk CASCADE` 后按基线重建且不会自动备份。
- 如果服务器上已有 v4 的 `pgdata` 数据卷，不要按首次部署执行 `db:init:prod`（旧 `desk` schema 非空会被拒绝）；按第 4.1 节先停机并验证离机备份，再迁移数据或执行 `db:reset:prod -- --yes`（重置会丢弃旧用户、进行中场次、历史与账本；保留旧数据见 2.7 的 `migrate:data:prod` 到按当前基线初始化的空库）。
- 不要手工修改 `desk.schema_meta` 或尝试恢复旧 `desk.schema_migrations` 表；当前没有旧 `migrate`/`migrate:prod` 迁移链，也不执行 `001`–`009` 迁移文件。保留数据的迁移使用 `migrate:data:prod`（新空库复制）或本次语音结构专用的 `upgrade:voice:prod`（原地升级，见 4.3）。首次启动后 `backup` 服务会立即生成第一份备份，之后每 12 小时一次。
- 公网 `35338` 由 host-network 的 `edge` 直接监听；`api` 只把容器入口发布到宿主机回环 `127.0.0.1:35339:35338` 供 `edge` 转发，不发布公网端口；`caddy`、`db` 不发布宿主机端口。启用 `admin` profile 时，`admin` 额外把容器 3200 发布到 `.env` 的局域网地址 `ADMIN_BIND_IP:ADMIN_LOCAL_PORT`（仅局域网可访问，默认回环兜底 `127.0.0.1:9443`）。
- Caddy 首次申请证书需要一段时间，失败时看 `docker compose logs caddy`，确认 DNS、RAM 权限、AccessKey 和出站网络。

### 2.5 首次验证

在服务器或外部网络执行：

```bash
docker compose run --rm --no-deps api npm run db:check:prod
curl -fsS https://anglaoworkshop.xyz:35338/healthz
# 期望：{"status":"ok"}
```

若服务器无法回环访问自己的公网域名，可在服务器上用 `--resolve` 直接验证本机 Caddy 与证书：

```bash
curl -fsS --resolve anglaoworkshop.xyz:35338:127.0.0.1 \
  https://anglaoworkshop.xyz:35338/healthz
```

再从外部网络访问同一地址，并在微信开发者工具/真机（v5 前端）确认登录、开桌、给分、退分、WebSocket/TCP v5 实时同步、HTTP 回退/事件轮询、历史记录和头像上传/加载。`/healthz` 会实际查询数据库，返回 503 表示 API 连不上数据库，不能只根据容器是否运行判断服务正常。

前端生产配置位于前端仓库 `msch_frontend` 的 `miniprogram/config/env.ts`，当前为：

```text
WS_URL        wss://anglaoworkshop.xyz:35338/ws
TCP_HOST      anglaoworkshop.xyz
TCP_PORT      35338
HTTP_BASE_URL https://anglaoworkshop.xyz:35338
STATIC_BASE   https://anglaoworkshop.xyz:35338/static
```

前端按 WebSocket → TCP（IPv6 套接字族）→ HTTP 回退的优先级自动切换，持久连接协议版本均为 `protocolVersion: 5`；HTTP 活动时通过 `POST /api/v1/events/poll` 获取实时推送。微信公众平台需要同时配置可带端口的合法域名（socket `wss://anglaoworkshop.xyz:35338`、request `https://anglaoworkshop.xyz:35338`）与 TCP 合法域名 `anglaoworkshop.xyz`（不填端口，端口由前端固定为 35338；覆盖 TCPSocket、request 与 downloadFile）。域名、端口、前端配置和后台合法域名必须一致。

旧 v4 客户端与 v5 后端不兼容：v5 服务会先下发 `close` 帧（`4402`）再关闭连接，旧版小程序无法继续使用。本次上线须在升级窗口内先完成服务器 v5 部署与数据库重建，再立即发布并验证 v5 小程序；具体步骤与回退见第 4 节与 [RELEASE.md](RELEASE.md)。

不要为了验证业务而给生产环境开启 `WX_MOCK=1` 或运行冒烟脚本。`compose.yaml` 已把 API 的 `WX_MOCK` 固定为 `0`，后端在生产环境检测到 mock 也会拒绝启动；计分等端到端冒烟应在本地或独立测试环境执行。

### 2.6 查询用户与指定管理员

新库没有任何管理员。先让管理员本人通过小程序完成注册，再用 admin 命令行工具查询用户并按微信 `openid` 授权。命令在 `api` 容器内执行，使用与线上 API 相同的数据库连接：

```bash
cd /home/anglao/msch_backend

# 查询注册用户：每行一个 JSON，包含 openid、nickname、avatar_url、role 等字段
docker compose exec api npm run admin -- list

# 按微信 openid 授予管理员（替换为 list 结果中的完整 openid，不要保留尖括号）
docker compose exec api npm run admin -- grant '<openid>'

# 按微信 openid 撤销管理员
docker compose exec api npm run admin -- revoke '<openid>'

# 按微信 openid 授予老板（拥有管理员全部权限，role=boss）
docker compose exec api npm run admin -- grant-boss '<openid>'

# 按微信 openid 撤销老板（role 回到 user）
docker compose exec api npm run admin -- revoke-boss '<openid>'
```

- `openid` 是小程序身份的微信唯一 ID，也是管理员/老板的定位标识；`desk.users` 通过部分唯一索引 `uq_users_active_openid` 保证同一微信身份同时只有一条未注销用户记录。注销只写 `deleted_at` 并保留旧行；同一微信注销后重新注册会生成新的 `users.id`，旧历史仍保留但新账号看不到。
- 授权使用真实 `openid`，不使用内部成员 `id`，不要把 `<openid>` 或尖括号原样传入。找不到用户时工具会明确提示，先确认该微信用户已完成注册并重新复制 `list` 中的完整 `openid`。
- 授权成功会输出“已授予管理员”/“已授予老板”和实际 `role`。角色每次请求从数据库读取，立即生效，不需要重启 API 或重新签发 token。
- 管理员在小程序重新进入「我的」后会看到「管理员」标识以及「房间管理」「全部历史」入口。若 `list` 已显示 `role=admin` 但小程序仍没有入口，先切到其他页面再返回「我的」或重新打开小程序；仍无效则确认可用 `api` 容器是按下文第 4 节重建的新版本，并且小程序已重新编译发布。
- 如果提示 `missing script: admin`，说明服务器运行的 `api` 镜像还是旧版本，需按第 4 节拉取代码、重建 `api` 并重建容器；如果提示数据库缺少 `desk.users`/`role` 或结构版本不匹配，说明数据库尚未更新为当前基线：首次部署按第 2.4 节执行 `db:init:prod`；已有旧 v4 数据按第 4.1 节停机备份后选择 `migrate:data:prod` 迁入新基线空库或 `db:reset:prod -- --yes`（会清空旧数据）；仅本次语音 edge-2 结构变化按 4.3 执行 `upgrade:voice:prod -- --yes` 原地升级。随后用 `db:check:prod` 校验。不要手工改表结构。`api` 容器未运行时，可把 `exec api` 换成 `run --rm --no-deps api`。
- `nickname`、`avatar_url` 分别是注册名称和头像地址；`role` 为 `user`、`admin` 或 `boss`。`openid` 在本地 `WX_MOCK=1` 联调时为 `mock:` 开头的模拟值，生产环境是真实微信 openid；查询结果只在受控运维终端查看。基线还会预置 `nickname='台板'`、`role='user'` 的普通台板用户，供场次台板成员与历史筛选使用。
- 应用内不提供任命或撤销管理员。需要多个管理员时，让其他管理员也先注册并执行同样的 `grant`；如该管理员当前是某个房间的桌主，可由其他管理员在小程序中转移桌主。
- 房间列表来自 `desk.rooms` 中 `enabled=true` 的行并按 `room_no` 排序；基线初始化 `1`、`2`、`3` 号桌，默认展示名为「大房」「小房」「四楼」，业务不再写死 1–3。同一房间同时只能有一场进行中的 session；每次结束并重新开始都会生成新 session，上一场成员和分数不会带入。

### 2.7 旧库数据迁移到新基线（保留数据时）

单基线结构升级默认会 `db:reset` 清空旧数据；如果必须保留现有用户、场次、成员、分数流水、历史同步事件与可见性，按以下方式把旧库数据迁移到一个**按当前 `db/schema.sql` 新建的空目标库**：

1. 在目标数据库执行当前基线的 `db:init:prod` 或 `db:reset:prod -- --yes`（目标库只允许含基线房间、台板普通用户、空的流状态与 `schema_meta`）；先备份源库与目标库。
2. 在 `api` 容器或新版本代码目录执行迁移脚本（先 dry-run 核对源库与目标库校验）：

```bash
# dry-run：只校验源库结构、目标库基线与空库状态，不写入
docker compose run --rm --no-deps api npm run migrate:data:prod -- \
  --source-url 'postgresql://.../moshang' \
  --target-url 'postgresql://.../moshang_new' \
  --dry-run

# 实际迁移（目标库必须为空基线）
docker compose run --rm --no-deps api npm run migrate:data:prod -- \
  --source-url 'postgresql://.../moshang' \
  --target-url 'postgresql://.../moshang_new' \
  --yes
```

   也可以用环境变量 `SOURCE_DATABASE_URL`、`TARGET_DATABASE_URL` 代替参数；连接串不会打印到日志。
   - 必迁数据：`rooms`、`users`、`sessions`、`session_members`、`score_events`、`session_feed_events`、`session_visibility`、`session_stream_state`。
    - 可选附属数据默认迁移，可分别用 `--skip-voice-clips`、`--skip-outbox`、`--skip-audit-log` 跳过（`outbox_messages`、`admin_audit_log`）；旧 `edge-1` 语音缓存（`user_voice_clips`）与 edge-2 结构不兼容，始终不迁移，迁移后由新服务端按 `female` 四种方言 `给{昵称}`/`收到{昵称}` 与 1–99 分整句重新生成。
   - `taiban` 成员行映射为预置台板普通用户的 `player` 成员行，保留原 `memberId`、名称/头像快照、状态、分数流水；旧用户行（含 `deleted_at` 注销标记）原样保留到目标库，`role` 支持 `user/admin/boss`。
   - 结束后核对各表行数与身份序列（`score_events.id`、`outbox_messages.id`、`admin_audit_log.id`），任意失败整事务回滚。
3. 静态文件不在数据库脚本内：如果新环境使用独立 `STATIC_DIR`，需按源环境路径同步 `STATIC_DIR/avatars` 与 `STATIC_DIR/voice`（脚本中保存的 URL/路径为原值；同目录或卷挂载时无需改动）。
4. 迁移完成后执行 `db:check:prod` 校验目标库 `schema_meta` 版本与校验和，再把新库配置为 API 的 `DATABASE_URL` 并启动服务；旧前端历史游标等缓存应重新同步/刷新。旧库保持只读备份，确认无误前不要丢弃。
5. 该脚本只负责把旧库数据复制到新基线空库，不做源库删除或在线双写；来回切换前必须停机或确保旧库不再写入，避免迁移期间数据不一致。

## 3. 日常巡检与常用操作

```bash
cd /home/anglao/msch_backend
docker compose ps
docker compose logs --tail=100 api
docker compose logs --tail=100 caddy
docker compose logs --tail=100 db
docker compose logs --tail=100 backup
```

正常状态为 `db` 与 `api` 均 `healthy`、`caddy` 正在运行；随后再用 `curl -fsS https://anglaoworkshop.xyz:35338/healthz` 与 `ss -ltn` 确认宿主机只监听/映射 35338，容器内 `caddy` 仅在 Docker 内网监听 443。日志检查无需常驻 `-f`，只有排查问题时才跟随输出，避免终端断开后留下无用会话。

- 单独重启服务：`docker compose restart api`、`docker compose restart caddy`、`docker compose restart db`。`restart` 不会重新读取 `.env`、`compose.yaml` 或重新构建镜像；修改这些配置后使用对应的 `docker compose up -d <service>`，让容器按新配置重建。
- 修改 `Caddyfile` 后，文件虽已挂载进容器，但 Caddy 不会自动重载，需要执行：

  ```bash
  docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
  ```

  若重载失败，先看 `docker compose logs --tail=100 caddy`；旧配置会继续生效，不要用删除 `caddy_data` 卷的方式排除配置问题。
- 修改 `.env` 后，按受影响服务重建：`JWT_SECRET`、`WX_APPID`、`WX_SECRET`、`PUBLIC_BASE_URL` 用 `docker compose up -d api`；`DOMAIN` 或阿里云 AccessKey 用 `docker compose up -d caddy`。重建前确认变更后的值仍然有效。
- 定期确认磁盘余量、容器重启次数和证书自动续期日志。Caddy 正常会自动续期；持续报阿里云 DNS 验证失败时，先修复 AccessKey 权限或有效性。
- `compose.yaml` 自身没有声明日志轮转。定期执行 `df -h` 和 `docker system df` 检查占用；宿主机是否限制 Docker 日志大小以 Docker daemon 配置为准。不要在未确认卷用途时执行清理卷或 `docker compose down -v`。
- 自动备份由 `backup` 服务执行；用 `docker compose logs --tail=100 backup` 确认最近一次备份成功，用 `docker compose exec backup ls -lh /backups` 查看当前最多 3 份备份。只留在 `backups` 卷中的备份与数据库在同一台服务器，仍需按第 5.2 节复制到异地。

### 3.1 Web 管理台（可选，仅局域网访问）

管理台用于 v5 业务数据可视化、数据库只读浏览与受控修改、服务器与连接指标、语音缓存检查。它只在 `admin` profile 下启动，默认部署不受影响。管理台**仅允许局域网访问，不对外网开放**：管理进程在 Docker 内网监听 `admin:3200`，Compose 只把该端口发布到 `.env` 指定的服务器局域网地址 `ADMIN_BIND_IP` 和端口 `ADMIN_LOCAL_PORT`（默认兜底 `127.0.0.1:9443`）；公网 Caddy 不代理 `/admin`，公网唯一入站端口 35338 也不提供管理台页面。未启用 `admin` profile 时不会映射管理端口，其余小程序接口不受影响。运行总览中的「当前连接用户与业务流量」展示当前在线用户 ID、昵称、连接数、最早连接时间，以及当前业务 TCP/WebSocket 长连接的收发数据量、当前进程累计传输总量和已认证/未认证连接数；统计包含业务 TCP 与 WebSocket 应用层收发字节（含协议与心跳帧，不含 HTTPS 静态资源），累计值从 API 进程本次启动开始，API 重启后归零。

管理台页面重构为 v5 桌次中心视图：运行总览展示业务数据总览与房间/进行中对局；「对局与账本」按房间、用户、对局 ID/名称/房主筛选进行中与历史 session，支持查看全部成员行（含离桌/被踢历史行）、只追加计分事件账本（give/refund 与 refundOf、退分状态）、个人事件流 feed、历史可见性与 Outbox 投递；「用户」按 v5 口径展示已完成场次、重入累计分数、进行中场次、语音缓存与参与场次，并支持受控昵称修改；「数据流」展示 stream 游标与 feed/visibility/outbox/最新计分事件流水线；连接日志、原始数据库浏览与修改审计保留。

访问方式：

- 启用 `admin` profile 并把 `.env` 的 `ADMIN_BIND_IP` 设为服务器局域网 IPv4/IPv6（例如 `192.168.1.10`）后，在**同一局域网内**的浏览器打开 `http://<ADMIN_BIND_IP>:<ADMIN_LOCAL_PORT>/admin/`（默认端口 `9443`），使用 `.env` 中的 `ADMIN_USERNAME` 与对应明文密码登录；登录凭据独立于小程序账号。
- 管理台端口只监听 `ADMIN_BIND_IP`，不要填写 `0.0.0.0`、公网 IP 或域名；不要在任何公网反向代理/隧道/Caddy 上增加 `/admin` 路由。公网 `https://anglaoworkshop.xyz:35338/admin/` 不提供管理台。局域网防火墙按需仅放行内网网段访问 `ADMIN_LOCAL_PORT`，公网安全组不要放行该端口。

首次启用：

```bash
cd /home/anglao/msch_backend

# 1. 构建包含管理入口的 API 镜像并交互生成密码哈希（密码不回显）
docker compose build api
docker compose run --rm api npm run admin:password:prod

# 2. 编辑 .env，写入 ADMIN_USERNAME、上一步输出的 ADMIN_PASSWORD_HASH、默认只读的 ADMIN_DB_WRITES=0、
#    ADMIN_BIND_IP=<服务器局域网地址>（不要写 0.0.0.0/公网 IP）和 ADMIN_LOCAL_PORT=9443；
#    不要配置 ADMIN_DOMAIN / ADMIN_PUBLIC_PORT，也不要把 /admin 加到公网 Caddy 或隧道
chmod 600 .env

# 3. 确认数据库为当前 v5 基线（审计表等已包含在 db/schema.sql 中，无需迁移；
#    旧 v4 库须先按第 4.1 节停机备份并执行 db:reset:prod -- --yes）
docker compose run --rm --no-deps api npm run db:check:prod

# 4. 构建并启动管理进程与指标采集器
docker compose --profile admin build
docker compose --profile admin up -d
docker compose --profile admin ps
docker compose --profile admin logs --tail=100 admin sysmon
```

局域网内验证：

```bash
# 在局域网终端请求服务器局域网地址，启动后应返回 200
curl -sS -o /dev/null -w '%{http_code}\n' http://<ADMIN_BIND_IP>:9443/admin/

# 检查监听：管理端口只绑定 ADMIN_BIND_IP，不能是 0.0.0.0/公网地址；公网入口只有 35338
docker compose ps
ss -ltn | grep -E ':(35338|9443|443)\b' || true
```

说明：

- 管理台默认只读，`ADMIN_DB_WRITES=0`。需要浏览器修改用户昵称时，确认风险后将 `.env` 的 `ADMIN_DB_WRITES` 改为 `1`，再执行 `docker compose --profile admin up -d admin`。管理台随 v5 移除省份/城市编辑，`users` 可写字段只有 `nickname`；计分、场次、成员、历史、outbox、序号和语音缓存表始终只读；修改成功会写入 `desk.admin_audit_log`，记录操作者、表、主键、修改列名和时间，不记录字段值。业务数据页（总览、对局、用户、数据流）只读查询；用户昵称修改仍复用 `/admin/api/tables/users/update` 的白名单、行版本与审计机制。
- 管理台在局域网内通过 HTTP 访问时，Cookie 不设置 `Secure`；若未来在局域网内使用受控 TLS 反向代理并传入 `X-Forwarded-Proto: https`，会话 Cookie 会自动带上 `Secure`。无论哪种方式都保留 `HttpOnly`、`SameSite=Strict`、同源 Origin 校验、CSRF 令牌与登录失败限速。不要把管理台改到公网入口或关闭这些校验。
- 管理台「连接日志」展示业务 TCP/WebSocket 最近 500 条连接事件与业务请求的操作路径、结果、用户、客户端 IP 与地址族（`ipVersion` 为 4/6，IPv4-mapped 地址规范化为 IPv4），只保存在 API 进程内存，API 重启后清空；HTTP 回退业务请求以连接 ID `0` 记录，高频事件轮询不逐条记录；不记录 token、openid 或原始报文，IP 不写入数据库。`edge` 从宿主机网络直接取得真实 IPv4/IPv6 源地址并以 PROXY protocol 传给 `api` 入口；入口解析后原始 TCP 直接记录真实 IP，TLS 流转发 Caddy 时继续携带 PROXY protocol，Caddy 覆盖 `X-Forwarded-For` 后由 API 在受信代理链上解析。
- `admin` 进程不接收 `JWT_SECRET`、微信或 TTS 凭据。登录凭据独立于小程序；会话只保存在管理进程内存中，重启 `admin`、修改密码或重建容器后需要重新登录。容器内 `admin:3200` 只用于宿主机局域网端口映射和健康检查，不经过公网 Caddy。
- 旧版本若配置过管理域名或 `caddy-admin`，当前版本不使用 `ADMIN_DOMAIN`、`ADMIN_PUBLIC_PORT` 和 `Caddyfile.admin`，可以从 `.env` 删除这些变量并停止旧的 `caddy-admin` 容器；`ADMIN_BIND_IP` / `ADMIN_LOCAL_PORT` 只用于局域网绑定，必须按本节填写。若旧 `caddy-admin` 仍占用端口，首次升级改用 `docker compose --profile admin up -d --remove-orphans` 清理旧容器。不要删除数据库、静态资源或 Caddy 的 `caddy_data` 卷。
- 修改昵称后不会从管理进程直接调用游戏 API 的 TTS 队列；游戏 API 在读取房间语音时发现昵称哈希不匹配会按现有逻辑重新生成，期间管理台缓存检查显示为昵称变化或待处理。
- `sysmon` 使用 `network_mode: host` 读取宿主机网络命名空间和只读 `/proc`，不发布端口，不挂载 Docker Socket，根文件系统只读、非 root、丢弃全部 Linux capabilities 并禁止提权。它仍然能看到宿主机网络栈和内核统计，属于比普通 API 容器更高的权限；不启用管理 profile 时不会运行。不要给它挂载 Docker Socket 或其他宿主机目录。
- 默认部署和未启用 profile 时，不会映射管理端口，公网 35338 也不提供管理台页面。需要暂时停止管理台时执行 `docker compose stop admin sysmon`，不要使用 `docker compose down -v`。
- 管理台启用后仅能从同一局域网访问 `http://<ADMIN_BIND_IP>:<ADMIN_LOCAL_PORT>/admin/`；务必使用强密码、保持 `ADMIN_DB_WRITES=0` 除非确需修改昵称，并在不再需要时停止 `admin` profile。

## 4. 更新发布

更新前先按第 5 节做一次数据库备份；涉及新版本的业务验证时，优先在本地/测试环境跑通。发布过程会有短暂的 API 重建窗口，客户端会自动重连并重新拉取数据。自 v5 起数据库结构只由 `db/schema.sql` 定义，不再有 `migrations/` 顺序迁移文件、`desk.schema_migrations` 或旧 `migrate` 命令；旧迁移链（`001`–`009`）只保留在历史发布记录中供追溯，**不用于当前部署**。保留数据的升级使用 `migrate:data:prod`（复制到新基线空库，见 2.7）或本次语音结构专用的 `upgrade:voice:prod`（原地升级，见 4.3）。

### 4.1 v5 破坏性升级（旧 v4 服务器 → 当前版本）

本次升级是破坏性数据模型与协议升级：`desk` schema 改为 `sessions/session_members/score_events` 事件账本，协议升级为 `protocolVersion: 5`。如需保留旧 v4 用户、场次、历史与流水，可按 2.7 把旧库复制迁移到按当前基线初始化的空目标库（`npm run migrate:data:prod`，旧 `taiban` 成员行映射为预置台板普通用户的 `player` 行）；否则执行 `db:reset:prod -- --yes` 会 `DROP SCHEMA desk CASCADE` 并按 `db/schema.sql` 重建为空的 v5 基线，旧用户、进行中场次、历史、成员、流水与可见性记录全部丢弃。v5 不直接读取旧 v4 表结构；如需留档，可在升级前把备份文件复制到服务器之外（回退见 4.4）。

升级窗口内旧 v4 小程序无法使用（会收到 `close 4402`），必须与前端 v5 同窗口切换。步骤：

```bash
cd /home/anglao/msch_backend
git status --short
git fetch origin main
git log --oneline HEAD..origin/main
git pull --ff-only origin main

# 0. 确认 .env 完整且权限 600（本次无新增必填变量，沿用既有 POSTGRES_PASSWORD/JWT_SECRET/微信/Caddy/TTS 配置）
chmod 600 .env
# 如需核对环境变量变化，可在 pull 前执行：
# git diff HEAD..origin/main -- .env.example compose.yaml

# 1. 构建新镜像（此时不要启动新 api）
docker compose build api
# 仅当已启用管理台 profile 时取消下面两行注释，连同管理进程与采集器一起重建：
# docker compose --profile admin build
# docker compose --profile admin up -d
# Dockerfile.caddy 或 Caddy 插件定义有变化时再执行；否则复用已有镜像：
# docker compose build caddy

# 2. 停机并做可恢复的离机备份（详见 5.1；务必确认备份已复制到服务器之外且可解析）
docker compose stop api caddy backup
install -d -m 700 /home/anglao/msch-backups
backup="/home/anglao/msch-backups/moshang-pre-v5-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T db pg_dump -U moshang -d moshang -Fc > "$backup"
docker compose exec -T db pg_restore --list < "$backup" > /dev/null
ls -lh "$backup"
# 2.1 将 "$backup" 复制到另一台机器/对象存储并确认可读取；只留在本机不算可恢复备份
# 2.2 若还需保留升级前自动备份卷中的内容，先按 5.1 从 backups 卷复制到 /home/anglao/msch-backups/ 再离机保存；
#     升级后自动备份会滚动覆盖 backups 卷内旧文件（仅保留最近 3 份）

# 3. 用新镜像重建空数据库（破坏性；没有 --yes 会直接拒绝；不会自动备份）
docker compose run --rm --no-deps api npm run db:reset:prod -- --yes
docker compose run --rm --no-deps api npm run db:check:prod

# 4. 启动新版本
docker compose up -d
docker compose ps
docker compose logs --tail=100 api
docker compose logs --tail=100 backup
curl -fsS https://anglaoworkshop.xyz:35338/healthz

# 5. 仅当本次 Caddyfile 有改动时执行
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile
```

说明：

- 第 2 步的备份与离机副本必须在第 3 步之前完成并验证；`backups` 卷只保留最近 3 份，升级后新备份会滚动覆盖旧备份，不能把自动备份卷当作旧数据的唯一存档。
- `db:reset:prod -- --yes` 没有 `--yes` 会直接拒绝，不会交互确认，也不会自动备份。它只重建 `desk` schema，不删除 `pgdata` 卷、`static` 头像卷或 Caddy 卷；新库为空，除基线房间与台板普通用户外没有任何用户、场次或管理员。升级完成后需让管理员重新注册并用 `npm run admin -- grant '<openid>'` 授权（老板用 `grant-boss`），再重新开始场次；旧头像文件仍留在 `static` 卷但不会被新用户引用。
- 首次部署（空数据卷）不需要 `db:reset:prod`，按第 2.4 节使用 `db:init:prod` 与 `db:check:prod`。
- 如果 `git status --short` 显示服务器上有已跟踪文件的修改，先查明来源，不要覆盖；如果 `git pull --ff-only` 被拒绝，说明服务器历史与远端分叉，停下检查，不要使用 force push 或 `git reset --hard`。
- `.env` 被 Git 忽略，正常不会出现在 `git status` 中，`git pull` 也不会覆盖它；更新后仍要确认没有新增必填环境变量。可先用 `git diff HEAD..origin/main -- .env.example compose.yaml` 核对是否需要补配置。
- `Dockerfile.caddy` 的 builder 阶段固定 `GOPROXY=https://goproxy.cn,direct` 与 `GOSUMDB=sum.golang.google.cn`，供国内服务器下载 Go 模块与校验和；需要更换代理时修改该文件后重新执行 `docker compose build caddy`，并同步更新本条说明。
- 确认公网 `35338` 由 `edge` 服务（`network_mode: host`）监听，`api` 只映射 `127.0.0.1:35339:35338`，`caddy`/`db` 不发布宿主机端口；启用 `admin` profile 时 `admin` 只映射到 `.env` 指定的局域网地址 `ADMIN_BIND_IP:ADMIN_LOCAL_PORT`，不经过公网 Caddy。`INGRESS_TLS_TARGET=caddy:443`（容器内网），宿主机与容器均有 IPv6 套接字支持；`.env` 的 `PUBLIC_BASE_URL` 为 `https://anglaoworkshop.xyz:35338`。公网安全组和系统防火墙只放行 TCP 35338。
- 生产环境不要运行 `npm run smoke` 或修改 `WX_MOCK`。冒烟脚本依赖 mock 微信身份，只适用于本地/独立测试环境。
- 发布后用真实 v5 小程序走一遍关键链路（注册/登录、开桌/加入、给分、退分、WebSocket/TCP v5 同步、HTTP 回退与事件轮询、历史记录/离线缓存、隐藏恢复、管理员历史、头像上传），再观察一段日志。`/healthz` 只代表 API 与数据库连接正常，不代表业务功能已验证。当前协议为 `protocolVersion: 5`，旧 v4 客户端会收到 `close 4402`，须在本次窗口立即发布并验证前端 v5。
- 启用管理台 profile 时，在局域网内浏览器打开 `http://<ADMIN_BIND_IP>:<ADMIN_LOCAL_PORT>/admin/` 验证登录、运行总览、对局与账本、用户、数据流、指标和数据库页；确认 `docker compose ps` 中管理端口只绑定局域网地址，公网只发布 35338，且 `https://anglaoworkshop.xyz:35338/admin/` 不提供管理台。管理台可写字段仅 `users.nickname`；审计表、语音缓存表等已包含在 `db/schema.sql`，不需要单独迁移。
- 升级完成后确认 `backup` 容器已生成新的 `moshang-*.dump`，`db:check:prod` 输出通过，并保留升级前的 v4 备份离机存档直到确认不再需要回退或留档。

### 4.2 常规代码更新（db/schema.sql 未变化）

如果本次只是代码、兼容性修复或文档更新，且 `git diff` 未涉及 `db/schema.sql`、`scripts/db.ts` 或数据库结构，则不需要执行数据库重建命令：

```bash
cd /home/anglao/msch_backend
git status --short
git fetch origin main
git log --oneline HEAD..origin/main
git pull --ff-only origin main

docker compose build api
# 仅当已启用管理台 profile 时取消下面两行注释：
# docker compose --profile admin build
# docker compose --profile admin up -d

docker compose up -d api
docker compose ps
docker compose logs --tail=100 api
docker compose run --rm --no-deps api npm run db:check:prod   # 只读校验，确认结构仍匹配
curl -fsS https://anglaoworkshop.xyz:35338/healthz
```

若本次 `db/schema.sql` 有变化，根据变更范围选择：仅本次语音 edge-2 结构变化（`user_voice_clips` 加 `voice_variant/kind`、新增 `voice_score_clips`）按 4.3 执行 `upgrade:voice:prod -- --yes` 原地保留数据；其他/跨基线变化按 2.7 使用 `migrate:data:prod` 复制到当前基线空库，或按 4.1 停机备份后 `db:reset:prod -- --yes`（会丢弃旧数据）。任何情况下都不要执行旧 `migrate` 命令或手工修改 `desk.schema_meta`。

### 4.3 语音 edge-2 结构升级（原地保留现有数据）

适用于当前数据库已是 v5 基线、仅本次将 `user_voice_clips` 升级为带 `voice_variant/kind` 的新结构并新增 `voice_score_clips` 的情况。脚本在单事务内重建这两张**派生语音缓存表**并更新 `schema_meta`，保留全部用户、场次、成员、分数流水、历史同步事件、可见性、outbox、审计与序列数据。旧 `STATIC_DIR/voice` 文件不会被新布局读取，服务端会在启动/查询时按 `female` 四种方言重新生成 `给/收到` 与 1–99 分整句；可在备份后清理旧文件。

```bash
cd /home/anglao/msch_backend
git pull --ff-only origin main
# 0. 先按第 5 节备份，并把备份复制到服务器之外并验证可恢复
docker compose build api

# 1. 停止写入入口和自动备份（db 保持运行）
docker compose stop api caddy backup
# 启用管理台时同时停止：docker compose stop admin sysmon

# 2. 先 dry-run 核对目标库为旧语音结构并查看将保留的行数（不写库）
docker compose run --rm --no-deps api npm run upgrade:voice:prod -- --dry-run

# 3. 正式原地升级（未传 --yes 会拒绝写库；只重建语音缓存表并更新 schema_meta）
docker compose run --rm --no-deps api npm run upgrade:voice:prod -- --yes

# 4. 校验结构版本与校验和
docker compose run --rm --no-deps api npm run db:check:prod

# 5. 启动服务（启用管理台时再执行 admin 两行）
docker compose up -d
# docker compose --profile admin build
# docker compose --profile admin up -d

curl -fsS https://anglaoworkshop.xyz:35338/healthz
docker compose logs --tail=100 api
```

说明：

- 脚本默认使用容器内注入的 `DATABASE_URL`（即 `moshang`），连接串不会打印；也可传 `--database-url`。目标库已升级时脚本会直接提示无需升级；结构不符合预期时拒绝执行，不会自动回退或删除业务表。
- 若源库不是上述旧语音结构（例如仍是 v4 或存在其他结构漂移），不要使用本脚本，改用 2.7 的 `migrate:data:prod` 复制到当前基线空库，或按 4.1 重建。
- 旧 `edge-1` 语音缓存记录与文件均不保留；它们只是可重新生成的派生数据，不影响用户、分数、历史与配置。升级后首次播放语音会由后台逐步生成，前端在片段未就绪时回退本地固定拼接。
- 升级后确认 `db:check:prod` 通过、服务健康、旧数据数量与备份前一致；旧前端历史同步缓存建议刷新（协议仍为 `protocolVersion: 5`，前端需同步发布以使用 edge-2 语音字段）。

### 4.4 回退上一版应用

没有迁移回退脚本，也不应假设数据库结构可以逆向执行。v5 与 v4 的数据模型、协议均不兼容：如果已经执行过 v5 的 `db:reset:prod -- --yes`，旧 v4 数据只存在于升级前备份中；回退到 v4 必须同时恢复那份升级前备份并部署旧 v4 代码，恢复后写入的新 v5 数据会丢失。只回退应用而不恢复旧备份时，v4 代码无法读取 v5 结构。

```bash
cd /home/anglao/msch_backend
git log --oneline -n 5
git status --short
git switch --detach <确认可用的提交>
docker compose build api
docker compose up -d api
docker compose logs --tail=100 api
```

如果回退涉及的故障在 Caddyfile、Compose 或其他镜像，也要对相应文件/服务执行同样步骤。回退涉及 v4 数据时：先按 5.3 停写并用升级前的 v4 备份恢复数据库，再启动 v4 镜像；不要用 v5 镜像对 v4 备份执行 `db:check:prod` 或 `db:reset:prod`。紧急处理结束后，回到 `main` 并重新部署：

```bash
cd /home/anglao/msch_backend
git switch main
git pull --ff-only origin main
```

回退操作在服务器本地完成，不要通过 force push、改写远端历史或删除提交来处理线上问题。

## 5. 备份与恢复

`compose.yaml` 内置 `backup` 服务：`db` 健康后容器启动即执行一次备份，之后每 12 小时（`BACKUP_INTERVAL_SECONDS=43200`）执行一次。它使用与 `db` 同版本的 PostgreSQL 17 `pg_dump -Fc` 导出 `moshang`，经 `pg_restore --list` 校验后写入命名卷 `backups` 的 `/backups`，文件名固定为 `moshang-YYYYMMDDTHHMMSSZ.dump`（UTC，按名称排序即时间顺序），仅保留最近 3 份（`BACKUP_KEEP=3`）；失败时删除临时文件、保留已有备份并继续下一周期。`backups` 卷与数据库位于同一台服务器同一块盘，不等同于异地备份。

### 5.1 自动备份与手动备份

日常查看自动备份状态、日志和文件：

```bash
cd /home/anglao/msch_backend
docker compose ps backup
docker compose logs --tail=100 backup
docker compose exec backup ls -lh /backups
```

需要立即补做一次自动备份（不等待下一个 12 小时周期）：

```bash
cd /home/anglao/msch_backend
docker compose exec backup /bin/sh /usr/local/bin/backup-db.sh --once
docker compose logs --tail=50 backup
```

需要按同样命名规则手工导出一份到宿主机（例如 v5 升级/数据库重建前或异地复制前）：

```bash
install -d -m 700 /home/anglao/msch-backups
cd /home/anglao/msch_backend
backup="/home/anglao/msch-backups/moshang-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T db pg_dump -U moshang -d moshang -Fc > "$backup"
docker compose exec -T db pg_restore --list < "$backup" > /dev/null
ls -lh "$backup"
```

从自动备份卷复制最近一份到宿主机目录：

```bash
cd /home/anglao/msch_backend
latest="$(docker compose exec -T backup sh -c 'ls -1t /backups/moshang-*.dump | head -n 1' | tr -d '\r')"
docker compose cp "backup:$latest" /home/anglao/msch-backups/
```

`pg_restore --list` 能读取备份且目录命令成功返回，只能说明文件可解析，不等于恢复演练已完成。不要用宿主机上直接复制运行中的 `pgdata` 卷代替 `pg_dump`。

**破坏性操作前的强制备份**：`backups` 卷只保留最近 3 份，v5 升级/重建后新的自动备份会滚动覆盖旧备份。计划执行 `db:reset:prod -- --yes`、v4→v5 升级或任何破坏性数据库操作前，必须先把一份经 `pg_restore --list` 校验的完整备份复制到服务器之外并确认可读取；只留在 `backups` 卷或 `/home/anglao/msch-backups` 不算离机备份，也不能作为升级后唯一可回退的数据来源。

头像位于 `static` 卷，不在数据库备份内。如需一并保存，可在 API 容器存在时复制：

```bash
docker compose cp api:/data/static "/home/anglao/msch-backups/static-$(date +%F-%H%M%S)"
```

头像丢失会导致历史头像无法显示，但用户可重新上传；数据库备份与恢复优先。

### 5.2 异地保存与保留

- 自动备份每 12 小时一份、只保留最近 3 份，本地覆盖约 24 小时（3 份 × 12 小时间隔）；必须在另一台机器或对象存储保留副本，只存在同一台服务器同一块盘上不算可用备份。异地副本的长期保留策略由运维按可接受的数据丢失窗口确定。
- 不要把仓库内置保留数改大来替代异地归档；服务器磁盘余量按 `df -h` 与 `docker system df` 定期检查。
- 备份包含用户数据和业务流水，属于敏感数据：限制目录权限，传输时使用受控通道；`.env`、GitHub 凭据、阿里云 AccessKey、微信 AppSecret 不随数据库备份复制，如需保存应单独加密。
- 异地复制需要在服务器 cron/运维平台中实际配置并验证成功，不能只写在本文件里；恢复演练应采用实际复制出的备份文件。

### 5.3 从备份恢复数据库

恢复会覆盖当前数据库。先确认目标备份文件、停止写入，并在当前数据库仍可访问时另存一份恢复前快照，避免误操作后连现状也无法保留。建议先在独立测试环境做一次恢复演练，确认备份可用后再操作生产。目标备份在 `backups` 卷中时，先按 5.1 节复制到宿主机 `/home/anglao/msch-backups/`。

恢复前先确认备份所属结构版本：当前 v5 镜像的备份可以直接恢复，然后执行 `db:check:prod` 校验；旧 v4 备份只用于回退到旧版 v4 应用（见 4.4），不能用 v5 镜像执行 `db:check:prod` 或 `db:reset:prod`，否则校验失败或清空旧数据。

```bash
cd /home/anglao/msch_backend

# 1. 验证目标文件可解析
docker compose exec -T db pg_restore --list \
  < /home/anglao/msch-backups/<目标备份>.dump > /dev/null

# 2. 停止所有写入口和自动备份；db 保持运行
docker compose stop api caddy backup

# 2.1 在当前数据库仍可访问时保存恢复前快照
pre_restore="/home/anglao/msch-backups/moshang-pre-restore-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T db pg_dump -U moshang -d moshang -Fc > "$pre_restore"
docker compose exec -T db pg_restore --list < "$pre_restore" > /dev/null

# 3. 删除并重建空数据库（会清空当前库，只在确认恢复目标后执行）
docker compose exec -T db psql -U moshang -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE moshang WITH (FORCE);"
docker compose exec -T db psql -U moshang -d postgres -v ON_ERROR_STOP=1 \
  -c "CREATE DATABASE moshang OWNER moshang;"

# 4. 导入备份，遇错立即停止
docker compose exec -T db pg_restore -U moshang -d moshang \
  --no-owner --exit-on-error \
  < /home/anglao/msch-backups/<目标备份>.dump

# 5. 校验 schema_meta 版本与校验和（当前 v5 不执行任何迁移），再恢复服务
#    仅适用于 v5 备份；回退到 v4 时不要执行本行，应按 4.4 启动旧版镜像
docker compose run --rm --no-deps api npm run db:check:prod
docker compose up -d
docker compose ps
docker compose logs --tail=100 backup
curl -fsS https://anglaoworkshop.xyz:35338/healthz
```

恢复完成后确认 `backup` 容器已重新启动并生成新的 `moshang-*.dump`，再核对关键业务数据（用户、场次、成员、给分/退分事件与历史记录），最后看服务日志。恢复前生成的备份文件不要立即删除，直到确认恢复结果和数据完整性。

如需恢复头像，把对应的 `static-*` 备份放回 `static` 数据卷，并保持 API 容器用户 `node` 对头像目录可写；恢复头像不影响数据库恢复。不要为了清空目录而运行 `docker compose down -v`，那会同时删除数据库和证书等全部卷。

## 6. 安全与凭据轮换

- `.env` 权限保持 `600`，只给部署/运维账号读取；不要粘贴到聊天、工单、日志或提交到 Git。GitHub 仓库使用最小权限的部署凭据，服务器上的私钥同样限制权限。
- 公网入站只保留 TCP 35338；不要开放 80、443、22、5432、3100、3101 等端口（服务器运维 SSH 入口由独立基础设施策略控制）。Caddy 的证书使用 DNS-01 验证，不依赖 80/443 入站。
- 阿里云 RAM 子账号只授予云解析 DNS 所需权限；AccessKey 泄露时先在阿里云禁用/轮换，再更新服务器 `.env`，不要等证书到期才处理。
- 定期更新操作系统安全补丁与 Docker Engine，关注 Caddy 与 Node 基础镜像的安全更新；升级 PostgreSQL 大版本不能只改镜像标签，需按独立方案备份、验证兼容性后再做。
- `backups` 卷、备份目录和备份文件按敏感数据管理；服务器账号使用 SSH 密钥而非共享密码，离职或不再使用的凭据及时撤销。

### 轮换凭据

| 凭据 | 操作 |
|---|---|
| `JWT_SECRET` | 用 `openssl rand -hex 32` 生成新值写入 `.env`，执行 `docker compose up -d api`。全部已签发 token 立即失效，客户端会被要求重新登录；确认前端按 202 重新登录流程工作后再安排轮换窗口 |
| 微信 `WX_SECRET` | 在微信公众平台重置 AppSecret 后立即更新 `.env` 的 `WX_SECRET`，执行 `docker compose up -d api`；两次操作之间的登录会失败，应选低峰窗口 |
| PostgreSQL 密码 | 先进入 `docker compose exec db psql -U moshang -d moshang`，用 `\password moshang` 修改数据库角色密码，再更新 `.env` 的 `POSTGRES_PASSWORD` 并执行 `docker compose up -d api`。不要只改 `.env`：`POSTGRES_PASSWORD` 只在首次初始化数据卷时生效，已有角色密码不会自动改变。新密码需为 URL 安全字符 |
| 阿里云 AccessKey | 为 RAM 子账号创建新 AccessKey 或启用新密钥，更新 `.env` 后执行 `docker compose up -d caddy` 并确认日志可完成 DNS 验证，再禁用/删除旧 AccessKey。使用主账号密钥或授予无关权限都是不必要的风险 |
| 管理台密码 | 执行 `docker compose run --rm api npm run admin:password:prod` 生成新哈希，替换 `.env` 的 `ADMIN_PASSWORD_HASH` 后执行 `docker compose --profile admin up -d admin`。管理进程重建后所有现有会话立即失效；不要把明文密码写入 `.env` 或命令参数 |

## 7. 故障排查

| 现象 | 先检查 | 处理方向 |
|---|---|---|
| 外部无法访问 `https://anglaoworkshop.xyz:35338` / `wss://anglaoworkshop.xyz:35338/ws` 或原始 TCP `anglaoworkshop.xyz:35338`、证书报错或无法签发 | DNS A/AAAA 记录是否指向本机、安全组/防火墙是否放行 TCP 35338、`docker compose ps` 中 `edge` 与 `api` 状态、`ss -ltnp \| grep 35338`、`docker compose logs api`（入口分流）与 `docker compose logs caddy` | 修正 DNS 或 35338 入站；确认 `edge` 服务使用 `network_mode: host` 并监听宿主机 `35338`，`api` 只发布 `127.0.0.1:35339:35338`、`caddy` 不发布 443、`INGRESS_TLS_TARGET=caddy:443` 可达、`DOMAIN` 正确、AccessKey 有效且具备云解析权限、服务器可出站访问阿里云与 ACME。宿主机与容器需启用 IPv6 套接字。不要用开放 80/443 替代 |
| 请求返回 502 | `docker compose ps` 中 `api` 是否健康、`docker compose logs api` | API 未启动或反复退出时先看日志。常见原因是 `.env` 缺必填值、`JWT_SECRET` 少于 32 字符、缺少微信凭据或容器构建失败；修复后用 `docker compose up -d api` 重建 |
| `/healthz` 返回 503 | `db` 状态和日志、磁盘空间、是否刚修改过数据库密码 | 数据库未就绪或 API 连不上数据库。不要在未确认前删除 `pgdata`；密码改动必须同时更新角色密码与 `POSTGRES_PASSWORD` 并重建 API |
| `docker compose` 报缺少变量或 API 启动即退出 | 是否在 `/home/anglao/msch_backend` 执行；Compose 必填的 `POSTGRES_PASSWORD`、`JWT_SECRET`、`DOMAIN`、阿里云 AccessKey 是否齐全；生产 API 还需要 `WX_APPID`、`WX_SECRET` | 按 `.env.example` 补齐 `.env`。`PUBLIC_BASE_URL` 虽有默认值，仍应设为当前对外地址。生产 API 强制 `WX_MOCK=0`，不要改回 mock |
| 数据库初始化/重置失败或新版本启动失败 | `db:init:prod`/`db:reset:prod -- --yes` 命令输出、镜像是否包含 `db/`、`docker compose logs api`、发布前离机备份是否可用 | 不要继续启动不兼容版本，也不要手工修改 `desk.schema_meta` 或恢复旧 `desk.schema_migrations`。确认是否误对非空旧库执行 `db:init:prod`（应改用 4.1 的停机备份后 `migrate:data:prod` 或 `db:reset:prod -- --yes`）；若已清空而需恢复数据，按 5.3 恢复备份，v4 旧备份必须配合旧版 v4 应用（见 4.4），不能由 v5 镜像直接读取 |
| `db:check:prod` 报结构版本或校验和不一致 | 当前镜像的 `db/schema.sql`、目标数据库是否仍为旧 v4/旧语音结构、镜像是否按最新代码重建 | 不要手工改 `desk.schema_meta` 绕过校验。首次部署用 `db:init:prod`；旧 v4 库按 4.1 停机备份后用 `migrate:data:prod` 迁入新基线空库或 `db:reset:prod -- --yes`；仅旧语音结构按 4.3 执行 `upgrade:voice:prod -- --yes`；随后重新执行 `db:check:prod` 应通过，并重建 `api` 确保使用新镜像 |
| 旧版小程序登录后立即断开/反复重连、连接日志出现 `4402` | 连接日志中的协议版本不匹配记录、微信后台当前发布的小程序版本、`docker compose logs api` | v5 后端会以 `close 4402` 拒绝旧 v4 帧，这是预期的不兼容保护；立即发布并验证 v5 小程序。不要为兼容旧版而降低服务端 `protocolVersion` |
| 小程序能打开但业务请求/推送失败、WebSocket 无法连接或 TCP 不更新/不重连 | 前端仓库 `msch_frontend` 的 `miniprogram/config/env.ts`、微信后台服务器域名（wss/request 为带 `:35338` 的 HTTPS/WSS 地址，TCP 为 `anglaoworkshop.xyz` 不填端口且前端固定端口 35338）、`docker compose logs api`、`docker compose logs caddy`、`ss -ltn` 是否只发布 35338、容器内 3100/3101 | 确认前端使用 `protocolVersion: 5` 的三通道配置（WS_URL、TCP_HOST/TCP_PORT、HTTP_BASE_URL 均指向 35338；静态地址与 `PUBLIC_BASE_URL` 一致），Caddy 将 `/ws` 与 `/api/v1` 反代到 `api:3100`，入口分流正常、IPv6 套接字可用；`/api/v1/events/poll` 需 Bearer 鉴权且客户端约每 2 秒轮询；协议不匹配（含旧 v4）会收到 `close` 帧 `4402`，token 无效收到 `4401` 后重登；`/healthz` 正常不代表持久连接或轮询链路正常 |
| 头像无法加载或上传后丢了 | `PUBLIC_BASE_URL`（应为 `https://anglaoworkshop.xyz:35338`）、域名/端口是否和前端一致、`static` 卷是否仍存在 | 修正对外地址并重建 API；v5 头像只通过 `/user/uploadAvatar` 更新并由服务端返回 `{url}` 入库（`/user/updateUserInfo` 不再接受头像字段，注册也不再接受头像），确认前端已按此改造、并保留旧头像清理逻辑；确认没有误删 `static` 卷。恢复备份前先确认文件在卷内，而不是只在宿主机临时目录 |
| 自动备份没有新文件或 `backup` 容器反复重启 | `docker compose ps backup`、`docker compose logs --tail=100 backup`、`POSTGRES_PASSWORD` 是否与当前数据库角色密码一致 | 自动备份每 12 小时执行一次，失败会清理临时文件并保留已有备份；确认 `db` 健康后执行 `docker compose exec backup /bin/sh /usr/local/bin/backup-db.sh --once` 定位错误。不要删除 `backups` 卷作为排查手段 |
| 磁盘被日志或备份写满 | `df -h`、`docker system df`、`docker compose exec backup du -sh /backups`、`/home/anglao/msch-backups` 大小 | 自动备份最多保留最近 3 份；清理手工或异地备份前确认保留量，检查容器日志与 Docker daemon 日志限制。不要用删除数据卷的方式释放空间 |
| 管理台地址打不开 | `docker compose --profile admin ps`、`admin` 日志、是否已执行 `docker compose --profile admin up -d`、`.env` 的 `ADMIN_BIND_IP` 是否为服务器局域网地址、`ss -ltn` 是否只在 `ADMIN_BIND_IP:ADMIN_LOCAL_PORT` 监听 | 从同一局域网终端请求 `http://<ADMIN_BIND_IP>:<ADMIN_LOCAL_PORT>/admin/`；确认 `admin` 容器健康。管理台不得通过公网 35338 或 Caddy 访问；不要把 `ADMIN_BIND_IP` 改成 `0.0.0.0` 或开放公网端口 |
| 管理台提示来源无效或无法登录 | 浏览器地址是否与 `http://ADMIN_BIND_IP:ADMIN_LOCAL_PORT` 一致、是否混用了不同 IP/主机名/端口、是否误配了公网域名 | 使用实际局域网地址同一来源访问；管理接口只接受 Origin 与 Host 一致的同源请求，拒绝跨源和非 HTTP(S) 来源。登录失败次数过多会暂时限速，稍后重试 |
| 管理台主机或连接指标不可用 | `docker compose --profile admin logs sysmon`、API 日志、`monitor` 卷是否存在 | 停止 `sysmon` 或 API 时对应区块显示不可用，其余页面仍可使用；确认 `sysmon` 以管理员启动的 profile 运行且没有挂载 Docker Socket。在线用户与流量区块不可用时，确认管理台与 API 共用 `monitor` 卷、API 为包含流量统计的新镜像；累计传输量在 API 容器重建或进程重启后归零属于预期行为。不要用放宽权限到宿主机根目录的方式修复 |
| 管理台数据库编辑按钮不可用 | `ADMIN_DB_WRITES` 是否为 `1`、当前表是否在可写白名单 | 默认只读是预期行为；`users` 只有昵称可改，省份/城市已随 v5 移除。计分、场次、成员、历史、outbox 和缓存表不能通过管理台写入，应通过业务接口或维护流程处理 |
| 管理台连接日志中客户端 IP 显示 `172.x`/`127.0.0.1` 等内网地址 | `edge` 服务是否运行、`docker compose ps` 中 `api` 端口是否为 `127.0.0.1:35339->35338/tcp`、`ss -ltnp \| grep 35338` 是否为 host-network 的 node/edge 监听、`api` 镜像是否包含入口 PROXY protocol 解析、`docker compose logs caddy` 是否报 PROXY protocol 解析失败 | 确认 `compose.yaml` 中 `edge` 使用 `network_mode: host`、`command: ["node","dist/src/edge.js"]`，`api` 只发布 `127.0.0.1:35339:35338`，且 `docker compose build api edge` 已重建两个镜像；公共 `35338` 不能再由 `api` 直接发布，否则流量不经过 `edge` 会丢失真实源地址。TLS 流需使用 Caddy 2.7+ 内置 `proxy_protocol` 监听器（当前 `Caddyfile`），无需也不会再编译第三方 proxyprotocol 插件（重复注册模块会导致 Caddy 启动报 `module already registered: caddy.listeners.proxy_protocol`）。`docker compose up -d` 后从外网 IPv4/IPv6 复测连接日志应分别显示客户端公网地址及 IPv4/IPv6 地址族。不要用放宽鉴权或把 API 暴露到公网的方式排查 |

常用确认命令：

```bash
cd /home/anglao/msch_backend
docker compose ps
docker compose config --services
docker compose logs --tail=200 api
docker compose logs --tail=200 caddy
docker compose logs --tail=200 backup
curl -fsS https://anglaoworkshop.xyz:35338/healthz
```
