// test/retrieval-real.test.ts —— 真实目录检索的棘轮（scripts/eval-retrieval/real-golden.ts）：fmcglab 目录快照上 42 题的金标条目都在目录里、
// 仅关键词的 Recall@5 / Recall@20 不低于 FLOOR。检索改好后抬高 FLOOR；变低说明检索退步。纯函数，不读库、不走模型（向量一路见 pnpm eval:retrieval）
import { describe, expect, it } from 'vitest';
import { rank } from '../app/.server/catalog/rank';
import { REAL_CATALOG, REAL_GOLDEN, REAL_ROWS, recallAtK, runCase } from '../scripts/eval-retrieval/real-golden';

/** 仅关键词的下限：2026-12-02 实测 32/42 = 76.19% / 39/42 = 92.86%（#1550 关键词一路同分按命中词稀有度排后，向下取两位小数） */
const FLOOR = { at5: 0.76, at20: 0.92 };

describe('真实目录检索黄金集', () => {
  it('42 题，金标条目都在目录快照里', () => {
    expect(REAL_GOLDEN).toHaveLength(42);
    const ids = new Set(REAL_CATALOG.entries.map(e => e.id));
    const missing = REAL_GOLDEN.flatMap(c => c.gold.flatMap(g => g.split('|'))).filter(id => !ids.has(id));
    expect(missing).toEqual([]);
  });

  it('仅关键词的 Recall@5、Recall@20 不低于下限', () => {
    const rs = REAL_GOLDEN.map(c => runCase(c));
    expect(recallAtK(rs, 5)).toBeGreaterThanOrEqual(FLOOR.at5);
    expect(recallAtK(rs, 20)).toBeGreaterThanOrEqual(FLOOR.at20);
  });

  it('口语问法（#1537）：「过了多少天」「下了几单」两题的金标在仅关键词一路排进前 5', () => {
    const cases = REAL_GOLDEN.filter(c => ['会员距离上次下单过了多少天', '近一年下了几单'].includes(c.q));
    expect(cases).toHaveLength(2);
    for (const c of cases) expect(runCase(c).worst, c.q).toBeLessThanOrEqual(5);
  });

  // #1550 已解决：「男女」命中 customer.gender（说明里补了「男女」），关键词一路同分先按命中词稀有度排，
  // 「男女」只在 gender 一行里出现、比「金额」这类泛词稀有，gender 从第 22 名进到前 20。
  it('「男女会员各自的实付金额」的 customer.gender 在仅关键词一路进前 20', () => {
    const c = REAL_GOLDEN.find(x => x.q === '男女会员各自的实付金额')!;
    const ids = rank(REAL_ROWS, REAL_CATALOG, c.q, {}, 20, []).map(r => r.entry.id);
    expect(ids).toContain('field:customer.gender');
  });
});
