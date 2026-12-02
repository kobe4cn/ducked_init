// app/.server/knowledge/label-gaps-run.ts —— 补全中文名称的服务（#1538）：generateLabelGaps 把纯函数（label-gaps.ts）接上模型与库。
// 顺序定死：查权限（model_provider:manage，仅管理员）→ 查模型服务（没配 409、不发请求）→ 取 full 目录（restricted 被 stripStats
// 去掉统计）→ 纯函数筛候选 → 查条目上待处理与已拒绝的提案，剔掉已有待审或被拒过 alias / note 提议的条目再分批（fingerprint 拦不住
// 措辞不同的重复提议，一批剔光时不发请求）→ 取依据快照（必须在调模型前，生成期间依据变了的目标落成 stale 而不是脏提案）→
// 逐批事务外调 chatJson（llm_calls 由它自己记）→ 全部批次收集完再落库（一批失败不写前面批次的提案）→ 转出的提案依次过
// dropKnown（和调模型前已生效知识相同的丢掉）与 dropPending（与生成前待处理 / 已拒绝的提案重复的跳过计 existing）→
// 事务里 proposeMany 与记 label_gaps_generated 审计。模型失败记 label_gaps_failed 审计（只记错误摘要，不放提示词与输出原文）后 422。
// 本票只提供服务，页面入口在兄弟票
import { assertCan } from '../access';
import { recordAudit } from '../audit';
import type { CurrentMember } from '../auth';
import { tenantCatalog } from '../catalog/load';
import { getDb } from '../db/client';
import { chatJson, LlmError, resolveProvider, withLlmContext } from '../llm';
import { currentBases } from './basis';
import { dropKnown } from './known';
import {
  LABEL_GAPS_SCHEMA, labelGapBatches, labelGapCandidates, labelGapMessages, labelGapsToProposals, type LabelGapDrop, type LabelGapOutput,
} from './label-gaps';
import { pendingByTarget } from './pending';
import { proposeMany, type ProposalInput } from './proposals';
import { dropPending } from './suggest';

/** 可以展示给成员的错误：未配置模型服务 409，模型失败 422 */
export class LabelGapsError extends Error {
  constructor(message: string, readonly status: 409 | 422) { super(message); }
}

/** 一次生成的结果：各类计数（新建 / 已有（指纹命中、落库前兜底跳过）/ 已拒绝 / 不合法（纯函数丢弃与落库拦下）/ 依据已变）与实体批数 */
export interface LabelGapsResult {
  created: number; existing: number; rejected: number; invalid: number; stale: number; batches: number;
}

/**
 * 给全租户补全中文名称（要 model_provider:manage，仅管理员）：筛出没有中文名、也没有知识的字段、指标、标签，按实体分批调模型，
 * 生成「中文名称（别名）+ 一句话说明」的待审核提案（采纳走已有的提案审核流程）。已有待处理或被拒过 alias / note 提议的条目
 * 调模型前剔掉，一批剔光时不发请求；全部批次收集完再落库，任何一批模型失败都不写提案
 */
export async function generateLabelGaps(actor: CurrentMember): Promise<LabelGapsResult> {
  // 整个入口包进 withLlmContext（#1257）：这次操作里的各批模型调用在 llm_calls 里记发起人、共用一个 turn_id
  return withLlmContext({ actorEmail: actor.email }, async () => {
    assertCan(actor, 'model_provider:manage');
    const tenantId = actor.tenant.id;
    if (!(await resolveProvider(tenantId))) throw new LabelGapsError('未配置模型服务：请在「模型服务」页填写端点、模型与 API Key，或由平台配置默认模型服务', 409);

    // full 目录：字段的源端样本统计不进 restricted 投影（stripStats）
    const catalog = await tenantCatalog(tenantId);
    const candidates = labelGapCandidates(catalog.entries);
    // 调模型前剔掉：fingerprint 只拦得住内容相同的重复，措辞不同的要靠这里不发给模型
    const byTarget = await pendingByTarget(tenantId, candidates.map(e => e.id));
    const kept = candidates.filter(e => !(byTarget.get(e.id) ?? []).some(b => b.kind === 'alias' || b.kind === 'note'));
    const batches = labelGapBatches(kept);

    const bases = await currentBases(getDb(), tenantId);
    const inputs: ProposalInput[] = [];
    const dropped: LabelGapDrop[] = [];
    for (const batch of batches) {
      let output: LabelGapOutput;
      try {
        output = await chatJson<LabelGapOutput>(tenantId, 'knowledge_proposal', labelGapMessages(batch), LABEL_GAPS_SCHEMA);
      } catch (e) {
        if (!(e instanceof LlmError)) throw e;
        // 失败审计写在事务外（用 getDb）：没有可回滚的写入，审计也一定留下；detail 只记错误摘要
        await recordAudit(getDb(), {
          tenantId, actor, action: 'knowledge_proposal.label_gaps_failed', targetType: 'tenant', targetId: tenantId,
          detail: { error: e.message.slice(0, 200) },
        });
        throw new LabelGapsError(`补全中文名称失败：${e.message}`, 422);
      }
      const converted = labelGapsToProposals(output, batch);
      inputs.push(...converted.inputs);
      dropped.push(...converted.dropped);
    }

    // 目录与 byTarget 都是调模型前的快照，候选已按它们筛过，这两步与 suggest-run 同序兜底；应答期间别人新写的知识或提案查不到，
    // 内容相同的靠 proposeMany 的指纹，依据变了的靠 expectedBases 计 stale
    const { inputs: notKnown } = dropKnown(inputs, catalog.entries);
    const { kept: toPropose, skipped: pendingSkipped } = dropPending(notKnown, byTarget);
    const result = await getDb().transaction(async tx => {
      const r = await proposeMany(tx, tenantId, toPropose, { expectedBases: bases });
      // invalid = 纯函数丢弃的（targetId 不在本批、alias / note 为空或超上限）+ proposeMany 库里再拦下的
      const invalid = dropped.length + r.invalid.length;
      // 被丢条目只记目标与原因（最多前 20 条），不记提案内容；没有丢弃时不写 dropped 这个键
      const detail: Record<string, unknown> = {
        created: r.created.length, existing: r.existing + pendingSkipped,
        rejected: r.rejected, invalid, stale: r.stale, batches: batches.length,
      };
      if (dropped.length > 0) detail.dropped = dropped.slice(0, 20);
      await recordAudit(tx, {
        tenantId, actor, action: 'knowledge_proposal.label_gaps_generated', targetType: 'tenant', targetId: tenantId, detail,
      });
      return { ...r, invalid };
    });
    return {
      created: result.created.length, existing: result.existing, rejected: result.rejected,
      invalid: result.invalid, stale: result.stale, batches: batches.length,
    };
  });
}
