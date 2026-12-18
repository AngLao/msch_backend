# 陌上茶话 · 前端 v5 改造报告（msch_frontend）

> 读者：前端仓库 `msch_frontend` 的维护会话。  
> 来源：本报告由后端仓库 `msch_backend` 的文档会话编写，依据后端 v5 契约、`db/schema.sql`、[README.md](../README.md)、[AGENTS.md](../AGENTS.md) 与 [v5-refactor-contract.md](v5-refactor-contract.md)。后端仓库不修改前端代码与文档；本报告不假设前端现有目录结构和模块命名，具体文件路径、类名与页面交互请前端仓库按其实际结构调整，并在前端仓库自己的会话中更新 `docs/backend-api.md` 与代码。
>
> 本次是**破坏性升级**：协议从 v4 升到 v5，数据模型改为「桌次（session）中心 + 事件账本」，旧接口、旧字段与本地缓存格式均不再兼容。前端必须发布 v5 版本，并与后端在同一发布窗口切换。

---

## 0. 结论与发布约束

1. **协议版本为 `protocolVersion: 5`**：WebSocket/TCP 的 `auth`、`req`、`res`、`ping`/`pong`、`close`、全部业务推送、Outbox `live.gameEnded` 以及事件轮询返回的推送帧都必须按 v5 处理；旧 v4 帧会被服务端下发 `close` 帧 `code: 4402` 后关闭连接。
2. **缓存格式版本建议升到 `2`**：本地持久缓存、历史索引与历史游标、待发送操作队列（`pendingOps`）全部按 v2 重新建。不要尝试把 v1 缓存或 v1 的待重放操作转换后继续使用，原因见 1.2。
3. **接口变化集中在三处**：成员与事件身份改为 `memberId` / `eventId`；`records` 与旧回执字段改为 `events` 事件账本；历史改为 schema 2（保留 `startedAt`、`eventCount`、`members`、`events`，删除 `contentHash/recordCount/records`）。完整对照见第 2 节。
4. **给分/退分必须携带 `opId`**：给分入参为 `{gameId, receiverMemberId, score, opId}`，退分入参为 `{gameId, eventId, opId}`；服务端按 `(session_id, actor_user_id, op_id)` 幂等，重试必须复用同一个 `opId`，不要重新生成。
5. **成员身份一律用 `memberId`**：同一用户在同一场次可能拥有多个成员行（离桌后重入会新建成员行，旧行保留 `left` 状态与旧分数）；台板/虚拟成员的 `userId` 为 `null`，不再依赖固定 `userId` 或固定台板 ID。`userId` 只在明确表示账号的字段上使用（`adminIds`、`masterId`、`shiftMaster.newMasterId`、语音接口、`/user/login` 的旧字段等）。
6. **多设备与重连以服务端 `revision` 为准**：`revision` 是十进制字符串，必须按大整数比较；收到更低 `revision` 的旧帧不得回退分数；所有写响应与 `live.scores` 推送携带绝对总分快照。推荐按“确认态 + `pendingOps` 叠加”的方式做乐观更新。
7. **发布顺序**：后端停机备份 → 执行 v5 数据库重建（`db:reset:prod -- --yes`，旧数据丢弃）→ 启动 v5 后端 → 立即发布并验证 v5 小程序。旧 v4 小程序在 v5 后端上无法工作；v5 小程序也不能连接旧 v4 后端。
8. **仓库边界**：`msch_frontend` 与 `msch_backend` 各自独立提交、独立发布；前端会话不应修改本后端仓库，后端会话也不会修改前端仓库。联调中如发现最终代码与报告不一致，以后端仓库最终 `README.md`/代码为准，并由前端会话更新 `docs/backend-api.md`。

---

## 1. 协议版本 5 与缓存格式版本 2

### 1.1 协议版本 5 的硬性要求

- 所有持久连接帧携带 `protocolVersion: 5`：客户端发出的 `auth`、`req`、`ping`、`pong` 一律写 `5`；服务端返回的 `authOk`、`res`、`ping`、`pong`、`close` 与所有 `live.*` 推送也均为 `5`。建议把协议版本收口到单一常量（如 `PROTOCOL_VERSION = 5`），禁止在多个文件里散落字面量。
- 版本不匹配（含任何 v4 帧）时，服务端先下发 JSON `close` 帧 `{code: 4402, ...}` 再关闭连接。前端收到 `4402` 应**停止自动重连**，提示“当前小程序版本过旧，请更新后使用”，等待发版或冷启动升级；不要用降级协议、循环重连或静默吞掉错误来掩盖。
- token 无效/过期时，服务端先下发 `close` 帧 `{code: 4401}` 再关闭连接。收到 `4401` 按掉线重登处理：清理 token、重新登录，登录成功后重新 `auth` 并做一次全量同步；不要无限用旧 token 重连。
- 公开方法只剩 `/user/login`、`/user/register`：这两个方法可在未认证连接或 HTTP 无 Authorization 时调用；其余方法均需认证，未认证/无效返回业务码 `202`（持久连接不关闭，HTTP 由客户端静默重登后最多重试一次）。
- 已删除：`/user/closeRecover`、`/live/getCurrent`。其他业务路径保留，响应里的 `gameId` 继续表示 session id。
- HTTP 回退 `POST /api/v1<path>` 仍始终返回 HTTP 200 业务信封 `{code, msg, data, encoding?, serverTime?}`；业务失败要看信封里的 `code`，不要只看 HTTP 状态码。二进制方法（`/live/getInviteCode`、`/voice/getClip`）成功时 `code: 200`、`encoding: 'base64'`、`data` 为 base64 字符串。
- 事件轮询 `POST /api/v1/events/poll` 仍在 HTTP 通道使用：请求 `{cursor: string}`，响应 `data: {cursor, frames, reset}`；首次 `cursor: ""` 返回当前游标且不回放历史；`frames` 内的帧均为 `protocolVersion: 5`；`reset: true` 表示缓冲失效/溢出/用户重新认证，需要一次全量刷新后再从新游标继续。历史同步的 `cursor` 与事件轮询的 `cursor` 是两套东西：事件轮询初始为空字符串 `""`，历史同步初始为十进制字符串 `"0"`，不要混用。
- 服务端每 30 秒发送 `ping`（含未认证连接），客户端收到后回 `pong`；客户端按 75 秒无消息判定连接失效。客户端本地超时保持默认 10 秒、登录 20 秒、上传头像 30 秒；超时不代表服务端没有执行，重试必须复用幂等键（见第 4 节）。
- 同一用户多端/多通道（WebSocket、TCP、HTTP）可短暂并存；任一连接建立或关闭都不改变登录态、成员状态，也不会触发“离开房间”。但**认证成功会清空该用户的服务端事件轮询缓冲并推进游标**，因此三通道切换、重新 `auth`、`authOk` 后，事件轮询游标必须重置为 `""` 并做一次全量同步，旧通道/旧连接的在途回调要按 `epoch`（或连接代际）丢弃。

### 1.2 缓存格式版本建议升到 2

建议前端引入/确认以下常量并让所有相关模块引用同一份定义：

```ts
export const PROTOCOL_VERSION = 5 as const;
export const CACHE_FORMAT_VERSION = 2 as const;       // 本地缓存格式版本，本次从 1 升到 2
export const HISTORY_SCHEMA_VERSION = 2 as const;     // 服务端 HistoryDetail.schemaVersion
export const HISTORY_FEED_SCHEMA_VERSION = 2 as const; // 服务端 feed 事件 schemaVersion
```

为什么必须升到 2，并且不能“就地兼容转换”：

- v1 本地缓存里包含 `records`、`totalScore/finalScore`、`contentHash`、旧 `LiveSnapshot`/旧 `HistoryDetail` 结构，以及基于旧 userId 的成员字典；这些结构与 v5 语义不一致，转换无法保证退款关系、成员离桌重入、历史游标等正确性。
- v1 的待发送操作（若原本有）字段与 v5 不兼容（旧 `receiverId`、`recordId`、旧 `opId` 可选），且无法确认旧操作对应的服务端事件是否已经提交；直接重放到 v5 可能重复给分或误退分。**v1 的 pendingOps 一律丢弃，不迁移、不自动重放**。
- 历史同步游标索引建立在旧 feed schema 1 上，且旧历史详情是复制快照模型；v5 的 feed schema 为 2、详情为事件账本，最稳妥的是清空旧索引并从 `cursor: "0"` 重建。
- 旧版小程序的旧缓存键不应被 v5 读取；v5 的存储键统一带用户 id 与版本段（见 7.1），并在首次 v5 启动/登录成功后清理可识别的 v1 旧键，或至少保证永不读取。

> `CACHE_FORMAT_VERSION = 2` 是前端本地缓存的格式版本；`HistoryDetail.schemaVersion = 2` 与 feed `schemaVersion = 2` 是服务端数据版本。三个“2”来源不同但本次恰好都建议为 2，代码中请用独立常量表达，不要共用一个变量互相绑定。

### 1.3 前后端发布顺序与仓库边界

- 后端先上线 v5 并重建数据库，再发布 v5 小程序；旧 v4 客户端会在后端切换后收到 `close 4402` 无法使用，需要运维与产品提前安排升级窗口并通知用户重新进入小程序。
- 前端仓库独立提交、独立发布；本报告不要求也不允许前端会话修改 `msch_backend` 的文件。需要后端补充接口或文档时，由后端仓库自己的会话修改并发布，前端会话更新自己的 `docs/backend-api.md`。
- 回退时两仓库必须成对回退：v5 前端不能连 v4 后端；若后端回退到 v4，需要同时恢复 v4 的升级前数据库备份并回退旧版前端；v2 本地缓存不能被 v4 前端读取（键名与格式版本不同即可隔离）。

---

## 2. 字段与接口变化对照表

下表按“旧 → 新/已删除”列出前端需要改造的点。`—` 表示该字段/接口移除。

### 2.1 全局、用户与头像

| 分类 | 旧（v4 及更早） | v5 | 前端处理 |
|---|---|---|---|
| 持久连接协议 | `protocolVersion: 4` | `protocolVersion: 5` | 所有帧、版本断言、错误处理改为 5；旧 v4 帧会被 `close 4402` |
| 公开方法 | `/user/login`、`/user/register`、`/user/closeRecover` | `/user/login`、`/user/register` | 删除 `closeRecover` 调用及相关 UI/兜底逻辑 |
| 用户对象 | `{_id, nickname, avatarUrl, province, city, role, isDisableRecover}` | `{_id, nickname, avatarUrl, role}` | 删除 `province/city/isDisableRecover` 的读取、展示、编辑、缓存与表单字段 |
| 注册入参 | `{nickname, avatarUrl, code}` | `{nickname, code}` | 注册不再传 `avatarUrl`；头像引导改为注册后使用“上传头像” |
| 更新资料入参 | `{nickname, avatarUrl, province?, city?}` | `{nickname}` | 只传昵称；不再通过该接口改头像/地区 |
| 头像更新 | `/user/updateUserInfo` 可写 `avatarUrl`；`/user/uploadAvatar` | 仅 `/user/uploadAvatar` | 选择图片后调用上传接口，用返回的 `{url}` 作为新头像；旧头像由服务端清理；不自行拼 `?v=` 当作服务端要求（服务端生成文件名即新 URL） |
| 登录响应 | `{jwttoken, memberId}`，其中 `memberId` 值为用户 `_id` | 同左（字段名保留） | `login.memberId` 是历史命名，等于账号 `_id`，**不是**场次成员 `MemberDto.memberId`；不要拿它去踢人/旁观/给分/退分 |
| 管理台（若前端有管理页） | 可写 `nickname/province/city` | 仅 `users.nickname` 可写 | 管理端用户编辑只保留昵称；`updated_at` 替代旧 `update_time` 展示 |

> v5 网关会对 `/user/register`、`/user/updateUserInfo`、`/live/giveScore`、`/live/refundScore`、`/live/setOnlookers`、`/live/kickMembers` 的请求体执行**严格对象校验**：携带已删除字段（例如 `avatarUrl`、`province`、`city`、`receiverId`、`recordId`、`isOnlooker/notOnlooker`、`kickIdArr`）或未知字段会返回业务码 `201`「参数包含不支持的字段」，不会被静默忽略。前端必须彻底删除旧字段，不要依赖服务端丢弃。

### 2.2 Live：快照、房间摘要、入参与响应

| 旧 | v5 | 说明 |
|---|---|---|
| `/live/getCurrent` | — | 删除；用 `/live/getMyRooms` 获取当前用户全部进行中场次快照（按 `roomNo` 升序） |
| `LiveSnapshot.records: LiveRecordDto[]` | `LiveSnapshot.events: ScoreEventDto[]` | 事件账本，按 `eventId` 升序；含 give 与 refund 两类事件，退款不是改原记录 |
| `LiveSnapshot.recordsLength` | `LiveSnapshot.eventCount` | 该 session 的 give+refund 事件总行数 |
| `LiveSnapshot.isTaiBanHadRecord` | `LiveSnapshot.taiBanHadEvent` | 是否任一事件涉及台板成员 |
| `LiveSnapshot.canBeKickOutIds` | `LiveSnapshot.canBeKickOutMemberIds` | 旧值多为用户 id，新值为 `memberId[]`；非管理员或已结束为空数组 |
| `LiveSnapshot.members[].totalScore` | `MemberDto.score` | 实时分数请用 `scores`/响应/推送的绝对快照，按 `memberId` 合并 |
| `LiveSnapshot.members[].leftReason` | — | 删除；用 `state: 'active' \| 'left' \| 'kicked'` 与 `leftAt` 区分 |
| `LiveSnapshot.members[].userId` 作为成员主键 | `MemberDto.memberId` 主键 + `userId: string \| null` | 所有成员操作/分数键/列表 key 改用 `memberId` |
| — | `MemberDto.kind`、`state`、`isActive`、`isParticipant`、`isAdmin`、`isMaster` | 使用服务端派生布尔，不自行从旧字段推断 |
| `LiveSnapshot.adminIds`（用户 id） | 同左（在座真实管理员用户 id） | 只用于表示“谁是管理员账号”；**不是** `memberId`；不要拿 `adminIds` 去匹配 `members[].memberId` |
| `getRooms` 的 `active.recordsLength` | `active.eventCount` | 管理员房间摘要已改名 |
| `getRooms` 的 `active.members[]`（旧 `LiveRoomMember`） | `MemberDto[]` | 字段整体变为 `MemberDto`，`totalScore` 变 `score`，带 `memberId/kind/state/...` |
| `getRooms` 固定 1–3 号桌 | `rooms` 来自 `desk.rooms WHERE enabled`，按 `room_no` 升序 | 房间标签与编号不再写死；管理员房间页以接口返回的 `rooms[].label` 为准；非管理员扫码/分享不要假设 `roomNo` 只能是 1/2/3，也不要用 1–3 的硬编码限制拒绝 `roomNo` |
| `/live/startRoom` | `{roomNo}` → `{roomNo, gameId, revision}` | 房间必须存在且启用；新 session 默认带一个活动台板成员；开局后刷新快照/房间列表 |
| `/live/join` | `{gameId?, roomNo?}` → `{gameId, roomNo, revision, status, memberId}` | **新增 `memberId`**；保存当前用户在该场次的 `memberId`，用于识别“我”的成员行；已活动则复用；被踢过该场返回 `205`；离桌重入生成新成员行、旧行保留 |
| `/live/endGame` | `{gameId}` → `{gameId, revision, completionSeq, endedAt, alreadyEnded}` | `completionSeq` 可能为 `null`（既无真实用户成员又无事件的空场次被删除、不生成历史）；`null` 时不要跳历史详情；已结束再次结束返回 `alreadyEnded: true` |
| `getSnapshot` 访问语义 | 普通用户仅可读自己参与过的场次；管理员任意 | 进行中：普通用户必须是活动成员（离桌/被踢后读会 `205`）；已结束：曾是真实成员（含 `left/kicked` 历史行）可读；管理员可读任意；无权限/不存在为 `205` |
| `/live/renameGame` | `{gameId, gameName}` → `{gameId, revision}` | 仍为管理员；名称规则不变（去首尾空白、非空、最多 20 字） |
| `/live/shiftMaster` | `{gameId, newMasterId}` → `{gameId, revision}` | `newMasterId` 是**目标用户 id**（`userId`），不是 `memberId`；目标须为活动真实 `player` 且是管理员；不能是当前桌主 |
| `/live/setOnlookers` | `{gameId, isOnlooker, notOnlooker}` | `{gameId, toOnlookerMemberIds, toPlayerMemberIds}`（均 `memberId[]`，不可重叠） | 只对活动真实成员生效；台板/虚拟不可设置旁观 |
| `/live/kickMembers` | `{gameId, kickIdArr}` | `{gameId, memberIds}`（`memberId[]`） | 只踢 `canBeKickOutMemberIds` 内的成员；被踢行变为 `state='kicked'`，其用户不可再加入该场；返回 `{gameId, revision}` |
| `/live/addTaiBan`、`/live/closeTaiBan` | `{gameId}` → `{gameId, revision}` | 同左 | 台板成员现在有独立 `memberId`、`userId: null`、`kind: 'taiban'`；`closeTaiBan` 仅台板无分数且无事件时成功并移除成员行 |
| `/live/getInviteCode` | `{roomNo}`，PNG base64 | 同左 | 房间须存在且启用；二维码 scene 为房间编号；扫码按 `roomNo` 调 `/live/join`，不要绑定旧 `gameId`；官方码不可用时降级标准二维码 |

### 2.3 成员与事件字段对照

`MemberDto`（Live 快照、历史详情、管理历史列表统一）：

| 旧字段（不同 DTO 略有差异） | v5 `MemberDto` | 说明 |
|---|---|---|
| `userId`（兼作成员身份） | `memberId: string` | 成员行唯一标识；给分/退分/踢人/旁观/分数键/列表 key 一律用它 |
| — | `userId: string \| null` | 关联账号；`player/onlooker` 必有值，`taiban/virtual` 为 `null` |
| `name`、`avatarUrl`、`color` | 同左 | `color` 可为 `null` |
| `totalScore` / `finalScore` | `score: number` | 该成员行由事件账本求和得到的分数，不再有 `totalScore`/`finalScore` 两套命名 |
| `isMaster`、`isAdmin`、`isOnlooker`、`isVirtual`、`isTaiBan` | 同左 | 保留且由服务端计算；仍建议直接使用服务端值 |
| `isActive` | 同左 | 等于 `state === 'active'`；历史行可能为 `false` |
| `isParticipant` | 同左 | 真实用户成员行（`player/onlooker` 且 `userId` 非空）；台板/虚拟为 `false`；历史中的 `left/kicked` 真实行仍为 `true` |
| `isOnlooker/isVirtual/isTaiBan` 分散判断 | `kind: 'player' \| 'onlooker' \| 'taiban' \| 'virtual'` + `state: 'active' \| 'left' \| 'kicked'` | 新增强类型字段，优先用 `kind`/`state`，派生布尔作为便捷判断 |
| `leftReason` | — | 删除；被踢/离桌用 `state` 与 `leftAt` 区分 |
| `joinedAt`、`leftAt` | 同左 | `active` 时 `leftAt === null`；非活动时非空 |

`ScoreEventDto`（事件账本）与旧 `LiveRecordDto` / 旧历史记录对照：

