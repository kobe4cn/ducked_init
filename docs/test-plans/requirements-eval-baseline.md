# 需求评测基线（`pnpm eval:requirements`）

#318 起的现状基线，供语义检索后面各票（#316 的子票）对比。用 `pnpm eval:requirements` 重跑，结果 JSON 在 `scripts/eval-requirements/out/`（不提交），分组表直接从输出里复制。

- 日期：2026-11-02
- 提交：4212f8b（加上 #318 的改动；检索与追问只依赖黄金集与 `search()`，#318 没有改它们）
- 模型：起草用 qwen-plus（DashScope 兼容接口），2026-11-04 在 3fdf890（#367 之后）连跑 5 次
- 检索与追问：2026-11-04 #393 起改用 `rank()`（检索投影上的多路召回 + RRF 融合，固定目录补了 GMV、沉睡、购买频次、PV、地区、VIP 的别名）后重跑；#383 加上依赖展开（需求有时间窗口或维度词时补时间字段、关系与维度字段，排序前去掉能力说明的投影行）后再重跑；起草的数字还是 3fdf890 上的

调参看调参集，验收集（`golden.ts` 的 `HOLDOUT`，每类 2 条）只在验收时看。Recall@20 现在是确定性 `rank()` 的数，与 `test/retrieval-golden.test.ts` 的汇总一致（42 条，41 条有候选，合计 0.9634）；以后有 embedding / 重排时才会不同。追问按服务端的歧义判定 `judgeAmbiguity()` 算（ADR-0047，#398）。计划模式要跑模型，下面两张表只在合计行填 qwen-plus 3 次的区间，分组数与 qwen4-max 的对比见「计划模式（qwen-plus，跑 3 次）」。
- 计划模式、开关对比与起草：2026-11-28 在 98562cf7 上由 S6 验收（AI-E1–E4）重跑，qwen-plus 3 次（第 1 次在开关对比段崩溃，见 #1322，起草只有后 2 次的数）、qwen4-max 3 次，都走 DashScope 兼容接口；embedding 用 text-embedding-v4，经抓包代理把每批拆成 10 条才跑通（#1322）
- 检索与追问的表：2026-11-24 #1210 后重算追问两列（d 类不再计入应追问，Recall@20 不变）；此前 2026-11-24 #1192 后重算（黄金集加了 consumption-amount、member-revenue-365d 两条 a 类，固定目录加了不写说明的 revenue_365d；`rank()` 加度量说法模式）。

## 检索与追问

### 调参集（34 条）

| 失败类型 | 条数 | Recall@20 | 追问正确率 | 应追问召回 | 首次合格率 | 修正后合格率 | 模式正确率 |
|---|---|---|---|---|---|---|---|
| a | 11 | 100.0% | 90.9% | 0.0% | 见下 | 见下 | 见下 |
| b | 15 | 100.0% | 100.0% | 100.0% | 见下 | 见下 | 见下 |
| c | 5 | 90.0% | 80.0% | 50.0% | 见下 | 见下 | 见下 |
| d | 3 | 66.7% | 100.0% | — | 见下 | 见下 | 见下 |
| 合计 | 34 | 95.6% | 94.1% | 71.4% | 94.1%–97.1% | 100.0% | 29.4%–38.2% |

### 验收集（8 条）

| 失败类型 | 条数 | Recall@20 | 追问正确率 | 应追问召回 | 首次合格率 | 修正后合格率 | 模式正确率 |
|---|---|---|---|---|---|---|---|
| a | 2 | 100.0% | 100.0% | — | 见下 | 见下 | 见下 |
| b | 2 | 100.0% | 100.0% | 100.0% | 见下 | 见下 | 见下 |
| c | 2 | 100.0% | 100.0% | 100.0% | 见下 | 见下 | 见下 |
| d | 2 | 100.0% | 50.0% | — | 见下 | 见下 | 见下 |
| 合计 | 8 | 100.0% | 87.5% | 100.0% | 100.0% | 100.0% | 37.5% |

「—」表示组里没有应追问的条目。#1210 起期望计划模式为 unsupported 的条目（d 类全部与 viewer-amount-lineage）不算应追问：超出能力的需求该说做不到，不该追问，d 组的应追问召回因此是「—」；验收集 d 类的追问正确率 50.0% 是 revenue-yoy 判出了歧义（营收同名）但它该说做不到。#1210 之前（d 类算应追问）：调参集 d 追问正确率 0.0%、应追问召回 0.0%，合计 85.3%、50.0%；验收集 d 与合计都是 100.0%。a 类应追问召回 0.0%：consumption-amount 应追问但判不出（「消费金额」不是任何指标的名称或别名，歧义判定分不成组，记在 `KNOWN_GAPS`）。

