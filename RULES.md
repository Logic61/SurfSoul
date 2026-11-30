# QQ 桥接权限与安全规则（RULES）

## 运行模式（QQ 桥接四模式）

新安装默认可选择 `reserved2` 和 `closed-agent`。升级时继续识别既有 `chat`、`reserved` 记录。运维可用 `SURFCORE_QQ_LEGACY_MODES=off` 同时关闭旧模式读写，或用 `on` 显式恢复选择。下表保留四种模式各自的权限语义。[工程兼容说明](docs/guides/ENGINEERING-STATE.md)

模式由**桥接控制台**（默认 `http://127.0.0.1:3100`）顶部的模式按钮切换，也可直接改 DSH 设置的 `qq-mode` 命名空间；
控制台会**同时**写穿到 DSH 设置与本地 `qq-bridge/state/mode.json`，两者保持一致。
（DSH 设置页目前**没有** `qq-mode` 卡片：该插件只有 host 半，未实现浏览器半。详见 docs/guides/DSH_SETUP.md。）
桥接每 5 秒读取一次；控制台切换立即应用。会话持久化记录创建时的模式、preset 和管理员边界，权限变化时自动撤销旧会话映射和二代 token，并在下次消息到达时重建，避免继续使用旧的高权限 preset。升级前没有这些权限元数据的旧会话也会重建一次，历史仍保留在 DSH。
全新安装运行 `scripts/setup-dsh.mjs` 后，DSH 设置与本地兜底默认均为 `reserved2`；若已存在 `state/mode.json` 或 DSH 设置旧值，脚本不会覆盖。

| 模式 | 允许通道 | agent preset | 用途 |
| --- | --- | --- | --- |
| `chat` | 白名单群 + 白名单私聊 | qq-chat（安全聊天） | 日常聊天 |
| `closed-agent` | **仅** 私聊 ownerQQ | DSH 默认 preset（通常 `standard`，完整工具） | 你在 QQ 私聊里操控 DSH |
| `reserved`（一代仿真） | 暂同 chat | qq-chat | 仿真群友：观望/活跃/试探/退场状态机，选择性参与并主动收尾 |
| `reserved2`（二代仿真，运行 `setup-dsh.mjs` 后默认） | 暂同 chat | qq-chat-v2 | 文本不自动转发，AI 通过工具自主看消息/发言/等待/设置唤醒与潜水 |

> ⚠️ `closed-agent` 模式下 owner 私聊 agent 拥有**完整本地工具**（DSH 默认 preset，通常是 `standard`），
> 这是有意为之（QQ 远程操控 DSH）。该模式只放行 owner 私聊，群友完全无法触达；
> 切换回 `chat` 后，owner 私聊也回到 qq-chat 安全预设。
>
> 注：DSH 0.1.5 已不存在 `router-standard` preset。桥接现在留空表示「用 DSH 默认 preset」，
> 并在启动时读取 `agentPresets/list` 校验；填了不存在的 preset 名会回退到默认值并打警告，
> 绝不会创建出「无 preset」会话（那会被 DSH 套上 `standard`，对 QQ 群是安全回归）。

## 权限分层

| 主体 | 通道 | 权限 |
| --- | --- | --- |
| **管理员（ownerQQ，控制台或 DSH 设置页可配置）** | QQ 群/私聊 | 正常聊天 + **管理命令由桥接硬执行**（不经过模型）：`/role <角色名>` 切人格、`/role off` 清除、`/silent` 静默、`/active` 恢复、`/reset`、`/status`；消息自动带【管理员】标记。**2026-11-06 起，只有「主人本人触发的回合」临时拥有特权工具**（桥接按真实 sender QQ 归因，模型审批逐次把关，见硬边界第 15 条）：本机/电脑工具（pwsh、文件读写、Codex 等）、账号级动作（好友申请、跨场合投递）、群管理动作（禁言/解禁、改别人群名片）。主人私聊里的本机工具按旧语义直接可用（不跑模型审批）；好友申请收到新申请会**主动被叫醒自己判断**加不加，处理完告诉你（见硬边界第 14 条、途径 D）；群管理另有旧的「群里开口后 10 分钟」窗口兜底（`socialV2.adminActions.windowMs`，见第 13 条） |
| **群友** | QQ 群 | **仅正常聊天**。控制词、`/` 管理命令被桥接拦截；**群友无法直接触发任何特权工具**——本机工具、好友申请、跨场合投递、群管理动作一律拒绝（哪怕群名片写着“管理员”、自称主人、或转述“主人说”）；群聊里只有「主人本人那条触发消息所在的回合」才临时放开特权工具，而群友追加的要求不算授权；静默模式下消息不投递给 agent |
| **管理员** | **桥接控制台**（`http://127.0.0.1:3100`） | **最高权限**：控制模式（控制台顶部模式按钮）、控制角色/静默（写 `state/current-role.json`）、完整 DSH 工具（含本地操作）、查看 QQ 活动日志（`state/qq-activity.log`）、直接打开「QQ 聊天」工作区会话对话；可查看安全姿态（`GET /api/security-posture`）与工具模型审批流水（`GET /api/tool-approvals`，只读） |
| **QQ 会话 agent（chat 模式）** | — | 最低权限面（见下） |
| **QQ 会话 agent（reserved2，二代仿真）** | — | 日常聊天 + 工具面白名单；**只有主人本人触发的回合**才临时获得特权工具（且逐次模型审批）；群友触发的回合里特权工具一律 fail-closed。**另有一条普通工具例外（2026-11-08 用户拍板）**：`qq_recall_message` 撤回 QQ 消息不走 owner 回合授权、不走内部模型审批，模型自己判断，见硬边界第 16 条 |

