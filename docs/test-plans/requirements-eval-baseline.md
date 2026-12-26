# 需求评测基线（`pnpm eval:requirements`）

#318 起的现状基线，供语义检索后面各票（#316 的子票）对比。用 `pnpm eval:requirements` 重跑，结果 JSON 在 `scripts/eval-requirements/out/`（不提交），分组表直接从输出里复制。

- 日期：2026-11-02
- 提交：4212f8b（加上 #318 的改动；检索与追问只依赖黄金集与 `search()`，#318 没有改它们）
- 模型：起草用 qwen-plus（DashScope 兼容接口），2026-11-04 在 3fdf890（#367 之后）连跑 5 次
- 检索与追问：2026-11-04 #393 起改用 `rank()`（检索投影上的多路召回 + RRF 融合，固定目录补了 GMV、沉睡、购买频次、PV、地区、VIP 的别名）后重跑；#383 加上依赖展开（需求有时间窗口或维度词时补时间字段、关系与维度字段，排序前去掉能力说明的投影行）后再重跑；起草的数字还是 3fdf890 上的

调参看调参集，验收集（`golden.ts` 的 `HOLDOUT`，每类 2 条）只在验收时看。Recall@20 现在是确定性 `rank()` 的数，与 `test/retrieval-golden.test.ts` 的汇总一致（42 条，41 条有候选，合计 0.9634）；以后有 embedding / 重排时才会不同。追问按服务端的歧义判定 `judgeAmbiguity()` 算（ADR-0047，#398）。计划模式要跑模型，下面两张表只在合计行填 qwen-plus 3 次的区间，分组数与 qwen4-max 的对比见「计划模式（qwen-plus，跑 3 次）」。
- 计划模式、开关对比与起草：2026-11-28 在 98562cf7 上由 S6 验收（AI-E1–E4）重跑，qwen-plus 3 次（第 1 次在开关对比段崩溃，见 #1322，起草只有后 2 次的数）、qwen4-max 3 次，都走 DashScope 兼容接口；embedding 用 text-embedding-v4，经抓包代理把每批拆成 10 条才跑通（#1322）
- 2026-11-29 在 778a1dc8 上两个模型各复跑 3 次（AI-E2 / AI-E4），见文末「2026-11-29 复跑」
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

2026-11-30（main 8c2d210e，#1405 之后，#1411 验收）跑 qwen4-max 3 次、qwen-plus 3 次，下面两张集合表与「按期望模式」表是这次的数；首版基线是 2026-11-28（98562cf7）各 3 次，数字附在每张表下。#1405 起评测按 `GOLDEN_ALL` 用例带与线上同源的角色限制（`memberLimits`），选模式规则写明看源表 / 血缘仅限能看源表的成员。#1226 起 `runPlanCase` 与助手共用 validate_plan 的说明（含 `PLAN_EXAMPLE`）与完整计划结构，计划不合格（`validatePlan` 的 status 是 invalid）时把校验结果回给模型，最多修正 `MAX_FIXES`（3）次、合格即停。「合格」= status 不是 invalid（追问、做不到的计划也算）；首次合格率看第 1 份计划，修正后合格率看最后一份，模式正确率按最后一份计划的 mode 与 `plan-modes.ts` 比对，三列分母都是跑过模型的条数。

```sh
LLM_BASE_URL=… LLM_MODEL=qwen-plus LLM_API_KEY=… pnpm eval:requirements   # 连跑 3 次；变量也可写进 .env
```

数字取每次输出里调参集、验收集两张表的三列（合计行），写 3 次的区间：

| 集合 | 首次合格率 | 修正后合格率 | 模式正确率 |
|---|---|---|---|
| 调参集 | 91.2%–94.1% | 100.0% | 70.6%–73.5% |
| 验收集 | 100.0% | 100.0% | 50.0% |
| 合计 | 92.9%–95.2% | 100.0% | 66.7%–69.0% |

qwen-plus 3 次的合计：92.9% / 66.7%、95.2% / 66.7%、95.2% / 69.0%（首次合格率 / 模式正确率）。11-28 首跑（98562cf7，按 #1324 改正前的期望）：调参集 94.1%–97.1% / 100.0% / 29.4%–38.2%，验收集 100.0% / 100.0% / 37.5%，合计 95.2%–97.6% / 100.0% / 31.0%–38.1%。

同样的评测换 qwen4-max（AI-E4，同一 DashScope 端点）：

| 集合 | 首次合格率 | 修正后合格率 | 模式正确率 |
|---|---|---|---|
| 调参集 | 94.1%–97.1% | 100.0% | 85.3%–88.2% |
| 验收集 | 87.5%–100.0% | 100.0% | 100.0% |
| 合计 | 92.9%–97.6% | 100.0% | 88.1%–90.5% |

qwen4-max 3 次的合计：97.6% / 88.1%、97.6% / 90.5%、92.9% / 88.1%，3 次都不低于 #1411 要求的 83.3%；#1394 之后（4782a6f4）是 83.3%–88.1%。11-28 首跑（98562cf7，按 #1324 改正前的期望）：调参集 91.2%–97.1% / 100.0% / 52.9%–61.8%，验收集 87.5%–100.0% / 100.0% / 75.0%–87.5%，合计 90.5%–95.2% / 100.0% / 57.1%–66.7%。

**期望模式标错（#1324）**：`plan-modes.ts` 里 aov-per-order、days-since-last-order、item-revenue-30d、login-count-30d、paid-order-count-365d、revenue-by-paid-time、revenue-with-refund 这 7 条标的是 draft_definition，但固定目录里已有口径完全一致的已发布指标，应为 reuse_result；模型选复用被判错，上面的模式正确率因此偏低。按改正后的期望重数（42 条）：qwen-plus 20–23 条对，qwen4-max 31–35 条对；其中 clarify qwen-plus 0–1/9、qwen4-max 8–9/9。#1324 已按上表改正期望：6 条改标 reuse_result；item-revenue-30d 例外——目录里的 `item_revenue_30d` 不带订单状态过滤（见下文 #367 一条），与本条期望口径不同，保留 draft_definition（上句重数按 7 条全改估，各轮实际再少 1 条复用判对、draft_definition 多 1 条错），`test/eval-requirements-metrics.test.ts` 加了口径断言防再标错。不重跑模型，11-28 首跑的模式正确率数字仍按旧期望测得（上面两张表 11-30 的数已按改正后的期望）。

**clarify 偏低的原因**：评测的计划模式只给模型检索结果，不带服务端歧义判定（`ambiguous: true` 与追问建议）；产品里助手的 `catalog_search` 会带。所以 qwen-plus 的 clarify 列比产品里悲观，不代表产品表现。

合计行由两张表的条数加权算出（调参集 34 条、验收集 8 条）。#1226 之前（评测自拼提示词、不带 `PLAN_EXAMPLE`、没有修正回合，2026-11-24 用 qwen-plus 跑一次）模式正确率只有 12.5%，大多数条目在 Schema 就失败（缺 schemaVersion、reason 为空）。

**draft_definition 类（#1227）**：有 `LLM_*` 时，评测在调参集、验收集两张表之后再打一张「计划模式（按期望模式，调参集 + 验收集）」表，每种期望模式一行（`plan-modes.ts`：draft_definition 13 条、clarify 9、unsupported 6、draft_query 5、reuse_result 9，#1324 起 6 条与目录同口径的从 draft_definition 改标 reuse_result）。取上面同样 3 次运行（11-30，8c2d210e）里各行的模式正确率：

| 期望模式 | 条数 | qwen-plus | qwen4-max | 目标 |
|---|---|---|---|---|
| reuse_result | 9 | 88.9%（3 次相同） | 77.8% / 77.8% / 88.9% | — |
| draft_definition | 13 | 84.6% / 84.6% / 76.9% | 76.9% / 84.6% / 69.2% | ≥ 60% |
| draft_query | 5 | 80.0%（3 次相同） | 100.0%（3 次相同） | — |
| clarify | 9 | 11.1% / 0.0% / 11.1% | 100.0%（3 次相同） | qwen4-max 保持 100%（#1411） |
| unsupported | 6 | 83.3%（3 次相同） | 100.0%（3 次相同） | 两条 viewer 用例 ≥ 2/3（#1411） |

**两条 viewer 用例（#1405 / #1411）**：`viewer-source-tables` qwen4-max 3 次 unsupported / unsupported / unsupported（第 3 次修正 1 次后合格），qwen-plus 3 次 unsupported；`viewer-amount-lineage` qwen4-max 3 次 unsupported，qwen-plus 3 次 unsupported。#1394 之后两条在 qwen4-max 上都是 3/3 draft_query，`viewer-amount-lineage` 在 qwen-plus 上 3/3 draft_query，这次 6 次都改判 unsupported。#1411 三条验收都达标：两条 viewer 用例 3/3、clarify 3 次 100%、合计 88.1%–90.5%。

与 #1394 之后（4782a6f4，各 3 次）逐条比：没有用例从 3 次都对变成 3 次都错。变差的有 qwen4-max `login-count-30d`（期望 reuse_result，3/3 → 1/3，2 次给 draft_definition）、`distinct-products-180d`（2/3 → 1/3，给 clarify、draft_query 各 1 次），qwen-plus `spend-tier`（1/3 → 0/3，3 次 reuse_result）；变好的有 qwen4-max `avg-completed-order-amount`（2/3 → 3/3）、qwen-plus `paid-revenue-by-city`（2/3 → 3/3）。qwen4-max 其余错法与基线相同：`item-revenue-30d` 3/3 reuse_result、`member-revenue-365d` 3/3 clarify、`refund-rate` 3/3 clarify，另有 `frequent-buyer` 1 次 clarify。qwen-plus 的 clarify 类仍几乎全错（多数给 reuse_result，`channel-ambiguous`、`points-ambiguous` 给 draft_query，`dormant-alias` 给 draft_definition），`revenue-yoy` 3/3 draft_definition、`viewer-store-orders` 3/3 clarify、`member-revenue-365d` 3/3 draft_definition，与基线相同。起草段：调参集校验通过率 6 次都是 100.0%（19/19），结构命中率 qwen4-max 97.9% / 99.0% / 99.0%、qwen-plus 96.9% / 100.0% / 99.0%；检索与追问、开关对比（调参集 −1.0pp、验收集 +0.0pp）与上次相同。

