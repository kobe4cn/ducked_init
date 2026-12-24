// app/routes/knowledge.concepts.search.ts —— 业务概念关联条目的搜索接口（ADR-0063，#1608）：GET /knowledge/concepts/search?q=，
// 有 definitions:read 的成员都能搜（查看者选不了、但看得到卡片上的关联名称）。按关键词在目录里搜（catalogFor 已按角色裁剪），
// 只回 entity / field / metric / tag —— 概念关联的是有可依据内容的条目，concept / capability / source / table 不能关联。
// 空查询回空数组；结果上限 20 条，每条带标识、名称与种类，页面的选择器用它做点选列表
import type { Route } from './+types/knowledge.concepts.search';
import { requirePermission } from '~/.server/access';
import { catalogFor } from '~/.server/assistant/tools';
import { search } from '~/.server/catalog';

/** 可关联的条目种类：实体、字段、指标、标签（concept / capability / source / table 不进结果） */
const RELATED_KINDS = new Set(['entity', 'field', 'metric', 'tag']);

export async function loader({ request }: Route.LoaderArgs) {
  const member = await requirePermission(request, 'definitions:read');
  const q = new URL(request.url).searchParams.get('q')?.trim() ?? '';
  if (!q) return { results: [] };
  const results = search(await catalogFor(member), q, 20)
    .filter(e => RELATED_KINDS.has(e.kind))
    .map(e => ({ id: e.id, name: e.name, kind: e.kind }));
  return { results };
}
