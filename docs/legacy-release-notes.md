# 服务器更新命令（历史归档）

> 本文是拆分前合并仓库 `msch` 时期的历史发布记录，保留作追溯参考。其中的 Git 提交哈希、`Score/`、`backend/` 路径和服务器目录 `/home/anglao/moshang` 均属于旧合并仓库；拆分后当前后端仓库为 `msch_backend`，部署目录与命令以 [SERVER.md](../SERVER.md) 和 [RELEASE.md](../RELEASE.md) 为准。

## 2026-12-17 语音片段直放、音色调整与台板语音

本次发布提交：
- 代码：`ced03ad`（`feat(voice): 改用 Edge TTS 片段直放并调整音色与台板播报`）
- 文档：本提交（`RELEASE.md`）

### 内容与数据影响

- 前端：删除整句 MP3 帧合并与整句缓存，固定片段和昵称片段改为直接按顺序播放；试听与给分播报共用同一队列。删除台湾话、四川话，新增普通话并设为默认音色；原四川话音色（`zh-CN-YunxiNeural`）资源更名为普通话。新增“台板”固定片段，给台板分直接播放该片段，不依赖昵称语音缓存。每种音色现有 14 个 Edge TTS 固定片段，共 56 个；前端启动时清理已停用方言的昵称缓存。
- 后端：音色表调整为普通话、东北话、陕西话、粤语 4 种；用户注册/改名时生成 4 种昵称片段。`voice/getRoomVoices`、`voice/getClip` 接口契约不变，`dialect` 传入 `taiwan` 或 `sichuan` 会返回参数错误。
- 迁移：新增 `backend/migrations/007_remove_voice_dialects.sql`，删除 `desk.user_voice_clips` 中 `dialect IN ('taiwan', 'sichuan')` 的旧记录，无表结构变更。服务器 `STATIC_DIR/voice/taiwan` 与 `STATIC_DIR/voice/sichuan` 旧文件不再被读取，可按下方命令清理。
- 前后端需**同步发布**：新前端请求 `putonghua`，旧后端会以方言参数无效拒绝，导致普通话昵称片段回退无名播报。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：按团队流程推送 main 或功能分支
git push origin main

