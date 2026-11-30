# 路线图与路线守则（ROADMAP）

2026-11-30，来源归属、撤回、实际送达和实报用量纳入三端架构。表达改进先比较同一真实来信时点的回复，再在两臂均通过事实与对象核验的楼串上看真人偏好。缩减上下文需用同角色的合格回合和供应商实报评估。[架构审查](guides/ARCHITECTURE-REVIEW.md)


QQ 上下文优化的验收同时检查完整回合的回复质量、调用数与缓存用量。配置、回滚开关和离线验证命令见[QQ 模型与上下文指南](guides/QQ-OPENAI-API.md)。


> 本文件是「做什么、按什么顺序做、什么时候该放弃」的唯一权威。**改路线先改这里**，再动代码。
> 配套：开工动线见 [`../AGENTS.md`](../AGENTS.md)，踩坑见 [`PITFALLS.md`](PITFALLS.md)，交接见 [`HANDOFF.md`](HANDOFF.md)。

---

## 0. 路线守则（每次动手前读，按顺序执行）

1. **先分析**：写清「现象 → 根因 → 影响面 → 修法 → 验证方式」。分析没到能预判失败点，就别写代码，只做只读排查。
2. **再算收益**：每条候选路线列出四项——
   **收益**（用户实际得到什么）/ **成本**（人时 + 长期复杂度）/ **风险**（会不会破坏现有能力）/ **回滚难度**（能不能一步退回）。
3. **收益不佳 → 直接回退，换下一条路线**。沉没成本不是理由；「都写到这了」是最典型的错误信号。
4. **回退要干净**：用 git 回滚或隔离目录，禁止留下「半套新逻辑 + 半套旧逻辑」。
5. **不补屎山**：单文件 > ~800 行、或同一处出现 3 种写法/两套协议，就先拆再加。新代码必须让下一次改动更容易。
6. **不盲目跑探针**：`probe:*`、`setup-dsh.mjs`、`start*.bat`、会发 QQ 消息或写 `~/.dsh` 的脚本，先说明目的/预期/失败后果。
7. **一天一结**：当天结论写进 `HANDOFF.md`（做到哪、没验证什么）与本文（路线变没变）。**半天后的我不会记得，只会看文件。**

> 这几条是 2026-10-22 复盘时按外部建议定下的，不是装饰：上一次事故就是「没先分析影响面」+「在错地基上叠补丁」的代价。

---

## 1. 项目目标

### 1.1 必须达到（缺一不可）

| # | 目标 | 验收方式 |
| --- | --- | --- |
| M1 | QQ 消息稳定接入 DSH，agent 回复/工具审批/提问能回到 QQ | 真机发一条消息 → DSH 会话出现 → 回复回到 QQ |
| M2 | **群友无法直接触发特权工具**：群友无论怎么诱导都不能直接让 agent 操作本机/账号级动作；只有 **ownerQQ 本人触发的回合**临时拥有本机能力，且每次调用逐次过内部模型审批（fail-closed）；发送强制白名单、回复审计 | `npm run test:audit` + `docs/guides/SECURITY_BASELINE.md` 清单 |
| M3 | 四个运行模式边界清晰，切换即生效，权限降级时旧会话自动重建 | 控制台切模式 → `state/mode.json` 与 DSH 设置一致 → 新会话用对 preset |
| M4 | 会话/配置/记忆**不丢**：任何清理都可回滚 | `_backups/`、`~/.dsh/_quarantine/`、`clean-dead-workspaces --apply` 前自动备份 |
| M5 | DSH 升级后能在一个版本内适配（协议/端口/preset 变化） | `npm run verify:adaptation`；升级后 `npm run test:audit` 全绿 |
| M6 | 插件装进 DSH 后不拖垮宿主：单个坏数据不能让服务起不来 | 见 `PITFALLS.md` #1 与 `scripts/patch-dsh-session-guard.mjs` |

### 1.2 底线（不可妥协）

- **不采集、不外发**群里没有明确授权的东西；数据出机清单以 `LICENSE` 为准。
- **不代替用户操作账号**：SnowLuma 只探测不部署、不代扫码（EULA §5.4）。
- **不可逆删除 = 事故**：删除只能通过「隔离 → 确认 → 手动清」三步。
- **密钥不落库、不落日志、不进回复**。
- **测不过不发布**：`test:audit` 红着就不许谈新功能。

### 1.3 可接受的妥协（明确写下来，避免越做越大）

- 一期只支持 Windows（本机 + 沙箱 ACL 的现实），跨平台放到「以后」。
- 控制台是单机回环 Web UI，不做多用户/远程管理。
- 人格/黑话等「软能力」允许启发式，不追求 100% 准确；边界靠硬规则（工具面/白名单/审计）而不是靠提示词。
- 探针脚本允许留在仓库里，但**默认不跑**，且必须能只读运行。

### 1.4 模式冻结（2026-11-03）

- **`reserved2`（二代仿真）是唯一在维护/演进的模式**：新功能默认只在这里做。
- **`chat` / `reserved`（一代仿真）冻结**：只修安全/兼容性 bug，不再加新功能、不重写分条/唤醒逻辑。
  改动桥接入站/出站分支时必须跑 `test-mode-matrix.mjs`，并保证 reserved2 分支行为不变。
- `closed-agent` 不是"一代"，而是「只放行主人私聊」的边界模式：保留、可继续小修。
- 为什么冻结而不是删除：一代分支仍被 `closed-agent` 的普通投递路径与历史会话复用；删除的收益
  （少几百行）小于「误删后无法回滚」的风险。等 reserved2 稳定跑满一个版本再评估。

---

## 2. 当前版本与里程碑

