// app/routes/analytics.definitions.new.tsx —— 新建指标或标签（有起草权限的成员）：种类放在 URL（?kind=metric|tag，默认指标），
// 填写键与 YAML，校验通过后保存为第 1 版草稿并转到定义页；键不合规或已被占用、YAML 校验不通过时留在本页，按行列列出问题（ADR-0025）。
// 指标与标签还可以用条件构建器（?mode=builder|yaml，默认构建器）：指标选实体与字段拼出表单，「检查」只编译给出四句摘要与 SQL、不保存；
// 标签选已发布的数值指标拼规则（单指标 / 多指标，all / any 一层），不加「检查」——保存时 checkTag 按行列报问题。保存仍走同一套校验与双人发布。
// 构建器模式下表单只提交键、intent 与隐藏字段 form（MetricForm / TagForm 的 JSON），字段表与指标表不信客户端：指标按 form.base
// 用 fieldsFor 重取（敏感字段已剔除，ADR-0005），标签按 tagFormOf 逐层规整（构建器没有的 readonly 清空），再 formToYaml 成 YAML——与手写 YAML 走完全一样的路（ADR-0017）。
// 构建器与 YAML 的切换带上内容（intent=to-yaml / to-builder，#797）：切换提交本页表单，服务端转换后回显到目标模式（应答的 mode 覆盖 URL 里的 ?mode=）；
// YAML 里有构建器表达不了的项（维度、只读项）时先逐项列出、确认（to-builder-confirmed）后才切，YAML 读不出来 400 不切换、编辑框保持原内容；空构建器切 YAML 给示例。
// 种类切换仍是链接（内容带不过去），有还没保存的内容时客户端先确认（app/lib/unsaved-changes.ts：快照比基线，页面上有 action 回显一律算未保存）。
// 可以写下需求后用模型生成草稿（intent=model-draft，ADR-0035，只在 YAML 模式）：生成的 YAML 填进编辑框、不保存，失败时编辑框保持原内容；
// 指标草稿在编辑框上方逐项说明（#1163），编辑框已有内容（不是空也不是示例）时先给只读草稿，
// 点「确认覆盖」（intent=applyDraft，草稿重新 checkMetric、不信客户端）才替换；标签草稿仍直接填入。
// 构建器不接模型（#1164，ADR-0035）：AI 起草只走 YAML 模式；不认识的 intent（包括已删除的 parse / applyParse）按未知操作 400
import { useEffect, useRef } from 'react';
import { data, Form, Link, redirect, useNavigation } from 'react-router';
import type { Route } from './+types/analytics.definitions.new';
import { DraftAmbiguity } from '~/components/draft-ambiguity';
import { requirePermission } from '~/.server/access';
import type { DraftAmbiguity as DraftAmbiguityInfo } from '~/.server/catalog/draft-search';
import type { MissingTerm } from '~/.server/catalog/missing-concepts';
import { publishedCustomEntities } from '~/.server/custom-entities';
import { createDefinition, type DraftExplanation, DslError, dslContext, modelDraftForDefinition } from '~/.server/dsl-definitions';
import { errorTextFor, formatServer } from '~/.server/i18n';
import { getLocale } from '~/.server/locale';
import { DSL_KINDS, isDslKind, type DslKind } from '~/.server/pipeline/dsl';
import { checkMetric, compileMetric, type DslIssue, fieldsFor } from '~/.server/pipeline/dsl/metric-spec';
import { metricOf } from '~/.server/pipeline/dsl/tag-spec';
import { getDb } from '~/.server/db/client';
import { todayUtc } from '~/.server/templates';
import { CANONICAL_ENTITIES, entityOf, type FieldType } from '~/lib/canonical-model';
import { cmp } from '~/lib/compare';
import { formToYaml as tagFormToYaml, yamlToForm as tagYamlToForm, type TagForm } from '~/lib/tag-form';
import { formToYaml, summarize, yamlToForm, type Cond, type FormField, type MetricForm, type RatioForm } from '~/lib/metric-form';
import { hasUnsavedChanges, snapshotOf } from '~/lib/unsaved-changes';
import { makeT, msg, msgText, useT } from '~/lib/i18n';
import enClient from '~/i18n/en.client.json';
import { TAG_CONDITIONS, type TagCondition } from '~/lib/tag-vocab';
import { navFor } from '~/.server/nav';
import { AppShell } from '~/components/app-shell';
import { MappingEditor, MappingErrors } from '~/components/mapping-editor';
import { formOfEcho, MetricBuilder, type BuilderEntity } from '~/components/metric-builder';
import { CircleAlert } from 'lucide-react';
import { formOfTagEcho, TagBuilder, type TagMetricOption } from '~/components/tag-builder';
import { MetricParsePanel } from '~/components/metric-parse-panel';
import { PageHeader } from '~/components/page-header';
import { PillTabs } from '~/components/pill-tabs';
import { Button } from '~/components/ui/button';
import { Field, FieldDescription, FieldGroup, FieldLabel } from '~/components/ui/field';
import { Input } from '~/components/ui/input';

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: `新建${loaderData?.label ?? '定义'} · CRM 数据分析平台` }];
}