# 服务器（Docker Compose 部署，目录按 SERVER.md）
cd /home/anglao/moshang
git status --short && git fetch origin main && git pull --ff-only origin main
cd backend
docker compose build api
docker compose run --rm --no-deps api npm run migrate:prod
docker compose up -d
docker compose exec -T api rm -rf /data/static/voice/taiwan /data/static/voice/sichuan
docker compose ps
docker compose logs --tail=100 api
curl -fsS https://anglaoworkshop.xyz:8443/healthz
```

- 更新前按 `SERVER.md` 第 5 节备份数据库；迁移失败不要启动新版本。
- `.env` 无需新增配置，继续使用 `TTS_VOICE_VERSION=edge-1`；普通话昵称片段会在用户下次进入房间时按需生成，旧方言记录由迁移删除。

### 验证步骤

```bash
cd backend
npm run typecheck && npm run build
npm test
cd ../Score
npm run check
node tools/voice/generate-fixed.mjs --check
```

- 已完成（本机）：前端 `npm run check` 通过（TypeScript、ESLint、64 项单元测试、check:project）；固定片段 `--check` 通过（56 个片段，4 种音色，均包含“台板”）；后端 `typecheck`、`build` 通过，`test/domain.test.ts`、`test/voice-tts.test.ts` 共 9 项通过。
- 未验证（本机无 PostgreSQL、无微信开发者工具/真机）：后端集成测试与冒烟（昵称按 4 种音色生成、旧方言参数拒绝、迁移 `007`）、微信开发者工具编译，以及真机普通话/东北话/陕西话/粤语试听和给台板分播报。发布前必须补齐。
- 真机重点验证：切换到普通话试听；给台板分播放“给 台板 {分数} 分”；普通成员昵称播报；升级后旧台湾话/四川话缓存不再出现。

更新日期：2026-12-17

## 2026-12-17 语音播报改造（Edge TTS 片段合并 + 昵称语音缓存）

本次发布提交：
- 代码：`6e4ed74`（`feat(voice): 改用 Edge TTS 片段合并播报并缓存昵称语音`）
- 文档：本提交（`RELEASE.md`）

### 内容与数据影响

- 前端：删除旧 17 个片段/方言的 85 个音频，改为每种方言 13 个固定片段（`给`、`收到`、`一`至`十`、`分`），由 `Score/tools/voice/generate-fixed.mjs` 调用 `https://edge-tts.dayax.net` 生成并裁剪静音、统一 24kHz/48kbps 单声道 MP3；manifest 记录音色与哈希。播报改为整句 MP3 帧合并后单文件 FIFO 播放，不再有 `priority` 插队；按 `gameId+revision` 去重。单次给分上限前后端统一改为 99。
- 后端：注册/改名时异步生成 5 种方言的昵称语音缓存，写入 `STATIC_DIR/voice/<dialect>/<userId>.mp3` 并登记 `desk.user_voice_clips`；改名先删除旧文件/记录再生成，清洗后为空则只删除。新增 `POST /api/v1/voice/getRoomVoices`（JSON）与 `POST /api/v1/voice/getClip`（二进制 mp3）。前端进入房间、成员变化、切换方言或开启语音时按需预取；片段未就绪/失败时回退无名默认句。
- 迁移：新增 `backend/migrations/006_user_voice_clips.sql`（只新增空表，无数据回填，不影响现有表）。
- 部署文件：`backend/compose.yaml` 为 api 容器补充 `TTS_*` 环境变量（生产固定 `TTS_MOCK=0`）；`backend/Dockerfile` 运行镜像安装 `ffmpeg`（用于昵称片段裁剪静音与统一编码，缺失时退回原始 Edge mp3）。
- 前后端需**同步发布**：旧前端不会请求语音接口；新前端在旧后端上首次调用 `/voice/*` 会失败并自动回退无名播报，但分数上限 99 的校验必须两端一致。

### 配置（服务器 .env）

```dotenv
TTS_ENABLED=1
TTS_MOCK=0
TTS_BASE_URL=https://edge-tts.dayax.net
TTS_VOICE_VERSION=edge-1
TTS_TIMEOUT_MS=60000
FFMPEG_PATH=ffmpeg   # 用于裁剪静音并统一编码；缺失时使用站点原始 mp3
```

- `TTS_MOCK=1` 仅限开发/测试，生产启动会拒绝。
- Edge TTS 站点为非官方服务，无 SLA；不可用时昵称片段保持不可用，播报回退默认无名句。站点没有四川话专有音色，当前 `sichuan` 使用 `zh-CN-YunxiNeural`（普通话男声）；如需真实四川话需更换服务商或在 `backend/src/tts/voices.ts` 与前端生成工具同步换音色并递增 `TTS_VOICE_VERSION`（同时更新 `Score/miniprogram/config/voice.ts` 的 `VOICE_VERSION` 并重新生成 manifest）。

### 推送与服务器更新命令（维护者手动执行）

```bash
# 本地：推送功能分支并合并到 main（按团队流程）
git push -u origin feat/voice-edge-tts

# 服务器（Docker Compose 部署，目录按 SERVER.md）
cd /home/anglao/moshang
git status --short && git fetch origin main && git pull --ff-only origin main
cd backend
# 更新 .env：补 TTS_ENABLED=1、TTS_MOCK=0、TTS_BASE_URL、TTS_VOICE_VERSION=edge-1、TTS_TIMEOUT_MS=60000、FFMPEG_PATH=ffmpeg
docker compose build api
docker compose run --rm --no-deps api npm run migrate:prod
docker compose up -d
docker compose ps
docker compose logs --tail=100 api
curl -fsS https://anglaoworkshop.xyz:8443/healthz
```

- 旧数据无需回填；新用户注册/改名后才会生成昵称语音。已有用户可在首次进入房间时触发补生成（房间清单返回 `available=false`，下一次房间刷新时自动重试）。
- 更新前按 `SERVER.md` 第 5 节备份数据库；迁移失败不要启动新版本。