| 旧流水字段 | v5 `ScoreEventDto` | 说明 |
|---|---|---|
| `recordId` | `eventId` | 十进制字符串，对应 `score_events.id`；退分与展示都使用它 |
| `senderId`、`receiverId` | `fromMemberId`、`toMemberId` | 引用 `memberId`，不是 `userId`；退分事件方向互换 |
| `score` | `amount` | 正整数；give 与 refund 金额相同 |
| `sbs/sas/rbs/ras` | — | 删除；不再存前后余额，分数由事件求和 |
| `isRefunded`、`refundedAt` | — | 删除；退款是独立 `kind: 'refund'` 事件，通过 `refundOf` 指向原 give 的 `eventId` |
| — | `kind: 'give' \| 'refund'` | 事件类型 |
| — | `refundOf: string \| null` | refund 时为原 give 的 `eventId`；give 时为 `null` |
| — | `actorUserId`、`opId` | 操作者用户 id 与幂等键；用于前端对账/回复丢失后的本地重放识别 |
| `createdAt` | `createdAt` | ISO 时间字符串 |
| `records`（数组） | `events`（数组） | `records` 命名全部移除；历史详情/管理历史同理 |

### 2.4 给分/退分入参、响应与推送

| 旧 | v5 | 说明 |
|---|---|---|
| `//live/giveScore`：`{gameId, receiverId, score, opId?}` | `{gameId, receiverMemberId, score, opId}` | `receiverId` 移除；`opId` 必填（1–64 字符，去首尾空白后非空）；`score` 为 1–99 整数 |
| `/live/refundScore`：`{gameId, recordId}` | `{gameId, eventId, opId}` | `recordId` 移除；`eventId` 为原 give 事件的 `eventId`；`opId` 必填；仅管理员 |
| 响应/推送旧字段 `senderId, receiverId, score, recordsLength, isTaiBanHadRecord, change` | `cause, scores, event, eventCount, taiBanHadEvent` | `scores` 为 `[{memberId, score}]` 绝对总分快照；`event` 为本次新事件或幂等命中的原事件；`cause` 与 `event.kind` 一致 |
| 响应 `change.kind/change.record` | — | 删除；根据 `cause`、`event.kind` 与 `event` 处理 |
| 响应 `duplicate`、`isShowRevokeBtn` | 同左 | 仅响应含此二者；推送不含（查看者相关） |
| `live.scores` 旧帧 | `{type:'live.scores', protocolVersion:5, gameId, revision, cause, scores, event, eventCount, taiBanHadEvent, serverTime}` | 帧字段与响应共用；`scores[].memberId` 替代 `scores[].userId` |
| `live.structureChanged` | `{type, protocolVersion:5, gameId, revision, serverTime}` | 仅刷新信号，不含成员/分数数据 |
| `live.kicked` | `{type, protocolVersion:5, gameId, revision, serverTime}` | 要求被踢者离开该房间 |
| `live.gameEnded` | `{type, protocolVersion:5, gameId, revision, completionSeq, serverTime}` | 只触发历史同步，不再携带历史详情 |
| 旧推送/响应里的 `userId` 分数键 | `memberId` | `scores`、事件、退分、踢人、旁观统一用成员 id |

### 2.5 历史与管理历史

| 旧 | v5 | 说明 |
|---|---|---|
| `HistoryDetail.schemaVersion: 1` | `schemaVersion: 2` | 前端断言/缓存按 2 处理 |
| `HistoryDetail.records` | `HistoryDetail.events` | 事件账本；按 `eventId` 升序；含 give/refund |
| `HistoryDetail.recordCount` | `HistoryDetail.eventCount` | give+refund 总事件数 |
| `HistoryDetail.contentHash` | — | 删除；不再有内容哈希校验；见 6.3 的本地账本校验建议 |
| — | `HistoryDetail.startedAt` | 新增；session 开始时间（与 `endedAt` 对应） |
| `HistoryDetail.members`（旧 `HistoryDetailMember`） | `MemberDto[]` | 全部成员行（含旁观/台板/虚拟/离桌/被踢/重入旧行）；`finalScore`→`score`；`leftReason` 移除 |
| `HistoryDetail.participantCount`（旧按 `isParticipant`） | 同名字段，含义为参与者成员行数 | 重入多行分别计数；不是去重用户数 |
| `HistoryDetail` 无 `myFinalScore` | 同左 | 个人分数从 feed `game_completed.payload.myFinalScore` 或详情 `members` 中该用户参与者行求和 |
| feed `game_completed.payload` 含 `recordCount/contentHash` | 含 `eventCount`；无 `recordCount/contentHash` | payload 为 `{gameId, completionSeq, roomNo, gameName, endedAt, finalRevision, participantCount, eventCount, myFinalScore}` |
| feed `history_hidden/history_restored` payload | 仍为 `{gameId, visible}` | 语义不变；只影响该用户自己的历史可见性 |
| feed 事件 `schemaVersion: 1` | `schemaVersion: 2` | `eventSeq` 仍为十进制字符串，按大整数/字符串比较，不假设全局连续 |
| `/history/sync` 返回 `schemaVersion: 1` | `schemaVersion: 2` | `resetRequired: true` 时从 `cursor: "0"` 重建本地索引；不要用事件轮询的 `""` |
| `/history/getGame` 校验哈希/排序/退款一致性 | 仅校验参与者关系，直接读 session 成员与事件账本 | 不再返回 `contentHash/recordCount/records`；无权限/不存在为 `205` |
| `/history/setVisibility` | `{gameId, visible}` → `{gameId, visible, changed, eventSeq}` | 语义不变；幂等未变化时 `changed:false, eventSeq:null` |
| `/admin/history/list` 列表项含 `contentHash/recordCount` | 含 `eventCount`；不含 `contentHash/recordCount` | 列表项：`{gameId, completionSeq, roomNo, gameName, startedAt, endedAt, finalRevision, participantCount, eventCount, userScore, members}`；`members` 为 `MemberDto[]` |
| `/admin/history/getGame` 为 `HistoryDetail + startedAt` | 直接返回 `HistoryDetail`（已含 `startedAt`） | 结构同普通历史详情 |
| `/admin/history/users` 的 `totalNum` 旧语义 | `totalNum` 为有该用户参与者行的已完成 session 数（`DISTINCT session`）；`totalScore` 为该用户所有参与者成员行分数之和（重入累加） | 字段名不变，统计口径按新模型；展示文案注意“场次数/累计分数” |
| 管理历史 `userId/minScore/maxScore` 筛选 | 按该用户在该 session 所有参与者成员行分数之和；`userId` 需存在参与者行；仅传分数范围不传 `userId` 报业务失败 | 管理端筛选参数名不变 |

### 2.6 语音（路径不变，成员/权限检查改新表）

| 接口 | v5 行为 | 前端处理 |
|---|---|---|
| `/voice/getRoomVoices` | 请求 `{gameId, dialect}`；返回 `{voiceVersion, members: [{userId, nameHash, available}]}`；成员为当前在座可计分普通成员（活动 `player`）；访问检查改查新表 | 返回仍以 `userId` 为键；不要拿语音成员列表去索引 `memberId`；台板/虚拟/旁观不返回 |
| `/voice/getClip` | 请求 `{gameId, userId, dialect}`；仍按 `userId`；仅已生成且匹配当前注册昵称的缓存返回 base64 mp3，否则 `201` 业务失败，客户端回退默认无名播报 | 从 `MemberDto.userId` 取目标用户 id 播放语音；`userId` 为 `null` 的台板/虚拟成员跳过语音；昵称变化后可能出现 `available:false`/`201`，按现有兜底处理 |

### 2.7 删除/改名清单（建议全局搜索）

后端仓库已移除、前端也应清理的旧契约符号：

- 协议/路径：`protocolVersion: 4`、`/user/closeRecover`、`closeRecover`、`/live/getCurrent`、`getCurrent`（指业务接口，不是泛指“当前”变量）、`migrate:prod`（若前端文档/脚本曾提及后端部署）。
- 用户：`province`、`city`、`isDisableRecover`、注册/更新入参里的 `avatarUrl`、`closeRecover` 相关 UI。
- 成员/分数：旧“成员主键 = userId”的假设、`totalScore`（成员/房间摘要处，改为 `score`）、`finalScore`（历史成员处，改为 `score`）、`leftReason`、固定台板 `userId` 常量（如旧 `TAIBAN_ID`）、用 `userId` 作为 `scores` 字典键。
- 事件/流水：`records`（快照/历史/响应）、`recordsLength`、`isTaiBanHadRecord`、`recordId`、`senderId`、`receiverId`（事件/响应中；请求收分方改为 `receiverMemberId`）、`isRefunded`、`refundedAt`、`sbs/sas/rbs/ras`、`change`（响应中的变更对象）、`contentHash`、`recordCount`。
- 请求参数：`setOnlookers` 的 `isOnlooker/notOnlooker`、`kickMembers` 的 `kickIdArr`、`giveScore` 的 `receiverId`、`refundScore` 的 `recordId`。
- 旧缓存：`cacheVersion/v1` 键、把 `records` 或 `contentHash` 存入持久化的代码、v1 `pendingOps` 重放逻辑。

> 注意：`isOnlooker`、`isTaiBan`、`isVirtual`、`isAdmin`、`isMaster`、`isActive` 这些**派生布尔字段在 v5 仍存在**，不要因为“删除清单里有 isOnlooker”就误删成员对象上的该字段；被删除的是 `setOnlookers` 的入参 `isOnlooker` 以及旧记录结构。

---

## 3. 成员身份：`memberId`、离桌重入与台板

### 3.1 `memberId` 与 `userId` 的使用边界

v5 把“成员行”与“账号”彻底分开：

- `memberId`：`desk.session_members.id`，是**一次在场成员行**的唯一标识。给分、退分（通过事件）、踢人、旁观切换、分数映射、列表 key 都用它。
- `userId`：`desk.users.id`，是**账号**的唯一标识，可能为 `null`（台板/虚拟成员）。`adminIds`、`masterId`、`shiftMaster.newMasterId`、语音接口、`/user/login` 的历史字段 `memberId`、身份归属判断等使用它。
- 同一个人在同一场次可能有多行，所以**任何“按用户合并成员”的逻辑都要显式决定语义**：实时分数/操作以 `memberId` 维度为准；历史“我的总分”用服务端 `myFinalScore` 或按 `userId` 汇总参与者行；不要默认 `userId` 唯一。

| 场景 | 用哪个 ID | 说明 |
|---|---|---|
| 成员列表 `wx:key` / Map 键 | `memberId` | 同一页面可能同时出现同 `userId` 的多个历史行（历史详情/管理历史） |
| 本地实时分数 `scores` Map | `memberId` | 响应/推送 `scores: [{memberId, score}]` |
| 给分收分人 | `receiverMemberId` | 取目标 `MemberDto.memberId` |
| 退分目标 | `eventId`（原 give 事件） | 无需 `recordId`；事件里的 `fromMemberId/toMemberId` 均为 `memberId` |
| 踢人 | `memberIds` | `canBeKickOutMemberIds` 也是 `memberId[]` |
| 旁观切换 | `toOnlookerMemberIds` / `toPlayerMemberIds` | `memberId[]`；仅活动真实成员 |
| 转移桌主 | `newMasterId` | 目标用户的 `userId`；从活动 `player` 且 `isAdmin` 成员取 `userId` |
| `adminIds` | `userId[]` | 在座真实管理员账号 id；不要与 `memberId` 混用 |
| `masterId` | `userId` | 当前桌主账号 id；`MemberDto.isMaster` 已由服务端算好 |
| 语音 | `userId` | 接口路径与返回都按 `userId`；台板/虚拟无 `userId` 不参与 |
| 当前用户自己的成员行 | `memberId`（来自 `/live/join` 响应或快照中 `userId === 当前用户 && state === 'active'` 的真实行） | 不要用 `login.memberId`；不要用旧缓存的成员行 |
| 历史“我的分数” | 服务端 `myFinalScore`（feed payload），或详情中 `members.filter(m => m.userId === 我 && m.isParticipant)` 之和 | 重入多行必须累加；无 `userId` 的台板/虚拟不算 |

### 3.2 同一用户在同一场次可能有多个成员行

服务端语义：

- 用户首次加入某场次：新建成员行 `kind='player'`、`state='active'`、`joinedAt=now()`，返回新的 `memberId`。
- 同一场次已有活动成员行：再次 `/live/join` 复用原成员行与 `memberId`，不会新建行（不改 revision、不广播）。
- 离桌后重入（旧行 `state='left'`）：新建一行，旧行继续保留 `state='left'`、`leftAt` 与旧分数；旧行上的历史事件也保留。新行从 0 分开始（旧分数不迁移到新行）。
- 被踢（`state='kicked'`）：该用户不能再次加入该场次，`/live/join` 返回 `205`；被踢行保留到历史中。
- 活动成员唯一性由数据库部分唯一索引保证：同一 session 同一用户最多一个 `active` 行；同一 session 最多一个 `active` 台板行。
- 进行中的 `LiveSnapshot.members` 当前只返回活动行（`state='active'`），因此实时成员列表里同一 `userId` 通常不会重复；但**已结束历史详情、管理历史列表、管理历史摘要会返回全部成员行**（含 `left/kicked` 与重入旧行），同一 `userId` 完全可能多次出现。前端所有结构都应统一以 `memberId` 为主键，不要写“同一 session 中 `userId` 唯一”的假设。
- `participantCount` 是参与者成员行数（`isParticipant` 为真的行数），重入多行分别计数；`myFinalScore`、`userScore`、管理历史筛选、用户目录 `totalScore` 都是该用户在 session 内所有参与者成员行的分数之和。如果要展示“去重参与人数”，需要前端自行对 `members` 按 `userId` 去重并在文案上说明，不要把它当作 `participantCount`。
- 历史详情/管理历史的 `members` 中包含台板/虚拟（`userId=null`）以及 `left/kicked` 行；展示“参与者”时可按 `isParticipant` 过滤，展示完整成员列表时保留全部行并用 `memberId` 做 key。

前端处理建议：

1. 所有成员集合存为 `Map<memberId, MemberDto>`；分数存为 `Map<memberId, number>`；不要写 `Record<userId, ...>` 的成员/分数结构。
2. 维护 `selfMemberIdByGame: Record<gameId, memberId>`：每次 `/live/join` 成功写入响应的 `memberId`；应用快照时若发现当前用户的活动真实成员行，也更新（用于恢复/换设备）。
3. 发现同一用户出现了新的 `memberId`（`join` 返回的 `memberId` 与本地记录不同）时：更新自己的 `selfMemberId`，重新应用快照，不要沿用旧行的分数、待确认事件或“我”的选中态；给分/退分的幂等键（`opId`）规则见第 4 节，重试仍用旧 `opId` 是安全的。
4. 历史/管理历史中渲染成员列表，`wx:key` 用 `memberId`；同一 `userId` 的旧行与新行分别展示（或按产品设计合并并标注），不要用 `userId` 覆盖旧行数据。
5. 如果本地要展示“我的历史总分”，优先用 feed 的 `myFinalScore`；从详情计算时用 `members` 中该用户全部参与者行的 `score` 之和，而不是取最后一行或第一行。

### 3.3 台板/虚拟成员不再依赖固定 `userId`

- 台板成员：`kind: 'taiban'`、`state: 'active'`、`userId: null`、`isTaiBan: true`、`isParticipant: false`、`isAdmin: false`、`memberId` 为动态生成的成员行 id；名字/颜色仍由服务端给（默认“台板”、`#B7791F`）。
- 虚拟成员：`kind: 'virtual'`、`userId: null`、`isVirtual: true`、`isParticipant: false`。前端按 `kind`/`isVirtual` 通用处理，不要依赖固定用户 id。
- `/live/startRoom` 成功会创建默认活动台板成员；`/live/addTaiBan` 在无活动台板时新增；`/live/closeTaiBan` 仅当台板没有分数且没有事件时移除其成员行；这两个接口都只传 `{gameId}`，不要传台板 `memberId`。
- 台板/虚拟成员不会出现在 `adminIds` 中，也不能成为桌主（`shiftMaster` 的目标必须是活动真实 `player` 且管理员）；它们不在 `canBeKickOutMemberIds` 里，也不能被 `setOnlookers` 切换旁观。
- 给分限制：给分方必须是当前用户的活动 `player` 成员；收分方必须是同场活动成员且不是旁观者（`kind !== 'onlooker'`），不能给自己。也就是说台板活动时通常可以被选为收分方（用于台板记分），是否在 UI 放开由产品决定；**不要仅因为 `userId === null` 就把台板从收分候选中过滤掉**，若产品不允许给台板收分，应显式按 `isTaiBan`/`kind` 判断。
- 事件账本中 `fromMemberId/toMemberId` 可能指向台板成员；`taiBanHadEvent` 由服务端计算；退分按钮只对 `kind === 'give'` 的原事件展示，台板相关的 give 事件同样可被管理员退分。
- 台板/虚拟成员不参与语音（`/voice/getRoomVoices` 只返回活动 `player`），且其 `userId` 为 `null`，调用 `/voice/getClip` 时跳过它们。
- 旧前端若用 `"台板"` 名称、颜色或固定 `TAIBAN_ID`/固定 `userId` 判断台板，请改为按 `kind === 'taiban'`/`isTaiBan` 与 `memberId` 处理；展示名称用服务端 `name`，不要用固定字符串匹配做业务分支。

### 3.4 操作参数与 ID 归属速查

| 操作 | 请求体 | 参数类型 | 备注 |
|---|---|---|---|
| `/live/giveScore` | `{gameId, receiverMemberId, score, opId}` | `receiverMemberId: memberId` | 给分方由服务端按当前用户活动 `player` 成员推导，前端不传 sender |
| `/live/refundScore` | `{gameId, eventId, opId}` | `eventId: 原 give 的 eventId` | 仅管理员；同一 give 只能退一次 |
| `/live/kickMembers` | `{gameId, memberIds}` | `memberId[]` | 来源 `canBeKickOutMemberIds` |
| `/live/setOnlookers` | `{gameId, toOnlookerMemberIds, toPlayerMemberIds}` | `memberId[]` | 两个数组不重叠；仅活动真实成员 |
| `/live/shiftMaster` | `{gameId, newMasterId}` | `userId` | 目标为活动真实 `player` 且管理员 |
| `/live/renameGame` | `{gameId, gameName}` | — | 管理员；名称 1–20 字 |
| `/live/addTaiBan` / `/live/closeTaiBan` | `{gameId}` | — | 不需要传台板 `memberId` |
| `/live/startRoom` | `{roomNo}` | `roomNo` 正整数 | 房间须存在且启用 |
| `/live/join` | `{gameId?, roomNo?}` | — | 响应含 `memberId` |
| `/voice/getClip` | `{gameId, userId, dialect}` | `userId` | 不是 `memberId` |
| `/admin/history/list` | `{..., userId, ...}` | `userId` | 不是 `memberId` |

### 3.5 事件账本引用不到成员时的降级

进行中的 `LiveSnapshot.events` 可能包含指向不在当前 `LiveSnapshot.members` 中的 `fromMemberId/toMemberId`（例如旧成员行已离桌后重入，活动快照只含活动成员行，而事件账本保留历史事件）。因此：

- 渲染事件流水时，若 `fromMemberId/toMemberId` 在 `members` 中找不到，不要丢弃事件或抛错；显示占位文案（如“已离桌成员”）或仅显示分数/方向，待打开历史详情时再完整解析。
- 不要用“事件引用的成员必须存在于当前成员列表”作为数据是否损坏的判据。
- 历史详情的 `members` 包含全部成员行，可完整映射所有事件引用。

---

## 4. 给分与退分：`opId`、幂等与新入参

### 4.1 请求与响应契约

给分（普通用户/管理员均可，前提是当前用户在该场是活动 `player` 成员）：

```ts
// 请求 /live/giveScore
{
  gameId: string;
  receiverMemberId: string; // 目标成员行的 memberId
  score: number;            // 1-99 整数
  opId: string;             // 必填，1-64 字符，去首尾空白后非空
}
```

退分（仅管理员）：

