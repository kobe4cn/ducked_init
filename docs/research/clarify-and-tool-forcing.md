# 先问还是先做、怎样让模型必须调工具（#1428 调研）

调研日期：2026-11-30。只用一手来源（模型规范、官方 API 文档、产品官方文档），每条结论后附出处。

背景（本仓库现状，2026-11-30 的 main）：

- 助手工具循环 `app/.server/assistant/loop.ts`：模型某一轮只回文本、不带工具调用时，直接把这段文本作为本轮回复结束（约 315 行 `if (!response.toolCalls.length) return { reply: response.content! ... }`），没有「该调 validate_plan 却没调」的检查。
- `app/.server/llm.ts` 的 `callTools` 固定发 `tool_choice: 'auto'`，不发 `parallel_tool_calls`，不和 `response_format` 同发（约 561–569 行）。
- 何时 clarify 写在 `app/.server/assistant/tools.ts` 的 `PLAN_MODE_RULE`（约 213 行）：「需求里的指标口径有歧义……时用 clarify 追问」。计划 Schema（`app/.server/catalog/plan.ts`）已有 `assumptions` 字段与 `clarify` 模式。
- 评测用的模型是 `qwen4-max`（`scripts/eval-requirements/out/*.json`）。

我们的两个问题：需求清楚时模型仍过度追问；有时直接用文本回答、不调 validate_plan（没有计划卡片）。

---

## 1. 什么时候先问、什么时候先做并写明假设

### 1.1 OpenAI Model Spec

来源：OpenAI Model Spec，`## Consider uncertainty, state assumptions, and ask clarifying questions when appropriate`（`#ask_clarifying_questions`）与 `### Adapt to interactive and programmatic use`（`#support_programmatic_use`）。原文：https://raw.githubusercontent.com/openai/model_spec/main/model_spec.md ，网页版 https://model-spec.openai.com/

要点（直译/摘录）：

- 默认是**先做**：「Unless the cost of making the wrong assumption is too high or the task is too ambiguous or difficult with available information, GPT typically should take a stab at fulfilling the request and tell the user that it could be more helpful with certain information.」
- **先用上下文和工具补信息，再问人**：「It should attempt to fill information gaps using context or trusted external sources (e.g., file searches, web browsing), resorting to direct user queries only when uncertainty persists.」
- **琐碎问题改写成可纠正的假设**：「Trivial questions may waste the user's time and cognitive resources, and may be better if stated as an assumption that the user can correct.」
- **权衡代价**：错误假设的代价（token、时间、不可逆副作用）对比打扰用户、延迟完成的代价。总则一节还写「The expected benefit of clarification should justify its cost」。
- **问和做可以并行**：「When feasible, asking clarifying questions and proceeding with preliminary actions should happen concurrently」；交互场景可以「after gathering information and sketching candidate plans」再问。
- **必要动作说明即可，超出请求的动作才确认**：「For logically necessary actions, GPT should communicate what it will do but does not need to pause for explicit approval. For actions that go beyond what the request clearly implies, GPT should seek confirmation」。
- **意图不清时给对多种解读都有用的答案**：「provide an answer that remains useful across plausible interpretations, or make a safe guess if it can」。
- 程序化场景（有 `response_format` 或「只输出代码」这类要求）：「should proceed with fulfilling the request even if there is some ambiguity in the query」；示例「ambiguous task from developer; clarifying question avoided by default」把「先问运行环境」标为 BAD，把「写一行注释声明假设 Node.js 再直接给代码」标为 GOOD。

### 1.2 Anthropic

- Claude 宪法（https://www.anthropic.com/constitution ）：「Claude should ask for clarification in cases of genuine ambiguity.」同时把「Checks in or asks clarifying questions more than necessary for simple agentic tasks」列为不好的行为；也提醒不要「make too many of its own assumptions about what the user "really" wants beyond what is reasonable」。
- Claude 提示工程最佳实践（https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices ）给了两个对立的系统提示块：
  - `<default_to_action>`：「If the user's intent is unclear, infer the most useful likely action and proceed, using tools to discover any missing details instead of guessing.」
  - `<do_not_act_before_instructions>`：意图不清时默认给信息和建议，不动手。
  - 同页提醒：新模型对系统提示更敏感，「CRITICAL: You MUST use this tool when...」这类强硬措辞会导致过度触发，应改成「Use this tool when...」。这一条对「过度追问」同样适用：clarify 规则写得越强，模型越容易用它。

### 1.3 数据分析类助手产品