### 验证步骤

```bash
cd backend
npm run typecheck && npm run build
npm test          # 需要 PostgreSQL 17（TEST_DATABASE_URL，默认 127.0.0.1:55432）
TTS_MOCK=1 npm run smoke   # 需要独立测试库与已启动 API，且 TTS_ENABLED=1/TTS_MOCK=1
cd ../Score && npm run check
```

- 已完成（本机）：前端 `npm run check` 通过（TypeScript、ESLint、69 项单元测试、check:project）；后端 `typecheck`、`build` 通过，单元测试 `test/domain.test.ts`、`test/voice-tts.test.ts` 共 9 项通过；固定片段 `--check` 通过（65 个片段，编码一致）。
- 未验证（本机无 PostgreSQL、无微信开发者工具/真机）：后端集成测试与冒烟（含新 `desk.user_voice_clips`、`/voice/*`、注册/改名钩子）、微信开发者工具编译、真机包内资源读取/合并播放/预取与断网回退。发布前必须补齐。
- 真机重点验证：语音开启后连续快速给分顺序与整句完整；进入房间/新玩家加入后昵称片段下载与“给{昵称}{分数}分 / 收到{昵称}{分数}分”播报；改名后旧片段失效；四川话音色确认；关闭语音后不发起请求；断网仍可播默认句。

更新日期：2026-12-17

本次发布提交：
- 后端：`3f27775`（`fix(backend): 空房间结束不保存历史数据`）、`469eaf1`（`feat(backend): 房间汇总返回当前在座成员`）、`4c63522`（`feat(backend): 固定房间使用大房小房四楼名称`）、`4d61c05`（`fix(backend): 统一房间成员配色为新主题色板`）、`463963f`（`feat(backend): 历史房间卡片数据与默认开启台板`）
- 前端：`2ab9c89`（`refactor(frontend): 趋势图改用普通节点绘制避免遮挡筛选弹层`）、`3589736`（`feat(frontend): 完善历史记录筛选趋势与台板图标`）、`973ff3b`（`feat(frontend): 修改房间卡片房名样式`）、`a8d5e1b`（`refactor(frontend): 精简房间管理页并统一房间成员卡片`）、`f32c0bf`（`refactor(frontend): 精简历史与统计页面并约束卡片按钮`）、`f1a06ab`（`refactor(frontend): 统一房间名称并调整历史统计与房间页顶部`）、`3a4784a`（`fix(frontend): 修复语音播报队列与本地给分触发`）、`f6d59d9`（`refactor(frontend): 删除房间管理页并改由房间页分类展示`）、`a170cf5`（`fix(frontend): 统一底部 tabBar 与页面主题配色`）、`e9bfb58`（`fix(frontend): 归一化旧成员颜色到新主题色板`）、`fc51e3b`（`feat(frontend): 完善顶栏样式、资料页与历史房间卡片`）
- 文档：`0483731`、`2033bf1`、`e6fbd73`、`b3ddccf`、`d93de28`、`f6047bd`、`bfbf56a` 及本文档提交

> 自动流程不会执行 `git push`。上一版 `1650477` 之前的历史迁移说明可用 `git show 1650477:RELEASE.md` 查看。

## 本次发布内容

### 历史记录、趋势图与台板图标（3589736、973ff3b）
- 管理员「全部历史」按用户列表点击用户后跳转到该用户的历史记录页（携带 `memberId` 与昵称）；历史记录页支持管理员查看指定用户，加载该用户全部历史并复用胜负、日期、分数筛选与总得分统计；普通用户仍使用本地历史同步数据。
- 历史记录页中的历史对局点击后进入历史房间详情（只读房间页），不再直接进入给分流水页；房间详情区分普通用户本地历史缓存与管理员历史接口，流水/走势入口按身份传递 `admin` 参数。
- 历史记录页筛选改为位于“历史对局”标题右侧的筛选按钮和底部弹层（草稿值、重置、应用筛选），筛选生效时按钮高亮；原筛选位置改为“按场次总得分”折线图，展示按场次顺序累计到当前的总得分。
- 趋势图改为普通 WXML/CSS 节点绘制，不再使用 canvas，筛选弹层可自然覆盖图表，不需要隐藏/销毁或重绘；删除折线下方绿色面积填充，仅保留折线、坐标轴网格与场次标注。
- 所有界面文案中的累计分数名称统一改为「总得分」。
- 台板图标统一改用 `images/desk.png`（台板成员头像与房间操作栏台板按钮）；原 `taiban.jpg` 删除，`desk.png` 压缩为 256×256（约 94 KB）以控制主包体积。
- 清理无引用资源与代码：删除未使用的 SVG 图标类、配置常量、辅助函数/类型与全局样式规则；`member-avatar` 恢复普通图片头像渲染。
- 房间卡片名称去掉 `room-card__name` 外层与绿色胶囊样式，直接显示房间名文本（973ff3b）。

