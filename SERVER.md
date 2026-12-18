# 陌上茶话 · 服务器后端维护手册

更新日期：2026-12-18

本文是 `msch_backend` 仓库对应的服务器部署、日常更新、数据库备份与恢复、凭据轮换和故障排查的统一入口。本机开发与接口说明见 [README.md](README.md)；[docs/backend-planning-report.md](docs/backend-planning-report.md) 与 [docs/backend-development-and-deployment-report.md](docs/backend-development-and-deployment-report.md) 是设计背景，具体运维以本文和仓库实际配置为准。前端小程序位于独立仓库 `msch_frontend`，不在本仓库部署范围内。

以下命令默认由具备 Docker 权限、并能写入 `/home/anglao/msch_backend` 与 `/home/anglao/msch-backups` 的部署用户执行；权限不足时只对相应命令使用 `sudo`。

若文档与 `compose.yaml`、`Caddyfile`、`Dockerfile*`、`.env.example` 或前端仓库 `msch_frontend` 的域名配置不一致，以仓库实际配置为准，并同步修订本文。每次具体发布记录见 [RELEASE.md](RELEASE.md)。

## 1. 部署拓扑与固定约定

```text
微信小程序
   ├─ HTTPS/WSS 443（/ws、/api/v1、/api/v1/events/poll、/healthz、/static/avatars/*）
   │      ▼
   │   caddy:443（阿里云 DNS-01 自动申请/续期证书）→ api:3100
   └─ TCP 35338（原始 TCP 业务长连接）
          ▼
api 公网入口（INGRESS_PORT=35338，IPv6 双栈套接字；按首字节分流）
   ├─ TLS（0x16）→ caddy:443（兼容 https://anglaoworkshop.xyz:35338 静态/健康检查）
   └─ 其余 TCP / 空闲连接 → 同进程业务 TCP（保留真实客户端 IP；TCP_PORT=3101 仍监听供本机直连/测试）
   ▼
api（Node 26 + Fastify + WebSocket/TCP 长连接，HTTP 与业务同进程）
   │ Docker 内网 5432
   ▼
db（PostgreSQL 17）
   ▲
   │ Docker 内网 5432
backup（PostgreSQL 17 客户端，每 12 小时 pg_dump 到 backups 卷）
```

以下可选链路只在使用 `admin` profile 时启动，与公网入口完全分离：

```text
服务器本机浏览器，或通过 SSH 端口转发的管理终端
   │ http://127.0.0.1:ADMIN_LOCAL_PORT
   ▼
admin（独立管理进程；宿主机端口只绑定 127.0.0.1；不经过 Caddy 或公网）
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
| 对外入口 | `https://anglaoworkshop.xyz` / `wss://anglaoworkshop.xyz/ws`（443 发布到 Caddy，反代 `api:3100`）承载 WebSocket 业务长连接、HTTP 回退 `/api/v1<path>`、事件轮询 `/api/v1/events/poll`、`/healthz` 与静态头像 `/static/avatars/*`；`anglaoworkshop.xyz:35338` 承载原始 TCP 业务长连接（UTF-8 JSON 行协议、`protocolVersion: 4`），同端口 TLS 流入 Caddy 以兼容带端口 HTTPS 访问。持久连接与 HTTP 回退共用业务状态与业务码 |
| 健康检查 | `https://anglaoworkshop.xyz/healthz`（或 `https://anglaoworkshop.xyz:35338/healthz`），正常返回 `{"status":"ok"}`；数据库不可用返回 HTTP 503 与 `{"status":"error"}` |
| 入站端口 | 公网放行 TCP 443（HTTPS/WSS）与 TCP 35338（原始 TCP 业务长连接）；SSH 22 建议只允许管理 IP 或跳板机。不要开放 80、5432、3100、3101。管理台只发布到宿主机回环 `127.0.0.1:ADMIN_LOCAL_PORT`，不开放给局域网或公网。服务器需启用 IPv6 套接字支持（业务 TCP 与入口监听 `::` 双栈，可接受 IPv4-mapped 连接） |
| 出站 | 不做限制；构建需要访问镜像源、npm、Go 模块和 GitHub，运行需要访问微信 API 与阿里云 DNS API |
| 反向代理与分流 | `caddy` 将宿主机 443 发布到 Caddy 的 `https://{$DOMAIN}` 站点并反代到 `api:3100`，承担 `/ws`、`/api/v1`、`/api/v1/events/poll`、`/healthz` 与静态头像；`api` 将容器内 `35338` 发布到宿主机，按连接首字节分流：TLS 转发到 `caddy:443`，其余直接交给同进程业务 TCP 处理（保留真实客户端地址；业务 TCP 端口 `3101` 仍单独监听供本机直连/测试） |
| 证书 | 通过 `github.com/caddy-dns/alidns` 做 DNS-01 验证，不依赖 80/443 入站，也不需要手工创建 TXT 记录；`DOMAIN` 的 DNS 必须托管在阿里云云解析 |
| API 配置 | `compose.yaml` 固定 `NODE_ENV=production`、`WX_MOCK=0`、`PORT=3100`、`TCP_PORT=3101`、`INGRESS_PORT=35338`、`INGRESS_TLS_TARGET=caddy:443`、`STATIC_DIR=/data/static`，并从 `POSTGRES_PASSWORD` 生成 `DATABASE_URL`。`PUBLIC_BASE_URL` 默认 `https://anglaoworkshop.xyz`。API 进程的 HTTP、公网入口与业务 TCP 均监听 IPv6 双栈 `::` |
| 数据卷 | `pgdata`（数据库）、`backups`（数据库自动备份，最多 3 份）、`static`（上传头像）、`caddy_data`（证书与 ACME 状态）、`caddy_config`；实际卷名带 Compose 项目名前缀，操作时不要依赖手写卷名 |
| 数据库命名与备份 | 生产库固定 `moshang`、生产角色 `moshang`，测试库使用独立 `moshang_test`；`backup` 服务每 12 小时执行一次 `pg_dump -Fc` 并校验，文件名为 `moshang-YYYYMMDDTHHMMSSZ.dump`（UTC），只保留最近 3 份；自动备份只保存到本机 `backups` 卷，异地复制仍需人工执行 |
| 配置文件 | `Caddyfile` 以只读方式挂载；`.env` 只存在于服务器并被 Git 忽略，权限设为 `600` |
| 管理台（可选） | 使用 Compose `admin` profile 时才启动管理进程与宿主机指标采集器；管理端口只绑定宿主机回环地址，通过本机浏览器或 SSH 端口转发访问，不需要管理域名或管理员 TLS 证书。公网 Caddy 不代理管理路径 |

