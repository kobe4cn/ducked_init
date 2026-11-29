// app/routes/mapping.tsx —— 单个映射：各版本（已发布的锁定、草稿可改）、编辑与丢弃草稿（数据工程师、管理员）、发布草稿（需最后保存它的人以外的
// 另一位有发布权限的成员，最后保存的人看到不能发布的原因，租户里只有自己有发布权限时提示先邀请成员；编辑框旁对照源表的列统计与实体的标准字段（自定义实体对照它已发布登记的字段）；
// 可按规则或用模型重新生成草稿、或用模型建议自定义断言（只换 assertions 块；模型生成时编辑框上方按置信度从低到高列出每项与理由）、或把源表新增的列加为扩展字段填进编辑框，不保存；新列也可标记为忽略，不再提醒），以及这个映射每次合并到标准层的结果；实体是还没有已发布登记的自定义实体时顶部提示待补登、链接到实体页；有已发布版本时可以立即合并这一个映射。
// 保存草稿时检查有提示（notices，如 customer_source 写的就是本数据源）不跳转，留在编辑页列出提示。
// 页面分编辑、版本、合并记录三个标签页（?tab=edit|versions|merges，默认编辑），编辑页显示 ?version=N 选中的版本（默认最新）；
// 合并记录里落入兜底的取值可一键加进值对照（?tab=edit&field=<字段>&add=<取值>…：表单定位到该字段，取值作为待对应的行）；
// 编辑页可空跑正在查看的版本：在原始层样本上转换，编辑框下方展示样例行（敏感字段是哈希）与基础断言，不写标准层；
// 查看草稿时在编辑框上方展示它与最新已发布版本的差异（列级与去重键、取最新字段、身份打通匹配字段），供审阅者决定是否发布；
// 有发布权限的成员可提议停用、由另一位确认停用（提议人看到等待原因），停用后可恢复，提议与确认前列出受影响的已发布指标与标签（只是提示，ADR-0031）
import { AlertTriangle, ArrowRight, Ban, Boxes, CheckCircle2, FileDiff, FlaskConical, Lock, PencilLine, Play, RotateCcw } from 'lucide-react';
import { data, Form, Link, redirect, type ShouldRevalidateFunctionArgs, useNavigation } from 'react-router';
import type { Route } from './+types/mapping';
import { can, requirePermission } from '~/.server/access';
import { customEntityPages, customEntityRegistrations } from '~/.server/custom-entities';
import { getDb } from '~/.server/db/client';
import { errorTextFor, formatServer } from '~/.server/i18n';
import { getLocale } from '~/.server/locale';
import { latestIdentitySummary, mergeMapping } from '~/.server/merges';
import {
  confirmDisable, disableImpact, discardDraft, draftForMapping, dryRunMapping, GenerationMismatchError, getMapping, ignoreColumn, MappingError, modelAssertionsForMapping, modelDraftForMapping, publishMapping, referenceTables,
  type ModelDraftResult, requestDisable, restoreMapping, saveMappingDraft, validateMappingDraft, yamlWithColumns,
} from '~/.server/mappings';
import { navFor } from '~/.server/nav';
import { HOT_VALUE_THRESHOLD } from '~/.server/pipeline/identity-engine';
import { PublishError, publishReason } from '~/.server/publishing';
import { fallbackText } from '~/lib/fallback';
import { functionList } from '~/lib/mapping-expr';
import { isEnumField } from '~/lib/mapping-form';
import type { ColumnChange, ColumnField, PlanDiff } from '~/lib/mapping-diff';
import type { AssertionResult } from '~/.server/pipeline/assertions';
import type { CustomCheck } from '~/.server/pipeline/custom-assertions';
import type { DryRunResult } from '~/.server/pipeline/dry-run-engine';
import type { FallbackStat, GroupStat } from '~/.server/pipeline/merge-engine';
import { TASK_STATUS_LABELS } from '~/.server/tasks';
import { entityLabel, entityOf, isCustomEntity } from '~/lib/canonical-model';
import { builtinName, CANONICAL_NAMES } from '~/lib/builtin-names';
import { formatDateTime, formatNumber } from '~/lib/format';
import { makeT, msg, useLocale, useT, type Locale, type T } from '~/lib/i18n';
import { AppShell } from '~/components/app-shell';
import { DraftConfidence } from '~/components/draft-confidence';
import { DraftActions, VersionStatus } from '~/components/draft-version';
import { KindIcon } from '~/components/kind-icon';
import { MappingEditor, MappingErrors, MappingNotices } from '~/components/mapping-editor';
import { MappingEditorWithReference } from '~/components/mapping-reference';
import { PageHeader } from '~/components/page-header';
import { PillTabs } from '~/components/pill-tabs';
import { StatTile } from '~/components/stat-tile';
import { StatusText } from '~/components/status-text';
import { Alert, AlertDescription, AlertTitle } from '~/components/ui/alert';
import { Button } from '~/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '~/components/ui/table';

export function meta({ loaderData, matches }: Route.MetaArgs) {
  // RR8 的 MetaMatch 把 loader 数据放在 loaderData 字段（没有 data）；root 出错时为空，回退中文
  const root = matches[0]?.loaderData;
  const t = makeT(root?.locale ?? 'zh-CN', root?.messages ?? null);
  const m = loaderData?.mapping;
  // 标准实体名经 builtinName 翻；租户登记的自定义实体名是租户数据，不翻
  return [{ title: `${m ? `${m.customEntity ? m.entityLabel : builtinName(t, m.entityLabel, CANONICAL_NAMES)} ← ${m.table}` : t('映射')} · ${t('CRM 数据分析平台')}` }];
}

type Tab = 'edit' | 'versions' | 'merges';
const TABS: Tab[] = ['edit', 'versions', 'merges'];
const tabOf = (request: Request): Tab => {
  const tab = new URL(request.url).searchParams.get('tab');
  return TABS.find(t => t === tab) ?? 'edit';
};

const focusOf = (url: URL) => {
  const field = url.searchParams.get('field');
  return field ? { field, add: url.searchParams.getAll('add') } : null;
};

/** 只留映射实体那一条登记，不把整个租户的登记都下发到页面 */
const registrationOf = <T,>(all: Record<string, T>, entity: string): Record<string, T> => (entity in all ? { [entity]: all[entity] } : {});