**混合检索开关对比（AI-E3，2026-11-28，text-embedding-v4，跑 1 次）**：开向量后调参集 Recall@20 95.6% → 94.6%（−1.0pp，a 类 100.0% → 97.0%），验收集 100.0% 不变（+0.0pp），追问两列不变。现阶段看不出开向量对黄金集有帮助，不作为默认开启的依据。另两次没跑对比（不配 embedding 时评测跳过开关对比）。

#1192 之前（`rank()` 没有度量说法模式，黄金集已含两条新条目）：调参集 a 86.4%、合计 91.2%，revenue_365d 两条都没进前 20；验收集与上表相同。

#383 之前（`rank()` 不带依赖展开）：调参集合计 86.7%（a 87.0%、b 89.4%），40 条合计 0.8654；验收集与上表相同。

#393 之前（`search()`，4212f8b）：调参集合计 70.3%（b 84.4%、c 0.0%），验收集合计 71.4%（c 0.0%），40 条合计 0.7051；其余各格与上表相同。

### 计划模式（qwen-plus，跑 3 次）

2026-11-28（98562cf7）跑 qwen-plus 3 次、qwen4-max 3 次。#1226 起 `runPlanCase` 与助手共用 validate_plan 的说明（含 `PLAN_EXAMPLE`）与完整计划结构，计划不合格（`validatePlan` 的 status 是 invalid）时把校验结果回给模型，最多修正 `MAX_FIXES`（3）次、合格即停。「合格」= status 不是 invalid（追问、做不到的计划也算）；首次合格率看第 1 份计划，修正后合格率看最后一份，模式正确率按最后一份计划的 mode 与 `plan-modes.ts` 比对，三列分母都是跑过模型的条数。

```sh
LLM_BASE_URL=… LLM_MODEL=qwen-plus LLM_API_KEY=… pnpm eval:requirements   # 连跑 3 次；变量也可写进 .env
```

数字取每次输出里调参集、验收集两张表的三列（合计行），写 3 次的区间：

| 集合 | 首次合格率 | 修正后合格率 | 模式正确率 |
|---|---|---|---|
| 调参集 | 94.1%–97.1% | 100.0% | 29.4%–38.2% |
| 验收集 | 100.0% | 100.0% | 37.5% |
| 合计 | 95.2%–97.6% | 100.0% | 31.0%–38.1% |

同样的评测换 qwen4-max（AI-E4，同一 DashScope 端点）：

| 集合 | 首次合格率 | 修正后合格率 | 模式正确率 |
|---|---|---|---|
| 调参集 | 91.2%–97.1% | 100.0% | 52.9%–61.8% |
| 验收集 | 87.5%–100.0% | 100.0% | 75.0%–87.5% |
| 合计 | 90.5%–95.2% | 100.0% | 57.1%–66.7% |

**期望模式标错（#1324）**：`plan-modes.ts` 里 aov-per-order、days-since-last-order、item-revenue-30d、login-count-30d、paid-order-count-365d、revenue-by-paid-time、revenue-with-refund 这 7 条标的是 draft_definition，但固定目录里已有口径完全一致的已发布指标，应为 reuse_result；模型选复用被判错，上面的模式正确率因此偏低。按改正后的期望重数（42 条）：qwen-plus 20–23 条对，qwen4-max 31–35 条对；其中 clarify qwen-plus 0–1/9、qwen4-max 8–9/9。#1324 已按上表改正期望：6 条改标 reuse_result；item-revenue-30d 例外——目录里的 `item_revenue_30d` 不带订单状态过滤（见下文 #367 一条），与本条期望口径不同，保留 draft_definition（上句重数按 7 条全改估，各轮实际再少 1 条复用判对、draft_definition 多 1 条错），`test/eval-requirements-metrics.test.ts` 加了口径断言防再标错。不重跑模型，上面的模式正确率数字仍按旧期望测得。

**clarify 偏低的原因**：评测的计划模式只给模型检索结果，不带服务端歧义判定（`ambiguous: true` 与追问建议）；产品里助手的 `catalog_search` 会带。所以 qwen-plus 的 clarify 列比产品里悲观，不代表产品表现。

合计行由两张表的条数加权算出（调参集 34 条、验收集 8 条）。#1226 之前（评测自拼提示词、不带 `PLAN_EXAMPLE`、没有修正回合，2026-11-24 用 qwen-plus 跑一次）模式正确率只有 12.5%，大多数条目在 Schema 就失败（缺 schemaVersion、reason 为空）。

**draft_definition 类（#1227）**：有 `LLM_*` 时，评测在调参集、验收集两张表之后再打一张「计划模式（按期望模式，调参集 + 验收集）」表，每种期望模式一行（`plan-modes.ts`：draft_definition 13 条、clarify 9、unsupported 6、draft_query 5、reuse_result 9，#1324 起 6 条与目录同口径的从 draft_definition 改标 reuse_result）。取上面同样 3 次运行里 draft_definition 行的模式正确率：