当前仓库的自动化边界：

- 前端地址固定在前端仓库 `msch_frontend` 的 `miniprogram/config/env.ts` 生产配置中；更换域名或端口时，必须同步该文件、微信公众平台的 request/socket/TCP/downloadFile 合法域名并重新发布小程序。
- 业务 TCP 长连接监听使用 IPv6 套接字族（`::` 双栈，`ipv6Only: false`）；服务器或容器若禁用 IPv6，入口与业务 TCP 将无法启动，需先在操作系统/Docker 层启用 IPv6 套接字支持。
- `compose.yaml` 的 `backup` 服务每 12 小时自动备份一次数据库并保留最近 3 份，但没有异地复制、外部监控告警和日志轮转配置。第 5 节的异地复制与恢复演练仍需人工执行。
- 健康检查用于启动顺序和状态展示；容器进入 `unhealthy` 不会自动重启，需要按本文人工处理。
- 生产镜像由 Docker 构建并按 Compose 服务名管理，没有按 Git 提交保留的镜像标签；代码回滚靠重新构建稳定提交，不能假设旧镜像仍在本地可用。
- 管理台默认关闭，且公网 Caddy 没有管理台路由；启用后只把端口发布到宿主机回环地址 `127.0.0.1`，由本机或 SSH 隧道访问。管理台不是公网小程序接口的一部分。

## 2. 首次部署

### 2.1 前置条件