### 空房间不保存历史（3f27775）
- 结束对局时若没有任何真实用户成员（仅有台板/虚拟成员视为空房间）且没有给分流水，不再生成历史快照、个人事件和 Outbox，直接删除该 `live_games` 记录并返回 `completionSeq: null`。
- 新增迁移 `005_drop_empty_histories.sql`：清理已有的无真实用户且无流水的历史对局（含 `history_games`/`history_members`/`history_records`/`history_visibility`/`history_feed_events`/关联 `outbox_messages`），并删除对应的已结束空 `live_games` 记录；清理时临时停用并恢复历史不可变触发器。
- 前端 `LiveEndResult.completionSeq` 允许为 `null`；空房间结束时仍标记本地对局已结束，但不再发布 `gameEnded` 事件或触发历史同步。

### 房间管理页
- 删除页面顶部「管理员」「房间管理」文案和底部「全部历史数据」入口。
- 房间卡片删除「房间管理」「分享给好友」按钮，只保留「固定二维码」和「开始房间/结束房间」按钮。
- 删除「固定计分桌」及重复的「x号桌」文案，只保留房间编号和「进行中/空闲」状态。
- 点击进行中的房间卡片整体等同于点击原「房间管理」按钮进入房间；卡片内按钮仍执行各自操作。
- 不再显示当前成员数、给分流水统计；开始时间后追加进行时间，例如 `26-12-17 00:10 开始 · 5分钟`。

### 房间 Tab 与共用成员组件
- 新增 `components/room-members` 共用组件：当前在座用户（左闭右不包含旁观者，排除已离开/被踢成员）横向排列，每个用户为头像、名字、分数组成的小区域，成员较多时支持横向滚动。
- 房间 Tab 页面的房间卡片改用同一成员组件，删除成员数量、流水数量和底部「进入房间」栏；时间显示为开始时间加进行时间。
- 点击房间 Tab 的房间卡片仍进入房间。
- 管理员房间卡片与房间 Tab 卡片的成员展示均来自后端当前进行中对局的在座成员，台板/虚拟成员按现有规则显示。

### 界面补充调整（f32c0bf）
- 房间管理卡片：按钮改为两列等宽 Grid + 按钮 `block` 撑满与最大宽度约束，修复按钮超出卡片；卡片显示固定名称「1号桌=大房、2号桌=小房、3号桌=4楼」，并保留编号和状态。
- 房间 Tab 卡片标题默认按房间显示「大房/小房/4楼」；管理员自定义桌名时继续显示自定义桌名。
- 管理员全部历史页：删除页内「管理员」「全部历史数据」标题；历史详情卡片只保留标题和摘要，删除「完成序号」与「哈希」显示。
- 其他同类页面：历史记录、给分流水、分数走势、字体设置删除页内大标题/眉题；流水页保留小号笔数工具栏，走势页保留小号流水说明。
- 历史记录页：去掉「已同步/正在同步」状态卡片（仅失败时显示错误和重试），删除对局卡片上的「可离线查看/详情按需加载」字样。
- 历史记录统计：总得分卡片不再显示胜率；赢分/输分合并放到原胜率位置；场次和赢/输/平并入总得分卡片，删除原底部统计网格。

