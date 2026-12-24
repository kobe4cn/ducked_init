// app/.server/knowledge/concepts.ts —— 业务概念（ADR-0063，#1605）：租户自己的说法（如「高价值客户」）与它的定义，及关联的目录条目
// （entity:x、field:e.f、metric:k、tag:k）。只加和停用、不改行：修改是停用旧行、插入同 concept_id 的新行，旧版本留在表里；
// 目录标识以后用 concept:<concept_id>，本票只做存储与服务端函数，不进目录、没有页面。based_on 与别名同口径（basis.ts）：
// 关联的指标与标签存当前已发布版本 YAML 的摘要，实体与字段没有依据、也不参与需复核判定；读时与 currentBases 比较，
// 依据变了或不在了就是需复核。一律限定在操作者所属租户内
import { randomUUID } from 'node:crypto';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { assertCan } from '../access';
import { recordAudit, type Tx } from '../audit';
import type { CurrentMember } from '../auth';
import { catalogTx } from '../catalog/tx';
import { getDb } from '../db/client';
import { knowledgeConcepts } from '../db/schema';
import { UUID } from '../tenants';
import { cmpName } from '../../lib/compare';
import { CONCEPT_DEFINITION_MAX_LENGTH, CONCEPT_RELATED_MAX, CONCEPT_NAME_MAX_LENGTH } from '../../lib/concept-limits';
import { msg, MsgError, type Msg } from '../../lib/i18n';
import { assertTarget, basisOf, currentBases, type Basis } from './basis';
import { assertCanTouchKnowledge } from './guards';

/**
 * 可以展示给成员的业务错误，同 400。detail 是句式，路由 catch 点用 errorTextFor 按界面语言出报错文字（ADR-0060），message 固定中文。
 * 不复用 basis.ts 的 KnowledgeError：它收裸中文串、整个 knowledge 模块 69 处都还没接入句式（i18n 棘轮基线里的存量），
 * 这里照 ApiKeyError / ExprError 的既有模式另建 MsgError 子类；模块整体接入时再统一
 */
export class ConceptError extends MsgError {
  readonly status = 400;
  /** 错误归属的表单字段（页面把报错显示在对应输入下方）；不填的显示在表单顶部。本模块只构造、不改变 400 行为 */
  constructor(detail: Msg, readonly field?: 'name' | 'definition' | 'relatedIds') { super(detail); }
}

/** 名称与定义的长度上限、关联条目的个数上限（ADR-0063）；常量本体在 ~/lib/concept-limits——页面组件也引用，不能定义在 .server 模块里 */
export { CONCEPT_DEFINITION_MAX_LENGTH, CONCEPT_RELATED_MAX, CONCEPT_NAME_MAX_LENGTH };

/** 一行业务概念（一个版本） */
export type Concept = typeof knowledgeConcepts.$inferSelect;

export interface ConceptInput { conceptId?: string; name: string; definition?: string | null; relatedIds: string[] }

/** 校验并规范化输入：名称去空白后 1–30 字，定义最多 500 字，关联最多 10 个；没有关联指标或标签时定义必填（没有它们，概念只剩说法没有可依据的内容）。
 *  概念提案（proposals.ts 的 kind: 'concept'）的内容也用它校验，与手工新建同一条 */
export function validated({ name, definition, relatedIds }: ConceptInput): { name: string; definition: string | null; relatedIds: string[] } {
  const trimmedName = name.trim();
  const nameLength = [...trimmedName].length;
  if (nameLength < 1 || nameLength > CONCEPT_NAME_MAX_LENGTH) throw new ConceptError(msg('概念名称去掉首尾空白后要 1–{max} 字', { max: CONCEPT_NAME_MAX_LENGTH }), 'name');
  const trimmedDefinition = definition?.trim() ?? '';
  if ([...trimmedDefinition].length > CONCEPT_DEFINITION_MAX_LENGTH) throw new ConceptError(msg('定义最多 {max} 字', { max: CONCEPT_DEFINITION_MAX_LENGTH }), 'definition');
  if (relatedIds.length > CONCEPT_RELATED_MAX) throw new ConceptError(msg('最多关联 {max} 个条目', { max: CONCEPT_RELATED_MAX }), 'relatedIds');
  const hasMetricOrTag = relatedIds.some(id => /^(metric|tag):/.test(id));
  if (!hasMetricOrTag && !trimmedDefinition) throw new ConceptError(msg('没有关联指标或标签时必须填写定义'), 'definition');
  return { name: trimmedName, definition: trimmedDefinition || null, relatedIds };
}

