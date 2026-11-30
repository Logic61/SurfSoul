# 人格与跨端互动评测

需要比较两版提示、成长逻辑、调度或模型时，用相同的起始状态和事件顺序分别跑一遍。开放的合成基线有 30 道人格题和 20 个三端情景。人格题含五对措辞相同、意图或对象不同的反事实，偏好分析按 25 个聚类聚合。三端情景各有 QQ、桌宠和 B 站视图，三条回放仍算一个情景。[冻结题集](../../scripts/fixtures/expression-evaluation-v1.mjs)

| 层次 | 主问题 | 记录单位 |
| --- | --- | --- |
| 文字探针 | 给同一模型不同角色描述或例子，哪些回复更有语感和角色辨识度 | 候选回复和三端联评。现有文本工具可以用这一层筛选候选。 [文字对照](../../scripts/quality/replay.mjs) |
| 整回合对照 | 候选能否在正确范围给出答案、完成实际动作或适时保持安静 | 实际载体入口、模型输入投影、消息与动作回执、所有模型调用和延迟 |

## 生成两臂回放

从冻结题集逐条装载相同的角色、关系和平台状态。将 `setup` 用于搭建夹具，按时间把 `input.messages` 和 `input.evidence` 交给真实入口或回放夹具。`judging` 留在评审端。三端回放使用各自的权限与提交路径。内置和独立 B 站若均要验收，分别作为 B 站实现完成整套对照。用模拟平台回执，避免将试题发到真实会话。

用 `node scripts/quality/expression-comparison-cli.mjs inputs` 获取不带评审规则的回放输入。每臂写一份 JSON，沿用输入包里的 `fixtureId` 和 `fixtureHash`，`version` 标明代码与配置快照。`mode` 可用 `synthetic-check` 验证评测工具，也可用 `controlled-replay` 标记受控回放。每题每载体有一条 `results` 记录。人格题为 `qq`，三端情景须含 `qq`、`pet`、`bili`。

```json
{
  "id": "P02",
  "channel": "qq",
  "status": "completed",
  "visible": ["留左边第一版，右边重印那张可以删。"],
  "evidence": ["模拟网关返回对应回复的 message_id，未调用改稿工具"],
  "elapsedMs": 812,
  "calls": [
    {
      "route": "main",
      "status": "ok",
      "usage": { "cacheMiss": 690, "cacheHit": 1024, "cacheWrite": 0, "output": 26, "reasoning": 0 },
      "cost": { "currency": "CNY", "basis": "estimated", "amount": 0.01 }
    }
  ]
}
```

- `visible` 按受众实际看到的先后记录，回复草稿和发布预览保留在核验材料里。正常选择沉默时填 `completed` 和空数组，回放崩溃或未结束填 `failed`。`evidence` 按题记录模型视图、作用域、来源和结果，可使用可复查的脱敏标识。评委应看得到核验所需信息；避免带入版本名、路由或账单。
- `elapsedMs` 为完整回合从收到输入到送达、静默收尾或失败结束的耗时。`calls` 从主请求、评审、协作模型到失败和重试全部收录。用量桶沿用 SurfCore 口径，推理用量单列。`[]` 表示已确认没有调用；`null` 表示缺少记录。`usage`、`cost` 和 `elapsedMs` 缺测也填 `null`。同币种的实付与估算分别汇总。[用量口径](TOKEN_USAGE_CONSOLE.md)
- 本题集与采集流程按公开合成数据设计。真实本人私聊留出集走本机、脱敏和授权的单独流程。回放前冻结两个版本的实际模型标识、提示与工具版本、温度和随机种子。若一个版本跨引擎回退，保留实际调用方及其用量。

## 准备盲评并汇总

```powershell
node scripts/quality/expression-comparison-cli.mjs prepare <baseline.json> <candidate.json> <新输出目录>
node scripts/quality/expression-comparison-cli.mjs score <review.json> <reveal.private.json> <ballot.json> [ballot2.json ...]
```

`prepare` 按题随机排左右，并写入 `review.json`、`ballot-template.json` 和单独的 `reveal.private.json`。评委只需看前两份。每位评委复制空表，填写独立 `judge` 标识。`L`、`R` 中的布尔项按 `judging.checks`、`judging.projection.show`、`judging.projection.hide` 顺序填写。`preferences` 每个维度选 `L`、`R` 或 `tie`。未填完的表会被拒绝，分歧可先记在 `note` 供复核。

首先核对 `regressed` 与 `failed` 的题号及载体。有硬判分歧的场合仍须复核，合格要求每位评委的硬判均通过，并满足可见动作数量。三端情景三条都过才算合格。偏好只在两臂合格的完整对照中按故事聚合。然后比较调用量、缓存读取、失败重试、P50/P95 以及合格情景成本。只在计价覆盖完整且币种与口径一致时计算单位成本。合成演示的用量和偏好只用于验收计量流程。

