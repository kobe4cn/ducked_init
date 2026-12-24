// app/.server/assistant/plan-card.ts —— 助手答复下计划卡的视图（#452，分析计划 P4⑯a，ADR-0050 / 0043 / 0005）：带 plan 的
// assistant 消息在读时（POST 返回与 ?id= 读回）按读者自己的目录组装一张卡片：不存状态、用当前元数据重新 validatePlan 一次
// （selected 都当作检索过，拦下来的只有依赖变了与看不到所选条目），列出校验结果、所选条目（名称、说明、数据截至；业务概念另带
// 种类名与定义，需复核的不给定义，#1639）、为何选
// （rationale，#538，计划里没有就不带这个键）、依据、排除了哪些口径（excluded，#539，读者看不到的条目只有原因，id 与名称
// 都不给——id 自带数据源名）、窗口 / 粒度 / 维度 / 人群与模式。读者看不到的条目（expand 返回 null，目录按角色过滤，ADR-0005）只留 id、不带名称与说明，
// 状态按重新校验的结果给出（不是 valid）、不报错。卡片只进响应：不写库（sealed 里存的是 plan 本身），也不拼进发给模型的
// content（ADR-0043）。questions / reason 原样带上；重新校验通过且 mode 是 reuse_result 时给 resultHref——所选条目里第一个
// 有结果页的条目（模板 / 指标 / 标签，实体与源表没有结果页，路由见 app/routes.ts），找不到就不给（#453）。纯函数：
// 同一份目录与计划每次相同。传入另一类可见性的目录（other，ADR-0047）时，区分「读者看到的目录变了」（#1190）：哈希不一致但
// 等于另一类目录里同 id 条目的哈希、或读者目录里没有而另一类目录里有的条目，不算条目问题，只给 catalogChanged——
// 另一类目录里的任何内容都不进卡片（读者看不到的东西不能泄露）。读者能不能起草由路由按角色补 canDraft（#1327），这里不查权限
import { expand, type Catalog, type CatalogEntry, type MetricEntry } from '../catalog';
import { planRetrievedIds, semanticHash, validatePlan, type AnalysisPlan, type PlanIssue, type PlanMode, type PlanStatus } from '../catalog/plan';

/** 计划卡视图：字段从计划与重新校验的结果组装，客户端组件（app/components/plan-card.tsx）只读 */
export interface PlanCardView {
  status: PlanStatus;
  mode: PlanMode;
  /** 所选条目；业务概念（#1639）带 kind 与 needsReview：种类名与「定义待复核」提示由客户端按它们渲染 */
  selected: {
    id: string; name?: string; description?: string; asOf?: string;
    kind?: 'concept';
    /** 概念的定义需复核：description 不给（旧定义不当有效口径），客户端改显示「定义待复核」 */
    needsReview?: true;
  }[];
  assumptions: { text: string; confirmed: boolean }[];
  request: { windowDays?: number; grain?: string; dimensions: string[]; population?: string };
  issues: { message: string; next?: string }[];
  /** 读者看到的目录变了（如角色调整、计划被分享给另一类成员）：这些条目的问题已从 issues 去掉，卡片只提示重新提问（#1190） */
  catalogChanged?: true;
  questions: string[];
  reason?: string;
  /** 为何选这些条目（计划里模型写的，给成员看）；旧计划没有，卡片上也没有这个键 */
  rationale?: string;
  /** 排除了哪些口径（检索到但没选，#539）：读者看得到的条目带 id 与名称，看不到的只有 reason（id 与名称都不给）；旧计划没有这个键 */
  excluded?: { id?: string; name?: string; reason: string }[];
  /** 重新校验通过且 reuse_result 时链到现有结果页；所选条目都没有结果页或没通过时不带 */
  resultHref?: string;
  /** 读者没有起草权限（definitions:draft）时为 false，不带表示可以起草；由路由按读者角色补上（#1327），planCardView 不写这个键 */
  canDraft?: false;
}

/** 条目的数据截至：模板、指标与标签取最新快照时间，实体取最近一次合并时间，源表取采样时间，其他条目或没有快照时写「暂无快照」 */
const asOfOf = (e: CatalogEntry): string => {
  if (e.kind === 'template' || e.kind === 'metric' || e.kind === 'tag') return e.snapshot?.at ?? '暂无快照';
  if (e.kind === 'entity' || e.kind === 'table') return e.stats?.at ?? '暂无快照';
  return '暂无快照';
};