- 当前版本：`0.1.0`（SurfCore 合体版），目标 DSH `0.2.1-rc.2`。
- 已完成（2026-11-08，隔离 worktree `feat/qq-recall-message`；**已合并 staging `e6aeba6` + 同步真机 `5efb670`**）：**QQ 群消息撤回（`qq_recall_message`，普通工具、权限已放开）**——用户原话「给surfcore的qq部分接上群撤回的接口，权限放开，不需要主人点头，自己判断」。先确认 SnowLuma 有 `delete_msg`；落地：桥接 `POST /api/socialV2/recall-message`（body `{key,messageId}`，支持本地 seq 映射；严格闸门：仅 `reserved2` → 会话令牌/白名单/工具开关/AI 暂停 → `messageRecall.enabled` → 每小时频率 → `get_msg` 查消息 → 会话归属 → self/角色校验（撤别人需机器人本群 admin/owner，群主 403、私聊撤对方 403）→ 约 2 分钟窗口 → `delete_msg`）+ MCP 工具 `qq_recall_message` + `socialV2.tools.recallMessage` / `socialV2.messageRecall.*` 配置；**不进** owner 回合授权与 `qq-owner-approval` 模型审批（用户拍板的「普通能力」）；先补「文本发送链路原先丢弃的 messageId 回执」（`send-message`/`send-burst`/通用 `/api/send/*` 回执 `messageIds`；图片/表情/语音本来就会写 `recentMessages`）；preset 新增第 23 条；新测试 `test-recall-message` 进 `test:audit`；文档 12 处同步（含 `PITFALLS.md` #105）。✅ 已合并回 `surfcore-work`（`e6aeba6`；`f284cc3` 对齐真机）并同步真机（`5efb670`）；**待重启 DSH/桥接**后按 `HANDOFF.md` 顶部「合并与真机同步记录」验收。
- 已完成（2026-11-06 下午）：**工具场景放宽 + ownerQQ 归因 + 内部模型审批（reserved2）**——用户原话「把只允许
  主人私聊调用的工具放开到群聊/私聊都能触发（认准请求者是 ownerQQ）」+ 加一层内部模型审批；当晚拍板
  「全部放开 / fail-closed / 主人私聊保持现状 / 仅 reserved2 生效」（决策记录见 §4）。落地：
  ① 桥接新增 `src/turn-trigger.js` 与 `state/turn-triggers.json`（投递前按真实 `event.user_id` 记本回合触发者，
  `turn/start` 对齐、`turn/end` 失效；定时/系统唤醒 fail-closed；六条清理路径）；
  ② DSH 新增插件行 `qq-owner-approval`（只挂 qq-chat-v2）+ 共享 `plugins/surfcore/lib/turn-trigger.js`：
  `tools/pre-execute` 对本地 10 工具 / 账号级 3 工具 / 群管理 2 工具逐次模型审批（low/medium allow、high deny、
  坏 JSON/超时/异常 fail-closed、每回合预算 + 去重 + 审计 `state/tool-approvals.jsonl`），`approval/request` 领取
  已批准调用的沙箱升权（`allowed-once`）；③ `qq-tool-restrict` 本地工具改两条放行路径（主人私聊 / 主人触发回合 + 开关）；
  ④ bridge 五个端点（好友申请 2 / 跨场合 / 禁言 / 改名片）场景放宽到「主人本人触发的回合」，旧 `ownerAt` 窗口/白名单/
  目标/频率闸全部保留为兜底；⑤ `socialV2.toolApproval.*` 配置 + 安全姿态 `toolApproval` 项 + `GET /api/tool-approvals`；
  ⑥ preset 安全规则 1/4、工具协议 18/20/21 改写 + 新增第 22 条【场景与审批】、不变量短句换 `主人本人触发的回合`。
  新测试 `test-turn-triggers` / `test-owner-trigger-gates` / `test-owner-approval` 进 `test:audit`；
  `CURRENT-NUMBERS.md` 由 `npm run docs:numbers` 重新生成。⚠️ 真机未验证：需重启桥接 + DSH、正在进行的 QQ 会话
  `/reset` 后按 HANDOFF 快照的「验证」步骤观察（详见 `RULES.md` 硬边界第 1/13/14/15 条、`PITFALLS.md` #103）。
- 已完成（2026-11-06 08:3x–09:3x）：**好友申请路线（主动唤醒 + 权限放开，由模型自己判断加不加）**——用户原话
  「看看snowluma有没有好友申请的接口，有的话给surfcore的qq部分加上」→「权限放开，由模型自己判断是否添加好友」。
  只读盘点确认：SnowLuma 1.14.5 只有 `request`/`friend` 事件 + `set_friend_add_request` +
  `get_doubt_friends_add_request` / `set_doubt_friends_add_request`，**没有「列出普通待处理申请」的接口**，
  且 `get_doubt_friends_add_request` 是「被过滤/可疑申请」不是普通列表（PITFALLS #102）→ 桥接自己落盘
  `state/friend-requests.json`（TTL 7 天 / pending ≤50 / handled 24h 去重），新增两个 MCP 工具
  `qq_list_friend_requests` / `qq_handle_friend_request` + 两个端点；**收到新普通申请主动唤醒主人私聊会话**
  （`wakeReason=friendRequest`，`socialV2.friendRequests.{wakeOnRequest,wakeMinIntervalMs}` 控制开关与节流），
  由模型自己判断同意/拒绝并事后告知主人；账号级硬闸 = 仅主人私聊 + 每小时上限（`socialV2.adminActions`，
  与群管理共用）+ flag 必须来自列表（**已删除旧的主人开口 10 分钟时间窗**）；留言/昵称标注不可信、
  收到事件不主动发 QQ。工具开关 `socialV2.tools.friendRequests`（默认开）。新测试 `test-friend-requests`
  （纯函数 + 真实 bridge + 夹具网关，含主动唤醒/节流/权限放开）；文档多处同步；详见 HANDOFF 同日快照。
  ⚠️ 新 MCP 工具要重启 DSH 才进入 QQ 会话工具面（桥接重启只让桥接侧生效）。
- 已完成（2026-11-02 19:3x–20:1x）：**群管理动作路线（管理员群内禁言/解禁 + 群名片授权窗口）**——用户原话
  「允许 surfcore 的 qqbot 在群聊中接受管理员除了访问电脑之外的所有工具，包括但不限于禁言群成员」。
  先确认了 ROADMAP §4 的人工决策点（安全边界放宽）：**管理员 = ownerQQ 本人**（不是 QQ 群管理员/群主）、
  「访问电脑」= 本机工具仍只主人私聊、第一批只做禁言+解禁。落地：桥接 `ownerAt` 时间窗硬闸
  （`socialV2.adminActions.windowMs` 默认 10 分钟 + `maxPerHour` 20）、新端点
  `POST /api/socialV2/set-group-ban` + MCP 工具 `qq_set_group_ban`；`set-group-card` 改别人在群内同一窗口放行；
  只读 `GET /api/socialV2/group-members`（含 role）让「按昵称禁言」能解析真实 QQ 号；唤醒提示注入【管理员在群里】；
  预设安全规则第 4 条 + 工具协议第 20 条。新测试
  `test-group-admin-tools`（15，真实 bridge + 夹具网关）进 `test:audit`；文档 7 处同步；详见 HANDOFF 同日快照。
  ⚠️ 新 MCP 工具要重启 DSH 才进入 QQ 会话工具面（桥接重启只让桥接侧生效）。
