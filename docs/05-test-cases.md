# 05 测试用例设计文档 — dsh-mobile-remote

> 版本：v3.2.0（用量与额度见 F-24~F-32，对话时间线见 F-33~F-35；v3.1.1 用例见 F-23） · 配套：03-api.md、04-security.md
> 环境：Windows + DSH Desktop（desktop profile，内核 0.1.1-rc.2；web profile 亦适用） + Android（DSH Remote App）
> 前置：插件已安装并启用（LAN 桥监听 0.0.0.0:3080）；访问口令为安装时生成的随机串（下文 `<TOKEN>`）。
## 1. 测试范围与环境
- 功能：认证、发消息、事件回流、历史、会话、通知、新建会话、目录、默认配置、二维码。
- 安全：口令校验、Host 校验、loopback 限制。
- 兼容：Android 深色/浅色主题。
- 自动化：`tools/e2e-check.mjs`（Node ≥ 20，`DSH_MOBILE_TOKEN` 环境变量）覆盖核心 API 链路。
## 2. 功能测试用例

### F-01 认证：未携带凭证访问 API

| 项目 | 内容 |
|---|---|
| 步骤 | 不带凭证请求 `GET /m/api/bootstrap` |
| 预期 | 401 `{"error":"auth-required"}` |

### F-02 认证：错误口令
| 项目 | 内容 |
|---|---|
| 步骤 | 携带错误 token 请求 `GET /m/api/bootstrap` |
| 预期 | 401 `{"error":"auth-required"}` |

### F-03 认证：正确口令
| 项目 | 内容 |
|---|---|
| 步骤 | 携带正确 token（`X-Mobile-Token` 头）请求 `GET /m/api/bootstrap` |
| 预期 | 200 `{"ok":true}` |

### F-04 bootstrap 状态
| 项目 | 内容 |
|---|---|
| 步骤 | 带 token 请求 `/m/api/bootstrap` |
| 预期 | 200；`auth.enabled=true`；`server.urls` 含局域网 IPv4 与 127.0.0.1；`agents` 含运行中会话；`sessions` 非空 |

### F-05 发消息（端到端，自动化覆盖）

| 项目 | 内容 |
|---|---|
| 步骤 | 连 SSE（带 token）→ `POST /m/api/send {sessionId, text}` |
| 预期 | send 200 `{ok, agentId, messageId}`；SSE 收到 `session/event` 帧（user/message → assistant/message） |
| 实测 | ✅ 端到端通过（App 发送 → 会话收到 → 回复回流） |

### F-06 发消息：空文本
| 项目 | 内容 |
|---|---|
| 步骤 | `POST /m/api/send {text:""}` |
| 预期 | 400 `{"error":"empty-text"}` |

### F-07 发消息：无运行中 agent

| 项目 | 内容 |
|---|---|
| 前置 | 电脑端无任何会话 |
| 步骤 | `POST /m/api/send`（不带 sessionId） |
| 预期 | 503 `{"error":"no-live-agent"}` |

### F-08 历史加载

| 项目 | 内容 |
|---|---|
| 步骤 | `GET /m/api/history?sessionId=<id>&after=0&limit=200` |
| 预期 | 200；事件按 seq 升序，摘要格式与 SSE 一致 |

### F-09 新建会话

| 项目 | 内容 |
|---|---|
| 步骤 | `POST /m/api/sessions {preset, cwd}` |
| 预期 | 200 `{sessionId}`；PC 端会话列表出现；cwd 在工作区子目录时自动归属该工作区 |

### F-10 通知与已读
| 项目 | 内容 |
|---|---|
| 步骤 | 任务完成 → `GET /m/api/notifications` → `POST /m/api/notifications/read` |
| 预期 | 通知出现且同会话同类型聚合为一条；标记已读后 unread 归零 |

### F-11 默认配置修改

| 项目 | 内容 |
|---|---|
| 步骤 | `POST /m/api/defaults {agentPreset:"code"}` |
| 预期 | 200；`GET /m/api/catalog` 的 defaults.agentPreset 变更为 code |

### F-12 二维码端点
| 项目 | 内容 |
|---|---|
| 步骤 | `GET /m/qr.png?text=<url>` |
| 预期 | 返回 `image/png` |

### F-13 桌面二维码数据（qr-config）
| 项目 | 内容 |
|---|---|
| 步骤 | loopback 请求 `GET /m/api/qr-config` |
| 预期 | 200 `{urls, token, path}`；非 loopback → 403 |

### F-14 目录浏览