/** 这条问题是不是「读者看到的目录变了」：哈希问题看另一类目录里同 id 条目的哈希是否等于计划里的，hidden 看另一类目录里有没有这个 id */
const isCatalogChange = (issue: PlanIssue, plan: AnalysisPlan, other: Catalog): boolean => {
  if (issue.entryId === undefined) return false;
  const e = expand(other, issue.entryId);
  if (e === null) return false;
  if (issue.kind === 'hidden') return true;
  if (!issue.path.endsWith('.semanticHash')) return false;
  const s = plan.selected[Number(issue.path.split('.')[1])];
  return s !== undefined && s.semanticHash === semanticHash(e);
};

/** other 是另一类可见性的目录（读者 full 时给 restricted，反之给 full）；不传时不区分目录变化 */
export function planCardView(catalog: Catalog, plan: AnalysisPlan, other?: Catalog): PlanCardView {
  // 重新校验的写法照 tools.ts 存草稿前那次：selected 与 excluded 都当作检索过（planRetrievedIds），只看当前目录里还成不成立
  const check = validatePlan(plan, { catalog, retrieved: planRetrievedIds(plan) });
  const changed = other ? check.issues.filter(i => isCatalogChange(i, plan, other)) : [];
  const issues = check.issues.filter(i => !changed.includes(i));
  // request 没写窗口时取所选指标声明的窗口（第一个带窗口的指标）
  const metricWindow = plan.selected
    .map(s => expand(catalog, s.id))
    .find((e): e is MetricEntry => e?.kind === 'metric' && e.window !== undefined)?.window;
  const windowDays = plan.request.windowDays ?? metricWindow?.days;
  const r = plan.request;
  // 现有结果的入口：只在重新校验通过且 reuse_result 时给，取所选条目里第一个有结果页的（模板 / 指标 / 标签）；
  // 实体与源表没有结果页、读者看不到的条目（expand 为 null）都跳过，跳完还没有就不给
  let resultHref: string | undefined;
  if (check.status === 'valid' && plan.mode === 'reuse_result') {
    for (const s of plan.selected) {
      const e = expand(catalog, s.id);
      if (e === null) continue;
      if (e.kind === 'template') { resultHref = `/analytics/templates/${e.template}`; break; }
      if (e.kind === 'metric' || e.kind === 'tag') { resultHref = `/analytics/definitions/${e.kind}/${e.key}`; break; }
    }
  }
  return {
    status: check.status,
    mode: plan.mode,
    selected: plan.selected.map(s => {
      const e = expand(catalog, s.id);
      // 看不到的条目只留 id（重新校验已给出不是 valid 的状态与问题，这里不报错）
      if (e === null) return { id: s.id };
      // 业务概念（#1639）：种类名给客户端标「（业务概念）」，定义取 definition（不能用 description：需复核时会带出旧定义）、
      // 需复核的不给定义改标 needsReview，概念没有快照也没有数据截至；其它种类照旧（名称、说明、数据截至）
      if (e.kind === 'concept') {
        return {
          id: s.id, name: e.name, kind: 'concept' as const,
          description: e.needsReview ? undefined : e.definition ?? undefined,
          ...(e.needsReview ? { needsReview: true as const } : {}),
        };
      }
      return { id: s.id, name: e.name, description: e.description, asOf: asOfOf(e) };
    }),
    assumptions: plan.assumptions.map(a => ({ text: a.text, confirmed: a.confirmed })),
    request: {
      ...(windowDays !== undefined ? { windowDays } : {}),
      ...(r.grain !== undefined ? { grain: r.grain } : {}),
      dimensions: r.dimensions,
      ...(r.population !== undefined ? { population: r.population } : {}),
    },
    issues: issues.map(i => ({ message: i.message, ...(i.next ? { next: i.next } : {}) })),
    ...(changed.length ? { catalogChanged: true as const } : {}),
    questions: plan.questions,
    ...(plan.reason ? { reason: plan.reason } : {}),
    ...(plan.rationale ? { rationale: plan.rationale } : {}),
    ...(plan.excluded?.length ? {
      // 读者看不到的条目只给 reason：名称和 id 都不出现（像 table:CRM/orders 这样的 id 自带数据源名）
      excluded: plan.excluded.map(x => {
        const e = expand(catalog, x.id);
        return e === null ? { reason: x.reason } : { id: x.id, name: e.name, reason: x.reason };
      }),
    } : {}),
    ...(resultHref ? { resultHref } : {}),
  };
}