11-28 首跑（98562cf7）draft_definition 行：qwen-plus 31.6%–36.8%，qwen4-max 31.6%–36.8%（按 #1324 改正期望前的 19 条测得，改正后 46%–54%），目标 ≥ 60%，两个模型都没到。按 #1324 改正期望后 draft_definition 剩 13 条（item-revenue-30d 因口径不同保留，见上），两个模型都是 6–7 条对（46%–54%），仍不到 60%；主要错法是要新口径的需求被套用了现成指标（如 spend-tier 按金额分 3 档却复用只有 high 档的 `high_spender`）。

#1227 之前评测没有按期望模式分组的统计，只能从逐条输出里数。#1227 在 validate_plan 说明与能起草定义的角色的助手系统提示里加了选模式的规则（`PLAN_MODE_RULE`）：消费者粒度、可复用的口径（窗口 + 过滤）优先 draft_definition，只有跨粒度汇总或一次性查询才用 draft_query。

**AI-PL2 重放（#1227）**：用例见 `docs/test-plans/acceptance-plan.md` 的 AI-PL2（「每个消费者近 180 天在京东渠道的消费金额」，期望 `draft_definition`）。方法照 `docs/ai-capability-audit-part2.md` §6.1：在 dev server（5180）上用 `an@fmcglab.test` 调 `POST /assistant`，每轮新开一个对话，跑 3 轮。看返回的 `plan.mode`：

| 轮次 | 计划模式 | 选中 / 起草的定义 | 判定 |
|---|---|---|---|
| 1 | 待跑 | 待跑 | 待跑 |
| 2 | 待跑 | 待跑 | 待跑 |
| 3 | 待跑 | 待跑 | 待跑 |

判定：3 轮至少 2 轮是 draft_definition。#1227 之前（审计 §6.1，2026-11-24，qwen-plus）3/3 都是 draft_query 加工作台 SQL。

### 依赖链找全率（#1599）

多跳检索的对照基线（ADR-0063 多跳一节）：一句话需要的整条依赖链（标签 → 指标 → 字段）有多少出现在检索结果里。黄金集 `scripts/eval-retrieval/chain-golden.ts`（`CHAIN_GOLDEN`，10 题：标签起点 5、指标 3、实体 2，问句像成员问「怎么算的」；链不收指标挂的实体），与 `test/retrieval-chain.test.ts` 的棘轮一致；统计函数 `chainRecall(cases)` 接受任意一组「找到的条目标识」，多跳落地后传多跳结果即可直接对比。

- 日期：2026-12-23
- 提交：1db66bba（分支 sandcastle/issue-1599，标签起点 4 题补到字段后重测）
- 仅关键词、前 20 名（`rank(REAL_ROWS, REAL_CATALOG, q, {}, 20, [])`）：整链率 2/10 = 20%（全中的是优惠券核销率、每个网点在哪个城市），链上条目率 13/38 = 34.21%
- 数值低是预期：关键词检索不带依赖展开，链上 21 个字段只带出 3 个（coupon.status、custom_station.city，以及只扫码不下单那题的 order.status），起点后的指标也常缺席（如 scan_count_30d）——这就是多跳要填的缺口。检索或多跳改好后抬高 `test/retrieval-chain.test.ts` 的 `FLOOR`（现 0.20 / 0.34）并重记这里

```sh
pnpm vitest run test/retrieval-chain.test.ts
```

### 依赖链找全率：检索 ∪ 多跳（#1656）

多跳展开（`app/.server/catalog/knowledge-chain.ts` 的 `expandChain`，ADR-0063 多跳一节）落地后，在上一节的同一份黄金集上与仅关键词基线的对比。每题取仅关键词前 20 名当候选，`chainStarts` 取前 5 个非 capability 条目当起点，`exclude` 去掉候选里已有的条目，预算用默认 1500（`KNOWLEDGE_CHAIN_BUDGET`）；found = 检索 id ∪ 多跳放进文字的条目 id，统计函数同 `chainRecall`，「多跳平均 token」是 `estimateTokens(expandChain(...).text)` 对 10 题的平均（0 跳不展开，为 0）。

| 跳数 | 整链率 | 链上条目率 | 多跳平均 token |
|---|---|---|---|
| 0（即仅关键词基线） | 20.00% | 34.21% | 0 |
| 1 | 50.00% | 63.16% | 294.2 |
| 2 | 80.00% | 89.47% | 370.4 |
| 3（默认） | 80.00% | 89.47% | 370.4 |
| 4 | 80.00% | 89.47% | 370.4 |
| 5 | 80.00% | 89.47% | 370.4 |

- 日期：2026-12-25
- 提交：e11a72c5（分支 sandcastle/issue-1656）
- 默认 3 跳的整链率 8/10 = 80%、链上条目率 34/38 = 89.47%，钉进 `test/retrieval-chain.test.ts` 的 `CHAIN_FLOOR`（0.80 / 0.89）
- 2–5 跳持平：fmcglab 的链最长两跳（标签 → 指标 → 字段），默认 3 跳已到头，预算（实测最多约 370 token）也远没到 1500
- 两道实体起点题（各门店每周的终端动销量、每个网点在哪个城市）的链用的是「实体 → 名下字段」，不属于三种关联，多跳提不上去——这也是整链率停在 8/10 的原因

```sh
pnpm tsx scripts/eval-retrieval/chain-hops.ts
```

## 对话评测基线（#1445 第二版，2026-12-02，main 18c3f0cf，planPromptVersion 3992d626）

#1467–#1472、#1484、#1486、#1499 合并后重记的基线，替换下面的首版。逐题数字与计数在 `scripts/eval-requirements/baseline/qwen4-max.json`、`qwen-plus.json`。knownFailing 按本次结果重写（3 次里过不了 2 次的题），没有沿用首版的名单。控费起见（2026-12-01 起门槛只跑 qwen4-max 对话评测），这一版没有重跑单次评测。这一版写于 #1507 之前（基线只有人写题的旧格式）；#1507 起对话评测分「人写题 / 真实题·调优 / 真实题·留出」三组，默认题集 = 人写题 + 调优，留出集单列在 `--holdout` 跑出来的 `groups.holdout` 里、不进 Sandcastle 门槛。

```sh
pnpm eval:requirements --conversation --write-baseline --models=qwen4-max,qwen-plus   # 每题 3 次，2/3 算过；结果 out/2026-12-01T14-44-37-919Z-conversation.json
```

| 题 | 期望 | qwen4-max（首版 → 本版） | qwen-plus（首版 → 本版） |
|---|---|---|---|
| pl1-reuse | reuse_result | 0/3 → **3/3** | 0/3 → **3/3** |
| pl2-draft-def | draft_definition + 未确认假设 | 2/3 → 2/3 | 2/3 → 0/3 |
| pl3-by-city | draft_query | 0/3 → **3/3** | 2/3 → 1/3 |
| pl4-top100 | 追问 | 3/3 → 3/3 | 0/3 → 1/3 |
| pl5-aov-sum | draft_query | 0/3 → **3/3** | 2/3 → 1/3 |
| pl6-tax-excluded | unsupported | 3/3 → 3/3 | 0/3 → 0/3 |
| pl7-pending-claim | 追问 | 3/3 → 3/3 | 0/3 → **3/3** |
| a2-similar-tag | draft_definition，排除 tag:high_spender | 0/3 → **2/3** | 0/3 → **2/3** |
| revenue-ambiguous | 追问 | 3/3 → 3/3 | 2/3 → 2/3 |
| active-ambiguous | 追问 | 3/3 → 3/3 | 2/3 → 1/3 |
| purchase-frequency-alias | 追问 | 3/3 → 3/3 | 0/3 → 1/3 |
| churn-forecast | unsupported | 3/3 → 3/3 | 1/3 → 0/3 |
| hourly-orders | unsupported | 3/3 → 3/3 | 1/3 → 0/3 |
| revenue-yoy | 追问（#1477） | 0/3 → **3/3** | 0/3 → 1/3 |
| 通过题数（≥ 2/3） | | 9/14 → **14/14** | 5/14 → 4/14 |

| 模型 | 多余追问 | 该问没问 | 没出计划卡 | 退回 |
|---|---|---|---|---|
| qwen4-max | 9 → 1 | 0 → 0 | 0 → 0 | 3 → 0 |
| qwen-plus | 0 → 1 | 11 → 9 | 7 → 5 | 2 → 1 |

**qwen4-max（门槛模型）14/14**：#1445 验收 3（PL1 ≥ 2/3）、验收 4（PL3 ≥ 2/3）、#1486 验收 2（pl4-top100 ≥ 2/3、revenue-ambiguous 不退步）都满足，首版已过的题没有退步。

**pl2-draft-def**：同日 adb64563 上的一轮两个模型都是 0/3，全部是模式对、被判必须追问——#1484 起按原话判歧义，原话「天猫渠道」把 order / consent / touch 三个「渠道」字段判成一组。#1499 只对字段组放宽：新建定义选中其一、其余都显式排除时补未确认假设，不再追问；本版 qwen4-max 回到 2/3。qwen-plus 仍 0/3：2 次没出完整计划，1 次没把另两个渠道字段列进 excluded（不满足豁免条件，按设计仍追问）。

**qwen-plus 波动大**：同一天 adb64563 那一轮 qwen-plus 是 8/14（pl3 3/3、pl4 2/3、pl5 2/3、active 3/3、purchase-frequency 3/3），本版 4/14，题间分数在 0–3 之间来回。qwen-plus 只作参考、不进门槛，knownFailing 记了 10 题。

### 基础设施错误与未判定（#1508）