- Linux 云服务器（Ubuntu 24.04 LTS 即可），已安装 Docker Engine 和 Docker Compose 插件。
- 域名 A 记录已指向服务器公网 IP，DNS 托管在阿里云云解析；中国大陆服务器还需完成 ICP 备案。
- 安全组和系统防火墙放行 TCP 443 与 TCP 35338，SSH 22 仅对管理来源开放。管理台只监听宿主机回环地址，不需要、也不应为它开放防火墙端口。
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
curl -fsS https://anglaoworkshop.xyz/healthz
```

确认服务与数据正常、观察一段时间后，再删除旧目录 `/home/anglao/moshang` 和临时备份 `.moshang-backend.env.bak`；旧 GitHub 仓库 `AngLao/msch` 仅作历史归档，不再用于部署。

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
| `PUBLIC_BASE_URL` | 当前对外地址，生产为 `https://anglaoworkshop.xyz`（标准 HTTPS 443），用于拼接头像等静态资源 URL；升级自旧版时确认 `.env` 中不再保留 `:35338` 后缀，否则新头像 URL 仍会带旧端口 |
| `TCP_PORT` / `INGRESS_PORT` / `INGRESS_TLS_TARGET` | 生产 Compose 固定为容器内业务 TCP `3101`、公网入口 `35338` 与 Caddy 内部 HTTPS 上游 `caddy:443`；`.env.example` 保留同名项供本地或非 Compose 运行参考，本地不启用公网入口时设 `INGRESS_PORT=0` |
| `DOMAIN` | 纯域名，不带协议和端口，例如 `anglaoworkshop.xyz`；用于 Caddy 站点与证书 |
| `ALIYUN_ACCESS_KEY_ID` / `ALIYUN_ACCESS_KEY_SECRET` | RAM 子账号凭据，供 Caddy 通过 DNS-01 增删验证记录 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD_HASH` | 管理台独立登录凭据。只在启用 `admin` profile 时需要；密码哈希用 `admin:password:prod` 生成，`.env` 不保存明文密码 |
| `ADMIN_DB_WRITES` | 管理台数据库编辑开关，默认 `0`；只有确认需要浏览器修改白名单字段时才设为 `1` |
| `ADMIN_LOCAL_PORT` | 管理台发布到宿主机 `127.0.0.1` 的端口，默认 `9443`；没有管理域名，也不需要 TLS 证书。远程管理使用 SSH 端口转发 |

`.env` 是敏感文件：只在服务器维护，权限 `600`，不要提交、不要随数据库备份外传；如确需留副本，应单独加密保存。更换服务器或重新初始化数据卷时，必须重新准备一份有效的 `.env`。

### 2.4 构建、迁移、启动

```bash
cd /home/anglao/msch_backend
docker compose build
docker compose up -d db
# 等 docker compose ps 中 db 显示 healthy 后再执行迁移
docker compose run --rm --no-deps api npm run migrate:prod
docker compose up -d
docker compose ps
docker compose logs --tail=100 api
docker compose logs --tail=100 caddy
docker compose logs --tail=100 backup
```

- 首次 `docker compose build` 会构建 `api` 和内置阿里云 DNS 插件的 Caddy 镜像，后者要拉取 Go 模块，可能较慢。中途失败先检查出站网络和 Docker 构建日志。
- 生产镜像构建不复制 `test/`（`.dockerignore` 已排除测试目录），测试通过本地或 CI 的 `npm test` 执行。不要在 `Dockerfile` 中恢复 `COPY test ./test`，否则构建上下文缺少该目录时会报 `"/test": not found`。
- 迁移由 `desk.schema_migrations` 记录，只执行尚未应用的迁移文件；不要手工删除该表记录来“重跑迁移”。
- 新增迁移 `009_drop_legacy_tables.sql` 会永久删除历史旧表 `desks/desk_members/score_records/hidden_desks`，执行前必须确认已有可用备份（见第 5 节）；首次启动后 `backup` 服务会立即生成第一份备份，之后每 12 小时一次。
- 新增迁移 `010_openid_identity.sql` 会把业务表中的用户标识从内部成员 id 改写为微信 openid，并重算历史快照 `content_hash` 与事件 `contentHash`、重命名昵称语音缓存文件；执行前必须备份数据库与 `static` 数据卷，且只能通过 `npm run migrate:prod` 执行（迁移执行器会在同一事务内完成历史哈希重算与语音文件改名）。
- `db` 不发布宿主机端口；`caddy` 发布宿主机 `443:443`（HTTPS/WSS 与 HTTP 回退/事件轮询），`api` 发布 `35338:35338`（原始 TCP 业务入口，容器内再由 TLS/原始 TCP 分流）。
- Caddy 首次申请证书需要一段时间，失败时看 `docker compose logs caddy`，确认 DNS、RAM 权限、AccessKey 和出站网络。

### 2.5 首次验证

在服务器或外部网络执行：

```bash
curl -fsS https://anglaoworkshop.xyz/healthz
# 期望：{"status":"ok"}
```

若服务器无法回环访问自己的公网域名，可在服务器上用 `--resolve` 直接验证本机 Caddy 与证书：

```bash
curl -fsS --resolve anglaoworkshop.xyz:443:127.0.0.1 \
  https://anglaoworkshop.xyz/healthz
```

再从外部网络访问同一地址，并在微信开发者工具/真机确认登录、开桌、给分、WebSocket/TCP 实时同步、HTTP 回退/事件轮询和头像加载。`/healthz` 会实际查询数据库，返回 503 表示 API 连不上数据库，不能只根据容器是否运行判断服务正常。

前端生产配置位于前端仓库 `msch_frontend` 的 `miniprogram/config/env.ts`，当前为：

```text
WS_URL        wss://anglaoworkshop.xyz/ws
TCP_HOST      anglaoworkshop.xyz
TCP_PORT      35338
HTTP_BASE_URL https://anglaoworkshop.xyz
STATIC_BASE   https://anglaoworkshop.xyz/static
```

前端按 WebSocket → TCP（IPv6 套接字族）→ HTTP 回退的优先级自动切换，持久连接协议版本均为 `protocolVersion: 4`；HTTP 活动时通过 `POST /api/v1/events/poll` 获取实时推送。微信公众平台需要同时配置 socket 合法域名 `wss://anglaoworkshop.xyz`、request 合法域名 `https://anglaoworkshop.xyz` 与 TCP 合法域名 `anglaoworkshop.xyz`（不填写端口；覆盖 TCPSocket、request 与 downloadFile）。域名、端口、前端配置和后台合法域名必须一致。

不要为了验证业务而给生产环境开启 `WX_MOCK=1` 或运行冒烟脚本。`compose.yaml` 已把 API 的 `WX_MOCK` 固定为 `0`，后端在生产环境检测到 mock 也会拒绝启动；计分等端到端冒烟应在本地或独立测试环境执行。

### 2.6 查询用户与指定管理员

