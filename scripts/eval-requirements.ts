// scripts/eval-requirements.ts —— 用法：pnpm eval:requirements（调模型的部分要 .env 或环境变量里有 LLM_BASE_URL、LLM_MODEL、LLM_API_KEY）
// 指标与标签起草的评测（ADR-0041，与 pnpm eval:mapping 并列）。先对全部黄金集跑检索（不调模型，总是输出）：按失败类型 a–d 与合计
// 打印 Recall@20、追问正确率、应追问召回（追问 = 服务端的歧义判定，ADR-0047）与计划模式的首次合格率、修正后合格率、模式正确率（ADR-0050：runPlanCase 让真实模型对每条
// 需求选五种模式之一，选模式文字与本条检索的歧义判定、validate_plan 的说明都与线上同源（#1464），不合格（status invalid）时最多修正 MAX_FIXES 次（#1226）；
// 期望 clarify 的按最后一次校验的 status 是 needs_clarification 记对，其余按最后一份计划的 mode 与 plan-modes.ts 的期望比对、判出追问记错，
// 调用或解析失败也算跑过、记错；没配 LLM_* 时这三列是「未运行」）；调参集与验收集
// （golden.ts 的 HOLDOUT，不参与调参）各一张 Markdown 表，可直接贴进 docs/test-plans/requirements-eval-baseline.md。
// 有 LLM_* 时先用真实模型对全部条目跑计划模式（runPlanCase）再打这两张表，再按期望模式（调参集 + 验收集）打一张计划模式表（#1227）。
// 再在配了 LLM_EMBEDDING_*（三项都有，与 chat 的 LLM_* 互不影响）时对固定目录真实算一次向量，调参集与验收集各打印「向量关 / 向量开」
// 两组指标与合计 Recall@20 的差值（#416，ADR-0049）；分批条数用 embedBatchSize()（LLM_EMBEDDING_BATCH_SIZE，默认 10，与 embeddings.ts 的补算一致），
// 没配或 embedding 调用失败时只跳过开关对比，不影响后面的起草段与结果文件。
// 最后在有 LLM_* 时对有 expected 或标了期望做不到（#1210）的样例用真实模型服务走与产品相同的起草消息（固定目录）、输出 Schema 与转 YAML，打印每例与调参集 / 验收集
// 的校验通过率与结构命中率；缺密钥跳过计划模式与起草。结果另存到 scripts/eval-requirements/out/<时间戳>-<模型名或 deterministic>.json。
// 不连平台库，不进 CI；不打印也不保存 Key、完整 URL、请求与模型原文
// 另有 --conversation（按整条对话评测，决议 #1429，见下方分支注释）与它的基线 --write-baseline / --compare-baseline（#1453）：
// baseline/ 下的基线文件进仓库，只能由专门更新基线的 PR 修改。--conversation 默认跑人写题 + 真实题·调优（#1507 起接入 real-cases.ts），
// 加 --holdout 只跑留出集：留出集只用来检验泛化、不进门槛，不能和 --cases / --compare-baseline 同用
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cmp } from '../app/lib/compare';
import { embedBatchSize } from '../app/.server/catalog/embeddings';
import { PLAN_MODES, type PlanMode } from '../app/.server/catalog/plan';
import { callEmbeddings, LlmError, platformEmbeddingProvider, platformProvider } from '../app/.server/llm';
import { applyRecheck, baselinePath, compareBaseline, gitCommit, readBaseline, RECHECK_MAX_CASES, toBaseline, type Baseline, writeBaseline } from './eval-requirements/baseline';
import { GOLDEN, GOLDEN_ALL, HOLDOUT } from './eval-requirements/golden';
import { GROUP_KEYS, groupByMode, groupByType, retrievalRows, VIEWS, type GroupKey, type GroupStats, type RetrievalRow, type RetrievalVectors } from './eval-requirements/retrieval';
import { runCase, runPlanCase, summarize, type CaseResult, type FailStage, type Summary } from './eval-requirements/score';