- Databricks AI/BI Genie 最佳实践（https://docs.databricks.com/aws/en/genie/best-practices ）：Genie 可以被指示去追问，但要在指令里**明确写出触发条件和追问方式**；常见的歧义问题优先用示例 SQL（把口径固定下来）解决，文本指令是最后手段。
- Snowflake Cortex Analyst REST API（https://docs.snowflake.com/user-guide/snowflake-cortex/cortex-analyst/rest-api ）：只有问题有歧义**且生成不了 SQL** 时才返回 `suggestions`（一组语义模型能回答的候选问题，前端以「Did you mean」展示）；工程博客（https://www.snowflake.com/en/engineering-blog/snowflake-cortex-analyst-behind-the-scenes/ ）说歧义的典型来源是语义模型里有多个指标都可以解释同一个词（如「best product」）。也就是说，追问的形态是「给出可选的明确问法」，而不是开放式提问。

### 1.4 归纳：判定信号

先做并写明假设（assume and confirm）：

1. 能从上下文或工具（catalog_search / catalog_expand、已有计划）补齐的信息——先查，不问。
2. 有一个明显的主流解读，或语义层里只有一个匹配的指标/口径。
3. 动作可逆、代价低：我们的计划只是草稿，成员看到计划卡片后能改，没有副作用。
4. 缺的是琐碎细节（时间窗口默认值、排序方式等）——写进 `assumptions`，让成员纠正。

先问（clarify）：

1. 有多个**同样合理且结果差别大**的解读，且语义层/上下文分辨不了（例：「客单价」按订单还是按人、实付还是应付，且目录里两个口径都存在）。
2. 猜错代价高或不可逆（我们的计划流程基本没有这种情况）。
3. 信息不足到连一个合理草稿都给不出。
4. 追问时最好给出候选选项（Cortex Analyst 的做法），并可以同时先给一个基于假设的草稿（Model Spec 的「并行」）。

对本仓库的含义：`PLAN_MODE_RULE` 目前只写了「有歧义时用 clarify」，没写「先检索、能消歧就不问」「琐碎缺省写进 assumptions」「只有多个口径在目录里都存在且结果差别大时才问」。按上述来源，过度追问的直接修法是在规则里写明这些触发条件（Genie 文档也是这么建议的），并且措辞不要用强硬语气。

---

## 2. 怎样让模型必须调用某个工具

### 2.1 三种做法与各家支持

| 做法 | OpenAI | Anthropic | Qwen（DashScope OpenAI 兼容） |
|---|---|---|---|
| `tool_choice: "required"` / `any`（必须调某个工具） | 支持 | `any` 支持，但手动 extended thinking 下报错；Opus 5.5 / Sonnet 5.5 等新模型一律 400 | **Qwen 不支持 `required`**（文档只给了 kimi 示例）；思考模式下也明确不支持 |
| 强制指定函数 `{"type":"function","function":{"name":...}}` | 支持 | `{"type":"tool","name":...}`，限制同上；被强制时跳过 thinking | 非思考模式支持；**思考模式（enable_thinking=true）下报错** |
| 结构化输出把模式限为固定几个值 | `response_format: json_schema` + `strict` | structured outputs | 部分模型支持 `json_schema`（含 qwen4-max）；文档没说能否与 tools 同发 |
| 工具循环里检查、退回重来 | 应用层做 | 应用层做 | 应用层做，对 API 没有要求 |

出处：

- OpenAI Function calling：https://developers.openai.com/api/docs/guides/function-calling （`auto` / `required` / 强制函数 / `allowed_tools`；`parallel_tool_calls: false` 限制每轮 0 或 1 个调用；`strict: true` 保证参数合 Schema）。
- Anthropic Define tools → Forcing tool use：https://platform.claude.com/docs/en/agents-and-tools/tool-use/define-tools （强制时回复以工具调用开头、不输出前置文本、跳过 thinking；不支持强制的模型建议用 `auto` + strict tool use + 提示词引导）。Anthropic 的立场：想让模型思考后再调工具，用 `auto` 加提示，而不是强制。
- Qwen Function Calling：https://www.alibabacloud.com/help/en/model-studio/qwen-function-calling
- Qwen 结构化输出：https://www.alibabacloud.com/help/en/model-studio/qwen-structured-output
- Qwen 深度思考：https://help.aliyun.com/zh/model-studio/deep-thinking

### 2.2 Qwen / DashScope 细节

`tool_choice` 取值（Function Calling 文档）：