新库没有任何管理员。先让管理员本人通过小程序完成注册，再用 admin 命令行工具查询用户并按微信 `openid` 授权。命令在 `api` 容器内执行，使用与线上 API 相同的数据库连接：

```bash
cd /home/anglao/msch_backend

# 查询注册用户：每行一个 JSON，包含 openid、nickname、avatar_url、role、create_time
docker compose exec api npm run admin -- list

# 按微信 openid 授予管理员（替换为 list 结果中的完整 openid，不要保留尖括号）
docker compose exec api npm run admin -- grant '<openid>'

# 按微信 openid 撤销管理员
docker compose exec api npm run admin -- revoke '<openid>'
```

- `openid` 是小程序身份的微信唯一 ID，也是管理员的唯一标识；`desk.users.openid` 已有 `NOT NULL UNIQUE` 约束，同一个微信身份只能对应一条用户记录，不会重复生成管理员。
- 授权使用真实 `openid`，不使用内部成员 `id`，不要把 `<openid>` 或尖括号原样传入。找不到用户时工具会明确提示，先确认该微信用户已完成注册并重新复制 `list` 中的完整 `openid`。
- 授权成功会输出“已授予管理员”和实际 `role=admin`。角色每次请求从数据库读取，立即生效，不需要重启 API 或重新签发 token。
- 管理员在小程序重新进入「我的」后会看到「管理员」标识以及「房间管理」「全部历史」入口。若 `list` 已显示 `role=admin` 但小程序仍没有入口，先切到其他页面再返回「我的」或重新打开小程序；仍无效则确认可用 `api` 容器是按下文第 4 节重建的新版本，并且小程序已重新编译发布。
- 如果提示 `missing script: admin`，说明服务器运行的 `api` 镜像还是旧版本，需按第 4 节拉取代码、重建 `api` 并重建容器；如果提示数据库缺少 `desk.users.role`，说明迁移未执行，先备份数据库，再执行 `docker compose run --rm --no-deps api npm run migrate:prod` 并重建 `api`。`api` 容器未运行时，可把 `exec api` 换成 `run --rm --no-deps api`。
- `nickname`、`avatar_url` 分别是注册名称和头像地址；`role` 为 `user` 或 `admin`。`openid` 在本地 `WX_MOCK=1` 联调时为按微信 code 规范化得到的模拟标识（同样满足 openid 格式），生产环境是真实微信 openid；查询结果只在受控运维终端查看。
- 应用内不提供任命或撤销管理员。需要多个管理员时，让其他管理员也先注册并执行同样的 `grant`；如该管理员当前是某个房间的桌主，可由其他管理员在小程序中转移桌主。
- 固定房间为 `1`、`2`、`3` 号，默认展示名为「大房」「小房」「四楼」，同一房间同时只能有一场进行中的对局；每次结束并重新开始都会生成新场次，上一场成员和分数不会带入。

## 3. 日常巡检与常用操作

```bash
cd /home/anglao/msch_backend
docker compose ps
docker compose logs --tail=100 api
docker compose logs --tail=100 caddy
docker compose logs --tail=100 db
docker compose logs --tail=100 backup
```

正常状态为 `db` 与 `api` 均 `healthy`、`caddy` 正在运行；随后再用 `curl -fsS https://anglaoworkshop.xyz/healthz` 与 `ss -ltn` 确认 443、35338 监听正常。日志检查无需常驻 `-f`，只有排查问题时才跟随输出，避免终端断开后留下无用会话。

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

### 3.1 本机管理台（可选）

管理台用于数据库可视化浏览与受控修改、服务器与连接指标、语音缓存检查。它只在 `admin` profile 下启动，默认部署不受影响。管理台不需要管理域名、TLS 证书或局域网放行：Compose 只把容器端口发布到宿主机回环地址 `127.0.0.1:${ADMIN_LOCAL_PORT:-9443}`，不监听 `0.0.0.0`，也不经过公网 Caddy。运行总览中的「当前连接用户与业务流量」展示当前在线用户 ID、昵称、连接数、最早连接时间，以及当前业务 TCP/WebSocket 长连接的收发数据量、当前进程累计传输总量和已认证/未认证连接数；统计包含业务 TCP 与 WebSocket 应用层收发字节（含协议与心跳帧，不含 HTTPS 静态资源），累计值从 API 进程本次启动开始，API 重启后归零。

访问方式：

- 在服务器本机浏览器打开 `http://127.0.0.1:9443/admin/`。
- 从管理终端远程访问时使用 SSH 本地端口转发，保持该会话打开：

  ```bash
  ssh -N -L 127.0.0.1:9443:127.0.0.1:9443 anglao@ANGLAO-desktop
  # 另开终端或本机浏览器，访问 http://127.0.0.1:9443/admin/
  ```

  本机端口被占用时可改为 `-L 127.0.0.1:19443:127.0.0.1:9443`，浏览器使用 `http://127.0.0.1:19443/admin/`；不要加 `-g` 或把本地监听地址改成 `0.0.0.0`。用完后断开 SSH 即可停止远程访问。