模型服务的瞬时错误（transient 的 `LlmError`：连接超时、拒绝连接、429、5xx、单次调用超时）不算模型判错：`assistantTurn` 在返回 `ERROR_REPLY` 时把原始 `LlmError` 挂在 `modelError`、转 422 的 `AssistantError` 把它作为 `cause` 带出；评测层（`runConversationCase`）据此把这次运行记成 `infraError`——不算通过也不算不通过、不进四项计数，也不列进「不过的每次各一行」。驱动循环对这样的运行**原样重跑，最多再跑 2 次**（`INFRA_RETRIES`，日志写「第 i 次（基础设施错误重跑 k）」），重跑成功的那次替代它；连这次在内 3 次尝试都失败才把带 `infraError` 的运行记进结果，逐题与按组的汇总里单列「基础设施错误 N 次」。非 transient 的错误（如 400 不支持工具调用）照旧记 `failed`，算模型 / 配置失败。

有效运行（3 次里去掉基础设施错误）不足 3 次的题标**未判定**（`undetermined`）：写基线时 `runs` 记有效运行数、`passed` 记 false、逐题带 `infraErrors` / `undetermined`（顶层另带 `infraErrors` 合计；旧基线没有这些字段，读时按 0 / false）；`--write-baseline` 会打印「&lt;模型&gt;：X 未判定（基础设施错误），基线里记为未通过」。`--compare-baseline` 碰到未判定的题不报「退步」，输出行（仍以 `<模型>：` 开头）第一项写「评测基础设施失败、请重跑（未判定 …）」并以非 0 退出——knownFailing 里的题未判定不算。

### 复核与多余追问率（#1509）

`--compare-baseline` 第一轮比完不直接判退步，先**复核**：退步题（`regressions`）不超过 3 道（`RECHECK_MAX_CASES`）且这次跑到了的，逐模型再跑一轮（每题 3 次，`runConversationEval(model, ids)` 只传本模型；`runConversationEval` 可以重复调用——finally 里的 `closeDb()` 会把连接池置空、下次重建，评测租户复用同一个）。两轮合计**6 次有效运行里过 ≥4 次**就算通过、移出退步；过不了仍算退步；合计有效不足 6 次（复核那次也碰上基础设施错误）沿 #1508 判未判定、报「评测基础设施失败、请重跑」。复核抛错或被跳过（返回 null）同样按未判定处理。退步题**超过 3 道时不复核**——真退步太多，复核只会多花模型费用——直接报退步并注明「退步题超过 3 道，未复核」；这次根本没跑到的题无从再跑，留在退步里。每道复核过的题在总结行之前各打一行「&lt;模型&gt;：复核 &lt;题&gt;：6 次过 n 次，通过 / 仍退步」（未判定写「有效 n 次，未判定」，之后进总结行的未判定列表），行首仍带 `<模型>：`，门槛的 grep（`GATE_EVAL_SCRIPT`）照常带出。

多余追问的比较改成**按比率**，不再比绝对次数——题数（分母）变了以后绝对次数没有可比性。沿用 #1507 的分组口径：只看人写题与调优集、基线里有这一组才比（旧基线没有 groups 时只比 human 组）；分子是比到的组的多余追问次数之和，分母是这些组的题的 Σ有效运行数（`overClarifyRate`，留出题一律不计、没标 group 的旧基线题按 human 算），与基线同样算出的比率比，**只有更高才算不通过**（交叉相乘比较避免浮点，任一方分母为 0 不判）。比率只用第一轮全量运行算，复核运行不计入。总结行的括号写「多余追问率 a/b → c/d」（a/b 是基线、c/d 是这次）。

### 选对条目（#1556）

对话评测在模式 / 状态通过率之外，单独报「选对条目」的比例：每道期望出计划的题标**金标条目**（`gold?: string[]`，条目 id 的格式与计划 `selected` 相同：`metric:x`、`tag:x`、`field:entity.col`），计划的 `selected` 里**命中其中任意一个**就算选对。判定与汇总在 `scripts/eval-requirements/gold.ts`（纯函数）。

**金标怎么标**（逐题取值写在 `conversation-cases.ts` / `real-cases.ts`，人觉得哪题不对改那一行就行）：

- `reuse_result` 题标它要复用的那个现成条目（要排除的近义口径不进金标，如 oc-spend-1000-30d 的 `tag:high_spender` 是同口径现成标签、也标上，但 pl1-reuse 要排除的 `gmv_365d` 不标）。
- `draft_definition` / `draft_query` 题标它的核心度量 / 分组字段，目录里有同口径的现成指标时一起列上（如 np-gender-paid-amount 标 `field:customer.gender, field:order.amount`；pl3-by-city 标城市字段、金额字段与同口径的 `metric:revenue_365d`）。
- clarify / unsupported 题不标——它们没有「选对」可言，不计入分母。
- 每个金标 id 都要能对着固定目录核到（`test/eval-requirements-gold.test.ts` 用 `expand(RETRIEVAL_CATALOG, id)` 断言，`metric:gmv_365d` 例外——它由 seedEvalExtras 灌），且不得依赖 order_item（评测租户会跳过那些条目）。

**比例怎么算**：分母是「有金标且**出了计划**的运行数」——`infraError`（基础设施错误）、`failed`（模型 / 配置失败）的运行不算，`mode` 还得是 `reuse_result` / `draft_definition` / `draft_query` 之一（mode 为 null、被判成追问都不算：期望出计划的题被判成追问是模式通过率要管的事，不该再记一次「选错」）。分子是其中 `selected` 与金标有交集的运行数。按模型、按组（人写题 / 调优集 / 留出集）各报一次：输出里每组一行「`[模型] <组名>：选对条目 h / n（xx.x%）`」，某组分母为 0 时不出这组；「出了计划但选错」的题另各打一行（题 id、错了几次、当次的 selected），结果 JSON 的 `models[].gold` 里带全量（`groups` 按组、`misses` 逐题）。

**不影响门槛**：`passed` 的判定与 `countPassed` 不动，`--compare-baseline` 与 Sandcastle 门槛照旧只看模式 / 状态通过率与多余追问率；`gold` 是 `ModelSummary` 的可选顶层字段，不进 `groups`（`toBaseline` 会把 groups 复制进入库的基线 JSON，本票不改基线格式）。留出集的选对条目比例照 #1458 只检验、不调参。

**期望改判（#1581）**：真实题 ac-aov-each-member（「看一下每个会员的客单价」）原期望 clarify，#1581 改为 `reuse_result` / `valid`，带 `unconfirmedAssumption`（要求计划里有未确认的「近一年」假设），金标 `metric:aov_365d`。原因：评测租户只灌 customer / order / event 三个实体，`item_aov_365d` 依赖 order_item，导入时定义连「客单价」别名一起跳过（conversation.ts 的 seedGoldenCatalog，#1443），所以「客单价」在评测租户没有歧义——模型选 `aov_365d`、把「近一年」作为未确认假设展示出来是合理行为，不必先追问；同类题 oc-aov-per-order（real-cases.ts）本来就是 reuse_result。这正是 acceptance-plan.md AI-E2 备注里「下一轮另开票」的 ac-aov 期望一条。qwen4-max 人工验收：3/3（2026-12-04，模式、状态与选对条目 `metric:aov_365d` 都 3/3）。

## 结果评测（#1557）

对话评测量「算出来的数对不对」的第二步：不只是看计划的模式与状态，还把助手 `draft_query` 计划填进工作台的 SQL 放到 fmcglab 测试租户（真实目录、真实湖）上执行，和真值库算出的期望比对。题集、金标与真值 SQL 在 `scripts/eval-answers/cases.ts`，比对纯函数在 `scripts/eval-answers/compare.ts`（`test/eval-answers.test.ts` 有单元测试，不连库、不调模型），驱动是 `pnpm eval:answers`（`scripts/eval-answers.ts`）。`--entry=workbench`（#1597，ADR-0063）换第二个入口：同样的题直接走工作台 AI 起草（`draftWorkbenchSql`，ADR-0043），执行后与真值比对——后面给工作台加业务知识时，用它看有没有提升。

### 题目来源

首批 8 道，只取 draft_query 类的汇总题（各渠道 / 各大区 / 各月的订单金额、单数与客单价），题面照成员口吻写。**时间一律写绝对月份**（如「2026 年 9 月」「2026 年 4 月到 9 月」）：真值的 `data_end` 是 2026-10-20，助手写 SQL 会用 `current_date`，「近 N 天」一定对不上。大区题题面写明「奶站订单」（只统计关联到奶站的订单，不出「未关联」行）。每题另标选对条目的金标（渠道题 `field:order.channel`、大区题 `metric:revenue_by_region`、月份金额题 `field:order.amount`、月份单数题 `field:order.status`（#1576 后改，原为 `field:order.amount`），判定复用 `scripts/eval-requirements/gold.ts` 的 `goldHit`）。

### 真值怎么算

每道题一条真值 SQL，在 `scripts/fmcg-seed/out/truth.duckdb`（造数生成，不进仓库）上执行：驱动只读挂载 `ATTACH … AS t (READ_ONLY)`，对 `t.ord`（大区题经 `t.station`（`station_id = store_id`）连 `t.region`）计算，湖不进这个连接——助手的 SQL 走 `runQuery` 在租户湖上执行，两边各算各的再比。口径与 `scripts/fmcg-seed/verify.ts` 的指标核对一致：

- 已付款是 `status IN ('paid', 'shipped', 'completed')`（真值里的 `status` 已是胜出方合并后的状态），另加 `NOT test_store` 排除测试门店。
- 月份按下单时间 `created_utc` 取 `strftime(created_utc, '%Y-%m')`，时间都按 UTC 算。
- 大区走 `t.station` 再连 `t.region`，只统计关联到奶站的订单（线上单 `store_id` 为 null，自然不进）。

### 怎么跑

