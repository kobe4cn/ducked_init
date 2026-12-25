// app/.server/audit.ts —— 审计日志：记录关键操作。租户管理员按租户查看；运营者的操作与平台级事件在运营后台查看
import { and, desc, eq, like, type SQL } from 'drizzle-orm';
import type { CurrentMember } from './auth';
import { CATALOG_ACTIONS, currentCatalogTx } from './catalog/tx';
import { getDb, type Db } from './db/client';
import { auditLogs, KNOWLEDGE_SOURCE_KIND_LABELS, ROLE_LABELS, SOURCE_KIND_LABELS, tenants, type KnowledgeSourceKind, type Role, type SourceKind } from './db/schema';
import { describeBroken } from './pipeline/schema-diff';
import { TEMPLATES } from './pipeline/templates';
import { describeQuotaChange, type TenantQuota } from './quota';
import type { BrokenMapping } from './schema-alerts';
import type { NewFallback } from './fallback-alerts';
import { cmpName } from '../lib/compare';
import { entityLabel } from '../lib/canonical-model';
import { claimTypeLabel } from '../lib/semantic-claims';

type Detail = Record<string, unknown>;
const sourceKindLabel = (kind: unknown) => SOURCE_KIND_LABELS[kind as SourceKind] ?? String(kind);
/** 知识来源的种类（ADR-0046 入口③）：粘贴的数据字典、指标说明或 SQL */
const knowledgeSourceKindLabel = (kind: unknown) => KNOWLEDGE_SOURCE_KIND_LABELS[kind as KnowledgeSourceKind] ?? String(kind);
const roleLabel = (role: unknown) => ROLE_LABELS[role as Role] ?? String(role);
const templateLabel = (template: unknown) => TEMPLATES[template as keyof typeof TEMPLATES]?.label ?? String(template);
const credentialLabel = (d: Detail) => `「${d.name}」（${d.prefix}…）`;
/** 业务知识的目标（ADR-0046）：目录条目标识，映射字段再带映射 ID */
const knowledgeTarget = (d: Detail) => `${d.targetId}${d.mappingId ? `（映射 ${d.mappingId}）` : ''}`;
/** 分析主题与主题归属（ADR-0046）：只有主题 ID，不记主题名 */
const subjectTarget = (d: Detail) => `主题 ${d.subjectId}`;
const membershipTarget = (verb: string) => (d: Detail) => `${d.targetId} ${verb}主题 ${d.subjectId}`;
const dslLabel = (d: Detail) => (d.kind === 'tag' ? '标签' : '指标');

/** 模型生成定义草稿失败的阶段说明：模型服务出错、模型判断做不到（#1165，只记原因条数）或转出的定义不过校验 */
function modelDraftFailure(d: Detail) {
  switch (d.stage) {
    case 'model': return `模型服务：${d.error}`;
    case 'unsupported': return `模型判断做不到（${d.reasons} 条原因）`;
    default: return `定义校验有 ${d.issues} 处问题`;
  }
}
/** 映射生成稿的来源（mapping_generations.origin）在审计里的说法 */
const GENERATION_ORIGIN: Record<'model' | 'rules' | 'reuse' | 'assertions', string> = {
  model: '模型生成的', rules: '规则生成的', reuse: '复用已发布映射得到的', assertions: '模型建议了断言的',
};


// 缓存输入单价（#1256）在审计文本里的显示：null 与 undefined（旧审计行没有这个字段，不能报错）都显示「同输入单价」
const cachedPriceText = (v: unknown) => (v == null ? '同输入单价' : String(v));