| 项目 | 内容 |
|---|---|
| 步骤 | `GET /m/api/directories?path=` → 盘符；`path=F:\` → 子目录；`POST /m/api/directories {path,name}` |
| 预期 | 盘符/子目录列表正确；新建文件夹成功 |

### F-15 问询弹窗（端到端，v2.3）

| 项目 | 内容 |
|---|---|
| 前置 | 桌面端已重启（加载弹窗桥）；App 诊断 `respondBridge`/`frameBridge` ✅；PC 与手机同时打开同一会话 |
| 步骤 | 发指令触发 `ask_user_question`（带选项）→ 观察两端弹窗 → 手机选选项提交 |
| 预期 | ① 两端同时弹卡片；② 提交后 agent 收到答案（PC 端可见答案生效）、两端卡片同步消失 |
| 变体 A | 手机输入自定义答案提交（单选语义：选项与自定义二选一） |
| 变体 B | 手机点 ✕ → 卡片即时消失，agent 收到取消（`ASK_CANCELLED`） |
| 变体 C | PC 端先答 → 手机卡片同步消失；手机后答提示"可能电脑端已先回答" |
| 变体 D | 断网期间产生问询 → App 重连后补发弹窗（pendingFrames 回放） |

### F-16 权限审批弹窗（端到端，v2.3）

| 项目 | 内容 |
|---|---|
| 前置 | 会话权限预设 Workspace Write、审批策略「询问」 |
| 步骤 | 指令触发工作区外写文件 → 两端弹「权限请求」→ 手机点「允许一次」 |
| 预期 | ① 两端同时弹；② 允许后操作继续（文件写入成功）、卡片消失 |
| 变体 A | 点「拒绝」→ 操作被拒（agent 收到拒绝结果）、卡片消失 |
| 变体 B | 策略「从不询问」→ 不弹窗（内核直接按预设处理），无报错 |

### F-17 通知删除

| 项目 | 内容 |
|---|---|
| 步骤 | 通知页长按单删 / 垃圾桶批量多选 / 清空全部；随后让 agent 再完成一轮任务 |
| 预期 | ① 删除后列表与角标即时刷新（SSE `notifications/changed`）；② 新事件仍正常产生新通知（删除≠静音）；③ PC 端通知中心不受影响 |

### F-18 登录限流（v2.6，端到端）

| 项目 | 内容 |
|---|---|
| 前置 | `authToken` 已启用 |
| 步骤 | 连续错误口令请求 `/m/api/bootstrap`（错误 token） |
| 预期 | 阈值（10 次/60s）内 401；超限后 `429 { "error": "rate-limited" }` + `Retry-After` 头；窗口过后自动恢复；正确口令成功后计数重置 |
| 变体 A | `authToken` 未启用（留空）时只允许回环来源 |
| 说明 | `tools/e2e-check.mjs` 末尾已含自动化断言（封锁后本机 IP 60s 内 429，故段位置于脚本最后） |

### F-19 链接 scheme 白名单（v2.6，App 单元测试）

| 项目 | 内容 |
|---|---|
| 步骤 | `flutter test test/md_link_test.dart` |
| 预期 | http/https 放行；`file:`/`intent:`/`tel:`/`javascript:`/`data:` 与解析失败/空串一律返回 null（渲染为纯文本不可点击） |

### F-20 思维链字段（reasoning，v3.1.0 候选，端到端）

| 项目 | 内容 |
|---|---|
| 前置 | 插件与 App 均为 v3.1.0 代码（assistant/message 摘要含 `reasoning`；App 渲染折叠块） |
| 步骤 | 连 SSE → 让 agent 回复一条带思考过程的消息（任何任务即可）→ 观察 assistant/message 摘要与 App 渲染 |
| 预期 | ① 摘要 `reasoning` = 全部 reasoning 类型 content 块文本拼接，≤20000 字符（超长截断并附「已截断」）；② 无 reasoning 块时**不发送**该字段；③ 流式与历史摘要均携带；④ App 在消息上方渲染可折叠「思维链」块（图标+字数+箭头），默认状态跟随设置「思维链默认展开」，单条消息独立切换，手动状态按消息持久化 |
| 变体 A | 思维链 >20000 字符：截断显示，无乱码/异常 |
| 变体 B | 旧版 App（≤v3.0.0）接收带 reasoning 摘要：忽略字段，按无折叠块的历史样式显示 |
| 实测 | ✅ 端到端通过（真机：折叠块渲染/切换/持久化；logcat 无异常） |

### F-21 会话标题字段（title，v3.1.0 候选，端到端）

| 项目 | 内容 |
|---|---|
| 步骤 | 带 token 请求 `/m/api/bootstrap` → 检查 agents/sessions 条目；App 回桌面点桌面宠物看「运行中的会话」面板 |
| 预期 | ① agents/sessions 条目含 `title`（`sessionTitleOf ?? shortSessionId` 兜底）；② 桌面宠物面板显示会话标题（超宽省略号截断），而非 session id 短码；③ 旧版插件（无 title）时 App 回退显示 id 短码 |
| 实测 | ✅ 端到端通过（真机：面板显示会话标题） |

### F-22 思维链折叠状态持久化（v3.1.0 候选，App 真机）

| 项目 | 内容 |
|---|---|
| 步骤 | 设置「思维链默认展开」任意态 → 手动折叠某条消息的思维链块 → ① 列表滚动离开再滚回 ② 退出会话重新进入 ③ 杀进程重启 |
| 预期 | 手动折叠/展开状态保持（按会话+消息 key 持久化在 `dsh_mr_reasoning_overrides`，每会话软上限 100 条）；未手动切换的消息跟随设置默认值 |
| 实测 | ✅ 真机全部通过（滚动/重进/重启） |

### F-23 WSL/类 Unix 路径选择（v3.1.1，issue #5，单测）

| 项目 | 内容 |
|---|---|
| 前置 | 插件 v3.1.1 + App v3.1.1+，服务端运行在 WSL/Linux |
| 步骤 | App 新建会话 → 工作目录 → 根视图 → 进入 `/home` 逐级进入真实目录 → 「选这里」→ 创建会话 |
| 预期 | ① 根视图（POSIX）显示「根目录」、根项 `/`；进入 `home` 后路径为 `/home`（**回归：旧版拼成 `/\home` 并报「读取失败」**）；② 目录可逐级浏览、可新建文件夹；③ 新建会话 cwd 为所选真实路径；④ 「已注册工作区」显示服务端原始路径（非 `\home\user` 归一形态），点选直接可用 |
| 变体 A | Windows 服务端回归：根视图盘符、`C:\` 逐级浏览、新建文件夹、cwd 与 v3.1.0 行为一致 |
| 变体 B | 旧版 App（≤v3.0.0）+ 新版插件：浏览路径为 `/\home` 形态，服务端归一化后仍可正常进入/选择（`//home` 在 POSIX 与 `/home` 等价） |
| 单测 | `flutter test test/dirpicker_logic_test.dart`（joinDirPath/dirSepOf）；`node tools/wsl-path-check.mjs`（normalizeServerPath，8/8） |

