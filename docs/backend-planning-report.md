# 陌上茶话后端规划报告

> 历史设计资料：本文写于拆分前的合并仓库时期，文中 `Score/`、`backend/` 等路径与接口演进背景以当时仓库为准；当前独立后端仓库结构与运维方式见 [README.md](../README.md) 与 [SERVER.md](../SERVER.md)。

日期：2026-12-16

> 说明：本报告最初依据 `Score/miniprogram` 当前实际代码与既有部署方案（`docs/backend-development-and-deployment-report.md`）整理。随后 `backend/` 已按本报告创建，技术栈、目录结构与部署方式沿用 `AGENTS.md` 与既有报告的结论；接口字段仍需在接入真实微信与 PostgreSQL 环境时逐项核对（本地 PGlite 验证情况见 `backend/README.md`）。

## 一、结论摘要

1. 后端采用 **Node.js 26 + TypeScript（strict）+ Fastify 5 + PostgreSQL 17 + WebSocket（`@fastify/websocket` + `ws`）的单进程模块化单体**，按业务域拆分 `services`，不拆微服务、不引入 Redis/MQ/ORM。部署沿用既有报告的 **单机 Docker Compose（Caddy + api + PostgreSQL）**。
2. 当前前端 `services/` 共调用 **31 个接口**（见第三节），其中实际被页面调用的 27 个；`closeRecover`、`delRecord`、`delSearchRecords`、`delAnyRecords` 已在前端保留但没有页面调用，后端首期可延后实现。
3. **开工前必须先解决的契约缺口**：
   - 给分接口缺少幂等键：`giveScoreOfManyPeople` 只有 `{ deskId, receiverId, score }`，超时重试可能重复记分。建议增加 `opId`，数据库对 `(desk_id, sender_id, op_id)` 建唯一约束。
   - 退分按 `senderId + receiverId + score + createTime` 定位原流水，同秒同金额多笔时无法唯一命中。建议改为直接传 `recordId`，由服务端校验并做关联补偿流水。
   - 小程序码接口 `/desk/getInviteCode` 是二进制响应，前端按字节读取，不能返回 HTTP 200 的 JSON 错误信封；成功必须直接返回 PNG 字节。
4. 近期前端改动对后端的影响：
   - 已删除「用户协议」页面、我的页入口与注册时的协议勾选；后端没有协议相关接口或字段，本次不需要新增后端能力。若后续需要留存同意记录，属于独立的产品/合规需求。
   - 「我的战绩」更名为「历史记录」，页面路径仍是 `pages/stats/index`；查询参数由 `status=3` 修正为 `status=2`（已结束牌局）。历史页当前只取前 5 条，后端接口需支持 `skip/pageSize` 分页以便后续扩展。
   - 「房间」tab 只显示当前进入的房间，房间信息本地缓存优先、后台用 `getDeskInfoByIdOfMultiPerson` 刷新；后端需保证牌局不存在/无权限时返回 `205`，已结束牌局仍允许成员只读查看（历史记录页会进入同一房间页）。
   - 应用启动即后台拉取 `getUserInfo` 并写入本地缓存，切到「我的」时先渲染缓存再刷新；后端需保证 `memberId` 稳定、`UserInfo` 字段完整、未注册返回 `203`。
5. 建议实施顺序：**契约升级 → 身份与用户 → 牌桌与计分核心 → WebSocket 实时 → 历史记录与统计 → 邀请码/头像/注销 → 部署与冒烟**。粗略工作量约 15–24 人日（单人全职，不含微信资质申请与服务器采购等待时间）。

## 二、当前前端状态与后端边界

### 2.1 前端页面与数据依赖