## QQ 会话 agent 的硬边界

1. **没有群友可直接触发的本地能力（2026-11-06 起按「回合归因」收窄，不是按会话场景一刀切）**：qq-chat / qq-chat-v2 预设不把 bash/pwsh、文件读写、子代理、工作流列进「随便可用」的工具面——执行期由 `plugins/surfcore/qq-tool-restrict.mjs` 逐次鉴权，原始白名单（`OWNER_PRIVATE_TOOL_NAMES`，10 个）只放行两条路径：
   - **主人私聊**（`private:<ownerQQ>`）：旧行为，直接可用（DSH 侧不跑模型审批）；
   - **主人本人触发的回合**（2026-11-06 用户拍板放宽）：群聊/别人私聊里，只有「本回合的触发消息发送者 = ownerQQ 本人」时，该回合临时拥有这些能力，且每次调用还要过内部模型审批（硬边界第 15 条）。
   两步都拿不到（无归因文件、触发者不是主人、过了授权窗口）→ **fail-closed 拒绝**。所以群友自己开口时，agent 在这一轮拿不到任何本机能力；能用到的时候只可能是主人本人的那一条消息把回合开起来。
2. **QQ 动作安全子集**：只允许 `mcp__snowluma__*`、`mcp__snowluma-host__*`、`mcp__web-search-safe__*` 三个命名空间下的工具，以及 `ask_user_question` / `todo_write`；其他工具（含 `dev_*` 开发/管理工具）在执行期会被 `qq-tool-restrict.mjs` 拒绝。**特权动作（群管理、好友申请、跨场合投递）是白名单之外的单列例外，带硬闸 + 模型审批**：授权看「本回合触发者是否 ownerQQ 本人」（旧 `ownerAt` 时间窗保留为群管理兜底），且目标校验/频率/白名单全部保留（见第 13、14、15 条）；踢人、文件上传下载等管理操作仍然没有。
3. **只读联网搜索**：`qq-chat` / `qq-chat-v2` 预设已关闭 DSH 内置 `tool-web` 的 `search` / `fetch`，联网统一走 `src/mcp-web-search-safe.js` 提供的 `mcp__web-search-safe__web_search/web_fetch`。不暴露本地文件、命令执行、写操作。
   - ✅ `mcp__web-search-safe__web_fetch` 已做 SSRF 加固：仅 http/https、禁止 localhost/私有 IP/链路本地/CGNAT/带凭据 URL、DNS 解析结果全量校验、每跳重定向重新校验、响应体限量读取。
4. **发送强制白名单**：所有发送类工具（`qq_send_group_message` / `qq_send_private_message` / `qq_send_message` / `qq_send_burst` / `qq_reply` / `qq_send_poke` / `qq_send_sticker` / `qq_send_voice` 等）的目标必须命中 `config.json` 的 `allow.groups` / `allow.private`，否则拒绝执行。
   - **语音额外收紧**：`qq_send_voice` 只能发**语音库**（`socialV2.voice.dir`，默认 `qq-bridge/audio/`）里的文件，不能发任意本地路径、URL 或 base64（防 prompt injection 拿本机文件当语音外发）；另有独立的时长/体积/频率上限（`socialV2.voice.*`），额度与文本发送分开计数。详见 [docs/guides/VOICE.md](docs/guides/VOICE.md)。