### F-24 用量与额度投影：DeepSeek（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 前置 | 电脑端配置 `DEEPSEEK_API_KEY`，插件已重启 |
| 步骤 | 带 token 请求 `GET /m/api/account-usage`，打开 App 设置 → 账户 → 用量与额度 |
| 预期 | 200；`sources` 含 `deepseek` 的 CNY 金额；App 卡片显示金额；key 不出现在响应、日志或页面 |

### F-25 Codex Connect 当前活动账户（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 前置 | 安装并登录 `dsh-codex-connect`，保存至少一个 Codex 账户 |
| 步骤 | 请求 `/m/api/account-usage`，切换 dsh-codex-connect 活动账户后再次刷新 |
| 预期 | `sources` 含 `codex`；仅显示当前活动账户的 displayName/maskedEmail 与有效主/附加配额窗口、Credits/个人上限（若接口返回）；不返回 OAuth token；活动账户切换后下一次刷新跟随新账户 |

### F-26 OpenCode Go 套餐窗口（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 前置 | DSH 凭据配置 `OPENCODE_GO_API_KEY`，且账号有 OpenCode Go 套餐 |
| 步骤 | 请求 `/m/api/account-usage`，检查 App 详情卡片 |
| 预期 | `sources` 含 `opencode-go`；rolling/weekly/monthly 的原始已用百分比转换为剩余百分比；`rate-limited` 窗口保留为 0% 并标记限流；percent=0 的占位重置时间不显示；其它有效重置时间按手机本地时间显示 |

### F-27 部分来源失败与空状态（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 步骤 | 让一个已配置来源返回 401/网络失败，另一个来源保持可用；再分别测试所有来源均未配置 |
| 预期 | 成功来源仍显示；失败来源从 `sources` 隐藏且 `failedCount` 增加，App 显示汇总提示；全部未配置时 `sources=[]`，App 保留入口并显示电脑端配置引导 |

### F-28 缓存、并发与手动刷新（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 步骤 | 快速连续进入设置和详情页；点击详情页顶部刷新；观察服务端上游请求与 App 显示 |
| 预期 | 普通进入请求复用 60 秒成功快照且并发请求共享一轮上游查询；手动刷新请求 `?refresh=1` 并发查询全部来源；不产生本地持久化额度文件，不周期轮询上游 |

### F-29 桌面宠物面板三来源区块（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 前置 | 插件 v3.2+（含 `/account-usage`）、App 开启桌面宠物，DeepSeek / Codex / OpenCode Go 至少各一个来源可用 |
| 步骤 | 展开桌面宠物面板，等待用量与额度区块渲染 |
| 预期 | 出现「用量与额度」区块（含「详情 ▸」）；每来源一行：DeepSeek 出金额文字（CNY ¥），Codex / OpenCode Go 配额行每个进度条上方居中显示窗口短标签（Codex：5h / 每周；OpenCode Go：5h / 每周 / 每月），条只出细条与颜色、不出百分比数字；主 bucket 窗口按 5h → 周 → 月排列；金额行在低余额时变红；点击区块或「详情 ▸」打开 App 用量页；底部「去充值」保留 |

### F-30 桌面宠物展开时按需获取与节流（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 步骤 | 反复快速展开/收起桌面宠物面板；观察服务端 account-usage 调用次数 |
| 预期 | 每次展开最多触发一次查询；2 分钟节流窗内重复展开复用在途/缓存结果，不反复打上游；首次展开区块先显示「查询中…」再异步就地更新；App 被杀后展开面板仍能拉到数据 |

### F-31 桌面宠物面板降级与陈值（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 前置 | 场景 A：旧插件（无 `/account-usage`，404）；场景 B：全部来源未配置；场景 C：单次拉取失败 |
| 步骤 | 展开面板，分别观察 A / B / C |
| 预期 | A/B/C 下区块整体不出现、不显示任何报错，原有单行余额原位显示且点击仍=去充值（A 不退化现有功能）；C 曾成功过 → 区块保留旧值并以小灰字标注相对时间（超过 10 分钟才标注）；C 从未成功过 → 退回单行余额；不产生本地持久化额度文件 |

