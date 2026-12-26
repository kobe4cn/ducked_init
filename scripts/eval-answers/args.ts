// scripts/eval-answers/args.ts —— 结果评测的命令行参数解析（#1597）：从驱动抽出来的纯函数，好在不连库、不调模型的单元测试里
// 直接断言。认识 --entry=assistant|workbench（默认 assistant，其他值抛错）、--models=a,b（拆好，没给时空数组，
// 由驱动回退到 LLM_REASONING_MODEL / LLM_MODEL）、--cases=a,b（拆好，没给时空数组，由驱动按入口取默认题集）；
// --suite=knowledge（#1598）换跑知识题集（只看计划不执行 SQL）、--suite=concept（#1683）换跑概念题集（存撤业务概念后
// 照常执行 SQL 与真值比），不给时是 answers（其他值抛错）；这两个题集都与 --entry=workbench 互斥（知识题是工作台入口
// 没有计划，无从判定；概念题只走助手入口）；不认识的参数照旧忽略，同名参数取先出现的那个（与原来的 argOf 一致）
/** 评测入口：assistant 是 AI 助手对话（默认），workbench 是工作台 AI 起草（#1597） */
export type EvalEntry = 'assistant' | 'workbench';

/** 评测题集：answers 是结果比对题（默认），knowledge 是知识题（#1598，只看计划不执行 SQL），concept 是概念题（#1683） */
export type EvalSuite = 'answers' | 'knowledge' | 'concept';

export interface EvalArgs {
  entry: EvalEntry;
  suite: EvalSuite;
  /** --models 拆好的模型名；没给（或只有空白）时为空数组，驱动回退环境变量 */
  models: string[];
  /** --cases 拆好的题 id；没给时空数组，驱动按入口 / 题集取默认题集（assistant 全部、workbench 的 4 道、knowledge 全部 8 道） */
  caseIds: string[];
}

/** 解析结果评测的参数（纯函数）：--entry / --suite 不认的值直接抛错，避免静默跑错入口或题集 */
export function parseArgs(argv: string[]): EvalArgs {
  const value = (name: string): string | null => {
    const hit = argv.find(a => a.startsWith(`--${name}=`));
    return hit === undefined ? null : hit.slice(name.length + 3);
  };
  const list = (raw: string | null): string[] => raw?.split(',').map(s => s.trim()).filter(Boolean) ?? [];
  const entry = value('entry');
  if (entry !== null && entry !== 'assistant' && entry !== 'workbench') {
    throw new Error(`--entry 只认 assistant、workbench，收到：${entry}`);
  }
  const suite = value('suite');
  if (suite !== null && suite !== 'knowledge' && suite !== 'concept') {
    throw new Error(`--suite 只认 knowledge、concept，收到：${suite}`);
  }
  if (suite === 'knowledge' && entry === 'workbench') {
    throw new Error('--suite=knowledge 与 --entry=workbench 不能同给：工作台入口没有计划，无从判定');
  }
  // 概念题（#1683）只走助手入口：驱动固定用 runOnceAssistant，工作台起草这套路由以后要开放再另开票
  if (suite === 'concept' && entry === 'workbench') {
    throw new Error('--suite=concept 与 --entry=workbench 不能同给：概念题只走助手入口');
  }
  return { entry: entry ?? 'assistant', suite: suite ?? 'answers', models: list(value('models')), caseIds: list(value('cases')) };
}