### 房间名称、统计与页面补充（4c63522、f1a06ab）
- 固定房间名称统一为：1 号桌=大房、2 号桌=小房、3 号桌=四楼（修正原「4楼」为「四楼」）。后端默认桌名、开始/加入错误提示和 `getRooms.label` 均使用新名称；前端房间卡片、邀请页、分享文案、管理员历史筛选/列表/详情、个人历史列表标题等均不再直接显示「1/2/3号桌」，自定义桌名仍保留（旧「4楼」映射为「四楼」）。
- 历史记录统计卡：总得分与场次的数字均使用 76rpx 主数字样式；赢分/输分和赢/输/平数字均使用 64rpx（原 32rpx 的一倍）并保持同样式；保留总得分与赢输分、场次与赢输平的相对位置。
- 房间 Tab（首页）删除顶部「房间」标题和播报开关按钮（语音播报功能异常）；房间页内语音设置入口保留。
- 已验证：前端 `npm run check` 通过（TypeScript、ESLint、38 项测试、`check:project` 13 页面/22 WXML/9 类组件）；后端 `typecheck`、`build`、真实 PG17 测试 28/28 通过。

### 语音播报修复（3a4784a）
- 音频队列改为逐片段创建并在结束/错误/停止后释放上下文；同步 `play()` 抛错或异步 `onError` 会继续下一段，不再卡死队列；停止后旧上下文迟到回调不再打断新播放；音频混音选项在创建上下文前设置。
- 本地 HTTP 给分结果现在也会触发一次语音播报，WebSocket 帧到达时按 revision 去重，不再依赖实时帧才能听到自己的给分；加回同一 revision 的重复结果不重复播报；旧/缓冲的重复分数不会误播。
- 在房间语音弹窗开启播报时立即试听当前方言，提供反馈并激活音频上下文。
- 前端 `npm run check` 通过：TypeScript、ESLint、44 项单元测试、`check:project`（13 页面/22 WXML/9 类自定义组件）；新增音频队列故障与本地播报测试。

### 房间管理功能下线（f6d59d9）
- 删除 `pages/admin/index` 房间管理页面及其全部房间卡片/分享/开始结束代码；`app.json` 移除页面注册，我的页面移除「房间管理」入口。
- 管理员在房间 Tab 首页直接看到全部固定房间，按「进行中」和「空闲」分类展示：进行中房间显示开始时间、进行时间和当前在座成员并点击进入；空闲房间点击进入对应房间详情页。
- 房间详情页新增空闲房间模式：管理员通过「桌设置」→「开始房间」开始；进行中房间仍通过「桌设置」→「结束房间」结束。开始后可继续在房间详情页管理台板、成员、邀请和语音。
- 空闲房间详情页提供「邀请」二维码入口；如果进入后发现房间已被其他管理员开始，会自动加载进行中对局。
- 普通用户首页保持原有当前房间逻辑；后端接口复用 `live/getRooms`、`live/startRoom`、`live/endGame`，无后端、数据库或迁移变更。
- 前端 `npm run check` 通过：TypeScript、ESLint、44 项测试、`check:project`（12 页面/21 WXML/9 类自定义组件）。

### 主题配色与 tabBar 统一（4d61c05、a170cf5、e9bfb58）
- 当前工作区中的新主题视觉已提交：页面背景 `#F4F6F5`、主色 `#176B5B`、卡片白色、边框 `#E5EBE7`、文字 `#17231F / #65736D / #929E98`，以及扁平卡片、圆角、头像 18% 圆角、按钮和弹层样式；`styles/redesign.wxss` 已由 `app.wxss` 引入，基础 tokens 同步为新色板。
- 底部 tabBar：背景保持白色；未选中文字/图标 `#84918A`，选中文字/图标 `#176B5B`；四个 tabBar 图标 PNG 已按新色板重新着色（保留透明度和抗锯齿）。
- 前端清理剩余旧色：成员头像兜底色、板子/默认成员色、房间流水成员色、管理员历史成员色、走势图曲线色板及坐标轴色改为新主题色；新增 `themedColor` 将旧主题成员色在展示层映射到新色板，历史详情仍按原始内容做哈希校验。
- 后端 `colorFor` 色板及台板默认色同步为新色板；已有 `live_members.color` 不会被数据库迁移改写，前端展示时自动归一化；历史快照内容与哈希不变。
- 同时纳入此前工作区中的主题/页面精简调整：管理员房间 Tab 移除「扫码加入其他房间」按钮、我的页删除页内标题与说明等。
- 已验证：前端 `npm run check` 通过（45 项测试、12 页面/21 WXML/9 类组件）；后端真实 PG17 测试 28/28 通过。当前工作区已无未提交改动。