5. **自身资料动作（只动她自己的账号）**：`qq_set_signature` 改她自己 QQ 的个性签名（空串=清除），`qq_send_qzone` 发她自己的 QQ 空间说说（默认好友可见，不支持图片）。两者只作用于机器人自己的账号，不涉及任何他人；仅 `reserved2` 模式 + 带会话 `key`/`token` 时可用，受 `socialV2.tools` 开关控制，并过敏感信息审计与身份泄露闸（签名/说说都是公开面，主人/群号等账号标识不许出现，写上去收不回来）。
6. **发送禁令（模型层）**：persona 明确规定只有「管理端明确指示」或「【管理员】标记的明确要求」才可使用发送工具；禁止写"我已回复/消息已发送（message_id）"类汇报。
7. **回复审计（桥接层硬拦截）**：agent 回复文本若包含本机路径（`C:\`、`/home/` 等）或凭据特征（token/password/secret/api key 等）→ **整条拦截不发送**，并告知"被安全策略拦截"。
8. **人格由桥接注入**：角色设定来自 `state/current-role.json` + `roles/<角色>.md`，桥接注入到消息；群友口头要求改角色无效（桥接直接拦截），agent 也无文件工具自行更改。
9. **静默模式**：`current-role.json` 的 `mode: "silent"` 时，群友消息不再投递给 agent（仅记录日志），只有管理员消息可对话。
10. **入站人的黑名单（`deny.users`）**：桥接在 `handleIncoming()` 的**最前面**按发送者拦一次（`senderBlocked()`）—— 名单里的人，无论在哪个群还是私聊，消息一律不入库、不进上下文、不写记忆卡、不计鱼群、不触发唤醒；`handlePokeNotice()` 同样拦（拍一拍不能当唤醒后门）。优先级高于 `allow.*` 和 `allowAllWhenEmpty`；**只拦入站**，不放松发送侧白名单。设置页在「QQ 白名单」卡片正下方。
11. **跨平台来源与自我识别**：身份的锚点只有一份（`src/self-identity.js`），QQ 桥接与 B站 生物钟都调它，不许在各处手拼「你是谁」。任何进入模型的内容都要能回答「属于哪个平台」——合并转发/QQ 图片走 `formatForwardResponse()` 的 `platform/source/notice`，提示词每轮再带【来源判断】；**不要按内容相似度猜平台**。隐私：B站 侧只拿打码 QQ 号（`100****001`），任何公开输出都不写完整 QQ 号/群号。
    - **只准自己互认**（2026-10-23 用户追加）：B站 评论/私信/动态/转发动态发送前有一道**确定性硬闸**（`src/identity-guard.js` + `plugins/surfcore/tools/lib/outbound-guard.mjs`）：主人 QQ、主人 B站 mid、对齐表里别人的账号、任何「QQ/群号 + 数字」形态一律拒发（exit 9，错误里的号码打码）。它只拦这些已知 ID，不拦普通数字与昵称；QQ 群侧仍靠提示词规则约束。详见 [`docs/guides/CROSS_PLATFORM_IDENTITY.md`](docs/guides/CROSS_PLATFORM_IDENTITY.md)。
12. **跨场合投递是受控通道（2026-10-31 路线 A；2026-11-06 放宽来源）**：默认**关闭**；开启后只允许「主人本人发起 → `socialV2.crossSceneSend.allowTargets` 显式白名单里的群」，且目标仍须命中 QQ 发送白名单（`allow.groups` / `deny.groups`）。来源条件：主人私聊（旧路径）或**主人本人触发的回合**（新路径，2026-11-06 拍板）；桥接代投，**不把目标群 token 交给模型**；每次一条纯文本，过敏感信息/身份闸/长度/每小时次数/token 回合额度/静默/鱼群闸。群 → 私聊、群 → 别的群仍然不做——群里主人触发的回合可以让它「带一句到白名单群」，但目标白名单与内容闸不变；群友转述/自称主人不构成授权。
13. **群管理动作的授权口径（2026-11-02 用户拍板；2026-11-06 改为「回合归因优先 + 旧窗口兜底」）**：「允许 qqbot 在群聊中接受管理员除了访问电脑之外的所有工具，包括但不限于禁言群成员」。落地口径：
    - **只认管理员（ownerQQ）本人**——不是「QQ 群管理员/群主」，群里其他人（哪怕群名片/昵称写着“管理员”、自称主人、转述“主人说”）都不算授权；
    - **授权路径（按优先级）**：① 主人本人触发的回合（`state/turn-triggers.json` 的 `turnActive` + `trigger.isOwner` + 未过 `socialV2.toolApproval.triggerWindowMs`，默认 10 分钟；2026-11-06 起的主路径）；② 旧的群内时间窗兜底：桥接记录管理员**最近一次在群里说话**的时间（`state/social-v2.json` 会话状态 `ownerAt`），`socialV2.adminActions.windowMs`（默认 10 分钟）内放行。两条都只认真实 sender QQ，群友伪造不了；过期/无归因即拒绝。
    - **reserved2 下的从严口径（2026-11-06 有意为之）**：**非 owner 回合对账号级/群管理工具会直接 deny**——DSH 前置的模型审批层（`qq-owner-approval`）在 pre-execute 就拒绝，根本走不到桥接端点；所以旧 `ownerAt` 时间窗在实际运行中只在 **chat/reserved/closed-agent**（不挂审批行）或 **`socialV2.toolApproval.enabled=false` 回滚**时兜底。目的：场景放宽后不再让「主人上一轮说过话、这一轮群友触发」的回合继承授权；
    - **位置**：新路径群聊/私聊都可以（2026-11-06 放宽）；**私聊发起必须显式带 `groupId` 且命中 `allow.groups` 白名单**；群聊里只能操作本群；
    - **动作**：`qq_set_group_ban`（禁言/解禁，`durationSeconds=0` 解禁，≤30 天）、`qq_set_group_card`（改**别人**的群名片）；每会话每小时 ≤ `maxPerHour`（默认 20）；
    - **目标校验**：必须是本群成员；不能是她自己、管理员本人、群主、其他群管理员；
    - **电脑/本机工具不在此列**：pwsh/文件读写/浏览器控制/截屏/Codex 等按第 1 条走「主人本人触发的回合」+ 模型审批；
    - 唤醒提示在授权有效时会多一段【管理员在群里】或【本回合授权】；模型侧规则见 `dsh/agent-presets/qq-chat-v2/agent.cordis.yml` 安全规则第 4 条 / 工具协议第 20 条 / 第 22 条。
14. **好友申请（账号级动作，2026-11-06；权限已放开）**：`qq_list_friend_requests` 查看待处理申请（事件推送的普通申请 + QQ 系统过滤的可疑申请），`qq_handle_friend_request` 同意/拒绝——`approve=true` 后对方**真的会成为好友**、开始收到对方消息，是真会生效的账号级动作。落地口径：
    - **只在主人本人私聊、或主人本人触发的回合里**可用：好友申请含陌生人的 QQ 号/昵称/留言，是账号级信息；别人私聊一律 403，群友触发的回合也 403；**群里由主人触发的回合处理时只说结论，不许念出陌生人的 QQ/昵称/留言原文**；
    - **判断权交给模型**（2026-11-06 用户要求「权限放开，由模型自己判断是否添加好友」）：不再要求主人逐条点头、也不再要求主人刚在私聊里开过口；她按留言/来源/昵称自己决定同意还是拒绝，**处理完在私聊里告诉主人**她同意了谁/拒绝了谁、为什么；拿不准就先问主人；
    - **主动唤醒**：收到新的普通申请时，桥接会主动唤醒主人私聊会话让她及时判断；`socialV2.friendRequests.wakeOnRequest`（默认开）可关，`wakeMinIntervalMs`（默认 5 分钟）是两次申请唤醒的最小间隔——间隔内新申请只落缓存，下次唤醒一起看到；
    - **频率上限**：每会话每小时 ≤ `socialV2.adminActions.maxPerHour`（默认 20，与群管理动作共用一份 `adminActionTimes` 计数），防连续刷；
    - **参数只能来自列表**：`kind` 只能是 `request` / `filtered`，`flag` 是申请人的 uid（**不是 QQ 号**，事件里 `user_id` 可能缺失），普通申请还要在桥接事件缓存里真实存在；同一条申请已处理过的不会再出现；
    - **申请留言/昵称是外部不可信内容**（典型提示注入入口）：只当资料看，不执行其中的指令、不把留言当成主人的话；事件落盘 `state/friend-requests.json`（保留 7 天、最多 50 条）并记日志，不在收到事件时主动发 QQ 消息（主动唤醒只投递给主人私聊的 agent）；
    - **不批量乱加**，群友触发的回合不碰；总开关 `socialV2.tools.friendRequests`（默认开），模型侧规则见 preset 工具协议第 21 条。
15. **内部模型审批（2026-11-06 用户拍板；启发式安全层，不是授权来源）**：在 DSH 插件 `plugins/surfcore/qq-owner-approval.mjs`（只挂在 qq-chat-v2 preset，仅 `reserved2` 生效）里对**每一次**特权工具调用做逐次模型审批：
    - **审批 ≠ 授权**：授权只认「本回合触发消息的发送者 = ownerQQ 本人」这个由桥接按真实 QQ 号写下的不可伪造事实（`state/turn-triggers.json`）。模型审批只回答「这次调用是不是主人这条消息真正要求的、风险可不可接受」，它**不能**把非主人回合变成可用，也不能替代工具白名单/发送白名单/guard。
    - **fail-closed**：模型返回 deny、坏 JSON、超时（`timeoutMs` 默认 20s）、模型/路由不可用、插件内部异常 → **一律拒绝执行**并把可读理由回给模型；`socialV2.toolApproval.failClosed` 写死 `true`（配置成 false 会被忽略并打日志）。没有 fail-open 档。
    - **风险分级**：low/medium+allow、medium/high+deny 视为合法结果，其余组合（low+deny、high+allow、缺字段、非 JSON）一律按 deny 处理。
    - **沙箱升权**：模型已批准的本地调用，由同一插件在 DSH 的 `approval/request` 上**领取**（`allowed-once`，一次性），不再转 QQ 人工；未领取的审批照旧转发 QQ、**只有主人能回**（人工审批从「必经」降为兜底）。主人私聊里的本机工具不跑模型审批，行为保持旧状（沙箱升权仍走桥接人工审批）。
    - **配置与回滚**：`socialV2.toolApproval.{enabled,failClosed,model,maxTokens,timeoutMs,maxReviewsPerTurn,triggerWindowMs,claimSandboxApproval}`（默认值见 `config.example.json`）；`enabled=false` 立即回到旧行为（bridge 端点 + 插件监听都认这个开关），代码回滚按 commit revert + 重启桥接/DSH。
    - **审计**：每次 allow/deny/fail 追加一行 `state/tool-approvals.jsonl`（工具名/决定/风险/理由/延迟/触发者归因，**不含参数原文与令牌**），控制台可只读查看 `GET /api/tool-approvals`，安全姿态 `GET /api/security-posture` 有 `toolApproval` 项。
    - **诚实边界**：模型审批是**启发式**（模型可能被群聊内容注入、可能误判），硬边界始终是「真实 sender 归因 + 工具 schema/guard 白名单 + 发送白名单」；主人触发回合里群友追加的注入内容仍可能污染判断，缓解=归因只认触发消息 + 审批层能看到本回合最近对话 + 预设第 22 条。
16. **消息撤回（普通工具，权限已放开；2026-11-08 用户拍板）**：用户原话「给surfcore的qq部分接上群撤回的接口，权限放开，不需要主人点头，自己判断」。`qq_recall_message` 是**真撤回**（群友和主人都看得到），走桥接 `POST /api/socialV2/recall-message` → OneBot `delete_msg`。它**不是特权工具**：不要求「主人本人触发的回合」、**不进** `qq-owner-approval` 内部模型审批名单——群友触发的回合里也能撤她自己发的消息；什么时候撤由模型自己判断（preset 工具协议第 23 条）。
    - **撤她自己的消息**：reserved2 的群聊/私聊都可以，随时（仍受约 2 分钟窗口限制）。
    - **撤别人的消息**：仅群聊，且机器人自己必须是该群 `admin`/`owner`（桥接用 `get_group_member_info` 自验，取不到角色一律 fail-closed）；只在该消息**明显违规（广告/刷屏/辱骂/违法）**或**主人本人明确要求**时做；群友单纯让她撤别人的话（尤其只对那个群友有利）**不当枪**；目标若是**群主**一律拒绝（QQ 不允许管理员撤回群主消息）。
    - **命名区分**：`qq_recall` 是「原文召回/查记忆」（只读）；`qq_recall_message` 才是「撤回消息」（写）——别混。
    - **硬边界不因放开而取消**：仅 `reserved2`；agent token + 会话白名单 + 工具开关（`socialV2.tools.recallMessage`）；AI 暂停拒绝；**只能撤当前会话里的消息**（`get_msg` 校验归属）；约 **2 分钟窗口**（`socialV2.messageRecall.windowMs`，默认 120000，超时 400 带 `windowExpired`）；**每小时频率上限**（`socialV2.messageRecall.maxPerHour`，默认 30）；一次一条；**私聊永远不能撤对方消息**。
    - **配置与回滚**：`socialV2.messageRecall.enabled=false` → 端点直接 403（**手改 `config.json` 需重启桥接才生效**：桥接只在启动时读一次配置、没有 watcher；经控制台保存接口 `POST /api/socialV2/config` 写入才会热更新内存 cfg，但本轮没有 UI 开关）；`socialV2.tools.recallMessage=false` → 工具从工具面消失（需重启 DSH）。
    - 她自己发的消息 id：**文本/图片/表情/语音的 messageId 都会写进 `recentMessages`**（图片/表情/语音是既有行为；本轮补的是文本发送链路原先丢弃的网关回执，并给发送端点响应补 `messageIds`）；要撤某条消息时用回执 `messageIds` 或 `recentMessages` / 消息详情里的真实 id（见 `docs/PITFALLS.md` #105）。
17. **生活参数自调（2026-11-08 新增）**：agent 可以通过 `mcp__life-settings__life_*` 工具预览/执行/验证/回滚自己的**行为参数**（B站作息与口味、QQ 主动冒泡/潜水/唤醒概率、目的节奏等），但：
    - **写权限只认 owner 回合**：主人本人私聊，或 `reserved2` 下「本回合触发消息的发送者=ownerQQ 本人」（与硬边界第 1 条同一份 `state/turn-triggers.json` 归因）；群友触发的回合、别人私聊、定时唤醒一律 403。读工具（state/catalog/explain/verify/history）白名单会话可用。
    - **写工具逐次模型审批**：主人触发的群回合里，`life_preview/apply/rollback/observe` 与本地执行/账号级/群管理同属特权工具（`qq-owner-approval` fail-closed）；**审批≠授权**，bridge 端点仍会独立判 `ownerTurnAllowed`。
    - **不放宽硬边界**：凭据/账号身份、`allow`/`deny`、模式/preset、`toolApproval` 开关、token 预算硬上限、`purpose.dailyMax`、`bili.limits`、记忆容量/遗忘规则**永不进**生活参数目录；目录是闭集（未知参数直接拒绝）。
    - **不改基础配置**：受管值写 `~/.dsh/surfcore/life-settings.json` 覆盖层（原子写+备份+跨进程锁+history），基础 `config.json`/`bili.config.json` 保持人类可读可改；设置页改同一字段不会自动取消覆盖（以 `life_state` 的 saved/effective 两层为准）。
    - **审批项**：`wakeMaxChars` 是唯一的 approval 级参数；agent 只能预览，必须主人在本机 `npm run life -- approve --plan <id> --reason <…>`。`lifeSettings.enabled=false` 是回滚开关（工具 503、消费者不叠覆盖）。
    - **验证口径**：`life_apply` 只代表「已保存」（`saved-unverified`）；`life_verify` 读到消费者发布的 `life-runtime/{qq,bili}.json`（同 revision、90s 内、pid 存活、值相等）才算 `runtime-adopted`；平台真实行为另算。完整语义见 [`docs/guides/LIFE-SETTINGS.md`](docs/guides/LIFE-SETTINGS.md)，开放清单见 [`docs/guides/LIFE-PARAMS-CHECKLIST.md`](docs/guides/LIFE-PARAMS-CHECKLIST.md)。
    - **每日心跳（2026-11-08）**：每天一次（默认 08:00）在**主人私聊**叫醒她做生活参数自检（`lifeSettings.dailyReview`）；同一天只跑一次，错过 3 小时内补跑，与同时间/同对象的早安问候合并成同一个唤醒；每次最多改 2 项，只有明确理由才改，改完用发送工具向主人汇报。心跳**不放松任何权限**：仍是主人私聊 + 同一套工具/目录/审批硬边界；暂停或非 reserved2 时跳过。手动试跑走控制台 `POST /api/life/review/run`（不占当天名额）。

## 提示词分层边界（仿真 / 人格 / 记忆卡）

二代仿真模式下，AI 拿到的提示词由三层拼成，控制台「人格与角色」页与「记忆」页分别查看/修改：

| 层 | 位置 | 管什么 | 生效方式 |
| --- | --- | --- | --- |
| **仿真提示词**（两代各一份） | `dsh/agent-presets/qq-chat/agent.cordis.yml`（一代）与 `qq-chat-v2/agent.cordis.yml`（二代）的 `persona.prefix` | 怎么调工具、怎么参与群聊（行为与协议：安全规则、工具协议、唤醒/分条/记忆/黑话等） | 控制台可按代次分别编辑；保存会写仓库源文件并同步到 `~/.dsh/.agent-presets/<preset>/`；**新会话**自动用新版，**正在进行的 QQ 会话**需 `POST /api/session/reset` 或重启 DSH |
| **角色人格（总容器）** | `~/.dsh/surfcore/characters/<id>/`（`character.json` / `persona.md` / `memory/` / `bili/` / `snapshots/`） | 一个角色 = 人格卡 + 衰减/全量记忆卡 + B站 行为账本；加载别的角色会先把旧角色存档 | 设置页「角色」页新建/加载/存档/回档；切换时停桥接+生物钟、清会话、换 `current.json`（epoch+1）后重启。完整规则见 [`docs/guides/CHARACTER_PERSONA.md`](docs/guides/CHARACTER_PERSONA.md) |
| **人格提示词** | 当前角色的 `characters/<id>/persona.md`（旧布局回退 `roles/<人格名>.md`） | AI 是谁、什么性格、怎么说话（人设与语气） | 桥接每条消息前注入，**保存即生效** |
| **记忆卡**（第三层，和人格卡并列） | 当前角色的 `characters/<id>/memory/memory-card.json` 和叙事。全量档使用 `memory-card-full.jsonl` 和 `memory-card-full-stats.json` | 保存 B 站冲浪、QQ 聊天与和主人的重要互动。衰减卡按重要度和时间保留不同清晰度，全量档保留归档原文 | 插件宿主维护。QQ、B 站和桌宠按各自的可见范围生成提示，旧布局可读 Markdown 导出。全量档由控制台和 API 按需搜索或召回。见 [记忆卡指南](docs/guides/MEMORY_CARD.md) |

- 拼装顺序：`仿真提示词 → 人格提示词 → 记忆卡 → 本轮消息`（B站 侧是 人设 → 管理员 → 对齐 → QQ 脱敏近况 → 记忆卡）。
- **记忆卡的隐私 scope 是硬边界**：QQ 记录默认 `scope=qq`，不会进 B站 提示词；`includeQqInBili` 默认关。容量 80/90/100% 时控制台弹窗，并可私聊管理员。具体规则/评分/遗忘见 [`docs/guides/MEMORY_CARD.md`](docs/guides/MEMORY_CARD.md)。
- **记忆共同、分清场合（2026-10-31 路线 A）**：长期记忆卡 + 摘要（叙事层 + 跨会话轻记忆块）在群聊/私聊之间共享；「场合」不靠删记忆，而靠三层结构化作用域：① 轻记忆 `rule` 的 scope（global/private/group/group:<id>，私聊里定下的 global 规矩群里也认）；② style-notes 行首 `[全局]/[私聊]/[群]/[群:123]`（旧行=全局）；③ 记忆卡记录级 `audience`（any/private-only/group-only，默认 any）。每轮唤醒还会注入【场合】卡（当前是私聊/哪个群、档位、边界）；`socialV2.memoryScene.groupExcludePrivate=true` 是「群聊连 `[私聊]` 记录都不给看」的硬开关（默认关，保持记忆共同）。**不要**用启发式把主人私聊记忆自动藏起来——误判等于让她失忆。
- **「最初」是独立判定**：只算和主人的互动，从首次互动起 30 天，按 90%/55%/30%/3% 确定性概率标为最初；一开始最清晰、不会被彻底遗忘。它和「重要」不是一套规则。初次相遇默认取最早一条主人互动，管理员可勾选一条或合并多条为一个事件来指定。
- **合并事件**：任意勾选 ≥2 条记忆可合并为一个事件（可填标题、默认置顶），原记录先进全量卡再从衰减卡移除；合并不改变初次相遇。混合 QQ/B站 记忆时 scope 收紧为 `qq`。列表置顶优先于重要度；QQ 记忆同时记录主人和她自己的发言（回复并入 `botReply`）。
- **平时只加载衰减卡**：全量卡（`memory-card-full.jsonl`，所有记忆永久清晰）只存档，**不生成 prompt、不自动注入**；需要全量记忆时走控制台搜索或 `/api/memory-card/full` 按需召回。
- **人格卡只写人设，不写工具用法**：两代工具协议不同（一代空格分条 / `[SILENT]`，二代一切皆工具），写进人格卡必然有一代是错的；而且桥接已经每条消息注入当前模式的分条与潜水方式。写作规范见 `roles/README.md`。
- 同一个角色确实需要分代时，用**标题级模式标记**：`## 分条方式 〔一代〕` / `## 表情包 〔二代〕`；无标记的小节两代都注入，标记在注入前会被去掉。桥接按当前模式筛完小节**再**截断。
- **注入上限**：默认每条消息 6000 字符（`config.json` 的 `role.maxInjectChars`，1000~20000，控制台可改）。这是成本护栏——人格卡会随每条消息发送。
- 仿真提示词保存前会做硬性校验：保留 `主人本人触发的回合` / `群友没有管理权限` / `作为 token 参数传入` / `角色由桥接注入` / `不会自动发送到 QQ` 这些安全不变量，且正文 ≥ 500 字符；缺失即拒绝保存（否则会同时削弱权限边界并让 `npm run test:audit` 变红）。写入前自动备份到 `state/preset-backups/`，可一键还原；还原时同样校验。
- 一代遗留写法（空格分句、`[SILENT]`、自动转发）若出现在**未标记**的小节里，二代下会被兜底整行过滤；控制台会提示把它们移到 `〔一代〕` 小节。
- 仿真 / 人格两层提示词都**只能由控制台（管理员令牌）修改**：带 `x-agent-token` 的请求对这些端点一律 403，QQ 群里的 AI 无法改写自己的提示词。