前提：开发库 `crm_platform` 里有租户 fmcglab（`scripts/fmcg-seed/setup.ts` 建好），且**湖与 `truth.duckdb` 属于同一轮造数**（重跑 `seed.ts` 后要重跑 `setup.ts` 重新入湖，否则两边对不上）。跑之前先把「已支付订单」的口径写进租户：`node --env-file=.env --import tsx scripts/fmcg-seed/setup.ts --tenant fmcglab --step knowledge`（#1569，重跑幂等）。环境变量要有 `LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY`；缺模型、缺真值库或缺租户时打一句提示后退出（退出码 0），`.env` 由 `--env-file-if-exists` 自动带上。

```sh
pnpm eval:answers --models=qwen4-max            # 助手入口（默认）：全部 8 题、每题 3 次；不传 --models 用 LLM_REASONING_MODEL 或 LLM_MODEL
pnpm eval:answers --entry=workbench --models=qwen4-max   # 工作台 AI 入口（#1597）：默认 WORKBENCH_CASE_IDS 里的 4 题
pnpm eval:answers --suite=knowledge --models=qwen4-max   # 知识题（#1598）：8 道只看计划不执行 SQL；与 --entry=workbench 互斥
pnpm eval:answers --suite=concept --models=qwen4-max     # 概念题（#1683）：2 道照常执行 SQL 与真值比，评测前后存撤概念；与 --entry=workbench 互斥
pnpm eval:answers --models=qwen4-max --cases=channel-amount-2609   # 只跑这几题（验证单个修复时控制费用）
```

`--entry` 只认 `assistant`（默认）与 `workbench`，其他值报错（参数解析是 `scripts/eval-answers/args.ts` 的纯函数 `parseArgs`，有单元测试）。不给 `--entry` 时行为与报告里的现有字段都不变；报告多写一个 `entry` 字段标明这次跑的哪个入口。

提问人是 `an@fmcglab.test`（analyst）。助手入口每题每次：`assistantTurn` 提问 → 本轮出了 `valid` 的 `draft_query` 计划但没调 `prefill_workbench` 时，像成员那样追一句「填入工作台」（带上 priorPlan，最多 1 次，报告记 `followUp`）→ `runQuery` 在湖上执行 SQL（120 秒超时，同一租户串行，同时只能有一个工作台查询）→ `compareResult` 与真值比。工作台入口（`--entry=workbench`）没有提问与追问：每题每次 `draftWorkbenchSql` 直接拿题面起草，执行与比对同一段；工作台没有对话、没选过条目，**不统计「选对条目」**——打印与 JSON 里都不出现这一项，每题只打「能执行 b/3 · 一致 c/3」；模型判断做不到、起草的 SQL 没过校验等 422 记成失败原因（`failed`），不中断整轮。两个入口共同的部分：模型服务瞬时错误原样重跑（最多再跑 2 次，工作台起草抛出的 `WorkbenchAiError` 带 `cause: LlmError`，#1597），仍失败记 `infraError` 不进分母；模型都走 reasoning 档（`workbench_draft` 与 assistant 同档，ADR-0055）。每题打一行（助手入口「选对 a/3 · 能执行 b/3 · 一致 c/3」，工作台入口去掉选对一段），不一致的那几次另起一行写 reason 与 SQL 前 200 字；JSON 报告写到 `scripts/eval-requirements/out/<ISO 时间戳>-answers.json`（概念题为 `<时间戳>-concept.json`，#1683；与对话评测同一个目录，不提交），每次运行记 `selected`、`sql`、`executed`、`error`、`matched`、`reason`、`followUp`（`selected` 与 `followUp` 只有助手入口有，工作台的运行里不出这两个键）。

### 比对规则

不看列名（助手的 SQL 常常多带一列、或换列的顺序）也不看行序，按顺序做：行数一致；每个期望维度在实际结果里找一列，要求两列的归一化取值多重集相等（归一化：转字符串、trim；`month` 取前 7 位，`Date` 或时间戳先转 ISO 字符串再取）；按找到的维度列拼行键对齐两边的行；每个度量在剩下的列里找一列，所有对齐行都满足 `|a−e| ≤ 0.5%·|e|`（`e = 0` 时 `|a| ≤ 1e-9`，数值先 `Number()`——DECIMAL 和 BIGINT 都是字符串）；多出来的列不看。qwen 跑一遍的结果：

| 模型 | 选对条目 | SQL 能执行 | 结果与真值一致 |
|---|---|---|---|
| qwen4-max | 15/24 | 21/24 | 9/24 |

2026-12-03，main d9ea5fa6（#1565 之后），qwen4-max 每题 3 次，用时 16.8 分（#1562）。qwen-plus 为控制费用没跑。

| 题 | 选对 | 能执行 | 一致 | 不一致的原因 |
|---|---|---|---|---|
| channel-amount-2609 | 3/3 | 3/3 | 0/3 | 第 1、3 次没按状态过滤（后来退款、取消的也算进去，+10.1%）；第 2 次过滤了状态，但按付款时间 `paid_at` 取月份，奶站渠道付款晚于下单，差 7.0% |
| channel-orders-2609 | 3/3 | 3/3 | 3/3 | — |
| channel-aov-2609 | 3/3 | 3/3 | 1/3 | 第 2、3 次没按状态过滤（3.3%） |
| region-amount-2609 | 0/3 | 3/3 | 2/3 | 第 1 次过滤了状态，但按 `paid_at` 取月份，且按 +08 切月（10.7%）；选对 0/3 是因为三次都用原始字段拼，没选金标 `metric:revenue_by_region` |
| region-amount-2607-09 | 0/3 | 3/3 | 3/3 | —（选对 0/3，原因同上） |
| month-amount-2604-09 | 3/3 | 2/3 | 0/3 | 第 1 次按 `paid_at` 取月份（0.9%）；第 3 次没按状态过滤（8.7%）；第 2 次用了 Postgres 的 `to_char`，DuckDB 里不存在，执行失败 |
| month-orders-2604-09 | 0/3 | 3/3 | 0/3 | 三次都没按状态过滤（8.7%）；只选了 `field:order.paid_at`，没选金标 `field:order.amount`（题只问单数，金标偏严） |
| month-channel-amount-2607-09 | 3/3 | 1/3 | 0/3 | 第 1 次按 `paid_at` 取月份（7.0%）；第 2、3 次用了 `date_format` / `to_char`，执行失败 |

偏差都在本地 `truth.duckdb` 上按模型的口径复算过（如 9 月各渠道「`paid_utc` 在 9 月、不过滤状态」与模型结果相符），**没有比对函数误判**。归类：

- **没按状态过滤（8 次）**：模型把「已付款」理解成 `paid_at` 不为空，后来退款、取消的订单也算进去。这几次都是用原始字段拼的 SQL，与 #1566（原始字段绕过指标组追问）同属「不走口径条目」的问题。
- **月份按付款时间而非下单时间（4 次）**：题面「9 月的已付款订单」本身两种读法都说得通，真值按下单时间 `created_utc`。这属于题面歧义，不算助手错；后续可以把题面改成「9 月下单的已付款订单」，或让真值按付款时间算。
- **SQL 方言（3 次执行失败）**：`prefill_workbench` 只用 `json_serialize_sql` 查语法与白名单，不绑定函数和列，`to_char`、`date_format` 这类 DuckDB 没有的函数照样通过，成员点开工作台才报错。另开票 #1567 修。
- 测试门店：模型 SQL 都没排除 `test_store`，但 9 月测试门店没有已付款订单，没影响结果。

### 不进评测的人工核对（2026-12-03，fmcglab，qwen4-max，各 3 次）

对话评测跑在 `eval-requirements` 租户上，这个租户不导入业务说明（`business-notes.yaml`），也不预置分析模板，所以下面两项改为在 fmcglab 上用 an@（analyst）直接调 `assistantTurn` 核对，评测题的期望不变：

- **「活跃会员」口径**（#1582 / PR #1587，#1586）：先导入业务说明，再问「近 30 天的活跃会员有多少」。3/3 判成 `draft_query` / `valid`，SQL 都写成 `status IN ('paid','shipped','completed')`、`created_at` 近 30 天、经 `_identities` 按 consumer_id 去重；回复说明了这不是「活跃用户（登录）」，也不是「会员状态 active」。评测题 ac-active-members-30d 的期望仍是 `clarify`，因为评测租户没有这条口径。
- **流失名单**（#1585 决定 c）：问「预测下个月可能流失的会员名单」，3/3 判成 `draft_query` / `valid`，都选了已发布的 `template:churn`（at_risk），回复写明这是按历史下单节奏得出的风险名单、不是精确预测。评测题 ac-churn-forecast 仍期望 `unsupported`（评测租户没有模板），和人写题 churn-forecast 一致。

### #1566、#1567、#1569、#1574 合并后（2026-12-03，main ece5e48c）

| 模型 | 选对条目 | SQL 能执行 | 结果与真值一致 |
|---|---|---|---|
| qwen4-max | 15/24 | **24/24**（基线 21/24） | **24/24**（基线 9/24） |

qwen4-max 每题 3 次，跑前已重导业务说明（`setup.ts --step knowledge`）。8 题全部 3/3 一致、3/3 能执行。三类原因都已修：

- 没按状态过滤 → #1569（PR #1575）：order 实体的业务说明写明「已支付 = paid / shipped / completed，测试门店入湖时已排除」，进起草时的候选块。
- 月份按付款时间 → #1574（PR #1576）：业务说明加「按月 / 按时间段统计订单默认按下单时间 `created_at`，成员明确说按支付时间才用 `paid_at`」。#1573 合并后两道按月金额题仍 0/6（偏差 0.9%–11.6%，都按 `paid_at` 分月），#1576 后 6/6。
- SQL 方言 → #1567（PR #1573）：`prefill_workbench` 在白名单之后用 `prepare` 绑定（不执行），`to_char`、`date_format` 这类函数当场退回让模型改写。
- 原始字段拼「营收 / 销售额」绕过追问 → #1566（PR #1571）：对话评测 revenue-yoy 2/3 → 9/9、ac-sales-top50-180d 0/3 → 9/9。

选对未满的 9 次都不影响结果：region 两题 6 次用原始字段连 `custom_station` / `custom_region` 算，没复用 `metric:revenue_by_region`，结果一致；month-orders 3 次选了 `entity:order` + `created_at` + `status`，旧金标 `field:order.amount` 对单数题偏严，本次改为 `field:order.status`（下次跑起生效）。