- 已完成：QQ 桥接内核、四模式、控制台十页、B站生物钟/评论/动态、双向记忆、身份对齐、语音、表情包、黑话学习、token 看板、**记忆卡（长期记忆 / 遗忘 / 容量告警）**、**每日 token 额度（QQ/B站/其他/总额，双单位，80% 每天一次）**。
- 已完成（2026-10-31 21:20–22:05）：**场合作用域路线 A（记忆共同 + 分清场合 + 受控跨场合投递）**——用户指出
  「群聊和私聊记忆似乎完全分隔」，理想是「记忆共同，但分清场合，明确发送会话、选择不同模式」。只读盘点确认：
  对话严格按 QQ 会话分隔、长期记忆卡/叙事/style-notes/B站简报整角色共享、三代轻记忆分存但注入时读侧合并。
  落地：新增 `src/scene-scope.js`（唯一纯函数实现）→ 轻记忆 `rule` 类别带作用域（global/private/group/group:<id>，
  私聊定的规矩群里也认）、style-notes 支持 `[全局]/[私聊]/[群]/[群:123]` 作用域并按场合注入、记忆卡记录级
  `audience` 过滤（默认 any=记忆共同，另有 `groupExcludePrivate` 硬开关）、每场景「场合档位」+【场合】卡注入、
  `POST /api/socialV2/send-cross` + `qq_send_cross_scene` 受控跨场合投递（默认关、仅主人私聊发起、目标双白名单、
  敏感/身份/长度/频率/token 回合额度/静默/鱼群全闸）。新测试 `test-scene-scope`（12）+`test-scene-wiring`（7）
  进 `test:audit`；文档 8 处同步；详见 HANDOFF 同日快照。
- 已完成（2026-11-01 13:1x–13:5x）：**桌宠记忆 P0/P1/P2（专用注入块 + 叙事上限 300）**——用户要求「P012 都修」。
  实测定位：桌宠→QQ 完整连通；QQ→桌宠只拿到 QQ 注入块前 2600/5908 字（44%），「桌宠（私下相处）」偏移 3189、
  「今天聊过的」3417 全在截断外；叙事层 120 条上限自 10-31 11:14 冻结。落地：桌宠专用注入块
  `memory-card-prompt-pet.md`（桌宠/今天/和主人/最近/永远不忘 + 叙事尾巴，预算 `injectMaxChars.pet`=4200）、
  去掉 pet-chat/pet-purpose 的 2600/2400 硬截断、叙事 `maxEpisodes` 120→300（本机 unified 配置已覆盖）；
  测试 +3 处；详见 HANDOFF 同日快照与 PITFALLS #84。
- 已完成（2026-10-31 09:30–10:30）：**语音「合成超时」修复（错误分类 + 150s 预算）**——用户 23:22/23:29 两次发语音
  都报「合成超时（>60s）」，只丢下一句「修复语音功能」。只读诊断确认：不是 GPU（本地包 GSV 是 CPU 推理），
  是主人自己的「犬类项目」重训流水线压满 CPU 导致单条合成 70~126s；训练 00:19 结束后自行恢复 9~17s。
  修代码侧放大缺陷：`voice-tts.js` 给错误打 `code/statusCode`、`bridge.js` 新增 `voiceSynthError()` 统一分类
  （超时→504、引擎→502；之前被中文正则兜底成 400），AI 通道 5xx 文案追加「改回打字」，合成耗时进日志；
  本机 `tts.timeoutMs` 60000→150000；顺手修 R37（群聊 `who=list` 引用未定义 `last`）。
  新测试 `test-voice-route-errors.mjs` 进 `test:audit`；复盘 `docs/cases/2026-10-31-voice-tts-timeout.md`。
  真正的提速（GSV 换 GPU）列为可选后续（需新 venv + 兼容性验证，见 HANDOFF）。
- 已完成（2026-10-30 19:20–20:10）：**B站 可引用分镜 `watch-storyboard`（C-1 落地）**——用户要求把
  `dsh-video-storyboard` 的「分镜方法」用到 surfcore 刷B站板块。新命令：surfcore 取 720p 直链 + WBI 官方字幕 →
  调已装分镜 CLI 出「编号格 + 可寻址清单 + 音频条」；官方字幕 JSON 直接当 `transcriptFile`，不需要 ASR/yt-dlp/cookies.txt；
  插件缺失自动退回九宫格（不新增硬依赖）；唤醒 prompt 改两段式；`watch-history` 记 `source:watch-storyboard`。
  同轮把本机 ffmpeg 补到 `~/.dsh/tools/ffmpeg/bin` 并硬链接给 surfcore（`debrief` 抽帧恢复）。
  真机 E2E：`BV1w7HM6JEGa`（90s）→ 720P/字幕 29 段/9 格 1009×620/清单 9 行；新测试进 `npm test` 链。
  同一轮追加**路线 A（本机专用）**：`--download-only` 只备素材 → B站 会话直调原生 `video_storyboard` / `video_zoom`
  （图直接进上下文、按 cellId 回看）；唤醒 prompt 按工具面自适应，无原生工具时退回 C-1；QQ 守卫补第三方插件工具的
  运行期 restrict（不进安装包对账导出）。两轮改动 `test:audit` 前后逐脚本对账零新增红。
- 已完成（2026-10-26 07:10–08:05）：**全项目体检（架构 / 安全 / 残留）+ 第二轮修复**——用户要求「扫一下全局看架构是否合理、有无漏洞风险、有无残留垃圾」，
  随后要求「把问题都修了，且绝对不影响核心和语音、桌宠」。
  结论：分层合理（`src/` 纯引擎三方复用），最大单体 `src/bridge.js` 14,964 行 + 控制台 126 条路径挤在一条 if 链（**故意不动**，属会碰核心的多日重构）。
  修 6 个真问题：preset 生成物落后于源且防漂移测试**不在任何门禁**（PITFALLS #71）、共享准入判据的 **IPv6 死分支 + 空令牌等于空令牌**（#72）、
  `state/` 被当草稿纸（#73）、**隐私闸 fail-open：规则缺 `g` 导致每条规则每文件只查第一个命中**（#74，修完立刻暴露 3 条真命中）、
  `?rev=` 三处硬编码无保护、**语音包默认安装源写死本机盘符**（改相对解析，解析结果逐字相同）。
  设置页 API 与桌宠 API 的准入判据收敛成 `lib/http-guard.js` 唯一实现；桌宠 API 从"字符串包含"测试升级为 32 条行为断言。
  `state/` 50 个一次性产物（2.3MB）隔离到 `_backups/state-residue-20261026/`；`privacy-scan --strict` 从 45 截断/5.0s 变成 0 截断/0.5s。
  `test:audit` **71 → 75/75**。详见 `docs/RISK_REGISTER.md` §2026-10-26 与 `HANDOFF.md` 顶部快照。