### F-32 桌面宠物面板隐私边界（#18 用量与额度）

| 项目 | 内容 |
|---|---|
| 步骤 | 展开面板，检查区块、宠物与操作说明弹窗 |
| 预期 | 区块不显示 Codex 账户身份（displayName/maskedEmail）；宠物自身不常驻金额；配额窗口与来源永不相加、不换算；附加 Codex bucket（服务端命名「名称 · 5h」）不出现在面板；设置 → 桌面宠物操作说明的面板内容已包含「用量与额度」 |

### F-33 对话时间线能力与历史/实时一致（PR #24 时间线）

| 项目 | 内容 |
|---|---|
| 前置 | 插件返回 `capabilities.eventTimeline`；准备 user、assistant、tool/call、tool/result、unknown Visible event 与长参数/结果 |
| 步骤 | App 连接 SSE → 记录实时事件；断线后请求 `/history`；展开工具卡与未知事件详情 |
| 预期 | 事件顺序和 durable seq 一致；工具按 callId 合并且显示完整生命周期；长详情按需加载；未知事件通用卡可展开；历史分页 `hasMore` 可补齐所有缺口 |
| 变体 A | 旧插件无 capability / 无详情端点 |
| 预期 | 保留旧摘要与聊天；详情显示“不可用”，不伪造数据 |
| 变体 B | 手机离线后展开详情 |
| 预期 | 已缓存摘要保留；详情显示不可用并可在恢复连接后重试 |
| 单测 | `node tools/timeline-contract-check.mjs`（未知/内部事件过滤、详情指针、fail-closed allow-list、llm-request 不外泄、`/event-detail` 鉴权与身份校验、bootstrap agentId→sessionId，75/75）；`flutter test test/timeline_test.dart`（reducer 合并规则：tool/call 替换 delta 参数、锚点/detail seq 收敛、可见性分类）|

### F-34 普通/调试模式与富内容（PR #24 时间线）

| 项目 | 内容 |
|---|---|
| 步骤 | 普通模式查看工具、注入事件、图片/Markdown/附件；切换调试模式逐条展开 |
| 预期 | 普通模式摘要且隐藏选定 runtime 注入与协议元数据（`session/title`、`model/selection`、`feedback/*` 等）；调试模式显示协议元数据、未知事件、原始工具 IO；图片/Markdown 可预览；**工具与 assistant 产出的文件不展示**（issue #1 需求变更，普通与调试模式都不出现；要看原始载荷走「查看原始事件」）；用户自己的附件只显示文件名/类型/大小、**不提供下载**；系统提示词、请求快照与压缩摘要永不显示 |
| 变体 | 并行同名工具、失败工具、已解决的审批、todo/Job 状态、压缩前事件、流式工具参数（delta → tool/call）|
| 预期 | 各自按 callId/事件 seq 保持独立；工具参数以 `tool/call` 的完整实参为准（不得出现 delta 与整串拼接）；审批走 durable `approval/asked`/`approval/decided` 可历史回放，问询只有瞬态帧（重进会话不保证回放）；明确失败卡片普通模式默认收起，调试模式默认展开并自动加载详情；用户手动展开/收起优先于自动规则，覆盖仅在当前会话页面有效 |
| 变体 | 带思维链的 assistant 消息；详情无正文增量 |
| 预期 | 正文提取口径与服务端摘要同源（`blocksToText`）：原始事件/详情正文**不得包含 `reasoning` 块文本**（思维链只在折叠块出现一次，不因加载详情而重复）；普通模式仅当 `detail.textChars` 大于当前可见正文长度（确有增量）时才显示加载入口，相等时不显示；调试模式入口文案为「查看原始事件」（不再叫「加载完整正文」）；单测 `flutter test test/timeline_test.dart` 覆盖 `timelineDetailText`（不从 `content` 拼接 reasoning）与 `timelineHasTextIncrement`；契约 `tools/timeline-contract-check.mjs` 覆盖摘要/详情的正文口径与 `textChars` 一致性 |

> 边界说明：问询（`question/requested`）在核心里只有瞬态远程帧、没有 durable 事件，因此**不保证**历史回放；审批有 durable 事件，重进会话仍可见。

### F-35 断线多页 catch-up 与滚动锚点（PR #24 时间线）

| 项目 | 内容 |
|---|---|
| 步骤 | 生成超过 100 条未读 Visible event，断开 SSE，恢复连接并向上翻历史 |
| 预期 | catch-up 持续读取 `hasMore` 直到 durable cursor 收敛；重复帧不重复渲染；加载更早事件不改变当前 viewport 锚点 |

### F-36 桌面宠物：动作 / 互动 / 贴边（v3.2.2 build 26）