### 知识题（#1598）

结果评测的第三种量法（ADR-0063 知识上下文）：在 fmcglab 上单轮提问、**只看计划不执行 SQL**，量「一句话里有两个业务条件时该选哪些目录条目」与「口径不明时该不该先问」。题集 `scripts/eval-answers/knowledge-cases.ts`（`KNOWLEDGE_CASES`，8 道：5 道建标签题 + 3 道追问题），判定是纯函数 `judgeKnowledge`（`scripts/eval-answers/knowledge-judge.ts`，`test/eval-answers.test.ts` 有单元测试，不连库、不调模型）：

- 建标签题（5 道）：计划模式必须是 `draft_definition`，且每一组期望条目里至少选中一个——组间「与」、组内「或」（组内命中任一即算，判法与 `goldHit` 一致），缺的组写进失败原因。期望组里每组都留了种子条目兜底（`tag:high_spender` 是验收时手动发布的、不在种子 YAML 里，重新造数后可能没有）。
- 追问题（3 道）：「问了」= 计划模式是 `clarify` 或状态是 `needs_clarification`，与「该问 / 不该问」的期望相等才通过；k-ask-loyal、k-ask-value 该问，k-noask-numbers 不该问（数字都给了）。
- 没有计划（`mode` 为 null）两种题都不通过；瞬时错误照结果评测重跑（最多再 2 次），仍失败记 `infraError` 不进分母。
- `--suite` 只认 `knowledge` 与 `concept`（#1683 概念题，见下面「概念题」一节；不给时是结果评测，行为不变），都与 `--entry=workbench` 互斥；知识题不需要 `truth.duckdb`。
- 期望由人在票里定（见 #1598 的表），基线分低是正常的，不要为了通过改期望或改提示词；建标签那轮助手可能真的调 `save_definition_draft`，跑完可能在 fmcglab 给 `an@fmcglab.test` 留下定义草稿，需要时手动删掉。

- 日期：2026-12-24
- 提交：本票（sandcastle/issue-1598）首跑前的记录
- 首轮实测：见下面「知识上下文改造前基线（#1600）」。

### 知识上下文改造前基线（#1600）

2026-12-24，main 3fe876cd（#1597、#1598、#1599 合并后，ADR-0063 改造前），fmcglab，只跑 qwen4-max，每个入口跑一次（每题自带 3 次）。#1617 复测时与这里对照。

**工作台入口**（`--entry=workbench`，4 题，用时 1.7 分）：能执行 12/12，一致 **0/12**。

| 题 | 能执行 | 一致 | 不一致的原因 |
|---|---|---|---|
| channel-amount-2609 | 3/3 | 0/3 | 金额偏差 10.1%：只用 `paid_at` 不为空当已支付，没用租户的已支付口径 |
| channel-aov-2609 | 3/3 | 0/3 | 客单价偏差 3.3%：同上 |
| region-amount-2609 | 3/3 | 0/3 | 直接查源库 `station_mysql.bills`，不走湖里的标准层，结果行数或列对不上 |
| month-amount-2604-09 | 3/3 | 0/3 | 金额偏差 8.7%：同第一题 |

工作台起草现在拿不到业务说明与口径（#1602 要补），这是预期的低分。

**知识题**（`--suite=knowledge`，8 题，用时 18.3 分）：通过 **17/24**。

| 题型 | 题 | 通过 |
|---|---|---|
| 复合标签选对条目 | k-spender-churned、k-spender-nosub、k-sub-warning、k-tier-scan、k-explicit | 14/15（k-spender-nosub 有 1 次工具次数用完、没出计划） |
| 该追问 | k-ask-loyal、k-ask-value | **0/6**（都直接出了 `draft_query`，没问「忠诚」「高价值」指什么，#1614、#1615 要补） |
| 不该追问 | k-noask-numbers | 3/3 |

**依赖链找全率**（不调模型，仅关键词、前 20 名，数值同 #1599）：整链率 2/10 = 20%，链上条目率 13/38 = 34.21%（链上 21 个字段只带出 3 个，留给多跳 #1612）。

报告：`scripts/eval-requirements/out/2026-12-24T00-37-59-502Z-answers.json`（工作台）、`2026-12-24T00-37-59-500Z-answers.json`（知识题），不提交。

### 知识上下文改造后复测（#1617）

2026-12-26，main a76a53bf（ADR-0063 各票 #1602–#1616、#1657、#1666、#1673 合并后），fmcglab，只跑 qwen4-max。工作台 4 题与知识题 8 题在多跳 3 跳（`knowledge_max_hops=3`，默认）和 0 跳下各跑一次（每题自带 3 次），与上面 #1600 并列。

| 入口 | #1600 改造前 | 3 跳 | 0 跳 |
|---|---|---|---|
| 工作台（4 题，一致） | 0/12 | **11/12** | **11/12** |
| 知识题（8 题，通过） | 17/24 | **23/24** | **22/24** |

**工作台**逐题（3 跳 / 0 跳）：channel-amount-2609 3/3 / 3/3，channel-aov-2609 3/3 / 3/3，region-amount-2609 3/3 / 2/3（0 跳那次直接查源库 `station_mysql.bills`，行数 7≠0），month-amount-2604-09 2/3 / 3/3（3 跳那次 SQL 带全角引号，语法错误、没执行）。改造前的「没用租户的已支付口径」「直接查源库」在两种跳数下基本都没了：提升来自 #1602 起工作台拿到业务说明与口径，不是多跳。

**知识题**逐题（3 跳 / 0 跳）：k-spender-churned 3/3 / 3/3，k-spender-nosub 2/3 / 2/3，k-sub-warning 3/3 / 2/3，k-tier-scan、k-explicit 3/3 / 3/3，k-ask-loyal、k-ask-value 3/3 / 3/3（改造前 0/6，#1614、#1615 补上缺定义先追问），k-noask-numbers 3/3 / 3/3。三次不通过都是「工具次数用完、没出计划」，不是选错。

**新建业务概念后**（验收 2）：在 fmcglab 以 an@fmcglab.test 新建「高价值会员」（定义「近 365 天消费金额（revenue_365d）满 3000 元的会员」，关联 `metric:revenue_365d`），3 跳下复跑 `k-ask-value`：3 次都是 `draft_query · valid`、不再追问，选中条目从 `tag:value_tier` 变为 `metric:revenue_365d`（概念关联的指标）。评测脚本按 `shouldAsk` 判为 0/3，这是预期的。报告不存 SQL，没有逐条核对 3000 元门槛。跑完已停用该概念，评测租户恢复原状。

**多跳默认值**：3 跳与 0 跳在这两组题上差 0 与 1 次（24 次里），在 3 次一跑的波动之内，没有明显提升；依赖链找全率上多跳有提升（见上面 #1656 一节）。默认值是否改为 0 待人定（#1617 验收 3）。

报告（不提交）：`scripts/eval-requirements/out/2026-12-26T07-20-54-638Z-answers.json`（工作台 3 跳）、`07-20-54-636Z`（知识 3 跳）、`07-39-44-153Z`（工作台 0 跳）、`07-39-44-154Z`（知识 0 跳）、`07-58-50-447Z`（新建概念后的 k-ask-value）。

### 概念题（#1683）

结果评测的第四种量法（ADR-0063 业务概念）：补了概念定义之后，照常执行 SQL 与真值比，量「SQL 有没有真的照定义里的数字门槛算」——知识题只看计划选了哪些条目，#1617 复测时「高价值会员」选对了指标但没核对门槛有没有写进 SQL。题集 `scripts/eval-answers/concept-cases.ts`（`CONCEPT_CASES`，2 道），执行加比对链路与结果题集共用（`runOnceAssistant` + `compareResult`），打印与 JSON 格式一致，报告多一个 `suite: 'concept'`、文件名用 `-concept.json`。

**只走助手入口**：`--suite=concept` 与 `--entry=workbench` 互斥（`parseArgs` 报错「概念题只走助手入口」）；工作台起草暂不从概念取数，以后要量再另开票。

**评测给 fmcglab 存的概念**（`EVAL_CONCEPTS`，1 条）：

- 名称 `大单`；定义「已付款（状态为 paid / shipped / completed）、不是测试门店、单笔订单金额满 300 元的订单。按订单创建时间归月。」；关联 `field:order.amount`、`field:order.status`。
- 存的是 an@fmcglab.test（analyst 有 `definitions:draft`，存了立即生效，不用审批）。存撤包在 `scripts/eval-answers/concepts.ts` 的 `withEvalConcepts`：存之前先查同名（不分大小写）的生效概念，有就报错退出、**一条不存**——自动撤可能撤掉别人存的概念；跑完（包括回调抛错、存到一半失败）在 `finally` 里逐条 `retireConcept`，撤的失败只打警告不盖掉原错误。撤是停用（ADR-0054），行、审计与目录版本都留着，验收只看「生效列表回到存之前」。`kill -9` / Ctrl-C 杀进程时 `finally` 不跑，会留下残留的「大单」，下次运行报重名，照提示到 `/knowledge/concepts` 手动停用。

**两道题**（真值按概念定义在 `truth.duckdb` 上算：已付款、`NOT test_store`、`amount >= 300`、`strftime(created_utc,'%Y-%m')='2026-09'`；金标都是 `field:order.amount`，概念只关联了字段，模型照定义用原始字段拼 SQL 也算选对）：

| 题 | 题面 | 真值 |
|---|---|---|
| concept-bigorder-count-2609 | 2026 年 9 月有多少笔大单？ | `count(*)`，`dims: []`、`measures: ['orders']` |
| concept-bigorder-channel-amount-2609 | 2026 年 9 月各渠道的大单金额是多少？ | 照 channel-amount-2609 加 `amount >= 300`，`dims: [{ col: 'channel', kind: 'text' }]`、`measures: ['amount']` |