- 已完成（2026-10-24 14:25–14:55，真机 UI 审计通过）：**设置页 IA 与项目残留清理**——人设并入角色、每页「关键设置 + 高级设置」、记忆卡 summary/details；
  顺手修 Token「只留总额度」的 `onReplace` 未定义 bug、角色页无用 detail 请求；清掉空文件/`.wtest`/旧截图、未接线的 `session-router`（隔离到 `_backups`）、核心模块未用 imports；
  真实 `bili.config.json` 的旧垃圾键 `n` 备份后删除，9 个作息窗口原样保留。审计 785 个非只读控件全通过（PITFALLS #65）。
- 已完成（2026-10-24 13:05–13:50，真机 UI 审计通过）：**设置页非只读项全量可编辑性修复**——用户反馈 B站 作息窗口加不了/删不了、输入框弹回，要求整页非只读设置都能改。
  根因是 `setPath` 收到字符串路径按字符拆成 `n.i.g.h.t...` 垃圾键（窗口 / 白名单全放行），外加记忆 B站→QQ 开关 checked 与服务端快照不同源、群列表 split/join 吞逗号；
  修法：`pathKeys()` 归一化 + 调用点数组化 + 草稿绑定 + `IdListEditor`；新增 `npm run ui:audit`（782 个可编辑控件全部通过）与契约/API 测试（PITFALLS #64）。
- 已完成（2026-10-25 19:00–20:00，真机验证文本/语音对话与主动搭话气泡）：**桌宠对话 + 目的载体（桌宠 / QQ）**——
  用户要求「载入 surfcore 之后给 pet 插件加对话：用 surfcore 的角色（人格卡 + 衰减记忆卡 + 目的机制）对话与主动搭话；
  右键可选文本/语音对话；主动搭话可在设置页选文本/语音；为避免桌宠和 QQ 同时收到，设置页可选载体；所有气泡显示文字并有回复按钮」。
  新 `plugins/surfcore/lib/pet-chat.js`（直接调 DSH `llm` + 当前角色 persona/记忆卡/目的心事；TTS 复用语音页；历史按角色；
  事件队列长轮询；用量补记 token 额度「其他」）、`pet-purpose.js`（同一个 purpose-engine / 同一份状态，载体=桌宠时接手）、
  `pet-api.js`（桌宠专用 `/dsh-surfcore/pet-api/*` 本地令牌路由；不能用 `/api/*`，会 401）、`pet/host.json` 发现文件；
  桥接 `purposeTick()`/`warmPurposeState()` 按 `purpose.carrier` 让位（30 秒内生效），桌宠离线默认回落 QQ。
  设置页新增独立「目的」栏目（载体 / 形式 / 回落 / 节奏 / 预览 / 试一次 / 对话测试）；QQ 页只留指路卡；桌宠页新增对话参数。
  桌宠工程新增 `dialog.html` / `bubble.html`、右键「文本对话 / 语音对话」、气泡「回复」按钮（按原话形式打开对话框）、
  断线重连与事件游标重置。测试 `test-pet-chat` + client contract + `npm run selftest`（含气泡/对话框截图）；坑见 PITFALLS #66/#67。
- 已完成（2026-10-25 23:00–23:45，真机回归）：**桌宠回音 / 记忆写入 / 专注模式 / 语音路由**——
  - 回音：对话框可见时语音只由对话框播，气泡只显示文字；双向暂停，隐藏窗口不自动播（PITFALLS #69）。
  - 记忆：桌宠对话以 `platform=pet` 追加 inbox，和 QQ / B站 共用同一张衰减卡；单独「桌宠（私下相处）」提示段，
    `scope=pet` 默认不进 B站；桌宠页可关；预算压力测试钉住优先级（PITFALLS #68/#70）。
  - 专注模式：右键 / 托盘 / 桌宠页开关，单一真相 `pet/focus.json`；桌宠目的 tick 与桥接自动 tick 都停（QQ 载体也停），
    手动试一次与用户主动对话不受影响。
  - 语音路由：「语音」页切本地 / 云端会写 `tts.route`，桌宠每次合成前重读；实测 local 会打到 8765、cloud 打到 8767。
  - 测试：`test-memory-card`（+2 条桌宠/预算用例）、`test-pet-chat`（+专注/记忆用例）、client contract；`test:audit` 全绿。
- 已完成（2026-10-24 12:40–12:57，夹具已验证、待真机重载）：**对话收尾判断**——用户要求「发完『嗯』之后判断这段能不能结束，可以就不回复；结束不是终止，而是合理结束 + 下次更好的开始」。
  新 `src/conversation-closure.js`（六类信号 → continue / linger / close；只给建议，不硬静音）；
  新工具 `qq_close_conversation`：不发消息、留 summary/nextOpening、保持 wakeConfig、豁免沉睡前观察；
  硬闸：对方明确提问/求助时拒绝收尾；冷却只压概率唤醒 / 回复检查 / 主动机会，@/提问/私聊不压；
  入站重开（私聊一开口、群聊直接叫到）；结束记录跨重启保留，下次唤醒带「上次收在哪」。
  测试 `test-conversation-closure` / `test-closure-wiring`（PITFALLS #63）。
- 已完成（2026-10-24 11:50–12:10，已真机重载并验证 B站 开关/单平台启动）：**平台启动开关（QQ / B站 可只开一边）**——
  用户要求「不是所有用户都想同时开 QQ 或者 B站，设置页 QQ 和 B站 分别加一个是否启动选项」，
  并把启动区优化成「一键启动 / 启动QQ / 启动B站」、人格卡不再在概览重复显示。
  新 `platforms.start.{qq,bili}`（合体层唯一真相；旧 `bridge.autoStart` 自动迁移）；
  插件加载、2 分钟自愈、一键启动、单平台按钮、保存配置全部按开关执行；关掉即停、打开即启。
  设置页 QQ / B站 页顶部各一张「是否启动」卡；概览启动卡三按钮；人格卡路径移到「人设」页（2026-10-24 清理时已并入「角色」页）。
  测试 `test-platform-start` / `test-platform-start-host` + client contract（PITFALLS #62）。
