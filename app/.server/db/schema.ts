// app/.server/db/schema.ts —— 平台元数据（平台 PostgreSQL 的 platform schema）。业务数据不落这里（ADR-0002）
import { sql } from 'drizzle-orm';
import { bigint, boolean, check, date, index, integer, jsonb, numeric, pgSchema, primaryKey, real, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import type { ApiDataScope } from '../../lib/api-data-scope';
import type { ApiScope } from '../../lib/api-scopes';
import type { CustomEntityField, CustomEntityKind, EntityRelation } from '../../lib/canonical-model';
import type { KnowledgeSourceKind } from '../../lib/knowledge-source';
import type { MergeRule } from '../../lib/merge-groups';
import type { Msg } from '../../lib/i18n';
import { ROLES } from '../../lib/roles';
import { SOURCE_KINDS } from '../../lib/sources';
import type { CatalogEntry } from '../catalog';
import type { CatalogDiff } from '../catalog/versions';
import type { MergePlan } from '../pipeline/mapping-spec';

export { API_SCOPES, API_SCOPE_LABELS, type ApiScope } from '../../lib/api-scopes';
export { ROLE_LABELS, ROLES, type Role } from '../../lib/roles';
export { SOURCE_KIND_LABELS, SOURCE_KINDS, type SourceKind } from '../../lib/sources';
export { KNOWLEDGE_SOURCE_KIND_LABELS, KNOWLEDGE_SOURCE_KINDS, type KnowledgeSourceKind } from '../../lib/knowledge-source';

export const platform = pgSchema('platform');

export const roleEnum = platform.enum('member_role', ROLES);

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

// 停用（suspended_at 非空）：数据完整保留，可以恢复。拦截成员的会话与登录、外部系统的 API Key，排队的任务不再派发。
// 配额由运营者设置：每个任务的 DuckDB 内存上限与线程数，同时运行的任务数（超出的排队），单个上传文件的大小上限（MiB，ADR-0037），
// 以及租户存储配额（MiB）——租户桶的总用量上限，软配额，超额时应用层拦写入类任务与上传（ADR-0008）
// hybrid_search：catalog_search 是否走混合检索（ADR-0049），只有运营者能切换，默认开（#1534）
// knowledge_max_hops：知识多跳检索最远走几步，0 表示关闭（ADR-0063），只有运营者能改，默认 3（#1611）
export const tenants = platform.table('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  suspendedAt: timestamp('suspended_at', { withTimezone: true }),
  suspensionReason: text('suspension_reason'),
  memoryLimitMb: integer('memory_limit_mb').notNull().default(2048),
  threads: integer('threads').notNull().default(2),
  maxConcurrentTasks: integer('max_concurrent_tasks').notNull().default(1),
  maxUploadMb: integer('max_upload_mb').notNull().default(100),
  storageQuotaMb: integer('storage_quota_mb').notNull().default(10240),
  hybridSearch: boolean('hybrid_search').notNull().default(true),
  knowledgeMaxHops: integer('knowledge_max_hops').notNull().default(3),
  createdAt: createdAt(),
});

// 租户的数据湖（ADR-0001、0002、0008）：独立的对象存储前缀，DuckLake catalog 放在平台 PG 中本租户独占的 schema，
// 由本租户独占的数据库角色拥有；任务进程只拿到这个角色的凭据，读不到其他租户的 catalog 与平台元数据。
// 存储前缀在对象存储上时，s3_access_key / s3_secret_key 是本租户在存储服务上的账号，只能访问本租户的前缀；
// 与数据库角色的密码同等对待。为空表示账号尚未建好（开通时失败或本功能上线前开通），此时不派发任务。
// catalog_initialized_at 为空表示 DuckLake 元数据表尚未建好（开通时初始化失败），此时不派发任务。
// ro_* 是数据查询工作台用的只读凭据（ADR-0036）：对 catalog 的表只有 SELECT 的数据库角色，与只能读、列出本租户前缀的
// 对象存储账号。为空表示还没建好（本功能上线前开通的租户），第一次执行工作台查询时补建
// storage_used_bytes / storage_measured_at：调度器定期统计的桶总用量（字节）与统计时间（ADR-0008）。
// measured_at 兼作统计的抢占锁，为空或过 10 分钟表示待统计（storage-quota.ts）；用量存 PG 不放内存，拦写入任务与上传都读它
export const tenantLakes = platform.table('tenant_lakes', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'cascade' }),
  dataPath: text('data_path').notNull(),
  catalogSchema: text('catalog_schema').notNull().unique(),
  dbRole: text('db_role').notNull().unique(),
  dbPassword: text('db_password').notNull(),
  s3AccessKey: text('s3_access_key'),
  s3SecretKey: text('s3_secret_key'),
  roDbRole: text('ro_db_role').unique(),
  roDbPassword: text('ro_db_password'),
  roS3AccessKey: text('ro_s3_access_key'),
  roS3SecretKey: text('ro_s3_secret_key'),
  catalogInitializedAt: timestamp('catalog_initialized_at', { withTimezone: true }),
  storageUsedBytes: bigint('storage_used_bytes', { mode: 'number' }),
  storageMeasuredAt: timestamp('storage_measured_at', { withTimezone: true }),
  createdAt: createdAt(),
});

// 空间：数据结构预留多空间，本期每个租户只有一个默认空间
export const spaces = platform.table('spaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  isDefault: boolean('is_default').notNull().default(false),
  createdAt: createdAt(),
}, t => [
  index('spaces_tenant_idx').on(t.tenantId),
  uniqueIndex('spaces_one_default_uq').on(t.tenantId).where(sql`is_default`),
]);

// 成员按 (租户, 邮箱) 唯一：同一个邮箱可以分别隶属于多个租户
// locale 是界面语言（ADR-0060）：只存 'en' / 'zh-CN'，null 表示没设置；同一邮箱各租户的记录保持一致
export const members = platform.table('members', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  role: roleEnum('role').notNull(),
  locale: text('locale'),
  createdAt: createdAt(),
}, t => [
  uniqueIndex('members_tenant_email_uq').on(t.tenantId, t.email),
  index('members_email_idx').on(t.email),
]);

// Magic Link：只存令牌的 SHA-256，一次性（used_at）、短时有效（expires_at）
export const magicLinks = platform.table('magic_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  memberId: uuid('member_id').notNull().references(() => members.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: createdAt(),
});

// Magic Link 申请记录：用于按邮箱限流。已登记与未登记邮箱一视同仁地记录，邮箱只存哈希（未登记的是陌生人的信息）
export const magicLinkRequests = platform.table('magic_link_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  emailHash: text('email_hash').notNull(),
  createdAt: createdAt(),
}, t => [index('magic_link_requests_email_idx').on(t.emailHash, t.createdAt)]);

// 会话：cookie 里放随机令牌，库里只存哈希；成员被删除时级联失效
export const sessions = platform.table('sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  memberId: uuid('member_id').notNull().references(() => members.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

// 外部系统的 API Key：明文只在创建时给管理员看一次，库里只存 SHA-256；prefix 是明文前 8 位，用于辨认。
// 吊销（revoked_at 非空）后立即失效；last_used_at 同一把 Key 每分钟最多更新一次。
// scopes 是接口范围（ADR-0061）：三类全开是迁移与创建表单的默认值，认证时按路径判定，范围外 403。
// dataScope 是数据范围（ADR-0061）：默认 {"all":true} 全放开，点查只返回范围内的标签、指标与 RFM（#975）
export const apiKeys = platform.table('api_keys', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  scopes: text('scopes').array().$type<ApiScope>().notNull().default(sql`'{catalog,consumers,exports}'`),
  dataScope: jsonb('data_scope').$type<ApiDataScope>().notNull().default({ all: true }),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, t => [index('api_keys_tenant_idx').on(t.tenantId, t.createdAt)]);

// API Key 调用计数（ADR-0059）：外部点查接口成功返回时按 (租户, Key, endpoint, UTC 日) upsert 加 1，只记次数不记每次调用。
// 只存 keyId 与 endpoint，不存 consumerId、IP、token；Key 只吊销不删行，行随删租户级联删掉
export const apiKeyUsage = platform.table('api_key_usage', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  apiKeyId: uuid('api_key_id').notNull().references(() => apiKeys.id, { onDelete: 'cascade' }),
  endpoint: text('endpoint').notNull(),
  day: date('day').notNull(),
  calls: integer('calls').notNull().default(0),
}, t => [uniqueIndex('api_key_usage_key_day_idx').on(t.tenantId, t.apiKeyId, t.endpoint, t.day)]);