| 项目 | 内容 |
|---|---|
| 前置 | App 已授权悬浮窗，设置开启桌面宠物；准备一条可触发完成/失败/审批的任务 |
| 步骤 | 观察空闲；发消息看思考/处理；触发审批看等待；完成/失败看 pulse；点头部/身体/尾巴、双击、拖拽、长按；静置 5 秒；改大小/减少动效/贴边开关 |
| 预期 | 动作随状态切换（思考/搜索/命令/等待/完成/出错）；完成/失败 pulse 后回到最新状态；互动有台词与 1.2 秒冷却；拖拽播放悬空、松手落地并吸附最近边缘；长按打开旧面板；贴边 5 秒后只露 45% 并降低透明度/模糊，点露出部分滑出；完成/等待/出错自动探头；旧面板保留运行中会话/通知/用量/余额/打开 App/去充值；减少动效固定姿势；三档大小即时生效；App 被杀后宠物仍工作 |
| 变体 | Android 8 以下无 animated WebP 解码 → 静态首帧，互动与状态文字仍工作 |
| 单测 | `./gradlew :app:testDebugUnitTest --tests "com.dsh.remote.PetAnimationModelTest" --tests "com.dsh.remote.PetStateReducerTest"`（状态机、pulse、互动冷却、拖拽保护、空闲微动作、SSE 状态收敛） |

### F-37 外观：四套皮肤 × 明暗（v3.2.2 build 27）

| 项目 | 内容 |
|---|---|
| 前置 | 已连接；进入 `设置 → 外观` |
| 步骤 | 依次切「默认 / 深潜夜航 / 海盐汽水 / 鲸落星海」，每次回首页看主视觉；再在 `设置 → 显示 → 深色模式`（跟随系统 / 深色 / 浅色）各看一遍 |
| 预期 | ① 默认皮肤：首页仍是原 DSH logo + 「今天打算设计什么？」欢迎语，与原版逐项一致；② 深潜夜航：墨绿黑底、右上声呐环、冷光气泡、底部潮汐波、角色在右侧、主按钮薄荷绿 + 深色字；③ 海盐汽水：奶油底、可乐蓝主按钮、淡气泡与光束；④ 鲸落星海：靛蓝底、右上月亮 + 星尘星座、金色主按钮（字为深色）；⑤ 每套 × 明暗共 8 组合下文字/卡片/按钮都可读（无白底白字、无黑底黑字）；⑥ 发送按钮在薄荷/金色底上为深色图标 |
| 变体 | 系统「移除动画」开启 → 首页背景与角色静止，皮肤配色仍生效 |
| 单测 | `test/skin_home_test.dart`（三套皮肤首页渲染且不溢出 + 默认皮肤保持旧首页）、`test/skin_settings_test.dart`（外观卡在手机宽度不溢出、浅色模式下可切换皮肤） |

### F-38 外观：8 款 App 图标（v3.2.2 build 27）

| 项目 | 内容 |
|---|---|
| 前置 | Android 真机，已安装 build 27；进入 `设置 → 外观 → App 图标` |
| 步骤 | 依次点选 深海头像 → 贝壳徽章 → 月夜潮线 → 奶油贴纸 → 鲸邮票 → 霓虹灯牌 → 鲸尾剪影 → DSH 原图标；每次回桌面看图标；最后杀进程重启 App |
| 预期 | ① 每次切换后桌面图标随之变化（个别启动器需回桌面刷新一次，设置页已有小字提示）；② 桌面上**始终只有一个** DSH Remote 图标（`activity-alias` 同一时刻只启用一个）；③ 重启后保持上次选择；④ 选「DSH 原图标」时与原 `ic_launcher` 外观一致（仅重编码差异）；⑤ 非 Android 平台显示「当前平台不支持切换桌面图标」 |
| 已知限制 | Android 13 主题图标（monochrome 层）与 `roundIcon` 未提供，圆形图标机型会退化为方形 |

### F-39 外观：图标入口迁移提示与宠物前台联动（v3.2.2 build 27）

| 项目 | 内容 |
|---|---|
| 前置 | 从 build 25 或更早版本覆盖安装 build 27；桌面上保留旧快捷方式 |
| 步骤 | ① 首次启动看是否弹「桌面图标入口已更新」；② 点桌面旧快捷方式；③ 从抽屉打开 App，观察桌面宠物；④ 按 Home 回桌面再切回 App；⑤ 在 `设置 → 桌面宠物` 关闭「App 在前台时收起」后重复③④ |
| 预期 | ① 首次启动弹一次说明，点「知道了」后不再出现（`dsh_mr_icon_migration_tip`）；② 旧快捷方式可能提示未安装——符合预期，删掉从抽屉重拖即可；③ `onStart` 后桌面宠物**收起**，状态气泡与迷你面板一并收起，首页 hero 角色单独可见，宠物不再盖住「＋ 新建会话」；④ `onStop` 后宠物恢复，回到贴边完全露出再走 5 秒缩进，纵向位置不被重置；⑤ 关闭该开关后第③步宠物保持显示 |

### F-40 智能体团队（Team）开关（v3.4，对齐 PC 端模型菜单）