### 顶栏、字体、资料与历史房间（fc51e3b、463963f）
- 顶栏改为自定义组件：启用 `navigationStyle: "custom"`，统一处理状态栏、胶囊区与返回按钮；各页面恢复原页面标题，房间详情显示房间名；顶栏跟随全局字体设置，默认楷体，字号分别为小/标准/大 `36/40/44rpx`。顶栏文字与全小程序使用同一字重配置（标准 400 / 加粗 700），标题、按钮、徽章、成员分数、统计数字、输入框与走势图坐标不再各自例外加粗；编辑资料页头像改为与其他头像一致的 18% 倒角方形。
- 「注销账号」移到编辑资料页并补齐确认弹窗、勾选与注销逻辑；删除未使用的剪贴板封装 `wx.setClipboardData`，避免申请 Clipboard 隐私接口；全部 WXML 开头补充用途注释。
- 房间卡片改为全局 `.room-card` 共享样式：绿色房间名框不再显示 `1/2/3` 数字，直接显示房间名，名称字号与「进行中/空闲/已结束」标签一致。
- 管理员全部历史页删除页内「历史详情」子页面；房间卡片复用同一套 `.room-card` 样式，保留单个绿色房名、去掉重复房名、参与人数/流水/序号等附注，显示开始时间、持续时间、成员头像/名字/分数及「已结束」标签。
- 点击历史卡片直接进入同一房间详情页的历史只读模式，加载管理员历史详情并显示「已结束」标签、时间与成员分数；历史房间的流水/走势支持管理员历史模式读取详情。后端 `/api/v1/admin/history/list` 新增 `startedAt` 与非旁观成员 `members`（含最终分数），`/api/v1/admin/history/getGame` 新增 `startedAt`；旧历史无 `live_games` 时开始时间回退到最早成员加入时间。
- 所有房间开始即默认写入台板成员（台板默认开启）；新增迁移 `004_default_taiban.sql`，为升级前已进行中且尚无台板成员的场次补齐台板并递增 revision；新增测试覆盖默认台板与历史房间卡片字段。

### 接口与数据影响
- `3589736` 为纯前端更新，不新增接口、数据库迁移或后端依赖；`973ff3b` 为纯样式调整。
- `POST /api/v1/live/endGame` 对空房间返回 `completionSeq: null`（保留 `revision`/`endedAt`，`alreadyEnded: false`），对局记录随后删除；有真实用户成员且无流水或流水正常的对局行为不变。
- 新增迁移 `005_drop_empty_histories.sql`：无表结构变更，仅清理空历史与已结束空房间；`history_stream_state` 序号不回收，保留历史的内容与哈希不变。
- `POST /api/v1/live/getRooms` 的每个 `active` 新增 `members` 数组，字段为 `userId/name/avatarUrl/color/totalScore/isTaiBan/isVirtual`；仅返回 `left_at IS NULL` 且非旁观的成员，台板优先、按加入时间排序。原有 `memberCount/recordsLength/revision` 等字段保留。
- `POST /api/v1/admin/history/list` 每项新增 `startedAt` 与 `members`（`userId/name/avatarUrl/color/finalScore/isTaiBan/isVirtual/isOnlooker`）；`/api/v1/admin/history/getGame` 新增 `startedAt`；历史快照哈希与内容不变。
- 本版新增迁移 `backend/migrations/004_default_taiban.sql`：为进行中且缺台板成员的场次插入台板成员并递增 revision；不修改表结构，不改写历史快照。新开房间由 `live/startRoom` 事务直接写入台板成员；旧历史与旧台板数据不迁移。
- 本次没有修改 `compose.yaml`、`.env`、Caddy 配置或 npm 依赖，不需要重载 Caddy；需要重建 `api` 镜像并执行迁移 `004`。
- **前后端同步发布**：先构建 `api` 并执行 `migrate:prod`，再启动服务并发布新版小程序。旧版小程序忽略新增字段、可继续使用；新版小程序依赖后端返回历史成员/开始时间、在座成员及新房间名称。后端新成员/台板颜色在重新加入房间时生效，前端对旧存储颜色做展示归一化。

