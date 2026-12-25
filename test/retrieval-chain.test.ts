// test/retrieval-chain.test.ts —— 依赖链找全率的棘轮（scripts/eval-retrieval/chain-golden.ts）：每题标出起点条目与完整依赖链，
// 链上标识都在目录快照里、每段链都对得上快照里的真实依赖；仅关键词、前 20 名的整链率 / 链上条目率不低于 FLOOR，
// 检索前 20 ∪ 多跳（默认 3 跳、默认预算，ADR-0063）的不低于 CHAIN_FLOOR 且高于仅关键词基线。
// 检索或多跳改好后抬高下限并重记 docs/test-plans/requirements-eval-baseline.md；变低说明退步。纯函数，不读库、不调模型
import { describe, expect, it } from 'vitest';
import { expandChain, chainStarts, knowledgeChainBudget } from '../app/.server/catalog/knowledge-chain';
import { rank } from '../app/.server/catalog/rank';
import { CHAIN_GOLDEN, chainRecall } from '../scripts/eval-retrieval/chain-golden';
import { REAL_CATALOG, REAL_ROWS } from '../scripts/eval-retrieval/real-golden';

/** 仅关键词的下限：2026-12-23 实测整链率 2/10 = 20%、链上条目率 13/38 = 34.21%（向下取两位小数）。数值低是预期：
 *  仅关键词的检索不带依赖展开，链尾的字段基本带不出来 */
const FLOOR = { full: 0.2, items: 0.34 };

/** 多跳（检索前 20 ∪ 默认 3 跳、默认预算）的下限：2026-12-25 实测整链率 8/10 = 80%、链上条目率 34/38 = 89.47%
 *  （向下取两位小数，scripts/eval-retrieval/chain-hops.ts）；两道实体起点题用的是「实体 → 名下字段」，不属于三种关联，多跳提不上去 */
const CHAIN_FLOOR = { full: 0.8, items: 0.89 };

const byId = new Map(REAL_CATALOG.entries.map(e => [e.id, e]));

/** 快照里条目真实依赖的下一步：标签 / 指标条目取 dependencies.metrics、.entities 与 .fields（链里可不收实体），
 *  实体条目没有 dependencies，取它名下的字段条目（字段条目的 entity 回指实体） */
const nextOf = (id: string): Set<string> => {
  const e = byId.get(id);
  if (!e) return new Set();
  if (e.kind === 'metric' || e.kind === 'tag') return new Set([...e.dependencies.metrics, ...e.dependencies.entities, ...e.dependencies.fields]);
  if (e.kind === 'entity') return new Set(REAL_CATALOG.entries.filter(x => x.kind === 'field' && x.entity === id).map(x => x.id));
  return new Set();
};

describe('依赖链找全率黄金集', () => {
  it('至少 8 题，链上标识都在目录快照里、每段链都对得上快照里的真实依赖', () => {
    expect(CHAIN_GOLDEN.length).toBeGreaterThanOrEqual(8);
    const ids = new Set(byId.keys());
    const problems: string[] = [];
    for (const c of CHAIN_GOLDEN) {
      if (!c.chain.length) problems.push(`${c.q}：没有链`);
      for (const path of c.chain) {
        if (path.length < 2) problems.push(`${c.q}：链不足两段 ${path.join(' → ')}`);
        for (const id of path) if (!ids.has(id)) problems.push(`${c.q}：${id} 不在目录快照里`);
        for (let i = 0; i + 1 < path.length; i++) {
          if (!nextOf(path[i]).has(path[i + 1])) problems.push(`${c.q}：${path[i]} 不依赖 ${path[i + 1]}`);
        }
        const last = path[path.length - 1];
        if (!last.startsWith('field:')) problems.push(`${c.q}：链没走到字段 ${path.join(' → ')}`);
      }
      // 链完整：每个标签 / 指标节点的 dependencies.metrics 与 .fields 都在这一题的链里作为它的下一跳出现（实体可不收）
      const hops = new Map<string, Set<string>>();
      for (const path of c.chain) {
        for (let i = 0; i + 1 < path.length; i++) {
          if (!hops.has(path[i])) hops.set(path[i], new Set());
          hops.get(path[i])!.add(path[i + 1]);
        }
      }
      for (const id of new Set(c.chain.flat())) {
        const e = byId.get(id);
        if (!e || (e.kind !== 'metric' && e.kind !== 'tag')) continue;
        for (const dep of [...e.dependencies.metrics, ...e.dependencies.fields]) {
          if (!hops.get(id)?.has(dep)) problems.push(`${c.q}：${id} 的依赖 ${dep} 不在链里`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it('起点覆盖标签、指标、实体三种', () => {
    const kinds = new Set(CHAIN_GOLDEN.map(c => c.chain[0][0].split(':')[0]));
    expect([...kinds].sort()).toEqual(['entity', 'metric', 'tag']);
  });

  it('仅关键词、前 20 名的整链率与链上条目率不低于下限', () => {
    const rs = CHAIN_GOLDEN.map(c => ({ chain: c.chain, found: new Set(rank(REAL_ROWS, REAL_CATALOG, c.q, {}, 20, []).map(r => r.entry.id)) }));
    const recall = chainRecall(rs);
    expect(recall.full).toBeGreaterThanOrEqual(FLOOR.full);
    expect(recall.items).toBeGreaterThanOrEqual(FLOOR.items);
  });

  it('检索前 20 ∪ 多跳（默认 3 跳、默认预算）高于仅关键词基线，且不低于多跳下限', () => {
    const rs = CHAIN_GOLDEN.map(c => {
      const ranked = rank(REAL_ROWS, REAL_CATALOG, c.q, {}, 20, []);
      const chain = expandChain(REAL_CATALOG, chainStarts(ranked), { hops: 3, budget: knowledgeChainBudget(), exclude: new Set(ranked.map(x => x.entry.id)) });
      return { chain: c.chain, found: new Set([...ranked.map(x => x.entry.id), ...chain.entries.map(x => x.entry.id)]) };
    });
    const recall = chainRecall(rs);
    expect(recall.full).toBeGreaterThan(FLOOR.full);
    expect(recall.items).toBeGreaterThan(FLOOR.items);
    expect(recall.full).toBeGreaterThanOrEqual(CHAIN_FLOOR.full);
    expect(recall.items).toBeGreaterThanOrEqual(CHAIN_FLOOR.items);
  });

  it('chainRecall 接受任意一组找到的标识，不依赖 rank（多跳落地后直接复用来对比）', () => {
    const chain = [['a', 'b'], ['a', 'c']];
    expect(chainRecall([{ chain, found: new Set(['a', 'b', 'c']) }])).toEqual({ full: 1, items: 1 });
    expect(chainRecall([{ chain, found: new Set(['a']) }])).toEqual({ full: 0, items: 1 / 3 });
  });
});
