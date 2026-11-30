# 带工具调用的助手怎么按整条对话评测（#1427 调研）

问题：业界（τ-bench / τ²-bench、BFCL、When2Call、Anthropic / OpenAI 评测指南）怎么给带工具调用的助手做整条对话的评测？
重点：工具有没有调、顺序对不对怎么判；pass^k 怎么算、k 取多少；「多余追问」怎么定义和计数；模型当裁判时怎么控成本和稳定性。
最后一节给出可直接用于 `scripts/eval-requirements/score.ts` 的打分规则草案。

调研日期：2026-11-30。只用一手资料（论文、官方文档、官方仓库源码），每条结论后标来源。

## 背景：我们漏了什么

- 现在的计划模式评测（`scripts/eval-requirements/score.ts` 的 `runPlanCase`）不跑助手循环，而是直接让模型输出一份计划 JSON，用 `validatePlan` 解析出 `mode` 跟 `plan-modes.ts` 的标注比对，只看模式这一列（`correct: mode === expected`）。
- 线上助手走的是 `app/.server/assistant/loop.ts` 的 `assistantTurn`：模型自己决定调不调 `catalog_search` / `validate_plan`，返回 `{ reply, toolsUsed, plan?, workbenchSql?, choices? }`。
- 所以有两类失败评测看不到：(1) 助手根本没调 `validate_plan`，就没有计划卡片；(2) 需求明确，助手却多问了一句澄清。两类都是**轨迹 / 对话层面**的失败，单次输出的打分看不出来。

## 1. 工具有没有调、顺序对不对

### 业界做法：以结果（终态）为主，工具检查只做"必须包含"，一般不卡顺序

- **τ-bench**：奖励 `r = r_action × r_output`，取值 0/1。`r_action` 看对话结束时数据库是否等于标注的目标状态；`r_output` 看助手回给用户的话里有没有包含必需信息（子串匹配）。论文也承认 r=1 是成功的必要而非充分条件，比如没拿到用户明确确认就动手这类违反策略的情况照样能拿 1。来源：https://arxiv.org/html/2406.12045
- **τ²-bench**（官方仓库 `docs/evaluation.md`）：
  - `reward_basis` 默认是 `[DB, COMMUNICATE]`，最终奖励是各项**相乘**。
  - 任务里的 `actions` 只是"**一条**参考轨迹"，用来在全新环境里重放出目标 DB 状态；别的轨迹只要终态等价也算过。
  - 只有在 `reward_basis` 显式包含 `ACTION` 时才要求轨迹匹配，文档原话是"只在你确信 `actions` 列举的是唯一可接受轨迹时才用"。
  - `COMMUNICATE` 默认用语义 LLM 裁判判断该说的有没有说，也可以退回子串匹配。
  - `NL_ASSERTION` 是 LLM 判断的自然语言断言，仍在实验阶段。
  - 来源：https://github.com/sierra-research/tau2-bench/blob/main/docs/evaluation.md
- **τ²-bench 的 ACTION 匹配语义**（源码）：
  - `_check_actions` 对每个参考动作在模型的全部工具调用里找有没有匹配的。这是**无序的包含检查**，多出来的调用不扣分。
  - `Action.compare_with_tool_call` 先比工具名；参数默认全比，设了 `compare_args` 就只比这几个参数。
  - 另有诊断用的 `partial_action_reward`（m/n），按读 / 写工具分开统计，不进排行榜分数。
  - 来源：https://github.com/sierra-research/tau2-bench/blob/main/src/tau2/evaluator/evaluator_action.py ，https://github.com/sierra-research/tau2-bench/blob/main/src/tau2/data_model/tasks.py
- **BFCL v3 多轮**：每轮结束同时做两种检查，所有轮次都通过才算对。
  - **状态检查**：比对后端状态，管写和删。
  - **响应检查**：模型的执行路径要把"最小可行执行路径"作为**子集**包含进来，允许多余调用、允许走不同轨迹，管只读请求。
  - 来源：https://gorilla.cs.berkeley.edu/blogs/13_bfcl_v3_multi_turn.html
- **Anthropic《Demystifying evals for AI agents》**：
  - "通常更好的做法是给 agent 产出的东西打分，而不是它走的路径。"
  - 要求固定步骤顺序"太死板，测试会很脆"。
  - 可以检查必需的工具有没有用、参数对不对。
  - 来源：https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents
- **OpenAI 评测最佳实践**：agent 评测分三类，选没选对工具（tool selection）、参数对不对（data precision，参数通常从对话历史里抽取）、该不该交接（handoff）。来源：https://developers.openai.com/api/docs/guides/evaluation-best-practices 。另有 trace grading 用来给整条轨迹打结构化标签、定位错误：https://developers.openai.com/api/docs/guides/trace-grading