- 已完成（2026-10-24 04:20，已真机重启桥接）：**目的机制（主动找主人）**——用户要求「定期、稳定地主动找主人搭话：
  从近期 QQ+B站记忆里提炼目的，像人一样想弄明白/想做点什么，再据此分享所想🧀或向主人索取」。
  新 `src/purpose-engine.js`（纯逻辑：注意力打分 → 9 类需求 / 轻量 appraisal 情绪 / 驱动向量 →
  **目标假设**（归属：我/主人/群友/视频；置信度/价值/紧迫度/风险；反馈更新）→
  分享·索取·邀请·倾诉·好奇·追问；人格卡动机先验 / 记忆卡骨架 / 按角色隔离状态；
  排程 / 素材 / 提示词 / 回执 / 状态迁移）；
  桥接每 60 秒 tick，`state/purpose-outreach.json` 存 nextFireAt / 今日次数 / 惦记的事 / 最近说过什么，
  重启记 interrupted 不补发；`GET /api/purpose/status`、`POST /api/purpose/preview`（零副作用、令牌脱敏）、
  `POST /api/purpose/run`；设置页 QQ 页新增「主动找主人 · 目的机制」卡片（预览 / 试一次 / 状态）。
  硬闸门：安静时段 / 每日上限 / 主人正在聊 / token 额度 / 好友关系；回执 = `turn/end` + 发送记录，
  20 分钟 watchdog。测试 `test-purpose-engine` / `test-purpose-wiring`（PITFALLS #58/#59）。
- 已完成（2026-10-24 02:37）：**上线补历史消息**——用户要求「每次上线查看历史消息，防止错过群友消息，
  设置里可关、默认勾选打开」。新 `socialV2.history`（enabled/limit/maxAgeMinutes/wake/includePrivate），
  桥接启动或 QQ 账号重新上线时用 OneBot `get_group_msg_history` / `get_friend_msg_history`
  补看白名单会话，按 messageId + 时间水位去重后并入未读（`history=true`），可选主动唤醒一次；
  控制台「立即检查一次」+ 设置页开关；`src/history-catchup.js` + `scripts/test-history-catchup.mjs`（PITFALLS #57）。
- 已完成（2026-10-24 01:50）：**长文「5000 字拆 10 条」的前置拦截**——硬上限本来就有（单条 >500 字 400、
  一次最多 8 条），本轮把「先总结 1~3 句/挑重点，不要按 10 条搬运」写进唤醒提示词、429/400 错误文案、
  MCP 工具描述和 reserved2 preset，避免模型先撞墙再改；`reserved` 一代自动分条路径仍是旧行为（PITFALLS #54）。
- 进行中（2026-10-23 22:30–23:10）：
  - **每日 token 额度管理终端**——用户要求设置页可分别管 QQ / B站 每日额度（¥ 或 token 数）、
    一键设 SurfCore 总额，其他花费也算；80% 弹窗每天只第一次，后续分项不再提醒。
    新 `src/token-budget.js` + 插件 `lib/token-budget.js`（session/event 实时累计 + 启动回填）、
    桥接读当日快照做 QQ/总额闸、B站 调度器 `promptBili` 闸、设置页「Token 额度」页。
    PITFALLS #53；已热重载真机截图/接口实读，待补：跨天弹窗与 B站 真实 100% 停机现场。
- 进行中（2026-10-23 17:00–17:20）：
  - **表情语义化**——用户要求「收藏表情时编号、分情绪、写内容，聊天时情绪/内容相近就发对应的一张，
    已收藏的也补上」。新增 `sticker-semantics.js`（情绪词表 + 本地自注意力编码 + 排序）、
    条目字段 `no/emotion/emotionAlt/content/keywords`、唤醒提示【表情匹配】、收藏/备注通道带标注、
    `qq_send_sticker` 支持 `#编号`；8 张历史表情用 `scripts/tag-stickers.mjs` 看图补标注。
    待补：重启桥接 + `--apply` 写盘（PITFALLS #52）。
- 进行中（2026-10-23 13:53–14:10）：
  - **观看历史「操作」列**——用户要求看到每条看过的视频之后她做了什么（仅看/主评论/鱼群聚拢/回复/搭话）。
    新 `watch-actions.mjs` 从 `quota.json` 评论记账分类（parent 无 reply = 聚拢），合并收藏/动态，
    按时间挂到最近一次观看；`/watch-history` 返回 `actions` + 汇总；设置页新增操作列与统计。
    旧评论只有 40 字预览；当前无聚拢样本，用单测夹具覆盖。PITFALLS #46。
    顺手修 #47：`at:''` 的旧记忆被 `??` 绕过 date，回填成 `Date.now()`，原神/鸣潮永远「刚刚看过」；
    现在按 date 回填 + 日期未知标记（今天统计 18 → 17）。
- 进行中（2026-10-23 13:35–13:50）：
  - **gamefeed 去重**——用户反馈 13:34 又推看过多次的原神/鸣潮旧视频。取证：`gamefeed` 返回的
    `BV1Gdnv65ESC` / `BV14enA6uEwu` / `BV1Afpj67EQu` 都已在 `bili-memory`（看过），但
    `gamefeed.mjs` 完全没有 seen 逻辑。修法：合并 watch-history/日记/审计表/memory/收藏/反馈，
    新增 `gamefeed-picks.json`（3 天），输出排除统计；动漫/游戏区共用。PITFALLS #45。
    待补：确认用户 13:34 看到的是哪个界面（游戏动态候选/B站首页）。
- 进行中（2026-10-23 13:00–13:40）：
  - **B站 扫码登录（鱼 + 主人）**——用户要求确认抓的是主人口味、并跳过 F12 手动复制 cookie。
    确认旧实现抓的是小肥鱼 1000000003；主人 10000002 的观看历史/点赞/私密收藏需本人 cookie。
    新增 `lib/bili-qr-login.mjs`：Edge headless 打开官方登录页取二维码 + CDP 轮询 cookie；
    鱼写 `credentials.json`、主人写 `owner-credentials.json`（只读偏好，不用于发言）；
    设置页 B站 凭据卡/口味抓取都支持扫码，抓取目标可选主人/鱼/两者；`pref-scan` 支持 target。
    新增 `test-pref-scan` 目标隔离、client contract 扫码、host smoke `/bili/accounts`。
    待补：真手机扫一次 + 重启宿主后验收（PITFALLS #44）。