// 每种审计动作的名称，以及把明细写成一句话的方式；新增动作只改这里
const ACTIONS = {
  'tenant.created': { label: '开通租户', describe: (d: Detail) => `租户「${d.name}」，首个管理员 ${d.adminEmail}` },
  'tenant.renamed': { label: '租户改名', describe: (d: Detail) => `${d.from} → ${d.to}` },
  'tenant.admin_assigned': {
    label: '指定管理员',
    describe: (d: Detail) => `${d.email}（${d.from ? `原角色：${roleLabel(d.from)}` : '新增'}）`,
  },
  'tenant.suspended': { label: '停用租户', describe: (d: Detail) => `原因：${d.reason}` },
  'tenant.resumed': { label: '恢复租户', describe: (d: Detail) => `原因：${d.reason}` },
  'tenant.lake_initialized': { label: '初始化数据湖', describe: (d: Detail) => `catalog ${d.catalogSchema}` },
  'tenant.s3_account_created': { label: '建立对象存储账号', describe: (d: Detail) => `${d.s3User}，只能访问 ${d.dataPath}` },
  'tenant.lake_migration_started': { label: '开始迁移数据湖', describe: (d: Detail) => `${d.from} → ${d.to}` },
  'tenant.lake_migrated': {
    label: '数据湖迁移完成',
    describe: (d: Detail) =>
      `${d.from} → ${d.to}，复制 ${d.files} 个文件（${d.bytes} 字节）；旧位置的文件未删除，确认后另行清理${d.warning ? `。注意：${d.warning}` : ''}`,
  },
  'tenant.lake_migration_failed': { label: '数据湖迁移失败', describe: (d: Detail) => `${d.from} → ${d.to}：${d.error}（仍使用原位置，可重试）` },
  'tenant.lake_reset': {
    label: '重置数据湖',
    describe: (d: Detail) => `清空 catalog ${d.catalogSchema} 与 ${d.dataPath} 下的 ${d.files} 个文件，已重新初始化`,
  },
  'tenant.quota_changed': { label: '调整配额', describe: (d: Detail) => describeQuotaChange(d.from as TenantQuota, d.to as TenantQuota) },
  'tenant.hybrid_search_changed': { label: '切换混合检索', describe: (d: Detail) => `${d.from ? '开' : '关'} → ${d.to ? '开' : '关'}` },
  'tenant.knowledge_max_hops_changed': { label: '修改知识多跳最大跳数', describe: (d: Detail) => `${d.from} → ${d.to}` },
  'member.invited': { label: '邀请成员', describe: (d: Detail) => `${d.email}，角色：${roleLabel(d.role)}` },
  'member.role_changed': { label: '修改角色', describe: (d: Detail) => `${d.email}：${roleLabel(d.from)} → ${roleLabel(d.to)}` },
  'member.removed': { label: '移除成员', describe: (d: Detail) => `${d.email}（原角色：${roleLabel(d.role)}）` },
  // 只记名称与前缀，明文只在创建那次响应里出现
  'api_key.created': { label: '创建 API Key', describe: credentialLabel },
  'api_key.revoked': { label: '吊销 API Key', describe: credentialLabel },
  // 修改接口与数据范围（#977）：describe 只认 Key，前后范围在 detail 里（不记明文与哈希）
  'api_key.scope_changed': { label: '修改 API Key 范围', describe: credentialLabel },
  // 成员个人令牌（ADR-0042）：只记名称、前缀、是否允许执行查询与有效期至，不记明文与哈希
  'member_token.created': { label: '签发个人令牌', describe: credentialLabel },
  'member_token.revoked': { label: '吊销个人令牌', describe: credentialLabel },
  // 外部系统经 API Key 发起（system 操作者，记 Key 的前缀）；条件与快照照原样记下（ADR-0040）
  'export.requested': {
    label: '发起人群导出',
    describe: (d: Detail) => `API Key ${d.keyPrefix}…，${(d.conditions as { tag: string; value: string }[]).map(c => `${c.tag} = ${c.value}`).join(' 且 ')}，${d.format}`,
  },
  // 凭下载链接下载，不记令牌
  'export.downloaded': {
    label: '下载人群导出',
    describe: (d: Detail) => `导出 ${d.id}`,
  },
  // 不记 API Key，只记是否轮换；单独开关发送脱敏样本时只记 allowSamples；embedding 的保存 / 恢复（ADR-0049）带 embedding: true；
  // 档位的保存 / 恢复（ADR-0055 路由③a）带 tier，摘要写明是哪一档
  'model_provider.updated': {
    label: '修改模型服务',
    describe: (d: Detail) => {
      if ('allowSamples' in d) return `${d.allowSamples ? '打开' : '关闭'}发送脱敏样本`;
      if (d.tier) return `${d.tier} 档 ${d.baseUrl ?? '沿用默认端点'}，模型 ${d.model}${d.credentialsRotated ? '，轮换 API Key' : ''}`;
      return `${d.embedding ? '向量检索 ' : ''}${d.baseUrl}，模型 ${d.model}${d.credentialsRotated ? '，轮换 API Key' : ''}`;
    },
  },
  'model_provider.reset': {
    label: '恢复平台默认模型服务',
    describe: (d: Detail) => {
      if (d.tier) return `清空 ${d.tier} 档的模型、端点与 API Key`;
      return d.embedding ? '清空本租户的 embedding 端点、模型名与 API Key' : '清空本租户的端点、模型名与 API Key';
    },
  },
  // 向量存储的选型（ADR-0058，#848）：只记从哪种换成哪种、连接串有没有换，不记连接串
  'model_provider.vector_store_updated': {
    label: '切换向量存储',
    describe: (d: Detail) => `向量存储 ${d.from} → ${d.to}${d.urlRotated ? '（换了连接串）' : ''}`,
  },
  'source.registered': { label: '登记数据源', describe: (d: Detail) => `「${d.name}」（${sourceKindLabel(d.kind)}），${d.tables} 张表` },
  // 只记元数据，不记文件内容（ADR-0037）
  'source.file_uploaded': {
    label: '上传文件',
    describe: (d: Detail) => `${d.table}：${d.file}（${Number(d.bytes).toLocaleString('en-US')} 字节，${d.encoding ?? d.format}）`,
  },
  // 不记凭据
  'source.deleted': { label: '删除数据源', describe: (d: Detail) => `「${d.name}」（${sourceKindLabel(d.kind)}）` },
  'source.updated': {
    label: '修改数据源',
    describe: (d: Detail) => [
      `「${d.name}」`,
      d.renamedFrom ? `由「${d.renamedFrom}」改名` : '',
      (d.changed as string[] | undefined)?.length ? `修改 ${(d.changed as string[]).join('、')}` : '',
      d.credentialsRotated ? '轮换凭据' : '',
    ].filter(Boolean).join('，'),
  },
  'source.scope_changed': {
    label: '修改同步范围',
    describe: (d: Detail) => [
      `「${d.name}」`,
      (d.added as string[]).length ? `选入 ${(d.added as string[]).join('、')}` : '',
      (d.removed as string[]).length ? `移出 ${(d.removed as string[]).join('、')}` : '',
    ].filter(Boolean).join('，'),
  },
  'source.watermark_confirmed': { label: '确认水位线', describe: (d: Detail) => `「${d.name}」${d.table}：${d.column}` },
  'source.key_confirmed': { label: '确认业务主键', describe: (d: Detail) => `「${d.name}」${d.table}：${d.column}` },
  'source.soft_delete_confirmed': { label: '确认软删除字段', describe: (d: Detail) => `「${d.name}」${d.table}：${d.column}` },
  'mapping.drafted': {
    label: '起草映射',
    describe: (d: Detail) => `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，第 ${d.version} 版草稿`,
  },
  'mapping.published': {
    label: '发布映射',
    describe: (d: Detail) =>
      `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，第 ${d.version} 版（作者 ${(d.authors as string[]).join('、') || '平台'}）`,
  },
  'mapping.draft_discarded': {
    label: '丢弃映射草稿',
    describe: (d: Detail) =>
      `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，丢弃第 ${d.version} 版草稿，${d.published ? `回到第 ${d.published} 版` : '映射已删除'}`,
  },
  'mapping.disable_requested': {
    label: '提议停用映射',
    describe: (d: Detail) => `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}`,
  },
  'mapping.disabled': {
    label: '停用映射',
    describe: (d: Detail) => `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，提议人 ${d.requestedBy}、确认人 ${d.confirmedBy}`,
  },
  'mapping.restored': {
    label: '恢复映射',
    describe: (d: Detail) => `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，第 ${d.version} 版`,
  },
  // 不参与身份打通匹配的值（ADR-0039）：只记加盐哈希与记录数，不记明文
  'identity.value_excluded': { label: '标记不参与匹配的值', describe: (d: Detail) => `哈希 ${String(d.hash).slice(0, 16)}…，连了 ${d.records} 条源记录` },
  'identity.value_included': { label: '撤销不参与匹配的值', describe: (d: Detail) => `哈希 ${String(d.hash).slice(0, 16)}…，标记时连了 ${d.records} 条源记录` },
  'mapping.column_ignored': {
    label: '忽略源表新列',
    describe: (d: Detail) => `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，忽略新列 ${d.column}`,
  },
  // 模型输出不合 Schema、请求失败或转出的映射不过校验（ADR-0035；详情页建议断言时 kind = assertions）：只记阶段、错误摘要与问题位置，不记提示词、模型原文与取值
  'mapping.model_draft_failed': {
    label: '模型生成映射草稿失败',
    describe: (d: Detail) => `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，${d.kind === 'assertions' ? '建议断言，' : ''}${d.stage === 'model'
      ? `模型服务：${d.error}`
      : `映射校验有 ${d.issues} 处问题`}`,
  },
  // 模型草稿个别项不过校验、去掉后采用其余内容（ADR-0035；详情页建议断言时 kind = assertions，dropped 是断言名）：只记去掉了哪些位置与问题数，不记模型原文、表达式与取值
  'mapping.model_draft_partial': {
    label: '模型生成映射草稿部分采用',
    describe: (d: Detail) => `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，${d.kind === 'assertions' ? '建议断言，' : ''}去掉 ${(d.dropped as string[]).length} 项：${(d.dropped as string[]).join('、')}`,
  },
  // 成员保存从生成草稿开始改过的映射（ADR-0003、ADR-0035）：只记字段名、哪些属性改了与增删改的断言名，这里只显示字段数与是否改了断言
  'mapping.generation_edited': {
    label: '修改了模型 / 规则生成的映射草稿',
    describe: (d: Detail) => {
      const fields = (d.added as string[]).length + (d.removed as string[]).length + (d.changed as unknown[]).length;
      const assertions = d.assertions as { added: string[]; removed: string[]; changed: string[] } | undefined;
      const also = [d.key && '去重键', d.identity && '身份规则', assertions && Object.values(assertions).some(l => l.length) && '自定义断言'].filter(Boolean);
      return `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，第 ${d.version} 版：修改了${GENERATION_ORIGIN[d.origin as keyof typeof GENERATION_ORIGIN] ?? '生成的'}映射草稿，`
        + `改动 ${fields} 个字段${also.length ? `，并改了${also.join('与')}` : ''}`;
    },
  },
  'template.drafted': { label: '起草模板参数', describe: (d: Detail) => `${templateLabel(d.template)}，第 ${d.version} 版草稿` },
  'definition.drafted': { label: '起草指标或标签', describe: (d: Detail) => `${dslLabel(d)} ${d.key}，第 ${d.version} 版草稿` },
  // 模型输出不合 Schema、请求失败、模型判断做不到或转出的定义不过校验（ADR-0035）：只记种类、阶段、错误摘要、原因条数与问题位置，不记需求原文、模型原文与取值
  'definition.model_draft_failed': {
    label: '模型生成定义草稿失败',
    describe: (d: Detail) => `${dslLabel(d)}，${modelDraftFailure(d)}`,
  },
  // 一句话解析失败（#516）：口径同 definition.model_draft_failed，只记阶段、错误摘要与问题位置，不记原句、解析说明与取值
  'definition.metric_parse_failed': {
    label: '一句话解析成指标表单失败',
    describe: (d: Detail) => d.stage === 'model' ? `模型服务：${d.error}` : `定义校验有 ${d.issues} 处问题`,
  },
  'definition.published': {
    label: '发布指标或标签',
    describe: (d: Detail) => `${dslLabel(d)} ${d.key}，第 ${d.version} 版（作者 ${(d.authors as string[]).join('、')}）`,
  },
  'definition.draft_discarded': {
    label: '丢弃指标或标签草稿',
    describe: (d: Detail) => `${dslLabel(d)} ${d.key}，丢弃第 ${d.version} 版草稿，${d.published ? `回到第 ${d.published} 版` : '定义已删除'}`,
  },
  'definition.deleted': { label: '删除指标或标签', describe: (d: Detail) => `${dslLabel(d)} ${d.key}` },
  'definition.backfilled': {
    label: '回刷指标或标签',
    describe: (d: Detail) => {
      const tags = d.tags as string[];
      return `${dslLabel(d)} ${d.key}，按第 ${d.version} 版回刷 ${(d.days as string[]).join('、')}${tags.length ? `，连同标签 ${tags.join('、')}` : ''}`;
    },
  },
  'definition.recomputed': {
    label: '重新计算指标或标签',
    describe: (d: Detail) => {
      const tags = d.tags as string[];
      return `${dslLabel(d)} ${d.key}，按第 ${d.version} 版重新计算 ${d.asOf}${tags.length ? `，连同标签 ${tags.join('、')}` : ''}`;
    },
  },
  'definition.refreshed': {
    label: '定时刷新指标或标签',
    describe: (d: Detail) => {
      const tags = d.tags as string[];
      return `${dslLabel(d)} ${d.key}，按第 ${d.version} 版刷新 ${d.asOf}${tags.length ? `，连同标签 ${tags.join('、')}` : ''}`;
    },
  },
  'template.published': {
    label: '发布模板参数',
    describe: (d: Detail) => `${templateLabel(d.template)}，第 ${d.version} 版（作者 ${(d.authors as string[]).join('、')}）`,
  },
  'template.auto_enabled': { label: '自动启用模板', describe: (d: Detail) => `${templateLabel(d.template)}，按默认参数发布第 ${d.version} 版` },
  'template.upgrade_drafted': { label: '起草模板升级', describe: (d: Detail) => `${templateLabel(d.template)} 第 ${d.version} 版草稿，模板第 ${d.from} 版 → 第 ${d.to} 版` },
  // 查看升级样例（#830）：只记点的格子 / 列与返回条数，不记 consumer_id
  'template.preview_sampled': {
    label: '查看模板升级样例',
    describe: (d: Detail) => {
      const cell = d.cell as { before: string | null; after: string | null } | undefined;
      return `${templateLabel(d.template)} 第 ${d.from} 版 → 第 ${d.to} 版，${cell ? `分群 ${cell.before ?? '（无）'} → ${cell.after ?? '（无）'}` : `列 ${d.column}`}，返回 ${d.count} 条`;
    },
  },
  'template.recomputed': {
    label: '重新计算模板',
    describe: (d: Detail) => `${templateLabel(d.template)}，按第 ${d.version} 版参数，参考日期 ${d.asOf}`,
  },
  'template.refreshed': {
    label: '定时刷新模板',
    describe: (d: Detail) => `${templateLabel(d.template)}，按第 ${d.version} 版参数刷新 ${d.asOf}`,
  },
  'template.draft_discarded': {
    label: '丢弃模板参数草稿',
    describe: (d: Detail) => `${templateLabel(d.template)}，丢弃第 ${d.version} 版草稿，${d.published ? `回到第 ${d.published} 版` : '回到默认参数'}`,
  },
  'source_view.drafted': { label: '起草源视图', describe: (d: Detail) => `「${d.source}」${d.name}，第 ${d.version} 版草稿` },
  'source_view.published': {
    label: '发布源视图',
    describe: (d: Detail) => `「${d.source}」${d.name}，第 ${d.version} 版（作者 ${(d.authors as string[]).join('、')}）`,
  },
  'source_view.draft_discarded': {
    label: '丢弃源视图草稿',
    describe: (d: Detail) => `「${d.source}」${d.name}，丢弃第 ${d.version} 版草稿，${d.published ? `回到第 ${d.published} 版` : '源视图已删除'}`,
  },
  'custom_entity.drafted': { label: '起草自定义实体', describe: (d: Detail) => `${d.name}，第 ${d.version} 版草稿` },
  'custom_entity.published': {
    label: '发布自定义实体',
    describe: (d: Detail) => `${d.name}，第 ${d.version} 版（作者 ${(d.authors as string[]).join('、')}）`,
  },
  'custom_entity.draft_discarded': {
    label: '丢弃自定义实体草稿',
    describe: (d: Detail) => `${d.name}，丢弃第 ${d.version} 版草稿，${d.published ? `回到第 ${d.published} 版` : '自定义实体已删除'}`,
  },
  'custom_entity.deleted': { label: '删除自定义实体', describe: (d: Detail) => `${d.name}` },
  'business_note.updated': {
    label: '修改业务说明',
    // 实体、指标、标签的说明 detail 只有 targetId
    describe: (d: Detail) => (d.targetId ? knowledgeTarget(d) : `${d.entity}.${d.field}${d.mappingId ? `（映射 ${d.mappingId}）` : ''}`),
  },
  // 别名（ADR-0046）：不记别名原文
  'alias.added': { label: '添加别名', describe: knowledgeTarget },
  'alias.retired': { label: '停用别名', describe: knowledgeTarget },
  'alias.confirmed': { label: '确认别名', describe: knowledgeTarget },
  // 词的默认指向（ADR-0056）：detail 只有 {term, targetId, replaced?}，词是目标的名称或别名，不是用户原话
  'term_default.set': { label: '设置词的默认指向', describe: knowledgeTarget },
  'term_default.retired': { label: '停用词的默认指向', describe: knowledgeTarget },
  // 业务概念（ADR-0063）：新建与修改共用 concept.saved。detail 只有概念 ID、名称与关联，不记定义全文
  'concept.saved': { label: '保存业务概念', describe: (d: Detail) => `${d.name}` },
  'concept.retired': { label: '停用业务概念', describe: (d: Detail) => `${d.name}` },
  // 口径声明（ADR-0046）：detail 只有目标与类型，不记取值
  'semantic_claim.saved': {
    label: '保存口径声明',
    describe: (d: Detail) => `${knowledgeTarget(d)}：${claimTypeLabel(String(d.type))}`,
  },
  // 知识提案（ADR-0046）：targetId 是提案 ID，detail 只有 {proposalId, kind, targetId}，不记声明原文与拒绝理由。
  // 不进 CATALOG_ACTIONS：接受时目录版本由生成知识的那条审计（alias.added 等）记
  'knowledge_proposal.accepted': { label: '接受知识提案', describe: knowledgeTarget },
  'knowledge_proposal.rejected': { label: '拒绝知识提案', describe: knowledgeTarget },
  // 按主题生成提案（ADR-0046 入口③）：targetType 是主题，detail 只有 subjectId 与各类计数 / 错误摘要，
  // 被丢条目再有 dropped（目标 ID 与原因枚举，最多 20 条，#956），不记提示词、模型原文与提案内容。也不进 CATALOG_ACTIONS（提案接受前不进目录）
  'knowledge_proposal.generated': {
    label: '按主题生成知识提案',
    describe: (d: Detail) => `${subjectTarget(d)}：新建 ${d.created} 条，已有 ${d.existing}、拒绝过 ${d.rejected}、不合法 ${d.invalid}、依据已变 ${d.stale}`,
  },
  'knowledge_proposal.generate_failed': {
    label: '按主题生成知识提案失败',
    describe: (d: Detail) => `${subjectTarget(d)}，模型服务：${d.error}`,
  },
  // 补全中文名称（#1538）：筛出无中文名且无知识的字段、指标、标签，按实体分批让模型起别名与写说明。targetType 是租户，
  // detail 只有各类计数与批数，被丢条目再有 dropped（目标 ID 与原因枚举，最多 20 条），不记提示词、模型原文与提案内容。
  // 也不进 CATALOG_ACTIONS（提案接受前不进目录）
  'knowledge_proposal.label_gaps_generated': {
    label: '补全中文名称生成提案',
    describe: (d: Detail) => `新建 ${d.created} 条，已有 ${d.existing}、拒绝过 ${d.rejected}、不合法 ${d.invalid}、依据已变 ${d.stale}，分 ${d.batches} 批`,
  },
  'knowledge_proposal.label_gaps_failed': {
    label: '补全中文名称生成提案失败',
    describe: (d: Detail) => `模型服务：${d.error}`,
  },
  // 应用标准模板包（ADR-0046 入口②，#521）：targetType 是租户，detail 只有包版本与各类计数（skipped 已汇总各类跳过），不记包内容；
  // 也不进 CATALOG_ACTIONS（提案接受前不进目录）
  'knowledge_proposal.pack_applied': {
    label: '应用标准模板包',
    describe: (d: Detail) => `第 ${d.packVersion} 版：新建 ${d.created} 条，跳过 ${d.skipped} 条（含已有 ${d.existing}、拒绝过 ${d.rejected}）`,
  },
  // 知识来源（ADR-0046 入口③）：成员粘贴的原文按段落、版本保存（#525）。detail 只有标题、种类、版本与段数，不记原文；
  // 同标题再粘贴版本 +1 也记这条（版本号不同），正文没变不加版本、不记。也不进 CATALOG_ACTIONS（来源不是目录条目）
  'knowledge_source.created': {
    label: '粘贴知识来源',
    describe: (d: Detail) => `「${d.title}」（${knowledgeSourceKindLabel(d.kind)}），第 ${d.version} 版，${d.paragraphs} 段`,
  },
  // 把来源解析成知识提案（ADR-0046 入口③，#526）：targetType 是来源，detail 只有 sourceId、标题、种类、版本与各类计数，
  // 被丢条目再有 dropped（目标 ID 与原因枚举，最多 20 条，#955），不记段落原文、提示词与提案内容。也不进 CATALOG_ACTIONS（提案接受前不进目录）
  'knowledge_source.parsed': {
    label: '解析知识来源',
    describe: (d: Detail) => `「${d.title}」（${knowledgeSourceKindLabel(d.kind)}，第 ${d.version} 版）：新建 ${d.created} 条，已有 ${d.existing}、拒绝过 ${d.rejected}、不合法 ${d.invalid}、依据已变 ${d.stale}`,
  },
  // 解析失败（ADR-0035 失败审计，照 suggest-run 先例）：detail 只有 sourceId、标题、种类、版本、stage 与错误摘要
  // （e.message 前 200 字，Key 已由 llm.ts 抹掉），不记段落原文、提示词与模型输出。也不进 CATALOG_ACTIONS（没有目录变更）
  'knowledge_source.parse_failed': {
    label: '解析知识来源失败',
    describe: (d: Detail) => `「${d.title}」（${knowledgeSourceKindLabel(d.kind)}，第 ${d.version} 版），模型服务：${d.error}`,
  },
  // 分析主题与主题归属（ADR-0046）：detail 只有 subjectId（与 targetId），不记主题名
  'analysis_subject.created': { label: '新建分析主题', describe: subjectTarget },
  'analysis_subject.renamed': { label: '修改分析主题名', describe: subjectTarget },
  'analysis_subject.deleted': { label: '删除分析主题', describe: subjectTarget },
  'subject_membership.added': { label: '加入分析主题', describe: membershipTarget('加入') },
  'subject_membership.removed': { label: '移出分析主题', describe: membershipTarget('移出') },
  'merge_group.saved': {
    label: '保存合并组草稿',
    describe: (d: Detail) => `${entityLabel(String(d.entity))}，第 ${d.version} 版草稿，${(d.members as string[]).length} 个映射，${d.rule}`,
  },
  'merge_group.published': {
    label: '发布合并组',
    describe: (d: Detail) => `${entityLabel(String(d.entity))}，第 ${d.version} 版（作者 ${(d.authors as string[]).join('、')}）`,
  },
  'merge_group.draft_discarded': {
    label: '丢弃合并组草稿',
    describe: (d: Detail) => `${entityLabel(String(d.entity))}，丢弃第 ${d.version} 版草稿，${d.published ? `回到第 ${d.published} 版` : '合并组已删除'}`,
  },
  // 只记定位记录的主键与原因，不记明文
  'pii.revealed': {
    label: '解密敏感信息',
    describe: (d: Detail) =>
      `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，主键 ${Object.entries(d.key as Record<string, string>).map(([k, v]) => `${k} = ${v}`).join('，')}，`
      + `字段 ${(d.fields as string[]).join('、')}；原因：${d.reason}`,
  },
  // 平台在结果层任务计算前发现的数据质量问题（ADR-0026）：只记断言名、实体、行数、来源映射名与数据质量页链接，不记键与行内容（要不要记键见 #842）
  'assertion.failed': {
    label: '断言失败',
    describe: (d: Detail) => `${d.task}：${(d.summaries as string[]).join('；')}，未产出新快照，继续使用上一版${d.link ? `，样本：${d.link}` : ''}`,
  },
  // 平台在同步时发现源表删了列或破坏性改了类型，且已发布映射引用了这些列（ADR-0034）：只记映射、表与列名
  'source.schema_broken': {
    label: '源表结构变化影响映射',
    describe: (d: Detail) => `「${d.source}」${(d.mappings as BrokenMapping[])
      .map(m => `${m.table} → ${entityLabel(m.entity)}：${describeBroken(m)}`)
      .join('；')}，这些映射的合并会失败`,
  },
  // 平台在源列改名后按规则起草的修复草稿（ADR-0034）：只记列名，不记取值；草稿仍要成员空跑并发布
  'mapping.repair_drafted': {
    label: '平台起草修复草稿',
    describe: (d: Detail) => `「${d.source}」${d.table} → ${entityLabel(String(d.entity))}，第 ${d.version} 版草稿：${(d.renames as { from: string; to: string }[])
      .map(r => `${r.from} 改为 ${r.to}`).join('、')}`,
  },
  // 平台在合并后发现值字典里没写、落入兜底的新取值（ADR-0015）：只记映射、列与新取值的个数，不记取值
  'mapping.fallback_new': {
    label: '出现新的兜底取值',
    describe: (d: Detail) => `${d.task}：${(d.mappings as NewFallback[])
      .map(m => `${m.table} → ${entityLabel(m.entity)} 的 ${m.columns.map(c => `${c.column} ${c.count} 个`).join('、')}`)
      .join('；')}新取值落入兜底`,
  },
  // 数据查询工作台与个人沙箱（ADR-0036）：查询只记 SQL、耗时与行数，不记查询结果
  'workbench.query': {
    label: '执行查询',
    describe: (d: Detail) => `${d.error ? `失败：${d.error}` : `${d.rows} 行${d.truncated ? '（已截断）' : ''}`}，耗时 ${d.durationMs} 毫秒：${d.sql}`,
  },
  // AI 起草的 SQL（ADR-0043）：只记 SQL 与是否通过白名单校验，不记需求原文；不执行。模型判断做不到时只记 { unsupported: true }，不记原因
  'workbench.ai_drafted': { label: 'AI 起草查询', describe: (d: Detail) => (d.unsupported ? '模型判断做不到' : `${d.valid ? '通过校验' : '没有通过校验'}：${d.sql}`) },
  // AI 解读查询结果（ADR-0043）：只记 SQL、发送的行数、发送与剔除的列名与是否发送了样本行（samples；老审计没有这个键，按发送了处理），不记取值与解读
  'workbench.result_interpreted': {
    label: 'AI 解读结果',
    describe: (d: Detail) => `${d.samples === false ? `发送 ${d.rows} 行结果的结构与统计（未发送样本行）：列` : `发送前 ${d.rows} 行的`} ${(d.columns as string[]).join('、')}${(d.dropped as string[]).length ? `，剔除 ${(d.dropped as string[]).join('、')}` : ''}：${d.sql}`,
  },
  'sandbox.save': { label: '保存沙箱表', describe: (d: Detail) => `${d.name}` },
  'sandbox.share': { label: '分享沙箱表', describe: (d: Detail) => `${d.name}` },
  'sandbox.unshare': { label: '撤销沙箱表分享', describe: (d: Detail) => `${d.name}` },
  // 主人提前删除沙箱表（#970）：只记表名，湖里的清理走 sandbox.expire 任务，不在审计里重复记
  'sandbox.dropped': { label: '删除沙箱表', describe: (d: Detail) => `${d.name}` },
  // AI 助手对话的只读分享（ADR-0043）：只记被分享人的邮箱，不记标题与内容
  'assistant.conversation_shared': { label: '分享助手对话', describe: (d: Detail) => `分享给 ${d.member}` },
  'assistant.conversation_unshared': { label: '撤销分享助手对话', describe: (d: Detail) => `不再分享给 ${d.member}` },
  // 「这次回答不对」反馈（#1506）：只记第几条与原因，不记 note 原文、标题与内容（ADR-0043）；label 与 describe 同一行，棘轮只涨这一行
  'assistant.feedback': { label: '反馈助手回答不对', describe: (d: Detail) => `第 ${d.index} 条：${({ needless_clarify: '不该追问', no_plan: '没出计划', wrong_definition: '口径不对' } as Record<string, string>)[String(d.reason)] ?? '其他'}` },
  // 平台级事件：不属于任何租户，只在运营后台可见
  'operator.created': { label: '新增运营者', describe: (d: Detail) => `${d.email}` },
  'operator.totp_bound': { label: '绑定 TOTP', describe: (d: Detail) => `${d.email}` },
  'operator.totp_reset': { label: '重置 TOTP', describe: (d: Detail) => `${d.email}` },
  'operator.logged_in': { label: '运营者登录', describe: (d: Detail) => `${d.email}` },
  // 模型单价（ADR-0057）：平台级元数据；改动的前后值都记在 detail 里，以后要按调用时单价折算可从审计重建价格历史。
  // 缓存输入单价（#1256）跟在单价后面：留空（null）时显示「同输入单价」
  'model_price.created': {
    label: '新增模型单价',
    describe: (d: Detail) => `${d.model}：输入 ${d.inputPerMTok}、输出 ${d.outputPerMTok} ${d.currency} / 百万 token、缓存输入 ${cachedPriceText(d.cachedInputPerMTok)}`,
  },
  'model_price.updated': {
    label: '修改模型单价',
    describe: (d: Detail) => {
      const from = d.from as { inputPerMTok: number; outputPerMTok: number; cachedInputPerMTok?: number | null; currency: string };
      const to = d.to as { inputPerMTok: number; outputPerMTok: number; cachedInputPerMTok?: number | null; currency: string };
      return `${d.model}：输入 ${from.inputPerMTok} → ${to.inputPerMTok}、输出 ${from.outputPerMTok} → ${to.outputPerMTok}（${from.currency} → ${to.currency}）、缓存输入 ${cachedPriceText(from.cachedInputPerMTok)} → ${cachedPriceText(to.cachedInputPerMTok)}`;
    },
  },
  'model_price.deleted': {
    label: '删除模型单价',
    describe: (d: Detail) => `${d.model}：删除前 输入 ${d.inputPerMTok}、输出 ${d.outputPerMTok} ${d.currency} / 百万 token、缓存输入 ${cachedPriceText(d.cachedInputPerMTok)}`,
  },
} satisfies Record<string, { label: string; describe: (d: Detail) => string }>;
export type AuditAction = keyof typeof ACTIONS;