// 成员个人令牌：平台外的 Agent 代表这位成员经 /mcp 接入（ADR-0042）。成员自己签发，明文只在签发时显示一次，库里只存 SHA-256；
// prefix 是明文前 16 位（含 crm_pat_），用于辨认。权限不存在令牌上，每次按成员当前角色；成员被移除时级联删除。
// allow_query：签发时单独勾选，才允许经它执行查询；last_used_at 同一个令牌每分钟最多更新一次
export const memberTokens = platform.table('member_tokens', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  memberId: uuid('member_id').notNull().references(() => members.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  prefix: text('prefix').notNull(),
  tokenHash: text('token_hash').notNull().unique(),
  allowQuery: boolean('allow_query').notNull().default(false),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: createdAt(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
}, t => [index('member_tokens_member_idx').on(t.memberId, t.createdAt)]);

// 运营者：运行平台本身的人，独立于成员（ADR-0007）。只能由运营命令创建。
// TOTP 密钥首次登录时生成，确认一次验证码后才算绑定；totp_last_step 记下最近用过的时间步，防止验证码重放
export const operators = platform.table('operators', {
  id: uuid('id').primaryKey().defaultRandom(),
  email: text('email').notNull().unique(),
  totpSecret: text('totp_secret'),
  totpConfirmedAt: timestamp('totp_confirmed_at', { withTimezone: true }),
  totpLastStep: integer('totp_last_step'),
  createdAt: createdAt(),
});

// 运营者的 Magic Link：与成员的分表存放，成员的链接无法用来登录运营后台，反之亦然
export const operatorMagicLinks = platform.table('operator_magic_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  operatorId: uuid('operator_id').notNull().references(() => operators.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: createdAt(),
});

// 运营者会话：通过 Magic Link 后先处于待验证状态（totp_verified_at 为空），通过 TOTP 后才能进入运营后台
export const operatorSessions = platform.table('operator_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  operatorId: uuid('operator_id').notNull().references(() => operators.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  totpVerifiedAt: timestamp('totp_verified_at', { withTimezone: true }),
  totpFailures: integer('totp_failures').notNull().default(0),
  createdAt: createdAt(),
});

export const ACTOR_TYPES = ['member', 'operator', 'system'] as const;
export type ActorType = (typeof ACTOR_TYPES)[number];

// 审计日志：只追加。操作者邮箱在写入时留存，成员被移除后记录仍可追溯。
// 操作者是运营者时 actor_type 为 operator（经运营命令操作时没有运营者身份，邮箱为空）；平台自己发现的事件（如断言失败）为 system；
// 与租户无关的平台级事件 tenant_id 为空，只在运营后台可见
export const auditLogs = platform.table('audit_logs', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').references(() => tenants.id, { onDelete: 'cascade' }),
  actorType: text('actor_type', { enum: ACTOR_TYPES }).notNull().default('member'),
  actorMemberId: uuid('actor_member_id').references(() => members.id, { onDelete: 'set null' }),
  actorOperatorId: uuid('actor_operator_id').references(() => operators.id, { onDelete: 'set null' }),
  actorEmail: text('actor_email'),
  action: text('action').notNull(),
  targetType: text('target_type').notNull(),
  targetId: text('target_id'),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: createdAt(),
}, t => [
  index('audit_logs_tenant_created_idx').on(t.tenantId, t.createdAt),
  index('audit_logs_operator_created_idx').on(t.createdAt).where(sql`actor_type = 'operator'`),
]);

/** 数据湖盘点：各表（非 main schema 的带 schema 前缀）与行数 */
export type LakeInventory = { name: string; rows: number }[];

export const LAKE_MIGRATION_STATUSES = ['pending', 'running', 'succeeded', 'failed'] as const;
export type LakeMigrationStatus = (typeof LAKE_MIGRATION_STATUSES)[number];
export const lakeMigrationStatusEnum = platform.enum('lake_migration_status', LAKE_MIGRATION_STATUSES);

// 数据湖迁移存储：把租户存储前缀下的文件搬到新的数据湖根下（本地目录 ⇄ 对象存储），再把 catalog 与 tenant_lakes 的 data_path 一起切过去。
// pending / running 即「迁移中」：不派发该租户的任务（排队的保留），每个租户同时只有一个。pending 等该租户运行中的任务结束后
// 由调度器领取；claim 每次领取时重新生成，heartbeat_at 由执行它的调度器定期刷新，失联后其他调度器可以重新领取、从头再做。
// inventory 是复制前的盘点（各表行数），切换后与新位置的盘点比对；result 为复制的文件数与字节数，以及需要运营者留意的提示
export const lakeMigrations = platform.table('lake_migrations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  fromPath: text('from_path').notNull(),
  toPath: text('to_path').notNull(),
  status: lakeMigrationStatusEnum('status').notNull().default('pending'),
  claim: uuid('claim'),
  heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
  inventory: jsonb('inventory').$type<LakeInventory>(),
  result: jsonb('result').$type<{ files: number; bytes: number; warning?: string }>(),
  error: text('error'),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  createdAt: createdAt(),
}, t => [
  index('lake_migrations_tenant_created_idx').on(t.tenantId, t.createdAt),
  uniqueIndex('lake_migrations_one_active_uq').on(t.tenantId).where(sql`status IN ('pending', 'running')`),
]);

export const TASK_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const taskStatusEnum = platform.enum('task_status', TASK_STATUSES);

// 任务队列：每个任务由调度器派发给一个独立的工作进程，只挂载本租户的数据湖。
// heartbeat_at 由派发它的调度器定期刷新（取数据库时钟）；调度器失联后，其他调度器据此把任务判为失败
export const tasks = platform.table('tasks', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull(),
  params: jsonb('params').$type<Record<string, unknown>>().notNull().default({}),
  status: taskStatusEnum('status').notNull().default('queued'),
  result: jsonb('result').$type<Record<string, unknown>>(),
  error: text('error'),
  // 失败原因另存句式和参数（ADR-0060）：展示时按读者界面语言格式化，没有时显示 error 的中文；旧数据不回填
  errorMsg: jsonb('error_msg').$type<Msg>(),
  workerPid: integer('worker_pid'),
  heartbeatAt: timestamp('heartbeat_at', { withTimezone: true }),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  createdAt: createdAt(),
}, t => [
  index('tasks_tenant_created_idx').on(t.tenantId, t.createdAt),
  index('tasks_tenant_started_idx').on(t.tenantId, t.startedAt),
  index('tasks_queued_idx').on(t.tenantId, t.createdAt).where(sql`status = 'queued'`),
  index('tasks_running_idx').on(t.tenantId).where(sql`status = 'running'`),
]);

// 租户数据密钥（信封加密）：每个租户一把随机的数据密钥，用平台主密钥（PLATFORM_MASTER_KEY，以后可换 KMS）包裹后保存。
// 数据源凭据、模型服务 API Key 等用它加密；首次需要时生成
export const tenantKeys = platform.table('tenant_keys', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'cascade' }),
  wrappedKey: text('wrapped_key').notNull(),
  createdAt: createdAt(),
});

export const sourceKindEnum = platform.enum('source_kind', SOURCE_KINDS);

// 数据源：租户登记的外部只读连接，属于某个空间。config 是可以展示的连接参数（主机、库名、用户名、路径等），
// credentials 是用租户数据密钥加密的凭据（密码、对象存储密钥），任何界面与接口都不回显。
// 登记与修改时平台探测账号的写权限，可写即拒绝，因此库里只有只读账号
export const sources = platform.table('sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  spaceId: uuid('space_id').notNull().references(() => spaces.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  kind: sourceKindEnum('kind').notNull(),
  config: jsonb('config').$type<Record<string, string>>().notNull(),
  credentials: text('credentials').notNull(),
  credentialsRotatedAt: timestamp('credentials_rotated_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  // 删除标记（ADR-0044）：只软删，删除时清掉凭据（写成空串）与同步范围；已删除的数据源各处查不到，名称可以重新登记
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  deletedByEmail: text('deleted_by_email'),
}, t => [uniqueIndex('sources_tenant_name_uq').on(t.tenantId, t.name).where(sql`deleted_at is null`)]);