| 项目 | 内容 |
|---|---|
| 前置 | 宿主 0.2.1-rc.2+ 且装了 `@deepseek-ai/dsh-agent-team`（PC 端模型菜单里有「启用智能体团队协作」）；插件 3.4.0 |
| 步骤 | ① 打开一个有历史的**根**会话 → 点模型胶囊打开「模型与推理」；② 看是否有「智能体团队」区与开关；③ 打开开关，看 PC 端同会话菜单的开关是否同步；④ 发一条需要多步的任务，观察子代理是否拿到 Team 任务工具；⑤ 关掉开关，看已有任务与子代理是否保留；⑥ 在同一会话连开两次；⑦ 打开一个子代理会话的聊天页 → 模型菜单；⑧ 在不支持该能力的宿主（卸掉 agent-team）重复① |
| 预期 | ② 有「启用智能体团队协作」开关，副标题显示共享任务板任务数（无任务时给说明）；③ PC 端同一会话的开关变成开（同一 `agentTeam` 投影）；④ 子代理能建/认领任务，根会话显示共享任务板；⑤ 任务与子代理保留，后续步骤不再出现 Team 工具；⑥ 开关保持上次选择（切换是即时的，不留在新建草稿里）；⑦ **不显示**团队开关（子代理不拥有选择）；⑧ 开关整块不显示（`config.teamMode` 为 null），不出现点了没反应的假开关 |
| 接口核对 | `GET /m/api/session-config` 的 `config.teamMode` 为 `{supported, enabled, tasks, source}`；`POST` 带 `teamEnabled` 返回同形；能力缺失时 `POST` 返回 `422 team-mode-unsupported` |

### F-41 任务完成/失败系统通知（issue #96 第 3 条，v3.4）

| 项目 | 内容 |
|---|---|
| 前置 | Android 通知权限已开、渠道未静音；宿主插件 3.4.0 |
| 步骤 | ① 在会话 A 发一条要跑一两分钟的任务，然后退到会话列表（App 前台其它页）；② 等任务真正结束（agent idle，不再有排队动作）；③ 再发一条会失败的任务（如给不存在的路径建目录），重复②；④ 盯着会话 A 的聊天页等同一任务结束；⑤ 连开两轮任务都正常结束；⑥ 从系统通知点进会话 A；⑦ 断网重连（触发 `attention/snapshot`）；⑧ 关闭系统通知权限后重复① |
| 预期 | ① 收到「任务完成」系统通知，正文含插件给的轮次/耗时与会话标题；② **不会**同时弹 App 内横幅（同一条判据只走系统通知）；③ 收到「任务失败」通知，正文含失败原因；④ 正看着该会话 → 不弹系统通知；⑤ 同一会话的第二条结果**原地替换**第一条（通知栏只有一条，不堆叠）；⑥ 通知被撤销，会话未读清零；⑦ 重连不会把已经出现的完成/失败通知误撤销；⑧ 无权限时回退为 App 内横幅（前台其它页），后台则不打扰 |



### F-42 App 内提醒策略（issue #96 第 1 条，v3.5）

| 项目 | 内容 |
|---|---|
| 前置 | Android 通知权限已开、渠道未静音；插件 ≥3.4.0 |
| 步骤 | ① 设置 → 通知 → App 内提醒，确认默认是「跟随系统通知」；② 回到会话列表，让另一会话产生一条审批/完成提醒；③ 在系统设置里关掉本 App 的通知权限，再触发一次；④ 把策略改成「总是弹出」，重复②；⑤ 改成「从不」，重复②和③；⑥ 正看着某会话时触发该会话的提醒 |
| 预期 | ① 显示「跟随系统通知」；② 只收到系统通知，**不**再叠 App 内顶部横幅（同一件事不再提醒两遍）；③ 横幅兜底出现（系统通知不可用）；④ 系统通知与横幅**同时**出现（用户显式选择，允许重复）；⑤ 两种情况下都不弹横幅，通知中心仍记录；⑥ 任何策略下都不弹（正在看该会话用页内卡片） |

### F-43 预览页下载与文件信息页（issue #97 Phase 1，v3.5）

| 项目 | 内容 |
|---|---|
| 前置 | 手机与插件 ≥3.5.0；准备一个文本文件、一个图片、一个二进制文件（如 `.apk` 或 `.zip`）、一个 GB18030 文本 |
| 步骤 | ① 会话里点轮末文件 → 预览页，看右上角是否有下载按钮；② 点下载，走系统保存，回桌面确认文件能打开；③ 在「会话文件」浏览里点文本文件预览，同样点右上角下载；④ 依次预览图片、二进制、GB18030 文本；⑤ 回聊天页「+」菜单，确认「下载文件」仍在且能断点续传；⑥ 预览一个 8 MiB 以上的大文件；⑦ 在弱网/断网下点预览页下载 |
| 预期 | ① 预览页唯一入口：右上角「下载」（Tooltip），不再需要先去「+」菜单判断；② 保存成功有 toast，Android 10+ 落到系统下载位置，失败明确报错不静默；③ 文件浏览预览页也有同一按钮；④ 图片正常显示；二进制/GB18030 显示**文件信息卡**（类型、大小、修改时间、前 64 字节 hexdump、下载按钮），不再只有一句「无法预览」；⑤「+」菜单下载保留，作为第二条路（大文件断点续传）；⑥ 只取前缀（≤256 KiB）不整块读入内存，信息卡只复制前 64 字节；⑦ 失败给出错误与重试，不假装成功 |
| 回归 | 文本/图片正常预览、`sf-preview` / `sf-preview-back` / `sf-history` / `turn-file-preview` 等既有键与导航语义不变；`flutter test` 全绿 |