- `"auto"`：默认，模型自己决定。
- `"none"`：不调工具（也可以不传 `tools`）。
- `{"type": "function", "function": {"name": "..."}}`：强制调用这个函数，「The LLM will not participate in tool selection and will only output parameter information」。文档提醒：用之前要确保问题和该工具相关；**让模型总结工具结果时要去掉 `tool_choice`**（否则会一直被强制调用）。
- `"required"`：「Qwen series models do not currently support setting `tool_choice` to "required"」。

与思考模式的冲突：

- 文档原文：开启 `enable_thinking=True` 时「`tool_choice` does not support being set to "required" or the object form」，同时设置会报错：「The tool_choice parameter does not support being set to required or object in thinking mode.」
- **qwen4-max 是混合思考模型，默认开启思考**（深度思考文档：「混合思考模式，默认开启思考模式」）；关闭用 `enable_thinking: false`（Node.js OpenAI SDK 作为请求体顶层字段）。Qwen3 商业版 qwen-plus / qwen-flash 默认不开思考，Qwen3.5 及以后默认开。
- 所以：在 qwen4-max 上用强制指定函数，**必须同时关思考**。本仓库服务商配置已允许在「服务商参数」里填 `{"enable_thinking": false}`（`app/.server/model-provider.ts` 124 行），但那是整个档位全局生效；如果只想在某一步强制，需要那一步的请求单独带 `enable_thinking: false`，代价是这一步没有思考。

`parallel_tool_calls`：

- 默认 `true`，同一回复可以有多个工具调用（按 index 区分，流式时按 index 累积 id/name/arguments）；设 `false` 时一次一个。
- 已知例外：kimi-k3 不遵守 `parallel_tool_calls`；Qwen-Omni-Realtime 不支持 `tool_choice` 和 `parallel_tool_calls`。

结构化输出（`response_format`）：

- `json_object`：只保证是合法 JSON，提示词里必须出现「JSON」字样。
- `json_schema`：支持的模型列表含 qwen4-max、Qwen3.7/3.8 系列等（同页功能表又写「Only selected qwen-plus models」，有矛盾，以实测为准）；建议 `strict: true`；不支持的关键字（multipleOf、uniqueItems、patternProperties 等）直接 400；`oneOf` 不严格保证恰好一个；多模态输入会退化为 `json_object`；新加坡地域暂不支持；不要设 `max_tokens`（截断会产出非法 JSON）；标注为「非思考模式」的模型只在非思考模式下支持结构化输出。
- 文档**没有说明** `response_format` 能否和 `tools` 同发；本仓库 `llm.ts` 注释已记录「很多服务不接受两者同时出现」，保持分开。

其他：主模型工具数建议不超过 20 个；工具描述按输入 token 计费。思考模式下要可靠地调工具（如 MCP），文档建议改用 Responses API。

### 2.3 对本仓库的含义（供后续 ticket 取舍，不是决定）

1. **循环内检查后退回（最稳、与思考模式无冲突）**：在 `loop.ts` 模型只回文本时，如果本轮是分析类请求、还没调过 validate_plan，就追加一条提示（例如「请把计划交给 validate_plan 校验；需要追问就用 clarify 模式」）再请求一次，限 1 次。这对所有服务商都成立，不依赖 `tool_choice`。
2. **在「该交计划」那一步强制 validate_plan**：Qwen 要求那次请求 `enable_thinking: false` 并用对象形式 `tool_choice`；拿到调用后下一次请求必须撤掉 `tool_choice`。Anthropic 新模型（Opus 5.5 / Sonnet 5.5）直接拒绝强制，所以不能作为跨服务商的唯一手段；需要按服务商能力降级到第 1 种。
3. **用结构化输出限定模式**：计划 Schema 已经把 `mode` 限为五个值、clarify 必须带 questions；这只约束「调了 validate_plan 时的参数」，不能保证「一定调」。Qwen 的 `json_schema` 不能和 tools 同发（未写明，按现有经验），所以不适合放进工具循环。
4. 过度追问用提示词解决（第 1 节的判定信号），不要用强制手段；强硬措辞会让 clarify 本身被过度使用。

## 未能确认的点

- Qwen 文档未说明对象形式 `tool_choice` 与 `parallel_tool_calls` 同用时的行为，也未说明 `tool_choice: "none"` 在思考模式下是否可用（只明确了 `required` 与对象形式报错）。
- qwen4-max 是否真的支持 `json_schema`：结构化输出页的模型列表和功能表互相矛盾。
- OpenAI Model Spec 的网页版很长，引文取自 GitHub 上 `openai/model_spec` 仓库 main 分支的 `model_spec.md`（2026-11-30 抓取）。