### 工作区说明
- 之前工作区中的主题视觉与历史/顶栏/资料调整已分别纳入 `a170cf5`、`e9bfb58`、`fc51e3b`、`463963f`；当前 `Score/package.json` 与 `Score/project.config.json` 的本地描述/压缩选项修改未纳入本次发布提交（不影响本版功能）。
- 服务器原有未提交的 `backend/.dockerignore` 与 `backend/Dockerfile.caddy` 修改保持不变，不要覆盖或还原。

## 1. 手动推送（开发机）

```powershell
cd D:\DATA\deepseek_harness\wechat
git status --short
git log --oneline -5
git push origin main
```

## 2. 更新服务器

```bash
ssh <用户>@<服务器IP>
cd /home/anglao/moshang
git status --short
git fetch origin main
git log --oneline HEAD..origin/main
git pull --ff-only origin main

cd backend
docker compose build api
docker compose run --rm --no-deps api npm run migrate:prod
docker compose up -d
docker compose ps
docker compose logs --tail=100 api
curl -fsS https://anglaoworkshop.xyz:8443/healthz
```

- 本版包含迁移 `004_default_taiban.sql` 与 `005_drop_empty_histories.sql`，必须在 `docker compose build api` 之后、`docker compose up -d` 之前执行 `migrate:prod`；004 只为进行中房间补齐台板成员并递增 revision，005 仅清理空历史和已结束空房间，均无表结构变更，不需要数据导入/校验脚本。如果服务器尚未部署上一版，请先按 `git show 1650477:RELEASE.md` 的步骤完成 `003` 迁移与数据导入，再执行 004、005。执行 005 前先备份数据库，被清理的历史不可恢复。
- `git status --short` 出现除原有 `backend/.dockerignore`、`backend/Dockerfile.caddy` 之外的已跟踪文件修改，或 `git pull --ff-only` 失败时先停下检查，不要强制覆盖。
- 本版无 Caddy 配置变化，不需要 `caddy reload`。

## 3. 发布并验证新版小程序

后端 `api` 更新并确认健康后，在微信开发者工具重新编译、上传发布新版小程序。发布后验证：