### F-44 内核兼容与只读接口

在隔离的 Web profile 中设置移动端口令。先在未配置模型时运行，再配置本地模型并创建会话。记录宿主版本、Node 版本和实际的诊断结果。

| 场景 | 验收条件 |
|---|---|
| 严格安装 | 将插件包与目标 DSH 安装到同一干净目录，启用 npm `--strict-peer-deps`。缺少可选 Codex 连接器时仍可导入插件。 |
| 诊断与新建会话 | 无凭证返回 401。正确口令下检查 `diagnostics` 和 `catalog`。旧版选择 `session/modelCatalog`，新版选择 `models/catalog`。有默认模型时不指定模型也能新建会话。 |
| 投影与消息 | `bootstrap` 中已注册的轮次大纲、Team 能力可见。发送测试消息，检查 SSE 事件和历史。 |
| `GET/HEAD /m/api/skills` | 指定会话只列可由用户调用的技能，响应无路径或正文。目录缺失返回 `unavailable`。 |
| `GET/HEAD /m/api/git/tags` | 仅返回会话已授权仓库的标签。删除已跟踪的远程引用后，其余分支仍可读取。 |
| `GET/HEAD /m/api/context-stats` | 按当前会话返回可用统计。缺失项不补零，切换会话后不混入前一会话的迟到响应。 |
| `GET/HEAD /m/api/host-settings` | 仅返回白名单字段，`writable=false`。检查敏感值脱敏与写请求 405。 |
| 审批、提问与子代理 | 相同 eventId 重放只展示一次，不同 ID 同内容仍各自可答。离线容量逐出有结算。中断子代理时若新接口缺少父会话参数，须先核验父子关系。 |
| 多账号与图片 | 停用账号不发起额度请求。非活动 Codex 账号不显示虚构额度。图片扩展名不符时只接受受支持的真实图片内容。 |

### F-45 语音宿主 API（`/voice/*`，自动化）

> 仅宿主端行为；移动端入口、麦克风权限、系统识别服务与真实云端计费由后续 App 接入另行真机验收。测试全部使用假 speech/controller/credentials/fetch/profileContext 与合成 WAV，**不得使用真实 Key、真实录音或外部网络**。

| 项目 | 内容 |
|---|---|
| 前置 | 启用插件；`speechToText`/`speechController` 按场景注入或缺失；`credentials` 用假实现；无需真实 DeepSeek Key |
| 能力位 | `GET /m/api/bootstrap` 与 SSE `hello` 都含 `speech`（`{supported,reason,maxAudioBytes,maxDurationSeconds,providers[]}`，无服务 fail-closed）与 `voiceDiagnostics {version:1,supported:true}`；旧宿主/无服务场景不伪造可用 |
| catalog | 有语音服务：返回 `ok:true`、录音上限、WAV 格式、白名单 provider 投影（无 URL/Key/路径/原始错误）；`configured` 只反映 Key 存在性且 Key 不进入响应；`downloading` 进度/`setupEstimate` 仅在形状合法且齐备时出现 |
| catalog 无 `speechToText` | 云端 provider 仍出现在可用子集（云端/provider 解耦）；host-local 为 `available:false` 占位，`reason` 按 profile bundle 状态区分 `voice-input-bundle-disabled` / `voice-input-bundle-pending-restart` / `speech-service-missing`；不泄露 profile 路径/package.json 内容；无 controller 且无静态 provider → `503 speech-service-missing` |
| prepare / cancel | 显式 `providerId`：prepare 走 `speechController.prepare`（join-or-start，响应回读 provider）；云端/不可准备 → `400 provider-not-preparable`；未知 provider → `400 unknown-provider`；cancel 走 `cancelPreparation`，超时 → `504 cancel-timeout`；catalog/transcribe 不隐式准备；断开连接不等同取消 |
| transcribe 校验 | 显式 provider 必须属于 roster；非法/非规范 base64、非 16 kHz 单声道 PCM16 WAV、**解码后音频字节 > `maxAudioBytes`** → `400 invalid-audio`；超时长 → `400 audio-too-long`；带 `content-length` 超端点体限 → `413 audio-too-large`；无 `content-length`/chunked 由读取器按同一体限拦截 → `413 payload-too-large`；适配器层编码后 `audioBase64` 超端点体限 → `413 audio-too-large`（HTTP 读取器先拦截时见上一条）；体限公式 `min(16MiB,max(8MiB,ceil(maxAudioBytes*4/3)+8192))`；`language` 非法/不被接受 → `400 unknown-provider` |
| transcribe 执行 | 准备阶段非 ready/standby → `409 provider-unprepared`；并发 >2 → `409 busy`；无 `speechController` 时仅云端可直连（fake fetch）；本地仍 `503 speech-service-missing`；成功只返回 `{ok,text,audioSeconds,inferenceSeconds}`；失败不自动重试/不切换 provider |
| 云端 provider | fake fetch 断言 URL `https://api.deepseek.com/v1/tools/asr`、POST、multipart `file`（`speech.wav`/`audio/wav`）、Authorization 仅放 Key；上游 400/401/403/413/408/429/503/504/5xx 映射稳定码；输出 text/duration；Key 不出现在响应/日志/错误 message |
| 诊断 | `POST /voice/diagnostics` 仅接受固定白名单；未知键/类型不符/超长 → 400；请求体 >4 KiB（含 `content-length` 预检，以及无 `content-length`/chunked 由读取器拦截）→ `413 payload-too-large`；60 s 最多 10 条且 2 s 间隔 → 429 + `Retry-After`；成功只写一行脱敏日志 `{ok:true,logged:true}`；不接受音频/转写文本/Key/路径/自由文本；logger 抛错 → 503；非 POST → 405 |
| 鉴权/方法/边界 | 无凭证 → 401；错误 Host → 403；非目录方法 → 405；未知 `/voice/*` → 404；不提供 configure/send/附件/会话事件；无音频落盘/SSE/会话写入 |
| 自动化覆盖 | `test/voice-capabilities.test.mjs`、`test/voice-adapter.test.mjs`、`test/voice-cloud-provider.test.mjs`、`test/voice-endpoints.test.mjs`、`test/voice-diagnostics-endpoint.test.mjs`、`test/voice-bundle-status.test.mjs`；运行 `npm test`（含其它既有测试）；不依赖真实设备/Key/网络 |