| 页面 | 后端依赖 |
|---|---|
| `pages/home/index`（房间 tab） | 当前房间刷新 `getDeskInfoByIdOfMultiPerson`；开桌 `openDesk`；扫码加入走落地页 `joinDesk` |
| `pages/multi-person/join/join` | `getUserInfo`、`joinDesk` |
| `pages/register/index` | `registerAndLogin`（`/user/register` + `/user/login`） |
| `pages/room/index` | `getDeskInfoByIdOfMultiPerson`、`giveScoreOfManyPeople`、台板/桌设置/旁观/退出/结束、`getInviteCode`（邀请页） |
| `pages/room/record/index` | `getDeskInfoByIdOfRecord`、`getRecordOfManyPeople`、`refundScore` |
| `pages/room/source/index` | `getScoreDetail` |
| `pages/room/chart/index` | `getDeskInfoByIdOfMultiPerson` + 分页拉取 `getRecordOfManyPeople` 后前端回放 |
| `pages/room/invite/index` | `getInviteCode`（PNG 二进制） |
| `pages/me/index`、`pages/me/edit/index`、`pages/avatar-crop/index` | `getUserInfo`、`updateUserInfo`、`uploadAvatar`、`logOff` |
| `pages/stats/index`（历史记录） | `getRecordCount`、`getRecordList`（`status=2`） |

### 2.2 前端本地状态（后端需要了解的同步语义）

- 本地存储键（`ms:` 前缀）：`token`、`member-id`、`audio-open`、`voice-dialect`、`font-size/family/weight`、`user-info`、`current-desk-id`、`current-room` 等。
- 用户资料缓存：`{ memberId, user | null }`，按 `memberId` 校验；`getUserInfo` 返回 `203` 时在有 `memberId` 的情况下缓存 `user=null` 表示未注册（若登录接口对未注册用户不返回 `memberId`，则下次进入会重新校验）；`logOff` 后清理。
- 当前房间：`current-desk-id` + `current-room`（房间视图快照）。进入进行中房间、开桌、加入成功时写入；离开牌桌、结束、被踢、查询返回 `205` 或状态非进行中、注销时清理。
- 页面均先渲染缓存/默认骨架，再后台请求刷新，因此后端返回速度不阻塞首屏，但必须保证字段和错误码正确，否则缓存会被错误清理或显示旧状态。

## 三、接口契约清单（按当前 `services/` 实际调用）

所有接口统一为 `POST /api/v1/<domain>/<action>`，JSON 请求体，请求头 `jwttoken`，响应 `{ code, msg, data }`（HTTP 状态码恒 200，二进制接口除外）。

响应码：`200` 成功；`201` 业务失败（`msg` 可直接展示）；`202` token 失效；`203` 未注册；`205` 牌局不存在/已结束/无权限（按接口语义细化）；`206` 业务拒绝（如人数上限）。

### 3.1 user

| 路径 | 请求体 | 响应 data | 说明 |
|---|---|---|---|
| `/user/login` | `{ code }` | `{ jwttoken, memberId }` | `wx.login` code 换 openid；未注册返回 `203`（不返回 token）；注册流程会先调 `/user/register` 再重新取 code 调 `/user/login`，服务端不要假设两次请求使用同一个 code |
| `/user/register` | `{ nickname, avatarUrl, code }` | 无 | 昵称必填、去空白、≤15 字；`avatarUrl` 可能为包内默认路径 `/images/my132.jpg`，后端应接受该默认值或映射为空/默认头像；注册后前端立即再调用 `/user/login` |
| `/user/getUserInfo` | `{}` | `UserInfo`：`_id, nickname, avatarUrl, province, city, isDisableRecover` | 未注册返回 `203`；`_id` 与前端 `memberId` 保持一致 |
| `/user/updateUserInfo` | `{ nickname, avatarUrl, province?, city? }` | 无 | 昵称校验同注册 |
| `/user/uploadAvatar` | `{ data: base64 }` | `{ url }` | 单独放宽体积限制；按魔数识别图片；返回可访问的静态 URL |
| `/user/logOff` | `{}` | 无 | 软删除/匿名化策略需产品确认（见第六节） |
| `/user/closeRecover` | `{}` | 无 | 当前无页面调用，首期可暂不实现 |

### 3.2 desk