```ts
// 请求 /live/refundScore
{
  gameId: string;
  eventId: string; // 原 give 事件的 eventId（十进制字符串）
  opId: string;    // 必填，1-64 字符
}
```

成功响应（给分与退分同构）：

```ts
interface LiveScoreResult {
  gameId: string;
  revision: string;               // 十进制字符串
  cause: 'give' | 'refund';
  scores: Array<{ memberId: string; score: number }>; // 当前活动成员绝对总分快照
  event: ScoreEventDto;           // 本次新事件；幂等命中时为已存在的原事件
  eventCount: number;             // 该 session 的 give+refund 事件总行数
  taiBanHadEvent: boolean;
  duplicate: boolean;             // 仅响应有：本次是否为幂等命中
  isShowRevokeBtn: boolean;       // 仅响应有：查看者当前是否应显示退分入口
}

interface ScoreEventDto {
  eventId: string;                // 十进制字符串
  kind: 'give' | 'refund';
  fromMemberId: string;           // memberId
  toMemberId: string;             // memberId
  amount: number;
  refundOf: string | null;        // refund 时指向原 give 的 eventId
  actorUserId: string;
  opId: string;
  createdAt: string;
}
```

`live.scores` 推送与响应共用 `{gameId, revision, cause, scores, event, eventCount, taiBanHadEvent}`，但**不含** `duplicate` 与 `isShowRevokeBtn`。不要从推送里读取这两个查看者字段；退分按钮的查看者判断见 4.2。

### 4.2 给分/退分 UI 与事件账本

- 给分：每个收分按钮绑定目标成员的 `memberId`；点击时检查目标仍是活动成员且非旁观者；生成 `opId` 并写入 `pendingOps`，立即做乐观叠加（见第 9 节）；发送 `receiverMemberId`，不是旧 `receiverId`，更不是 `userId`。
- 退分入口：优先使用 `LiveSnapshot.isShowRevokeBtn` 或给分/退分响应里的 `isShowRevokeBtn`（仅管理员、session 进行中且存在未退的 give 事件时为 `true`）。若推送后需要即时刷新该按钮，可在本地用事件账本计算：`viewerRole === 'admin' && snapshot.status === 1 && [...events.values()].some(e => e.kind === 'give' && ![...events.values()].some(r => r.kind === 'refund' && r.refundOf === e.eventId))`；在 `eventCount` 与本地事件数不一致（可能漏帧）时先刷新快照，不要基于残缺账本错误显示/隐藏。
- 退分目标：针对一条 `kind === 'give'` 的事件，取其 `eventId`；不要找旧 `recordId`。如果事件账本中找不到该 give 事件（缓存不一致），先刷新快照再操作。
- 退分展示：原 give 事件不再有 `isRefunded/refundedAt`；退款是新的一条 `kind: 'refund'` 事件，`refundOf` 指向原 give。前端判断某条给分“已退分”应查找 `events` 中是否存在 `kind === 'refund' && refundOf === give.eventId`（或用本地索引 `refundedByGiveId`）。UI 可以：
  - 把 refund 作为独立流水行展示（推荐，直接反映事件账本）；或
  - 在原 give 行上显示“已退分”徽标，同时保留原始给分金额。无论哪种，**都不要修改原 give 事件的 `amount` 或把它从账本中删除**。
- 给分/退分后本地账本：`event` 按 `eventId` 去重写入 `events` Map；`eventCount` 与 `taiBanHadEvent` 用服务端值；`scores` 是绝对快照，整表替换而非增量累加（再叠加未确认的 `pendingOps`，见第 9 节）。
- `scores` 只包含当前活动成员；离桌/被踢/历史成员不在实时分数区。不要因为 `scores` 中没有某个历史成员就认为数据缺失；历史查看走详情/账本。
- 退分时若该 give 已被其他设备/管理员退过，服务端不会追加新 refund 事件，会返回已存在的 refund 事件、当前总分与 `revision`，`duplicate: true`；按成功处理，去除本地 pending 即可（响应里的 `event` 是已存在的退款事件）。
- 若同一 `opId` 被用于不同参数（例如用旧 `opId` 改成给另一人/另一金额/另一种操作），服务端返回业务失败「幂等键已被其他请求使用，请重试」；前端不要把这种错误当作网络超时重试，应丢弃该 pending、刷新快照并提示。出于同样的原因，**每次新的给分意图必须生成新 `opId`，只有重试同一意图时才复用**。

### 4.3 `opId` 生成、复用与重试规则

- 生成：在用户点击“给分/退分”时立即生成并持久化到 `pendingOps`，再发请求；不要等网络返回再生成。推荐 `prefix + 时间 + 随机串`，控制长度 ≤ 64、无空白：
  ```ts
  function newOpId(kind: 'g' | 'r'): string {
    const rand = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    return `${kind}-${rand}`.slice(0, 64);
  }
  ```
  前端如能拿到设备标识，可加短前缀以便排查，但不要依赖它保证唯一；随机性足够。
- 作用域：服务端唯一键是 `(session_id, actor_user_id, opId)`。不同用户、不同 session 可以使用相同字符串；同一用户在同一 session 内不要复用不同意图的 `opId`。
- 给分幂等：同一用户、同一 session、相同 `opId`，且 `receiverMemberId` 与 `score` 与首次一致 → 服务端返回首次事件与当前绝对状态，`duplicate: true`；参数不一致 → 业务失败。
- 退分幂等：同一用户（管理员）、同一 session、相同 `opId` 且 `eventId` 一致 → 返回原退款事件，`duplicate: true`；同一 `eventId` 已有其他 `opId` 的退款时，服务端返回已存在退款事件、`duplicate: true`，不会重复退。
- 网络超时/断线/客户端主动取消：服务端可能已经提交，也可能没有。**保留 pending 与同一个 `opId`**，不要生成新 `opId` 重试。重试成功返回 `duplicate: true` 也是成功，按响应里的 `event`/`scores` 收口。
- 业务失败（`201`、`203`、`205`、`206`）：服务端明确未提交（或已无权/场次结束），移除该 pending、回滚乐观叠加、刷新快照；不要用同一 `opId` 反复重试。下次用户重新发起时生成新的 `opId`。
- 认证失败（`202`）：暂停发送、走重登；重登成功后保持 pending，先做快照刷新/对账，再以同一 `opId` 重试。
- 同一退分目标（同一 `eventId`）若已有 pending，不要创建第二个 pending；UI 应禁用重复点击或复用已有 pending 的 `opId`。若该 pending 因网络超时未决，成功或最终对账后会自动消失。
- 给分可允许同一用户连续多次给不同/相同对象（每次新 `opId`），但建议按场次串行提交（或限制在途数量，如每场 ≤ 20 条），并在 UI 上对同一按钮的连点做短时禁用，避免误触产生多条真实意图。
- `opId` 在本地 `pendingOps` 中持久化（见 7.1/7.3）；崩溃恢复后重放必须使用存储的 `opId`，不要重新生成。

### 4.4 返回码与异常处理映射

| 情况 | 处理 |
|---|---|
| `code === 200` 且 `duplicate === false` | 正常成功：移除 pending；按 `revision` 单调规则应用 `scores/event/eventCount/taiBanHadEvent/isShowRevokeBtn`；更新账本；持久化 |
| `code === 200` 且 `duplicate === true` | 幂等命中/重复退分：同样视为成功；移除 pending；按 `revision` 规则应用响应；即使响应 `revision` 低于当前已确认 `revision`，也不要回退分数（见 5.2） |
| `code === 202` | token 失效/未认证：暂停队列与轮询，重登；保留 pending 与 `opId`；重登后先快照对账再重试；不要回滚乐观叠加直到确认业务失败；若重登失败走登出 |
| `code === 203` | 未注册：清理登录态，走注册/登录流程；pending 按登出策略处理 |
| `code === 205` | 牌局不存在/已结束/无权访问，或给分方已不在场/被踢：移除 pending、回滚叠加、刷新房间与快照；若是 `join` 被踢会返回 205，提示被移出该场；场次已结束则触发历史同步 |
| `code === 206` | 业务拒绝（如人数上限）：展示 `msg`；该操作未提交，移除 pending 并刷新 |
| `code === 201` | 业务失败（参数/幂等键冲突/成员状态变化/流水不存在等）：展示 `msg`；该操作未提交，移除 pending、回滚叠加；刷新快照；**不要自动用同 `opId` 重试** |
| 网络错误/超时/5xx/解析失败 | 结果未知：保留 pending 与 `opId`，按退避重试（同 `opId`）；恢复网络/前台/重连后先对账再重试；不要重复累加乐观分数 |
| 收到 `close 4402` | 版本不兼容：停止重连与发送，提示更新小程序；不要降级协议 |
| 收到 `close 4401` | 认证失效：清理 token，按重登流程处理（同 202，但连接已断开） |
| HTTP 非 2xx/非 JSON | 按传输失败处理（不是业务失败），保留 pending 同 `opId` 重试；HTTP 回退的业务失败仍是 HTTP 200 + 信封 `code` |

> 统一原则：**业务失败（明确未提交）→ 去 pending + 回滚 + 刷新；传输失败/超时/202（结果未知）→ 保留 pending + 同 `opId` 重试 + 对账。** 区分这两类，才能既避免重复给分，又不会把已成功的操作误回滚。

---

## 5. 推送帧 v5、`revision` 单调与多设备

### 5.1 各推送帧的状态影响

所有推送帧均带 `protocolVersion: 5` 与 `serverTime`；`protocolVersion !== 5` 的帧不要应用（并应视为协议异常，检查是否连到了旧后端/旧缓存帧）。

| 帧 | 字段 | 前端动作 |
|---|---|---|
| `live.scores` | `{type, protocolVersion:5, gameId, revision, cause, scores, event, eventCount, taiBanHadEvent, serverTime}` | 按 `revision` 单调合并绝对 `scores`；`event` 按 `eventId` 去重写入账本；用 `event.actorUserId/opId` 对账并清除匹配的本地 pending（响应丢失时靠这条收口）；`eventCount` 与本地账本条数不一致时触发快照刷新；管理员可按账本重算 `isShowRevokeBtn`；重算视图 = 确认态 + 其余 pending 叠加 |
| `live.structureChanged` | `{type, protocolVersion:5, gameId, revision, serverTime}` | 仅刷新信号，不含成员/分数；按 `revision` 判断是否比本地旧（旧则忽略），去抖后刷新该场快照（或 `/live/getMyRooms`）；刷新结果再用 `revision` 守卫合并；若刷新返回 205/不在 `getMyRooms` 中，按已结束/被踢/离桌处理并刷新房间列表 |
| `live.kicked` | `{type, protocolVersion:5, gameId, revision, serverTime}` | 立即将当前用户移出该场：清除该场 pending（未提交的给分/退分不再重试）、移除房间与快照缓存、停止该场相关定时器/重试；若正在该场页面，提示被移出并返回首页；拒绝后续旧回调写入；**即使该帧 `revision` 低于当前本地 `revision` 也应离开**（被踢是终态）；之后 `/live/join` 该场返回 205 |
| `live.gameEnded` | `{type, protocolVersion:5, gameId, revision, completionSeq, serverTime}` | 只作为“历史同步信号”：停止该场 pending（场次已结束，未提交的给分/退分不再重试）、从进行中房间列表移除；立即用已保存的历史游标调用 `/history/sync`（若正在看该场，再调 `/history/getGame` 取详情）；不要把 `gameEnded` 字段当历史详情，也不要用旧 `LiveSnapshot` 拼历史；`completionSeq` 为字符串时仅用于日志/定位，空场次不会有该推送 |
| `authOk` | 服务端帧 | 认证成功；服务端已清空该用户事件轮询缓冲并推进游标。前端：`pollCursor = ""`；`epoch++` 丢弃旧连接在途回调；按“重连”流程全量同步（`getMyRooms` + 当前快照 + 对账 pending + 重放；历史增量同步可并行）；若是重登后首个 `authOk`，同样执行 |
| `ping` | 服务端保活帧 | 回 `pong`（带 `protocolVersion: 5`）；更新最后收包时间；75 秒无消息判定连接失效 |
| `res` / `close` | 服务端响应/关闭 | 按 `id` 关联请求；`close` 帧的 `code` 为 4401/4402/等业务语义；WebSocket 关闭码不用来承载业务语义 |

### 5.2 `revision` 比较与乱序合并

- `revision` 是十进制字符串，可能超过 `Number.MAX_SAFE_INTEGER`，必须用 `BigInt` 或字符串数值比较，禁止 `Number(revision)` 后比较大小。

```ts
export function cmpDecimal(a: string, b: string): number {
  // 输入应为规范十进制字符串；异常值按最小处理，交由上层刷新
  if (!/^(0|[1-9][0-9]*)$/.test(a) || !/^(0|[1-9][0-9]*)$/.test(b)) return -1;
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
```

- 每个场次保存一个“已确认态”（confirmed）：`revision`、`scores: Map<memberId, score>`、`events: Map<eventId, ScoreEventDto>`、`eventCount`、`taiBanHadEvent`、`members`、`isShowRevokeBtn` 等。收到 `live.scores` 或给分/退分响应时：
  - 若 `cmpDecimal(frame.revision, confirmed.revision) >= 0`：更新 `confirmed.revision`、整表替换 `scores`、更新 `eventCount/taiBanHadEvent`（响应还有 `isShowRevokeBtn`）；把 `event` 按 `eventId` 合并进账本。
  - 若 `cmpDecimal(frame.revision, confirmed.revision) < 0`：**不要回退 `scores/revision/eventCount/taiBanHadEvent`**；仍可把未知 `event` 按 `eventId` 合并（幂等，且可能补上之前漏掉的帧），但不要覆盖更新字段。若该旧帧的 `eventCount` 与本地账本不一致，触发一次快照刷新自愈，不要用旧值覆盖。
  - 若 `frame.revision === confirmed.revision`：视为重复/同版本，按幂等合并 `scores` 与 `event`（相等版本的状态应一致；若字段不同，刷新快照自愈）。
- 账本完整性自愈：正常从快照建立的账本包含该 session 的全部事件，此后每次确认态更新都合并新 `event`，因此应有 `confirmed.events.size === confirmed.eventCount`。若不一致（漏帧/乱序/时钟外状态），不要猜测缺失事件，直接触发一次 `GET /live/getSnapshot`（或重连流程），用快照的 `events` 全量重建账本。刷新结果若 `revision` 低于当前确认态（快照读在推送之前开始），保留当前确认态并稍后重试一次；不要回退。
- `members` 的变化只通过快照/structureChanged 刷新获得；`live.scores` 不携带成员列表，不要根据 `scores` 新增/删除成员。若 `scores` 中出现了本地 `members` 中不存在的 `memberId`，说明成员结构已变化，触发快照刷新。
- `live.structureChanged` 的 `revision` 低于当前确认态时可忽略（更新的确认态已覆盖）；等于或高于时刷新快照。刷新请求要防抖/单飞并带 `epoch` 守卫：旧请求晚到不得覆盖新状态；显式刷新时若快照 `revision` 高于当前确认态则整体采用快照；低于则保留当前并重试。
- `live.kicked` 与 `live.gameEnded` 是终态/信号，不因 `revision` 较小而忽略；它们改变的是“是否还参与该场/是否已结束”，而不是分数快照。`live.kicked` 立即离开；`live.gameEnded` 触发历史同步并停止本地 pending。
- `live.scores` 的 `event` 与响应里的 `event` 都按 `eventId` 去重；同一事件可能通过响应、推送、其他设备操作后的推送、重连快照多条路径到达，账本合并必须是幂等的。
- 事件账本排序：按 `eventId` 数值升序（十进制字符串，交给服务端已排好；本地可 `cmpDecimal` 排序）。`eventCount` 为 give+refund 总行数，不是给分次数。

### 5.3 多设备、多通道与事件轮询 reset

- 多设备各自维护本地确认态与本地 `pendingOps`；服务端会把同一用户的推送发给其所有在线连接/通道（Hub 按用户维度），各设备最终按 `revision` 与绝对 `scores` 收敛到同一状态。
- 另一台设备发起的给分/退分，会以 `live.scores` 推送到达本设备；本设备将其按 `eventId` 入账，并用 `event.actorUserId + event.opId` 检查本地是否有同 `opId` 的 pending：
  - 若本设备也有该 `opId` 的 pending，说明服务端已提交（可能是本设备响应丢失后另一设备先收到推送，或极端重放场景）；核对事件与 pending 的参数（give：`toMemberId === receiverMemberId && amount === score`；refund：`refundOf === eventId`）一致后，直接清除本设备 pending，**不要再重放**；参数不一致按冲突处理，清 pending 并刷新。
  - 若本设备有一条针对同一 give 事件的 pending 退款，而推送/快照里已出现 `refundOf === eventId` 的 refund 事件（另一台设备或管理员已退），直接清除本设备 pending；之后重放也会得到 `duplicate: true`，但提前清除可避免重复乐观叠加。
- 本地 `pendingOps` 只属于本设备；不要把它同步给其他设备。多设备下同一个用户可能同时点给分，服务端按 session 行锁串行处理，各自 `opId` 不同，都会成功；乐观叠加只反映本设备待确认操作，另一设备的效果通过推送/快照进入确认态。两台设备都显示“确认态 + 本设备 pending 叠加”时，短暂不一致是正常的，以 `revision` 与最终响应/推送收敛为准。
- 三通道切换（WS→TCP→HTTP 回退）：新通道认证成功（`authOk`）会重置该用户服务端事件轮询缓冲并推进游标；旧通道可能还有在途 `res`/推送。切换时：
  1. 递增连接/缓存代际（`epoch`）使旧通道回调失效；
  2. 新通道完成 `auth`/`authOk` 后将事件轮询游标置为 `""`；
  3. 按“重连”执行一次全量同步（`getMyRooms` + 当前快照 + 对账/重放 pending；历史增量同步）；
  4. 之后 HTTP 模式才启动约每 2 秒的 `events/poll` 轮询。若尚未收到 `authOk` 就开始轮询，首次用 `cursor: ""`，拿到游标后再增量。
- 事件轮询 `reset: true`：
  - 不要把它当错误；它表示服务端缓冲已不可延续（溢出、游标失效或用户重新认证）。先吸收本次响应中的 `frames`（若有）与新的 `cursor`，再执行一次全量同步（等同于重连：`epoch++`、刷新 `getMyRooms`/当前快照、对账 pending、重放剩余 pending），然后继续用新 `cursor` 轮询。
  - `reset` 只影响实时推送缓冲，不自动重置历史同步游标；历史同步有自己的 `resetRequired`（见 6.2）。但全量同步后如果发现 `gameEnded` 类状态变化，应触发历史同步。
- 轮询实现建议：单飞循环，处理完一帧队列后再发下一次请求（或至少保证同一设备内帧按顺序应用）；网络失败按退避（如 2s → 4s → 8s，上限 15–30s + 抖动），页面隐藏/登出/收到 `4402` 时停止；回到前台或重连后先全量同步，再以 `cursor: ""` 重新开始轮询，避免旧游标触发无意义的 `reset` 或回放旧帧。
- 持久连接与 HTTP 轮询不要同时作为“实时来源”重复驱动同一状态：按现有三通道优先级，同一时刻只让一个实时来源生效；切换时按上述流程交接，避免同一帧从 WS 与 poll 各来一次（即使到达两次，`eventId`/`revision` 幂等合并也能兜底，但状态机应尽量单一来源）。

---

## 6. 历史 v2 与历史缓存策略

### 6.1 历史数据模型

`HistoryDetail`（`/history/getGame`、`/admin/history/getGame` 均返回）：