## 3. 安全测试用例

### S-01 Host 校验

| 项目 | 内容 |
|---|---|
| 步骤 | 请求带 `Host: evil.example.com` 访问 `/m/api/bootstrap`（带有效 token） |
| 预期 | 403 `{"error":"host-not-allowed"}` |

### S-02 qr-config loopback 限制

| 项目 | 内容 |
|---|---|
| 步骤 | 非 loopback 来源请求 `GET /m/api/qr-config` |
| 预期 | 403 `{"error":"loopback-only"}` |

### S-03 口令关闭模式

| 项目 | 内容 |
|---|---|
| 前置 | patch 将 `authToken` 置空并重启 |
| 步骤 | 无凭证访问 `/m/api/bootstrap` |
| 预期 | 本机回环 200，非回环来源 403 `loopback-only` |

### S-04 监听范围

| 项目 | 内容 |
|---|---|
| 步骤 | `netstat`/`Get-NetTCPConnection` 查看 3080 监听地址 |
| 预期 | `0.0.0.0:3080`（LAN 桥启用，局域网/虚拟组网可访问）；确认公网端口未开放 |

## 4. 回归执行建议

- 每次修改插件源码后：`cd C:\Users\<用户>\.dsh\profiles\desktop && corepack pnpm install`（同步 file: 副本）→ 重启 DSH Desktop → 跑 `tools/e2e-check.mjs` 与 `node tools/account-usage-check.mjs` → 手机 App 冒烟（连接/发消息/通知/新建会话/图片发送/用量与额度）。
- 修改 App 后：`flutter analyze` → `flutter test`（新增 `test/usage_model_test.dart`；另含 `test/api_logic_test.dart`：多地址合并/轮换、回环与链路本地排除，5 用例；`test/md_link_test.dart`：链接 scheme 白名单；外观相关 `test/skin_home_test.dart` / `test/skin_settings_test.dart`）→ `flutter build apk --release` → 覆盖安装。
- 修改原生桌面宠物后：`cd dsh-mobile-app/android && ./gradlew :app:testDebugUnitTest --tests "com.dsh.remote.PetAnimationModelTest" --tests "com.dsh.remote.PetStateReducerTest" --tests "com.dsh.remote.UsagePanelModelTest"`（动画状态机 / SSE 状态收敛 / 面板模型）→ 真机冒烟（F-29~F-32 面板区块；F-36 动作、互动、贴边与大小；F-37~F-39 皮肤、图标与前台联动）。
- 修改原生侧（Kotlin/manifest/资源）后至少跑一次 `./gradlew :app:compileDebugKotlin`，确认 alias/资源引用无编译期断裂（图标与前台联动改动即属此类）。

### 多电脑切换及通知（#99、#96）

1. 从旧版升级，确认原连接迁移为「默认电脑」，访问口令成功写入 Android Keystore 并回读后，旧明文才被删除。迁移失败时确认可以重试。
2. 添加另一台电脑，修改备注与排序，重启后检查。重复扫码同一地址和挂载路径时分别验证更新与另存。连接失败仍应能使用原电脑。
3. 两台电脑用相同会话 ID，往返切换。验证旧请求、审批与未读不会写入新电脑。逐个发送消息，确认只有当前电脑收到对应请求。删除非活动档案时检查另一台电脑的凭据与会话。
4. 缓存中保留同一会话一条旧未读，后台再到一条。点击通知后应标记两条，期间切换电脑则丢弃旧响应。App 内提醒选「从不」时保留通知中心。

自动化覆盖见 `computer_switch_loopback_test.dart`、`connection_profile_test.dart`、`issue205_mark_read_authoritative_test.dart` 和 `NativeConnectionTest.kt`。回环测试使用两台独立的本地 HTTP 服务和内存凭据，真机验收另计。