/** 审计动作的中文名；不是审计动作（catalog.initial 等）时返回 undefined */
export function auditActionLabel(action: string): string | undefined {
  return Object.hasOwn(ACTIONS, action) ? ACTIONS[action as AuditAction].label : undefined;
}

export const AUDIT_PAGE_SIZE = 200;

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/** 运营者身份；经运营命令操作时没有运营者身份，用 null 表示 */
export type OperatorActor = { operatorId: string; email: string } | null;

export type AuditEntry = {
  action: AuditAction;
  targetType: string;
  targetId?: string;
  detail?: Record<string, unknown>;
} & (
  | { tenantId: string; actor: Pick<CurrentMember, 'memberId' | 'email' | 'via'> }
  /** 运营者的操作；tenantId 为 null 表示与租户无关的平台级事件 */
  | { tenantId: string | null; operator: OperatorActor }
  /** 平台自己发现的事件，没有操作者 */
  | { tenantId: string; system: true }
);

/** 与被审计的变更放在同一事务里写入：变更成功则一定留下记录 */
export async function recordAudit(tx: Tx | Db, entry: AuditEntry) {
  const actor = 'actor' in entry
    ? { actorType: 'member' as const, actorMemberId: entry.actor.memberId, actorEmail: entry.actor.email }
    : 'system' in entry
      ? { actorType: 'system' as const }
      : { actorType: 'operator' as const, actorOperatorId: entry.operator?.operatorId ?? null, actorEmail: entry.operator?.email ?? null };
  await tx.insert(auditLogs).values({
    tenantId: entry.tenantId,
    ...actor,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId ?? null,
    // 经 Agent 的操作注明通道（ADR-0042）
    detail: 'actor' in entry && entry.actor.via ? { ...entry.detail, via: entry.actor.via } : (entry.detail ?? {}),
  });
  // 会改变目录的动作在 catalogTx 里只登记进上下文，版本由 catalogTx 在事务收尾时记一版（ADR-0054）；
  // 不在 catalogTx 里审计（含平台级 tenantId 为 null）是写代码时的错误，生产环境也抛错
  if (CATALOG_ACTIONS.has(entry.action)) {
    const ctx = currentCatalogTx();
    if (ctx) {
      // 租户不一致（含平台级 tenantId 为 null 的事件）是写代码时的错误，抛错让事务回滚
      if (entry.tenantId !== ctx.tenantId) {
        throw new Error(`catalogTx（租户 ${ctx.tenantId}）里审计了租户 ${entry.tenantId ?? '（平台级）'} 的目录动作 ${entry.action}`);
      }
      ctx.actions.push(entry.action);
    } else {
      throw new Error(`catalogTx 外审计了租户 ${entry.tenantId ?? '（平台级）'} 的目录动作 ${entry.action}：目录动作必须在 catalogTx 里审计（ADR-0054）`);
    }
  }
}