/** 锁住本租户一个概念当前未停用的行（FOR UPDATE，并发互斥）；conceptId 不是 UUID、不存在或别的租户的返回 undefined。
 *  概念提案（proposals.ts）的 concept: 目标也用它：提出与接受时都要有未停用的行 */
export async function lockActiveConcept(tx: Tx, tenantId: string, conceptId: string): Promise<Concept | undefined> {
  if (!UUID.test(conceptId)) return undefined;
  const [row] = await tx.select().from(knowledgeConcepts).where(and(
    eq(knowledgeConcepts.tenantId, tenantId), eq(knowledgeConcepts.conceptId, conceptId), isNull(knowledgeConcepts.retiredAt),
  )).for('update');
  return row;
}

/** 概念的依据摘要：每个关联条目的依据合在一起（实体与字段没有依据，basisOf 返回空数组）。
 *  概念提案（proposals.ts）的依据也是它现算，接受时再比 */
export async function basedOnOf(tx: Tx, tenantId: string, relatedIds: string[]): Promise<Basis[]> {
  const out: Basis[] = [];
  for (const id of relatedIds) out.push(...await basisOf(tx, tenantId, id));
  return out;
}

/** 在已开的事务里保存一个概念（校验、停用旧行、插入新行、审计 concept.saved 都在这条事务里）。
 *  接受概念提案（proposals.ts 的 acceptProposal）也走它：提案那边已开着 catalogTx，不能再调自己开事务的 saveConcept */
export async function saveConceptInTx(tx: Tx, actor: CurrentMember, input: ConceptInput): Promise<{ conceptId: string }> {
  const tenantId = actor.tenant.id;
  const { name, definition, relatedIds } = validated(input);
  let previous: Concept | undefined;
  if (input.conceptId !== undefined) {
    previous = await lockActiveConcept(tx, tenantId, input.conceptId);
    if (!previous) throw new ConceptError(msg('没有这个业务概念'));
  }
  // 同租户内未停用的不能重名（不分大小写）；修改自己时不和自己比。并发撞唯一索引由 rethrowDuplicateConcept 兜底
  const [dup] = await tx.select({ id: knowledgeConcepts.id }).from(knowledgeConcepts).where(and(
    eq(knowledgeConcepts.tenantId, tenantId),
    sql`lower(${knowledgeConcepts.name}) = lower(${name})`,
    isNull(knowledgeConcepts.retiredAt),
    ...(previous ? [ne(knowledgeConcepts.conceptId, previous.conceptId)] : []),
  ));
  if (dup) throw new ConceptError(msg('已有同名的业务概念「{name}」', { name }), 'name');
  for (const id of relatedIds) await assertTarget(tx, tenantId, id);
  const conceptId = previous?.conceptId ?? randomUUID();
  if (previous) {
    await tx.update(knowledgeConcepts)
      .set({ retiredAt: new Date(), retiredByEmail: actor.email })
      .where(eq(knowledgeConcepts.id, previous.id));
  }
  const [row] = await tx.insert(knowledgeConcepts).values({
    tenantId, conceptId, name, definition, relatedIds,
    basedOn: await basedOnOf(tx, tenantId, relatedIds), createdByEmail: actor.email,
  }).returning({ id: knowledgeConcepts.id });
  await recordAudit(tx, {
    tenantId, actor, action: 'concept.saved', targetType: 'knowledge', targetId: row!.id,
    detail: { conceptId, name, relatedIds },
  });
  return { conceptId };
}