// 数据源里的每张表：最近一次列出表得到的清单（schema、读权限、估算行数，源端删掉的表记下发现的时间），
// 成员选定的同步范围（ADR-0013），以及成员确认的水位线字段、业务主键与软删除字段。
// 列统计来自采集任务（source.profile）的结果，只采集同步范围内的表
export const sourceTables = platform.table('source_tables', {
  sourceId: uuid('source_id').notNull().references(() => sources.id, { onDelete: 'cascade' }),
  tableName: text('table_name').notNull(),
  /** 表所在的 schema（PostgreSQL 的 schema、MySQL 与 MongoDB 的库、DuckDB 文件里的 schema；对象存储文件为空串） */
  tableSchema: text('table_schema').notNull().default(''),
  readable: boolean('readable').notNull().default(true),
  /** 源端廉价给出的估算行数（PostgreSQL 的 reltuples、MySQL 的 TABLE_ROWS）；其他数据源与没有统计信息的表为 null */
  estimatedRows: bigint('estimated_rows', { mode: 'number' }),
  /** 第一次列出这张表的时间 */
  discoveredAt: timestamp('discovered_at', { withTimezone: true }).notNull().defaultNow(),
  /** 重新列出表时源端已经没有这张表：发现的时间（又出现时清空） */
  goneAt: timestamp('gone_at', { withTimezone: true }),
  /** 是否在同步范围内；选入、移出的成员与时间（迁移回填的表没有成员） */
  inScope: boolean('in_scope').notNull().default(false),
  scopedByEmail: text('scoped_by_email'),
  scopedAt: timestamp('scoped_at', { withTimezone: true }),
  watermarkColumn: text('watermark_column'),
  confirmedByEmail: text('confirmed_by_email'),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
  /** 源表没有主键时成员声明的业务主键（一列或多列的组合）：同步据此区分新增与更新、发现删除 */
  keyColumns: text('key_columns').array(),
  keyConfirmedByEmail: text('key_confirmed_by_email'),
  /** 成员声明的软删除字段：取值为真（布尔）、非零（整数）或非空（时间）的行按删除处理。只用于有主键的表 */
  softDeleteColumn: text('soft_delete_column'),
  softDeleteConfirmedByEmail: text('soft_delete_confirmed_by_email'),
  /** 再次上传（ADR-0037）：按业务主键增量，同步只新增与更新、不发现删除。只对有主键（源端主键或已确认的业务主键）的表生效 */
  upsertOnly: boolean('upsert_only').notNull().default(false),
}, t => [primaryKey({ columns: [t.sourceId, t.tableName] })]);

// 源端的表注释与列注释（#522）：登记与重新列出表时用同一个只读连接采回。原文没变版本不变、变了 +1；
// 源端删掉的记下发现的时间（又出现时清空）。列名空串表示表注释本身的行。保存时的截断与单源上限见 sources.ts
export const sourceComments = platform.table('source_comments', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  sourceId: uuid('source_id').notNull().references(() => sources.id, { onDelete: 'cascade' }),
  /** 注释所在的 schema（与 source_tables.table_schema 同口径） */
  tableSchema: text('table_schema').notNull(),
  tableName: text('table_name').notNull(),
  /** 空串表示这是表注释；非空是这一列的注释 */
  columnName: text('column_name').notNull().default(''),
  commentText: text('comment_text').notNull(),
  /** 这条注释的第几版：第一次采集为 1，原文变了 +1（消失又以同原文回来不变） */
  version: integer('version').notNull(),
  /** 最近一次采到这条注释的时间 */
  collectedAt: timestamp('collected_at', { withTimezone: true }).notNull().defaultNow(),
  /** 源端删掉了这条注释：发现的时间（又出现时清空） */
  goneAt: timestamp('gone_at', { withTimezone: true }),
}, t => [primaryKey({ columns: [t.sourceId, t.tableSchema, t.tableName, t.columnName] })]);

/** 双人发布的版本状态（映射、模板定义、源视图共用，ADR-0015）：草稿可改，已发布的锁定 */
export const VERSION_STATUSES = ['draft', 'published'] as const;
export type VersionStatus = (typeof VERSION_STATUSES)[number];
export const mappingVersionStatusEnum = platform.enum('mapping_version_status', VERSION_STATUSES);

// 映射：数据源里的一张表 → 一个标准实体（或自定义实体），属于某个空间（ADR-0015）。表与实体取自第一版文档，之后的版本不能改
export const mappings = platform.table('mappings', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  spaceId: uuid('space_id').notNull().references(() => spaces.id, { onDelete: 'cascade' }),
  sourceId: uuid('source_id').notNull().references(() => sources.id, { onDelete: 'cascade' }),
  // 源表名；输入是源视图时是视图名，source_view_id 指向它（ADR-0023）
  tableName: text('table_name').notNull(),
  sourceViewId: uuid('source_view_id').references(() => sourceViews.id),
  entity: text('entity').notNull(),
  createdAt: createdAt(),
  // 映射停用（ADR-0031）：一位有发布权限的成员提议，另一位确认后写 disabled_at 与停用人（提议人，确认人记在审计里），清掉提议；停用的映射不再算作已发布
  disableRequestedByEmail: text('disable_requested_by_email'),
  disableRequestedAt: timestamp('disable_requested_at', { withTimezone: true }),
  disabledByEmail: text('disabled_by_email'),
  disabledAt: timestamp('disabled_at', { withTimezone: true }),
}, t => [
  index('mappings_tenant_idx').on(t.tenantId),
  uniqueIndex('mappings_source_table_entity_uq').on(t.sourceId, t.tableName, t.entity),
]);

// 映射的各个版本：YAML 原文与校验通过后的合并计划。草稿可以改，每个映射同时只有一份草稿；发布后锁定，再改就是新的一版草稿。
// authors 是改过这一版草稿的成员（邮箱，用于审计）；last_editor 是最后保存草稿的成员，发布者不能是这位成员（双人发布）
export const mappingVersions = platform.table('mapping_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  mappingId: uuid('mapping_id').notNull().references(() => mappings.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  status: mappingVersionStatusEnum('status').notNull().default('draft'),
  yaml: text('yaml').notNull(),
  plan: jsonb('plan').$type<MergePlan>().notNull(),
  authors: text('authors').array().notNull(),
  lastEditor: text('last_editor').notNull(),
  publishedByEmail: text('published_by_email'),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('mapping_versions_mapping_version_uq').on(t.mappingId, t.version),
  uniqueIndex('mapping_versions_one_draft_uq').on(t.mappingId).where(sql`status = 'draft'`),
]);