/** 各种定义在新建页上的键示例、YAML 示例、需求示例与生成时发给模型的内容；名称取注册表 */
const EXAMPLES: Record<DslKind, { placeholder: string; example: string; request: string; sends: string }> = {
  metric: {
    placeholder: '如 revenue_30d',
    request: '如：近 30 天每个城市已支付订单的金额合计',
    sends: '本租户实体的非敏感字段、关系',
    example: `base: order
measure: { agg: sum, field: amount }
filter:
  - { field: status, op: in, value: [paid, completed] }
window: { field: created_at, days: 30 }
dimensions:
  - name: city
    path: order.customer_id -> customer.city
`,
  },
  tag: {
    placeholder: '如 value_tier',
    request: '如：近 30 天消费满 1000 的是高价值客户，满 100 的是中等，其余为普通',
    sends: '本租户已发布、没有维度的数值型指标的键、说明与度量',
    example: `# 引用一个已发布、没有维度的指标；规则按顺序取第一条命中的，都没命中取 default
metric: revenue_30d
rules:
  - value: high
    when: { gte: 1000 }
  - value: mid
    when: { gte: 100, lt: 1000 }
default: low
`,
  },
};

function kindOf(value: string | null): DslKind {
  const kind = value ?? 'metric';
  if (!isDslKind(kind)) throw data(`没有 ${kind} 这种定义`, { status: 404 });
  return kind;
}

/** 字段表补中文名（标准模型里有 label；自定义实体的字段没有，就用字段名），loader 的下拉与 action 的摘要是同一份 */
function labelledFields(base: string, fields: readonly { name: string; type: FieldType; enum?: readonly string[] }[]): FormField[] {
  const canonical = entityOf(base)?.fields;
  return fields.map(f => ({ ...f, label: canonical?.find(c => c.name === f.name)?.label ?? f.name }));
}

/** 字符串或 undefined：客户端传来的其他类型一律当没填 */
function strOf(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/** 条件行：只留 field、op 都是非空字符串，且 value 是 undefined、字符串或字符串数组的行；op 是否合法交给 checkMetric */
function condsOf(v: unknown): Cond[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((c): Cond[] => {
    if (!c || typeof c !== 'object') return [];
    const { field, op, value } = c as Record<string, unknown>;
    if (strOf(field) === undefined || strOf(op) === undefined) return [];
    const okValue = value === undefined || typeof value === 'string' || (Array.isArray(value) && value.every(x => typeof x === 'string'));
    if (!okValue) return [];
    return [{ field: field as string, op: op as Cond['op'], ...(value !== undefined ? { value: value as string | string[] } : {}) }];
  });
}

/** 分子 / 分母：不是对象当 undefined；agg 必须是字符串（是否合法交给 checkMetric），field 取字符串，filter 不是数组当空 */
function ratioOf(v: unknown): RatioForm | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.agg !== 'string') return undefined;
  return { agg: r.agg as RatioForm['agg'], field: strOf(r.field), filter: condsOf(r.filter) };
}

/** 「切到构建器会丢掉这些项」里的一项：key 是名字（维度）或位置（readonly 项），reason 说明为什么丢 */
interface DroppedItem { key: string; reason: string }

/** 构建器隐藏字段里选没选基础实体（没选时 builderFormOf 会按「读不出来」抛）：切 YAML 的方向给示例而不是报错 */
function builderHasBase(text: string): boolean {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return false; }
  const v = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  return strOf(v.base) !== undefined;
}

/**
 * 构建器隐藏字段 form（MetricForm 的 JSON）→ 表单状态：只收构建器有的控件（dimensions、readonly 一律为空），
 * 不信客户端：每一层都按类型规整，读不出来的条件行丢掉；没有 base、ratio 缺分子或分母按业务错误 400。字段、运算是否可用不在这里判断，交给 checkMetric
 */
function builderFormOf(text: string): MetricForm {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { /* 按没有 base 处理 */ }
  const v = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const base = strOf(v.base);
  if (base === undefined) throw new DslError('构建器的内容读不出来，请刷新页面重试');
  const agg = (typeof v.agg === 'string' ? v.agg : 'count') as MetricForm['agg'];
  const parts = agg === 'ratio' ? { numerator: ratioOf(v.numerator), denominator: ratioOf(v.denominator) } : undefined;
  // ratio 缺分子或分母：formToYaml 会默认补成 count，等于替客户端猜了一半，按读不出来处理
  if (parts && (parts.numerator === undefined || parts.denominator === undefined)) throw new DslError('构建器的内容读不出来：比例要有分子和分母，请刷新页面重试');
  const w = v.window && typeof v.window === 'object' ? (v.window as Record<string, unknown>) : undefined;
  return {
    base,
    agg,
    field: strOf(v.field),
    by: strOf(v.by),
    ...parts,
    filter: condsOf(v.filter),
    window: w && strOf(w.field) !== undefined && typeof w.days === 'number' ? { field: w.field as string, days: w.days } : undefined,
    dimensions: [],
    readonly: [],
  };
}