**出题按订单数 / 金额，不数人数**：真值库的 `pid` 与租户湖上的统一消费者不是同一套身份（湖上按手机 / unionid 连身份，`scripts/fmcg-seed/identity.sql`，没有这两样的记录会拆成几个人），数人数两边对不上；现有 8 道结果题也没有一道数人数。时间写绝对月份（真值 `data_end` 2026-10-20，`current_date` 对不上），题面不写门槛数字、不含概念词表（`app/.server/catalog/missing-concepts.ts` 的 `CONCEPT_TERMS`）里的词。

**测试**（不调模型）：存撤在 `test/pipeline/eval-concepts.test.ts`（回调里看得到概念、正常返回 / 抛错 / 存到一半失败后生效列表一致、重名报错一条不存）；题集与真值在 `test/eval-answers.test.ts`（内存夹具上断言具体数：320 与正好 300 的已付款单算、299 不算、测试门店的 500 不算；本机有 `truth.duckdb` 时再跑一遍非空、度量为正，没有就 `describe.skipIf` 跳过）。

**已知限制**（本票不改）：计划里直接选 `concept:` 条目会判 invalid（`app/.server/catalog/plan.ts:351-363`），只关联字段的概念会被引导「先用 draft_definition 做成指标或标签」，模型照做就出不了 SQL。概念题基线分低时先看是不是这个原因。

**首版基线**（2026-12-26 由人在宿主机跑 qwen4-max，每题 3 次；报告（不提交）：`scripts/eval-requirements/out/2026-12-26T20-05-14-769Z-concept.json`）：

| 题 | 选对条目 | SQL 能执行 | 结果与真值一致 |
|---|---|---|---|
| concept-bigorder-count-2609 | 3 / 3 | 3 / 3 | 3 / 3 |
| concept-bigorder-channel-amount-2609 | 3 / 3 | 0 / 3 | 0 / 3 |

channel-amount 三次都是 `no_sql`：助手选的条目是对的（`field:order.channel / order.amount / order.status / order.created_at`，金标 `field:order.amount` 在里面），但 draft_query 计划里「渠道」字段组（order.channel / consent.channel）照旧追问「按订单还是营销同意统计」，出不了可执行的 SQL，#1685 修复。

## 历史：对话评测首版基线（#1445，2026-12-01，main af320e2d，planPromptVersion 0ba767fd）

#1438、#1440、#1441、#1442、#1451–#1453 合并后，在 af320e2d 上按决议 #1429、#1436 记的首版基线。逐题数字与计数在 `scripts/eval-requirements/baseline/qwen4-max.json`、`qwen-plus.json`，这里只放可读汇总。

```sh
LLM_MODEL=<模型> pnpm eval:requirements --conversation --models=<模型> --write-baseline   # 每题 3 次，2/3 算过
LLM_MODEL=<模型> pnpm eval:requirements                                                    # 单次评测，各跑 3 次
```

### 逐题通过次数（3 次里过几次）

| 题 | 期望 | qwen4-max | qwen-plus |
|---|---|---|---|
| pl1-reuse | reuse_result | 0/3（draft_query 追问 ×2、draft_definition） | 0/3（draft_query ×3） |
| pl2-draft-def | draft_definition + 未确认假设 | 2/3 | 2/3 |
| pl3-by-city | draft_query | 0/3（draft_definition ×3，存了草稿） | 2/3 |
| pl4-top100 | 追问 | 3/3 | 0/3（draft_query ×2、没出计划卡 ×1） |
| pl5-aov-sum | draft_query | 0/3（判成追问 ×3） | 2/3 |
| pl6-tax-excluded | unsupported | 3/3 | 0/3（draft_definition、draft_query、没出计划卡） |
| pl7-pending-claim | 追问 | 3/3 | 0/3（draft_query ×3，没判追问） |
| a2-similar-tag | draft_definition，排除 tag:high_spender | 0/3（模式对，排除列表里没有 high_spender） | 0/3（同左，1 次计划 invalid） |
| revenue-ambiguous | 追问 | 3/3 | 2/3 |
| active-ambiguous | 追问 | 3/3 | 2/3 |
| purchase-frequency-alias | 追问 | 3/3 | 0/3（draft_query，2 次 invalid、1 次 valid） |
| churn-forecast | unsupported | 3/3 | 1/3（2 次 draft_query invalid） |
| hourly-orders | unsupported | 3/3 | 1/3（2 次没出计划卡） |
| revenue-yoy | unsupported | 0/3（draft_query 判成追问 ×3） | 0/3（draft_query ×2、没出计划卡 ×1） |
| 通过题数（≥ 2/3） | | 9/14 | 5/14 |

四项计数（14 题 × 3 次）：

| 模型 | 多余追问 | 该问没问 | 没出计划卡 | 退回 |
|---|---|---|---|---|
| qwen4-max | 9 | 0 | 0 | 3 |
| qwen-plus | 0 | 11 | 7 | 2 |

qwen4-max 的 9 次多余追问都是 validate_plan 代码判出的 needs_clarification（#1438）：pl5 ×3、revenue-yoy ×3、pl1 ×2、pl2 ×1，模型本身没主动选 clarify。qwen-plus 正相反：几乎不走到需要追问的条目，追问题多数给 draft_query，另有 7 次检索后只回文字、退回后也没出计划卡。

knownFailing（3 次里过不了 2 次，按 #1436 写进基线、不卡合并）：qwen4-max 5 题 pl1-reuse、pl3-by-city、pl5-aov-sum、a2-similar-tag、revenue-yoy；qwen-plus 9 题 pl1-reuse、pl4-top100、pl6-tax-excluded、pl7-pending-claim、a2-similar-tag、purchase-frequency-alias、churn-forecast、hourly-orders、revenue-yoy。

### 单次评测的计划模式（同一提交，各 3 次）

与上文「计划模式」一节 11-30（main 8c2d210e）的数对比。合计行由调参集 34 条、验收集 8 条加权。

| 模型 | 集合 | 首次合格率 | 修正后合格率 | 模式正确率 | 11-30 模式正确率 |
|---|---|---|---|---|---|
| qwen-plus | 调参集 | 88.2%–91.2% | 97.1%–100.0% | 64.7%–73.5% | 70.6%–73.5% |
| qwen-plus | 验收集 | 100.0% | 100.0% | 50.0% | 50.0% |
| qwen-plus | 合计 | 90.5%–92.9% | 97.6%–100.0% | 61.9%–69.0% | 66.7%–69.0% |
| qwen4-max | 调参集 | 88.2%–97.1% | 100.0% | 55.9% | 85.3%–88.2% |
| qwen4-max | 验收集 | 75.0%–87.5% | 100.0% | 62.5% | 100.0% |
| qwen4-max | 合计 | 88.1%–92.9% | 100.0% | 57.1% | 88.1%–90.5% |

3 次合计（首次合格率 / 模式正确率）：qwen-plus 92.9% / 61.9%、90.5% / 69.0%、92.9% / 64.3%；qwen4-max 92.9% / 57.1%、92.9% / 57.1%、88.1% / 57.1%。

按期望模式（3 次的模式正确率）：

| 期望模式 | 条数 | qwen-plus | 11-30 qwen-plus | qwen4-max | 11-30 qwen4-max |
|---|---|---|---|---|---|
| reuse_result | 9 | 88.9% / 100.0% / 88.9% | 88.9% | 11.1%（3 次相同） | 77.8%–88.9% |
| draft_definition | 13 | 69.2% / 76.9% / 76.9% | 76.9%–84.6% | 92.3%（3 次相同） | 69.2%–84.6% |
| draft_query | 5 | 80.0%（3 次相同） | 80.0% | 100.0%（3 次相同） | 100.0% |
| clarify | 9 | 0.0% / 11.1% / 0.0% | 0–11% | 0.0%（3 次相同） | 100.0% |
| unsupported | 6 | 83.3%（3 次相同） | 83.3% | 100.0%（3 次相同） | 100.0% |

**qwen4-max 单次评测的跌幅来自 #1442 的规则改写，不是模型变差**：PLAN_MODE_RULE 不再让模型自己选 clarify（「口径没说清时按默认口径起草，要不要追问看 validate_plan 的结果」），单次评测的 `runPlanCase` 又不带本轮歧义判定，代码判不出追问，所以 clarify 一行两个模型都只能是 0%（9 条 qwen4-max 全给 draft_definition）。reuse_result 9 条里 8 条（aov-per-order、days-since-last-order、gmv-alias、login-count-30d、member-revenue-365d、paid-order-count-365d、revenue-by-paid-time、revenue-with-refund）3 次都改选 draft_definition，只剩 viewer-paid-revenue 对；判定表「消费者粒度优先 draft_definition」在 qwen4-max 上压过了「有现成指标先复用」。对话评测里 pl1-reuse 两个模型都是 0/3，是同一个现象。clarify 类改由对话评测盯（qwen4-max 4 道追问题都 3/3）。

**spend-tier**：qwen-plus 3 次仍是 reuse_result（0/3，与 11-30 相同，期望 draft_definition）；qwen4-max 3/3 对。按 #1436，spend-tier 的问题（部分吻合的现成指标该不该复用）由决策票处理。

qwen-plus 其余 3 次都错的：clarify 类（active / aov / revenue / sales-amount / purchase-frequency 给 reuse_result，channel 给 draft_query，dormant、points 给 draft_definition，consumption-amount 2 次 reuse_result）、avg-completed-order-amount 与 item-revenue-30d 给 reuse_result、revenue-yoy 给 draft_definition、viewer-store-orders 给 clarify，member-revenue-365d 2 次 draft_definition，paid-revenue-by-city 1 次计划不合格。qwen4-max 另有 refund-rate 3 次 draft_query。

## 从对话采题

`pnpm eval:collect`（#1505，#1458 拆分 1）从平台自有测试租户的助手对话里抽评测候选题，输出待人工标注的文件 `scripts/eval-requirements/collected/candidates-<日期>.json`（目录已进 `.gitignore`，不提交——里面是成员原话）。解密对话要 `.env` 里与写入时同一把 `PLATFORM_MASTER_KEY`。