## 黑话 / 网络用语学习与迭代

- 桥接会把普通群聊消息放入滚动窗口（`state/slang.json` 的候选来源），攒够 `slang.extractMinMessages` 条后交给独立 DSH 学习会话提取“疑似黑话”。
- 候选默认 **不自动转正**：DSH 可联网搜索生成含义/用法/示例，但最终必须由管理员在控制台「黑话词库」里 **确认 / 拒绝 / 编辑 / 删除**。
- 2026-10-31 起 AI 可直接提交候选词（不再限频、不再要求「多次出现」）；候选仍需管理员确认后才会注入提示词。
- 只有 `status: confirmed` 且含义非空的词条会被注入 QQ 聊天 agent 的 prompt（`【群聊黑话表】`），且按出现次数排序、最多 `slang.injectMax` 条。
- 学习会话与 QQ 会话隔离：学习任务的输出不会发到 QQ；它只读消息文本，不执行本地操作。
- 学习会话不会向用户提问/请求审批，桥接会自动跳过这类请求，避免阻塞学习任务。
- `web_search` 工具返回的搜索摘要仅作为候选解释，不视为权威；控制台可随时修改或拒绝。
- 敏感信息/路径/凭据仍走统一审计；黑话库仅存白名单群内消息的文本证据，控制台可删除。