/**
 * 标签构建器隐藏字段 form（TagForm 的 JSON）→ 表单状态：只收构建器有的控件（readonly 一律清空——构建器没有这种控件，也不回传客户端的只读项），
 * 不信客户端：每一层都按类型规整，读不出来的规则、条件行丢掉，空表单交给 checkTag 按行列报问题（不在这里替客户端猜）
 */
function tagFormOf(text: string): TagForm {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new DslError('构建器的内容读不出来，请刷新页面重试'); }
  const v = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const cmpOf = (c: unknown) => (Array.isArray(c) ? c.flatMap((x): { op: TagCondition; value: number }[] => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) return [];
    const { op, value } = x as Record<string, unknown>;
    // 比较运算是否合法交给 checkTag；这里只收构建器能产生的形状（词表内的 op + 有限数字）
    return typeof op === 'string' && (TAG_CONDITIONS as readonly string[]).includes(op) && typeof value === 'number' && Number.isFinite(value)
      ? [{ op: op as TagCondition, value }]
      : [];
  }) : []);
  const rules = (Array.isArray(v.rules) ? v.rules : []).flatMap((r): TagForm['rules'] => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return [];
    const { value, combinator, items } = r as Record<string, unknown>;
    if (typeof value !== 'string' && typeof value !== 'number') return [];
    const read = (Array.isArray(items) ? items : []).flatMap((it): TagForm['rules'][number]['items'] => {
      if (!it || typeof it !== 'object' || Array.isArray(it)) return [];
      const { metric, cmp } = it as Record<string, unknown>;
      const c = cmpOf(cmp);
      return typeof metric === 'string' && c.length ? [{ metric, cmp: c }] : [];
    });
    return read.length ? [{ value, combinator: combinator === 'any' ? 'any' : 'all', items: read }] : [];
  });
  const missing = (v.missing && typeof v.missing === 'object' && !Array.isArray(v.missing) ? v.missing : {}) as Record<string, unknown>;
  const scalar = (x: unknown): string | number | '' => {
    if (typeof x === 'number' && Number.isFinite(x)) return x;
    return typeof x === 'string' ? x : '';
  };
  return {
    single: v.single !== false,
    ...(typeof v.metric === 'string' && v.metric ? { metric: v.metric } : {}),
    rules,
    missing: Object.fromEntries(Object.entries(missing).flatMap(([key, x]): [string, number | null][] =>
      x === null || typeof x === 'number' && Number.isFinite(x) ? [[key, x]] : [])),
    default: scalar(v.default),
    ...(typeof v.description === 'string' ? { description: v.description } : {}),
    readonly: [],
  };
}

/** 指标构建器可选的基础实体：标准实体与已发布的自定义实体，字段取 fieldsFor（undefined 不列出）；不做 consumerHop 过滤，不能做基础实体的交给检查报错 */
function builderEntities(
  published: Iterable<{ name: string }>,
  registered: ReadonlyMap<string, { label: string }>,
  ctx: Awaited<ReturnType<typeof dslContext>>,
): BuilderEntity[] {
  // 自定义实体的中文名取已发布的登记（dslContext 里的是校验用的子集，没有 label）
  const named = [...CANONICAL_ENTITIES.map(e => ({ name: e.name, label: e.label })), ...[...published].map(e => ({ name: e.name, label: registered.get(e.name)?.label ?? e.name }))];
  return named.flatMap(({ name, label }) => {
    const fields = fieldsFor(name, ctx);
    return fields ? [{ name, label: label || name, fields: labelledFields(name, fields) }] : [];
  });
}

export async function loader({ request }: Route.LoaderArgs) {
  const member = await requirePermission(request, 'definitions:draft');
  const url = new URL(request.url);
  const kind = kindOf(url.searchParams.get('kind'));
  // 指标与标签的编辑模式都放在 URL（&mode=builder|yaml，默认构建器）
  const mode = url.searchParams.get('mode') === 'yaml' ? 'yaml' : 'builder';
  let entities: BuilderEntity[] | undefined;
  if (kind === 'metric') {
    const ctx = await dslContext(getDb(), member.tenant.id);
    entities = builderEntities(ctx.published.values(), await publishedCustomEntities(getDb(), member.tenant.id), ctx);
  }
  // 标签构建器可选的指标：本租户已发布、没有维度、取值为数字的（metricOf），显示名用指标说明
  let tagMetrics: TagMetricOption[] | undefined;
  if (kind === 'tag') {
    const ctx = await dslContext(getDb(), member.tenant.id);
    tagMetrics = [...ctx.metrics.keys()].sort(cmp).flatMap(key => {
      const metric = metricOf(key, ctx);
      return typeof metric === 'string' ? [] : [{ key, label: metric.description ?? key }];
    });
  }
  return {
    email: member.email, nav: navFor(member), kind, label: DSL_KINDS[kind].label,
    kinds: (Object.keys(DSL_KINDS) as DslKind[]).map(k => ({ key: k, label: DSL_KINDS[k].label })),
    mode, entities, tagMetrics,
  };
}