// 映射源表里成员标记为有意不映射的新列：不再出现在新列提醒里（source-drift.ts）。只能标记，不能取消
export const mappingIgnoredColumns = platform.table('mapping_ignored_columns', {
  mappingId: uuid('mapping_id').notNull().references(() => mappings.id, { onDelete: 'cascade' }),
  column: text('column').notNull(),
  ignoredByEmail: text('ignored_by_email').notNull(),
  ignoredAt: timestamp('ignored_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [primaryKey({ columns: [t.mappingId, t.column] })]);

// 映射各列已经通知过的落入兜底的取值（ADR-0015）：合并后不在这里的取值才算新取值、才发告警。与映射版本无关；task_id 是第一次见到它的合并任务
export const mappingFallbackValues = platform.table('mapping_fallback_values', {
  mappingId: uuid('mapping_id').notNull().references(() => mappings.id, { onDelete: 'cascade' }),
  column: text('column').notNull(),
  value: text('value').notNull(),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  taskId: uuid('task_id').notNull(),
}, t => [primaryKey({ columns: [t.mappingId, t.column, t.value] })]);

// 不参与身份打通匹配的值（ADR-0039）：成员在数据质量页从热值里标记，之后每次合并都带上（silver.merge 参数 identityExclude）。
// 只存加盐哈希，不存明文；records 是标记时这个值连了的源记录数。撤销即删除这一行；标记人被移除后 created_by 为空
export const identityExcludedValues = platform.table('identity_excluded_values', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  hash: text('hash').notNull(),
  records: integer('records').notNull(),
  createdBy: uuid('created_by').references(() => members.id, { onDelete: 'set null' }),
  createdAt: createdAt(),
}, t => [primaryKey({ columns: [t.tenantId, t.hash] })]);

export const templateVersionStatusEnum = platform.enum('template_version_status', VERSION_STATUSES);

// 分析模板定义：租户对某个分析模板（如 rfm，见 pipeline/templates）的参数，每个租户每个模板一份（ADR-0004）。第一次保存草稿时建立，
// 从没发布过的定义丢弃草稿时删除；没有已发布版本时模板用注册表里的默认参数
// space_id 是第一次保存草稿者的空间（平台自动启用的记为默认空间），之后不改；只作记录，不按空间隔离（ADR-0048）
export const templateDefinitions = platform.table('template_definitions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  spaceId: uuid('space_id').notNull().references(() => spaces.id, { onDelete: 'cascade' }),
  template: text('template').notNull(),
  createdAt: createdAt(),
}, t => [uniqueIndex('template_definitions_tenant_template_uq').on(t.tenantId, t.template)]);

// 模板定义的各个版本：校验通过的参数（不含每次运行时给定的参数，如 RFM 的 asOf）。草稿与双人发布的规则同映射版本（ADR-0015）：
// 每个定义同时只有一份草稿，发布后锁定；last_editor 是最后保存草稿的成员，发布者不能是这位成员
export const templateVersions = platform.table('template_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  definitionId: uuid('definition_id').notNull().references(() => templateDefinitions.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  status: templateVersionStatusEnum('status').notNull().default('draft'),
  params: jsonb('params').$type<Record<string, unknown>>().notNull(),
  // 锁定的模板版本（pipeline/templates 注册表）：任务按它编译，不随注册表升级（ADR-0021）
  templateVersion: integer('template_version').notNull().default(1),
  authors: text('authors').array().notNull(),
  lastEditor: text('last_editor').notNull(),
  publishedByEmail: text('published_by_email'),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('template_versions_definition_version_uq').on(t.definitionId, t.version),
  uniqueIndex('template_versions_one_draft_uq').on(t.definitionId).where(sql`status = 'draft'`),
]);

export const sourceViewVersionStatusEnum = platform.enum('source_view_version_status', VERSION_STATUSES);

// 源视图：数据工程师在某个数据源下手写的只读 SELECT，只能读本数据源的原始层，用来把复杂源表整理成可映射的形状（ADR-0022）。
// 名称在数据源内唯一；第一次保存草稿时建立，从没发布过的源视图丢弃草稿时删除
export const sourceViews = platform.table('source_views', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  sourceId: uuid('source_id').notNull().references(() => sources.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  createdAt: createdAt(),
}, t => [
  index('source_views_tenant_idx').on(t.tenantId),
  uniqueIndex('source_views_source_name_uq').on(t.sourceId, t.name),
]);

// 源视图的各个版本：校验通过的 SQL。草稿与双人发布的规则同映射版本（ADR-0015）：每个源视图同时只有一份草稿，发布后锁定；
// last_editor 是最后保存草稿的成员，发布者不能是这位成员。只能由成员在页面上发布，没有自动发布
export const sourceViewVersions = platform.table('source_view_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  viewId: uuid('view_id').notNull().references(() => sourceViews.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  status: sourceViewVersionStatusEnum('status').notNull().default('draft'),
  sql: text('sql').notNull(),
  // 保存时校验得到的输出列（不含平台列）与引用的原始层表（映射据此对照字段、在这些表同步后合并）；早于 #96 保存的版本为空
  columns: jsonb('columns').$type<{ name: string; type: string }[]>(),
  tables: text('tables').array(),
  authors: text('authors').array().notNull(),
  lastEditor: text('last_editor').notNull(),
  publishedByEmail: text('published_by_email'),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('source_view_versions_view_version_uq').on(t.viewId, t.version),
  uniqueIndex('source_view_versions_one_draft_uq').on(t.viewId).where(sql`status = 'draft'`),
]);

export const customEntityVersionStatusEnum = platform.enum('custom_entity_version_status', VERSION_STATUSES);

// 自定义实体：租户在标准模型之外登记的实体（ADR-0019），映射可以写到它。名称 custom_ 开头、租户内唯一，建实体时定下、之后不能改；
// 第一次保存草稿时建立，从没发布过的实体丢弃草稿时删除
export const customEntities = platform.table('custom_entities', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  createdAt: createdAt(),
}, t => [
  uniqueIndex('custom_entities_tenant_name_uq').on(t.tenantId, t.name),
]);

// 自定义实体的各个版本：中文名、类型（维度 / 事实，只用于引导）、字段、主键与关系（起点写全称，ADR-0019「关系」）。草稿与双人发布的规则同映射版本（ADR-0015）：
// 每个实体同时只有一份草稿，发布后锁定；last_editor 是最后保存草稿的成员，发布者不能是这位成员。只能由成员在页面上发布，没有自动发布
export const customEntityVersions = platform.table('custom_entity_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  entityId: uuid('entity_id').notNull().references(() => customEntities.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  status: customEntityVersionStatusEnum('status').notNull().default('draft'),
  label: text('label').notNull(),
  kind: text('kind').$type<CustomEntityKind>().notNull(),
  fields: jsonb('fields').$type<CustomEntityField[]>().notNull(),
  primaryKey: text('primary_key').array().notNull(),
  relations: jsonb('relations').$type<EntityRelation[]>().notNull().default([]),
  authors: text('authors').array().notNull(),
  lastEditor: text('last_editor').notNull(),
  publishedByEmail: text('published_by_email'),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('custom_entity_versions_entity_version_uq').on(t.entityId, t.version),
  uniqueIndex('custom_entity_versions_one_draft_uq').on(t.entityId).where(sql`status = 'draft'`),
]);

export const mergeGroupVersionStatusEnum = platform.enum('merge_group_version_status', VERSION_STATUSES);

// 合并组（ADR-0032）：把同一实体下描述同一批对象的几个映射绑在一起，同一主键在标准层只留一行。每个实体最多一个合并组；第一次保存草稿时建立，从没发布过的组丢弃草稿时删除
export const mergeGroups = platform.table('merge_groups', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  entity: text('entity').notNull(),
  createdAt: createdAt(),
}, t => [
  uniqueIndex('merge_groups_tenant_entity_uq').on(t.tenantId, t.entity),
]);

// 合并组的各个版本：组员（映射 ID 的有序数组，顺序即优先级）与存活规则。草稿与双人发布的规则同映射版本（ADR-0015）：
// 每个组同时只有一份草稿，发布后锁定；last_editor 是最后保存草稿的成员，发布者不能是这位成员。只能由成员在页面上发布，没有自动发布
export const mergeGroupVersions = platform.table('merge_group_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  groupId: uuid('group_id').notNull().references(() => mergeGroups.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  status: mergeGroupVersionStatusEnum('status').notNull().default('draft'),
  members: jsonb('members').$type<string[]>().notNull(),
  rule: jsonb('rule').$type<MergeRule>().notNull(),
  authors: text('authors').array().notNull(),
  lastEditor: text('last_editor').notNull(),
  publishedByEmail: text('published_by_email'),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('merge_group_versions_group_version_uq').on(t.groupId, t.version),
  uniqueIndex('merge_group_versions_one_draft_uq').on(t.groupId).where(sql`status = 'draft'`),
]);

/** 快照登记时最近一次合并失败的映射：源表、实体、原因摘要（不带取值）与这个映射最近一次成功合并的时间（ISO 字符串，从未成功时为空） */
export interface IncompleteMapping { mapping: string; entity: string; table: string; error: string; lastSuccessAt: string | null }

