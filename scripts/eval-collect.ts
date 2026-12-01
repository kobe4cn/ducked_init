// scripts/eval-collect.ts —— 采集入口（#1505，#1458 拆分 1）：从白名单测试租户（fmcglab、crmlab-smoke、eval-requirements）的
// 助手对话里抽评测候选题，写进 scripts/eval-requirements/collected/candidates-<日期>.json（目录已进 .gitignore，不提交），
// 待人工标注后转成对话评测题。判定与去重是纯函数（eval-requirements/collect.ts），这里只负责读库、解密与落盘：
// 对话标题与消息用租户数据密钥加密存在 platform.assistant_conversations.sealed（ADR-0043 / ADR-0009），
// 解密要 .env 里与写入时同一把 PLATFORM_MASTER_KEY。客户租户的对话一律不读（#1458 的隐私决定），白名单写死在 collect.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { cmp } from '../app/lib/compare';
import { ASSISTANT_CONTEXT } from '../app/.server/assistant/conversations';
import { closeDb, getDb } from '../app/.server/db/client';
import { assistantConversations, tenants } from '../app/.server/db/schema';
import { decryptForTenant } from '../app/.server/secrets';
import { ALLOWED_TENANT_SLUGS, collectCandidates, type ConversationSnapshot, type SignalKind } from './eval-requirements/collect';

/** 解开一条对话的 sealed 只要 messages：与 conversations.ts 的 unseal 同款（那边没导出，也不为采集去改它） */
const unsealMessages = async (tenantId: string, sealed: string): Promise<ConversationSnapshot['messages']> =>
  JSON.parse((await decryptForTenant(tenantId, ASSISTANT_CONTEXT, sealed)).body).messages;

async function main() {
  const db = getDb();
  const load = async (slug: string): Promise<ConversationSnapshot[] | null> => {
    const [tenant] = await db.select({ id: tenants.id }).from(tenants).where(eq(tenants.slug, slug));
    if (!tenant) {
      console.log(`租户 ${slug} 不在当前库，跳过`);
      return null;
    }
    const rows = await db.select().from(assistantConversations).where(eq(assistantConversations.tenantId, tenant.id));
    const out: ConversationSnapshot[] = [];
    for (const row of rows) {
      try {
        out.push({ conversationId: row.id, updatedAt: row.updatedAt, messages: await unsealMessages(row.tenantId, row.sealed) });
      } catch (err) {
        console.warn(`对话 ${row.id} 解密失败（PLATFORM_MASTER_KEY 与写入时不一致？），跳过：${(err as Error).message}`);
      }
    }
    return out;
  };
  const candidates = (await collectCandidates({ load }))
    .sort((a, b) => cmp(a.signal, b.signal) || cmp(a.tenant, b.tenant) || cmp(a.conversationId, b.conversationId) || a.turn - b.turn);
  const dir = join(import.meta.dirname, 'eval-requirements', 'collected');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `candidates-${new Date().toISOString().slice(0, 10)}.json`);
  writeFileSync(file, `${JSON.stringify(candidates, null, 2)}\n`);
  const counts: Record<SignalKind, number> = { over_clarify: 0, no_plan: 0, assumption_corrected: 0 };
  for (const c of candidates) counts[c.signal]++;
  const duplicates = candidates.filter(c => c.duplicateOf).length;
  console.log(`候选 ${candidates.length} 条（多余追问 ${counts.over_clarify}、没出计划卡 ${counts.no_plan}、假设被纠正 ${counts.assumption_corrected}），与现有评测题重复 ${duplicates} 条`);
  console.log(`已写入 ${file}（白名单：${ALLOWED_TENANT_SLUGS.join('、')}）`);
}

try {
  await main();
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await closeDb();
}