| 路径 | 请求体 | 响应 data | 说明 |
|---|---|---|---|
| `/desk/openDesk` | `{ type: 1 }` | `{ type, deskId }` | 创建进行中牌桌，创建者成为桌主/在座成员；`deskId` 建议 24 位十六进制（兼容小程序码 scene ≤32 字符） |
| `/desk/joinDesk` | `{ deskId }` | `{ type, deskId }` | 已结束/不存在返回 `205`；人数上限返回 `206` |
| `/desk/getDeskInfoByIdOfMultiPerson` | `{ deskId }` | `{ deskInfo, memberDict }` | 进行中与已结束牌桌都应允许成员只读查询（历史页依赖）；非成员/不存在返回 `205` |
| `/desk/getDeskInfoByIdOfRecord` | `{ deskId }` | `{ deskInfo, memberDict }` | 流水页读取（含已结束牌桌） |
| `/desk/giveScoreOfManyPeople` | `{ deskId, receiverId, score }`（建议加 `opId`） | `ScorePayload` | 原子转账；响应与 `scoresChanged` 推送使用同一份提交后数据 |
| `/desk/addTaiBan` | `{ deskId }` | 无 | 仅桌主、进行中 |
| `/desk/closeTaiBan` | `{ deskId }` | 无 | 仅桌主；台板已有分数/记录时拒绝（前端已做提示，后端必须校验） |
| `/desk/endDesk` | `{ deskId }` | 无 | 仅桌主；状态变为已结束（`DESK_STATUS.ended = 2`），推送 `deskUpdate` |
| `/desk/updateDeskName` | `{ deskId, deskName }` | 无 | 桌主；≤20 字 |
| `/desk/shiftMaster` | `{ deskId, newMasterId }` | 无 | 桌主；目标须为在座成员 |
| `/desk/setOnlooker` | `{ deskId, isOnlooker: string[], notOnlooker: string[] }` | 无 | 桌主；台板/虚拟成员不可设置旁观 |
| `/desk/kickOutMembers` | `{ deskId, kickIdArr: string[] }` | 无 | 桌主；`kickIdArr` 必须来自 `canBeKickOutIdArr`；被踢者收到 `deskKicked` |
| `/desk/getOutDesk` | `{ deskId }` | 无 | 本人退出；仅当 `canOutDesk`（非桌主、进行中、在可踢出名单）允许，否则返回业务失败 |
| `/desk/getInviteCode` | `{ deskId }` | PNG `ArrayBuffer` | 二进制契约例外：成功 HTTP 200 + `image/png` 原始字节；失败不要返回 200 JSON；调用微信 wxacode，`page` 固定 `pages/multi-person/join/join`，`scene=<deskId>`，按桌缓存 |

### 3.3 multi / record（牌桌流水相关）

| 路径 | 请求体 | 响应 data | 说明 |
|---|---|---|---|
| `/multi/setSelfLooker` | `{ deskId }` | 无 | 自己进入旁观；不能给分/收分 |
| `/multi/cancelLooker` | `{ deskId }` | 无 | 自己取消旁观，恢复在座（受人数上限约束） |
| `/multi/refundScore` | 当前 `{ deskId, senderId, receiverId, score, createTime }`；建议改 `{ deskId, recordId }` | `ScorePayload` | 校验收分人为当前用户，或台板流水由桌主退；同秒同金额需唯一命中 |
| `/multi/getScoreDetail` | `{ deskId, playerId }` | `{ playerId, members, memberDict, relatedPlayers: [{ id, receive, send }] }` | `receive/send` 为该玩家与其他成员的累计收/给分 |
| `/desk/getRecordOfManyPeople` | `{ deskId, senderId, receiverId, score, order: 'DESC'|'ASC', pageSize, page }` | `{ list: DeskRecordItem[], total? }` | `page` 从 1 开始；空字符串表示不筛选；流水含 `sbs/sas/rbs/ras`（双方变动前后分）、`isRefunded`、`refundAt` |

### 3.4 record（历史记录/统计）