### 结论

- **主判据放在可验证的终态**。在我们这里就是本轮返回里有没有一份结构合法的 `plan`，以及 `plan.mode` 对不对。终态天然就把"调了 `validate_plan`"包含进去了：没调就没有 `plan`。
- **工具检查用"必须包含"**，即 τ²-bench `ACTION` / BFCL 那种子集匹配：按工具名匹配，参数只比关键几个（相当于 `compare_args`）。多出来的调用不扣分。
- **顺序只在有因果依赖时检查**。例如 `validate_plan` 只认本轮检索到的条目，所以"先 `catalog_search`、后 `validate_plan`"已经由工具本身保证。评测里不必再单独卡顺序，免得误伤合法的变体路径。
- 工具调用次数、修正次数作为**诊断指标**单独报告，不进通过 / 不通过的判定。这对应 τ²-bench 的做法：`partial_action_reward` 不进排行榜分数。

## 2. pass^k 怎么算、k 取多少

- 定义（τ-bench）：每个任务跑 n 次，其中 c 次成功，`pass^k = E_task[ C(c,k) / C(n,k) ]`。这是"k 次独立试验全部成功"概率的无偏估计，再对所有任务求平均。来源：https://arxiv.org/html/2406.12045
- 对照：pass@k 是"k 次里至少一次成功"。k=1 时两者相等；k 越大，pass@k 越接近 1，pass^k 越往下走。面向用户、看重一致性的 agent 应该看 pass^k。来源：Anthropic 同上文。
- τ-bench 的 k 取值：主结果每任务至少跑 3 次，重点报 pass^1 和 pass^8（gpt-4o 在 retail 上 pass^8 < 25%）；难度分析里每任务跑了 ≥40 次。agent 温度 0，用户模拟器温度 1.0。来源同上。
- τ²-bench 实现：`pass_hat_k(num_trials, success_count, k)`，要求 n ≥ k；文档示例用 `num_trials=3`。来源：https://github.com/sierra-research/tau2-bench/blob/main/src/tau2/metrics/agent_metrics.py ，https://github.com/sierra-research/tau2-bench/blob/main/docs/running_simulations.md
- Anthropic 没给固定次数，只强调"同一任务这次过了下次可能挂"，所以要多次试验。如果很多次试验（比如 pass@100）都是 0%，通常说明任务本身有问题，而不是 agent 不行。

**建议**：每条用例跑 n=4，日常报 pass^1（就是平均成功率）和 pass^4（n=k 时就是"四次全过"的比例）；发布前或改提示词时 n=8，报 pass^8。成本吃紧时可以先 n=3，报 pass^1 和 pass^3。

## 3. 「多余追问」怎么定义和计数

一手资料里没有现成的"over-asking 率"指标。相关做法有两个：

- **When2Call**（NVIDIA，NAACL 2025）：每个问题把助手的行为归到四类之一，直接回答 / 调工具 / 追问 / 说做不到，按标注算混淆矩阵和 macro F1。
  - 从混淆矩阵派生出几种幻觉率："工具幻觉"是没提供工具却选了调用；"参数幻觉"是该追问时却直接调了工具。
  - 论文提到了"该答却去追问"这种错误，但没给它单独命名一个指标，只能从混淆矩阵里读出来。
  - 闭源模型由 LLM 裁判（GPT-4-Turbo）把自由回答**分类**到四类，而不是让裁判打分。
  - 来源：https://arxiv.org/html/2504.18851
- **BFCL v3** 有 missing-parameter 类别：缺关键信息时模型"应当请求澄清而不是做无根据的假设"。追问没有单独计分，就是一轮没有函数调用，照样走后续的状态 / 响应检查。来源：BFCL 博客同上。

**我们的定义（由上面推出，供采纳）**：

- 每条用例标注期望行为 `expected ∈ {clarify, act}`：`mode=clarify` 的用例期望追问，其他模式期望直接出计划。
- 把助手这一轮的实际行为归类：
  - `asked`：没有合法 `plan`，回复是向用户提问；或者 `plan.mode === 'clarify'`；或者返回了 `choices`。
  - `acted`：有合法 `plan`，且模式不是 clarify。
  - `none`：既没提问也没计划，比如只回了一段解释。归为失败。
