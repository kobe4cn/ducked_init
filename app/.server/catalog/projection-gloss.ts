// app/.server/catalog/projection-gloss.ts —— 指标与标签的中文口径（ADR-0047）：检索投影在原口径说明之外，给指标与标签再生成一行中文说法——
// 列名换成字段的显示名（created_at→下单时间）、行数写成「<实体名>数」（订单数）、365 天窗口写成「最近一年」，让「下单时间」「订单数」
// 这类中文问法在关键词一路（中文二元组子串匹配，index.ts terms）能命中。只改投影文字，不改定义本身的口径（详情页与知识面板照旧）。
// 纯函数：从条目上已有的系统事实（system.text，knowledge/derive.ts 从 DSL 确定性生成）做字符串改写，不从 DSL 重建——
// 目录快照（scripts/eval-retrieval/fmcglab-catalog.json）里只有条目、没有 MetricSpec，buildCatalog 也不为此多存字段。
import type { CatalogEntry } from './index';

/** 路径字段（a.b -> c.d）或裸标识；同一条正则一次扫完，路径整段替换，找不到时保留原样，避免先换路径再扫裸标识时把残留路径拆开 */
const TOKEN = /([A-Za-z_]\w*)\.([A-Za-z_]\w*) -> ([A-Za-z_]\w*)\.([A-Za-z_]\w*)|[A-Za-z_][A-Za-z0-9_]*/g;

/** 实体条目里一个字段的显示名；条目不是实体或没有这个字段时为 null */
const labelOf = (e: CatalogEntry | undefined, field: string): string | null =>
  e?.kind === 'entity' ? e.fields.find(f => f.name === field)?.label ?? null : null;

/**
 * 条目的中文口径：只给指标与标签生成，其余种类返回空串；没有任何可替换内容（换完与原文相同）时也返回空串，调用方就不加这一行。
 * 字段显示名用 FieldSummary.label，实体名用实体条目的 name（不用 entityLabel：它对自定义实体返回原键）；找不到的一处保留原样，不抛错
 */
export function zhGloss(e: CatalogEntry, byId: Map<string, CatalogEntry>): string {
  if (e.kind !== 'metric' && e.kind !== 'tag') return '';
  const original = e.system.text;
  let text = original;
  if (e.kind === 'metric') {
    const base = byId.get(e.base);
    // 路径字段 a.b -> c.d 换成 c 实体里 d 字段的显示名；裸标识是基础实体字段时换显示名，过滤值（paid 之类）原样保留
    text = text.replace(TOKEN, (m, p1: string | undefined, _p2: unknown, p3: string | undefined, p4: string | undefined) =>
      p4 !== undefined ? labelOf(byId.get(`entity:${p3}`), p4) ?? m : labelOf(base, m) ?? m);
    // 行数全部换成「<实体名>数」（订单数）：count 与 ratio 的分子、分母都会换到；基础实体不在目录里时保留原样
    if (base?.kind === 'entity') text = text.replaceAll('行数', `${base.name}数`);
    // 365 天的窗口写成「最近一年」，让「近一年 / 一年」这类问法命中；其他天数照旧写「最近 N 天」
    text = text.replaceAll('最近 365 天', '最近一年');
  } else {
    // 标签口径里只有指标键：换成被引用指标的名称；名称等于键或找不到时不换（名称相同时换完与原文一样，不加这一行）
    const names = new Map(e.dependencies.metrics.map(k => [k.slice('metric:'.length), byId.get(k)?.name]));
    text = text.replace(/[A-Za-z_][A-Za-z0-9_]*/g, m => names.get(m) && names.get(m) !== m ? names.get(m)! : m);
  }
  return text !== original ? text : '';
}