type AuditRow = typeof auditLogs.$inferSelect;

function present(r: AuditRow) {
  const action = ACTIONS[r.action as AuditAction];
  return {
    id: r.id,
    at: r.createdAt,
    actor: r.actorType === 'operator' ? (r.actorEmail ? `运营者 ${r.actorEmail}` : '运营者（运营命令）') : r.actorType === 'system' ? '平台' : (r.actorEmail ?? ''),
    action: action?.label ?? r.action,
    summary: action ? action.describe(r.detail) : JSON.stringify(r.detail),
  };
}

/** 平台级事件的动作前缀（租户为空，只在运营后台可见），租户审计页的筛选不列也不认 */
const PLATFORM_ACTION_PREFIXES = ['operator.', 'model_price.'];

/** 租户审计页可筛选的动作键：登记过的动作去掉平台级事件 */
const TENANT_ACTION_KEYS = Object.keys(ACTIONS).filter(k => !PLATFORM_ACTION_PREFIXES.some(p => k.startsWith(p)));

/** 筛选下拉的选项：登记过的租户动作（不含平台级事件），中文 label 按拼音排序；「全部」由页面自己加 */
export function auditActionOptions() {
  return Object.entries(ACTIONS)
    .filter(([value]) => TENANT_ACTION_KEYS.includes(value))
    .map(([value, a]) => ({ value, label: a.label }))
    .sort((x, y) => cmpName(x.label, y.label));
}