/**
 * 新建或修改一个业务概念，返回概念的 concept_id（各版本相同，目录标识以后用 concept:<concept_id>）。
 * 修改（带 conceptId）是停用旧行、插入新行，旧版本留在表里。需要 definitions:draft（ADR-0046 的生效规则）。
 * 并发保存同名概念时撞唯一索引（23505），改写成 400、整个事务回滚
 */
export async function saveConcept(actor: CurrentMember, input: ConceptInput): Promise<{ conceptId: string }> {
  assertCan(actor, 'definitions:draft');
  try {
    return await catalogTx(actor.tenant.id, tx => saveConceptInTx(tx, actor, input));
  } catch (e) {
    rethrowDuplicateConcept(e);
  }
}

/**
 * 停用一个业务概念：当前未停用的行带 retired_at 与 retired_by_email，旧版本（已停用的行）不动。
 * 权限与保存一致（definitions:draft）。已停用、不存在、别的租户或不是 UUID 的 conceptId 都 400
 */
export async function retireConcept(actor: CurrentMember, conceptId: string): Promise<void> {
  assertCanTouchKnowledge(actor);
  const tenantId = actor.tenant.id;
  await catalogTx(tenantId, async tx => {
    const row = await lockActiveConcept(tx, tenantId, conceptId);
    if (!row) {
      // 已停用与不存在分开说（与 term-default 同口径）；不是 UUID、别的租户的都当不存在
      const [any] = UUID.test(conceptId) ? await tx.select({ id: knowledgeConcepts.id }).from(knowledgeConcepts)
        .where(and(eq(knowledgeConcepts.tenantId, tenantId), eq(knowledgeConcepts.conceptId, conceptId))) : [];
      throw new ConceptError(any ? msg('业务概念已停用') : msg('没有这个业务概念'));
    }
    assertCan(actor, 'definitions:draft');
    await tx.update(knowledgeConcepts).set({ retiredAt: new Date(), retiredByEmail: actor.email }).where(eq(knowledgeConcepts.id, row.id));
    await recordAudit(tx, {
      tenantId, actor, action: 'concept.retired', targetType: 'knowledge', targetId: row.id,
      detail: { conceptId: row.conceptId, name: row.name, relatedIds: row.relatedIds },
    });
  });
}

/** 本租户当前有效的业务概念（retiredAt is null），按名称排序（ADR-0045），每个概念带是否需复核 */
export async function listConcepts(db: Tx | ReturnType<typeof getDb>, tenantId: string): Promise<(Concept & { needsReview: boolean })[]> {
  const rows = await db.select().from(knowledgeConcepts)
    .where(and(eq(knowledgeConcepts.tenantId, tenantId), isNull(knowledgeConcepts.retiredAt)));
  const bases = await currentBases(db, tenantId);
  // 与别名同口径（basis.ts）：依据的摘要与当前不同（包括已经不在了）就是需复核；实体与字段没有依据，永不需要
  return rows.map(c => ({ ...c, needsReview: c.basedOn.some(b => bases.get(b.id) !== b.hash) }))
    .sort((a, b) => cmpName(a.name, b.name));
}

/** 唯一索引冲突（PG 23505；drizzle 可能把它包在 cause 里），与 guards.ts 的判定相同（本票不改那个文件） */
const isUniqueViolation = (e: unknown) => (e as { code?: string } | null)?.code === '23505'
  || (e as { cause?: { code?: string } } | null)?.cause?.code === '23505';

/** 并发保存同名业务概念时唯一索引兜底：23505 改写成 400，其他错误原样抛出 */
export function rethrowDuplicateConcept(e: unknown): never {
  if (isUniqueViolation(e)) throw new ConceptError(msg('已有同名的业务概念，请重试'), 'name');
  throw e;
}