首次启用：

```bash
cd /home/anglao/msch_backend

# 1. 构建包含管理入口的 API 镜像并交互生成密码哈希（密码不回显）
docker compose build api
docker compose run --rm api npm run admin:password:prod

# 2. 编辑 .env，写入 ADMIN_USERNAME、上一步输出的 ADMIN_PASSWORD_HASH、
#    默认只读的 ADMIN_DB_WRITES=0 和本机端口 ADMIN_LOCAL_PORT=9443；
#    不需要 ADMIN_DOMAIN、ADMIN_BIND_IP 或 ADMIN_PUBLIC_PORT
chmod 600 .env

# 3. 应用包含审计表的迁移（先按第 5 节备份）
docker compose run --rm --no-deps api npm run migrate:prod

# 4. 构建并启动管理进程与指标采集器
docker compose --profile admin build
docker compose --profile admin up -d
docker compose --profile admin ps
docker compose --profile admin logs --tail=100 admin sysmon
```

本机验证：

```bash
# 启动后应返回 200
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:9443/admin/

# 应显示 127.0.0.1:9443，不能显示 0.0.0.0:9443 或 *:9443
ss -ltn | grep ':9443'
```

说明：

- 管理台默认只读，`ADMIN_DB_WRITES=0`。需要浏览器修改用户昵称、省份或城市时，确认风险后将 `.env` 的 `ADMIN_DB_WRITES` 改为 `1`，再执行 `docker compose --profile admin up -d admin`。计分、场次、成员、历史、outbox、序号和语音缓存表始终只读；修改成功会写入 `desk.admin_audit_log`，记录操作者、表、主键、修改列名和时间，不记录字段值。
- 管理台通过本机 HTTP 访问，Cookie 不设置 `Secure`，只依赖宿主机回环绑定、`HttpOnly`、`SameSite=Strict`、同源 Origin 和 CSRF 令牌保护。远程访问必须走 SSH 端口转发，不要把该端口改绑到局域网地址、反向代理或公网入口。
- 管理台「连接日志」展示业务 TCP/WebSocket 最近 500 条连接事件与业务请求的操作路径、结果、用户和客户端 IP（IPv4-mapped 地址规范化为 IPv4），只保存在 API 进程内存，API 重启后清空；HTTP 回退业务请求以连接 ID `0` 记录，高频事件轮询不逐条记录；不记录 token、openid 或原始报文，IP 不写入数据库。TCP 客户端 IP 由公网入口直接交给同进程业务 TCP 时保留；经 Caddy 的 WebSocket/HTTP 连接优先取反向代理提供的 `X-Forwarded-For`。
- `admin` 进程不接收 `JWT_SECRET`、微信或 TTS 凭据。登录凭据独立于小程序；会话只保存在管理进程内存中，重启 `admin`、修改密码或重建容器后需要重新登录。容器内 `admin:3200` 仅用于宿主机回环端口映射和健康检查，不对公网发布。
- 旧版本若配置过管理域名或 `caddy-admin`，新版本不再使用 `ADMIN_DOMAIN`、`ADMIN_BIND_IP`、`ADMIN_PUBLIC_PORT` 和 `Caddyfile.admin`，可以从 `.env` 删除这些变量并停止旧的 `caddy-admin` 容器；若旧 `caddy-admin` 仍占用端口，首次升级改用 `docker compose --profile admin up -d --remove-orphans` 清理旧容器。不要删除数据库、静态资源或 Caddy 的 `caddy_data` 卷。
- 修改昵称后不会从管理进程直接调用游戏 API 的 TTS 队列；游戏 API 在读取房间语音时发现昵称哈希不匹配会按现有逻辑重新生成，期间管理台缓存检查显示为昵称变化或待处理。
- `sysmon` 使用 `network_mode: host` 读取宿主机网络命名空间和只读 `/proc`，不发布端口，不挂载 Docker Socket，根文件系统只读、非 root、丢弃全部 Linux capabilities 并禁止提权。它仍然能看到宿主机网络栈和内核统计，属于比普通 API 容器更高的权限；不启用管理 profile 时不会运行。不要给它挂载 Docker Socket 或其他宿主机目录。
- 默认部署和未启用 profile 时，公网 Caddy 不会启动或代理任何管理路径。需要暂时停止管理台时执行 `docker compose stop admin sysmon`，不要使用 `docker compose down -v`。
- 公网入口 `https://anglaoworkshop.xyz/admin/` 与 `https://anglaoworkshop.xyz:35338/admin/` 均不提供管理台页面；管理台无法从其他局域网主机直接访问，只能通过服务器本机或 SSH 端口转发。

## 4. 更新发布

更新前先按第 5 节做一次数据库备份；涉及新版本的业务验证或数据库迁移时，优先在本地/测试环境跑通。发布过程会有短暂的 API 重建窗口，客户端会自动重连并重新拉取数据。