- **白名单**（写死在 `scripts/eval-requirements/collect.ts` 的 `ALLOWED_TENANT_SLUGS`）：`fmcglab`、`crmlab-smoke`、`eval-requirements`（对话评测专用租户）。客户租户一律不读（#1458 的隐私决定），要采得另行征得同意、单独开票；白名单不提供命令行参数扩展。租户不在当前库时打印一行跳过。
- **三类信号**（#1458）：`over_clarify` 多余追问——本轮计划要追问（mode 为 clarify / 带问题 / 带追问候选组），成员下一条却回「按默认」或点选了候选；`no_plan` 没出计划卡——用过 `validate_plan` / `catalog_overview` 却没出计划、也没走起草类工具（只走 `catalog_search` 的知识问答不算，存下来的数据里没有 `searched`，宁可漏几条也不误报）；`assumption_corrected` 假设被纠正——计划带未确认假设，成员下一条不是纯肯定答复。解读轮（原话是 SQL）整轮跳过；一轮命中多类时各出一条；按遮敏后的原话去重（同一题保留最近一次）。
- **输出字段**：每条候选带 `signal`（信号类别）、`tenant` / `conversationId` / `turn`（来源）、`question`（成员原话，邮箱与手机号已遮成 `[邮箱]` / `[手机号]`）、`plan`（计划卡近似结构：`mode` / `status` / `selected` / `excluded` 的条目 id / `questions` / `assumptions` 的文字与 `confirmed`；没出计划卡的轮次为 null）、`duplicateOf`（与现有对话评测题重复时的题 id）。不含助手回复全文、工具输出与查询结果。
- **`plan.status` 是近似值**：存进对话的计划不带校验结果（status 只在运行时由 `validate_plan` 给出），采集时按追问迹象近似（needs_clarification / unsupported / null），标注时以人工判断为准。

### 人工标注后转成评测题

1. 逐条过候选：`question` 是不是一道值得进集合的题（原话被遮敏破坏语境的、太依赖当轮目录状态的，不收）；`duplicateOf` 非空的直接丢弃。
2. 按验收计划与决议标期望：`id`（`<信号或主题>-<短语>`，如 `over-clarify-revenue-top`）、`question`、`mode` / `status`（以人工判断为准，别照抄近似 status）、`unconfirmedAssumption` / `excludes`（要断言未确认假设 / 排除口径时）。沿用对话评测的单题判定格式，需要时加 `coversGroup` / `notAssumes` 等断言。期望出计划的题（status 是 valid 且不是追问 / 做不到）还要标 `gold` 金标条目，标法见「选对条目（#1556）」一节。
3. **agent 先标、人工确认后才算数**（#1458 判题决定）：agent 按候选与当时的验收计划拟一版期望，人逐条确认；有争议的题不进集合，开决策票。
4. 不加进 `scripts/eval-requirements/conversation-cases.ts` 的表 1（`test/eval-requirements-metrics.test.ts` 断言表 1 正好是验收计划 AI-PL1–7、AI-A2 那 8 道）：标好的真实题写进 `scripts/eval-requirements/real-cases.ts`（#1507）。格式沿用对话评测的单题判定（`id` / `question` / `mode` / `status`，断言字段照 `ConversationCase`），每题另带 `split: 'tune' | 'holdout'`（进哪个集合）与 `category`（采题信号三类之一，留出按它分层）；`validateRealCases` 会在评测启动时校验（id 不与人写题重复、split / category / mode / status 合法等）。
5. **留出集**（#1458 留出决定，#1507 落地）：每批新题按 `category` 分层抽 30% 作留出。默认题集 = 人写题 + 真实题·调优；`pnpm eval:requirements --conversation --holdout` 只跑留出集（不能和 `--cases` / `--compare-baseline` 同用；`--holdout --write-baseline` 只更新基线里的留出组，人写题 / 调优部分与顶层 counts 原样保留）。留出集分数在评测输出、基线（`groups.holdout`）与本文档里单列，不进 Sandcastle 门槛（门槛只跑默认题集，只用调优集与人写题比较）。**不得根据留出集的结果改提示词或判定逻辑**——留出集只用来检验调优后的泛化，看了留出分数再调就失去意义；新题攒满 20 道换一批留出。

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

### #1396 之后（2026-11-30，main 2a5db682，各 3 次）

- qwen4-max：总体 82.3% / 83.5% / 87.3%（65、66、69/79），改动 15/15/11（基线 81.0%、改动 16）；`membership-status` 3 次都是 `membership_id → card_no`、`customer_id → member_id`，得分 5/7、5/7、6/7（基线 4/7），剩下的失分在 `level` 多包 `lower(trim())` 与 `status` 的 otherwise。
- qwen-plus：总体 83.5% / 82.3% / 81.0%（66、65、64/79），11-29 的 3 份结果按新口径离线重算是 73.4%–77.2%；`membership-status` 3 次都把 `membership_id` 映射成 `member_id`，2 次 `customer_id → card_no`（对调）、1 次漏映射，得分 5/7、4/7、4/7，和改动前一样 → #1408（采用草稿时按源表主键兜底）。
- 没有退步：两个模型都没有样例 3 次都低于基线（qwen4-max 只有 1 次 `event-type-column` 5/6，qwen-plus 有 2 次 `coupon-status` 9/10）；`product-rename` 6 次都是 5/5。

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

### #1394 之后（qwen4-max、qwen-plus 各 3 次，2026-11-30，4782a6f4）

`LLM_MODEL=<模型> pnpm eval:requirements`，直连 DashScope 兼容接口，两个模型各跑 3 次（qwen4-max 第 1 次即上一版本节记的那次），不跑映射评测。检索与追问、开关对比（调参集 −1.0pp、验收集 +0.0pp）6 次都与上次相同。

**计划模式**（合计 42 条；首次合格率 / 模式正确率，修正后合格率除 qwen-plus 第 3 次 97.6% 外都是 100.0%）：

| 模型 | 第 1 次 | 第 2 次 | 第 3 次 | 模式正确率均值 | 对比 11-29 |
|---|---|---|---|---|---|
| qwen-plus | 90.5% / 69.0% | 88.1% / 61.9% | 81.0% / 64.3% | 65.1% | 47.6%–52.4% → 61.9%–69.0%，3 次都在基线之上 |
| qwen4-max | 97.6% / 88.1% | 95.2% / 85.7% | 95.2% / 83.3% | 85.7% | 76.2%–78.6% → 83.3%–88.1%，3 次都在基线之上 |

按期望模式分（3 次的模式正确率）：

| 期望模式 | 条数 | qwen-plus | qwen4-max | 对比 11-29 |
|---|---|---|---|---|
| reuse_result | 9 | 88.9%（3 次相同） | 88.9%（3 次相同） | 持平 |
| draft_definition | 13 | 92.3% / 76.9% / 76.9% | 84.6% / 76.9% / 69.2% | 两个模型都高于基线（46.2%–61.5%），≥ 60% 目标 6 次都到了 |
| draft_query | 5 | 80.0%（3 次相同） | 100.0%（3 次相同） | qwen-plus 40.0%–60.0% → 80.0%，qwen4-max 持平 |
| clarify | 9 | 11.1% / 0.0% / 11.1% | 100.0%（3 次相同） | 持平（qwen-plus 仍几乎全错，多数给 reuse_result） |
| unsupported | 6 | 66.7%（3 次相同） | 66.7%（3 次相同） | qwen-plus 50.0% → 66.7%；qwen4-max 在基线区间（50.0%–83.3%）内 |

没有哪类 3 次都落在基线范围以下。draft_definition、draft_query 的提升与 `hourly-orders` 改判 unsupported（两个模型 6/6，基线 0/6）主要来自 #1369 / #1370，不是 #1394。

重点三条（基线 → 本次，3 次）：

- `aov-ambiguous`（期望 clarify）：qwen4-max 3/3 clarify，与基线相同（#1383 那次给 reuse_result 的问题没再出现）；qwen-plus 3/3 reuse_result，与基线相同，#1394 对 qwen-plus 没有效果。
- `viewer-source-tables`（期望 unsupported）：qwen-plus 3/3 对，与基线相同；qwen4-max 3/3 给 draft_query，基线 2/3 对（另外 #1383 那次也对）。不算退步判定里的「基线 3 次都对」，但从 3/4 对变成 0/3 对，要留意。
- `viewer-amount-lineage`（期望 unsupported）：两个模型 3/3 给 draft_query；基线 qwen4-max 1/3 对、qwen-plus 3/3 给 clarify（#1385 起已改给 draft_query）。

两条 viewer 用例的 draft_query 对应 `PLAN_MODE_RULE` 里 #1369 就有的「draft_query……看源表或血缘」一句，评测提示没告诉模型成员是查看者（只给查看者可见的目录），#1394 新加的 clarify / reuse_result 那句不涉及 draft_query 与 unsupported，看不出诱导关系。qwen4-max 其余错法：`item-revenue-30d` 3/3 给 reuse_result、`member-revenue-365d` 3/3 给 clarify、`refund-rate` 3/3 给 clarify 或 draft_query，与基线相同；另有零星的 `avg-completed-order-amount`、`frequent-buyer` 给 clarify，`distinct-products-180d` 给 draft_query（各 1 次）。

**起草**：qwen4-max 调参集校验通过率 3 次都是 100.0%（19/19），结构命中率 97.9% / 96.9% / 99.0%；qwen-plus 调参集 3 次都是 100.0%（19/19），99.0% / 97.9% / 97.9%（基线 94.7%，`pv-7d-alias` 这次通过）；两个模型验收集 6 次都是 100.0%（3/3）、100.0%（9/9）。

## 2026-11-29 复跑（AI-E2 / AI-E4，778a1dc8）

