// scripts/eval-retrieval.ts —— 真实目录检索评测（pnpm eval:retrieval）：对 scripts/eval-retrieval/real-golden.ts 的 42 题跑产品的 rank()，
// 打出仅关键词的 Recall@1/3/5/10/20 与前 5 没进的题；配了 LLM_EMBEDDING_* 时再现算向量（行向量按 textHash 去重、查询每题一条）跑一遍关键词 + 向量。
// 不调用对话模型；embedding 只在配了时调用（271 行 + 42 题，几分钱）。--export <tenantId> 从平台库重新导出目录快照（改了知识、指标后用）
import { writeFileSync } from 'node:fs';
import { embedBatchSize } from '../app/.server/catalog/embeddings';
import { vectorLane } from '../app/.server/catalog/vector';
import { callEmbeddings, platformEmbeddingProvider } from '../app/.server/llm';
import { KS, NOT_FOUND, REAL_GOLDEN, REAL_ROWS, recallAtK, runCase, type RealResult } from './eval-retrieval/real-golden';

const ARGS = process.argv.slice(2);
const exportAt = ARGS.indexOf('--export');
if (exportAt >= 0) {
  const { tenantCatalog } = await import('../app/.server/catalog/load');
  const c = await tenantCatalog(ARGS[exportAt + 1]!);
  writeFileSync(new URL('./eval-retrieval/fmcglab-catalog.json', import.meta.url), JSON.stringify({ entries: c.entries }, null, 1) + '\n');
  console.log(`已导出 ${c.entries.length} 条`);
  process.exit(0);
}

const report = (title: string, rs: RealResult[]) => {
  console.log(`\n### ${title}（${rs.length} 题）`);
  console.log(KS.map(k => `Recall@${k} ${(100 * recallAtK(rs, k)).toFixed(0)}%`).join('  '));
  for (const r of rs.filter(r => r.worst > 5))
    console.log(`- ${r.q} → 金标名次 ${r.positions.map(p => p === NOT_FOUND ? '未进前20' : p).join('/')}；前 3：${r.top3.join('、') || '（空）'}`);
};

report('仅关键词', REAL_GOLDEN.map(c => runCase(c)));

if (['LLM_EMBEDDING_BASE_URL', 'LLM_EMBEDDING_MODEL', 'LLM_EMBEDDING_API_KEY'].some(v => !process.env[v])) {
  console.log('\n关键词 + 向量：未配置 LLM_EMBEDDING_*，跳过');
} else {
  const provider = platformEmbeddingProvider();
  const embed = async (texts: string[]) => {
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += embedBatchSize()) out.push(...await callEmbeddings(provider, texts.slice(i, i + embedBatchSize())));
    return out;
  };
  const rows = [...new Map(REAL_ROWS.map(r => [r.textHash, r.text] as const)).entries()];
  const rowVecs = await embed(rows.map(([, t]) => t));
  const vectors = new Map(rows.map(([h], i) => [h, rowVecs[i]!]));
  const queryVecs = await embed(REAL_GOLDEN.map(c => c.q));
  report('关键词 + 向量', REAL_GOLDEN.map((c, i) => runCase(c, vectorLane(queryVecs[i]!, REAL_ROWS, vectors))));
}
process.exit(0);