- 计数：
  - **多余追问率** = 期望 act 却 asked 的次数 / 期望 act 的用例数。对应 When2Call 混淆矩阵里"该行动却追问"那一格。
  - **漏追问率** = 期望 clarify 却 acted 的次数 / 期望 clarify 的用例数。对应 When2Call 的参数幻觉。
  - 两个都报，因为单压其中一个，另一个就会反弹。
- 判"回复是不是在提问"：
  - 优先用结构化信号：`plan.mode`、`choices`、有没有 `plan`。这些是代码判定，零成本、确定。
  - 只有剩下没法判的自由文本，才交给 LLM 裁判做四选一分类（When2Call 的做法）。不让裁判打分。

## 4. 模型当裁判：成本与稳定性

- **能用代码判的就不用模型**：
  - Anthropic 的建议是优先自动化、结构化的打分（选择题、字符串匹配、代码判定），其次才是 LLM 判定；量比质重要。
  - 判定模型最好和被测模型不同。
  - 来源：https://platform.claude.com/docs/en/test-and-evaluate/develop-tests
- **裁判的输出要具体**：
  - 只输出 correct/incorrect 或 1–5 分；rubric 写清楚、写成可判定的规则；让裁判先推理（开 thinking）再给分。来源同上。
  - OpenAI 的建议：优先用 pass/fail 或成对比较，LLM 更擅长区分而不是打绝对分；先推理再打分；控制回答长度，模型偏好长回答；注意位置偏差。来源：OpenAI 最佳实践同上。
- **每个维度用一个独立的裁判**，并给裁判留 "Unknown" 出口，减少编造的判定。来源：Anthropic《Demystifying evals》。
- **校准**：
  - LLM 裁判要和人工判定对齐。MT-Bench 论文里 GPT-4 裁判与人类的一致率超过 80%，和人与人之间的一致率相当。论文同时列出位置偏差、啰嗦偏差、偏袒自己这几种偏差。
  - 做法：先用强模型当裁判，验证和人工标注一致后，再去优化成本和延迟。
  - 来源：https://arxiv.org/abs/2306.05685 ，OpenAI 最佳实践。
- τ²-bench 的做法也可以参考：COMMUNICATE 和 NL 断言用一个**固定版本**的语义裁判；体验类裁判（`tau2 judges`）"不改变任务奖励"，只做诊断。来源：τ²-bench README https://github.com/sierra-research/tau2-bench

**给我们的落地**：

- 裁判只用来给"无结构信号的回复"分类（追问 / 解释 / 拒绝 / 其他）。温度设 0，模型版本固定。
- 裁判结果按"回复文本的哈希 + 裁判提示词版本"缓存，同一份回复不重复判。
- 首批抽 30 条人工复核，一致率达到 90% 以上再放开用。
- 裁判结果不进 pass/fail 主判据，只进多余追问率 / 漏追问率这两个行为指标。

## 5. 可直接采用的打分规则草案

评测改为跑真实助手循环（`assistantTurn`，或者抽出一个不依赖 HTTP 的同源入口），每条用例跑 n 次（默认 4），每次单轮：

| 检查 | 判定方式 | 进 pass/fail |
|---|---|---|
| C1 出计划 | `expected ≠ clarify/unsupported` 时，返回里必须有结构合法的 `plan`；`toolsUsed` 必须包含 `validate_plan`（无序包含，不限次数和顺序） | 是 |
| C2 模式正确 | `plan.mode === expected`（沿用 `plan-modes.ts`） | 是 |
| C3 该问才问 | 按第 3 节归类：期望 act 却 asked 记为多余追问；期望 clarify 却 acted 记为漏追问 | 是（任一种都判失败） |
| C4 计划合格 | `planOk(check)`（版本 / 口径 / 可加性） | 是，与现在的"合格率"一致 |
| D1 工具次数、修正次数、是否到 MAX_TOOL_CALLS 上限 | 代码统计 | 否，诊断用 |
| D2 无结构回复的分类 | LLM 裁判四选一，带 Unknown 选项 | 否，只进行为指标 |

- 单次成功 = C1 ∧ C2 ∧ C3 ∧ C4，各项相乘，和 τ²-bench 的 `reward_basis` 一样。
- 汇总报告这几项：
  - pass^1、pass^k（k=n）；
  - 多余追问率、漏追问率；
  - 未出计划率，就是 C1 失败的比例，专门对应"没调 validate_plan"这个问题；
  - 每条用例的 c/n。
- 多轮场景（澄清后补充信息、沿用上一轮计划 `reuse_result`）可以后续再做：用脚本化的固定用户回复代替 LLM 用户模拟器，减少随机性。τ-bench 用的是温度 1.0 的 LLM 用户模拟器，随机性正是它的方差来源之一。