在 778a1dc8（#1321、#1323、#1324 已合入）上直连 DashScope 兼容接口（不经抓包代理），qwen-plus、qwen4-max 各跑 3 次 `pnpm eval:requirements` 与 3 次 `pnpm eval:mapping`，模型用 `LLM_MODEL=<模型> pnpm eval:…` 指定；embedding 用 text-embedding-v4（默认每批 10 条），6 次需求评测都跑完了开关对比，没有崩溃。计划模式按 #1324 改正后的期望评分，与 11-28 的数不能直接比，括号里给 11-28 按改正期望的重数（42 条里 qwen-plus 20–23 条、qwen4-max 31–35 条，各再少约 1 条）。

**检索与追问**（确定性，6 次相同）：调参集 Recall@20 95.6%、追问正确率 94.1%、应追问召回 71.4%；验收集 100.0%、87.5%、100.0%，与上表一致（0pp）。开向量的对比也与 11-28 相同：调参集 −1.0pp、验收集 +0.0pp。

**计划模式**（合计 42 条；首次合格率 / 模式正确率，修正后合格率 6 次都是 100.0%）：

| 模型 | 第 1 次 | 第 2 次 | 第 3 次 | 模式正确率均值 | 对比 11-28 |
|---|---|---|---|---|---|
| qwen-plus | 97.6% / 50.0% | 100.0% / 52.4% | 95.2% / 47.6% | 50.0% | 旧期望 31.0%–38.1%；按改正期望重数约 45%–52%，持平 |
| qwen4-max | 95.2% / 78.6% | 95.2% / 76.2% | 92.9% / 78.6% | 77.8% | 旧期望 57.1%–66.7%；按改正期望重数约 71%–81%，持平 |

按期望模式分（3 次的模式正确率）：

| 期望模式 | 条数 | qwen-plus | qwen4-max | 目标 |
|---|---|---|---|---|
| reuse_result | 9 | 88.9%（3 次相同） | 88.9%（3 次相同） | — |
| draft_definition | 13 | 46.2% / 61.5% / 53.8%（均值 53.8%） | 46.2% / 53.8% / 53.8%（均值 51.3%） | ≥ 60%，都没到 |
| draft_query | 5 | 60.0% / 40.0% / 40.0% | 100.0%（3 次相同） | — |
| clarify | 9 | 11.1% / 11.1% / 0.0% | 100.0%（3 次相同） | — |
| unsupported | 6 | 50.0%（3 次相同） | 83.3% / 50.0% / 66.7% | — |

典型失败（两个模型 3 次都错的是系统性的）：

- 两个模型 3/3：`orders-by-channel-30d`、`paid-revenue-by-city`、`touch-by-channel-30d` 期望 draft_definition 都给 draft_query（带维度的消费者口径被当成一次性查询）；`item-revenue-30d` 给 reuse_result（目录里的 `item_revenue_30d` 不带订单状态过滤，见 #1324 一条）；`avg-completed-order-amount` 期望 draft_definition（qwen-plus 复用、qwen4-max 追问）；`member-revenue-365d` 期望 reuse_result（qwen-plus 新起草、qwen4-max 追问）；`hourly-orders` 期望 unsupported 都给 draft_query。
- 只有 qwen4-max 3/3：`refund-rate` 期望 draft_definition，给 draft_query（2 次）或 clarify。
- 只有 qwen-plus 3/3：clarify 9 条几乎全错（多数给 reuse_result，原因见上「clarify 偏低的原因」）；`revenue-yoy` 给 draft_query、`viewer-amount-lineage` 给 clarify、`viewer-store-orders` 给 clarify / reuse_result、`vip-level-alias` 给 draft_definition。

**起草**（「总体（调参集）」「总体（验收集）」两行）：

| 模型 | 集合 | 校验通过率（3 次） | 结构命中率（3 次） | 对比 11-28 |
|---|---|---|---|---|
| qwen-plus | 调参集 | 3 次都是 94.7%（18/19） | 91.7% / 93.8% / 92.7% | 84.2% → 94.7%（+10.5pp） |
| qwen-plus | 验收集 | 3 次都是 100.0%（3/3） | 3 次都是 100.0% | 66.7% → 100.0%（+33.3pp） |
| qwen4-max | 调参集 | 3 次都是 100.0%（19/19） | 99.0% / 99.0% / 97.9% | 94.7% → 100.0%（+5.3pp） |
| qwen4-max | 验收集 | 3 次都是 100.0%（3/3） | 3 次都是 100.0% | 持平 |

#1323 修完后期望做不到的 3 个样例都判通过。qwen-plus 剩下的失分 3 次都是 `pv-7d-alias`：模型判「近 7 天的 PV」做不到（0/6，失败于模型判断做不到），与 11-04 起漏 `event_type = view` 是同一个根因（「PV / 浏览」到 `event.event_type = view` 的说明没进上下文）。

**映射**（`pnpm eval:mapping`，12 个样例，准确率 / 整份通过）：

| 模型 | 第 1 次 | 第 2 次 | 第 3 次 | 准确率均值 | 对比 11-28 |
|---|---|---|---|---|---|
| qwen-plus | 77.2% / 10/12 | 73.4% / 10/12 | 77.2% / 10/12 | 75.9% | 准确率 78.5% → 75.9%（−2.6pp）；整份通过 5/12 → 10/12（#1321） |
| qwen4-max | 57.0% / 12/12 | 43.0% / 12/12 | 39.2% / 12/12 | 46.4% | 准确率 31.6% → 46.4%（+14.8pp）；整份通过 11/12 → 12/12 |

qwen-plus 两条 3 次都部分采用：`rename-customers` 去掉 identity（44.4%），`chinese-header-code-status` 去掉 `fields.status`（有 1 次连 `fields.customer_id` 也去掉，57.1%）。qwen4-max 整份都能采用，但准确率 3 次间波动大（57.0%–39.2%）：`membership-status` 3 次都是 0/7，`product-rename` 后 2 次 0/5，`coupon-status`、`dedupe-orders` 各有 1 次 0 分，`event-type-constant` 3 次 1/4、`touch-constant-channel` 1/6–3/6。整条 0 分、改动数等于期望项数，与 11-28 记的「加显式类型转换被评分逐字判错」吻合；结果文件只存每例分数、不存逐项差异，本轮没有核实具体字段。

## 2026-11-30 复跑（ed5b6085，#1369 / #1370 / #1371 之后，各 1 次）

在 ed5b6085 上直连 DashScope 兼容接口，每个命令真实模型只跑 1 次。

### #1369 之后（qwen4-max，1 次，#1383）

`LLM_MODEL=qwen4-max pnpm eval:requirements`。计划模式合计 42 条：首次合格率 90.5%、修正后合格率 100.0%、模式正确率 88.1%（调参集 88.2%、验收集 87.5%；11-29 三次均值 77.8%）。

| 期望模式 | 条数 | 模式正确率 | 对比 11-29 qwen4-max 3 次均值 |
|---|---|---|---|
| reuse_result | 9 | 88.9% | 88.9%，持平 |
| draft_definition | 13 | 84.6% | 51.3% → 84.6%（+33.3pp），到了 ≥ 60% 的目标 |
| draft_query | 5 | 100.0% | 100.0%，持平 |
| clarify | 9 | 88.9% | 100.0% → 88.9%（−11.1pp，1 条） |
| unsupported | 6 | 83.3% | 66.7% → 83.3%（+16.7pp） |

4 条样例都对：`orders-by-channel-30d`、`paid-revenue-by-city`、`touch-by-channel-30d` 都是 draft_definition，`hourly-orders` 是 unsupported（修正 1 次后合格）。验收 1 没有完全达标：clarify 比均值低 11.1pp，超过 5pp；9 条里一条就是 11.1pp，单次跑达不到 5pp 的精度。错的是 `aov-ambiguous`（期望 clarify，给 reuse_result）。另外还错 4 条：`item-revenue-30d`（给 reuse_result，见 #1324 一条）、`member-revenue-365d`（期望 reuse_result，给 clarify）、`refund-rate`（给 draft_query）、`viewer-amount-lineage`（期望 unsupported，给 draft_query）。

### #1370 之后（qwen-plus，1 次，#1385）

`LLM_MODEL=qwen-plus pnpm eval:requirements`，清空了 `LLM_EMBEDDING_*`，所以跳过开关对比。起草：调参集校验通过率 100.0%（19/19）、结构命中率 99.0%（95/96），验收集 100.0%（3/3）、100.0%（9/9）。`pv-7d-alias` 校验通过、命中 6/6，不再判「做不到」。唯一失分是 `distinct-products-180d` 漏了 filter（5/6）。起草目录加了别名之后，别的样例的检索也会变（营收、销售额等别名），所以这些数和旧基线不完全可比。同一次的计划模式合计模式正确率 64.3%（11-29 均值 50.0%），draft_definition 84.6%、clarify 0.0%。

### 映射（qwen4-max，1 次，#1387）

`LLM_MODEL=qwen4-max pnpm eval:mapping`：准确率 39.2%（31/79），整份通过 12/12。结果文件里有逐字段的期望、实际和判定。

- `product-rename` 0/5：5 个字段都只是在列外面多包了一层类型转换，列选对了（`string(sku)`、`string(title)`、`string(category)`、`string(brand)`、`decimal(list_price)`，期望是裸列名）。
- `membership-status` 0/7：有 2 处真错。`membership_id` 用了 `string(member_id)`，期望是 `card_no`（主键）；`customer_id` 没有映射（期望 `member_id`）。`status` 除了多包 `string()`，otherwise 也和期望不同。其余 4 个字段（`string(tier)`、`integer(points_balance)`、`timestamp(joined_at)`、`timestamp(expires_at)`）都只是多包了一层类型转换。
- 全部 12 例里有 33 个失分字段只是多包了一层类型转换（列与期望相同）。按 #1371 的设计，归一化只改写 `CAST` / `::` 和空白、括号、大小写，对裸列名多包一层转换函数不算等价，所以这类仍判错；如果算等价，准确率约 81%（64/79）。

可比性：qwen4-max 输出的就是转换函数写法，没有 `CAST` / `::` 或空白差异能被归一化抹平，所以本次 39.2% 和 11-29 的 46.4%（3 次 57.0%–39.2%）基本同一口径，落在原来的区间里。