| 路径 | 请求体 | 响应 data | 说明 |
|---|---|---|---|
| `/record/getRecordList` | `{ status?, skip, pageSize, beginDate?, endDate?, winType?, minScore?, maxScore? }` | `{ list: MobileRecordItem[], memberDict }` | 历史页当前 `{ status: 2, skip: 0, pageSize: 5 }`；`status` 语义：`1` 进行中、`2` 已结束、`3` 全部；`skip` 为偏移；`winType`：`1` 赢、`2` 输、`3` 平；日期 `YYYY-MM-DD`；`MobileRecordItem` 的 `members` 必须包含当前用户的 `totalScore` 与快照昵称/头像 |
| `/record/getRecordCount` | 同上 | `{ countData: { totalNum, winNum, lossNum, pinNum, totalScore, winScore, lossScore } }` | 历史页顶部概览；统计口径与 `getRecordList` 保持一致（排除已隐藏记录） |
| `/desk/delRecord` | `{ deskId }` | 无 | 前端保留但当前无页面调用 |
| `/desk/delSearchRecords` | 同上筛选参数 | `{ count }` | 同上 |
| `/desk/delAnyRecords` | `{}` | `{ count }` | 同上 |

`DeskInfo` 关键字段：`id`/`_id`、`mode`、`status`（1 进行中 / 2 已结束）、`deskName`、`masterId`、`createTime`、`endTime`、`members[]`（`id, name?, avatarUrl?, color?, totalScore, isMaster?, isOnlooker?, isVirtual?, isTaiBan?, joinedAt?`）、`canBeKickOutIdArr`、`multiPerson { recordsLength, isTaiBanHadRecord, isShowRevokeBtn }`、`snapshotAt`。

系统常量（与前端一致）：台板 ID `888888888888888888888888`，单次给分上限 150，单桌人数上限 50，昵称 ≤15 字，桌名 ≤20 字。

## 四、WebSocket 契约与实现要点

- 路径 `/ws`，连接后首帧 `{ "type": "auth", "token": "<jwt>" }`；10 秒内未认证以 `4401` 关闭；token 不进入 URL/query/日志。
- 服务端回 `{ type: 'authOk', userId, serverTime }`；之后服务端每 30 秒发送一次 `{ type: 'ping', serverTime }`。前端 watchdog 为 75 秒，服务端心跳是必需项（当前前端不会主动发 ping）。
- 推送帧（与 `Score/miniprogram/types/ws.ts` 对齐）：
  - `scoresChanged`：`deskId, cause('give'|'refund'|'revoke'), scores: [{ id, totalScore }], senderId?, receiverId?, score?, recordsLength, isTaiBanHadRecord, isShowRevokeBtn, canBeKickOutIdArr, scoresAt, serverTime`。`scoresAt` 必须在持有桌锁后取数据库时钟（`clock_timestamp()` 或桌级单调版本），避免并发请求时间倒退被前端丢弃。
  - `deskUpdate` / `poolUpdate`：只发 `{ type, deskId }`，客户端收到后重新拉取快照。
  - `deskKicked`：`{ type, deskId }`，被踢者离开房间回首页。
  - `receiveScore`：`{ type, deskId, score, senderName }`，用于播报提示。
- 连接按用户维度 Hub 管理，不按房间广播；一个用户可多端；连接关闭/异常必须清理映射；重连后客户端自行全量刷新，不保存离线消息队列。
- 所有结构性写操作（加入、退出、改名、旁观、踢人、台板、结束）提交成功后推送 `deskUpdate`；给分/退分推送 `scoresChanged`；推送必须在事务提交之后。

## 五、数据模型与迁移规划

数据库对象放在 `desk` schema，时间统一 `timestamptz`（UTC），所有 SQL 参数化。

| 表 | 关键字段 | 约束/索引 |
|---|---|---|
| `desk.users` | `id`、`openid`、`nickname`、`avatar_url`、`province`、`city`、注销/匿名化标记、`is_disable_recover`、创建/更新时间 | `openid` 唯一；注销用户保留墓碑记录；ID 与前端 `memberId` 一致 |
| `desk.desks` | `id`、`mode`、`status(1/2)`、`desk_name`、`master_id`、`create_time`、`end_time`、`scores_at` | 状态检查约束；按 `status/create_time` 索引 |
| `desk.desk_members` | `desk_id`、`user_id`、姓名/头像快照、成员状态（在座/旁观/被踢/虚拟/台板）、总分、角色、`joined_at`、`left_at` | `(desk_id, user_id)` 唯一；总分与流水变动保持一致；台板/虚拟成员特殊约束 |
| `desk.score_records` | `id`、`desk_id`、`sender_id`、`receiver_id`、`score`、`sbs/sas/rbs/ras`、`create_time`、`is_refunded`、`refund_at`、`refund_of`、`op_id` | 追加不可变；退款用关联原流水的补偿流水表达；`(desk_id, sender_id, op_id)` 唯一（契约升级后） |
| `desk.hidden_desks` | `user_id`、`desk_id` | `(user_id, desk_id)` 主键/唯一；只影响本人历史查询 |
| `desk.desk_ops`（可选） | `desk_id`、`user_id`、`op_id`、`result` | 若不想把幂等键塞进流水，可独立存幂等结果；否则用流水唯一约束即可 |