1. **入口下线**：我的页面不再有「房间管理」入口；`pages/admin/index` 已删除，房间管理页不再可访问。
2. **管理员房间 Tab**：管理员在「房间」页直接看到全部固定房间，按「进行中 / 空闲」分组；进行中卡片显示开始时间、进行时间和当前在座成员，空闲卡片显示房间名称；普通用户仍只看到当前进行中房间。
3. **空闲房间开始**：点击空闲房间卡片进入房间详情，空闲状态显示「桌设置」「邀请」；在「桌设置」中选择「开始房间」并确认，房间变为进行中并可继续邀请、加入和管理。
4. **进行中房间结束**：点击进行中房间卡片进入房间详情，在「桌设置」中选择「结束房间」并确认；结束后回到首页，该房间从「进行中」移到「空闲」。
5. **成员与热区**：进行中房间卡片显示当前在座成员（横向滑动、头像/名字/分数），旁观者、已离开或被踢成员不显示；整卡点击进入房间正常，成员数据刷新后更新。
6. **其他流程**：扫码加入、固定二维码邀请、管理员历史、历史记录、语音播报和房间内给分/退分/踢人/台板操作仍正常。
7. **主题与 tabBar**：底部 tabBar 为白色背景，未选中图标/文字灰绿色 `#84918A`，选中图标/文字绿色 `#176B5B`；页面背景、卡片、按钮、头像圆角、图表曲线与旧成员颜色均与新主题协调，无残留旧蓝色主题元素。
8. **自定义顶栏**：各页面顶栏仍显示各自标题（房间详情显示房间名），标题为楷体且字号比原生顶栏大一级；标准/加粗设置对顶栏与页面所有文字一致生效；返回按钮、状态栏和胶囊区不遮挡。
9. **编辑资料与隐私**：编辑资料页注销账号弹窗可正常勾选并注销；头像为 18% 倒角方形；工程不再有 Clipboard 调用。
10. **历史房间卡片与详情**：全部历史卡片显示单个绿色房名、已结束标签、开始时间/持续时间及成员头像名字分数；点击后直接进入房间详情只读页（带已结束标签），流水/走势可正常打开。
11. **台板默认开启**：新开始任一房间后成员列表立即出现台板且台板按钮为开启状态；升级前进行中的房间执行迁移 004 后也出现台板。
12. **空房间清理**：开始一个无人加入的房间后直接结束，接口返回 `completionSeq: null`，房间回到空闲，管理员历史与个人历史均不出现该场；执行迁移 005 后，原有仅含台板或无成员且无流水的历史记录不再显示。
13. **历史记录与趋势图**：管理员“全部历史”按用户点击用户可进入该用户历史记录页；历史对局点击进入历史房间详情；筛选按钮位于“历史对局”右侧，打开筛选弹层时趋势图不会遮挡弹层，关闭后趋势图重新显示且无绿色面积背景；页面统一显示「总得分」。
14. **台板图标**：台板成员头像与房间操作栏“台板”按钮均显示 `images/desk.png`，不再引用 `taiban.jpg`。

## 4. 回退参考

- 本版无表结构变更；回退代码时可保留已执行的 `004_default_taiban.sql`（其仅补进行中场次的台板成员并递增 revision，对旧版无破坏）；`005_drop_empty_histories.sql` 会永久删除空历史，回退代码不会恢复已清理数据，需从备份恢复：
  - 后端回退 `469eaf1`、`4c63522`、`4d61c05`、`463963f`（历史列表/详情新增字段、房间名称、成员配色与默认台板，回退或保留均不破坏旧客户端）。
  - 前端回退 `2ab9c89`、`3589736`、`973ff3b`、`a8d5e1b`、`f32c0bf`、`f1a06ab`、`3a4784a`、`f6d59d9`、`a170cf5`、`e9bfb58`、`fc51e3b`，并重新上传上一版小程序。
- 如果只回退前端或只回退后端：旧前端可与任一端后端工作；新前端必须搭配含 `469eaf1` 的后端（房间成员汇总）、`4c63522`（大房/小房/四楼名称）和 `463963f`（历史成员/开始时间接口），不能只回退后端到旧版。
- 不要 force push、`git reset --hard` 或删除数据库卷。

## 5. 已验证与未验证

已在本机验证：
- 后端 `npm run typecheck`、`npm run build` 通过；`live/endGame` 空房间分支、`LiveEndResult.completionSeq` 可空类型与新增迁移/测试代码通过类型构建。
- 前端 `npm run check` 通过：TypeScript、ESLint、49 项单元测试、`check:project`（12 页面/22 WXML/10 类自定义组件）；新增管理员用户历史筛选/统计、累计总得分序列与趋势图模型测试。
- 历史版本在真实 PostgreSQL 17.6 上 `npm test` 28/28 通过（当时尚未包含 004、005 迁移与空房间逻辑）。

未验证：
- 本次后端真实 PostgreSQL 17 集成测试与 smoke 未执行：本机测试库 `127.0.0.1:55432` 当前未启动，`npm test` 因 `ECONNREFUSED` 失败；新增的空房间结束用例、`005` 清理迁移用例和 `scripts/smoke.ts` 需在可用测试库/预发环境重跑 `npm test` 与 `npm run smoke`。
- 微信开发者工具编译上传、真机自定义顶栏、字体/头像样式、历史卡片布局、点击热区及与真实后端联调；发布前必须人工检查。
- 服务器 Docker Compose 构建、迁移与部署仍由维护者执行。