```ts
interface HistoryDetail {
  schemaVersion: 2;
  gameId: string;
  roomNo: number;
  gameName: string;
  startedAt: string;          // 新增：session 开始时间
  completionSeq: string;      // 十进制字符串，全局完成序号
  finalRevision: string;      // 十进制字符串
  endedAt: string;
  participantCount: number;   // 参与者成员行数（重入多行分别计数）
  eventCount: number;         // 事件账本总行数（give + refund）
  members: MemberDto[];       // 全部成员行（含旁观/台板/虚拟/离桌/被踢/重入旧行）
  events: ScoreEventDto[];    // 按 eventId 升序；含 give 与 refund
}
```

- `members` 与 `events` 字段与 Live 共用同一套 `MemberDto` / `ScoreEventDto` 定义，前端类型可复用，**不要只给历史定义旧的 `finalScore/recordId` 类型**。
- 旧 `HistoryDetail` 的 `contentHash/recordCount/records` 已删除；历史完整性由服务端数据库不可变约束、外键与领域校验保证，服务端不再下发可校验哈希。
- 判断某条给分是否已退：在 `events` 中找 `kind === 'refund' && refundOf === give.eventId`。原 give 事件不变。
- “我的历史分数”：
  - 列表/摘要用 feed `game_completed.payload.myFinalScore`（服务端已按该用户所有参与者成员行求和）；
  - 详情页可展示每位成员行 `score`，或用 `members.filter(m => m.userId === 当前用户 && m.isParticipant).reduce((n, m) => n + m.score, 0)` 校验/兜底；
  - 不要把同一用户的旧行与新行合并成一行后丢掉旧分数，除非产品明确要“按账号合并展示”，且合并值应等于各行分数之和。
- 参与者人数：`participantCount` 是成员行数，不是去重用户数；如产品希望展示“参与人数（去重）”，需自行按 `userId` 去重并改文案，不要直接把它当去重人数。
- 成员行排序：服务端 `members` 按 `joinedAt`、`memberId` 排序，`events` 按 `eventId` 升序；前端可直接使用，也可按同样规则再排序；不要依赖数组顺序做身份判断。

### 6.2 历史同步循环

`/history/sync` 请求 `{cursor?, snapshotCursor?, limit?}`，响应 `{schemaVersion: 2, snapshotCursor, nextCursor, hasMore, resetRequired, events}`：

- 初始/重建：`cursor: "0"`（或省略，服务端默认 `"0"`），`limit` 1–100（默认 50）；不要传事件轮询的 `""`。
- 增量：用上次持久化的 `nextCursor` 作为 `cursor`；若上次分页未完成，同时带上持久化的 `snapshotCursor`，直到 `hasMore === false`。
- 服务端同一轮分页固定 `snapshotCursor`；`nextCursor` 在 `hasMore` 时为本页最后事件 `eventSeq`，否则为 `snapshotCursor`；客户端每页都把 `cursor = nextCursor`，`hasMore` 时保留 `snapshotCursor`，完成时清空 `snapshotCursor`。
- `resetRequired: true`：返回的 `events` 为空、`nextCursor` 为 `"0"`、`snapshotCursor` 为服务端当前 head。客户端应丢弃本地历史索引/可见性/分页快照，设置 `cursor = "0"`、清空 `snapshotCursor`，然后重新从头分页；同时递增 `epoch` 丢弃旧请求回调，防止旧页晚到回填。重建只应自动重试一次；若连续 `resetRequired`，标记历史缓存 `invalid` 并提示稍后重试，避免死循环。
- 事件去重/幂等：以 `eventSeq` 单调/分页游标为准；同一页重放时 `game_completed` 覆盖同一 `gameId` 的摘要、`history_hidden/history_restored` 按顺序设置可见性，均幂等。`eventSeq` 是全局序号，用户之间不连续，不要假设连续整数。
- 每页事件需按 `eventSeq` 升序处理（服务端已排序，客户端仍建议排序后再应用）；不要在分页中间渲染半页可见性状态后又跳变，可整页应用后一次性刷新视图。
- 增量触发点：登录/冷启动、前台恢复、`live.gameEnded` 推送、重连后、手动刷新、`/history/setVisibility` 响应后（或等待 feed 事件到达）、从其他设备切换回来。不要在每次 push 或每次轮询时都盲目同步历史；`live.gameEnded` 是最重要的触发点。
- `game_completed` payload 是摘要（不含 `startedAt` 与成员/事件明细）：列表页可先用摘要展示 `gameName/roomNo/endedAt/eventCount/participantCount/myFinalScore`；进入详情或需要成员/事件时再调 `/history/getGame` 取 `HistoryDetail`（其含 `startedAt` 与完整 `members/events`）。不要把摘要当详情展示事件流水。
- 隐藏/恢复：
  - `history_hidden`：将 `visibility[gameId] = false`；列表隐藏该条（保留缓存以便恢复）。若该场详情页正打开，可提示“已隐藏”并返回列表或仍展示只读详情（`/history/getGame` 本身不检查隐藏，仅检查参与者权限；产品交互自行决定）。
  - `history_restored`：`visibility[gameId] = true`；若本地索引已有该 `gameId` 摘要则直接显示；若索引没有摘要（例如极端增量/缓存缺失场景），需调 `/history/getGame` 拉取并补建摘要（`myFinalScore` 用该用户参与者行求和，`startedAt` 取详情）。处理完同时消除本地 `hiddenTombstones`。
  - 若先收到 `history_hidden` 而索引里还没有该场摘要，仍要记录 `hiddenTombstones[gameId] = true`，防止之后补到摘要时短暂显示；`history_restored` 时清除 tombstone。
- 冷启动有 v2 缓存：可先用缓存的索引/详情渲染（若未 `invalid`），同时从持久化 `cursor` 增量同步；增量完成后更新视图。冷启动无缓存或 `invalid`：`cursor = "0"` 重建。
- 切换用户：不同用户的 feed 与 `visibility` 完全独立；按用户命名空间隔离（见 7.1），不要跨用户复用历史索引/游标。

### 6.3 本地一致性校验（替代 `contentHash`）

v5 不再有 `contentHash`，但前端可在写入历史详情缓存或从缓存读取时做轻量自检，作为“缓存损坏 → 重拉”的依据，而不是拒绝服务端数据：

- `schemaVersion === 2`、`eventCount === events.length`、`participantCount === members.filter(m => m.isParticipant).length`；
- 每个 `event.fromMemberId/toMemberId` 都能在 `members` 中找到相同 `memberId`（历史详情包含全部成员行，正常情况下成立；与 3.5 的实时事件缺失不同）；
- refund 事件的 `refundOf` 指向同场 `give` 事件，且 `fromMemberId/toMemberId` 互换、`amount` 相同；同一 give 最多一个 refund；
- 按事件计算每个成员净额（`from` 减 `amount`，`to` 加 `amount`）应等于其 `score`；全部成员 `score` 之和为 0；
- 成员 `memberId` 不重复；`state === 'active'` 当且仅当 `leftAt === null`；`isParticipant`/`isOnlooker`/`isVirtual`/`isTaiBan`/`isActive` 与 `kind/state` 一致；
- `game_completed` 摘要的 `eventCount` 与后续详情一致；`myFinalScore` 与详情中该用户参与者行之和一致（不一致时以详情与账本为准并刷新索引，若反复不一致则上报）。

自检失败的处理：若来自本地缓存，删除/标记 `invalid` 并重新拉取；若直接来自服务端且校验仍失败，不要静默使用，提示“数据同步异常，请重试/更新小程序”，并触发一次重新拉取；不要用旧哈希或旧构建数据做“降级展示”。

### 6.4 历史展示与缓存

- 建议缓存分层：
  - `index`：按 `gameId` 存摘要（来自 `game_completed` payload + `eventSeq`），并按 `completionSeq` 降序生成列表顺序；
  - `details`：按 `gameId` 存 `HistoryDetail`（schema 2），按需加载，避免启动即拉取所有详情；
  - `visibility`：按 `gameId` 存该用户可见性（默认 true），以及 `hiddenTombstones`；
  - `cursor`、`snapshotCursor`：分页状态，必须与 `index/visibility` 一起持久化、同一份原子写；
  - 详情缓存与索引属于同一用户命名空间；换用户/格式版本升级时整体丢弃。
- 缓存体积：事件账本比旧 `records` 多了退款独立行与 `opId/actorUserId/refundOf` 字段，历史详情可能更大。按存储配额限制只保留最近 N 个详情（如 20–50 个）或最近 M 天；列表摘要可全量保留；清理详情时至少保留当前打开场次，且不要动 `cursor/snapshotCursor`，否则下次可能重复拉取。
- 列表排序：按 `completionSeq` 降序（新完成在前），隐藏场次过滤；`completionSeq` 是十进制字符串，按大整数比较；`eventSeq` 仅用于同步游标/去重，不用于展示排序。
- 详情打开流程：读缓存详情（若存在且有效）立即渲染 → 若需要最新（正常历史已结束不变，仍可 `GET /history/getGame` 校验一次或直接信任本地，视产品而定）→ 失败保留缓存并提示；`205` 表示无权/不存在（可能被服务端清理或该用户不是参与者），移除该条摘要或标记不可用，不要显示原始缓存为正常详情。**隐藏只影响该用户列表，不影响 `getGame` 权限**；若用户隐藏后仍进入详情页，是否仍展示由产品决定，数据仍可读。
- 管理历史（若前端有管理端）：`/admin/history/list` 支持 `roomNo/endedFrom/endedTo/userId/minScore/maxScore/beforeCompletionSeq/limit`，用 `completionSeq` 键集分页（`nextBeforeCompletionSeq` 作为下一页 `beforeCompletionSeq`），不要用 OFFSET；列表项字段见 2.5，`members` 全部成员行；管理员详情 `HistoryDetail`。管理端可独立缓存/不缓存；不要用普通用户历史缓存替代管理端数据（权限不同）。用户目录 `totalNum`/`totalScore` 按新口径展示。

---

## 7. 缓存架构：用户隔离、`invalid`、`epoch` 与 `pendingOps`

> 本节给出一套推荐设计与 TypeScript 类型。若前端现有实现已有同名或类似概念（如 `storageVersion`、`epoch`、`invalid`、`pendingOps`），请对齐语义而不是另起一套；命名可调整，但“按用户与格式版本隔离、硬失效标记、请求代际保护、持久待确认队列”四件事建议保留。

### 7.1 存储键与缓存类型

```ts
export const PROTOCOL_VERSION = 5 as const;
export const CACHE_FORMAT_VERSION = 2 as const;
export const HISTORY_SCHEMA_VERSION = 2 as const;
export const HISTORY_FEED_SCHEMA_VERSION = 2 as const;

export const CACHE_PREFIX = `msch:v${CACHE_FORMAT_VERSION}`;

export const cacheKeys = {
  live: (userId: string) => `${CACHE_PREFIX}:${userId}:live`,
  history: (userId: string) => `${CACHE_PREFIX}:${userId}:history`,
  pending: (userId: string) => `${CACHE_PREFIX}:${userId}:pending`,
  meta: (userId: string) => `${CACHE_PREFIX}:${userId}:meta`,
};
```

- 键必须同时包含**用户 id** 与**格式版本段**（`msch:v2:<userId>:...`）；禁止用一个全局无用户键存任何用户数据。
- 建议把 `live`（房间/快照/当前成员身份）、`history`（索引/详情/游标/可见性）、`pending`（待确认操作）分开存储，避免一次写入过大触发配额/部分写入；同一逻辑快照内的字段（如 history 的 cursor + index + visibility）尽量一次原子写入同一键。
- 旧 v1 键：首次 v5 启动或登录成功后，如能识别旧前缀/键名，直接删除或忽略；不要尝试读取或转换。用户命名空间切换时旧用户数据不会被当前用户读取。
- 不要把 token、openid 等敏感凭据写进缓存这些键（token 留在现有鉴权存储）；登出时清理缓存键（见 7.5）。

```ts
// ---------- 服务端 DTO（与 README / 后端 types 对齐） ----------
export type DecimalString = string;
export type UserRole = 'user' | 'admin';
export type MemberKind = 'player' | 'onlooker' | 'taiban' | 'virtual';
export type MemberState = 'active' | 'left' | 'kicked';
export type ScoreEventKind = 'give' | 'refund';

export interface UserInfo {
  _id: string;
  nickname: string;
  avatarUrl: string | null;
  role: UserRole;
}

export interface MemberDto {
  memberId: string;
  userId: string | null;
  name: string;
  avatarUrl: string | null;
  color: string | null;
  kind: MemberKind;
  state: MemberState;
  score: number;
  isMaster: boolean;
  isAdmin: boolean;
  isOnlooker: boolean;
  isVirtual: boolean;
  isTaiBan: boolean;
  isActive: boolean;
  isParticipant: boolean;
  joinedAt: string;
  leftAt: string | null;
}

export interface ScoreEventDto {
  eventId: DecimalString;
  kind: ScoreEventKind;
  fromMemberId: string;
  toMemberId: string;
  amount: number;
  refundOf: DecimalString | null;
  actorUserId: string;
  opId: string;
  createdAt: string;
}

export interface LiveSnapshot {
  gameId: string;
  roomNo: number;
  status: 1 | 2;
  gameName: string;
  masterId: string;            // userId
  revision: DecimalString;
  createTime: string;
  endTime: string | null;
  viewerRole: UserRole;
  isActiveMember: boolean;
  members: MemberDto[];
  adminIds: string[];          // userId[]
  canBeKickOutMemberIds: string[]; // memberId[]
  events: ScoreEventDto[];
  eventCount: number;
  taiBanHadEvent: boolean;
  isShowRevokeBtn: boolean;
}

export interface LiveScoresPayload {
  gameId: string;
  revision: DecimalString;
  cause: ScoreEventKind;
  scores: Array<{ memberId: string; score: number }>;
  event: ScoreEventDto;
  eventCount: number;
  taiBanHadEvent: boolean;
}

export interface LiveScoreResult extends LiveScoresPayload {
  duplicate: boolean;
  isShowRevokeBtn: boolean;
}

export interface LiveScoresFrame extends LiveScoresPayload {
  type: 'live.scores';
  protocolVersion: 5;
  serverTime: string;
}

export interface StructureChangedFrame {
  type: 'live.structureChanged';
  protocolVersion: 5;
  gameId: string;
  revision: DecimalString;
  serverTime: string;
}

export interface KickedFrame {
  type: 'live.kicked';
  protocolVersion: 5;
  gameId: string;
  revision: DecimalString;
  serverTime: string;
}

export interface GameEndedFrame {
  type: 'live.gameEnded';
  protocolVersion: 5;
  gameId: string;
  revision: DecimalString;
  completionSeq: DecimalString;
  serverTime: string;
}

export interface JoinResult {
  gameId: string;
  roomNo: number;
  revision: DecimalString;
  status: 1;
  memberId: string;
}

export interface HistoryCompletedPayload {
  gameId: string;
  completionSeq: DecimalString;
  roomNo: number;
  gameName: string;
  endedAt: string;
  finalRevision: DecimalString;
  participantCount: number;
  eventCount: number;
  myFinalScore: number;
}

export interface HistoryDetail {
  schemaVersion: 2;
  gameId: string;
  roomNo: number;
  gameName: string;
  startedAt: string;
  completionSeq: DecimalString;
  finalRevision: DecimalString;
  endedAt: string;
  participantCount: number;
  eventCount: number;
  members: MemberDto[];
  events: ScoreEventDto[];
}

export type HistoryFeedEvent =
  | {
      eventSeq: DecimalString;
      eventType: 'game_completed';
      gameId: string;
      schemaVersion: 2;
      payload: HistoryCompletedPayload;
      createdAt: string;
    }
  | {
      eventSeq: DecimalString;
      eventType: 'history_hidden' | 'history_restored';
      gameId: string;
      schemaVersion: 2;
      payload: { gameId: string; visible: boolean };
      createdAt: string;
    };

export interface HistorySyncResult {
  schemaVersion: 2;
  snapshotCursor: DecimalString;
  nextCursor: DecimalString;
  hasMore: boolean;
  resetRequired: boolean;
  events: HistoryFeedEvent[];
}

// ---------- 本地缓存与同步状态 ----------
export interface CacheEnvelope<T> {
  formatVersion: 2;
  schemaVersion: 2;
  userId: string;
  epoch: number;                // 缓存代际；加载后与当前 epoch 对齐
  invalid: boolean;             // 硬失效：为 true 时不得把缓存当可信当前态使用
  savedAt: string;
  data: T;
}

export interface LiveCacheV2 {
  rooms: LiveSnapshot[];
  snapshots: Record<string, LiveSnapshot>;
  selfMemberIds: Record<string, string>; // gameId -> 当前用户在该场的活动成员 memberId
  lastFullSyncAt: string | null;
}

export interface HistorySummary {
  gameId: string;
  completionSeq: DecimalString;
  roomNo: number;
  gameName: string;
  endedAt: string;
  finalRevision: DecimalString;
  participantCount: number;
  eventCount: number;
  myFinalScore: number;
  eventSeq: DecimalString;
}

export interface HistoryCacheV2 {
  index: Record<string, HistorySummary>;
  details: Record<string, HistoryDetail>;
  cursor: DecimalString;                 // 下一次 /history/sync 的 cursor；初始 "0"
  snapshotCursor: DecimalString | null;  // 分页中固定；完成后 null
  visibility: Record<string, boolean>;   // gameId -> 是否可见；缺省视为 true
  hiddenTombstones: Record<string, true>;
  lastSyncAt: string | null;
}

export interface PendingOpBase {
  opId: string;
  gameId: string;
  createdAt: string;
  attempts: number;
  status: 'pending' | 'inflight';
}

export interface PendingGiveOp extends PendingOpBase {
  kind: 'give';
  receiverMemberId: string;
  amount: number;
}

export interface PendingRefundOp extends PendingOpBase {
  kind: 'refund';
  eventId: DecimalString;
}

export type PendingOp = PendingGiveOp | PendingRefundOp;

export interface PendingStore {
  formatVersion: 2;
  schemaVersion: 2;
  userId: string;
  savedAt: string;
  ops: PendingOp[];
}

// ---------- 运行时状态（不直接持久化整个对象） ----------
export interface GameRuntime {
  confirmed: LiveSnapshot;               // 以快照/刷新结果为准的成员与元信息
  revision: DecimalString;
  scores: Map<string, number>;           // memberId -> 已确认分数
  events: Map<string, ScoreEventDto>;    // eventId -> 事件（确认态账本）
  eventCount: number;
  taiBanHadEvent: boolean;
  isShowRevokeBtn: boolean;
  needsSnapshot: boolean;
}

export interface SyncState {
  userId: string;
  active: boolean;                       // 已登录且未登出
  epoch: number;                         // 请求代际：变化后旧异步结果一律丢弃
  invalid: boolean;                      // 当前缓存是否处于硬失效
  transport: 'ws' | 'tcp' | 'http' | 'none';
  pollCursor: string;                    // 事件轮询游标；初始 ""
  rooms: string[];                       // 进行中 gameId 列表（按 roomNo 排序）
  games: Map<string, GameRuntime>;
  selfMemberIds: Map<string, string>;
  pending: PendingOp[];
  history: HistoryCacheV2;
  historySyncing: boolean;
  resyncing: boolean;
  lastFullSyncAt: string | null;
}
```

### 7.2 `invalid`、`epoch` 与请求代际保护

两个概念职责不同，建议同时存在：