迁移 `002_roles_and_fixed_rooms.sql` 是业务规则升级：新增用户角色与固定房间编号，并会把升级前仍在进行的自由开桌统一结束（成员、分数和流水保留，不删除数据）。从旧版本升级时必须先备份，再执行迁移；升级后由管理员在「我的 → 房间管理」重新开始固定房间并分享新入口。

迁移 `003_live_history.sql` 新增 Live/History/Outbox 表、事件序号触发器与不可变触发器。生产旧数据导入与校验脚本已随旧表清理一并移除；当前版本不再提供 `migrate:data:*` 脚本，也不得对已上线数据重新执行旧导入。迁移 `009_drop_legacy_tables.sql` 在确认当前版本数据稳定后删除历史旧表，执行前必须先备份，执行后不可通过旧表回退，只能按第 5 节用备份恢复。

```bash
cd /home/anglao/msch_backend
git status --short
git fetch origin main
git log --oneline HEAD..origin/main
git pull --ff-only origin main

docker compose build api
# 仅当已启用管理台 profile 时取消下面两行注释，连同管理进程与采集器一起重建：
# docker compose --profile admin build
# docker compose --profile admin up -d
# Dockerfile.caddy 或 Caddy 插件定义有变化时再执行；否则复用已有镜像：
# docker compose build caddy

# 先按第 5.1 节做一次数据库备份（009 会删除历史旧表；010 会改写用户标识并重算历史哈希，均不可逆）
# 先迁移，再启动新代码；迁移失败时不要继续 up -d
docker compose run --rm --no-deps api npm run migrate:prod
docker compose up -d

# 仅当本次 Caddyfile 有改动时执行
docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile

docker compose ps
docker compose logs --tail=100 api
docker compose logs --tail=100 backup
curl -fsS https://anglaoworkshop.xyz/healthz
```

说明：

- 如果 `git status --short` 显示服务器上有已跟踪文件的修改，先查明来源，不要覆盖；如果 `git pull --ff-only` 被拒绝，说明服务器历史与远端分叉，停下检查，不要使用 force push 或 `git reset --hard`。
- `.env` 被 Git 忽略，正常不会出现在 `git status` 中，`git pull` 也不会覆盖它；更新后仍要确认没有新增必填环境变量。可先用 `git diff HEAD..origin/main -- .env.example compose.yaml` 核对是否需要补配置。
- `Dockerfile.caddy` 的 builder 阶段固定 `GOPROXY=https://goproxy.cn,direct` 与 `GOSUMDB=sum.golang.google.cn`，供国内服务器下载 Go 模块与校验和；需要更换代理时修改该文件后重新执行 `docker compose build caddy`，并同步更新本条说明。
- 本次多协议适配把 WebSocket/HTTP 回退恢复到标准 HTTPS 443：执行 `docker compose up -d` 后确认 `caddy` 映射 `443:443`、`api` 映射 `35338:35338`，`INGRESS_TLS_TARGET=caddy:443`，容器与宿主机均有 IPv6 套接字支持；`.env` 的 `PUBLIC_BASE_URL` 改为 `https://anglaoworkshop.xyz`。安全组和系统防火墙放行 TCP 443 与 35338。
- 迁移由当前新镜像以 `migrate:prod` 独立执行。当前迁移执行器把每个文件的 SQL（以及 `010_openid_identity.sql` 的历史哈希重算与语音缓存改名后置步骤）包在同一事务里，失败会回滚并返回非零；遇到失败不要启动新版本继续对外服务，确认原因后再处理，必要时用备份恢复。
- 生产环境不要运行 `npm run smoke` 或修改 `WX_MOCK`。冒烟脚本依赖 mock 微信身份，只适用于本地/独立测试环境。
- 发布后用真实小程序走一遍关键链路（登录、开桌/加入、给分、退分、WebSocket/TCP v4 同步、HTTP 回退与事件轮询、历史记录/离线缓存、隐藏恢复、管理员历史、头像），再观察一段日志。`/healthz` 只代表 API 与数据库连接正常，不代表业务功能已验证。本次新增 WebSocket `/ws`、HTTP 回退 `/api/v1<path>` 与 `/api/v1/events/poll`，协议版本仍为 `protocolVersion: 4`；后端先上线后发布新版小程序，旧版仅用 TCP v4 的前端不受影响。
- 本次用户身份统一为 openid：`/user/login` 返回 `openid`，`/user/getUserInfo` 返回 `openid` 与 `profileUpdatedAt`，新增 `/user/getProfiles`，`/user/register` 与 `/user/updateUserInfo` 返回 `UserProfile`；实时/历史/语音/管理员接口中的用户标识字段均为 openid；`/live/getInviteCode` 的落地页已改为 `pages/home/index?scene=<roomNo>`。这是破坏性变更：必须先用新镜像执行迁移 010，再上线后端，最后发布同步改造的新版小程序；旧版小程序与旧版 token 不再兼容。迁移前确认已备份数据库与 `static` 数据卷。
- 启用管理台 profile 时，除公网检查外，还应在本机或 SSH 端口转发后打开 `http://127.0.0.1:9443/admin/` 验证登录、指标和数据库页；用 `ss -ltn` 确认管理端口只绑定 `127.0.0.1`。迁移 `008_admin_audit_log.sql` 只新增只读审计元数据表，不改业务数据；不要在未备份时跳过迁移。
- 旧表 `desks/desk_members/score_records/hidden_desks` 已由 `009_drop_legacy_tables.sql` 删除，不再保留；升级后确认 `to_regclass` 均为空，并用 `docker compose logs --tail=100 backup` 确认自动备份服务已生成第一份 `moshang-*.dump`。
- 迁移 `010_openid_identity.sql` 完成后可执行 `SELECT count(*) FROM desk.users WHERE openid !~ '^[A-Za-z0-9_-]{1,64}$'` 应为 `0`，并确认 `desk.user_voice_clips.path` 已按 openid 更新、历史详情 `contentHash` 与返回内容一致。

