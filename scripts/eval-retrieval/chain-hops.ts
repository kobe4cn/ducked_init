// scripts/eval-retrieval/chain-hops.ts —— 多跳展开评测（ADR-0063 多跳一节）：对 CHAIN_GOLDEN 的每题先取仅关键词前 20 名当候选，
// chainStarts 取前 5 个非 capability 条目当起点，expandChain 按各档跳数（0–5）展开，exclude 去掉候选里已有的条目，
// 预算用默认 CHAIN_BUDGET；found = 检索 id ∪ 多跳放进文字的条目 id，chainRecall 量整链率与链上条目率，
// 再平均多跳文字的 token（estimateTokens，空文字算 0）。纯函数，不读库、不调模型。
// 跑法：pnpm tsx scripts/eval-retrieval/chain-hops.ts（数字记进 docs/test-plans/requirements-eval-baseline.md，并钉进 test/retrieval-chain.test.ts 的 CHAIN_FLOOR）
import { estimateTokens } from '../../app/.server/catalog';
import { CHAIN_BUDGET, chainStarts, expandChain } from '../../app/.server/catalog/knowledge-chain';
import { rank } from '../../app/.server/catalog/rank';
import { CHAIN_GOLDEN, chainRecall } from './chain-golden';
import { REAL_CATALOG, REAL_ROWS } from './real-golden';

const MAX_HOPS = 5;
const pct = (v: number) => `${(100 * v).toFixed(2)}%`;

// rank 只与问句有关，与跳数无关：每题先算一次
const cases = CHAIN_GOLDEN.map(c => ({ chain: c.chain, ranked: rank(REAL_ROWS, REAL_CATALOG, c.q, {}, 20, []) }));

console.log(`多跳展开（fmcglab 快照，${CHAIN_GOLDEN.length} 题，预算 ${CHAIN_BUDGET}）：found = 检索前 20 ∪ 多跳条目`);
for (let hops = 0; hops <= MAX_HOPS; hops++) {
  const rs = cases.map(({ chain, ranked }) => {
    const expanded = expandChain(REAL_CATALOG, chainStarts(ranked), { hops, budget: CHAIN_BUDGET, exclude: new Set(ranked.map(x => x.entry.id)) });
    return {
      chain,
      found: new Set([...ranked.map(x => x.entry.id), ...expanded.entries.map(x => x.entry.id)]),
      tokens: estimateTokens(expanded.text),
    };
  });
  const recall = chainRecall(rs);
  const avgTokens = rs.reduce((s, r) => s + r.tokens, 0) / rs.length;
  console.log(`hops ${hops}  整链率 ${pct(recall.full)}  链上条目率 ${pct(recall.items)}  多跳平均 token ${avgTokens.toFixed(1)}`);
}