export async function loader({ request, params }: Route.LoaderArgs) {
  const member = await requirePermission(request, 'sources:read');
  try {
    const m = await getMapping(member, params.mappingId);
    const canWrite = can(member.role, 'sources:write');
    const url = new URL(request.url);
    const customPage = (await customEntityPages(member, [m.entity]))[m.entity];
    const live = m.versions.some(v => v.status === 'published');
    return {
      email: member.email,
      nav: navFor(member),
      tab: tabOf(request),
      /** 编辑页显示的版本（?version=N，没有这一版时为 null，显示最新的一版） */
      version: Number(url.searchParams.get('version')) || null,
      /** 表单定位到的字段与要加进它值对照表的源值（?field=&add=） */
      focus: focusOf(url),
      canWrite,
      functions: functionList(),
      mapping: {
        id: m.id,
        source: m.source,
        table: m.tableName,
        entity: m.entity,
        entityLabel: customPage?.label ?? entityLabel(m.entity),
        /** 实体是已发布登记的自定义实体：entityLabel 是租户起的名字（用户数据），展示时不翻 */
        customEntity: !!customPage,
        /** 实体卡片的去处：自定义实体是它的实体页（推断不出登记时是实体列表），标准实体是标准模型页 */
        entityPage: customPage?.href ?? '/model',
        /** 编辑草稿时对照的源表（还没采集、不在同步范围时为 null；不能编辑时不给） */
        reference: canWrite ? ((await referenceTables(member, m.source.id)).find(t => t.name === m.tableName && !!t.view === !!m.sourceViewId) ?? null) : null,
        /** 映射的实体是已发布登记的自定义实体时，编辑草稿对照的登记（只给这一条；不能编辑时不给） */
        registered: canWrite ? registrationOf(await customEntityRegistrations(member), m.entity) : {},
        /** 实体是还没有已发布登记的自定义实体时，去补登的实体页（推断不出登记时是实体列表）；否则为 null */
        pendingEntity: customPage?.pending ? customPage.href : null,
      },
      versions: m.versions.map(v => ({
        ...v,
        publishedAt: v.publishedAt?.toISOString() ?? null,
        updatedAt: v.updatedAt.toISOString(),
        /** 当前成员发布不了这一版草稿的原因（没有发布权限、最后保存的是自己、租户里没有别人能发布）；可以发布或不是草稿时为 null */
        publishBlocker: publishReason(member, v, m.publishers),
      })),
      /** 草稿与当前生效已发布版内容相同时那一版的版本号（发布会被拒）；没有草稿或不相同时为 null */
      sameAs: m.sameAs,
      /** 草稿相对最新已发布版本 against 的差异；没有草稿时为 null */
      draftDiff: m.draftDiff,
      /** 源表列差异：最近一次采集里映射没用到的新列（带类型与常见取值）与源端已删除的列；没有时为 null */
      drift: m.drift,
      /** 草稿改了主键的键空间（from → to，未声明为 null）且有要一起改的同源引用映射时才有（只是提示，不阻止发布）；否则为 null */
      keySpaceChange: m.keySpaceChange && m.keySpaceFollowers.length ? { ...m.keySpaceChange, followers: m.keySpaceFollowers } : null,
      /** 停用（ADR-0031）：没有已发布版本时为 null */
      disable: live ? {
        /** 当前成员有发布权限，能提议、确认停用与恢复 */
        canPublish: can(member.role, 'publish'),
        disabledAt: m.disabledAt?.toISOString() ?? null,
        disabledBy: m.disabledByEmail,
        requestedBy: m.disableRequestedByEmail,
        /** 当前成员提议了停用、需由另一位确认（提示等待原因）；可以确认或没人提议时为 false */
        awaitingConfirm: m.disableRequestedByEmail === member.email,
        /** 停用后会受影响的已发布指标与引用它们的已发布标签（只是提示，不拦停用）；已停用或没有发布权限时为空 */
        impact: m.disabledAt || !can(member.role, 'publish') ? { metrics: [], tags: [] } : await disableImpact(getDb(), member.tenant.id, m.id),
      } : null,
      merge: {
        status: m.merge.status,
        statusLabel: m.merge.status === 'none' ? '未合并' : TASK_STATUS_LABELS[m.merge.status],
        history: m.merge.history,
        /** customer 映射的合并记录页：最近一次成功打通里连了 HOT_VALUE_THRESHOLD 条以上源记录的匹配值个数（详情在数据质量页）；其他实体与其他标签页为 0 */
        hotCount: m.entity === 'customer' && tabOf(request) === 'merges' ? (await latestIdentitySummary(member.tenant.id))?.hot.length ?? 0 : 0,
        hotThreshold: HOT_VALUE_THRESHOLD,
      },
    };
  } catch (e) {
    if (e instanceof MappingError) throw data(null, { status: e.status });
    throw e;
  }
}

/** 模型生成的草稿填进编辑框：带生成记录（保存时比对）与生成依据面板的内容 */
const generatedDraft = (draft: ModelDraftResult) => ({
  error: null, issues: [], yaml: draft.yaml, draftId: crypto.randomUUID(), dryRun: null, generationId: draft.generationId,
  generated: { origin: draft.origin, items: draft.items, reusedFrom: draft.reusedFrom ?? null, notice: draft.notice ?? null },
});