const pct = (x: number | null) => (x === null ? '—' : `${(x * 100).toFixed(1)}%`);
/** 百分点差值（开 − 关），正数带 + */
const pp = (x: number | null) => (x === null ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pp`);
/** 没跑模型时模式正确率不可算，与 pct 的「—」区分开 */
const modePct = (x: number | null) => (x === null ? '未运行' : pct(x));

/** 分组表（Markdown）：每类一行加合计 */
function table(title: string, groups: Record<GroupKey, GroupStats>) {
  console.log(`\n${title}\n`);
  console.log('| 失败类型 | 条数 | Recall@20 | 追问正确率 | 应追问召回 | 首次合格率 | 修正后合格率 | 模式正确率 |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const k of GROUP_KEYS) {
    const g = groups[k];
    console.log(`| ${k} | ${g.cases} | ${pct(g.recall)} | ${pct(g.clarifyAccuracy)} | ${pct(g.clarifyRecall)} | ${modePct(g.firstPassRate)} | ${modePct(g.fixedPassRate)} | ${modePct(g.modeAccuracy)} |`);
  }
}

/** 按期望模式的计划模式表（Markdown，#1227）：行顺序按 PLAN_MODES */
function modeTable(title: string, groups: Record<PlanMode, GroupStats>) {
  console.log(`\n${title}\n`);
  console.log('| 期望模式 | 条数 | 首次合格率 | 修正后合格率 | 模式正确率 |');
  console.log('|---|---|---|---|---|');
  for (const m of PLAN_MODES) {
    const g = groups[m];
    console.log(`| ${m} | ${g.cases} | ${modePct(g.firstPassRate)} | ${modePct(g.fixedPassRate)} | ${modePct(g.modeAccuracy)} |`);
  }
}

// --conversation（#1439）：按整条对话评测（决议 #1429）——在测试库建（或复用）评测租户、灌黄金目录、排空投影刷新，
// 再用真实的 assistantTurn 按题跑一轮、按最后一份计划判定；每个模型 3 次。模型列表用 --models=a,b,c（缺省只用 reasoning 档的一个），
// 端点与 Key 仍走平台默认三项。带 --write-baseline 时按模型把结果写进 eval-requirements/baseline/<模型名>.json（#1453，真实基线由
// #1445 跑、基线文件只能由专门更新基线的 PR 修改），带 --compare-baseline 时跑完和基线比：有退步（knownFailing 的题除外）、
// 某个模型没有基线文件或评测被跳过（缺模型配置）都以非 0 退出；两个参数不能同时给。
// #1509 起比完先复核再判：退步题不超过 3 道时对这次跑到的每题再跑一轮（3 次），合计 6 次有效运行过 ≥4 次移出退步、
// 有效不足 6 次判未判定；多余追问改成按比率与基线比（只看人写题与调优集、基线里有这一组才比），不再比绝对次数。
// --holdout（#1507，#1458 拆分 3）只跑真实题的留出集：默认题集是人写题 + 真实题·调优，留出集不进门槛（不能和 --compare-baseline 同用），
// --holdout --write-baseline 只更新基线里的留出组。动态 import：不带 --conversation 时本文件的行为完全不变
const ARGS = process.argv.slice(2);
if (ARGS.includes('--conversation')) {
  const writeBaselineArg = ARGS.includes('--write-baseline');
  const compareBaselineArg = ARGS.includes('--compare-baseline');
  const holdoutArg = ARGS.includes('--holdout');
  if (writeBaselineArg && compareBaselineArg) {
    console.log('--write-baseline 和 --compare-baseline 不能同时用');
    process.exit(1);
  }
  const casesArg = ARGS.find(a => a.startsWith('--cases='))?.slice('--cases='.length) ?? '';
  // 只跑部分题时没法写基线、也没法和整份基线比（缺的题会被当成退步）
  if (casesArg && (writeBaselineArg || compareBaselineArg)) {
    console.log('--cases 不能和 --write-baseline / --compare-baseline 同时用');
    process.exit(1);
  }
  // 留出集不进门槛（#1507），也不和只跑部分题的 --cases 组合（--cases 的 id 只在人写题 + 调优题里找）
  if (holdoutArg && compareBaselineArg) {
    console.log('--holdout 不能和 --compare-baseline 同时用（留出集不进门槛）');
    process.exit(1);
  }
  if (holdoutArg && casesArg) {
    console.log('--holdout 不能和 --cases 同时用');
    process.exit(1);
  }
  const { runConversationEval } = await import('./eval-requirements/conversation');
  const summaries = await runConversationEval(ARGS.find(a => a.startsWith('--models='))?.slice('--models='.length) ?? '', casesArg, holdoutArg);
  if (writeBaselineArg || compareBaselineArg) {
    // 评测被跳过（缺模型配置或没有模型名）时既没有基线可写、也没法和基线比
    if (!summaries) {
      console.log(writeBaselineArg ? '对话评测被跳过（缺模型配置），没有可写出的基线' : '对话评测被跳过（缺模型配置），无法与基线比较');
      process.exit(1);
    }
    let failed = false;
    for (const s of summaries) {
      if (writeBaselineArg) {
        const prev = readBaseline(s.model);
        // --holdout --write-baseline 只改基线里的留出组（#1507）：没有上一份基线就没有可保留的人写题 / 调优部分
        if (holdoutArg && !prev) {
          console.log(`${s.model}：没有基线文件 ${baselinePath(s.model)}，--holdout --write-baseline 只更新留出组，先用默认题集写一份基线`);
          failed = true;
          continue;
        }
        // 已有基线的 knownFailing（#1436）原样带进新基线，手工改过的不被冲掉
        const b = toBaseline(s, prev ?? undefined, { holdoutOnly: holdoutArg });
        writeBaseline(b);
        console.log(`基线已写出 ${baselinePath(s.model)}（${Object.keys(b.cases).length} 题，knownFailing ${b.knownFailing.length} 题）`);
        // 未判定的题（#1508）：基线里记为未通过，写出的数字不是这题的真实水平，写明提醒人重跑
        for (const [id, c] of Object.entries(b.cases)) if (c.undetermined) console.log(`${s.model}：${id} 未判定（基础设施错误），基线里记为未通过`);
        continue;
      }
      const base = readBaseline(s.model);
      if (!base) {
        console.log(`${s.model}：没有基线文件 ${baselinePath(s.model)}，先用 --write-baseline 写一份再比较`);
        failed = true;
        continue;
      }
      const current = toBaseline(s);
      const r = compareBaseline(base, current);
      const problems: string[] = [];
      // 复核（#1509）：退步题不超过 3 道时，对这次跑到了的退步题逐模型再跑一轮（每题 3 次），合计 6 次有效运行过 ≥4 次算通过、
      // 移出退步；有效不足 6 次沿 #1508 判未判定。超过 3 道不复核——真退步太多，复核只会多花模型费用；这次根本没跑到的题无从再跑
      const tooMany = r.regressions.length > RECHECK_MAX_CASES;
      const ids = tooMany ? [] : r.regressions.filter(id => current.cases[id]);
      let merged: ReturnType<typeof applyRecheck> = { ...r, rechecks: [] };
      if (ids.length) {
        let recheck: Baseline | null = null;
        try {
          const sums = await runConversationEval(s.model, ids.join(','));
          if (sums) recheck = toBaseline(sums[0]);
        } catch {
          // 抛错按没有复核到处理（这些题记未判定，提示重跑），错误详情留在评测日志里
          recheck = null;
          console.log(`${s.model}：复核一轮没有跑成，退步题按未判定处理`);
        }
        merged = applyRecheck(r, current, recheck);
        // 每道复核过的题各一行，放在总结行之前；行首仍带「<模型>：」，门槛的 grep 带得出
        for (const c of merged.rechecks) {
          if (c.verdict === 'undetermined') console.log(`${s.model}：复核 ${c.id}：有效 ${c.runs} 次，未判定`);
          else console.log(`${s.model}：复核 ${c.id}：${c.runs} 次过 ${c.passes} 次，${c.verdict === 'pass' ? '通过' : '仍退步'}`);
        }
      }
      // 未判定（#1508）放在第一项：这是评测基础设施的问题，先重跑再看有没有真的退步
      if (merged.undetermined.length) problems.push(`评测基础设施失败、请重跑（未判定 ${merged.undetermined.join('、')}）`);
      if (merged.regressions.length) problems.push(`退步 ${merged.regressions.join('、')}${tooMany ? '，退步题超过 3 道，未复核' : ''}`);
      // 多余追问率只用第一轮全量运行算（复核运行不计入），比基线高才算不通过
      if (r.overClarify.worse) problems.push('多余追问率比基线高');
      const oc = r.overClarify;
      console.log(`${s.model}：${problems.length ? problems.join('，') : '与基线持平'}（多余追问率 ${oc.base.count}/${oc.base.runs} → ${oc.current.count}/${oc.current.runs}）`);
      if (!merged.ok) failed = true;
    }
    process.exit(failed ? 1 : 0);
  }
  process.exit(0);
}

const startedAt = new Date();
const rows = retrievalRows(GOLDEN_ALL);
const split = (rs: RetrievalRow[]) => ({ tuning: groupByType(rs.filter(r => !r.holdout)), holdout: groupByType(rs.filter(r => r.holdout)) });
const VARS = ['LLM_BASE_URL', 'LLM_MODEL', 'LLM_API_KEY'] as const;
const missing = VARS.filter(v => !process.env[v]);
let model = 'deterministic';
const provider = missing.length ? null : platformProvider();

console.log(`检索与追问：${GOLDEN_ALL.length} 条（调参集 ${GOLDEN_ALL.length - HOLDOUT.size}，验收集 ${HOLDOUT.size}），确定性 rank()`);
if (!provider) {
  console.log(`\n计划模式：跳过（缺少环境变量 ${missing.join('、')}，写进 .env 或在命令前设置）`);
} else {
  model = provider.model;
  console.log(`\n计划模式：模型 ${provider.model}，${GOLDEN_ALL.length} 条（期望模式标在 scripts/eval-requirements/plan-modes.ts）`);
  for (const [i, g] of GOLDEN_ALL.entries()) {
    const p = await runPlanCase(provider, g);
    rows[i]!.planned = true;
    rows[i]!.mode = p.mode;
    rows[i]!.firstPass = p.firstPass;
    rows[i]!.passed = p.passed;
    rows[i]!.correct = p.correct;
    const failed = p.failed ? `  失败于${p.failed.stage === 'model' ? '模型调用' : '计划解析'}：${p.failed.message}` : '';
    let pass = '不合格';
    if (p.firstPass) pass = '首次合格';
    else if (p.passed) pass = `修正 ${p.fixes} 次后合格`;
    console.log(`${p.id.padEnd(24)} 期望 ${p.expected.padEnd(16)} 模型 ${(p.mode ?? '—').padEnd(16)} 状态 ${(p.status ?? '—').padEnd(20)} ${p.correct ? '对' : '错'}  ${pass}${failed}`);
  }
}
const retrieval = split(rows);
table('调参集', retrieval.tuning);
table('验收集（不参与调参，只在验收时看）', retrieval.holdout);
if (provider) modeTable('计划模式（按期望模式，调参集 + 验收集）', groupByMode(rows));

// 开关对比（#416）：单独判断 LLM_EMBEDDING_*（三项都有才跑，与 chat 的 LLM_* 互不影响，只配 embedding 也要跑）。
// 走 callEmbeddings（不查库、不记调用日志）；向量对两类视图的非能力行按 textHash 去重后现算，查询向量每条 golden 各一条
const EMBED_VARS = ['LLM_EMBEDDING_BASE_URL', 'LLM_EMBEDDING_MODEL', 'LLM_EMBEDDING_API_KEY'] as const;
type Split = ReturnType<typeof split>;
let retrievalHybrid: { off: Split; on: Split; recallDelta: { tuning: number | null; holdout: number | null } } | null = null;
if (EMBED_VARS.some(v => !process.env[v])) {
  console.log('\n开关对比：未配置 embedding，跳过开关对比');
} else {
  const provider = platformEmbeddingProvider();
  const embedBatched = async (texts: string[]): Promise<number[][]> => {
    // 每批条数用 embedBatchSize()（一次 /embeddings 请求的输入条数，LLM_EMBEDDING_BATCH_SIZE 默认 10）：写死 64 超过 DashScope 每批上限会 400
    const batch = embedBatchSize();
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += batch) out.push(...await callEmbeddings(provider, texts.slice(i, i + batch)));
    return out;
  };
  // 行向量：两类视图的非能力行按 textHash 去重（两类视图同一条目的文本可能不同、哈希不同，都要），按哈希排序让分批顺序确定
  const rowTexts = [...new Map([VIEWS.full, VIEWS.restricted]
    .flatMap(v => v.rows.filter(r => !r.entryId.startsWith('capability:')).map(r => [r.textHash, r.text] as const)))
    .entries()]
    .sort((a, b) => cmp(a[0], b[0]));
  // embedding 调用失败（如超过每批上限被服务端 400）只跳过开关对比，不拖垮后面的起草段与结果文件（#1322）
  try {
    const rowVectors = await embedBatched(rowTexts.map(([, text]) => text));
    const queries = GOLDEN_ALL.map(g => [g.id, g.retrieval.query] as const);
    const queryVectors = await embedBatched(queries.map(([, query]) => query));
    const vectors: RetrievalVectors = {
      rows: new Map(rowTexts.map(([hash], i) => [hash, rowVectors[i]!])),
      queries: new Map(queries.map(([id], i) => [id, queryVectors[i]!])),
    };
    const on = split(retrievalRows(GOLDEN_ALL, vectors));
    console.log(`\n开关对比：embedding 模型 ${provider.model}，向量关 / 向量开`);
    table('调参集（向量关）', retrieval.tuning);
    table('调参集（向量开）', on.tuning);
    table('验收集（向量关）', retrieval.holdout);
    table('验收集（向量开）', on.holdout);
    const recallDelta = {
      tuning: on.tuning.合计.recall === null || retrieval.tuning.合计.recall === null ? null : on.tuning.合计.recall - retrieval.tuning.合计.recall,
      holdout: on.holdout.合计.recall === null || retrieval.holdout.合计.recall === null ? null : on.holdout.合计.recall - retrieval.holdout.合计.recall,
    };
    console.log(`合计 Recall@20 差值（开 − 关）：调参集 ${pp(recallDelta.tuning)}、验收集 ${pp(recallDelta.holdout)}`);
    retrievalHybrid = { off: retrieval, on, recallDelta };
  } catch (e) {
    if (!(e instanceof LlmError)) throw e;
    console.log(`\n开关对比：embedding 调用失败，跳过：${e.message}`);
  }
}

const STAGE_LABEL: Record<FailStage, string> = { model: '模型调用', definition: '定义校验', unsupported: '模型判断做不到' };
const drafts: CaseResult[] = [];
let draftTotals: { tuning: Summary; holdout: Summary } | null = null;
if (!provider) {
  console.log(`\n起草：跳过（缺少环境变量 ${missing.join('、')}，写进 .env 或在命令前设置）`);
} else {
  console.log(`\n起草：模型 ${provider.model}，${GOLDEN.length} 个样例`);
  for (const c of GOLDEN) {
    const r = await runCase(provider, c);
    drafts.push(r);
    const misses = Object.entries(r.structure).filter(([, hit]) => !hit).map(([k]) => k);
    const failed = r.failed ? `  失败于${STAGE_LABEL[r.failed.stage]}：${r.failed.message}` : '';
    const head = `${`${r.id}（${r.kind}）`.padEnd(36)} 校验 ${r.valid ? '通过' : '不过'}`;
    console.log(r.expectedUnsupported
      ? `${head}  期望做不到${r.valid ? `，给出了 unsupported：${r.unsupported!.join('；')}` : ''}${failed}`
      : `${head}  命中率 ${pct(r.hitRate).padStart(6)}（${r.hits}/${r.items}）${misses.length ? `  未命中：${misses.join('、')}` : ''}${failed}`);
  }
  draftTotals = { tuning: summarize(drafts.filter(r => !HOLDOUT.has(r.id))), holdout: summarize(drafts.filter(r => HOLDOUT.has(r.id))) };
  for (const [label, total] of [['总体（调参集）', draftTotals.tuning], ['总体（验收集）', draftTotals.holdout]] as const) {
    console.log(`${label.padEnd(30)} 校验通过率 ${pct(total.validRate)}（${total.valid}/${total.cases}）  命中率 ${pct(total.hitRate)}（${total.hits}/${total.items}）`);
  }
}

const commit = gitCommit();
const byId = new Map(drafts.map(r => [r.id, r]));
const report = {
  model,
  startedAt: startedAt.toISOString(),
  commit,
  retrieval,
  // 向量一路的开关对比（#416）：未配置 embedding 时为 null
  retrievalHybrid,
  drafts: draftTotals,
  // rows 与 GOLDEN_ALL 按下标一一对应
  cases: rows.map(({ id, type, holdout, recall, top1, asked, shouldAsk, planned, mode, expectedMode, firstPass, passed, correct }, i) =>
    ({ id, type, holdout, recall, top1, ambiguous: asked, shouldAsk, planned, mode, expectedMode, firstPass, passed, correct, clarify: GOLDEN_ALL[i].clarify, draft: byId.get(id) ?? null })),
};
const outDir = join(import.meta.dirname, 'eval-requirements', 'out');
mkdirSync(outDir, { recursive: true });
const file = join(outDir, `${report.startedAt.replace(/[:.]/g, '-')}-${model.replace(/[/\\]/g, '_')}.json`);
writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
console.log(`\n结果已写入 ${file}`);