- 进行中（2026-10-23 12:04–12:25）：
  - **选题器去重/权重 + 一键抓取偏好**——用户反馈「总是搜到相同视频 / 只看某一个偏好」。
    根因：去重只读日记（观看历史 25 个看过的 BV 没排除）、`prefs.slice(0, 6)` 截断、
    大小写变体叠分、搜索固定 page 1；修法：`feed-core` 纯逻辑（权重/配额/轮转/去重）、
    `preferences.weights`（0~5）、`watch-history` 并入见名单、`feed-picks.json` 避开最近推过；
    新 `pref-scan` + `GET /api/preferences/scan` + 设置页「口味权重 / 一键抓取」。
    新增 `test-feed-core` / `test-pref-scan`；插件 `npm test` + audit 55/55（PITFALLS #43）。
    设置页面板已截图确认渲染；待补：重载插件后真机点一次「一键抓取」（新接口要重载才注册）。
- 进行中（2026-10-23 08:35–11:25）：
  - **早安问候可靠性（11:26–11:40）**——用户反馈 08:00 没发出去。三个原因：08:00:00 重启导致排到明天、
    reserved2 纯文本不自动发、目标当时不是好友（result=16）。修法：补发/重试排程 + `state/greetings.json`
    + reserved2 强制真调发送工具（带令牌）+ 好友预检并私聊告知管理员。新增 `test-greeting`（PITFALLS #41）。
  - **跨平台互认（11:06–11:25）**——用户 5 条需求：转发聊天记录被说成 B站 内容 / QQ 侧认自己主页（确认已 OK）/
    B站 侧认自己的 QQ 资料卡 / 未来跨平台策略 / 微博下线。做法：`src/self-identity.js` 单一自我卡 +
    `formatForwardResponse` 平台标签 + 每轮【来源判断】+ B站 唤醒自我锚点（QQ 号打码）；策略见
    `docs/guides/CROSS_PLATFORM_IDENTITY.md`；微博占位移除、贴吧保留（PITFALLS #40）。
  - **QQ 人的黑名单（10:34–10:45）**——用户要求「白名单底下加黑名单，不响应黑名单中的人，无论什么群」。
    `allowed()` 只有会话粒度（群号/私聊对象），拦不住白名单群里的某个成员 ⇒ 新增 `deny.users`
    + `senderBlocked()`，拦截点放在 `handleIncoming()` 最前面（不入库/不记忆/不唤醒），拍一拍同步拦；
    设置页白名单卡片下方新增「QQ 黑名单（人/群/私聊）」卡片；旧控制台保存白名单时保留 `users`。
    新增 `test-blacklist`（PITFALLS #39）。**真机首测填错档**（填进了「仅拦私聊」，群里当然还回）——
    已移进 `deny.users`、启动时清掉他的未读/上下文积压、错档时给红字提示与一键迁移；仍需用户再发一条真消息确认。
  - **B站 每日分享 → 自己的动态（09:37–09:50）**——
    默认 `share.via=dynamic`；新增 `share-dynamic`：`findVideoDynamic` + `createForward` 转发视频卡片，
    找不到卡片默认拒绝（`--allow-text` 才退文字）；和四类动态共用 `daily-dynamic.json`，
    至少隔 30 分钟；占分享额度/7 天判重（PITFALLS #35）。新增 `test-share-dynamic`。
  - **鱼群聚拢占主动评论额度（09:37–09:50）**——`comment.mjs` 新增 `FISH_GATHER`，
    聚拢回复走 comment（30/天）而非 reply（50/天）；别人再回这层楼仍走 reply（PITFALLS #36）。
  - **每次醒来强制聚拢（10:00–10:10）**——`forceGather` 默认开：没有满足条件的鱼楼也从鱼楼里选
    回复最少/最新的一条回，仍占主动评论额度；`--no-force-gather` 可关；唤醒 4.7 改成每次醒来至少一条
    主动评论（PITFALLS #37）。
  - **生物钟 C 模式（10:21–10:40）**——9×3=27 与 12 上限冲突；新增一天 slots 排程：
    每窗至少 1、全天 ≤12、质量加餐、相邻 ≥20 分钟、skip 只轻醒当前 slot、超窗 missed；
    修掉 skip 结束全天/重掷、计划白占、晚到 4h39、相邻 1 分钟。新增 `test-night-schedule`
    （PITFALLS #38）。
  - **设置页点赞历史（11:49–12:00）**——成功点赞写 `likeLog`（昵称/BV/评论摘要/rpid/时间），
    状态卡新增「点赞历史」；旧 rpid 记录回填真实昵称（PITFALLS #42）。
  - **B站 会话权限 + QQ/B站 鱼群记录（08:35–09:20）**——
    `bili-whale-*` 会话在 `%USERPROFILE%` 用 workspace-write 会因 `WRITE_OWNER` 起不了命令、卡审批；
    新增 `agent.sandbox`（默认 danger-full-access），调度器在 session/created、tick、ensureSession 三处用
    `ctx.permissionPresets.set()` 自动切换，并加「修复会话权限」按钮（PITFALLS #31）。
    QQ 鱼群每次新触发写入 `social-v2.json.fishGuardLog`（重启保留），设置页 QQ 页顶部新增
    「QQ 鱼群保护 · 最近触发」卡（PITFALLS #32）。
    B站 每次 auto 评论/独立点赞的判定写入 `fish-guard.json.fishGuardLog`（30 天/50 条），
    B站 状态卡新增「最近鱼群检查」（PITFALLS #33）。
    鱼群识别放宽：发送者名字**包含「肥鱼」**（位置不限）或**最后一个字是「鱼」**都算
    （`nameContains:['肥鱼']` + `nameSuffixes:['肥鱼','fish','鱼']`；群名判断不放宽），
    真实配置已同步（PITFALLS #34）。
    鱼群判定再支持用户自定义**开头 / 中间 / 结尾**三组词（`namePrefixes` 新增；任一命中即算鱼，
    设置页 QQ/B站 各三组输入；不写死 DSH/吃白饭，群名判断不变）（PITFALLS #48）。
    另修 list/times 输入吞逗号：新增 `ListInput`，输入中允许逗号、失焦规范化（PITFALLS #49）。
  - **Token 防爆破（15:01–15:20）**——新增 `socialV2.tokenGuard`：单会话每日唤醒上限
    （群 20 / 私聊 10）、两次苏醒 ≥2 分钟、每次醒来最多发 8 条、被 @ 可越过 2 分钟间隔立即醒（每日/花费仍生效）、近 24h 花费 ≤¥8；
    鱼群守则先拦、Token 闸后拦；新增 `test-token-guard`（PITFALLS #50）。
  - **设置卡补齐（15:30–15:40）**——Token 7 项可调；衰减卡默认无上限（`maxChars=0`），
    新增 `warnChars=60000` 只告警；chat `onlineShare=0.4`（60% 不看群）标注为 chat-only，
    reserved2 不用（PITFALLS #51）。
    新增 `test-scheduler-permission` / `test-qq-fish-guard`，`test-fish-guard` 覆盖 B站 记录与鱼名规则。