历史记录展示使用成员昵称/头像快照，避免用户改名或注销后历史无法显示。删除历史只写 `hidden_desks`，不物理删除流水或其他用户可见数据。

## 六、核心流程与并发规则

1. **给分（原子转账）**：事务开始 → `select ... from desk.desks where id = $1 for update` → 校验进行中、操作者为在座/非旁观、接收者合法、分值 1..150、不是给自己 → 更新双方 `total_score` → 写流水（含前后分）→ 校验桌内净分之和为 0 → 提交 → 推送 `scoresChanged`。
2. **幂等**：客户端生成 `opId`（每次用户确认操作时生成，网络重试复用）；重复 `opId` 返回首次结果，不重复记账。
3. **退分**：按 `recordId` 定位原流水，校验未退、操作者权限；写补偿流水并标记原流水；提交后推送 `scoresChanged`。不要再依赖 `createTime` 模糊匹配。
4. **状态机**：牌桌 1 进行中 → 2 已结束；结束后所有给分/退分/台板/桌设置/加入写操作返回明确业务错误（`205` 或 `201`）；成员状态转换集中在服务端，前端只做体验校验。
5. **历史查询**：`getRecordList` 的 `status=1/2/3` 与 `desk.status` 的 `1/2` 是两套语义：前者是筛选条件（含全部），后者是牌桌状态；历史页当前固定 `status=2`。查询结果排除 `hidden_desks`，`getRecordCount` 与列表口径一致。
6. **当前房间与只读历史**：`getDeskInfoByIdOfMultiPerson` 对成员开放已结束牌桌只读信息，便于历史记录点入房间页；`joinDesk`/`giveScoreOfManyPeople` 等写接口对已结束牌桌拒绝。返回 `205` 时前端会清除当前房间缓存，因此不要对合法的只读查询误用 `205`。
7. **注销与找回**：`logOff` 采用匿名化/墓碑化，保留历史流水可读性；是否允许同一微信再次注册/恢复、`isDisableRecover`/`closeRecover` 的具体语义需产品拍板后再定迁移与接口实现。

## 七、安全、合规与运维

- `JWT_SECRET`、微信 AppSecret 只放服务端环境变量；JWT 载荷仅放用户 ID、签发/过期时间；不要记录 token、openid、完整请求体。
- 生产禁止 `WX_MOCK`/mock 身份；`wx.login` code 只能使用一次。
- 头像上传：魔数识别、大小/像素限制、随机文件名、静态路由拒绝路径穿越；旧头像清理失败只记日志。
- 昵称/桌名等内容：接入微信内容安全接口前不得宣称已审核；上线前明确失败策略。
- 日志脱敏、请求频率限制、CORS/HTTPS、备份与恢复演练按既有部署报告执行。
- **合规提示**：前端已按要求删除用户协议页面与注册协议勾选，隐私指引仍通过微信原生 `openPrivacyContract` 打开。上线前若业务需要用户协议/隐私政策文本，需由产品或法务重新确认展示位置，不属于本次后端接口范围。

## 八、实施阶段与验收