- **`invalid`（持久化、硬失效标记）**：表示“本地缓存不可作为可信当前态直接交互/展示”。设置时机：
  - 读取缓存时格式版本/内部 `schemaVersion`/`userId` 不匹配或 JSON 解析失败；
  - 检测到账本/历史自检失败；
  - 历史同步连续 `resetRequired` 或服务端返回结构版本不支持（`schemaVersion !== 2`）；
  - 缓存数据结构无法安全重建（例如旧 v1 数据残留）；
  - 上一次重建未完成即被中断（可在重建开始前先写 `invalid=true`，成功完成后再写回 `false`）。
  - 处理：`invalid=true` 时不要用缓存作为给分/退分的确认基线，不要显示可点击的乐观操作；可展示只读占位/“同步中/请重试”，直接丢弃该命名空间的旧缓存内容或从空状态开始；等一次完整同步（实时 `getMyRooms` + 当前快照 + 历史重建）成功后再把 `invalid=false` 持久化。**不要每次冷启动都把 `invalid` 设为 true**——正常有缓存时它是 `false`，只是“可能稍旧”，由 `lastFullSyncAt`/前台/重连刷新；`invalid` 是异常硬失效，不是普通过期。
- **`epoch`（进程内为主的递增代际，持久化作参考）**：每次“本地状态可能被整体替换/当前缓存不可信/切换用户/全量重建/收到 `reset`/`authOk` 重置缓冲”时 `epoch += 1`。所有异步请求（快照、结构刷新、成绩响应、事件轮询、历史分页、重试）在发起时捕获 `const e = state.epoch`，返回后先检查 `e === state.epoch && state.active`；不等则**丢弃结果，不写状态、不清 pending**（未确认的操作交由后续快照按 `opId` 对账）。对 `pendingOps` 本身的持久化不受 `epoch` 影响，只有用户登出/切换用户时清空。
- 建议同时保留一个短的 `needsResync` 原因（`cold-start | foreground | reconnect | poll-reset | auth-ok | structure-gap | history-reset`），便于排查与合并去抖；它不是 `invalid`，只是“需要一次刷新”。
- 任何 `persist` 写入都应带 `userId`/`formatVersion` 校验，并确保写入的还是当前 `userId` 与当前 `active` 命名空间；登出后迟到的异步写不得把数据写回（用 `epoch`/`active`/`userId` 三重守卫）。
- `loadCache` 伪代码：

```ts
function loadOrInitCache(userId: string): SyncState {
  const freshHistory = (): HistoryCacheV2 => ({
    index: {}, details: {}, cursor: '0', snapshotCursor: null,
    visibility: {}, hiddenTombstones: {}, lastSyncAt: null,
  });
  const fresh = (): SyncState => ({
    userId, active: true, epoch: 1, invalid: true,
    transport: 'none', pollCursor: '',
    rooms: [], games: new Map(), selfMemberIds: new Map(), pending: [],
    history: freshHistory(), historySyncing: false, resyncing: false,
  });

  const liveEnv = readEnvelope<LiveCacheV2>(cacheKeys.live(userId), 2, 2, userId);
  const histEnv = readEnvelope<HistoryCacheV2>(cacheKeys.history(userId), 2, 2, userId);
  const pendEnv = readPendingStore(cacheKeys.pending(userId), userId);
  if (!pendEnv) void removeStorage(cacheKeys.pending(userId));   // 损坏的 pending 不重放

  if (!liveEnv || !histEnv || liveEnv.invalid || histEnv.invalid) {
    return { ...fresh(), pending: pendEnv?.ops.map(o => ({ ...o, status: 'pending' })) ?? [] };
  }
  return {
    ...fresh(),
    epoch: Math.max(liveEnv.epoch, histEnv.epoch, 1),
    invalid: false,
    selfMemberIds: new Map(Object.entries(liveEnv.data.selfMemberIds)),
    pending: (pendEnv?.ops ?? []).map(o => ({ ...o, status: 'pending' })),
    history: histEnv.data,
  };
}
```

> 若 `histEnv` 与 `liveEnv` 有一个失效/缺失，整体按硬失效处理（重新全量同步）；`pending` 若自身格式有效仍可保留，待快照对账后决定重放或丢弃；pending 自身的 `formatVersion`/`schemaVersion`/`userId` 不匹配则丢弃（v1 pending 不迁移）。

### 7.3 `pendingOps` 持久化与回放

- 存储结构见 `PendingStore`：`{formatVersion: 2, schemaVersion: 2, userId, savedAt, ops}`；只存本用户本设备未确认的操作；不存 token。
- 写入时机：用户点击给分/退分时先生成 `opId`，构造 `PendingGiveOp`/`PendingRefundOp` 并**先持久化再发请求**；每次状态变化（`inflight`/`pending`、`attempts` 增加）后都持久化；成功/业务失败/对账清除后立即持久化删除。
- 加载时把所有 `status === 'inflight'` 重置为 `'pending'`（上次崩溃/被杀时在途）；`attempts` 保留用于退避/展示。
- 对账优先于重放：冷启动/重连/`poll reset` 全量刷新得到快照后，对每个 pending 检查确认态账本：
  - 若存在 `actorUserId === 当前用户 && opId === pending.opId` 的事件：参数匹配则说明服务端已提交（可能响应丢失/上次崩溃在途），直接清除 pending；参数不匹配说明 `opId` 冲突（异常），清除 pending 并刷新/提示；`refund` 还需检查事件 `kind === 'refund' && refundOf === pending.eventId`；
  - 若存在针对同一 `give` 事件的 refund 事件（`refundOf === pending.eventId`）：清除该 pending refund（另一设备/其他管理员已退），不再重放；
  - 其余 pending 保留，按创建顺序串行重放（或每场串行），并继续使用原 `opId`。
- 对账/重放后，如果 `give` 的原成员行已离桌而用户已重入：服务端会按当前活动成员作为给分方执行；`PendingGiveOp` 不需要存 `fromMemberId`（乐观叠加用当前活动自身成员行，响应事件会给出真实 `fromMemberId`）；不要因成员行变化而改写 `opId` 或收分成员；若重放时自身不是活动 `player`（已离桌/被踢/场次结束），服务端会返回业务失败，按 4.4 丢弃 pending 并刷新。
- 回放失败处理：
  - 业务失败（201/203/205/206）：丢弃该 pending（只丢弃这一条，不要清空整个队列），提示 `msg`，刷新快照；若仍是 `205` 场次结束/被踢，清掉该场所有 pending 并走 `gameEnded`/`kicked` 流程；
  - 传输失败/超时：保留 pending，指数退避重试（同 `opId`）；每次重试前可检查是否已有匹配事件（若已有则清除不再发送）；
  - 202：暂停队列，走重登；重登成功并完成快照对账后再继续；
  - 收到 `live.kicked` / `live.gameEnded`：立即丢弃该场 pending（场次已结束/无权限，重放无意义；已提交的会出现在历史/快照中）；
  - 收到 `4402`：停止回放与重试（版本不兼容），提示更新；
  - 显式登出：清空 pending（不重放）；`invalid` 状态下待快照刷新后再开始回放。
- 回放顺序：同一场的给分/退分按 `createdAt` 升序串行（逐条等待结果再发下一条）最稳妥；不同场可并行。若同一 `eventId` 有一条 pending refund，用户再点退款不要新建第二条；给分可按操作顺序串行或有限并行，但要逐个记录响应。
- 过期清理：若 pending 已存在很久（如超过 24 小时）且所属场次已不在 `getMyRooms`/`getSnapshot` 返回的进行中列表，直接丢弃并刷新（场次已结束/不可达）；不要长期保留导致每次启动重复请求。
- 持久化失败（存储写满/异常）：不要阻塞内存中的乐观交互，但应在内存中保留 pending 与提示；下次写成功时补写；极端情况下崩溃会丢失未持久化 pending，因此建议每次操作后立即写并处理失败日志。

### 7.4 生命周期流程矩阵

| 触发 | 实时/连接 | 本地缓存（live/history/pending） | 历史同步 | 轮询游标 | 关键动作 |
|---|---|---|---|---|---|
| **冷启动（已登录、v2 缓存有效）** | 建连/鉴权（WS→TCP→HTTP 回退）；`authOk` 后执行重连流程 | 读 live/history/pending；`invalid=false` 可先渲染缓存；`epoch = max(持久化,1)`；重置 inflight→pending | 若 cache 有效从 `cursor` 增量；若无效/无缓存从 `"0"` 重建；`resetRequired` 按 6.2 处理 | 初始 `""`；首次 HTTP 轮询/`authOk` 后从 `""` 开始 | 全量刷新 live（`getMyRooms` + 当前快照）、对账 pending、重放剩余；`epoch++`；`invalid=false` 等全量成功后写回 |
| **冷启动（v2 缓存无效/缺失/v1）** | 同上 | 丢弃/忽略旧内容；`pending` 若自身 v2 有效则保留，v1 丢弃；`invalid=true` 直到成功 | 从 `"0"` 重建索引/详情/游标 | 同上 | 不把缓存当可信当前态；全量同步成功后回写 `invalid=false`；不给基于旧缓存的可点击乐观操作 |
| **前台恢复** | 检查连接；断开则重连，连通则轻量刷新 | 不丢缓存/pending；保持 `invalid` 原值 | 若 `lastSyncAt` 过旧/离开较久/有 `gameEnded` 漏收风险，增量同步；否则可仅拉当前快照 | 若 HTTP 且连接正常，从当前游标继续；重连后从 `""` | 先刷新 `getMyRooms` + 当前快照，对账/重放 pending；必要时历史增量；`epoch++` 使旧回调失效（若做全量刷新） |
| **重连/切通道/`authOk`** | 新连接/新通道认证成功；服务端重置轮询缓冲 | 保留缓存与 pending；`epoch++` | 可与实时刷新并行做增量（独立守卫），`gameEnded` 后触发 | **重置 `""`**；首次响应拿当前游标，不回放旧帧 | 全量刷新 live；对账 pending；重放剩余；丢弃旧通道在途回调（`epoch`） |
| **`live.scores`** | 持久连接/轮询收到帧 | 确认态按 `revision` 合并；`event` 入账；按 `opId` 对账清 pending；`eventCount` 不一致触发快照刷新；重算视图叠加剩余 pending | 不需要 | 随响应更新 `cursor`（HTTP） | 广播给 UI 前重算 `scores`/`events`；管理员按账本重算退分按钮 |
| **`live.structureChanged`** | 收到刷新信号 | 去抖/单飞刷新该场快照（或 `getMyRooms`）；用 `revision` 守卫合并；被移出/结束则处理；不改 pending | 不需要（除非发现结束） | 更新 `cursor` | 不直接改成员/分数，等快照；若所有通道/HTTP `getMyRooms` 显示已结束，走 `gameEnded` 流程 |
| **`live.kicked`** | 收到 | 丢弃该场 pending；从 rooms/snapshots/selfMemberIds 移除该场；停止该场定时器/重试；`epoch++`（丢弃该场旧回调） | 不需要（被踢不代表历史结束） | 更新 `cursor` | 若当前页在该场，提示并返回首页；拒绝后续该场旧响应写回；刷新房间列表 |
| **`live.gameEnded`** | 收到 | 丢弃该场 pending；从进行中房间移除；保留历史索引（随后同步更新）；`epoch++`（丢弃该场旧回调） | **立即触发增量同步**；若当前查看该场则同步后取 `/history/getGame` 展示详情 | 更新 `cursor` | 不用 LiveSnapshot 拼历史；若 `items` 摘要先到可先展示摘要再加载详情 |
| **事件轮询 `reset: true`** | HTTP 轮询返回 | 保留 pending；`epoch++`；全量刷新 live 后对账/重放 | 不自动重置；若刷新发现结束则触发增量 | `cursor = res.cursor`，随后从 `""` 或新游标继续（推荐先全量刷新再以 `""` 重新起轮询） | 当作一次“重连”处理；不要清空历史索引；不要清空 pending |
| **`/history/sync` `resetRequired: true`** | 业务响应 | 清空历史索引/可见性/分页快照；保留详情缓存可复用（格式一致时）；`cursor="0"`、`snapshotCursor=null`；`epoch++` 丢弃旧历史分页 | 从 `"0"` 重新分页重建，最多自动重试一次 | 不受影响 | 不要清 live/pending；重建完成后回写 cursor/index |
| **收到 `202`（持久连接 res 或 HTTP 信封）** | 暂停发送/轮询/重试；清理连接认证态；静默重登 | 保留 pending；不丢缓存；`epoch++` 使旧响应失效；暂停回放 | 暂停；重登后继续 | 重登后重置 `""` | 重登成功 → 重新 `auth` → `authOk` → 重连流程 + 对账/重放；重登失败 → 登出 |
| **收到 `close 4401`** | 同 202（连接已被关闭）；清理 token；重登 | 保留 pending；暂停回放 | 暂停 | 重登/重连后重置 `""` | 登录成功后重新认证并全量同步；不要拿旧 token 死循环 |
| **收到 `close 4402`** | **停止重连、停止轮询、停止发送** | 可保留缓存但不可交互写入；显示强制更新提示；不再尝试发请求 | 停止 | 停止 | 不要降级到 v4；不要用旧缓存继续写操作 |
| **登录成功（同一用户，重登后）** | 建立新连接/新 token；`authOk` | `pending` 若未被显式登出清空则保留；`epoch++`；加载该用户缓存（若 `invalid` 则重建） | 从缓存 cursor 增量（若缓存无效则 `"0"`） | 重置 `""` | 重连流程：全量快照 → 对账/重放 pending → 历史增量；若 token 换了但用户没变，不清理缓存 |
| **登录成功（切换到另一用户）** | 先停止旧用户一切任务；为新用户建连/鉴权 | 旧用户内存态清空（`epoch++`、`active=false`、停止定时器/回放）；按新用户命名空间加载缓存；若新用户缓存无效/旧格式则重建；**绝不读取旧用户缓存/pending**；旧 v1 数据不迁移 | 新用户从自身 cursor 或 `"0"` 重建 | 重置 `""` | `pending` 只属于用户命名空间；旧用户 pending 不重放给新用户；建议删除旧用户命名空间（见登出） |
| **显式登出** | 停止轮询/重试/回放；关闭/清理连接认证状态；调用 `/user/logOff` 后服务端关闭已认证连接 | `epoch++`、`active=false`；清空内存状态；**清空 pending（不重放）**；建议删除当前用户命名空间的 live/history/pending 持久缓存（共享设备不留数据；若产品要求保留快速登录缓存，至少隔离命名空间并在下次登录时按冷启动校验） | 停止 | 置空 | 清 token；UI 回登录页；若保留历史缓存，注意 token/鉴权与缓存分开清理 |
| **退后台/被挂起** | 停止/暂停轮询、重试定时器；可保留连接但不要依赖后台持续收包 | 持久化当前状态与 pending；不清缓存；`inflight` 下次启动重置 pending | 停止 | 保留或重置（回前台按重连流程处理） | 回前台走“前台恢复”；若期间被系统杀进程，下次冷启动按 `invalid`/缓存/pending 恢复 |
| **切换房间/离开当前页** | 不影响连接 | 可保留最近快照缓存但有上限；停止该页 UI 定时器；当前用户仍可能在另一房间（同一用户可在多个进行中房间有活动成员行，`getMyRooms` 返回多场） | 不需要 | 不受影响 | 首页用 `getMyRooms` 恢复全部进行中房间；不要假设用户只在一个房间 |

### 7.5 冷启动、前台、重连、登录、登出的推荐步骤

**冷启动（已登录）**

1. 读取登录态/token（现有鉴权模块）；若无 token/已过期 → 登录页，不加载任何用户缓存。
2. `loadOrInitCache(userId)`：校验 `formatVersion=2`、内部 `schemaVersion=2`、`userId`；无效则清空该用户缓存并 `invalid=true`；`pending` 单独校验，`inflight→pending`；删除/忽略可识别的 v1 旧键。
3. 若缓存有效（`invalid=false`），先渲染缓存（标记“同步中”也可）；若 `invalid=true`，展示占位/只读，禁止基于旧数据做可点击乐观操作。
4. 建立传输（WS → TCP → HTTP 回退，现有逻辑），带 `protocolVersion: 5` 发送 `auth`；等待 `authOk`（HTTP 模式则视为取到 token 后可用）。若 `authOk` 前超时/失败，按现有重连策略；若 HTTP 模式，先完成一次全量同步，再用 `cursor: ""` 启动轮询。
5. `authOk`（或 HTTP 就绪）→ `fullResync('cold-start')`：
   - `epoch++`；
   - `GET /live/getMyRooms`；对当前页面/上次停留的场次（若仍在进行中）使用返回快照；若不在列表中且之前处于进行中，可 `GET /live/getSnapshot` 确认是否已结束/被踢/离场；
   - 用 `revision` 守卫应用快照；更新 `selfMemberIds`；对账 `pending`（按 `opId` / `refundOf`）；
   - 成功后清 `invalid`（若此前为 true），写回 live 缓存；
   - 重放剩余 pending（串行/退避），响应按 `revision` 合并。
6. 历史同步：若缓存有效，用持久化 `cursor`/`snapshotCursor` 增量；若无效/从旧格式升级，重置 `cursor="0"`、清索引/可见性并重建；处理 `resetRequired`；完成后更新 `lastSyncAt` 并持久化。
7. 若传输是 HTTP，启动 `events/poll` 单飞循环（`cursor: ""` 起步；首个响应拿当前游标）；否则监听持久连接推送。收到 `authOk` 时若同时启动轮询，按 7.4 处理 `cursor=""` 与旧帧丢弃。
8. 启动重试调度器（仅对剩余 pending），但需等 `fullResync` 至少完成一次后再开始重放（或在来的路上已有重试意图时合并）。

**前台恢复**

1. 若处于后台时停止了轮询/重试，恢复它们；检查传输状态（WS/TCP 连接是否存活，必要时重建/切换回退）。
2. 若 `invalid` 仍为 true 或上次全量同步失败 → 走一次冷启动式全量同步（含 pending 对账/重放）。
3. 否则做轻量刷新：`GET /live/getMyRooms` + 当前场次快照（或等价的 `structureChanged` 刷新）→ 应用快照、对账/重放 pending；若 `lastSyncAt` 超过阈值或曾收到 `gameEnded`/长后台，触发一次历史增量同步。
4. 若 HTTP 模式，把轮询循环唤醒；若游标不确定（如页面被挂起期间服务端缓冲过期），收到 `reset` 时走全量刷新；也可主动在恢复时先全量刷新再以 `cursor: ""` 重启轮询，简单稳妥。

**重连 / 切通道**

1. 传输层重建连接/切换回退通道，发 `auth`（协议 5）。
2. `authOk` 后：`epoch++`（旧连接回调丢弃）；`pollCursor = ""`；停止旧通道的轮询（避免双来源）。
3. `fullResync('reconnect')`：`getMyRooms` + 当前快照，应用/对账/重放 pending。
4. 历史增量同步可并行或随后进行；若收到 `gameEnded` 类状态（快照显示已结束或房间消失且曾为进行中），触发历史同步。
5. HTTP 模式：全量同步完成后以 `cursor: ""` 启动轮询（首次响应拿当前游标、不回放历史），之后按 `reset` 规则处理。

**登录成功**

- 同一用户重登（202/4401 后）：保留该用户 `pending` 与缓存；`epoch++`、重置轮询游标；`authOk` 后走重连流程（全量+对账+重放）；历史按缓存 cursor 增量。
- 切换用户：先停止旧用户所有异步任务并 `epoch++`/`active=false`；清空内存态；按新用户 `userId` 加载其命名空间缓存；不读取旧用户缓存/pending；旧用户建议删除持久缓存与 pending（见登出）；随后按冷启动流程建立新用户同步。

**登出**