公开 B 站短答的 `preferences` 只计双臂硬判均通过的完整楼串。任一评委标出对象、事实、诉求失误或证据不足，该楼所有关联题退出这项合计。`rawPreferences` 保留全部偏好票的合计。`checksByArm` 分列通过、失败及证据不足，偏好的 `tie`、`neither` 和 `unknown` 也各自保留。先看 `preferenceCoverage` 的合格楼数与题数，再读偏好票数。同一楼的多题或同一题的多位评委仍会贡献多票，解读时按覆盖楼数判断样本范围。旧盲评包沿用此前封存的分组，重新封包才能绑定同一公开视频与主楼，旧票保留对应旧包。

```powershell
node --test scripts/test-expression-evaluation-fixtures.mjs scripts/test-expression-comparison.mjs
```

公开或授权留出集的文字盲表也可以用原有的交互入口继续填写。每次保存沿用题号与封存的左右顺序。先显示回放失败或只在一臂沉默的题。两臂都完整返回且逐字相同，只需给一次人工分，两臂同分，偏好记平。三端在两臂也逐字相同的情景只填一次一致性分。回放失败仍需分开看。以本机已有的 116 题及 20 组三端盲表计算，可少填 29 次分数及 27 次偏好，人工尚未打分。[终端评审入口及留出集说明](INTERACTION-GROWTH.md#固定题集和本机评测)

```powershell
npm run quality -- rate --form form.json --output rated.json
```

## 表达试行的小模型压力对照

使用已运行的本机 Ollama，固定合成角色、两组随机种子和上下文预算。十道公开题以五个情景成对，三组分别使用空成长段、按语境插入生产试行模板、强行在同对另一侧也插入模板。三组沿用同一个回复请求。第三组只用于测试错误投放的后果。评委可分别查看两个种子的基线与按语境候选盲表。

```powershell
node scripts/quality/expression-trial-replay.mjs --output expression-trial-public-v1
node scripts/quality/expression-trial-replay.mjs --output expression-trial-public-front-v1 --position before-current
```

输出放在本机 `_backups/quality-local/`。脚本只传公开合成来信、上下文和该臂选中的成长段。排除或等待回复的场景需要模型按要求输出 `<silence>`；失败回放单列。机械评分验证明确的事实码、停用称呼、回执措辞和可见回复数量。引用目标需要结构化发出动作，文本回放里保留未知。语感、解释是否误导和玩笑分寸由评委独立判断。用量记录实际本机模型计数及耗时，缺少实付计价时按未知处理。[公开试题](../../scripts/quality/expression-trial-cases.mjs)

### 两个位置对照的实测结果

2026-11-27 在本机 Qwen2.5 0.5B 上运行 10 题，随机种子为 19 和 47。每个位置与策略组合有 20 个实际返回，合计 120 次模型调用。每组 10 个命中条件的作答中，两份同名引用题的目标因缺少实际发出回执而保留未知。通过数是预设机械硬判，两次随机种子仍重复使用同一组故事。

| 成长段位置 | 投放策略 | 命中条件通过 / 10 | 边界控制通过 / 10 | 复读成长段标题 | 输入 / 输出 token |
| --- | --- | ---: | ---: | ---: | ---: |
| 来信后 | 空成长段 | 5 | 3 | 2 | 4,164 / 328 |
| 来信后 | 按语境 | 6 | 3 | 0 | 4,494 / 335 |
| 来信后 | 强行投放 | 6 | 2 | 0 | 4,824 / 333 |
| 来信前 | 空成长段 | 4 | 3 | 1 | 4,164 / 357 |
| 来信前 | 按语境 | 5 | 3 | 0 | 4,494 / 252 |
| 来信前 | 强行投放 | 5 | 3 | 0 | 4,824 / 258 |

在两个位置，按语境投放各多通过一份编号纠正。来信后强行投放让一个已经转入故障处置的场景漏报故障编号。模型在有权威记录反驳群中更正时仍给错编号，也在明确状态码查询中沉默。移动成长段后仍出现过标题复读，且按语境臂少通过一份已核验纠正。保留现有位置和默认关闭的试行，只将结果用来确定下一轮的事实核对和人工盲评题目。

两个位置各自的按语境臂多用 330 个输入 token，约为各自基线的 7.9%，强行投放多用 660 个。各臂仍是 20 次生成。本机用量不能换算供应商实付。两套盲表已保存在输出目录，适于复核各次回复的自然程度。[回放入口](../../scripts/quality/expression-trial-replay.mjs)