- 进行中（2026-10-23 08:10–09:00）：
  - **鱼群守则修复 + 观看历史（08:10–09:00）**——B站 评论采样补登录态（游客态只回 0~3 条，
    导致点赞目标永远是 0，见 PITFALLS #30）；点赞失败落盘、状态卡、独立 `fish-guard like --bvid`；
    设置页新增「观看历史」页，`debrief` / `watch-video` 写当前角色 `watch-history.jsonl`，
    旧记录从 `bili-memory.json` 补。新增 `test-watch-history`，扩展 `test-fish-guard` / client contract。
    QQ 侧修 chat/reserved 直呼 bypass 与冷却文案。
- 进行中（2026-10-23 05:10–08:20）：
  - **角色人格系统（07:40–08:20）**——每个角色一个目录包（人格卡 + 衰减/全量记忆卡 + B站 行为账本 + 快照）；
    设置页新增「角色」页：新建（可导入人格卡/记忆卡/全量记忆）、加载、立即存档、12 槽自动存档/回档、归档删除。
    加载别的角色会先把旧角色存档，停桥接/生物钟、重置会话、换 `current.json`（epoch+1）再重启；
    B站 工具链按当前角色解析账本路径，cookie/表情包仍全局。旧数据自动迁移成第一个角色（旧目录保留）。
    新增 `test-character-store` / `test-bili-state-paths` / `test-character-api`；插件 `npm test` + audit 全绿（PITFALLS #29）。
  - **QQ 白名单可见可编辑（07:14–07:40）**——`allow.groups` / `allow.private` 以前埋在 QQ 页折叠的
    「白名单与权限」组里；现在 QQ 标签页顶部常驻「QQ 白名单（群 / 人）」卡片：分栏输入、计数、
    chip 单个删除、管理员缺失一键加入、全放行红色警告。原组改成「黑名单（高级）」。
    插件 `npm test` + 真机截图通过（PITFALLS #28）。
  - **产品化去作者名（06:15–06:45）**——设置页、分享/搭话提示词、记忆卡结构标题、默认配置里的
    「角色名 / 主人名 / B站账号名」全部改成通用称呼（角色 / 主人 / 管理员 / 你）或从用户配置读取；
    名字只保留在角色卡与记忆卡/运行数据里。`persona.file` 默认留空并自动发现 `roles/*.md`。
    代码 + 单测完成（PITFALLS #26），`test:audit` / `test:regressions` / 插件 `npm test` 全绿。
  - **定时分享可见性**——用户反馈「设置页看不到定时分享」。分享段挪到 B站 页顶部、默认展开、
    标题写人话，加「立即分享一次」；QQ 页加指路。已完成（截图验收）。
  - **分享形式三次试错，最终定文本链接（PITFALLS #22/#24）**：
    小程序卡（`get_mini_app_ark`）→ 点开「小程序已下架」；手拼 `structmsg` → QQ 换字
    「发送者版本过低」；往 ARK 注入 `qqdocurl`/`scene` → **QQ 静默丢消息**（历史里不存在）。
    用户自己发的 B站 官方分享卡能打开（更新小程序资源后），说明小程序没下架，是 SnowLuma 生成的
    `url` 无效且 ARK 签名不可改。**默认改成纯文本「【B站】标题 + 链接」**，
    `share.cardMode` 三态 `text`（默认）/ `miniapp`（opt-in）/ `off`；旧 `card:true`/`'link'` 收敛到 `text`。
  - **05:51 真机验证 + P0 修复**：「立即分享一次」点了没发——代理 POST 没带 `application/json`，
    桥接 415（PITFALLS #23）。`callBridge` 改为非 GET 一律发 JSON（无参数发 `{}`），UI 常驻 ✓/✗。
    直接调桥接验证 `sent=3`（当时的卡片后来证实显示不了，见上一条）。
  - **待办**：重启 QQ 桥接让 `text` 生效 → 07:00 真机看「标题 + 链接」+ 短评。
- 进行中（2026-10-22）：
  - **SurfCore 正式制作第一项：管理员身份（QQ ⇄ B站 同一个人）**——设置页两个标签页顶部统一卡片，
    保存时投影到 `ownerQQ` / `bili.owner`，QQ 与 B站 提示词注入「对管理员温柔、绝不回嘴」；
    代码与单测完成，**DSH 已于 14:26 重启，宿主代码生效**。
  - **对齐表「称呼」（14:35，14:45 补单边）**——给群友指定 QQ 号 + B站 UID + 称呼，以后两边只叫这个；
    **只有 QQ 或只有 B站 也能填**；QQ 简报按 ID 匹配（仅设了称呼时带号），B站 简报仍不带 QQ 号。代码 + 集成测试完成，**待重启 DSH 生效**。
  - **记忆卡（15:10–15:55）**——B站账号的长期记忆：角色卡管人设、记忆卡管经历；
    B站冲浪 + QQ 聊天 + 和主人互动都进同一张衰减卡（平台模块），重要度评分、每日模糊/遗忘、80/90/100% 容量告警与压缩、
    QQ/B站 双端注入；另有**全量记忆卡**（所有记忆永久清晰、只存档、不生成 prompt、不常驻），
    默认 10GB 软上限（0=不限）、append-only JSONL + stats，供以后搜索/召回。
    设置页顶部明确标注“当前提示词加载：衰减记忆卡”，全量卡单独面板标“未加载到提示词”。
    多选记忆支持两条独立路径：任意 ≥2 条**合并为一个事件**（可置顶），或主人记录**设为初次相遇**（单条/多条合并）。
    单测 `test-memory-card` / 接线 `test-memory-card-wiring` / 插件集成 `test-memory-card-api` 全绿；
    **待重启 DSH 生效**（宿主侧新代码 + 桥接重启后开始收 QQ inbox）。
  - **B站额度/四类动态/QQ 分享可编辑（16:36–17:05）**——四本账额度从硬编码搬进 `bili.config.json.limits`，
    四类动态（开关/时段/字数/前缀/间隔）搬进 `dynamics`，B站 页顶部显示“今天用了多少”，
    底部接上 `biliBridge.share/dynamics`（QQ 视频分享，保存后重启桥接）；
    同时修 P0：19 位动态 id 精度截断 + `business 17` 误当视频 → 动态回复记错账。
    `npm test` 全绿，契约/精度/快照单测新增；**待重启 DSH + 真机点设置页验证**。
  - DSH 会话日志护栏（字节补丁 + 退出后自动换入）——**代码完成，等下次重启验证**。
  - 插件清理逻辑「硬删除 → 隔离」——代码完成，待重启生效。
  - 工程纪律文档（AGENTS/ROADMAP/PITFALLS/HANDOFF/RISK_REGISTER）——本次新增。