/** 快照的来源（ADR-0028）：发布、回刷、定时刷新或手动 */
export const SNAPSHOT_TRIGGERS = ['publish', 'backfill', 'scheduled', 'manual'] as const;
export type SnapshotTrigger = (typeof SNAPSHOT_TRIGGERS)[number];

// 结果快照：分析模板任务（如 gold.rfm）每次成功后在租户数据湖结果层写下的一张表（ADR-0002：数据在湖里，这里只登记元数据）。
// definition_version 是运行所用的已发布模板定义版本（参数直接放在任务里时为空）；trigger 是来源（任务参数没写时与老快照一样为空）；
// expires_at 为创建后 90 天，过期清理后记下 expired_at
export const snapshots = platform.table('snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  template: text('template').notNull(),
  definitionVersion: integer('definition_version'),
  trigger: text('trigger').$type<SnapshotTrigger>(),
  taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  /** 数据湖里的表名（如 gold.rfm__<任务 ID>） */
  table: text('table').notNull(),
  params: jsonb('params').$type<Record<string, unknown>>().notNull(),
  /** 登记时模板读到的实体有已发布映射最近一次合并失败（数据不完整）时记下这些映射；完整时为空 */
  incomplete: jsonb('incomplete').$type<IncompleteMapping[]>(),
  rowCount: bigint('row_count', { mode: 'number' }).notNull(),
  createdAt: createdAt(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  expiredAt: timestamp('expired_at', { withTimezone: true }),
}, t => [
  index('snapshots_tenant_created_idx').on(t.tenantId, t.createdAt),
  uniqueIndex('snapshots_task_uq').on(t.taskId),
]);

/** 沙箱表保存后保留的天数 */
export const SANDBOX_TTL_DAYS = 7;

// 个人沙箱表（ADR-0036）：成员在工作台把查询结果存进湖里自己的 schema sandbox_<成员 ID 去掉横线>，这里只登记元数据。
// 同名表覆盖时重置行数、保存时间与过期时间（保存后 SANDBOX_TTL_DAYS 天），过期清理后记下 expired_at
export const sandboxTables = platform.table('sandbox_tables', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  memberId: uuid('member_id').notNull().references(() => members.id, { onDelete: 'cascade' }),
  /** 沙箱 schema 里的表名（[a-z][a-z0-9_]{0,62}） */
  name: text('name').notNull(),
  rowCount: bigint('row_count', { mode: 'number' }).notNull(),
  createdAt: createdAt(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  expiredAt: timestamp('expired_at', { withTimezone: true }),
}, t => [
  uniqueIndex('sandbox_tables_member_name_uq').on(t.tenantId, t.memberId, t.name),
]);

// 沙箱表的只读分享（ADR-0036）：表的主人分享给本租户有沙箱权限的成员，被分享人在工作台能读、不能写。
// 读的时候再按被分享人当前的角色判断；表过期清理时一并删掉它的分享
export const sandboxShares = platform.table('sandbox_shares', {
  id: uuid('id').primaryKey().defaultRandom(),
  tableId: uuid('table_id').notNull().references(() => sandboxTables.id, { onDelete: 'cascade' }),
  memberId: uuid('member_id').notNull().references(() => members.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
}, t => [
  uniqueIndex('sandbox_shares_table_member_uq').on(t.tableId, t.memberId),
  index('sandbox_shares_member_idx').on(t.memberId),
]);

// AI 助手的对话（ADR-0043）：按成员保存，只有本人可见、可续写。标题与消息（成员与助手的文字、用过的工具名，不存工具输出与查询结果）
// 用租户数据密钥加密后存进 sealed，表里没有明文标题；成员被移出租户时随之删除
export const assistantConversations = platform.table('assistant_conversations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  memberId: uuid('member_id').notNull().references(() => members.id, { onDelete: 'cascade' }),
  /** encryptForTenant(tenantId, ASSISTANT_CONTEXT, { body: JSON.stringify({ title, messages }) }) */
  sealed: text('sealed').notNull(),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  index('assistant_conversations_member_updated_idx').on(t.tenantId, t.memberId, t.updatedAt),
]);

// 助手对话的只读分享（ADR-0043）：本人分享给本租户的成员，被分享人能读、不能续写也不能再分享
export const assistantConversationShares = platform.table('assistant_conversation_shares', {
  id: uuid('id').primaryKey().defaultRandom(),
  conversationId: uuid('conversation_id').notNull().references(() => assistantConversations.id, { onDelete: 'cascade' }),
  memberId: uuid('member_id').notNull().references(() => members.id, { onDelete: 'cascade' }),
  createdAt: createdAt(),
}, t => [
  uniqueIndex('assistant_conversation_shares_conversation_member_uq').on(t.conversationId, t.memberId),
  index('assistant_conversation_shares_member_idx').on(t.memberId),
]);

/** 服务库里放的一张快照：快照 ID、模板、定义版本、登记时间（ISO 字符串）与数据是否不完整 */
export interface ServingStoreSnapshot { id: string; template: string; definitionVersion: number | null; createdAt: string; incomplete: boolean }

// 服务库指针（ADR-0033）：每个租户当前生效的服务库版本与文件位置（<dataPath>_serving/v<版本>.duckdb）。
// serving.build 上传完成、任务成功后才更新这一行，API 节点按它切换版本
export const servingStores = platform.table('serving_stores', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  path: text('path').notNull(),
  snapshots: jsonb('snapshots').$type<ServingStoreSnapshot[]>().notNull(),
  builtAt: timestamp('built_at', { withTimezone: true }).notNull(),
});

// 人群导出的下载链接（ADR-0040）：每次查到导出成功都签发一个，只存令牌的 SHA-256，15 分钟内可重复下载；
// 导出文件被清理后、链接到期时由调度器删掉
export const exportLinks = platform.table('export_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  taskId: uuid('task_id').notNull().references(() => tasks.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

export const DSL_DEFINITION_KINDS = ['metric', 'tag'] as const;
export const dslKindEnum = platform.enum('dsl_kind', DSL_DEFINITION_KINDS);

// DSL 定义：租户自己写的指标或标签（ADR-0025），键在租户与种类内唯一。在新建页起草时建立，之后的保存都改同一份草稿
// space_id 是创建者当时的空间，之后保存、发布都不改；只作记录，读与引用不按空间隔离（ADR-0048）
export const dslDefinitions = platform.table('dsl_definitions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  spaceId: uuid('space_id').notNull().references(() => spaces.id, { onDelete: 'cascade' }),
  kind: dslKindEnum('kind').notNull(),
  key: text('key').notNull(),
  createdAt: createdAt(),
}, t => [uniqueIndex('dsl_definitions_tenant_kind_key_uq').on(t.tenantId, t.kind, t.key)]);

// DSL 定义的各个版本：YAML 原文。草稿与双人发布的规则同模板定义版本（ADR-0015）：每个定义同时只有一份草稿，发布后锁定；
// last_editor 是最后保存草稿的成员，发布者不能是这位成员
export const dslVersions = platform.table('dsl_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  definitionId: uuid('definition_id').notNull().references(() => dslDefinitions.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  status: templateVersionStatusEnum('status').notNull().default('draft'),
  yaml: text('yaml').notNull(),
  authors: text('authors').array().notNull(),
  lastEditor: text('last_editor').notNull(),
  publishedByEmail: text('published_by_email'),
  publishedAt: timestamp('published_at', { withTimezone: true }),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [
  uniqueIndex('dsl_versions_definition_version_uq').on(t.definitionId, t.version),
  uniqueIndex('dsl_versions_one_draft_uq').on(t.definitionId).where(sql`status = 'draft'`),
]);