/** action 认得的 intent；不带 intent 按保存 */
const KNOWN_INTENTS = new Set(['save', 'check', 'model-draft', 'applyDraft', 'to-yaml', 'to-builder', 'to-builder-confirmed']);

export async function action({ request }: Route.ActionArgs) {
  const member = await requirePermission(request, 'definitions:draft');
  const form = await request.formData();
  const kind = kindOf(form.get('kind') as string | null);
  const key = String(form.get('key') ?? '').trim();
  const yamlInput = String(form.get('yaml') ?? '');
  const requirement = String(form.get('request') ?? '');
  const intent = form.get('intent');
  /** 构建器模式：隐藏字段 form 是 MetricForm（指标）或 TagForm（标签）的 JSON（YAML 模式不提交它） */
  const builder = (kind === 'metric' || kind === 'tag') && form.has('form') ? String(form.get('form')) : undefined;
  /** 回显给构建器的是服务端规整过的表单（builderFormOf 逐层规整、丢掉读不出来的条件行），不原样回传客户端的内容，读不出来才不回显；
   *  词表外的聚合也回显——构建器下拉多渲染一个「不支持，请改选」的选项，与生成的 YAML 一致，不替客户端猜成别的聚合 */
  const echo = kind !== 'metric' || builder === undefined ? undefined : (() => { try { return JSON.stringify(builderFormOf(builder)); } catch { return undefined; } })();
  /** 标签构建器的回显同样是服务端规整过的表单（tagFormOf 只在 JSON 读不出时不回显） */
  const tagEcho = kind !== 'tag' || builder === undefined ? undefined : (() => { try { return JSON.stringify(tagFormOf(builder)); } catch { return undefined; } })();
  /** 各分支共有的回显；echoId 每次提交都变——回显字符串相同时（只多了一条空条件行被丢掉）也换 key 重挂载构建器，控件跟着回显走；dropped 只在 to-builder 的应答里有，这里占位让组件能统一读 */
  // 编辑模式默认跟页面当前显示的走：隐藏字段 mode（切换是本页表单的 POST、不改 URL，URL 会停在旧模式上），没带时按 URL（与 loader 同一套读法）；
  // 不按「有没有提交 form 字段」猜；只有模式切换的分支在应答里覆盖（to-yaml / to-builder-confirmed）
  const urlMode = new URL(request.url).searchParams.get('mode') === 'yaml' ? 'yaml' as const : 'builder' as const;
  const modeInput = form.get('mode');
  const currentMode = modeInput === 'yaml' || modeInput === 'builder' ? modeInput : urlMode;
  const keep = {
    key, request: requirement, generated: false, form: echo, tagForm: tagEcho, echoId: crypto.randomUUID(),
    dropped: undefined as DroppedItem[] | undefined,
    /** model-draft 检索判出的歧义（#827、#853）：先点选后生成（#1636），词与候选列成单选；其余分支占位让组件统一读 */
    ambiguity: undefined as DraftAmbiguityInfo | undefined,
    /** model-draft 检索判出的缺必备口径（#1673，ADR-0063）：缺定义的词先补一句，停下时全部列出（已补的也在，回显用）；其余分支占位 */
    missing: undefined as MissingTerm[] | undefined,
    /** model-draft 这次提交的补充内容（词 → 内容，#1673）：只回显在补充框里，不进审计、不写库；其余分支占位 */
    supplies: undefined as Record<string, string> | undefined,
    /** model-draft 的选择过期（#1636，伪造或漏选由服务端核对出来）：提示重新选择；其余分支占位 */
    stale: false as boolean,
    /** 指标 model-draft 的逐项说明与待确认的草稿（编辑框已有内容时才有 draft，#1163）；其余分支占位 */
    explanation: null as DraftExplanation | null,
    draft: null as string | null,
    /** 指标与标签的编辑模式；其他种类没有模式 */
    mode: (kind === 'metric' || kind === 'tag') ? currentMode : undefined,
  };
  let yaml = yamlInput;
  /** 指标 YAML 不过 checkMetric（「检查」与确认覆盖草稿共用）：按行列 400，编辑框回显调用时的 yaml */
  const invalidMetric = (issues: DslIssue[]) => data({ error: `指标定义有 ${issues.length} 个问题`, issues, yaml, summary: null, sql: null, ...keep }, { status: 400 });
  // 界面语言：指标摘要 / 差异 / 切构建器时丢弃项的原因与读不出来的报错按它出文字（英文界面查客户端词典，与页面展示同一份，ADR-0060）
  const locale = await getLocale(request);
  const t = makeT(locale, locale === 'en' ? enClient : null);
  // 白名单：不认识的 intent（包括已删除的构建器一句话解析 parse / applyParse，#1164）按未知操作 400，不能落到下面的保存；不带 intent 按保存
  if (intent !== null && !KNOWN_INTENTS.has(String(intent))) {
    return data({ error: formatServer(locale, msg('未知操作')), issues: [] as DslIssue[], yaml, summary: null, sql: null, ...keep }, { status: 400 });
  }
  try {
    // 模式切换（YAML ↔ 构建器）：提交本页表单，服务端把内容转换后带到目标模式（#797）。字段表只在服务端取（ADR-0005），不信客户端
    if ((kind === 'metric' || kind === 'tag') && intent === 'to-yaml') {
      let out = EXAMPLES[kind].example;
      if (kind === 'metric' && builder !== undefined && builderHasBase(builder)) {
        const formState = builderFormOf(builder); // 选了实体但 ratio 缺分子 / 分母：按读不出来 400，留在构建器
        const ctx = await dslContext(getDb(), member.tenant.id);
        const fields = fieldsFor(formState.base, ctx);
        if (fields === undefined) throw new DslError(`${formState.base} 不能用作基础实体`);
        out = formToYaml(formState, labelledFields(formState.base, fields));
      }
      if (kind === 'tag' && builder !== undefined) out = tagFormToYaml(tagFormOf(builder));
      return { ...keep, mode: 'yaml', yaml: out, error: null, issues: [], summary: null, sql: null };
    }
    if (kind === 'metric' && (intent === 'to-builder' || intent === 'to-builder-confirmed')) {
      // 先看整份 YAML 读不读得出来：读不出来 400 留在 YAML、编辑框保持原内容；读得出来再按 base 取字段表转表单
      const first = yamlToForm(yaml, []);
      const unreadable = first.readonly.find(r => r.key === '$yaml');
      if (unreadable) throw new DslError(msgText(t, unreadable.reason));
      const ctx = await dslContext(getDb(), member.tenant.id);
      const fields = fieldsFor(first.base, ctx);
      const parsed = yamlToForm(yaml, fields ? labelledFields(first.base, fields) : []);
      // 构建器没有维度控件、也表达不了只读项：切过去会丢掉的逐项列出（多跳维度的名字在 readonly 项的 raw.name 里），没确认先不切
      const dropped: DroppedItem[] = [
        ...parsed.dimensions.map(d => ({ key: d.name, reason: t('维度，构建器没有维度控件') })),
        ...parsed.readonly.map(r => {
          const raw = /^dimensions\.\d+$/.test(r.key) && r.raw && typeof r.raw === 'object' && !Array.isArray(r.raw) ? (r.raw as { name?: unknown }).name : undefined;
          return { key: typeof raw === 'string' ? raw : r.key, reason: msgText(t, r.reason) };
        }),
      ];
      if (dropped.length > 0 && intent === 'to-builder') {
        return { ...keep, mode: 'yaml', yaml, dropped, error: null, issues: [], summary: null, sql: null };
      }
      return { ...keep, mode: 'builder', form: JSON.stringify(builderFormOf(JSON.stringify(parsed))), yaml: undefined, error: null, issues: [], summary: null, sql: null };
    }
    if (kind === 'tag' && (intent === 'to-builder' || intent === 'to-builder-confirmed')) {
      const parsed = tagYamlToForm(yaml);
      const unreadable = parsed.readonly.find(r => r.key === '$yaml');
      if (unreadable) throw new DslError(unreadable.reason);
      const dropped: DroppedItem[] = parsed.readonly.map(r => ({ key: r.key, reason: r.reason }));
      if (dropped.length > 0 && intent === 'to-builder') {
        return { ...keep, mode: 'yaml', yaml, dropped, error: null, issues: [], summary: null, sql: null };
      }
      return { ...keep, mode: 'builder', tagForm: JSON.stringify(tagFormOf(JSON.stringify(parsed))), yaml: undefined, error: null, issues: [], summary: null, sql: null };
    }
    if (intent === 'model-draft') {
      // 歧义候选的点选（#1636，照工作台 #1627）：收集 choice:<词> 字段（词可能含空格或标点，按前缀截出，不用 split）传给起草核对。
      // 每组 radio 前有组件渲染的同名隐藏空值：一个都没选时提交的是空串，服务端按「标识不在候选里」核对为过期；选了时每个词取最后一个
      const picked = new Map<string, string>();
      for (const [k, v] of form.entries()) if (k.startsWith('choice:')) picked.set(k.slice('choice:'.length), String(v));
      const chosen = [...picked].map(([term, entryId]) => ({ term, entryId }));
      // 缺定义的补充（#1673，照工作台 #1672）：照 choice: 的写法收 supply:<词> 字段（每个词取最后提交的一个），空串（还没补）去掉
      const supplyText = new Map<string, string>();
      for (const [k, v] of form.entries()) if (k.startsWith('supply:')) supplyText.set(k.slice('supply:'.length), String(v).trim());
      const supplies = [...supplyText].filter(([, text]) => text).map(([term, text]) => ({ term, text }));
      const generated = await modelDraftForDefinition(member, kind, requirement, chosen, supplies);
      // 一词多义先停下（#1636）或缺必备口径（#1673）：不调模型，需求原文与编辑框内容原样带回（choice: / supply: 字段同在定义表单里，
      // save / check 等其他 intent 会忽略）；这次提交的补充内容（词 → 内容）一起带回，补充框回显已填的内容（只回显在页面上，不进审计、不写库）。
      // 成功分支的 ambiguity 是 null，只有待选分支是 undefined，所以按有没有 yaml 分流（#1673 前按 generated.ambiguity 分）；
      // 选择伪造或过期（服务端核对没过）时 400：候选重新列出、提示重新选择，不带草稿也不带说明
      if (!('yaml' in generated)) {
        const waiting = { error: null, issues: [] as DslIssue[], yaml: yamlInput, summary: null, sql: null, ...keep, ambiguity: generated.ambiguity, missing: generated.missing, supplies: Object.fromEntries(supplies.map(s => [s.term, s.text])), stale: !!generated.stale };
        return generated.stale ? data(waiting, { status: 400 }) : waiting;
      }
      // 指标：编辑框为空或还是示例时直接填入；已有内容时 yaml 回显原内容（echoId 变了编辑框会重挂载），草稿等成员确认覆盖
      const blank = yamlInput.trim() === '' || yamlInput.trim() === EXAMPLES.metric.example.trim();
      if (kind === 'metric' && !blank) {
        return { error: null, issues: [], yaml: yamlInput, summary: null, sql: null, ...keep, explanation: generated.explanation, draft: generated.yaml };
      }
      return { error: null, issues: [], yaml: generated.yaml, summary: null, sql: null, ...keep, generated: true, explanation: generated.explanation };
    }
    if (kind === 'metric' && intent === 'applyDraft') {
      // 确认覆盖：隐藏草稿是客户端回传的，重新 checkMetric，不合法按行列 400、编辑框保持原内容；不回传说明（只显示「已用模型生成草稿」）
      const draft = String(form.get('draft') ?? '');
      const result = checkMetric(draft, await dslContext(getDb(), member.tenant.id));
      if (!result.ok) return invalidMetric(result.issues);
      return { error: null, issues: [], yaml: draft, summary: null, sql: null, ...keep, generated: true };
    }
    if (kind === 'metric' && (intent === 'check' || builder !== undefined)) {
      const ctx = await dslContext(getDb(), member.tenant.id);
      const formState = builder !== undefined ? builderFormOf(builder) : yamlToForm(yaml, []);
      const fields = fieldsFor(formState.base, ctx);
      if (builder !== undefined && fields === undefined) throw new DslError(`${formState.base} 不能用作基础实体`);
      const labelled = fields ? labelledFields(formState.base, fields) : [];
      if (builder !== undefined) yaml = formToYaml(formState, labelled);
      if (intent === 'check') {
        const result = checkMetric(yaml, ctx);
        if (!result.ok) return invalidMetric(result.issues);
        // 只编译、不碰数据湖；摘要给四句（ratio）或三句
        return { error: null, issues: [], yaml, summary: summarize(t, formState, labelled), sql: compileMetric(result.spec, ctx, todayUtc()), ...keep };
      }
    }
    // 标签的构建器提交：规整成表单后生成 YAML，落到下面同一套校验与保存（标签没有「检查」：不合法由 createDefinition 按行列 400）
    if (kind === 'tag' && builder !== undefined) yaml = tagFormToYaml(tagFormOf(builder));
    await createDefinition(member, kind, key, yaml);
  } catch (e) {
    if (e instanceof DslError) return data({ error: await errorTextFor(request, e), issues: e.issues ?? [], yaml, summary: null, sql: null, ...keep }, { status: e.status });
    throw e;
  }
  throw redirect(`/analytics/definitions/${kind}/${key}`);
}