| 期望模式 | 条数 | 模式正确率 | 目标 |
|---|---|---|---|
| draft_definition | 13 | qwen-plus 31.6%–36.8%，qwen4-max 31.6%–36.8%（按 #1324 改正期望前的 19 条测得，改正后 46%–54%） | ≥ 60% |

两个模型都没到目标。按 #1324 改正期望后 draft_definition 剩 13 条（item-revenue-30d 因口径不同保留，见上），两个模型都是 6–7 条对（46%–54%），仍不到 60%；主要错法是要新口径的需求被套用了现成指标（如 spend-tier 按金额分 3 档却复用只有 high 档的 `high_spender`）。

#1227 之前评测没有按期望模式分组的统计，只能从逐条输出里数。#1227 在 validate_plan 说明与能起草定义的角色的助手系统提示里加了选模式的规则（`PLAN_MODE_RULE`）：消费者粒度、可复用的口径（窗口 + 过滤）优先 draft_definition，只有跨粒度汇总或一次性查询才用 draft_query。

**AI-PL2 重放（#1227）**：用例见 `docs/test-plans/acceptance-plan.md` 的 AI-PL2（「每个消费者近 180 天在京东渠道的消费金额」，期望 `draft_definition`）。方法照 `docs/ai-capability-audit-part2.md` §6.1：在 dev server（5180）上用 `an@fmcglab.test` 调 `POST /assistant`，每轮新开一个对话，跑 3 轮。看返回的 `plan.mode`：

| 轮次 | 计划模式 | 选中 / 起草的定义 | 判定 |
|---|---|---|---|
| 1 | 待跑 | 待跑 | 待跑 |
| 2 | 待跑 | 待跑 | 待跑 |
| 3 | 待跑 | 待跑 | 待跑 |

判定：3 轮至少 2 轮是 draft_definition。#1227 之前（审计 §6.1，2026-11-24，qwen-plus）3/3 都是 draft_query 加工作台 SQL。

## 起草

2026-11-28（98562cf7）重测，数字取输出里的「总体（调参集）」「总体（验收集）」两行：

| 模型 | 集合 | 校验通过率 | 结构命中率 |
|---|---|---|---|
| qwen-plus（2 次） | 调参集 | 2 次都是 84.2%（16/19） | 2 次都是 92.7%（89/96） |
| qwen-plus（2 次） | 验收集 | 2 次都是 66.7%（2/3） | 2 次都是 100.0%（9/9） |
| qwen4-max（3 次） | 调参集 | 3 次都是 94.7%（18/19） | 3 次都是 99.0%（95/96） |
| qwen4-max（3 次） | 验收集 | 3 次都是 100.0%（3/3） | 3 次都是 100.0%（9/9） |

qwen-plus 的失分主要来自期望做不到的 3 个样例（churn-forecast、hourly-orders、revenue-yoy）：模型答的是对的（`spec: {}`、原因写在 `unsupported`），但指标起草的 Schema 要求 spec 有 base / measure，整份被判「不符合 Schema」，记为失败于模型调用（#1323，产品里一样复现）；`pv-7d-alias` 也在 Schema 上失败一次。qwen4-max 只剩 churn-forecast 撞同一个问题。#1323 修完后这几条应变成通过。

评分规则（#1210）：给 d 类的 hourly-orders、churn-forecast、revenue-yoy 补了 `kind: metric` 与 `expected_unsupported: true`，起草样例由 19 条变 22 条（调参集 17 → 19、验收集 2 → 3）。期望做不到的样例模型给出 unsupported（指标收拢后 `unsupported` 非空）记为通过、给出定义记为失败（失败于定义校验），不计结构项、不进命中率；普通样例模型给出 unsupported 记为失败于「模型判断做不到」并带原因，不再报「定义校验不过」。下表是 #1210 之前（19 个样例）的数。

### 历史：#1210 之前（3fdf890，2026-11-04，5 次）

2026-11-04 在 3fdf890 上用 qwen-plus 连跑 5 次。数字取输出里的「总体（调参集）」「总体（验收集）」两行。起草要调模型，对比时也要多跑几次、看区间，不要拿一次的数比。

| 集合 | 校验通过率 | 结构命中率 |
|---|---|---|
| 调参集 | 5 次都是 100.0%（17/17） | 5 次都是 99.0%（95/96） |
| 验收集 | 5 次都是 100.0%（2/2） | 5 次都是 100.0%（9/9） |

唯一没全中的是 `pv-7d-alias`：5 次都漏了 `event_type = view` 过滤（5/6）。检索没召回 `field:event.event_type`，模型拿不到「浏览是 view」这条业务说明，要等 #316 P2 的别名检索。验收集只有 2 个起草样例，100% 说明不了多少问题。