// 模型服务（ADR-0035）：租户自己的 OpenAI 兼容端点、模型名与 API Key（用租户数据密钥加密，context model_provider，ADR-0009）。
// 三列都为空时用平台默认（环境变量 LLM_*）；租户配置整套生效，不与平台默认混用。
// embedding 三列（ADR-0049）自成一套，选取规则同 chat 但互不影响：租户填了 embedding_* 就整套用租户的，
// 否则用平台的 LLM_EMBEDDING_*，都没有时向量检索关闭；Key 用同一个 context 加密，存法同 chat 的 api_key。
// allow_samples 打开后才把敏感列已哈希的样本行发给模型，默认只发表结构与列统计
// fast / reasoning 档位三列（ADR-0055）：租户按档位绑的模型，只在 chat 三列整套生效时才起作用。模型名必填；
// 端点留空表示沿用本租户默认的端点与 Key（这时档位的端点与 Key 都存 null），要换端点时端点与 Key 一起填，Key 用同一个 context 加密
// 服务商参数三列（#1169）：chat_extra 是租户默认的、fast_ / reasoning_chat_extra 是档位的，JSON 对象原文（不是密钥，页面回显），
// 合并进租户自配时的 chat 请求体；档位为空时继承租户默认的那份，平台的 LLM_*CHAT_EXTRA 对租户自配不生效
// 向量存储四列（ADR-0058，#848）：vector_store 选平台库还是租户自己的外部 pgvector（默认 platform；#849 起检索真正切换）。
// 连接串整串用 context vector_store 加密（url 只在这一个输入框里换主机）、保存时先测连通失败不保存，checked_at / error 记最近一次结果；
// 切回 platform 时这三列保留，方便撤回
// 向量补算两列（#1172）：embedding_fill_error 是最近一次 fillEmbeddings 失败的原因（抹过 Key 与连接串，成功时清空），embedding_fill_at 是那次补算结束的时间；
// 最近一次失败且不到 10 分钟时 ensureEmbeddings 不再入队（退避）。没有本行（走平台 embedding）时补算 upsert 只写这两列建行
export const modelProviders = platform.table('model_providers', {
  tenantId: uuid('tenant_id').primaryKey().references(() => tenants.id, { onDelete: 'cascade' }),
  baseUrl: text('base_url'),
  model: text('model'),
  apiKey: text('api_key'),
  embeddingBaseUrl: text('embedding_base_url'),
  embeddingModel: text('embedding_model'),
  embeddingApiKey: text('embedding_api_key'),
  fastModel: text('fast_model'),
  fastBaseUrl: text('fast_base_url'),
  fastApiKey: text('fast_api_key'),
  reasoningModel: text('reasoning_model'),
  reasoningBaseUrl: text('reasoning_base_url'),
  reasoningApiKey: text('reasoning_api_key'),
  chatExtra: text('chat_extra'),
  fastChatExtra: text('fast_chat_extra'),
  reasoningChatExtra: text('reasoning_chat_extra'),
  allowSamples: boolean('allow_samples').notNull().default(false),
  // 最近一次「测试连通性」的工具调用探测（AI 助手要用，ADR-0042）：结果与当时生效的端点、模型；端点或模型变了就作废
  toolsSupported: boolean('tools_supported'),
  toolsProbedBaseUrl: text('tools_probed_base_url'),
  toolsProbedModel: text('tools_probed_model'),
  vectorStore: text('vector_store').$type<'platform' | 'pgvector'>().notNull().default('platform'),
  vectorStoreUrl: text('vector_store_url'),
  vectorStoreCheckedAt: timestamp('vector_store_checked_at', { withTimezone: true }),
  vectorStoreError: text('vector_store_error'),
  embeddingFillError: text('embedding_fill_error'),
  embeddingFillAt: timestamp('embedding_fill_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [check('model_providers_vector_store', sql`${t.vectorStore} in ('platform', 'pgvector')`)]);

// 模型调用日志（ADR-0035）：每次调用一行，成功、HTTP 失败与 Schema 校验失败都记。不存提示词与返回原文（里面可能有样本行），
// embedding 调用（ADR-0049）也不存请求文本与向量，只记条数 input_count。
// schema_valid 为空表示没拿到可解析的 JSON（请求失败、返回不是 JSON）。
// route / fallback_reason（#528 路由①）记这一档用的档位与从更高档回落的原因，为空表示没有分档（现有调用都记 null，下一张票接上）
// source（#843）记这次实际用的端点是租户的还是平台的：chat 由 resolveRoute、embedding 由 resolveEmbeddingProvider 填进 provider.source，
// logged 原样写入。可空、没有默认值：迁移前的旧行为空；未配置模型服务时不发请求也不记日志，不会出现新的空行
// attempt（#1215）记这一行是同一次调用的第几次尝试：logged 对 transient 错误重试 1 次时第 2 次记 2，旧行都算第 1 次
// turn_id / actor_email（#1253）：一次「轮次」的 ID 与发起人 email——withLlmContext 包起来的调用（助手一轮，含工具里查询向量的 embedding）
// 共用同一个 turn_id、记提问人；不在任何轮次里的调用每次自己生成一个 turn_id、actor_email 为 null（其余用途接进来是后续子票）。
// reasoning_tokens / cached_tokens（#1253）：服务商 usage 的 details 里带的思考与缓存 token（DeepSeek 的缓存命中数在顶层 prompt_cache_hit_tokens）。
// error_kind（#1253）目前只有 'timeout'（超时），其他错误与成功为 null。都可空、没有默认值：迁移前的旧行为空
export const llmCalls = platform.table('llm_calls', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  purpose: text('purpose').notNull(),
  model: text('model').notNull(),
  source: text('source').$type<'tenant' | 'platform'>(),
  route: text('route'),
  fallbackReason: text('fallback_reason'),
  inputCount: integer('input_count'),
  promptTokens: integer('prompt_tokens'),
  completionTokens: integer('completion_tokens'),
  reasoningTokens: integer('reasoning_tokens'),
  cachedTokens: integer('cached_tokens'),
  turnId: uuid('turn_id'),
  actorEmail: text('actor_email'),
  durationMs: integer('duration_ms').notNull(),
  schemaValid: boolean('schema_valid'),
  error: text('error'),
  errorKind: text('error_kind'),
  attempt: integer('attempt').notNull().default(1),
  createdAt: createdAt(),
}, t => [index('llm_calls_tenant_created_idx').on(t.tenantId, t.createdAt)]);

// 模型单价（ADR-0057）：llm_calls.model 原值 → 每百万 token 的输入 / 输出 /（可选）缓存输入单价，运营者在运营后台维护（ADR-0007）。
// 金额按查看时的当前单价折算，不保留历史版本，每次改动的前后值与删除前的值在审计里；可增改可删除
export const modelPrices = platform.table('model_prices', {
  id: uuid('id').primaryKey().defaultRandom(),
  model: text('model').notNull().unique(),
  inputPerMTok: numeric('input_per_m_tok', { precision: 12, scale: 4 }).notNull(),
  outputPerMTok: numeric('output_per_m_tok', { precision: 12, scale: 4 }).notNull(),
  // 缓存输入单价（#1255）：可空，没配（null）时缓存 token 按输入单价折算；表单维护在 #1256
  cachedInputPerMTok: numeric('cached_input_per_m_tok', { precision: 12, scale: 4 }),
  currency: text('currency').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: uuid('updated_by'),
}, t => [check('model_prices_currency', sql`${t.currency} in ('CNY', 'USD')`)]);

// 映射草稿的生成记录（ADR-0035）：新建页「用模型生成草稿」每次成功生成一行。origin 是草稿从哪来：复用已发布映射（reuse）、
// 没配置模型服务时按规则（rules）、模型（model），详情页用模型建议断言（assertions，只换了 assertions 块）；
// items 是模型给的每项（fields.<字段>、dedupe、identity、assertions.<序号>）的置信度与理由，非模型来源为 []。
// yaml 是生成的映射内容本身（与 mapping_versions.yaml 同级）；mapping_id 在保存成映射后回填，映射删除时置空
export const mappingGenerations = platform.table('mapping_generations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  sourceId: uuid('source_id').notNull().references(() => sources.id, { onDelete: 'cascade' }),
  tableName: text('table_name').notNull(),
  entity: text('entity').notNull(),
  mappingId: uuid('mapping_id').references(() => mappings.id, { onDelete: 'set null' }),
  origin: text('origin').$type<'reuse' | 'rules' | 'model' | 'assertions'>().notNull(),
  yaml: text('yaml').notNull(),
  items: jsonb('items').$type<{ path: string; confidence: number; reason: string }[]>().notNull().default([]),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
}, t => [index('mapping_generations_tenant_created_idx').on(t.tenantId, t.createdAt)]);

// 业务说明（ADR-0041、ADR-0046）：成员给目录条目写的本租户通用口径，只追加、留历史，不走双人发布。两种行：
// 字段类（实体字段与映射字段）写 entity / field / mapping_id、target_id 为空，当前说明取同一 (entity, field, mapping_id) 最新的一行，
// mapping_id 为空是实体字段的说明，非空是某个映射里这个字段的说明；实体、指标、标签的说明只写 target_id（entity:x、metric:k、tag:k），entity 与 field 为空，
// 取同一 target_id 最新的一行。空串表示已清空。based_on 是保存时依据的摘要（knowledge/basis.ts），旧行不回填（为 []）
export const businessNotes = platform.table('business_notes', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  entity: text('entity'),
  field: text('field'),
  mappingId: uuid('mapping_id').references(() => mappings.id, { onDelete: 'cascade' }),
  targetId: text('target_id'),
  note: text('note').notNull(),
  basedOn: jsonb('based_on').$type<{ id: string; hash: string }[]>().notNull().default([]),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
}, t => [
  index('business_notes_tenant_field_idx').on(t.tenantId, t.entity, t.field, t.mappingId, t.createdAt),
  index('business_notes_tenant_target_idx').on(t.tenantId, t.targetId, t.createdAt),
  // 两种行二选一：字段类有 entity 与 field、没有 target_id；实体、指标、标签只有 target_id
  check('business_notes_target_kind', sql`(${t.targetId} IS NULL) = (${t.entity} IS NOT NULL AND ${t.field} IS NOT NULL)`),
]);