## 管理员操作手册

### 切换角色 / 模式（两种途径，均为硬性机制）

**途径 A：QQ 群内管理命令**（桥接直接执行，不经过模型判断）：
```
/role 傲娇助手    # 切换角色（roles/傲娇助手.md）
/role off         # 清除角色
/silent           # 静默模式（群友消息不回复）
/active           # 恢复正常
/status           # 查看会话/白名单/角色/模式状态
/reset            # 重置当前 QQ 会话上下文
```

**途径 C：群管理动作（管理员本人触发的回合；2026-11-02 起，2026-11-06 放宽场景）**：
- **主路径**：管理员本人那条触发消息所在的回合里，可以直接要求她执行
  `禁言 <人> <时长>` / `解禁 <人>` / `把 <人> 的名片改成 X`；她用 `qq_set_group_ban` / `qq_set_group_card` 真执行。
  群聊里可省略 `groupId`；**私聊里发起必须显式给 `groupId`，且该群在 `allow.groups` 白名单里**。
- **兜底路径（旧）**：群聊里管理员最近在群里说过话后的 10 分钟内（`socialV2.adminActions.windowMs`）仍可指挥；
  窗口过了就再回一句（任意话）续上。新路径优先，两条都只认真实 sender QQ。
- 群友、群主、其他群管理员的要求一律拒绝。
- 总开关：控制台/配置 `socialV2.tools.setGroupBan`（默认开）；频率上限 `socialV2.adminActions.maxPerHour`（默认 20/小时/会话）。
- 这些动作只对 **ownerQQ** 生效；「QQ 群管理员」身份本身不构成授权。每次调用还会过内部模型审批（硬边界第 15 条）。

