// test/retrieval-real.test.ts —— 真实目录检索的棘轮（scripts/eval-retrieval/real-golden.ts）：fmcglab 目录快照上 42 题的金标条目都在目录里、
// 仅关键词的 Recall@5 / Recall@20 不低于 FLOOR。检索改好后抬高 FLOOR；变低说明检索退步。纯函数，不读库、不走模型（向量一路见 pnpm eval:retrieval）
import { describe, expect, it } from 'vitest';
import { REAL_CATALOG, REAL_GOLDEN, recallAtK, runCase } from '../scripts/eval-retrieval/real-golden';

/** 仅关键词的下限：2026-12-02 实测 48% / 64%（#1533 指标与标签加中文口径后），向下取两位小数 */
const FLOOR = { at5: 0.47, at20: 0.64 };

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
});