// 别名（ADR-0046）：成员给目录条目加的本租户说法，只加和停用、不改名，停用的行留着（retired_at）。target_id 是目录条目标识
// （entity:x、field:e.f、metric:k、tag:k），mapping_id 非空是某个映射里这个字段的别名。based_on 是加别名时依据的摘要 [{id, hash}]：
// 指标与标签是已发布版本 YAML 的摘要，映射字段是该映射已发布计划的摘要，实体与普通字段为空（knowledge/basis.ts）。
// 同一目标（不分大小写）同时只有一个未停用的同名别名
export const knowledgeAliases = platform.table('knowledge_aliases', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  targetId: text('target_id').notNull(),
  mappingId: uuid('mapping_id').references(() => mappings.id, { onDelete: 'cascade' }),
  alias: text('alias').notNull(),
  basedOn: jsonb('based_on').$type<{ id: string; hash: string }[]>().notNull().default([]),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
  retiredByEmail: text('retired_by_email'),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
}, t => [
  uniqueIndex('knowledge_aliases_active_uq')
    .on(t.tenantId, t.targetId, sql`coalesce(${t.mappingId}, '00000000-0000-0000-0000-000000000000'::uuid)`, sql`lower(${t.alias})`)
    .where(sql`retired_at is null`),
]);

// 词的默认指向（ADR-0056）：某个词（term，目标条目的名称或有效别名，不分大小写）在本租户默认指哪个目录条目（target_id），
// 用来在歧义时不再追问。只加和停用（接受新提案就停用旧的）、不改值，停用的行留着（retired_at）。based_on 与 knowledge_aliases 同口径；
// 依据（默认条目的定义）变了时不生效，照常追问。只经知识提案接受写入（ADR-0046 入口⑥），本表没有 mapping_id：默认指向只挂目录条目
export const knowledgeTermDefaults = platform.table('knowledge_term_defaults', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  term: text('term').notNull(),
  targetId: text('target_id').notNull(),
  basedOn: jsonb('based_on').$type<{ id: string; hash: string }[]>().notNull().default([]),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
  retiredByEmail: text('retired_by_email'),
}, t => [
  uniqueIndex('knowledge_term_defaults_active_uq').on(t.tenantId, sql`lower(${t.term})`).where(sql`retired_at is null`),
]);

// 业务概念（ADR-0063）：租户自己的说法（如「高价值客户」）与它的定义，及关联的目录条目（related_ids：entity:x、field:e.f、metric:k、tag:k，
// 最多 10 个）。只加和停用、不改行：修改是停用旧行、插入同 concept_id 的新行，旧版本留在表里；目录标识以后用 concept:<concept_id>。
// 本票只做存储与服务端函数，不进目录、没有页面。based_on 与 knowledge_aliases 同口径：关联的指标与标签存已发布版本 YAML 的摘要，
// 实体与字段为空（knowledge/basis.ts），读时与 currentBases 比较判定需复核（依据不在了也算）。同租户内未停用的概念名（不分大小写）、
// concept_id 都唯一（部分唯一索引，只约束未停用的行）
export const knowledgeConcepts = platform.table('knowledge_concepts', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  conceptId: uuid('concept_id').notNull(),
  name: text('name').notNull(),
  definition: text('definition'),
  relatedIds: jsonb('related_ids').$type<string[]>().notNull().default([]),
  basedOn: jsonb('based_on').$type<{ id: string; hash: string }[]>().notNull().default([]),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
  retiredAt: timestamp('retired_at', { withTimezone: true }),
  retiredByEmail: text('retired_by_email'),
}, t => [
  uniqueIndex('knowledge_concepts_active_name_uq').on(t.tenantId, sql`lower(${t.name})`).where(sql`retired_at is null`),
  uniqueIndex('knowledge_concepts_active_concept_uq').on(t.tenantId, t.conceptId).where(sql`retired_at is null`),
]);

// 口径声明（ADR-0046）：目标与 knowledge_aliases 相同（target_id 是目录条目标识，mapping_id 非空是映射字段）。只追加不改，
// 每个 (目标, 映射, 类型) 最新的一行生效，旧行是历史。claim_type 与 value 是 app/lib/semantic-claims.ts 登记的枚举；based_on 是依据摘要
export const semanticClaims = platform.table('semantic_claims', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  targetId: text('target_id').notNull(),
  mappingId: uuid('mapping_id').references(() => mappings.id, { onDelete: 'cascade' }),
  claimType: text('claim_type').notNull(),
  value: text('value').notNull(),
  basedOn: jsonb('based_on').$type<{ id: string; hash: string }[]>().notNull().default([]),
  createdByEmail: text('created_by_email').notNull(),
  // 用语句执行时的 clock_timestamp() 而不是事务开始时的 now()：同一事务里给同一目标、同一类型存两次时，后存的才是最新
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  index('semantic_claims_target_idx').on(t.tenantId, t.targetId, t.mappingId, t.claimType, t.createdAt),
]);

// 分析主题（ADR-0046）：成员建的多对多分类，只用来检索加权和区分口径，本身不是目录条目。同租户主题名（不分大小写）唯一
export const analysisSubjects = platform.table('analysis_subjects', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
}, t => [uniqueIndex('analysis_subjects_tenant_name_uq').on(t.tenantId, sql`lower(${t.name})`)]);

// 主题归属：当前状态表，加入插一行、移出删掉，历史靠审计。target_id 是目录条目标识（entity:x、field:e.f、metric:k、tag:k），不到映射字段
export const subjectMemberships = platform.table('subject_memberships', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  subjectId: uuid('subject_id').notNull().references(() => analysisSubjects.id, { onDelete: 'cascade' }),
  targetId: text('target_id').notNull(),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
}, t => [primaryKey({ columns: [t.subjectId, t.targetId] }), index('subject_memberships_tenant_idx').on(t.tenantId)]);

/** 知识提案的种类：别名、口径声明、业务说明、主题归属、词的默认指向、业务概念（ADR-0063） */
export type ProposalKind = 'alias' | 'claim' | 'note' | 'subject' | 'term_default' | 'concept';
/** 知识提案的内容，按种类：别名 {alias}、口径声明 {type, value}、业务说明 {note}、主题归属 {subjectId}、词的默认指向 {term}、业务概念 {name, definition, relatedIds}。jsonb 里只存这些键，种类在 kind 列 */
export type ProposalContentOf = { alias: { alias: string }; claim: { type: string; value: string }; note: { note: string }; subject: { subjectId: string }; term_default: { term: string }; concept: { name: string; definition: string | null; relatedIds: string[] } };
/** 任意种类知识提案的内容 */
export type ProposalContent = ProposalContentOf[ProposalKind];
/** 知识提案的状态：待处理、已接受、已拒绝 */
export type ProposalStatus = 'proposed' | 'accepted' | 'rejected';
/** 知识提案的一条证据：元数据引用（可带版本），不放取值 */
export type ProposalEvidence = { ref: string; version?: number };