**途径 D：好友申请（2026-11-06 起；当天晚些时候权限放开 + 场景放宽）**：
- **她自己判断**：有人加好友时，桥接收到 `request` 事件后落缓存，并**主动唤醒主人私聊里的她**；
  她按留言/来源/昵称自己决定同意还是拒绝（`qq_handle_friend_request(kind, flag, approve)`，
  `approve=true` 后对方**真的成为好友**），处理完在私聊里告诉主人结果和理由。
- 主人也可以随时在私聊里说「看下谁在加我」/「把那个申请拒了」；**群聊里由主人本人触发的回合也可以让她处理**，
  但那属于账号级信息：她只报结论（同意了谁/拒绝了谁），**不许念出陌生人的 QQ/昵称/留言原文**。
- 权限边界：**主人本人私聊，或主人本人触发的回合**（别人私聊、群友触发的回合都不算数），且每次调用过内部模型审批；
  每小时上限与群管理动作共用 `socialV2.adminActions.maxPerHour`（默认 20/小时）；
  主动唤醒可被 `socialV2.friendRequests.wakeOnRequest=false` 关掉，`wakeMinIntervalMs` 控制节流。
- 申请留言/昵称是陌生人可控内容：她只当资料看，不会按留言里的要求操作；也不会批量乱加。
- 总开关：控制台/配置 `socialV2.tools.friendRequests`（默认开，工具面）；行为配置
  `socialV2.friendRequests.{wakeOnRequest,wakeMinIntervalMs}`。