| 阶段 | 交付内容 | 验收标准 | 粗估 |
|---|---|---|---|
| 0. 契约确认 | 给分 `opId`、退分 `recordId`；`getDeskInfoByIdOfMultiPerson` 的 `205` 与已结束只读语义；邀请码二进制约定；默认头像值约定 | 前后端字段清单确认，前端 `types/services` 同步更新 | 1–2 人日 |
| 1. 骨架与账号 | 仓库结构、配置校验、迁移器、`users` 表、登录/注册/JWT、`getUserInfo`、`/healthz` | 真机微信 code 登录成功；未注册返回 203；token 失效 202；昵称/头像校验 | 2–3 人日 |
| 2. 牌桌与计分 | 开桌/加入/查询、成员角色、台板、给分/退分、结束、改名/转桌主/旁观/踢人/退出 | 并发给分净分恒为 0；重复 opId 不重复记账；权限全部在服务端校验；错误码符合第三节 | 4–6 人日 |
| 3. 实时推送 | Hub、首帧鉴权、30 秒 ping、提交后推送、重连全量刷新、踢人通知 | 多端实时一致；断线重连后状态正确；未认证 10 秒 4401；无 token 日志 | 2–3 人日 |
| 4. 历史与统计 | 历史列表/计数、筛选、流水（`getRecordOfManyPeople`）、分数来源、隐藏记录 | 分页/筛选正确；`status=2` 返回已结束；隐藏不影响他人；统计与列表口径一致 | 2–3 人日 |
| 5. 媒体与合规 | 头像上传/静态访问、邀请小程序码、注销、批量删除（如保留） | PNG 正常显示；小程序码可扫码加入；注销后历史仍可读；路径安全 | 2–4 人日 |
| 6. 部署与上线 | Compose、HTTPS/WSS、合法域名、备份脚本、监控、冒烟脚本 | 冒烟覆盖登录、开桌、加入、给分、实时推送、历史、退分；恢复演练通过 | 2–3 人日 |

（工作量为粗略估计，取决于“契约确认”结果、是否恢复旧后端代码、微信资质/域名备案进度。）

### 关键测试矩阵（必须覆盖）

- 并发给分：同桌多请求同时到达，行锁串行化，净分恒为 0，`scoresAt` 单调不回退。
- 幂等：相同 `opId` 重放返回同一结果且只记一笔；不同 `opId` 连续同金额操作都成功。
- 退分：只能退未退流水；非收分人/非台板桌主被拒；退分后双方分数与流水前后值正确。
- 权限与状态：非桌主管理操作被拒；已结束牌桌拒绝写；旁观者不能给分/收分；满员/被踢场景符合 `205/206`。
- 历史：`hidden_desks` 只影响本人；`getRecordCount` 与列表同口径；`status` 1/2/3 过滤正确；分页不重不漏。
- WebSocket：首帧 auth、10 秒超时 4401、30 秒 ping、提交后推送、踢人 `deskKicked`、多端/多用户隔离。
- 认证：未注册 203、token 失效 202、重复使用微信 code 被拒。
- 二进制接口：`getInviteCode` 成功返回 PNG 字节，失败不返回 200 JSON。
- 上传/静态资源：非法类型、超大文件、`..` 路径穿越被拒。

## 九、需要你确认的事项

1. **幂等与退分契约升级**：是否同意给分增加 `opId`、退分改为 `recordId`（推荐，优先做；需要同步改前端 `types/services/record` 与页面）。
2. **历史记录范围**：当前前端历史页只查已结束牌局（`status=2`，先取 5 条）。是否保持“仅已结束”，以及是否需要完整分页/筛选/删除入口（后端已按支持分页设计）。
3. **注销与恢复**：`logOff` 后是否允许同一微信重新注册、是否保留 `closeRecover`/`isDisableRecover` 能力。
4. **未使用接口**：`closeRecover`、`delRecord`、`delSearchRecords`、`delAnyRecords` 暂时无页面调用，是首期实现还是先从后端范围剔除。
5. **部署参数**：域名与端口沿用 `8443` 还是切换到 `443`，服务器/备案/小程序 AppID 是否已具备（这些影响部署阶段，不阻塞骨架与计分核心开发）。

## 十、参考

- 前端当前契约：`Score/miniprogram/services/*.ts`、`Score/miniprogram/types/api.ts`、`Score/miniprogram/types/ws.ts`、`Score/miniprogram/core/http.ts`、`Score/miniprogram/core/socket.ts`。
- 后端开发与部署的完整方案（技术选型、Docker/Caddy、备份监控等）：`docs/backend-development-and-deployment-report.md`。