1. `active=false`、`epoch++`，立即停止轮询、重试、回放、去抖定时器，忽略所有在途回调。
2. 清空内存状态（games/rooms/pending/history 等）。
3. 建议删除当前用户命名空间的 `live/history/pending` 持久缓存；若保留快速登录缓存，必须保持用户命名空间隔离且下次按冷启动校验，不自动重放 pending。
4. 清 token/鉴权；通知服务端 `/user/logOff`（成功响应送达后服务端会关闭该用户全部已认证持久连接；若 HTTP 回退由响应完成触发关闭）；随后清连接认证状态、停止重连，回到登录页；不要因服务端关闭连接而触发“自动重登”。
5. 切换新账号登录时从干净的登录页开始，重新走登录成功流程。

---

## 8. 关键同步伪代码 / 推荐实现

以下伪代码用于说明状态机，不是要求逐行照抄；实际实现请结合前端现有框架/状态管理。类型定义见 7.1。

### 8.1 基础工具

```ts
const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;

function cmpDecimal(a: string, b: string): number {
  if (!DECIMAL_RE.test(a) || !DECIMAL_RE.test(b)) return -1;
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

function isCurrent(e: number): boolean {
  return state.active && e === state.epoch;
}

function newOpId(kind: 'g' | 'r'): string {
  const rand = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  return `${kind}-${rand}`.slice(0, 64);
}

function persistLive(): void {
  if (!state.active) return;
  writeEnvelope<LiveCacheV2>(cacheKeys.live(state.userId), {
    formatVersion: 2, schemaVersion: 2, userId: state.userId,
    epoch: state.epoch, invalid: state.invalid, savedAt: new Date().toISOString(),
    data: {
      rooms: state.rooms.map(id => state.games.get(id)!.confirmed).filter(Boolean),
      snapshots: Object.fromEntries([...state.games].map(([id, g]) => [id, g.confirmed])),
      selfMemberIds: Object.fromEntries(state.selfMemberIds),
      lastFullSyncAt: state.lastFullSyncAt,
    },
  });
}

function persistHistory(): void {
  if (!state.active) return;
  writeEnvelope<HistoryCacheV2>(cacheKeys.history(state.userId), {
    formatVersion: 2, schemaVersion: 2, userId: state.userId,
    epoch: state.epoch, invalid: state.invalid, savedAt: new Date().toISOString(),
    data: state.history,
  });
}

function persistPending(): void {
  if (!state.active && state.pending.length === 0) {
    void removeStorage(cacheKeys.pending(state.userId));
    return;
  }
  writePendingStore(cacheKeys.pending(state.userId), {
    formatVersion: 2, schemaVersion: 2, userId: state.userId,
    savedAt: new Date().toISOString(),
    ops: state.pending.map(o => ({ ...o })),
  });
}
```

> 上面的 `lastFullSyncAt` 建议放入 `SyncState` 或 live 缓存数据；实现时请把 7.1 中 `LiveCacheV2` 与运行状态的字段对齐。

### 8.2 快照应用与推送处理

```ts
function applySnapshot(snapshot: LiveSnapshot, opts: { force?: boolean } = {}): boolean {
  const cur = state.games.get(snapshot.gameId);
  if (cur && !opts.force && cmpDecimal(snapshot.revision, cur.revision) < 0) {
    // 读快照开始于更高 revision 的推送之前：不回退，稍后重试一次
    scheduleRefreshSnapshot(snapshot.gameId, { retry: true });
    return false;
  }
  const runtime: GameRuntime = {
    confirmed: snapshot,
    revision: snapshot.revision,
    scores: new Map(snapshot.members.map(m => [m.memberId, m.score])),
    events: new Map(snapshot.events.map(e => [e.eventId, e])),
    eventCount: snapshot.eventCount,
    taiBanHadEvent: snapshot.taiBanHadEvent,
    isShowRevokeBtn: snapshot.isShowRevokeBtn,
    needsSnapshot: false,
  };
  // 用快照里的分数校准（成员可能没有出现在 scores 数组的情况按 0 处理；通常所有活动成员都有）
  for (const entry of snapshot.events) runtime.events.set(entry.eventId, entry);
  state.games.set(snapshot.gameId, runtime);

  // 更新自己的活动成员行（用于乐观叠加与“我”的标识）
  const activeSelf = snapshot.members.find(
    m => m.userId === state.userId && m.state === 'active' && (m.kind === 'player' || m.kind === 'onlooker'),
  );
  if (activeSelf) state.selfMemberIds.set(snapshot.gameId, activeSelf.memberId);
  else state.selfMemberIds.delete(snapshot.gameId);

  reconcilePendingForGame(snapshot.gameId);
  if (runtime.events.size !== runtime.eventCount) {
    // 快照自身账本不完整：视为异常，标记需要重新拉取或 invalid
    scheduleRefreshSnapshot(snapshot.gameId, { retry: true });
  }
  persistLive();
  notifyView(snapshot.gameId);
  return true;
}

function mergeEvent(g: GameRuntime, event: ScoreEventDto): void {
  if (!g.events.has(event.eventId)) g.events.set(event.eventId, event);
}

function applyScorePayload(
  gameId: string,
  payload: LiveScoresPayload & { isShowRevokeBtn?: boolean; duplicate?: boolean },
): void {
  const g = state.games.get(gameId);
  if (!g) { scheduleFullResync('score-unknown-game'); return; }
  if (cmpDecimal(payload.revision, g.revision) >= 0) {
    g.revision = payload.revision;
    g.scores = new Map(payload.scores.map(s => [s.memberId, s.score]));
    g.eventCount = payload.eventCount;
    g.taiBanHadEvent = payload.taiBanHadEvent;
    if (payload.isShowRevokeBtn !== undefined) g.isShowRevokeBtn = payload.isShowRevokeBtn;
  }
  mergeEvent(g, payload.event);
  // 推送没有查看者字段时，管理员可按账本近似重算；若刚收到的是响应则直接使用服务端值
  if (payload.isShowRevokeBtn === undefined && g.confirmed.viewerRole === 'admin' && g.confirmed.status === 1) {
    g.isShowRevokeBtn = hasUnrefundedGive(g.events);
  }
  if (g.events.size !== g.eventCount) scheduleRefreshSnapshot(gameId, { retry: true });
  reconcilePendingByEvent(g, payload.event); // 清掉匹配 opId 的本机 pending（响应丢失/多设备）
  persistLive();
  notifyView(gameId);
}

function hasUnrefundedGive(events: Map<string, ScoreEventDto>): boolean {
  const refunds = new Set<string>();
  for (const e of events.values()) if (e.kind === 'refund' && e.refundOf) refunds.add(e.refundOf);
  for (const e of events.values()) if (e.kind === 'give' && !refunds.has(e.eventId)) return true;
  return false;
}

function reconcilePendingByEvent(g: GameRuntime, event: ScoreEventDto): void {
  for (const p of state.pending.filter(op => op.gameId === g.confirmed.gameId)) {
    if (event.actorUserId === state.userId && event.opId === p.opId) {
      const matches = p.kind === 'give'
        ? event.kind === 'give' && event.toMemberId === p.receiverMemberId && event.amount === p.amount
        : event.kind === 'refund' && event.refundOf === p.eventId;
      if (matches) dropPending(p.opId);
      else { dropPending(p.opId); scheduleFullResync('opid-conflict'); }
    }
    if (p.kind === 'refund' && event.kind === 'refund' && event.refundOf === p.eventId) {
      dropPending(p.opId); // 另一设备/管理员已退同一 give
    }
  }
}

function reconcilePendingForGame(gameId: string): void {
  const g = state.games.get(gameId);
  if (!g) return;
  const events = [...g.events.values()];
  for (const p of state.pending.filter(op => op.gameId === gameId)) {
    const sameOp = events.find(e => e.actorUserId === state.userId && e.opId === p.opId);
    if (sameOp) {
      const matches = p.kind === 'give'
        ? sameOp.kind === 'give' && sameOp.toMemberId === p.receiverMemberId && sameOp.amount === p.amount
        : sameOp.kind === 'refund' && sameOp.refundOf === p.eventId;
      if (matches) { dropPending(p.opId); continue; }
      dropPending(p.opId);
      scheduleFullResync('opid-conflict');
      continue;
    }
    if (p.kind === 'refund' && events.some(e => e.kind === 'refund' && e.refundOf === p.eventId)) {
      dropPending(p.opId);
    }
  }
}

function dropPending(opId: string): void {
  state.pending = state.pending.filter(p => p.opId !== opId);
  persistPending();
}
```

推送入口：

```ts
function handlePushFrame(frame: unknown): void {
  if (!isRecord(frame)) return;
  if (frame.protocolVersion !== 5) return; // 不应用旧协议帧；若连接正常但持续收到旧帧，检查后端
  switch (frame.type) {
    case 'live.scores':
      return onScores(frame as LiveScoresFrame);
    case 'live.structureChanged':
      return onStructureChanged(frame as StructureChangedFrame);
    case 'live.kicked':
      return onKicked(frame as KickedFrame);
    case 'live.gameEnded':
      return onGameEnded(frame as GameEndedFrame);
    case 'res':
    case 'close':
    case 'authOk':
    case 'ping':
    case 'pong':
      return; // 由连接层/请求层处理
    default:
      return; // 未知帧忽略
  }
}

function onScores(frame: LiveScoresFrame): void {
  const g = state.games.get(frame.gameId);
  if (!g) { scheduleFullResync('scores-unknown-game'); return; }
  const e = state.epoch;
  applyScorePayload(frame.gameId, frame);
  // 若 frame 中 event 是其他设备操作且本机无 pending，同样已入账；无需额外请求
  if (!isCurrent(e)) return;
}

function onStructureChanged(frame: StructureChangedFrame): void {
  const g = state.games.get(frame.gameId);
  if (g && cmpDecimal(frame.revision, g.revision) < 0) return; // 旧信号忽略
  if (!g) { scheduleFullResync('structure-unknown-game'); return; }
  scheduleRefreshSnapshot(frame.gameId);
}

function onKicked(frame: KickedFrame): void {
  // 被踢是终态：无论 revision 大小都离开
  dropPendingForGame(frame.gameId);
  state.games.delete(frame.gameId);
  state.selfMemberIds.delete(frame.gameId);
  state.rooms = state.rooms.filter(id => id !== frame.gameId);
  scheduleRefreshRooms(); // 可选：确认列表状态
  persistLive();
  notifyKicked(frame.gameId);
}

function onGameEnded(frame: GameEndedFrame): void {
  // 场次已结束：丢弃该场 pending；从进行中房间移除；触发历史同步
  dropPendingForGame(frame.gameId);
  state.games.delete(frame.gameId);
  state.selfMemberIds.delete(frame.gameId);
  state.rooms = state.rooms.filter(id => id !== frame.gameId);
  persistLive();
  notifyGameEnded(frame.gameId);
  void syncHistoryLoop('game-ended');
  // 若当前正在查看该场，等待 sync 后取详情；不要在推送里拼 HistoryDetail
  void refreshEndedDetailIfViewing(frame.gameId);
}
```

### 8.3 `pendingOps` 提交与回放

```ts
function addPendingGive(gameId: string, receiverMemberId: string, amount: number): PendingGiveOp {
  const op: PendingGiveOp = {
    opId: newOpId('g'), gameId, kind: 'give', receiverMemberId, amount,
    createdAt: new Date().toISOString(), attempts: 0, status: 'pending',
  };
  state.pending.push(op);
  persistPending();
  notifyView(gameId); // 立即乐观叠加
  void submitPending(op);
  return op;
}

function addPendingRefund(gameId: string, eventId: string): PendingRefundOp | null {
  // 同一 eventId 已有 pending refund 时复用，不重复创建
  const existing = state.pending.find(p => p.kind === 'refund' && p.gameId === gameId && p.eventId === eventId);
  if (existing) return existing as PendingRefundOp;
  const op: PendingRefundOp = {
    opId: newOpId('r'), gameId, kind: 'refund', eventId,
    createdAt: new Date().toISOString(), attempts: 0, status: 'pending',
  };
  state.pending.push(op);
  persistPending();
  notifyView(gameId);
  void submitPending(op);
  return op;
}

async function submitPending(op: PendingOp): Promise<void> {
  if (!state.active || op.status === 'inflight') return;
  op.status = 'inflight';
  persistPending();
  const epochAtStart = state.epoch;
  try {
    const res = op.kind === 'give'
      ? await rpc('/live/giveScore', { gameId: op.gameId, receiverMemberId: op.receiverMemberId, score: op.amount, opId: op.opId })
      : await rpc('/live/refundScore', { gameId: op.gameId, eventId: op.eventId, opId: op.opId });
    if (!isCurrent(epochAtStart)) return; // 旧代际：不写状态、不清 pending，后续快照对账
    if (res.code === 200) {
      dropPending(op.opId);
      applyScorePayload(op.gameId, res.data as LiveScoreResult);
      // 成功后可继续串行发送该场下一条 pending
      void continuePendingForGame(op.gameId);
    } else if (res.code === 202) {
      op.status = 'pending';
      persistPending();
      await handleAuthLost(); // 暂停队列与轮询，重登；保留 pending，同 opId
    } else {
      // 201/203/205/206：服务端未提交
      dropPending(op.opId);
      notifyBizError(res.msg);
      if (res.code === 205) await handlePossiblyGone(op.gameId);
      else scheduleRefreshSnapshot(op.gameId);
      if (res.code === 203) await logout();
    }
  } catch {
    if (!isCurrent(epochAtStart)) return; // 让后续对账决定；pending 仍为 inflight，finally 改回 pending
    op.status = 'pending';
    op.attempts += 1;
    persistPending();
    schedulePendingRetry(op.opId);
  } finally {
    // 若仍在 pending 中且是 inflight，说明是超时/旧代际/异常返回：恢复 pending 等待重试/对账
    const still = state.pending.find(p => p.opId === op.opId);
    if (state.active && still && still.status === 'inflight') {
      still.status = 'pending';
      persistPending();
    }
  }
}

async function replayPendingForGame(gameId: string): Promise<void> {
  // 先对账，再按创建时间串行提交
  reconcilePendingForGame(gameId);
  const ops = state.pending
    .filter(p => p.gameId === gameId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const op of ops) {
    if (!state.active) return;
    if (!state.pending.some(p => p.opId === op.opId)) continue; // 已被对账/其他响应清除
    if (op.status === 'inflight') continue;
    const epoch = state.epoch;
    await submitPending(op);
    if (!isCurrent(epoch)) return; // 期间发生全量刷新/重置；后续对账会处理
  }
}

function continuePendingForGame(gameId: string): void {
  if (!state.active) return;
  if (state.pending.some(p => p.gameId === gameId && p.status === 'pending')) {
    void replayPendingForGame(gameId);
  }
}
```

> 说明：`replayPendingForGame` 的串行策略能减少同一场次的并发冲突；如果产品需要更快，可按“每场串行、跨场并行”实现。注意不要在 `epoch` 变化后继续写状态；未确认的 pending 留在持久化队列中，由下一次快照对账决定是否已提交。

### 8.4 全量重同步、轮询与重连

```ts
const RESYNC_DEBOUNCE_MS = 120;

let resyncTimer: ReturnType<typeof setTimeout> | null = null;
let resyncReasons = new Set<string>();

function scheduleFullResync(reason: string): void {
  resyncReasons.add(reason);
  if (resyncTimer) return;
  resyncTimer = setTimeout(() => {
    resyncTimer = null;
    const reasons = [...resyncReasons];
    resyncReasons = new Set();
    void fullResync(reasons.join(','));
  }, RESYNC_DEBOUNCE_MS);
}

async function fullResync(reason: string): Promise<void> {
  if (!state.active) return;
  const epoch = ++state.epoch; // 丢弃旧回调；不改 pending
  state.resyncing = true;
  notifyResyncing(true);
  try {
    const roomsRes = await rpc('/live/getMyRooms', {});
    if (epoch !== state.epoch || !state.active) return;
    if (roomsRes.code === 202) { await handleAuthLost(); return; }
    if (roomsRes.code !== 200) throw new Error(roomsRes.msg);
    const snapshots = roomsRes.data.rooms as LiveSnapshot[];

    // 1) 用新快照替换进行中房间集合；对不在列表中的旧场次，单独确认是否已结束/被踢/离场
    const previous = new Map(state.games);
    const nextGames = new Map<string, GameRuntime>();
    for (const snapshot of snapshots) {
      const cur = previous.get(snapshot.gameId);
      if (!cur || cmpDecimal(snapshot.revision, cur.revision) >= 0) {
        nextGames.set(snapshot.gameId, runtimeFromSnapshot(snapshot));
      } else {
        nextGames.set(snapshot.gameId, cur); // 快照略旧，保留当前确认态
      }
    }
    // 当前正在查看但已不在进行中列表的场次：查一次快照确认是否已结束（仍可查看历史详情）
    if (viewingGameId && !nextGames.has(viewingGameId)) {
      const r = await rpc('/live/getSnapshot', { gameId: viewingGameId });
      if (epoch !== state.epoch) return;
      if (r.code === 200 && r.data.status === 2) {
        nextGames.set(viewingGameId, runtimeFromSnapshot(r.data));
      } else if (r.code === 205) {
        // 被踢/已无权/被删除：清本地该场并通知 UI
        notifyGameGone(viewingGameId);
      }
    }
    state.games = nextGames;
    state.rooms = snapshots.map(s => s.gameId);
    // 2) 更新 selfMemberIds（活动行；历史查询可能返回 inactive，不算当前活动身份）
    state.selfMemberIds.clear();
    for (const snapshot of snapshots) {
      const self = snapshot.members.find(
        m => m.userId === state.userId && m.state === 'active' && (m.kind === 'player' || m.kind === 'onlooker'),
      );
      if (self) state.selfMemberIds.set(snapshot.gameId, self.memberId);
    }
    // 3) 对账 pending，再逐个场次重放剩余 pending
    for (const gameId of state.games.keys()) reconcilePendingForGame(gameId);
    state.lastFullSyncAt = new Date().toISOString();
    persistLive();
    notifyAllGames();
    if (epoch !== state.epoch) return;
    state.invalid = false; // 全量同步成功：清除硬失效（历史若仍无效由历史同步单独处理）
    state.lastFullSyncAt = new Date().toISOString();
    persistLive();

    // 4) 重放剩余 pending（不阻塞 UI 渲染；单场串行）
    for (const gameId of state.games.keys()) {
      if (state.pending.some(p => p.gameId === gameId)) {
        void replayPendingForGame(gameId);
      }
    }
  } catch (err) {
    if (epoch === state.epoch) {
      // 全量失败：保留 invalid 原值；稍后重试（前台/重连/网络恢复）
      scheduleFullResync('retry-after-failure');
    }
  } finally {
    if (epoch === state.epoch) {
      state.resyncing = false;
      notifyResyncing(false);
    }
  }
}

function runtimeFromSnapshot(snapshot: LiveSnapshot): GameRuntime {
  const events = new Map(snapshot.events.map(e => [e.eventId, e]));
  return {
    confirmed: snapshot,
    revision: snapshot.revision,
    scores: new Map(snapshot.members.map(m => [m.memberId, m.score])),
    events,
    eventCount: snapshot.eventCount,
    taiBanHadEvent: snapshot.taiBanHadEvent,
    isShowRevokeBtn: snapshot.isShowRevokeBtn,
    needsSnapshot: false,
  };
}
```

简化版单场刷新（响应 `live.structureChanged` 或前台轻量刷新）：