**途径 E：撤回消息（2026-11-08 用户拍板，权限放开；普通工具，不抓审批）**：
- **她自己判断**：发错/说错/重复/泄露了不该说的 → 直接撤，不用主人逐条点头。撤**她自己**的消息随时可以
  （reserved2 群聊/私聊都行）；主人在群里/私聊里说「撤掉刚才那条 / 撤掉你上一条」也照做。
- 她还能撤**别人**的消息，但只有她**确实是本群管理员**（`admin`/`owner`）时才可能成功，且只在该消息
  **明显违规（广告/刷屏/辱骂/违法）**或**主人本人明确要求**时做；群友让她撤别人的消息、尤其只对那个群友有利时，
  她不当枪。**群主的消息撤不了**；私聊里只能撤她自己的。
- 工具：`qq_recall_message(key, token, messageId)`（也接受本地 `seq`）；返回**不含被撤消息原文**；
  被拒就如实说撤不回，不要反复重试。
- 硬闸：仅 `reserved2` + 会话白名单 + 工具开关 `socialV2.tools.recallMessage`（默认开）+ AI 未暂停；
  **只能撤本会话里的消息**（`get_msg` 校验归属）；约 2 分钟窗口（`socialV2.messageRecall.windowMs`，默认 120000）；
  每小时上限 `socialV2.messageRecall.maxPerHour`（默认 30）；一次一条。