// 知识提案（ADR-0046）：系统或 AI 生成、等成员确认的别名、口径声明、业务说明、主题归属、词的默认指向（ADR-0056）、业务概念（ADR-0063），接受前不进目录、检索与起草上下文（不要读进 loadKnowledge）。
// 目标同 knowledge_aliases（target_id 是目录条目标识，mapping_id 非空是映射字段；主题归属只挂目录条目，mapping_id 一定是空）；
// 业务概念是例外：目标不是目录条目，concept-new:<小写名称> 是还没有标识的新概念、concept:<concept_id> 是修改已有概念，mapping_id 一定是空。
// evidence 只存元数据引用 [{ref, version?}]，不存取值；
// based_on 是提出时的依据摘要。fingerprint = sha256(stableJson({targetId, mappingId, kind, claim: content, basedOn}))（proposalFingerprint），
// 键名仍是改名前的 claim，指纹才不变；同租户唯一：同样的提案不重复存，拒绝过的不再提出。接受后 accepted_ref 是生成的知识行（别名、口径声明、业务说明）的 ID，主题归属是主题 ID，业务概念是 concept_id
export const knowledgeProposals = platform.table('knowledge_proposals', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  targetId: text('target_id').notNull(),
  mappingId: uuid('mapping_id').references(() => mappings.id, { onDelete: 'cascade' }),
  kind: text('kind').$type<ProposalKind>().notNull(),
  content: jsonb('content').$type<ProposalContent>().notNull(),
  evidence: jsonb('evidence').$type<ProposalEvidence[]>().notNull().default([]),
  basedOn: jsonb('based_on').$type<{ id: string; hash: string }[]>().notNull().default([]),
  fingerprint: text('fingerprint').notNull(),
  status: text('status').$type<ProposalStatus>().notNull().default('proposed'),
  generatorVersion: text('generator_version').notNull(),
  reviewedByEmail: text('reviewed_by_email'),
  reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
  rejectedReason: text('rejected_reason'),
  acceptedRef: text('accepted_ref'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().default(sql`clock_timestamp()`),
}, t => [
  uniqueIndex('knowledge_proposals_tenant_fingerprint_uq').on(t.tenantId, t.fingerprint),
  index('knowledge_proposals_tenant_target_idx').on(t.tenantId, t.targetId),
]);

// 知识来源（ADR-0046 入口③）：成员粘贴的来源原文（数据字典、指标说明或 SQL），按段落切分、带版本地保存（#525）；不调模型，
// 解析成知识提案是 #526。body 是去掉首尾空白后的原文，body_hash 是它的 sha256：同租户同标题再粘贴时按它判断正文有没有变，
// 变了（种类也会一起更新）版本 +1，没变不加版本也不记审计。段落不落库，读的时候按种类现切（paragraphsOf）；
// 证据 ref 是 source:<id>#p<段号>，版本在提案 evidence 的 version 里。服务端不做内容识别，只限长度与段数
export const knowledgeSources = platform.table('knowledge_sources', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  title: text('title').notNull(),
  kind: text('kind').$type<KnowledgeSourceKind>().notNull(),
  body: text('body').notNull(),
  bodyHash: text('body_hash').notNull(),
  version: integer('version').notNull().default(1),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, t => [uniqueIndex('knowledge_sources_tenant_title_uq').on(t.tenantId, t.title)]);

// 知识来源的版本正文（ADR-0046 入口③，#966，修订 #525 的「只存当前正文」）：每次保存的正文一版一行，只加不改——提案证据指向的
// 段落随时可以按 (来源, 版本) 回溯。knowledge_sources 行上仍是当前正文，version 与这里的最大版本一致。created_by_email 是这一版
// 的保存人（来源行上的仍是首存者）。版本表不进任何审计
export const knowledgeSourceVersions = platform.table('knowledge_source_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  sourceId: uuid('source_id').notNull().references(() => knowledgeSources.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  kind: text('kind').$type<KnowledgeSourceKind>().notNull(),
  body: text('body').notNull(),
  bodyHash: text('body_hash').notNull(),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
}, t => [uniqueIndex('knowledge_source_versions_source_version_uq').on(t.sourceId, t.version)]);

// 按主题生成提案的代次记录（ADR-0046 入口③）：每次成功生成一行。input_hash 是 subjectInput 的 inputHash（含主题名），同一个
// (租户, 主题, 输入, 生成器版本) 再点不再调模型（直接返回没有新内容）；主题名、条目或知识变了（hash 不同）会再生成。
// proposal_count 是这次新建的提案数；模型失败不记行，再点还会调模型
export const knowledgeGenerations = platform.table('knowledge_generations', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  subjectId: uuid('subject_id').notNull().references(() => analysisSubjects.id, { onDelete: 'cascade' }),
  inputHash: text('input_hash').notNull(),
  generatorVersion: text('generator_version').notNull(),
  proposalCount: integer('proposal_count').notNull(),
  createdByEmail: text('created_by_email').notNull(),
  createdAt: createdAt(),
}, t => [uniqueIndex('knowledge_generations_tenant_subject_hash_version_uq').on(t.tenantId, t.subjectId, t.inputHash, t.generatorVersion)]);

// 语义目录的版本（ADR-0041）：目录的结构或含义变了才记一版。snapshot 是去掉统计后的全部条目，diff 是与上一版按条目标识比出的差异；
// reason 是触发的审计动作（或 catalog.initial 之类）
export const catalogVersions = platform.table('catalog_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  reason: text('reason').notNull(),
  snapshot: jsonb('snapshot').$type<CatalogEntry[]>().notNull(),
  diff: jsonb('diff').$type<CatalogDiff>().notNull(),
  createdAt: createdAt(),
}, t => [uniqueIndex('catalog_versions_tenant_version_uq').on(t.tenantId, t.version)]);

// 目录的检索投影（ADR-0047）：每个目录条目在每个可见性类别（full / restricted，按角色算）下参与检索的文字与别名、主题、所属空间。
// 这是从目录派生的数据，可随时从零重建（catalog/projection.ts）；不存条目原 JSON。所有行带同一个目录版本号，max(catalog_version) 就是投影版本。
// space_id 不加外键：空间删了会让目录变化、触发刷新
export const catalogProjection = platform.table('catalog_projection', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  visibilityClass: text('visibility_class').notNull(),
  entryId: text('entry_id').notNull(),
  text: text('text').notNull(),
  textHash: text('text_hash').notNull(),
  subjects: jsonb('subjects').$type<string[]>().notNull(),
  aliases: jsonb('aliases').$type<string[]>().notNull(),
  spaceId: uuid('space_id'),
  catalogVersion: integer('catalog_version').notNull(),
}, t => [uniqueIndex('catalog_projection_tenant_class_entry_uq').on(t.tenantId, t.visibilityClass, t.entryId)]);

// 检索投影文字的向量缓存（ADR-0047、0049）：按（租户, 模型, 文本哈希）一行。embedding 是昂贵的派生计算，丢了可以重算、不参与权限判断；
// 键里含模型标识：换模型后旧模型的行命中不了，补算时删掉（catalog/embeddings.ts）。平台库不依赖 pgvector（自建 PG 不一定装），向量存 real[]；pgvector 只用在租户自带的外部向量库（ADR-0058，catalog/vector-store-pgvector.ts）。
// 缓存读写一律带 tenant_id，哈希相同也不跨租户共用
export const catalogEmbeddings = platform.table('catalog_embeddings', {
  tenantId: uuid('tenant_id').notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  modelId: text('model_id').notNull(),
  textHash: text('text_hash').notNull(),
  dimension: integer('dimension').notNull(),
  vector: real('vector').array().notNull(),
  createdAt: createdAt(),
}, t => [primaryKey({ columns: [t.tenantId, t.modelId, t.textHash] })]);