```ts
const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
const refreshInFlight = new Set<string>();

function scheduleRefreshSnapshot(gameId: string, _opts: { retry?: boolean } = {}): void {
  if (refreshTimers.has(gameId)) return;
  refreshTimers.set(gameId, setTimeout(() => {
    refreshTimers.delete(gameId);
    void refreshSnapshot(gameId);
  }, 80));
}

async function refreshSnapshot(gameId: string): Promise<void> {
  if (!state.active || refreshInFlight.has(gameId)) return;
  refreshInFlight.add(gameId);
  const epoch = state.epoch;
  try {
    const res = await rpc('/live/getSnapshot', { gameId });
    if (!isCurrent(epoch)) return;
    if (res.code === 200) {
      applySnapshot(res.data as LiveSnapshot);
    } else if (res.code === 205) {
      // 已结束/被踢/无权：从实时房间移除，刷新房间列表；若仍在进行中但无权，走被移出处理
      state.games.delete(gameId);
      state.selfMemberIds.delete(gameId);
      state.rooms = state.rooms.filter(id => id !== gameId);
      persistLive();
      scheduleFullResync('snapshot-gone');
    } else if (res.code === 202) {
      await handleAuthLost();
    }
  } catch {
    // 网络失败：保留当前态，等待前台/重连/下一次 structureChanged
  } finally {
    refreshInFlight.delete(gameId);
  }
}
```

HTTP 轮询循环（示意）：

```ts
let pollLoopRunning = false;

async function startPollLoop(): Promise<void> {
  if (pollLoopRunning || !state.active) return;
  pollLoopRunning = true;
  let backoff = 2000;
  try {
    while (state.active && state.transport === 'http') {
      try {
        const res = await rpc('/api/v1/events/poll', { cursor: state.pollCursor });
        if (!state.active) return;
        if (res.code === 200) {
          backoff = 2000;
          const { cursor, frames, reset } = res.data as { cursor: string; frames: unknown[]; reset: boolean };
          for (const frame of frames) handlePushFrame(frame);
          if (reset) {
            state.pollCursor = cursor;
            await fullResync('poll-reset');
            // 全量刷新后建议重置游标重新起步，避免依赖旧缓冲语义：
            state.pollCursor = '';
          } else {
            state.pollCursor = cursor;
          }
        } else if (res.code === 202) {
          await handleAuthLost();
          return; // 认证恢复后重新启动轮询
        } else {
          backoff = Math.min(backoff * 2, 15000);
        }
      } catch {
        backoff = Math.min(backoff * 2, 15000);
      }
      await sleep(backoff + Math.random() * 300);
    }
  } finally {
    pollLoopRunning = false;
  }
}

function onConnectionAuthenticated(): void {
  // WS/TCP authOk 或从其他通道切换到新通道；或 HTTP 重登后
  state.pollCursor = '';
  scheduleFullResync('reconnect');
  // 若处于 HTTP 模式，确保轮询启动（会在 fullResync 前/后并行；首次 cursor=''）
  if (state.transport === 'http') void startPollLoop();
}
```

> 注意：`fullResync` 内的 `epoch` 递增会让在途 `submitPending` 响应被忽略，pending 保持并在 `reconcilePendingForGame` 中按事件 `opId` 对账；这是有意的。若全量刷新期间用户点了给分，pending 仍会记录并乐观叠加，但因其响应可能属于旧 epoch，`fullResync` 之后会按事件对账/重放；实现时建议在全量刷新/`invalid` 期间禁用新的乐观操作或明确提示，以减少交错。

### 8.5 历史同步

```ts
const HISTORY_PAGE_LIMIT = 50;

async function syncHistoryLoop(reason: string): Promise<void> {
  if (!state.active || state.historySyncing) return;
  state.historySyncing = true;
  let resetRetries = 0;
  const epochAtStart = state.epoch;
  try {
    while (state.active && isCurrent(epochAtStart)) {
      const cursor = state.history.cursor || '0';
      const snapshotCursor = state.history.snapshotCursor ?? undefined;
      const body = snapshotCursor ? { cursor, snapshotCursor, limit: HISTORY_PAGE_LIMIT } : { cursor, limit: HISTORY_PAGE_LIMIT };
      const res = await rpc('/history/sync', body);
      if (!state.active) return;
      if (res.code === 202) { await handleAuthLost(); return; }
      if (res.code !== 200) throw new Error(res.msg);
      const data = res.data as HistorySyncResult;
      if (data.schemaVersion !== 2) { markHistoryInvalid('schema-version'); break; }
      if (data.resetRequired) {
        if (resetRetries >= 1) { markHistoryInvalid('reset-loop'); break; }
        resetRetries += 1;
        // 清空索引/可见性/分页快照，保留有效详情缓存；从 "0" 重建
        state.history = {
          ...state.history,
          index: {}, visibility: {}, hiddenTombstones: {},
          cursor: '0', snapshotCursor: null,
        };
        persistHistory();
        continue; // 注意：此处不递增全局 epoch，避免把用户其他在建操作打断；历史请求本身串行
      }
      resetRetries = 0;
      applyHistoryEvents(data.events);
      state.history.cursor = data.nextCursor;
      state.history.snapshotCursor = data.hasMore ? data.snapshotCursor : null;
      state.history.lastSyncAt = new Date().toISOString();
      persistHistory();
      notifyHistoryChanged();
      if (!data.hasMore) break;
    }
  } catch {
    // 失败保留已有索引与 cursor，等待前台/重连/手动重试
  } finally {
    state.historySyncing = false;
  }
}

function applyHistoryEvents(events: HistoryFeedEvent[]): void {
  const sorted = [...events].sort((a, b) => cmpDecimal(a.eventSeq, b.eventSeq));
  for (const e of sorted) {
    if (e.schemaVersion !== 2) { markHistoryInvalid('feed-schema'); return; }
    if (e.eventType === 'game_completed') {
      const p = e.payload;
      state.history.index[e.gameId] = {
        gameId: e.gameId, completionSeq: p.completionSeq, roomNo: p.roomNo, gameName: p.gameName,
        endedAt: p.endedAt, finalRevision: p.finalRevision,
        participantCount: p.participantCount, eventCount: p.eventCount,
        myFinalScore: p.myFinalScore, eventSeq: e.eventSeq,
      };
      if (state.history.hiddenTombstones[e.gameId]) state.history.visibility[e.gameId] = false;
    } else if (e.eventType === 'history_hidden') {
      state.history.visibility[e.gameId] = false;
      state.history.hiddenTombstones[e.gameId] = true;
    } else if (e.eventType === 'history_restored') {
      state.history.visibility[e.gameId] = true;
      delete state.history.hiddenTombstones[e.gameId];
      if (!state.history.index[e.gameId]) {
        void ensureHistorySummary(e.gameId, e.eventSeq);
      }
    }
  }
}

async function ensureHistorySummary(gameId: string, eventSeq: string): Promise<void> {
  if (!state.active || state.history.index[gameId]) return;
  try {
    const res = await rpc('/history/getGame', { gameId });
    if (res.code !== 200) return;
    const d = res.data as HistoryDetail;
    if (d.schemaVersion !== 2) return;
    state.history.details[gameId] = d;
    state.history.index[gameId] = {
      gameId: d.gameId, completionSeq: d.completionSeq, roomNo: d.roomNo, gameName: d.gameName,
      endedAt: d.endedAt, finalRevision: d.finalRevision,
      participantCount: d.participantCount, eventCount: d.eventCount,
      myFinalScore: sumMyParticipantScore(d),
      eventSeq,
    };
    persistHistory();
    notifyHistoryChanged();
  } catch { /* 保留 tombstone/下次重试 */ }
}

function sumMyParticipantScore(d: HistoryDetail): number {
  return d.members
    .filter(m => m.userId === state.userId && m.isParticipant)
    .reduce((sum, m) => sum + m.score, 0);
}

function markHistoryInvalid(reason: string): void {
  state.invalid = true;
  state.history.cursor = '0';
  state.history.snapshotCursor = null;
  state.history.index = {};
  state.history.visibility = {};
  state.history.hiddenTombstones = {};
  persistHistory();
  // 可提示“历史同步异常”，等待下一次前台/手动刷新
}
```

> 历史同步的 `epoch` 守卫：建议每个循环开始时捕获当时的 `epoch` 作为 `epochAtStart`；若全量刷新/切用户导致 `epoch` 变化，循环应在当前页后停止，由新流程重新发起（避免旧用户/旧代际请求写入）。上例用 `isCurrent(epochAtStart)` 简化表达；`resetRequired` 自身不递增全局 `epoch`，因为它只重建历史索引，不清实时状态；但如果该场历史正在展示，可局部刷新视图。若实现中历史分页内部也维护独立 `historyEpoch`，同样可以用它丢弃旧回调。

---

## 9. 乐观更新与重试

### 9.1 展示模型：确认态 + `pending` 叠加

- 不要直接修改确认态 `scores`/`members` 来表现乐观；把确认态（来自快照/响应/推送，按 `revision` 单调合并）与本地 `pendingOps` 分开。
- 视图 = `confirmed` + 本设备所有 pending 的叠加效果；每次确认态或 pending 变化都重算视图。这样：
  - 推送/响应到达时只更新确认态并移除对应 pending，不会出现“又加一次”；
  - 另一台设备的操作通过确认态体现，不会与本机 pending 混淆；
  - 重连/快照刷新后用服务端绝对 `scores` 整体校准，剩余 pending 再叠加，天然收敛。
- 给分的乐观叠加：对当前活动自身成员行（`selfMemberId`）`-amount`，对 `pending.receiverMemberId` `+amount`；若自身活动成员行未知或已离桌，则暂不叠加（或等快照/重放返回），不要随便找一个 `userId` 相同的旧行扣分。
- 退分的乐观叠加：用 `pending.eventId` 在确认态账本中找原 give 事件：原 `fromMemberId +amount`、原 `toMemberId -amount`（即撤销原转账）；若找不到原事件则暂不叠加并触发刷新。同一 `give` 已确认存在 refund 事件时不要再次叠加（对账会清除 pending）。
- 成员 `members[].score` 的显示：`buildView` 时用叠加后的 `Map<memberId, score>` 覆盖 `MemberDto.score`；同时 `scores` 数组/事件列表也由视图提供，避免 UI 一部分读旧 `member.score` 一部分读新 map 导致不一致。
- 确认态的 `eventCount`、`taiBanHadEvent` 保持服务端值；pending 操作尚未纳入服务端计数。若 UI 要展示“事件数/台板是否参与”，可在 pending 存在时显示确认态值并标注“有 N 笔待确认”，或另行计算乐观展示值，但不要把它写回确认态/缓存。历史、导出、统计只看确认态/服务端数据。
- 事件流水：已确认事件来自确认态账本；pending 给分/退分可以作为独立的“待确认”行展示在流水顶部/底部（可选），成功后替换为确认事件；不要在确认态账本中伪造 `eventId`/`opId` 的已确认事件。

### 9.2 给分/退分乐观更新示例

```ts
function buildView(gameId: string): LiveSnapshotView | null {
  const g = state.games.get(gameId);
  if (!g) return null;
  const scores = new Map(g.scores);
  const selfId = resolveActiveSelfMemberId(g.confirmed);
    for (const p of state.pending.filter(op => op.gameId === gameId)) {
    if (p.kind === 'give') {
      if (!selfId) continue;
      scores.set(selfId, (scores.get(selfId) ?? 0) - p.amount);
      scores.set(p.receiverMemberId, (scores.get(p.receiverMemberId) ?? 0) + p.amount);
    } else {
      const original = g.events.get(p.eventId);
      if (!original || original.kind !== 'give') continue;
      scores.set(original.fromMemberId, (scores.get(original.fromMemberId) ?? 0) + original.amount);
      scores.set(original.toMemberId, (scores.get(original.toMemberId) ?? 0) - original.amount);
    }
  }
  const members = g.confirmed.members.map(m => ({ ...m, score: scores.get(m.memberId) ?? m.score }));
  const events = [...g.events.values()].sort((a, b) => cmpDecimal(a.eventId, b.eventId));
  return {
    ...g.confirmed,
    members,
    events,
    scores: members.map(m => ({ memberId: m.memberId, score: m.score })),
    isShowRevokeBtn: g.isShowRevokeBtn,
    pendingCount: state.pending.filter(p => p.gameId === gameId).length,
  };
}

function resolveActiveSelfMemberId(snapshot: LiveSnapshot): string | null {
  const stored = state.selfMemberIds.get(snapshot.gameId);
  const byStored = stored ? snapshot.members.find(m => m.memberId === stored && m.state === 'active') : undefined;
  if (byStored) return byStored.memberId;
  const active = snapshot.members.find(
    m => m.userId === state.userId && m.state === 'active' && (m.kind === 'player' || m.kind === 'onlooker'),
  );
  return active ? active.memberId : null;
}
```

> `buildView` 中 `pending` 与 `inflight` 两种状态的未确认操作都参与叠加（业务失败会直接移除，不会留在队列中）。若只在 `pending` 状态叠加、不给 `inflight` 叠加，会在发送到确认之间出现一次“回弹”；因此统一对所有未确认 pending 叠加，直到响应确认或业务失败移除，避免闪烁和双重计数。

### 9.3 响应、超时与回滚

- 收到成功响应（`code === 200`，`duplicate` 任意）：先 `dropPending(opId)`，再 `applyScorePayload`。`dropPending` 后立即重算视图（剩余 pending 继续叠加）；响应中的绝对 `scores` 若 `revision >= 当前确认态` 则整体替换确认分数，否则保留当前更高版本确认态（仅合并事件）。这样即使响应晚于一次更新的推送到达，也不会回退分数。
- 响应 `revision` 高于确认态时，若还有本机其他 pending，其叠加效果会自动加到新的确认态上；不要重复叠加已移除的该 pending。
- 超时/断网：**不要移除 pending，也不要回滚乐观叠加**（结果未知）；保留 `opId`、按退避重试；若用户继续操作同一目标，新的操作生成新 `opId`，各 pending 独立叠加。恢复连接后按 8.3 对账：如果旧操作已提交，事件 `opId` 会出现在快照/推送里，直接清除 pending；否则以同 `opId` 重放。
- 明确业务失败：移除 pending，立即重算视图（乐观效果消失），展示 `msg`；刷新快照以校准；`205` 场次结束/被踢时同时丢弃该场全部 pending 并走结束/被踢流程。
- 回滚不要通过“减回去”的本地反向操作实现；直接移除 pending 后从确认态重算，避免并发/乱序下减错成员或减两次。
- 给分成功但退分入口 `isShowRevokeBtn`：响应带权威值，直接采用；推送后可按账本重算（见 5.1）；不要仅凭本地 pending 显示退分按钮。

### 9.4 重试与退避

- 退避：仅对“结果未知”（传输错误/超时/5xx/非 2xx 传输层）重试同一 `opId`。建议 1s → 2s → 4s → 8s → 15s（上限 15–30s，加随机抖动）；前台恢复/网络恢复/重连成功后清零退避并立即尝试一次（先对账）。
- 单飞与串行：同一场次同一时间只发一条 pending（或至少同一 `eventId` 的退分、同一按钮的连续点击要防重）；不同场次可并行；重试定时器按 `opId` 去重，避免多个定时器并发发同一 `opId`。
- 次数/过期：可设最大重试次数或 TTL（如 24 小时），超过后停止自动重试但保留提示/手动重试；若快照/对账已清除 pending 则取消定时器。不要无限快速重试制造流量。
- 暂停条件：退后台、登出、`4402`、`invalid` 且尚未全量成功（可先不重放，待快照对账后再发）、网络离线；恢复条件：前台、重新认证成功并完成全量/对账、网络恢复。`202` 时暂停队列并重登，不要继续发同一 `opId` 直到认证恢复；重登成功后按对账/重放继续。
- 重试前对账：每次重试（尤其 202/前台/重连恢复后）先检查当前确认态事件是否已有匹配 `opId`（或退款 `refundOf`），有则直接清除 pending，不再发请求；这能避免“响应丢失但已提交”的重复发送（即使发送，服务端幂等也会返回 `duplicate`，但少一次请求更好）。
- 日志/可观测：记录 `opId`（可脱敏保留后几位）、`kind`、`gameId`、`attempts`、结果码，便于排查；不要记录 token。

---

## 10. 前端迁移步骤（执行清单）

按顺序在前端仓库的独立分支执行；不要修改 `msch_backend` 仓库。建议先在测试环境核对 v5 后端（`npm run db:init`/`db:reset --yes` 后启动）再联调。

1. **建立契约常量与类型**
   - 新增/更新 `PROTOCOL_VERSION = 5`、`CACHE_FORMAT_VERSION = 2`、`HISTORY_SCHEMA_VERSION = 2`、`HISTORY_FEED_SCHEMA_VERSION = 2`。
   - 按 7.1 与 2.x 定义/更新 `UserInfo`、`MemberDto`、`ScoreEventDto`、`LiveSnapshot`、`LiveScoreResult`、推送帧、`HistoryDetail`、`HistoryFeedEvent`、`HistorySyncResult`、管理历史/用户目录类型；删除旧 `LiveRecordDto`、`HistoryDetailRecord` 及旧字段类型。
   - 更新前端仓库 `docs/backend-api.md`（由前端会话完成），说明 v5、缓存 v2、历史 schema 2、opId、memberId 等。
2. **传输与认证层**
   - 所有发出的 `auth`/`req`/`ping`/`pong` 帧使用 `protocolVersion: 5`；更新帧类型断言。
   - 收到 `close` 帧 `4402`：停止重连与发送、展示强制更新提示；`4401`：清 token 并重登；区分业务码 `res` 与连接关闭。
   - HTTP 回退仍按业务信封判断；事件轮询 `cursor` 语义与 `reset` 处理改为 v5 流程；三通道切换/`authOk` 重置轮询游标并全量刷新。
   - 登录态处理：接好 202 静默重登；注意 `/user/login` 响应 `memberId` 是旧字段名（等于 `_id`），不要当成员 id 用。
3. **用户与头像**
   - 删除 `/user/closeRecover` 调用、`province/city/isDisableRecover` 字段/页面/表单/缓存；用户对象只处理 `{_id, nickname, avatarUrl, role}`。
   - 注册改为 `{nickname, code}`；资料更新改为 `{nickname}`；头像入口只走 `/user/uploadAvatar`，用返回的 `{url}` 更新展示；旧头像清理由服务端完成。
   - 管理端（若有）：用户编辑只保留昵称；检查 `updated_at` 展示。
4. **实时/Live 层**
   - 删除 `/live/getCurrent` 调用；首页/后台改用 `/live/getMyRooms`（返回 `rooms: LiveSnapshot[]`）。
   - 更新 `startRoom`/`join`/`endGame`/`renameGame`/`shiftMaster`/`setOnlookers`/`kickMembers`/`addTaiBan`/`closeTaiBan`/`getInviteCode` 的入参与响应字段；`join` 保存 `memberId`；`endGame` 处理 `completionSeq: null`；`startRoom` 后刷新房间/快照。
   - 房间不再写死 1–3：`getRooms`（管理员）以 `rooms[].label` 为准；扫码/分享按 `roomNo` 解析，不要用 1–3 硬编码拒绝；房间摘要字段 `recordsLength→eventCount`、`members` 改 `MemberDto`。
   - 成员渲染与操作全部切到 `memberId`：`scores`/事件/踢人/旁观/退分/语音按第 3 节；`shiftMaster` 传目标 `userId`；台板/虚拟按 `kind` 处理、`userId` 为 `null` 不再特殊 ID。
   - 实现事件账本：`records→events`、give/refund 独立事件、`refundOf`、`eventCount`、`taiBanHadEvent`；退分入口按 `isShowRevokeBtn` 与账本判断。
5. **给分/退分与乐观更新**
   - 给分请求 `{gameId, receiverMemberId, score, opId}`；退分请求 `{gameId, eventId, opId}`；`opId` 必填、生成与复用按第 4 节。
   - 按第 9 节实现 confirmed + pending 叠加、`revision` 单调合并、响应/推送/对账/重试/回滚；不要直接改确认态分数。
   - 接入 `pendingOps` 持久化与重放（若现有代码没有，新增持久层；可与缓存模块合并，但结构见 7.1）。