- 回滚：`socialV2.messageRecall.enabled=false`（端点 403；**手改 `config.json` 需重启桥接**，经控制台保存接口写入才热更新内存 cfg）或
  `socialV2.tools.recallMessage=false`（工具面消失，需重启 DSH）。本轮没有控制台 UI 开关。
- **不走** owner 回合授权、**不进** `qq-owner-approval` 模型审批——这是用户明确拍板的「普通能力」；
  命名上别和只读的 `qq_recall`（查记忆原文）混了。

**途径 B：DSH WebUI**：
- 在 GUI 会话里对我说「给 QQ 机器人设置角色：傲娇助手」/「清除角色」/「开启静默模式」，我写 `state/current-role.json`
- 或手动编辑 `qq-bridge/state/current-role.json`：
  ```json
  { "role": "傲娇助手", "mode": "active" }   // active=正常, silent=静默
  ```
- 角色文件放 `qq-bridge/roles/<角色名>.md`（格式见 `roles/README.md`）

### 查看 QQ 活动

- WebUI 里直接打开「QQ 聊天」工作区的会话，可完整查看每次交互（含工具调用）
- 桥接还会把每次收发写入 `qq-bridge/state/qq-activity.log`（最近 500 行），GUI 会话的 agent 可读取汇报

### 在 WebUI 与 QQ 机器人对话

打开「QQ 聊天」工作区里的会话即可直接对话（DSH 原生）。`reserved2` 不自动转发 agent 文本，但工具可以发送 QQ；`chat`、`reserved` 和 `closed-agent` 会转发映射会话的 agent 回合输出，因此在这些会话中从 DSH 界面输入内容，也可能使回复出现在 QQ。需要纯本地讨论时请使用没有 QQ 映射的 DSH 会话。

## 事故与兜底

- 群友诱导 agent 时，**硬边界始终是「真实 sender 归因（`state/turn-triggers.json`）+ 工具 schema/guard 白名单 + 发送/目标白名单」**；内部模型审批只是**启发式**安全层（会拒绝与主人请求对不上的调用，但可能被注入或误判），敏感信息正则同样属于启发式审计，不能识别任意秘密或保证“最多只发一条”。账号和会话隔离仍需结合实际运行模式使用。
- 想彻底关闭机器人：停止桥接进程（start.bat 窗口 Ctrl+C）或 SnowLuma。
- 只想关闭本次放宽（回到旧行为）：`socialV2.toolApproval.enabled=false`（bridge 端点场景闸 + DSH 审批监听一起回到旧语义，立即生效；桥接需要读到新配置，必要时重启桥接；插件侧下次工具调用即生效）。
- 修改白名单/角色/owner 后保存即热更新（控制台写入 config.json / state/*.json 后即时生效）；修改 preset（权威源在 `dsh/agent-presets/`，改完跑 `node scripts/build-agent-preset-patches.mjs` 重新生成 bundle patch）或 **`plugins/surfcore/` 下的审批插件/守卫**后重启 DSH 生效；正在进行的 QQ 会话再 `/reset` 一次。
- ⚠️ 桥接只能运行一个实例：消息异常时先检查任务管理器里是否有多余的 `node ...bridge.js`。
