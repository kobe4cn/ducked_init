// app/.server/knowledge/pending.ts —— 条目上待处理与已拒绝提案的快照查询（#953 建在 suggest-run 里，#1359 搬出共用：粘贴导入也用它做落库前兜底）。
// 只依赖 db 与 schema。不用 listProposals，它一次只能按单个 status / targetId 过滤
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { getDb } from '../db/client';
import { knowledgeProposals } from '../db/schema';
import type { ProposalBrief } from './suggest';

/**
 * 查一组条目上待处理与已拒绝的提案（本租户、非映射字段）：既进按主题生成的输入（模型看得见才不会再提同类，#953），
 * 也做两个入口落库前的兜底（dropPending）。快照是查询时刻的，模型应答期间别人新建的提案查不到
 */
export async function pendingByTarget(tenantId: string, targetIds: string[]): Promise<Map<string, ProposalBrief[]>> {
  const byTarget = new Map<string, ProposalBrief[]>();
  if (!targetIds.length) return byTarget;
  const rows = await getDb().select({
    targetId: knowledgeProposals.targetId, kind: knowledgeProposals.kind, content: knowledgeProposals.content,
    status: knowledgeProposals.status, rejectedReason: knowledgeProposals.rejectedReason, reviewedAt: knowledgeProposals.reviewedAt,
  }).from(knowledgeProposals).where(and(
    eq(knowledgeProposals.tenantId, tenantId),
    inArray(knowledgeProposals.targetId, targetIds),
    isNull(knowledgeProposals.mappingId),
    inArray(knowledgeProposals.status, ['proposed', 'rejected']),
  ));
  for (const row of rows) {
    if (row.status !== 'proposed' && row.status !== 'rejected') continue; // 查询已限，这里只为收窄类型
    const list = byTarget.get(row.targetId) ?? [];
    list.push({
      targetId: row.targetId, kind: row.kind, content: row.content,
      status: row.status, rejectedReason: row.rejectedReason, reviewedAt: row.reviewedAt,
    });
    byTarget.set(row.targetId, list);
  }
  return byTarget;
}