6. **历史与缓存层**
   - 历史列表/详情/设置可见性按 schema 2 改造：`records→events`、`eventCount`、`startedAt`、`members: MemberDto[]`、`contentHash/recordCount` 移除；feed `game_completed` payload 使用 `eventCount`，`myFinalScore` 展示；`history_restored` 缺摘要时拉详情。
   - 历史同步循环按 6.2：`cursor` 初始 `"0"`、`snapshotCursor` 固定分页、`hasMore`、`resetRequired` 重建、`eventSeq` 排序/去重、按用户命名空间持久化。
   - 缓存键升级到 `msch:v2:<userId>:...`；加载校验 `formatVersion/schemaVersion/userId`；无效/旧 v1 缓存与旧 pending 丢弃；清理可识别 v1 旧键；`invalid/epoch/pendingOps` 与生命周期按第 7 节接入。
   - 指定历史缓存容量/淘汰策略（保留最近详情，列表摘要可全量），避免超出小程序存储预算。
7. **语音与辅助功能**
   - 语音调用路径不变，但 `getRoomVoices` 成员现为活动 `player` 且以 `userId` 为键；用 `MemberDto.userId`（`null` 跳过）调用 `getClip`；保持 `available:false`/`201` 的默认播报兜底。
   - 管理端（若有）：`/admin/history/list`、`/admin/history/getGame`、`/admin/history/users` 字段与统计口径按 2.5；`members` 用 `MemberDto`；用户目录 `totalNum/totalScore` 新口径；`/admin/history/list` 的 `members` 含全部成员行。
8. **清理与全局搜索**
   - 按 2.7 全局搜索 `protocolVersion: 4`、`closeRecover`、`getCurrent`、`province`、`city`、`isDisableRecover`、`recordId`、`records`、`totalScore`、`finalScore`、`contentHash`、`recordCount`、`change`、`isTaiBanHadRecord`、`recordsLength`、`canBeKickOutIds`、`kickIdArr`、`receiverId`、`isOnlooker/notOnlooker` 请求参数、固定台板 ID 等；确认剩余命中都是合理的新契约用法。
   - 删除/改写旧参考文档、旧本地缓存 key 前缀、旧测试夹具与假数据（尤其含 `records/contentHash` 的 mock）。
9. **联调与回归**
   - 在 v5 测试后端（独立 `_test` 数据库/测试环境）按第 11 节执行回归；重点覆盖旧缓存升级、断网重试、多设备并发、轮询 `reset`、`gameEnded`、成员重入/台板、退分幂等；通过后再进入发布。
10. **发布**
    - 后端先上线 v5 并重建数据库；前端构建/上传/审核/发布 v5；发布说明中告知用户需更新版本；观察首日异常与连接日志；详情与回退见第 12 节。

---

## 11. 回归测试清单

以下按前端验收视角列出；应同时在后端测试环境确认接口契约（建议使用独立 `_test` 数据库）。标记为 [ ] 的项逐项验证并记录结果。

### 协议与连接

- [ ] 所有持久连接帧带 `protocolVersion: 5`；正常 `authOk`/`req`/`res`/`ping`/`pong`/`live.*` 推送。
- [ ] 旧 v4 客户端/旧测试桩收到 `close 4402` 后断开；v5 前端收到 `4402` 时停止重连并提示更新。
- [ ] token 无效/过期：持久连接 `close 4401`、HTTP 回退 `202`；前端重登后恢复；不无限重连/不死循环。
- [ ] 公开方法只剩登录/注册；未认证调用其他方法返回 `202` 且不关闭持久连接（HTTP 200 信封）。
- [ ] WebSocket、TCP、HTTP 三通道切换；`authOk` 后轮询游标重置，旧通道在途响应不覆盖新状态。
- [ ] 事件轮询：首次 `cursor:""` 不回放历史；后续增量帧为 v5；`reset:true` 触发全量刷新后不重复/不回退；约 2 秒间隔；后台停止、前台恢复。
- [ ] HTTP 业务失败仍为 HTTP 200 信封；二进制方法 `encoding:'base64'`；12 MiB 限制下的头像上传/失败分支。
- [ ] `ping` 30s/`pong`/75s 超时逻辑不回归；重连后不重复计分/不重复历史事件。

### 用户与头像

- [ ] 用户对象不再读取 `province/city/isDisableRecover`；旧页面/表单不再提交这些字段；SDK 类型检查无残留。
- [ ] 注册 `{nickname, code}` 成功；不传 `avatarUrl`；昵称空/超长校验文案正确。
- [ ] 更新资料只传 `{nickname}`；旧头像不因更新资料被清空/覆盖；`avatarUrl` 仍正确展示。
- [ ] 头像仅通过 `/user/uploadAvatar` 更新：上传后 `{url}` 展示、旧头像清理、上传失败不丢旧头像；退出登录/切换账号不串头像。
- [ ] `/user/closeRecover` 入口/调用全部移除；未注册/登录失败流程正确（203/202）。

### 房间、成员与台板

- [ ] `/live/getCurrent` 调用全部移除；首页/后台用 `/live/getMyRooms` 恢复多个进行中房间；按 `roomNo` 排序。
- [ ] 管理员 `/live/getRooms`：使用 `rooms[].label`、`active.eventCount`、`active.members` 的 `MemberDto`；不硬编码 1–3；`memberCount` 与 `members.length` 差异处理正确（若 UI 人数）。
- [ ] 扫码/分享按 `roomNo` 加入；未开局/已结束提示正确（205 文案）；`roomNo` 不只接受 1–3；`gameId`+`roomNo` 不一致提示正确。
- [ ] 开局后默认台板成员展示为 `kind:'taiban'`、`userId:null`、`memberId` 动态；不依赖固定 ID/名称匹配；`addTaiBan`/`closeTaiBan` 正常（有分数/事件不可关闭的提示）。
- [ ] 新用户加入返回的 `memberId` 被保存；重复加入复用同一 `memberId`（不重复成员行、不重复分数）；被踢后加入返回 205 提示“已被移出”。
- [ ] 离桌重入流程：加入产生新 `memberId`，旧行分数不迁移；本地成员/分数/“我”的标识切换正确；历史/管理历史同时展示旧行与新行（按 `memberId` 为 key，不覆盖）。
- [ ] 台板/虚拟成员可被正确展示、给分/收分（按产品规则）、退分、事件账本渲染；`adminIds`/`canBeKickOutMemberIds` 分别按 `userId`/`memberId` 使用；`shiftMaster` 传目标 `userId` 成功、目标为台板/旁观/非管理员时失败提示。
- [ ] 旁观切换用 `memberId`；台板/虚拟不可切换；冲突/非法成员提示正确；`kickMembers` 用 `memberIds`，只踢可踢成员，被踢者收到 `live.kicked` 并离开，其他成员收到结构刷新。
- [ ] `getSnapshot` 权限边界：进行中非活动成员/被踢/离桌读 205；已结束历史成员可读；管理员任意；普通用户不能读未参与场次。

### 给分/退分、幂等与乐观更新

- [ ] 给分入参 `{gameId, receiverMemberId, score, opId}`，不给旧 `receiverId`；退分入参 `{gameId, eventId, opId}`，不找 `recordId`；两者 `opId` 非空且长度 ≤64。
- [ ] 重复点击同一给分（模拟超时/断线）：同 `opId` 重试返回 `duplicate:true`，前端不重复加分、不重复入账事件。
- [ ] 给分业务失败（分数越界/给自己/旁观者收分/已离桌/已结束等）显示正确 `msg`，乐观叠加回滚，刷新快照后一致。
- [ ] 退分：仅管理员可见/可调；同一 give 重复退（同/异 `opId`）不重复扣分，返回已存在 refund 事件；原 give 不消失、不改变金额；`refundOf` 关系展示正确。
- [ ] 退款后 `isShowRevokeBtn` 行为正确（仍有其他未退 give 时仍显示，全部退完隐藏）；推送后管理员按钮不闪烁错误。
- [ ] 传输超时/断网/5xx：pending 保留且不重复叠加；重连/前台后同 `opId` 重试或事件对账清除；不产生重复事件。
- [ ] 响应与推送乱序：先收到更高 `revision` 推送、后收到旧响应时不回退分数；旧 `revision` 帧不回退；`eventCount` 不一致时自动刷新快照自愈。
- [ ] 两台设备同时操作：A 给分、B 给分/退分；双方最终分数/账本一致；B 的 pending 若被 A 先执行/同一 give 已退，对账后清除不重复；重连后双方一致。
- [ ] 本地 `eventCount`、`taiBanHadEvent`、事件列表与快照一致；事件引用的缺失成员（已离桌重入旧行）按占位降级，不丢事件、不崩溃。

### 历史 v2 与缓存

- [ ] `HistoryDetail` schema 2 展示：`startedAt`、`eventCount`、`members`（全部行）、`events`（give/refund）；无 `contentHash/recordCount/records` 读取；给分旧行与重入新行都展示；退款作为独立事件/原给分已退标记正确。
- [ ] `history/sync`：从 `"0"` 首次全量/使用保存的 `cursor` 增量；`snapshotCursor` 多页分页；`hasMore` 正确；`resetRequired:true` 自动重建且不丢详情缓存/不重复索引；`nextCursor` 持久化后冷启动续传。
- [ ] `game_completed` 摘要先显示、详情懒加载；`myFinalScore` 与详情中该用户参与者行之和一致；`history_hidden` 隐藏、`history_restored` 恢复（包括无摘要时拉详情）正确；隐藏不误删其他用户/不透出。
- [ ] `setVisibility` 响应与 feed 事件一致；`changed:false` 幂等不重复发事件；隐藏/恢复后冷启动缓存状态一致。
- [ ] 管理历史（若有）：列表字段 `eventCount`/`members`（全部行）/`userScore`/`startedAt`；筛选 `userId/minScore/maxScore` 按重入行累加口径；`nextBeforeCompletionSeq` 键集分页无重复/无遗漏；`users` 的 `totalNum`（DISTINCT session）与 `totalScore`（参与者行累加）正确；管理员详情即 `HistoryDetail`；被撤销管理员立即失败。
- [ ] 历史本地自检（6.3）在缓存损坏/字段篡改时能触发重拉；旧 v1 历史缓存不会展示、旧 `contentHash` 不参与判断。

### 缓存、生命周期与账号隔离

- [ ] 升级覆盖安装后首次启动：不读取 v1 缓存/旧 pending；清空/忽略旧键；新缓存 `formatVersion=2`；不把旧数据当当前态。
- [ ] 冷启动（缓存有效/无效/无缓存/损坏）三种路径按 7.5 执行；`invalid` 状态不清除错误旧数据、不显示可点击乐观操作；成功后持久化 `invalid=false`。
- [ ] 前台恢复/后台挂起/重连/切通道/轮询 `reset`/`authOk` 各路径按 7.4 矩阵验证；旧请求结果不覆盖新状态（`epoch` 守卫）；轮询游标不把旧帧重放。
- [ ] 登录失败/202/4401 重登：保留同用户的 pending 与缓存；重登后对账/重放正确；不丢已提交操作，不重复提交。
- [ ] 显式登出：停止轮询/重试/回放；清空 pending 不重放；清 token；若删除缓存则重新登录为冷启动；服务端 `logOff` 关连接不触发自动重登循环。
- [ ] 切换账号：A 缓存/pending 不被 B 读取/重放；B 登录后为独立命名空间；A 的旧缓存清理/隔离符合策略；头像/昵称/历史/房间不串。
- [ ] 存储配额满/写入失败：不阻塞内存乐观交互、不丢 pending 导致重复；适当清理旧详情或提示用户；不因缓存异常导致无法进入登录/首页。
- [ ] `pendingOps` 在进程被杀/闪退后恢复：`inflight→pending`；快照对账优先；同 `opId` 重试；已提交的清除不重复；业务失败正确移除；24h/场次结束/被踢的过期清理。
- [ ] 收到 `4402`：停止所有请求/重试/轮询，提示更新；不再用旧缓存发起写操作；下次升级启动后正常。
- [ ] 三通道中任一通道与 HTTP 回退的业务码/超时/二进制处理符合既有约定；`smoke` 等既有测试更新到 v5 后通过。

### 语音、管理台与发布

- [ ] 语音：`/voice/getRoomVoices` 返回的成员仅为活动 `player`；用 `userId` 调 `getClip`；`available:false`/`201` 回退默认无名播报；台板/虚拟/旁观不请求语音；昵称改名后语音缓存刷新流程符合预期。
- [ ] 管理台（若前端自建管理端）：用户编辑只有昵称；`/admin/history/*` 与 `/admin/history/users` 按 v5 字段/口径；管理员角色撤销后立即失效；权限不足提示正确。
- [ ] 发布前在测试环境完整跑通：后端 v5 + 新库（`db:init`/`db:reset --yes` 后启动）→ 前端 v5 全链路；旧 v4 客户端/旧缓存场景符合预期；后端 `npm run typecheck`、`npm run build`、`npm test`、`npm run smoke` 结果已按 RELEASE 记录。

---

## 12. 发布、回退与前后端联调确认

### 12.1 发布顺序

1. 后端维护者按 [SERVER.md](../SERVER.md) 第 4、5 节与 [RELEASE.md](../RELEASE.md) 完成停机、可恢复离机备份、`db:reset:prod -- --yes`、`db:check:prod`、启动 v5 API。
2. 后端启动后立即验证 `/healthz`、连接日志无异常；确认 v5 服务可接受 v5 帧（旧 v4 会被 `4402` 拒绝，这是预期）。
3. 前端维护者发布 v5 小程序版本；建议在升级窗口内尽快完成上传/审核/发布，期间旧 v4 用户无法使用。产品/运维需提前通知用户更新。
4. 发布后观察连接日志（4402/4401/协议异常/请求错误）、历史同步与计分链路；收集首日用户反馈。

### 12.2 回退原则

- 仅回退前端到旧 v4 没有意义：v5 后端会拒绝 v4 帧；需要同时把后端回退到 v4，并恢复升级前的 v4 数据库备份（按 [SERVER.md](../SERVER.md) 第 4.3、5.3 节），这期间产生的 v5 数据会丢失。
- 若仅回退前端到旧 v4 而保留 v5 后端，旧前端将无法连接；不要在线上做这种组合。
- 本地缓存：v2 键不会被 v4 前端读取；v5 前端重新上线时应继续按 v2 缓存校验/升级策略；回退期间产生的 v1 缓存不会影响 v5。
- 回退前先确认旧 v4 升级前备份仍在离机位置且可解析（自动备份卷的旧档可能已被滚动覆盖）；具体命令由后端维护者执行，前端不直接操作生产数据库/服务器。

### 12.3 前后端联调确认点

以下为后端文档会话在编写时依据契约确认、但仍建议在前端联调时与后端最终实现核对的点（若与最终代码/README 不一致，以后端最终 `README.md` 与代码为准，并更新前端 `docs/backend-api.md`）：

1. `/user/login` 响应字段仍为 `{jwttoken, memberId}`，其中 `memberId` 等于用户 `_id`（旧字段名），不是场次成员 `MemberDto.memberId`。
2. `LiveSnapshot.members` 在进行中快照中当前只返回活动成员行（`state='active'`），已结束/历史详情返回全部成员行；`events` 可能引用不在活动成员列表中的旧成员行（3.5 的占位降级）。
3. `getRooms.active.members` 当前为活动非旁观成员（含台板/虚拟），`memberCount` 为活动真实成员（`player/onlooker`）数；请以实际返回与字段语义为准，人数展示不要只用 `members.length`。
4. `HistoryDetail.members` / `AdminHistoryItem.members` 包含全部成员行（含旁观、台板/虚拟、离桌/被踢与重入旧行）；`participantCount` 为参与者成员行数，不是去重用户数。
5. 管理历史用户目录：`totalNum` 为有该用户参与者行的已完成 session 数（`DISTINCT session`），`totalScore` 为参与者成员行分数之和；普通历史 `myFinalScore` 为同一场次内该用户参与者成员行分数之和。
6. 房间：基线为 1/2/3 号桌（大房/小房/四楼），但业务按 `desk.rooms` 查询校验，不再写死 1–3；扫码/分享/加入不应以 1–3 硬编码拒绝合法 `roomNo`，房间标签以管理员 `/live/getRooms` 返回为准，普通用户兜底展示 `X号桌`/本地默认映射时需接受未知编号。
7. `live.scores` 推送不含 `duplicate`/`isShowRevokeBtn`；给分/退分响应包含二者；推送后退分按钮按账本重算或等待下一次快照/响应校准。
8. `HistoryFeedEvent` 的 `game_completed` 摘要不含 `startedAt` 与成员/事件明细，`startedAt` 以详情为准；`history_restored` 在本地无摘要时需拉详情补建。
9. 事件轮询初始 `cursor` 为 `""`，历史同步初始 `cursor` 为 `"0"`；两者语义不同，不要混用。
10. 后端最终是否调整上述 DTO 字段/行为（以最终代码与 `README.md` 为准）；前端改造前先拉取 v5 后端契约文档与测试环境实测样例（可用测试环境接口返回 JSON 作为夹具），避免只按旧缓存/旧接口猜字段。

> 本报告与后端接口契约同步维护；若后续后端再发生契约变化，后端仓库会更新 `README.md`、`RELEASE.md` 与新的迁移报告，前端仓库应据此更新 `docs/backend-api.md` 与实现。前端仓库独立发布，后端会话不修改前端仓库代码与文档。

---

## 13. 2026-12-19 补充：仅 35338 入站与管理台重构（管理台仅局域网）

服务器公网安全组/防火墙现在只允许 TCP `35338` 入站。后端已把小程序使用的 TLS/WSS/HTTP 回退/事件轮询/静态头像全部收敛到同一个 35338 端口（`api` 按首字节把 TLS 转发给容器内 Caddy）；443 不再发布。Web 管理台独立进程只允许局域网访问：宿主机只把 `admin:3200` 发布到 `.env` 指定的局域网地址 `ADMIN_BIND_IP:ADMIN_LOCAL_PORT`，公网 35338 与 Caddy 不提供 `/admin`。前端需同步以下内容：

- 生产三通道地址统一为带 `:35338`：
  - `WS_URL = wss://anglaoworkshop.xyz:35338/ws`
  - `HTTP_BASE_URL = https://anglaoworkshop.xyz:35338`
  - `STATIC_BASE = https://anglaoworkshop.xyz:35338/static`
  - TCP 仍为 `TCP_HOST = anglaoworkshop.xyz`、`TCP_PORT = 35338`（不填端口时由代码固定端口）。
- `PUBLIC_BASE_URL` 生产默认改为 `https://anglaoworkshop.xyz:35338`，后端返回的头像等静态 URL 将带该端口；前端展示/缓存头像 URL 时不要硬编码去端口或只接受 443。
- 微信公众平台合法域名需按实际可配置能力核对（socket/request 若必须带端口则配置带 `:35338` 的地址，TCP 合法域名仍为纯域名并配合前端端口 35338）；上线前在真机确认后台是否接受带端口域名。
- 管理台是独立进程（`admin` profile），仅局域网访问 `http://<ADMIN_BIND_IP>:<ADMIN_LOCAL_PORT>/admin/`（默认端口 9443），不经过公网 Caddy/35338；公网 `https://anglaoworkshop.xyz:35338/admin/` 不提供管理台。前端小程序不需要也不应调用管理台接口，也不要在小程序中暴露管理台地址。
- 小程序业务协议、DTO、错误码本身未变（仍为 `protocolVersion: 5`）；本次是部署入口与端口收敛 + 管理台内部读取接口重构，后端 `README.md` 已列出新增只读管理接口。