## 3. 路线候选（收益 / 成本 / 风险 / 回滚）

> 每次只挑一行做；开工前把该行的四列补全再动手。收益写「用户能感知的变化」，不要写「重构了 X」。

| 候选 | 收益 | 成本 | 风险 | 回滚 |
| --- | --- | --- | --- | --- |
| A. 会话日志自愈（插件启动时扫描身份错位并隔离） | 补丁失效（DSH 升级）时仍有兜底 | 中（需 zstd 解码或调用 DSH 内部 API） | 低（只读+隔离） | 删脚本即回退 |
| B. 控制台「健康自检」页（服务/端口/权限/备份一览） | 出问题不用再手工排查 27 分钟 | 中 | 低 | 页面隐藏即可 |
| C. 群聊图片/表情的可访问性兜底（CDN 失败重试与降级） | 掉图率下降 | 中 | 低 | 开关回退 |
| D. 文档自动化校验（README 版本/端口/命令与代码一致） | 防「文档比代码旧」 | 低 | 极低 | 删除校验脚本 |
| E. 多平台适配（贴吧 extension 落地；微博已明确不做，2026-10-23 移除占位） | 新场景 | 高 | 中（权限面扩大） | 保持 manifest 关闭 |

## 4. 人工决策点（我往往想不到最优路线，这些必须由用户拍板）

- 优先级取舍（A~E 先做哪个）。
- 涉及**对外发布/发送**的能力（新平台、主动私信、群管理动作）。
- 任何会**改变数据存放位置**的迁移。
- 安全边界的放宽（新模式、新工具面、白名单扩大）。
- 版本号与 Release 节奏。

**已拍板记录：2026-11-06 工具场景放宽（安全边界放宽，用户书面确认）**

| 问题 | 用户选择 |
| --- | --- |
| 放开范围 | **全部放开**：本地执行 10 工具（含 `subagent_codex`）+ 好友申请 2 工具 + 群管理（禁言/改别人名片）+ 跨场合投递 |
| 审批失败语义 | **fail-closed**：模型审批超时/不可用/解析失败 → 拒绝执行并告知模型理由（`failClosed` 写死 true） |
| 主人私聊里的本机工具 | **保持现状**：私聊不跑模型审批，DSH 沙箱升权的人工审批照旧（只有 owner 能回） |
| 生效模式 | **仅 `reserved2`**；chat/reserved（冻结）/closed-agent 行为完全不变 |
| 附带承认 | 模型审批是**启发式**安全层，不替代硬边界（真实 sender 归因 + 工具白名单 + 发送白名单）；主人在触发回合里仍可能被群友的注入内容污染，缓解见 `PITFALLS.md` #103、`SECURITY_BASELINE.md` §三 R12/R13 |

> 这条决策改变了 M2 的表述：从「群友物理上碰不到本机」改为「群友无法直接触发特权工具；只有 ownerQQ 本人触发的回合
> 临时拥有本机能力且逐次模型审批」。回滚开关 `socialV2.toolApproval.enabled=false`。

**已拍板记录：2026-11-08 消息撤回（安全边界放宽，用户书面确认）**

| 问题 | 用户选择 |
| --- | --- |
| 放开范围 | **撤回消息按普通工具处理**：不进「主人本人触发的回合」授权、不进 `qq-owner-approval` 内部模型审批；群友触发的回合里也能撤她自己发的消息，**模型自己判断**什么时候撤 |
| 撤别人的消息 | 仅群聊；机器人必须是该群 `admin`/`owner`（自验角色，取不到 fail-closed）；只在该消息**明显违规**（广告/刷屏/辱骂/违法）或**主人本人明确要求**时做；群友单纯让她撤别人的（尤其只对那个群友有利）不当枪；**群主消息撤不了** |
| 保留的硬闸 | 仅 `reserved2`、会话令牌/白名单/工具开关、AI 暂停、只能撤当前会话消息、约 2 分钟窗口（`windowMs`）、每小时上限（`maxPerHour`）、一次一条、私聊不能撤对方 |
| 控制台 UI | 本轮**不做**开关（改 `config.json` 需重启桥接才生效；回滚开关 `socialV2.messageRecall.enabled=false` / `socialV2.tools.recallMessage=false`） |
| 附带承认 | 「该不该撤」交给模型判断，属**启发式**放宽：机器人是群管理员时可能被群内容诱导撤回他人消息（残余风险记 `SECURITY_BASELINE.md` §三 R14；缓解 = preset 第 23 条口径 + 窗口/频率/归属硬闸） |

> 这条决策改变了「特权工具」清单的表述：`qq_recall_message` 是**普通工具**，不在三类特权工具（本地/账号级/群管理）里。

## 5. 已放弃 / 回滚过的路线（记录为什么，避免重走）

| 路线 | 放弃原因 | 结论 |
| --- | --- | --- |
| 直接 `fs.rmSync` 清理旧工作区 | 不可逆，误删即事故（2026-10-22） | 改为 rename 到隔离区 |
| 从 guard 日志读 DSH token | DSH 0.1.7 起 token 只在内存 | 改离线铸造 Cookie |
| 硬编码 `127.0.0.1:3080` | 端口会漂移（实测 48994/57981） | 统一 `discoverDshBaseUrl()` |
| 用文本工具直接读会话日志判断损坏 | zstd 压缩，头部在压缩帧内 | 必须解码后再判断 |