export default function NewDefinition({ loaderData, actionData }: Route.ComponentProps) {
  const { email, nav, kind, label, kinds, entities, tagMetrics } = loaderData;
  const { placeholder, example, request, sends } = EXAMPLES[kind];
  const submitting = useNavigation().state === 'submitting';
  const t = useT();
  // 指标与标签都在构建器与 YAML 间切换：切换提交本页表单（intent=to-*），服务端把内容带到目标模式，应答的 mode 覆盖 URL 里的 ?mode=
  const mode = actionData?.mode ?? loaderData.mode;
  const builder = (kind === 'metric' || kind === 'tag') && mode !== 'yaml';
  // 一词多义先停下（#1636）或缺必备口径（#1673）时待选的歧义词与待补的词，起草区下方一起列出（一次列全、一次提交）
  const ambiguity = actionData?.ambiguity;
  const missing = actionData?.missing;
  // 停下块的用法提示按缺什么说：两个都缺说全，只缺一个各说各的
  let holdHint = t('选好每个词的口径后再点「用模型生成草稿」');
  if (missing) holdHint = ambiguity ? t('选好每个词的口径、补上缺的定义后再点「用模型生成草稿」') : t('补上缺的定义后再点「用模型生成草稿」');
  // 有没有还没保存的内容：挂载 / 每次回显后存一份快照作基线（构建器的增删行按钮不触发 change 事件，靠比较隐藏字段 form 的值记脏，不靠 onChange）
  const formRef = useRef<HTMLFormElement>(null);
  const baselineRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (formRef.current !== null) baselineRef.current = snapshotOf(new FormData(formRef.current));
  }, [kind, mode, actionData]);
  return (
    <AppShell email={email} nav={nav}>
      <PageHeader
        title={`新建${label}`}
        description={<><Link to="/analytics" className="hover:underline">← 分析</Link>　保存后成为第 1 版草稿，由另一位有发布权限的成员发布</>}
      />

      {/* 种类切换仍是链接（内容带不过去）：有还没保存的内容时先确认，取消就留在本页 */}
      <div
        onClickCapture={e => {
          const tab = (e.target as HTMLElement).closest('a[data-tab]');
          if (tab === null || tab.getAttribute('data-tab') === kind || formRef.current === null) return;
          const unsaved = hasUnsavedChanges({ echoed: actionData !== undefined, baseline: baselineRef.current, current: snapshotOf(new FormData(formRef.current)) });
          if (unsaved && !confirm('切换种类会丢掉还没保存的内容，确定离开？')) { e.preventDefault(); e.stopPropagation(); }
        }}
      >
        <PillTabs
          current={kind}
          tabs={kinds.map(k => ({ ...k, href: `/analytics/definitions/new?kind=${k.key}` }))}
        />
      </div>
      {(kind === 'metric' || kind === 'tag') && <ModeTabs mode={builder ? 'builder' : 'yaml'} submitting={submitting} />}

      {actionData?.error && <MappingErrors error={actionData.error} issues={actionData.issues} />}
      {/* YAML → 构建器时有构建器表达不了的项：先列出（仍在 YAML 模式），点「仍然切换」才切过去 */}
      {actionData?.dropped !== undefined && actionData.dropped.length > 0 && (
        <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900" data-switch-dropped>
          <p className="font-medium">切到构建器会丢掉这些项（构建器没有它们的控件）：</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {actionData.dropped.map((d, i) => <li key={`${d.key}-${i}`}>{`${d.key}：${d.reason}`}</li>)}
          </ul>
          <div className="mt-2">
            <Button type="submit" form="definition-form" name="intent" value="to-builder-confirmed" variant="outline" formNoValidate disabled={submitting}>仍然切换</Button>
          </div>
        </div>
      )}

      <div className="rounded-2xl border bg-white p-6 shadow-sm">
        <Form method="post" id="definition-form" ref={formRef}>
          <input type="hidden" name="kind" value={kind} />
          {/* 当前显示的编辑模式随表单提交：切换是 POST、不改 URL，应答的 mode 以它为默认、被切换分支覆盖 */}
          {(kind === 'metric' || kind === 'tag') && <input type="hidden" name="mode" value={mode} />}
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="key">键</FieldLabel>
              <Input id="key" name="key" required defaultValue={actionData?.key ?? ''} placeholder={placeholder} className="max-w-sm font-mono" />
              <FieldDescription>小写字母开头，只用小写字母、数字与下划线；建好后不能改。</FieldDescription>
            </Field>
            {builder ? (
              <>
                {/* 构建器的 useState 只在挂载时初始化：key 用每次提交新生成的 echoId，回显字符串相同（只多了一条空条件行被丢掉）也重挂载，控件跟着回显走 */}
                {kind === 'metric'
                  ? <MetricBuilder key={actionData?.echoId ?? 'blank'} entities={entities ?? []} defaultForm={formOfEcho(actionData?.form)} />
                  : <TagBuilder key={actionData?.echoId ?? 'empty'} metrics={tagMetrics ?? []} defaultForm={formOfTagEcho(actionData?.tagForm)} />}
              </>
            ) : (
              <>
                <Field>
                  <FieldLabel htmlFor="request">需求</FieldLabel>
                  <textarea
                    id="request" name="request" rows={3} defaultValue={actionData?.request ?? ''}
                    placeholder={request}
                    className="w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
                  />
                  <FieldDescription>用自然语言写下要算什么，点「用模型生成草稿」：会把需求与{sends}发给模型服务，{t('生成的定义填进编辑框，不会保存；编辑框已有内容时先给出草稿，确认后才覆盖。')}</FieldDescription>
                  <div>
                    <Button type="submit" name="intent" value="model-draft" variant="outline" formNoValidate disabled={submitting}>用模型生成草稿</Button>
                  </div>
                </Field>
                {actionData?.generated && <p className="text-sm text-muted-foreground" data-generated>已用模型生成草稿，请核对后填写键并保存。</p>}
                {actionData?.stale && <p className="flex items-center gap-1 text-sm text-red-600" data-stale><CircleAlert className="size-4" />{t('所选口径已失效或不在候选里，请重新选择')}</p>}
                {(ambiguity || missing) && (
                  <DraftAmbiguity ambiguity={ambiguity} missing={missing} supplies={actionData?.supplies} canDraft select hint={holdHint} />
                )}
                {kind === 'metric' && actionData?.explanation && <MetricParsePanel parse={actionData.explanation} />}
                {kind === 'metric' && actionData?.draft && (
                  <div className="space-y-2 rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900" data-draft-confirm>
                    <p className="font-medium">{t('编辑框里已有内容，生成的草稿还没有填入；点「确认覆盖」会替换编辑框现有内容。')}</p>
                    {/* 确认覆盖时原样提交（服务端重新 checkMetric，不信客户端） */}
                    <MappingEditor key={actionData.echoId} name="draft" readOnly defaultValue={actionData.draft} />
                    <div>
                      <Button type="submit" name="intent" value="applyDraft" variant="outline" formNoValidate disabled={submitting}>{t('确认覆盖')}</Button>
                    </div>
                  </div>
                )}
                <Field>
                  <FieldLabel>定义（YAML）</FieldLabel>
                  <MappingEditor key={actionData?.echoId ?? `example-${kind}`} defaultValue={actionData?.yaml ?? example} />
                </Field>
              </>
            )}
            <div className="flex gap-2">
              {kind === 'metric' && <Button type="submit" name="intent" value="check" variant="outline" formNoValidate disabled={submitting}>检查</Button>}
              <Button type="submit" name="intent" value="save" disabled={submitting}>{submitting ? '正在校验…' : '校验并保存草稿'}</Button>
            </div>
            {actionData?.summary && (
              <Field>
                <FieldLabel>摘要（确认这就是要算的口径）</FieldLabel>
                <ul data-summary className="list-disc space-y-0.5 pl-5 text-sm text-slate-600">
                  {actionData.summary.map((s, i) => <li key={i}>{s}</li>)}
                </ul>
              </Field>
            )}
            {builder && actionData?.yaml && (
              <Field>
                <FieldLabel>生成的 YAML</FieldLabel>
                <pre data-generated-yaml className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-sm whitespace-pre-wrap">{actionData.yaml}</pre>
                <FieldDescription>构建器按这份 YAML 校验与保存，问题里的行列号也指向它（ADR-0017：YAML 仍是唯一格式）。</FieldDescription>
              </Field>
            )}
            {actionData?.sql && (
              <Field>
                <FieldLabel>编译出的 SQL（只编译，不跑数据湖）</FieldLabel>
                <pre data-compiled-sql className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-sm whitespace-pre-wrap">{actionData.sql}</pre>
              </Field>
            )}
          </FieldGroup>
        </Form>
      </div>
    </AppShell>
  );
}

/** 构建器 / YAML 的模式切换：提交本页表单（intent=to-builder / to-yaml），服务端把内容转换后回显到目标模式（应答的 mode 覆盖 URL）；当前模式那项不提交 */
function ModeTabs({ mode, submitting }: { mode: 'builder' | 'yaml'; submitting: boolean }) {
  const tabs = [{ key: 'builder', label: '构建器' }, { key: 'yaml', label: 'YAML' }] as const;
  return (
    <nav className="flex gap-1 self-start rounded-full bg-slate-200/60 p-1">
      {tabs.map(t => t.key === mode ? (
        <button key={t.key} type="button" data-tab={t.key} aria-current="page" className="cursor-default rounded-full bg-white px-4 py-1.5 text-sm font-medium text-slate-900 shadow-sm">{t.label}</button>
      ) : (
        <button
          key={t.key} type="submit" form="definition-form" name="intent" value={`to-${t.key}`} formNoValidate disabled={submitting}
          data-tab={t.key} className="cursor-pointer rounded-full px-4 py-1.5 text-sm text-slate-600 hover:text-slate-900"
        >{t.label}</button>
      ))}
    </nav>
  );
}