### 回退上一版应用

没有迁移回退脚本，也不应假设数据库迁移可以逆向执行。回退前先判断新旧代码是否都能使用当前数据库结构；若数据库结构已不兼容，需要同时按第 5 节恢复发布前备份，这会丢失备份之后写入的数据。

```bash
cd /home/anglao/msch_backend
git log --oneline -n 5
git status --short
git switch --detach <确认可用的提交>
docker compose build api
docker compose up -d api
docker compose logs --tail=100 api
```

如果回退涉及的故障在 Caddyfile、Compose 或其他镜像，也要对相应文件/服务执行同样步骤。紧急处理结束后，回到 `main` 并重新部署：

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

需要按同样命名规则手工导出一份到宿主机（例如迁移前或异地复制前）：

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

# 5. 补跑备份点之后尚未应用的迁移，再恢复服务
docker compose run --rm --no-deps api npm run migrate:prod
docker compose up -d
docker compose ps
docker compose logs --tail=100 backup
curl -fsS https://anglaoworkshop.xyz/healthz
```

恢复完成后确认 `backup` 容器已重新启动并生成新的 `moshang-*.dump`，再核对关键业务数据（用户、牌桌、给分流水、历史记录），最后看服务日志。恢复前生成的备份文件不要立即删除，直到确认恢复结果和数据完整性。

如需恢复头像，把对应的 `static-*` 备份放回 `static` 数据卷，并保持 API 容器用户 `node` 对头像目录可写；恢复头像不影响数据库恢复。不要为了清空目录而运行 `docker compose down -v`，那会同时删除数据库和证书等全部卷。

## 6. 安全与凭据轮换

- `.env` 权限保持 `600`，只给部署/运维账号读取；不要粘贴到聊天、工单、日志或提交到 Git。GitHub 仓库使用最小权限的部署凭据，服务器上的私钥同样限制权限。
- 入站仅保留 443、35338 和受控 SSH；不要开放 80、5432、3100、3101。Caddy 的证书使用 DNS-01 验证，不依赖 80 入站。
- 阿里云 RAM 子账号只授予云解析 DNS 所需权限；AccessKey 泄露时先在阿里云禁用/轮换，再更新服务器 `.env`，不要等证书到期才处理。
- 定期更新操作系统安全补丁与 Docker Engine，关注 Caddy 与 Node 基础镜像的安全更新；升级 PostgreSQL 大版本不能只改镜像标签，需按独立迁移方案备份后再做。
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
| 外部无法访问 `https://anglaoworkshop.xyz` / `wss://anglaoworkshop.xyz/ws` 或 `:35338`、证书报错或无法签发 | DNS A/AAAA 记录是否指向本机、安全组/防火墙是否放行 TCP 443 与 35338、`docker compose ps` 端口映射、`docker compose logs api`（入口分流）与 `docker compose logs caddy` | 修正 DNS 或 443/35338 入站；确认 `caddy` 发布 `443:443`、`api` 发布 `35338:35338`、`INGRESS_TLS_TARGET=caddy:443` 可达、`DOMAIN` 正确、AccessKey 有效且具备云解析权限、服务器可出站访问阿里云与 ACME。容器与宿主机需启用 IPv6 套接字。不要用开放 80 替代 DNS-01 |
| 请求返回 502 | `docker compose ps` 中 `api` 是否健康、`docker compose logs api` | API 未启动或反复退出时先看日志。常见原因是 `.env` 缺必填值、`JWT_SECRET` 少于 32 字符、缺少微信凭据或容器构建失败；修复后用 `docker compose up -d api` 重建 |
| `/healthz` 返回 503 | `db` 状态和日志、磁盘空间、是否刚修改过数据库密码 | 数据库未就绪或 API 连不上数据库。不要在未确认前删除 `pgdata`；密码改动必须同时更新角色密码与 `POSTGRES_PASSWORD` 并重建 API |
| `docker compose` 报缺少变量或 API 启动即退出 | 是否在 `/home/anglao/msch_backend` 执行；Compose 必填的 `POSTGRES_PASSWORD`、`JWT_SECRET`、`DOMAIN`、阿里云 AccessKey 是否齐全；生产 API 还需要 `WX_APPID`、`WX_SECRET` | 按 `.env.example` 补齐 `.env`。`PUBLIC_BASE_URL` 虽有默认值，仍应设为当前对外地址。生产 API 强制 `WX_MOCK=0`，不要改回 mock |
| 迁移失败或新版本启动失败 | 迁移命令输出、`docker compose logs api`、发布前备份是否可用 | 不要继续启动新版本或手工改 `desk.schema_migrations` 掩盖失败。根据错误修复；必要时回退应用，数据库不兼容时按第 5 节恢复备份并接受备份后的数据丢失 |
| 小程序能打开但业务请求/推送失败、WebSocket 无法连接或 TCP 不更新/不重连 | 前端仓库 `msch_frontend` 的 `miniprogram/config/env.ts`、微信后台服务器域名（wss/request 为 `https://anglaoworkshop.xyz`，TCP 为 `anglaoworkshop.xyz` 不填端口）、`docker compose logs api`、`docker compose logs caddy`、`ss -ltn` 是否监听 443 与 35338、容器内 3100/3101 | 确认前端使用 `protocolVersion: 4` 的三通道配置（WS_URL、TCP_HOST/TCP_PORT、HTTP_BASE_URL），Caddy 将 `/ws` 与 `/api/v1` 反代到 `api:3100`，入口分流正常、IPv6 套接字可用；`/api/v1/events/poll` 需 Bearer 鉴权且客户端约每 2 秒轮询；协议不匹配会收到 `close` 帧 `4402`，token 无效收到 `4401` 后重登；`/healthz` 正常不代表持久连接或轮询链路正常 |
| 头像无法加载或上传后丢了 | `PUBLIC_BASE_URL`（应为 `https://anglaoworkshop.xyz`）、域名/端口是否和前端一致、`/static/avatars/*` 路由是否忽略 `?v=` 查询参数、`static` 卷是否仍存在 | 修正对外地址并重建 API；确认 `/user/updateUserInfo` 原样保存带查询参数的头像 URL、静态路由忽略查询参数；确认没有误删 `static` 卷。恢复备份前先确认文件在卷内，而不是只在宿主机临时目录 |
| 自动备份没有新文件或 `backup` 容器反复重启 | `docker compose ps backup`、`docker compose logs --tail=100 backup`、`POSTGRES_PASSWORD` 是否与当前数据库角色密码一致 | 自动备份每 12 小时执行一次，失败会清理临时文件并保留已有备份；确认 `db` 健康后执行 `docker compose exec backup /bin/sh /usr/local/bin/backup-db.sh --once` 定位错误。不要删除 `backups` 卷作为排查手段 |
| 磁盘被日志或备份写满 | `df -h`、`docker system df`、`docker compose exec backup du -sh /backups`、`/home/anglao/msch-backups` 大小 | 自动备份最多保留最近 3 份；清理手工或异地备份前确认保留量，检查容器日志与 Docker daemon 日志限制。不要用删除数据卷的方式释放空间 |
| 管理台本机地址打不开 | `docker compose --profile admin ps`、`admin` 日志、是否已执行 `docker compose --profile admin up -d`、`ADMIN_LOCAL_PORT` 是否冲突 | 在服务器本机请求 `http://127.0.0.1:<端口>/admin/`；远程访问需保持 SSH 端口转发。确认 `ss -ltn` 中端口只绑定 `127.0.0.1`，不要把管理端口改为局域网或公网绑定 |
| 管理台提示来源无效或无法登录 | 浏览器地址是否是当前转发的本机地址，是否混用了 `localhost` 与 `127.0.0.1` 或不同端口 | 使用页面实际来源的完整地址；管理接口只接受 Origin 与 Host 一致的同源请求，拒绝跨源和非 HTTP(S) 来源。登录失败次数过多会暂时限速，稍后重试 |
| 管理台主机或连接指标不可用 | `docker compose --profile admin logs sysmon`、API 日志、`monitor` 卷是否存在 | 停止 `sysmon` 或 API 时对应区块显示不可用，其余页面仍可使用；确认 `sysmon` 以管理员启动的 profile 运行且没有挂载 Docker Socket。在线用户与流量区块不可用时，确认管理台与 API 共用 `monitor` 卷、API 为包含流量统计的新镜像；累计传输量在 API 容器重建或进程重启后归零属于预期行为。不要用放宽权限到宿主机根目录的方式修复 |
| 管理台数据库编辑按钮不可用 | `ADMIN_DB_WRITES` 是否为 `1`、当前表是否在可写白名单 | 默认只读是预期行为；只有用户资料的昵称、省份、城市可改。计分、历史、成员、outbox 和缓存表不能通过管理台写入，应通过业务接口或维护流程处理 |

常用确认命令：

```bash
cd /home/anglao/msch_backend
docker compose ps
docker compose config --services
docker compose logs --tail=200 api
docker compose logs --tail=200 caddy
docker compose logs --tail=200 backup
curl -fsS https://anglaoworkshop.xyz/healthz
```