/** 把 ?action= 规范化：是登记过的租户动作键（不含平台级事件）、或以 . 结尾且确实是某些键的前缀时原样返回，其余（含空）返回 null（＝全部） */
export function normalizeAuditAction(value: string | null | undefined): string | null {
  if (!value) return null;
  const keys = TENANT_ACTION_KEYS;
  return keys.includes(value) || (value.endsWith('.') && keys.some(k => k.startsWith(value))) ? value : null;
}

/** 本租户最近的审计记录（按时间倒序），已转成可展示的文字。平台级事件的租户为空，不会出现在这里。
 *  action 只接受 normalizeAuditAction 认识的值（精确动作或以 . 结尾的前缀），其余忽略；租户条件始终保留 */
export async function listAuditLogs(tenantId: string, action?: string) {
  const filter = normalizeAuditAction(action);
  let actionCond: SQL | undefined;
  if (filter?.endsWith('.')) {
    // 前缀匹配先转义 % 与 _（_ 是 LIKE 的单字符通配符）：api_ 只匹配字面的 api_*，不把 _ 当通配符
    actionCond = like(auditLogs.action, `${filter.replace(/[%_]/g, m => `\\${m}`)}%`);
  } else if (filter != null) {
    actionCond = eq(auditLogs.action, filter);
  }
  const rows = await getDb()
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.tenantId, tenantId), actionCond))
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(AUDIT_PAGE_SIZE);
  return rows.map(present);
}

/**
 * 运营后台：运营者的操作（对各租户的操作与平台级事件），按时间倒序。
 * 只取运营者的记录：成员在租户内的操作会暴露成员名单，运营者看不到
 */
export async function listOperatorAuditLogs() {
  const rows = await getDb()
    .select({ log: auditLogs, tenantName: tenants.name })
    .from(auditLogs)
    .leftJoin(tenants, eq(tenants.id, auditLogs.tenantId))
    .where(eq(auditLogs.actorType, 'operator'))
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(AUDIT_PAGE_SIZE);
  return rows.map(r => ({ ...present(r.log), tenant: r.tenantName }));
}