### 历史：#367 之前（c6f5818，2026-11-03，5 次）

调参集校验通过率 88.2%–100.0%（中位 94.1%），结构命中率 92.7%–94.8%（中位 93.8%）；验收集 5 次都是 100%。失分来自三处，#367 修了前三处：

- 路径首段漏写实体名（`customer_id -> customer.city`），`paid-revenue-by-city`、`distinct-products-180d` 时有校验不过。#367 起模型输出按 `base` 补全。
- `item-revenue-30d` 的期望不带订单状态过滤，而本租户的营收口径带，模型每次都加。#367 起期望加上过滤。
- `fields` 项也收过滤条件的字段，一处过滤偏差扣两项。#367 起只由 `filter` 项评。
- `pv-7d-alias` 漏过滤（检索问题，未修）。#1370 起评测起草目录带别名，复跑见 #1385。

## 映射

### 映射（qwen4-max，1 次，#1387）

2026-11-29 复跑（`pnpm eval:mapping`，#1371 的归一化与逐字段结果之后）：准确率 39.2%（31/79），改动 49，整份通过 12/12。失分里 33 个字段是列选对了、只多包了一层与目标同型的类型转换函数（`string(sku)`、`decimal(list_price)`、`timestamp(created_at)` 等）——`product-rename` 0/5 全是这种情况；`membership-status` 0/7 里 `membership_id` 选了 `member_id`（应为 `card_no`）、`customer_id` 漏映射、`status` 的 otherwise 不同，其余 4 个字段也是多包转换。

#1395 起与目标同型的转换函数视同裸列名，这份结果文件离线重算过（`pnpm eval:mapping:rescore <结果文件>`，只重判 diff 恰为 `['expr']` 的字段，没有调模型）：总体 64/79 ≈ 81.0%、改动 49 → 16；`product-rename` 0/5 → 5/5，`membership-status` 0/7 → 4/7。下次复跑直接按新口径计分，不用再重算。

- 待复跑（#1396）：要人用 qwen4-max 复跑 1 次映射评测，确认 membership-status 的 membership_id → card_no、customer_id → member_id。

### 映射（qwen-plus，3 次，#1408）

#1408 起因：qwen-plus 3 次 `membership-status` 都把 `membership_id` 映射成 `member_id`，其中 2 次把 `customer_id` 映射成 `card_no`（主键与外键对调）、1 次漏映射（qwen4-max 在 #1396 提示词之后 3 次都对）。现已在采用模型草稿的环节按源表单列主键兜底（`adoptModelDraft` 的第 4 个参数 `source`）：主键字段映射的不是源表主键列时改回，对调的外键退回规则草稿，改过的项带 `dropped`、整份记 partial。对调的外键被删时 `membership-status` 最多 6/7，属预期。

2026-11-30 复跑 3 次（`LLM_MODEL=qwen-plus pnpm eval:mapping`，PR #1421 分支 d7023f9a）：

| 次 | 总体准确率 | 改动 | 整份通过 / 部分采用 | `membership-status` | `membership_id` | 去掉的项 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 82.3%（65/79） | 19 | 9/12、3/12 | 5/7 | `card_no` ok | `fields.membership_id`、`fields.customer_id` |
| 2 | 82.3%（65/79） | 19 | 9/12、3/12 | 5/7 | `card_no` ok | `fields.membership_id`、`fields.customer_id` |
| 3 | 79.7%（63/79） | 21 | 9/12、3/12 | 4/7 | `card_no` ok | `fields.membership_id` |

- `membership_id → card_no` 3/3：3 次模型都没给对，都由主键兜底改回。前 2 次是主键与外键对调，对调的 `customer_id` 被删（missing，期望 `member_id`）；第 3 次模型漏映射 `customer_id`。
- `membership-status` 没到 6/7：3 次 `status` 都是 `dictionary` 不同（不归 #1408 管）；第 3 次另有 `points` 漏映射（期望 `points_balance`）。
- 总体：3 次合计 193/237 ≈ 81.4%，中位 82.3%；第 3 次 79.7% 低于 81.0%，比第 1 次多丢的 2 项是 `chinese-status` 的 `status` 字典不同与 `membership-status` 的 `points` 漏映射，都不是主键兜底引起的。

## 待复跑（#1394）

- #1394 在 `PLAN_MODE_RULE` 加了「口径有歧义用 clarify、口径完全一致才 reuse_result」，起因是 #1383 复跑 qwen4-max 的 `aov-ambiguous` 选了 reuse_result（clarify 类 100% → 88.9%）；下次要人用 `LLM_MODEL=qwen4-max pnpm eval:requirements` 复跑 1 次，看计划模式 clarify 行。