/** 只校验的提交不改数据，不重跑 loader */
export function shouldRevalidate({ formData, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  return formData?.get('intent') === 'validate' ? false : defaultShouldRevalidate;
}

export async function action({ request, params }: Route.ActionArgs) {
  const form = await request.formData();
  const field = (name: string) => String(form.get(name) ?? '');
  try {
    switch (field('intent')) {
      case 'draft':
        // 只生成、填进编辑框，不保存；draftId 让编辑框换成新内容
        return { error: null, issues: [], yaml: await draftForMapping(await requirePermission(request, 'sources:write'), params.mappingId), draftId: crypto.randomUUID(), dryRun: null };
      case 'model-draft':
        // 复用 > 模型 > 规则，同样只填进编辑框、不保存；编辑框上方列出每项的置信度与理由
        return generatedDraft(await modelDraftForMapping(await requirePermission(request, 'sources:write'), params.mappingId, request.signal));
      case 'model-assertions':
        // 只让模型换掉 assertions 块，同样只填进编辑框、不保存
        return generatedDraft(await modelAssertionsForMapping(await requirePermission(request, 'sources:write'), params.mappingId, request.signal));
      case 'add-columns': {
        // 源表新增的列加为扩展字段，同样只填进编辑框，不保存
        const yaml = await yamlWithColumns(await requirePermission(request, 'sources:write'), params.mappingId, form.getAll('column').map(String));
        return { error: null, issues: [], yaml, draftId: crypto.randomUUID(), dryRun: null };
      }
      case 'ignore-column':
        // 有意不映射这一列：不再提醒
        await ignoreColumn(await requirePermission(request, 'sources:write'), params.mappingId, field('column'));
        break;
      case 'dryrun': {
        // 只转换样本、展示结果，不保存，也不写标准层
        const version = Number(field('version'));
        return { error: null, issues: [], yaml: null, draftId: null, dryRun: { version, ...await dryRunMapping(await requirePermission(request, 'sources:write'), params.mappingId, version) } };
      }
      case 'validate':
        // 只校验、不保存：与保存同一套检查，问题列表与保存被拒时相同
        return { ...await validateMappingDraft(await requirePermission(request, 'sources:write'), params.mappingId, field('yaml')), yaml: null, draftId: null, dryRun: null };
      case 'save': {
        // 检查有提示时不跳转，留在编辑页列出提示（草稿已保存）
        // 从生成草稿开始改的，保存时比对生成稿记下改动（ADR-0035）
        const { notices } = await saveMappingDraft(await requirePermission(request, 'sources:write'), params.mappingId, field('yaml'), { generationId: field('generationId') || undefined });
        if (notices.length) return { error: null, issues: [], yaml: null, draftId: null, dryRun: null, notices };
        break;
      }
      case 'publish':
        await publishMapping(await requirePermission(request, 'publish'), params.mappingId, Number(field('version')));
        break;
      case 'request-disable':
        await requestDisable(await requirePermission(request, 'publish'), params.mappingId);
        break;
      case 'confirm-disable':
        await confirmDisable(await requirePermission(request, 'publish'), params.mappingId);
        break;
      case 'restore':
        await restoreMapping(await requirePermission(request, 'publish'), params.mappingId);
        break;
      case 'merge':
        await mergeMapping(await requirePermission(request, 'sources:write'), params.mappingId);
        break;
      case 'discard': {
        // 从没发布过的映射整个删除，回到映射列表
        const { kept } = await discardDraft(await requirePermission(request, 'sources:write'), params.mappingId);
        if (!kept) throw redirect('/mappings');
        break;
      }
      default:
        return data({ error: formatServer(await getLocale(request), msg('未知操作')), issues: [], yaml: null, draftId: null, dryRun: null }, { status: 400 });
    }
  } catch (e) {
    // 保存、发布、丢弃经 publishing.ts（ADR-0051）：流程错误（双人 403、草稿过期、没有草稿）也是 PublishError；issues 只有映射校验错误（MappingError）带
    if (e instanceof PublishError) {
      // 没保存时仍带着生成记录，改好再保存照样比对；生成记录本身不符时不再带
      const generationId = e instanceof GenerationMismatchError ? null : field('generationId') || null;
      return data({ error: await errorTextFor(request, e), issues: e instanceof MappingError ? e.issues : [], yaml: field('yaml') || null, draftId: null, dryRun: null, generationId }, { status: e.status });
    }
    throw e;
  }
  // 回到提交时所在的标签页
  const tab = tabOf(request);
  throw redirect(`/mappings/${params.mappingId}${tab === 'edit' ? '' : `?tab=${tab}`}`);
}

const time = (locale: Locale, iso: string | null) => (iso ? formatDateTime(locale, iso) : '—');
const duration = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

type LoaderData = Route.ComponentProps['loaderData'];
type MergeEntry = LoaderData['merge']['history'][number];

/** 字段在实体上的名称（标准字段名经 builtinName 显示英文），扩展字段没有名称时用字段名 */
const fieldLabel = (t: T, entity: string, field: string) => builtinName(t, entityOf(entity)?.fields.find(x => x.name === field)?.label ?? field, CANONICAL_NAMES);

/** 一列落入兜底的情况，字段用实体上的名称（见 fallbackText；句子本身归 #1057） */
const columnFallbackText = (t: T, entity: string, f: FallbackStat, what?: string) => fallbackText(fieldLabel(t, entity, f.column), f, what);

/** 合并组的重叠与不一致（ADR-0032）：「合并组：重叠 N 行，不一致 字段 n 行（如 样本主键）…」 */
const groupStatText = (t: T, locale: Locale, entity: string, { overlap, conflicts }: GroupStat) => {
  const conflict = (c: GroupStat['conflicts'][number]) => (c.samples.length
    ? t('{field} {count} 行（如 {samples}）', { field: fieldLabel(t, entity, c.field), count: formatNumber(locale, c.count), samples: c.samples.join(t('、')) })
    : t('{field} {count} 行', { field: fieldLabel(t, entity, c.field), count: formatNumber(locale, c.count) }));
  return conflicts.length
    ? t('合并组：重叠 {overlap} 行，不一致 {conflicts}', { overlap: formatNumber(locale, overlap), conflicts: conflicts.map(conflict).join(t('，')) })
    : t('合并组：重叠 {overlap} 行', { overlap: formatNumber(locale, overlap) });
};

/** 把落入兜底的取值加进值对照：打开编辑标签页的表单，定位到该字段（只用于标准枚举字段） */
const addToDictionaryHref = (base: string, f: FallbackStat) =>
  `${base}?${new URLSearchParams([['tab', 'edit'], ['field', f.column], ...f.values.map(v => ['add', v.value])])}`;

function MergeRow({ e, base, canWrite }: { e: MergeEntry; base: string; canWrite: boolean }) {
  const t = useT();
  const locale = useLocale();
  if ('error' in e || 'skipped' in e) {
    return (
      <TableRow data-merge-error={'error' in e ? true : undefined}>
        <TableCell>{`v${e.version}`}</TableCell>
        <TableCell colSpan={3} className={`whitespace-normal ${'error' in e ? 'text-destructive' : 'text-muted-foreground'}`}>
          {'error' in e ? t('失败：{error}', { error: e.error }) : t('跳过：{reason}', { reason: e.skipped })}
        </TableCell>
        <TableCell>{time(locale, e.startedAt)}</TableCell>
      </TableRow>
    );
  }
  return (
    <TableRow data-merge-mode={e.mode}>
      <TableCell>{`v${e.version}`}</TableCell>
      <TableCell>{e.mode === 'rebuild' ? t('重建（批次 1–{to}）', { to: e.batchTo }) : e.batchTo === e.batchFrom ? t('增量（无新批次）') : t('增量（批次 {from}–{to}）', { from: e.batchFrom + 1, to: e.batchTo })}</TableCell>
      <TableCell className="whitespace-normal">
        {t('{rows} 行（新增 {inserted}，更新 {updated}，删除 {deleted}）', { rows: formatNumber(locale, e.rows), inserted: e.inserted, updated: e.updated, deleted: e.deleted })}
        {e.filtered !== undefined && <span data-merge-filtered={e.filtered}>{t('，过滤 {n} 行', { n: formatNumber(locale, e.filtered) })}</span>}
        {e.fallback?.map(f => (
          <div key={f.column} className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-merge-fallback={f.column}>
            {columnFallbackText(t, e.entity, f)}
            {canWrite && isEnumField(entityOf(e.entity)?.fields.find(x => x.name === f.column)) && (
              <Button asChild size="xs" variant="outline"><Link to={addToDictionaryHref(base, f)} data-add-to-dictionary={f.column}>{t('加进值对照')}</Link></Button>
            )}
          </div>
        ))}
        {e.group && (
          <div className="text-sm text-muted-foreground" data-merge-overlap={e.group.overlap}>
            {groupStatText(t, locale, e.entity, e.group)}
          </div>
        )}
        {/* 合并成功时不通过的只会是 warn：error 级不通过时这个映射合并失败（merge-engine failOnCustomErrors） */}
        {e.assertions?.filter(r => r.failed > 0).map(r => {
          const [, field, check] = r.name.split(':');
          return (
            <div key={r.name} className="flex items-center gap-1 text-sm text-amber-600" data-merge-assertion={r.name}>
              <AlertTriangle className="size-4 shrink-0" />
              {t('自定义：{field} {check}（警告级）：{n} 行不合格', { field: fieldLabel(t, e.entity, field), check: customCheckLabel(t, check), n: formatNumber(locale, r.failed) })}
            </div>
          );
        })}
      </TableCell>
      <TableCell>{duration(e.durationMs)}</TableCell>
      <TableCell>{time(locale, e.startedAt)}</TableCell>
    </TableRow>
  );
}

/** 一条断言：通过时绿色对勾，否则按严重程度标红（合并会失败）或标黄（合并照常，值得留意） */
function Assertion({ name, ok, severe, children }: { name: string; ok: boolean; severe?: boolean; children: React.ReactNode }) {
  const tone = ok ? 'text-emerald-600' : severe ? 'text-red-600' : 'text-amber-600';
  return (
    <li className={`flex items-start gap-2 text-sm ${tone}`} data-assertion={name} data-ok={ok}>
      {ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" /> : <AlertTriangle className="mt-0.5 size-4 shrink-0" />}
      <span className="whitespace-normal">{children}</span>
    </li>
  );
}

/** 自定义断言检查的名称：中文与 pipeline/custom-assertions 的标签一致，这里写成字面量 t('…') 才能与词典对账 */
const customCheckLabel = (t: T, check: string) => {
  const labels: Record<CustomCheck, string> = { not_null: t('非空'), unique: t('唯一'), range: t('取值范围'), in: t('取值在列表内') };
  return Object.hasOwn(labels, check) ? labels[check as CustomCheck] : check;
};

/** 自定义断言的结果：名称是 custom:<字段>:<检查>，只显示级别与不合格行数，不显示取值 */
function CustomAssertionItem({ result, label }: { result: AssertionResult; label: (name: string) => string }) {
  const t = useT();
  const [, field, check] = result.name.split(':');
  const title = t('自定义：{field} {check}（{level}）', { field: label(field), check: customCheckLabel(t, check), level: result.level === 'error' ? t('错误级') : t('警告级') });
  return (
    <Assertion name={result.name} ok={!result.failed} severe={result.level === 'error'}>
      {result.failed ? t('{title}：样本里有 {n} 行不合格', { title, n: result.failed }) : t('{title}：样本里都合格', { title })}
    </Assertion>
  );
}

/** event 映射的样例里有没有登录事件：设备归属只认这些 event_type 取值（ADR-0019），样例只是一部分记录，不阻止发布 */
function LoginAssertion({ login }: { login: NonNullable<DryRunResult['assertions']['login']> }) {
  const t = useT();
  const values = login.values.join(t('、'));
  let message: string;
  if (!login.mapped) message = t('没有映射 event_type，设备归属会为空');
  else if (login.rows) message = t('样例里有 {n} 行登录事件（event_type 为 {values}）', { n: login.rows, values });
  else message = t('样例里没有登录事件（event_type 为 {values}）：设备归属只认这些取值，源表的登录写法不同时在映射里配置 login_events', { values });
  return <Assertion name="login-events" ok={login.rows > 0}>{message}</Assertion>;
}

/** 空跑结果：基础断言、自定义断言与转换后的样例行（敏感字段是加盐哈希，空值显示为 —） */
function DryRunPanel({ entity, result }: { entity: string; result: DryRunResult & { version: number } }) {
  const t = useT();
  const { assertions: a, columns, rows, sampled } = result;
  const label = (name: string) => builtinName(t, entityOf(entity)?.fields.find(f => f.name === name)?.label ?? name, CANONICAL_NAMES);
  const keys = a.key.map(label).join(t('、'));
  return (
    <section className="mt-6 space-y-4 border-t pt-6" data-dryrun={result.version}>
      <div>
        <h2 className="font-semibold">{t('空跑 v{version}', { version: result.version })}</h2>
        <p className="max-w-2xl text-sm text-slate-500">{t('取原始层里最新的 {sampled} 条记录（最多 {limit} 条）转换，没有写进标准层。', { sampled, limit: result.limit })}</p>
      </div>
      <ul className="space-y-1.5">
        <Assertion name="key-nulls" ok={!a.keyNulls} severe>{a.keyNulls ? t('去重键（{keys}）有 {n} 行为空，合并会失败', { keys, n: a.keyNulls }) : t('去重键（{keys}）都不为空', { keys })}</Assertion>
        <Assertion name="key-unique" ok={!a.keyDuplicates}>{a.keyDuplicates ? t('{n} 个去重键出现在不止一行，合并时只取最新的一行', { n: a.keyDuplicates }) : t('去重键在样本里都唯一')}</Assertion>
        {Object.entries(a.requiredNulls).filter(([name]) => !a.key.includes(name)).map(([name, nulls]) => (
          <Assertion key={name} name={`required-${name}`} ok={!nulls}>{nulls ? t('必填字段{field}有 {n} 行为空', { field: label(name), n: nulls }) : t('必填字段{field}都不为空', { field: label(name) })}</Assertion>
        ))}
        {a.unknownValues.map(u => (
          <Assertion key={u.column} name={`unknown-${u.column}`} ok={false} severe={!u.fallback}>
            {u.fallback ? columnFallbackText(t, entity, u) : t('{text}，没写兜底值，合并会失败', { text: columnFallbackText(t, entity, u, '不在值字典里') })}
          </Assertion>
        ))}
        {a.custom.map(r => <CustomAssertionItem key={r.name} result={r} label={label} />)}
        {a.login && <LoginAssertion login={a.login} />}
      </ul>
      <div className="overflow-x-auto rounded-2xl border bg-white">
        <Table>
          <TableHeader>
            <TableRow>
              {columns.map(c => (
                <TableHead key={c.name} data-dryrun-column={c.name}>
                  <span className="block font-mono">{c.name}</span>
                  <span className="block text-xs font-normal text-slate-400">{c.sensitive ? t('哈希 · 空 {nulls}/{sampled}', { nulls: c.nulls, sampled }) : t('空 {nulls}/{sampled}', { nulls: c.nulls, sampled })}</span>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r, i) => (
              <TableRow key={i} data-dryrun-row>
                {columns.map(c => (
                  <TableCell key={c.name} className={`max-w-[16rem] truncate ${c.sensitive ? 'font-mono text-xs' : ''}`} title={r[c.name] == null ? undefined : String(r[c.name])}>
                    {r[c.name] == null ? <span className="text-slate-400">—</span> : String(r[c.name])}
                  </TableCell>
                ))}
              </TableRow>
            ))}
            {!rows.length && (
              <TableRow>
                <TableCell colSpan={columns.length} className="text-center text-slate-500">{t('源表在原始层里没有记录')}</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </div>
    </section>
  );
}

/** 把新列加为扩展字段：填进编辑框，不保存 */
function AddColumns({ columns, submitting, children, ...attrs }: { columns: string[]; submitting: boolean; children: React.ReactNode; [data: `data-${string}`]: string }) {
  const t = useT();
  return (
    <Form method="post" className="inline">
      <input type="hidden" name="intent" value="add-columns" />
      {columns.map(c => <input key={c} type="hidden" name="column" value={c} />)}
      <Button type="submit" size="xs" variant="outline" disabled={submitting} title={t("名字 x_'<列名>'，类型按列推断，像敏感信息的标成敏感；填进编辑框，不会保存")} {...attrs}>{children}</Button>
    </Form>
  );
}

function IgnoreColumn({ column, submitting }: { column: string; submitting: boolean }) {
  const t = useT();
  return (
    <Form method="post" className="inline" onSubmit={e => { if (!confirm(t('忽略新列 {column}？之后不再提醒，不能取消。', { column }))) e.preventDefault(); }}>
      <input type="hidden" name="intent" value="ignore-column" />
      <input type="hidden" name="column" value={column} />
      <Button type="submit" size="xs" variant="destructive" disabled={submitting} title={t('有意不映射这一列，不再提醒；不能取消')} data-ignore-column={column}>{t('忽略')}</Button>
    </Form>
  );
}

/**
 * 源表列差异：最新已发布版本发布后源表新增、已发布版本与草稿都没用到的列，以及已发布版本引用、源端已删除的列。
 * canAdd 时新列可加为扩展字段（全部或逐列），或逐列标记为忽略
 */
function SourceDrift({ drift, canAdd, submitting }: { drift: NonNullable<LoaderData['drift']>; canAdd: boolean; submitting: boolean }) {
  const t = useT();
  const names = drift.newColumns.map(c => c.name);
  return (
    <section className="mb-4 space-y-3 rounded-xl border bg-slate-50 p-4" data-source-drift>
      {drift.newColumns.length > 0 && (
        <div>
          <StatusText tone="pending" className="font-semibold" data-drift-new={names.join(',')}>
            {t('源表新增 {n, plural, other {# 列}}，映射还没用到', { n: drift.newColumns.length })}
          </StatusText>
          <p className="mt-1 text-sm text-slate-500">{t('发布后源表新采集到的列。在草稿里用上这一列并保存，或标记为忽略后，提醒消失。')}</p>
          {canAdd && (
            <div className="mt-2">
              <AddColumns columns={names} submitting={submitting} data-add-columns={names.join(',')}>
                {t('全部加为扩展字段')}
              </AddColumns>
            </div>
          )}
          <ul className="mt-2 space-y-1 text-sm">
            {drift.newColumns.map(c => (
              <li key={c.name} data-drift-column={c.name}>
                <span className="font-mono">{c.name}</span> <span className="font-mono text-slate-400">{c.type}</span>
                {c.top?.length ? <span className="text-slate-500">{t(' · 常见取值：{values}', { values: c.top.map(v => v.value).join(t('、')) })}</span> : null}
                {canAdd && (
                  <span className="ml-2">
                    <AddColumns columns={[c.name]} submitting={submitting} data-add-column={c.name}>{t('加为扩展字段')}</AddColumns>
                    <IgnoreColumn column={c.name} submitting={submitting} />
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {drift.missing.length > 0 && (
        <div>
          <StatusText tone="bad" className="font-semibold" data-drift-missing={drift.missing.join(',')}>
            {t('源端已删除 {n, plural, other {# 列}}：{columns}', { n: drift.missing.length, columns: drift.missing.join(t('、')) })}
          </StatusText>
          <p className="mt-1 text-sm text-slate-500">{t('已发布版本引用了这些列，合并时这一列为空值；若是去重键，合并会失败。')}</p>
        </div>
      )}
    </section>
  );
}

/** 差异里列配置各项的名称：写成字面量 t('…') 才能与词典对账 */
const columnFieldLabel = (t: T, f: ColumnField) =>
  ({ type: t('类型'), expr: t('表达式'), dictionary: t('值字典'), otherwise: t('兜底'), sensitive: t('敏感标记'), keySpace: t('键空间'), customerSource: t('跨源引用的数据源') } satisfies Record<ColumnField, string>)[f];

/** 改动列的差异明细：值字典逐条取值的增删改（每列最多 10 条，超出只计条数）、兜底与表达式的前后值。
 *  字典值是映射配置不是用户数据，照常显示；这些取值不进审计（见 mappings.ts 的 recordGenerationEdit） */
function ColumnDiffDetails({ column, dictionary, otherwise, expr }: { column: string } & Pick<ColumnChange, 'dictionary' | 'otherwise' | 'expr'>) {
  const t = useT();
  const value = (v: string) => (v === '' ? t('（空）') : v);
  const otherwiseValue = (v: string | null | undefined) => (v === undefined ? t('未设兜底') : v === null ? t('空值') : v);
  const entries = [
    ...(dictionary?.removed.map(([k, v]) => [k, 'removed', t('删除 {from} → {to}', { from: value(k), to: value(v) })] as const) ?? []),
    ...(dictionary?.added.map(([k, v]) => [k, 'added', t('新增 {from} → {to}', { from: value(k), to: value(v) })] as const) ?? []),
    ...(dictionary?.changed.map(({ key, from, to }) => [key, 'changed', t('改动 {key}：{from} → {to}', { key: value(key), from: value(from), to: value(to) })] as const) ?? []),
  ];
  return (
    <ul className="mt-1 ml-4 list-disc space-y-0.5 text-slate-500">
      {entries.slice(0, 10).map(([key, kind, text]) => <li key={`${kind}-${key}`} data-diff-detail={`${column}:${kind}:${key}`}>{text}</li>)}
      {entries.length > 10 && <li>{t('等 {n} 项', { n: entries.length - 10 })}</li>}
      {otherwise && <li data-diff-detail={`${column}:otherwise`}>{t('兜底：{from} → {to}', { from: otherwiseValue(otherwise.from), to: otherwiseValue(otherwise.to) })}</li>}
      {expr && <li data-diff-detail={`${column}:expr`}>{t('表达式：{from} → {to}', { from: expr.from, to: expr.to })}</li>}
    </ul>
  );
}

/** 草稿与最新已发布版本的差异：首个版本、没有差异，或逐项列出列与去重 / 身份打通 / 键空间配置的变化 */
function DraftDiff({ entity, version, diff }: { entity: string; version: number; diff: PlanDiff & { against: number | null } }) {
  const t = useT();
  const label = (name: string) => {
    const l = entityOf(entity)?.fields.find(f => f.name === name)?.label;
    return <>{l && `${builtinName(t, l, CANONICAL_NAMES)} `}<span className="font-mono">{name}</span></>;
  };
  const fieldList = (list: string[] | null, none = '—') => (list?.length ? list.map((n, i) => <span key={n}>{i > 0 && t('、')}{label(n)}</span>) : none);
  const latestText = (name: string | null) => (name ? label(name) : t('最近同步到的一行'));
  const codeText = (text: string | null) => <span className="font-mono">{text ?? '—'}</span>;
  return (
    <section className="mb-4 rounded-xl border bg-slate-50 p-4" data-draft-diff={version}>
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <FileDiff className="size-4 text-amber-600" />
        {diff.first ? t('v{version} 是首个版本', { version }) : t('v{version} 与已发布 v{against} 的差异', { version, against: diff.against })}
      </h2>
      {diff.first ? (
        <p className="mt-1 text-sm text-slate-500">{t('还没有已发布的版本，发布后这一版的全部列与去重规则生效。')}</p>
      ) : diff.empty ? (
        <p className="mt-1 text-sm text-slate-500" data-diff-item="none">{t('合并计划与已发布版本相同（只改了注释或写法）。')}</p>
      ) : (
        <ul className="mt-2 space-y-1 text-sm">
          {diff.added.map(n => <li key={`added-${n}`} data-diff-item={`added-${n}`}>{t('新增列')} {label(n)}</li>)}
          {diff.removed.map(n => <li key={`removed-${n}`} data-diff-item={`removed-${n}`}>{t('删除列')} {label(n)}</li>)}
          {diff.changed.map(c => (
            <li key={`changed-${c.name}`} data-diff-item={`changed-${c.name}`}>
              {label(c.name)}{t(' 改了{fields}', { fields: c.fields.map(f => columnFieldLabel(t, f)).join(t('、')) })}
              {(c.dictionary || c.otherwise || c.expr) && <ColumnDiffDetails column={c.name} dictionary={c.dictionary} otherwise={c.otherwise} expr={c.expr} />}
            </li>
          ))}
          {diff.key && <li data-diff-item="key">{t('去重键：')}{fieldList(diff.key.from)} → {fieldList(diff.key.to)}</li>}
          {diff.latest && <li data-diff-item="latest">{t('取最新字段：')}{latestText(diff.latest.from)} → {latestText(diff.latest.to)}</li>}
          {diff.identity && <li data-diff-item="identity">{t('身份打通匹配字段：')}{fieldList(diff.identity.from, t('平台默认'))} → {fieldList(diff.identity.to, t('平台默认'))}</li>}
          {diff.keySpace && <li data-diff-item="key-space">{t('键空间：')}{codeText(diff.keySpace.from)} → {codeText(diff.keySpace.to)}</li>}
          {diff.survivorship && <li data-diff-item="survivorship">{t('属性取舍名次：')}{diff.survivorship.from ?? '—'} → {diff.survivorship.to ?? '—'}</li>}
          {diff.where && <li data-diff-item="where">{t('行过滤：')}{codeText(diff.where.from)} → {codeText(diff.where.to)}</li>}
          {diff.assertions.added.map(n => <li key={`added-${n}`} data-diff-item={`added-${n}`}>{t('新增断言')} {codeText(n)}</li>)}
          {diff.assertions.removed.map(n => <li key={`removed-${n}`} data-diff-item={`removed-${n}`}>{t('删除断言')} {codeText(n)}</li>)}
          {diff.assertions.changed.map(n => <li key={`changed-${n}`} data-diff-item={`changed-${n}`}>{t('断言')} {codeText(n)}{t(' 改了级别或取值条件')}</li>)}
        </ul>
      )}
    </section>
  );
}

type DisableData = NonNullable<LoaderData['disable']>;

/** 受影响的已发布指标与标签（确认停用的弹窗里带出）：「指标 k1、k2；标签 a、b」 */
const impactText = (t: T, { impact }: DisableData) =>
  [impact.metrics.length && t('指标 {keys}', { keys: impact.metrics.map(m => m.key).join(t('、')) }), impact.tags.length && t('标签 {keys}', { keys: impact.tags.map(x => x.key).join(t('、')) })].filter(Boolean).join(t('；'));

/** 停用的操作（ADR-0031）：没人提议时提议停用，有人提议时另一位确认（提议人看到等待原因），已停用时恢复；停用前请成员确认，并带上受影响的定义 */
function DisableActions({ disable, submitting }: { disable: DisableData; submitting: boolean }) {
  const t = useT();
  if (disable.disabledAt) {
    return (
      <Form method="post" onSubmit={e => { if (!confirm(t('恢复这个映射？恢复后重新合并它最新的已发布版本。'))) e.preventDefault(); }}>
        <input type="hidden" name="intent" value="restore" />
        <Button type="submit" variant="outline" disabled={submitting}><RotateCcw />{t('恢复')}</Button>
      </Form>
    );
  }
  const affected = impactText(t, disable);
  const step = disable.requestedBy ? 'confirm-disable' : 'request-disable';
  const label = disable.requestedBy ? t('确认停用') : t('停用');
  if (disable.awaitingConfirm) {
    return (
      <span className="flex items-center gap-2">
        <Button type="button" variant="destructive" disabled><Ban />{label}</Button>
        <span className="flex max-w-xs items-center gap-1 text-sm text-slate-500" data-disable-blocker><Lock className="size-3.5 shrink-0" />{t('等待另一位确认：你提议了停用，需由另一位数据工程师或管理员确认')}</span>
      </span>
    );
  }
  return (
    <Form
      method="post"
      onSubmit={e => {
        const question = disable.requestedBy ? t('确认停用这个映射（{name} 提议）？', { name: disable.requestedBy }) : t('提议停用这个映射？需由另一位数据工程师或管理员确认后生效。');
        const text = t('{question}停用后合并撤下它写进标准层的行。', { question });
        const message = affected ? [text, t('这些已发布的定义会受影响，下次刷新可能失败：{affected}', { affected })].join('\n') : text;
        if (!confirm(message)) e.preventDefault();
      }}
    >
      <input type="hidden" name="intent" value={step} />
      <Button type="submit" variant="destructive" disabled={submitting}><Ban />{label}</Button>
    </Form>
  );
}

/** 停用状态：已停用、待确认停用，以及停用后会受影响的已发布指标与标签（只是提示） */
function DisableStatus({ disable }: { disable: DisableData }) {
  const t = useT();
  const locale = useLocale();
  const { impact } = disable;
  const link = (kind: 'metric' | 'tag', key: string) => (
    <Link key={key} to={`/analytics/definitions/${kind}/${key}`} className="ml-2 font-mono underline" data-disable-impact={`${kind}-${key}`}>{key}</Link>
  );
  if (disable.disabledAt) {
    return (
      <Alert role="status" data-disable-state="disabled">
        <Ban className="text-slate-500" />
        <AlertTitle>{t('已停用')}</AlertTitle>
        <AlertDescription>
          <p>{t('于 {time} 停用（停用人 {by}，即提议人）。停用后它不参与合并，写进标准层的行已撤下；恢复后重新合并它最新的已发布版本。', { time: formatDateTime(locale, disable.disabledAt), by: disable.disabledBy ?? '—' })}</p>
        </AlertDescription>
      </Alert>
    );
  }
  const affected = impact.metrics.length > 0;
  if (!disable.requestedBy && !(affected && disable.canPublish)) return null;
  return (
    <Alert role="status" data-disable-state={disable.requestedBy ? 'requested' : 'impact'}>
      <AlertTriangle className="text-amber-600" />
      <AlertTitle>{disable.requestedBy ? t('待确认停用：{name} 提议停用这个映射，等待另一位确认', { name: disable.requestedBy }) : t('停用这个映射会影响已发布的指标')}</AlertTitle>
      {affected && (
        <AlertDescription>
          <p>{t('停用后这些指标引用的实体再没有映射，下次刷新可能失败（只是提示，不拦停用）：')}</p>
          <p>{t('指标')}{impact.metrics.map(m => link('metric', m.key))}</p>
          {impact.tags.length > 0 && <p>{t('引用它们的标签')}{impact.tags.map(x => link('tag', x.key))}</p>}
        </AlertDescription>
      )}
    </Alert>
  );
}

export default function Mapping({ loaderData, actionData }: Route.ComponentProps) {
  const { email, nav, tab, version, focus, canWrite, functions, mapping, versions, sameAs, draftDiff, drift, keySpaceChange, disable, merge } = loaderData;
  const t = useT();
  const locale = useLocale();
  // 用模型重新生成或建议断言时的来源、每项置信度与理由
  const generated = actionData && 'generated' in actionData ? actionData.generated : null;
  // 编辑框里是生成的草稿时它的生成记录，保存时一起提交，比对生成稿记下改动；换版本或重新加载后 actionData 没了就不再带
  const generationId = actionData && 'generationId' in actionData ? actionData.generationId : null;
  const submitting = useNavigation().state === 'submitting';
  const draft = versions.find(v => v.status === 'draft');
  const live = versions.find(v => v.status === 'published');
  const selected = versions.find(v => v.version === version) ?? versions[0];
  /** 编辑框可改：查看的是草稿，或没有草稿时查看已发布的版本 */
  const editable = canWrite && !!selected && (selected.status === 'draft' || !draft);
  const lastMerge = merge.history[0];
  const base = `/mappings/${mapping.id}`;
  // 标准实体名经 builtinName 翻；租户登记的自定义实体名是租户数据，不翻
  const entityName = mapping.customEntity ? mapping.entityLabel : builtinName(t, mapping.entityLabel, CANONICAL_NAMES);
  return (
    <AppShell email={email} nav={nav}>
      <PageHeader
        title={<span className="flex items-center gap-3">{entityName}<span className="text-slate-300">←</span><span className="font-mono text-2xl text-slate-500">{mapping.table}</span></span>}
        description={<Link to="/mappings" className="hover:underline">{t('← 全部映射')}</Link>}
        actions={
          <>
            {draft && <DraftActions v={draft} canDiscard={canWrite} discardHint={live ? t('回到最近的已发布版本') : t('这个映射从没发布过，将被删除')} submitting={submitting} />}
            {canWrite && live && !disable?.disabledAt && (
              <Form method="post">
                <input type="hidden" name="intent" value="merge" />
                <Button type="submit" variant="outline" disabled={submitting} title={t('只合并这个映射已发布的最新版本')}><Play />{t('立即合并')}</Button>
              </Form>
            )}
            {disable?.canPublish && <DisableActions disable={disable} submitting={submitting} />}
          </>
        }
      />

      {mapping.pendingEntity && (
        <Alert role="status">
          <AlertTriangle />
          <AlertTitle>{t('实体待补登：{entity} 还没有已发布的登记', { entity: mapping.entity })}</AlertTitle>
          <AlertDescription>
            <p>
              {t('登记发布前，这个映射保存不了新草稿；已发布的版本照常合并。')}
              <Link to={mapping.pendingEntity} className="underline">{t('去实体页确认登记')}</Link>{t('，再由另一位成员发布。')}
            </p>
          </AlertDescription>
        </Alert>
      )}
      {keySpaceChange && (
        <Alert role="status" data-key-space-followers>
          <AlertTriangle className="text-amber-600" />
          <AlertTitle>{t('主键的键空间由 {from} 改为 {to}', { from: keySpaceChange.from ?? t('未声明'), to: keySpaceChange.to ?? t('未声明') })}</AlertTitle>
          <AlertDescription>
            <p>{t('同一数据源里这些已发布映射的引用字段还按旧的键空间写，关系会对不上。请把它们改成{declared, select, yes { key_space: {keySpace}} other {不写键空间}}，与本映射一起改、一起发布（本映射先发布）：', { declared: keySpaceChange.to ? 'yes' : 'no', keySpace: keySpaceChange.to ?? '' })}</p>
            <ul className="mt-1 space-y-0.5">
              {keySpaceChange.followers.map(f => (
                <li key={f.mapping}>
                  <Link to={`/mappings/${f.mapping}`} className="font-mono underline">{f.table}</Link>
                  <span className="text-slate-500">{t('（{entity}）', { entity: f.entity })}</span>
                  {f.fields.map(field => <code key={field} className="ml-2" data-key-space-follower-field={field}>{field}</code>)}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      {disable && <DisableStatus disable={disable} />}
      {actionData?.error && <MappingErrors error={actionData.error} issues={actionData.issues} />}
      {actionData && 'notices' in actionData && actionData.notices && <MappingNotices title={t('草稿已保存，检查有以下提示（不影响发布）')} notices={actionData.notices} />}

      <div className="grid gap-4 lg:grid-cols-[1fr_auto_1fr_1.2fr]">
        <Link to={`/sources/${mapping.source.id}`} className="flex items-center gap-3 rounded-2xl border bg-white p-5 shadow-sm transition hover:shadow-md">
          <KindIcon kind={mapping.source.kind} />
          <span className="min-w-0">
            <span className="block text-xs text-slate-500">{t('{n, plural, other {源表}}', { n: 1 })}</span>
            <span className="block truncate font-medium">{mapping.source.name} / <span className="font-mono">{mapping.table}</span></span>
          </span>
        </Link>
        <div className="hidden place-items-center text-slate-300 lg:grid"><ArrowRight className="size-6" /></div>
        <Link to={mapping.entityPage} className="flex items-center gap-3 rounded-2xl border bg-white p-5 shadow-sm transition hover:shadow-md">
          <span className="grid size-11 shrink-0 place-items-center rounded-xl bg-violet-100 text-violet-700"><Boxes className="size-5" /></span>
          <span className="min-w-0">
            <span className="block text-xs text-slate-500">{t('{kind, select, custom {自定义实体} other {标准实体}}', { kind: isCustomEntity(mapping.entity) ? 'custom' : 'canonical' })}</span>
            <span className="block truncate font-medium">{t('{label}（{name}）', { label: entityName, name: mapping.entity })}</span>
          </span>
        </Link>
        <div className="grid grid-cols-2 gap-4">
          <StatTile
            label={t('线上版本')}
            value={live ? `v${live.version}` : '—'}
            hint={draft ? <span className="inline-flex items-center gap-1 text-amber-600"><PencilLine className="size-3" />{t('有草稿 v{version}', { version: draft.version })}</span> : live ? t('已发布的最新版本') : t('还没有发布')}
          />
          <StatTile
            label={<span className="inline-flex items-center gap-1">{merge.status === 'failed' && <AlertTriangle className="size-3.5 text-red-600" />}{t('最近合并 · {status}', { status: builtinName(t, merge.statusLabel) })}</span>}
            value={lastMerge && 'rows' in lastMerge ? formatNumber(locale, lastMerge.rows) : '—'}
            hint={t('标准层行数')}
            tone={merge.status === 'failed' ? 'text-red-600' : undefined}
          />
        </div>
      </div>

      <PillTabs
        current={tab}
        tabs={[
          { key: 'edit', label: t('编辑'), href: base },
          { key: 'versions', label: t('版本（{n}）', { n: versions.length }), href: `${base}?tab=versions` },
          { key: 'merges', label: t('合并记录（{n}）', { n: merge.history.length }), href: `${base}?tab=merges` },
        ]}
      />

      <div className="rounded-2xl border bg-white p-6 shadow-sm">
        {tab === 'edit' && selected && (
          <>
            <div className="mb-4 space-y-1">
              <div className="flex items-center gap-2 text-sm text-slate-500">{t('正在查看')} <span className="font-mono font-semibold text-slate-900">{`v${selected.version}`}</span><VersionStatus v={selected} sameAs={selected.status === 'draft' ? sameAs : null} /></div>
              <p className="max-w-2xl text-sm text-slate-500">
                {canWrite
                  ? selected.status === 'draft' ? t('保存后你是最后改这一版草稿的人，需由另一位数据工程师或管理员发布。') : draft ? t('已发布的版本锁定。已有草稿 v{version}，请在草稿上修改。', { version: draft.version }) : t('已发布的版本锁定，在这一版的基础上修改，保存为新的一版草稿。')
                  : t('只读。')}
              </p>
            </div>
            {/* 加列的底稿是草稿或最新已发布版本，只在查看的就是它时提供 */}
            {drift && <SourceDrift drift={drift} canAdd={editable && selected.version === versions[0].version} submitting={submitting} />}
            {selected.status === 'draft' && draftDiff && <DraftDiff entity={mapping.entity} version={selected.version} diff={draftDiff} />}
            {editable ? (
              <Form method="post" className="space-y-3" key={`${selected.version}-${actionData?.draftId ?? ''}`}>
                {generationId && <input type="hidden" name="generationId" value={generationId} />}
                {generated && <DraftConfidence {...generated} />}
                <MappingEditorWithReference defaultValue={actionData?.yaml ?? selected.yaml} table={mapping.reference} entity={mapping.entity} registered={mapping.registered} functions={functions} focus={focus} validateAction={base} />
                <div className="flex gap-2">
                  <Button type="submit" name="intent" value="save" disabled={submitting}>
                    {submitting ? t('正在处理…') : selected.status === 'draft' ? t('校验并保存草稿') : t('校验并保存为新草稿')}
                  </Button>
                  <Button type="submit" name="intent" value="draft" variant="outline" disabled={submitting || !mapping.reference} title={t('按列名、类型与常见取值生成，替换编辑框里的内容；不会保存')}>
                    {t('按规则生成草稿')}
                  </Button>
                  <Button
                    type="submit" name="intent" value="model-draft" variant="outline" disabled={submitting || !mapping.reference}
                    title={t('会把表结构与列统计发给模型服务（打开「发送脱敏样本」时附 5 行脱敏样本）；结构与已发布映射一致时直接复用、不调用模型，没配置模型服务时按规则生成。替换编辑框里的内容，不会保存')}
                  >
                    {t('用模型重新生成')}
                  </Button>
                  <Button
                    type="submit" name="intent" value="model-assertions" variant="outline" disabled={submitting || !mapping.reference}
                    title={t('会把表结构与列统计（打开「发送脱敏样本」时附 5 行脱敏样本）和已保存的这一版映射（有草稿时是草稿）发给模型服务，以它为底只替换 assertions 块填进编辑框，编辑框里没保存的修改会被换掉；不会保存')}
                  >
                    {t('用模型建议断言')}
                  </Button>
                </div>
              </Form>
            ) : (
              <MappingEditor key={selected.version} defaultValue={selected.yaml} readOnly />
            )}
            {canWrite && (
              <Form method="post" className="mt-4 flex flex-wrap items-center gap-3">
                <input type="hidden" name="intent" value="dryrun" />
                <input type="hidden" name="version" value={selected.version} />
                <Button type="submit" variant="outline" disabled={submitting}><FlaskConical />{t('空跑 v{version}', { version: selected.version })}</Button>
                <span className="text-sm text-slate-500">{t('在原始层最新的样本上转换已保存的这一版，看样例行与基础断言；编辑框里没保存的修改不参与，也不写标准层。')}</span>
              </Form>
            )}
            {actionData?.dryRun && actionData.dryRun.version === selected.version && <DryRunPanel entity={mapping.entity} result={actionData.dryRun} />}
          </>
        )}

        {tab === 'versions' && (
          <>
            <p className="mb-4 max-w-2xl text-sm text-slate-500">{t('已发布的版本锁定，修改会形成新的一版草稿；草稿需由最后保存它的人以外的另一位数据工程师或管理员发布，也可以丢弃。')}</p>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('版本')}</TableHead>
                  <TableHead>{t('状态')}</TableHead>
                  <TableHead>{t('作者')}</TableHead>
                  <TableHead>{t('发布')}</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {versions.map(v => (
                  <TableRow key={v.version} data-version={v.version} data-version-status={v.status}>
                    <TableCell className="font-mono font-semibold">{`v${v.version}`}</TableCell>
                    <TableCell><VersionStatus v={v} sameAs={v.status === 'draft' ? sameAs : null} /></TableCell>
                    <TableCell className="text-sm">{v.authors.join(t('、')) || t('平台')}</TableCell>
                    <TableCell className="text-sm text-slate-500">{v.publishedBy ? `${v.publishedBy}${t('，')}${v.publishedAt ? formatDateTime(locale, v.publishedAt) : '—'}` : '—'}</TableCell>
                    <TableCell className="text-right">
                      <Button asChild size="sm" variant="ghost"><Link to={`${base}?version=${v.version}`}>{t('查看')}</Link></Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </>
        )}

        {tab === 'merges' && (
          <>
            {merge.hotCount > 0 && (
              <p className="mb-4 flex w-fit items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-700" data-hot-alert>
                <AlertTriangle className="size-4" />
                {t('{count} 个匹配值各连了 {threshold} 条以上记录，可能是占位号或代填号。', { count: merge.hotCount, threshold: merge.hotThreshold })}
                <Link to="/quality" className="font-medium underline">{t('去数据质量页查看')}</Link>
              </p>
            )}
            <p className="mb-4 max-w-2xl text-sm text-slate-500">
              {merge.status === 'failed' && <AlertTriangle className="mr-1 inline size-3.5 text-red-600" />}
              {t('这个映射最近一次合并：{status}。发布后、以及同步给这个映射的源表写入了变更后，已发布的最新版本把原始层的新批次合并进标准层；换了版本时由全部批次重建。写了兜底值的字段，每次合并列出本次落入兜底的取值。', { status: builtinName(t, merge.statusLabel) })}
            </p>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('版本')}</TableHead>
                  <TableHead>{t('方式')}</TableHead>
                  <TableHead>{t('标准层行数')}</TableHead>
                  <TableHead>{t('耗时')}</TableHead>
                  <TableHead>{t('开始时间')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {merge.history.map((e, i) => <MergeRow key={`${e.taskId}-${i}`} e={e} base={base} canWrite={canWrite} />)}
                {!merge.history.length && (
                  <TableRow>
                    <TableCell colSpan={5} className="text-center text-slate-500">{t('还没有合并过')}</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </>
        )}
      </div>
    </AppShell>
  );
}
