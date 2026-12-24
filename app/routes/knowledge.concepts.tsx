// app/routes/knowledge.concepts.tsx —— 业务概念页（ADR-0063，#1608）：租户自己的说法（如「高价值客户」）与它的定义、关联的目录条目，
// 有 definitions:read 的成员都能看（列表按名称排序，需复核的卡片带琥珀色徽章），有 definitions:draft 的还能新建、修改（?edit=<conceptId>
// 在该卡片位置展开同一个表单）、停用与「确认仍然有效」（按原内容再保存一版，needsReview 恢复，ADR-0045）。读写都走服务函数
// （saveConcept / retireConcept / listConcepts）：租户隔离、审计与目录版本都在服务里，路由不直接碰 knowledge_concepts。
// 校验失败 400 时带回已填内容（关联条目带名称回填），错误按 ConceptError 的 field 显示在对应输入下方，没有 field 的显示在表单顶部，
// 「确认仍然有效」的报错（关联的指标或标签已不在目录）显示在该卡片上。成功一律 302 回列表（PRG）。
// 关联条目用 /knowledge/concepts/search 搜索点选（不手写标识），名称与定义是成员录入的内容，不翻译（ADR-0060）
import { useEffect, useRef, useState } from 'react';
import { data, Form, Link, redirect, useFetcher, useNavigation } from 'react-router';
import { CircleAlert, Plus, Search, X } from 'lucide-react';
import type { Route } from './+types/knowledge.concepts';
import { assertCan, can, requirePermission } from '~/.server/access';
import { catalogFor } from '~/.server/assistant/tools';
import { getDb } from '~/.server/db/client';
import { errorTextFor, formatServer } from '~/.server/i18n';
import { getLocale } from '~/.server/locale';
import { KnowledgeError } from '~/.server/knowledge/basis';
import { ConceptError, listConcepts, retireConcept, saveConcept } from '~/.server/knowledge/concepts';
import { navFor } from '~/.server/nav';
import { AppShell } from '~/components/app-shell';
import { PageHeader } from '~/components/page-header';
import { Alert, AlertDescription, AlertTitle } from '~/components/ui/alert';
import { Button } from '~/components/ui/button';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '~/components/ui/field';
import { Input } from '~/components/ui/input';
import { CONCEPT_DEFINITION_MAX_LENGTH, CONCEPT_RELATED_MAX, CONCEPT_NAME_MAX_LENGTH } from '~/lib/concept-limits';
import { makeT, msg, useT, type T } from '~/lib/i18n';

/** 列表里的一张概念卡：关联标识已翻成名称，不在目录里的（如已删的指标）name 为 null、显示原标识并标「已不在目录」 */
interface ConceptView { conceptId: string; name: string; definition: string | null; related: RelatedView[]; needsReview: boolean }

/** 一条关联条目的展示视图 */
interface RelatedView { id: string; name: string | null }

/** 提交失败带回的已填值（原样回显成员输入，relatedIds 带名称用于回填已选条目） */
interface ConceptValues { name: string; definition: string; related: RelatedView[] }

/** action 的失败返回：error 是按界面语言出的文字，field 是错误归属的表单字段，hint 是「确认仍然有效」被拒时的提示 */
interface FailureData { error: string; field?: 'name' | 'definition' | 'relatedIds'; hint?: boolean; values?: ConceptValues; intent?: string; conceptId?: string }

export function meta({ matches }: Route.MetaArgs) {
  // RR8 的 MetaMatch 把 loader 数据放在 loaderData 字段；root 出错时为空，回退中文
  const root = matches[0]?.loaderData;
  const t = makeT(root?.locale ?? 'zh-CN', root?.messages ?? null);
  return [{ title: `${t('业务概念')} · ${t('CRM 数据分析平台')}` }];
}

export async function loader({ request }: Route.LoaderArgs) {
  const member = await requirePermission(request, 'definitions:read');
  // 关联标识 → 名称（按角色裁剪后的目录，catalogFor）：不在目录里的关联显示原标识（卡片区标「已不在目录」）
  const namesById = new Map((await catalogFor(member)).entries.map(e => [e.id, e.name]));
  const relatedView = (ids: readonly string[]): RelatedView[] => ids.map(id => ({ id, name: namesById.get(id) ?? null }));
  const concepts = await listConcepts(getDb(), member.tenant.id);
  // ?edit=<conceptId> 在该卡片位置展开编辑表单（同一个表单组件）：概念已停用或不存在时退回新建
  const editId = new URL(request.url).searchParams.get('edit');
  const editing = concepts.find(c => c.conceptId === editId);
  return {
    email: member.email, nav: navFor(member),
    canEdit: can(member.role, 'definitions:draft'),
    concepts: concepts.map(c => ({ conceptId: c.conceptId, name: c.name, definition: c.definition, related: relatedView(c.relatedIds), needsReview: c.needsReview })),
    editing: editing ? { conceptId: editing.conceptId, name: editing.name, definition: editing.definition ?? '', related: relatedView(editing.relatedIds) } : null,
  };
}

export async function action({ request }: Route.ActionArgs) {
  const member = await requirePermission(request, 'definitions:read');
  const form = await request.formData();
  const intent = String(form.get('intent') ?? '');
  const conceptId = form.has('conceptId') ? String(form.get('conceptId')) : undefined;
  try {
    if (intent === 'concept.save') {
      // 权限由 saveConcept 里的 assertCan 抛 403；definition 是空串时服务里按没填处理
      await saveConcept(member, {
        conceptId, name: String(form.get('name') ?? ''), definition: String(form.get('definition') ?? ''),
        relatedIds: form.getAll('relatedIds').map(String),
      });
    } else if (intent === 'concept.retire') {
      await retireConcept(member, String(form.get('conceptId') ?? ''));
    } else if (intent === 'concept.confirm') {
      // 「确认仍然有效」：按列表里这个概念的原内容再保存一版，取新依据后 needsReview 恢复（ADR-0045）。
      // 概念已停用或不存在时也先按 draft 权限挡（与 retireConcept 同序）：查看者 403，有权限的才是 400「没有这个业务概念」
      assertCan(member, 'definitions:draft');
      const current = (await listConcepts(getDb(), member.tenant.id)).find(c => c.conceptId === String(form.get('conceptId') ?? ''));
      if (!current) throw new ConceptError(msg('没有这个业务概念'));
      await saveConcept(member, { conceptId: current.conceptId, name: current.name, definition: current.definition, relatedIds: [...current.relatedIds] });
    } else {
      const body: FailureData = { error: formatServer(await getLocale(request), msg('未知操作')), intent };
      return data(body, { status: 400 });
    }
    throw redirect('/knowledge/concepts');
  } catch (e) {
    if (e instanceof ConceptError || e instanceof KnowledgeError) {
      // assertTarget 关联的目标不存在（KnowledgeError，裸中文）归到 relatedIds；它拒绝的「确认仍然有效」提示先修改关联条目
      const field = e instanceof ConceptError ? e.field : 'relatedIds';
      const namesById = new Map((await catalogFor(member)).entries.map(x => [x.id, x.name]));
      const values: ConceptValues = {
        name: String(form.get('name') ?? ''),
        definition: String(form.get('definition') ?? ''),
        related: form.getAll('relatedIds').map(String).map(id => ({ id, name: namesById.get(id) ?? null })),
      };
      const body: FailureData = {
        error: await errorTextFor(request, e), field,
        hint: e instanceof KnowledgeError && intent === 'concept.confirm' ? true : undefined,
        values, intent, conceptId,
      };
      return data(body, { status: e.status });
    }
    throw e;
  }
}

export default function KnowledgeConcepts({ loaderData, actionData }: Route.ComponentProps) {
  const { email, nav, canEdit, concepts, editing } = loaderData;
  const t = useT();
  const navigation = useNavigation();
  const submitting = navigation.state === 'submitting';
  // 表单里的错误（带 field）在对应输入下方，卡片上的错误（确认仍然有效）在该卡片，其余的（停用、概念已不存在）在页顶
  const cardError = actionData?.error && actionData.intent === 'concept.confirm' && actionData.conceptId ? actionData : null;
  const topError = actionData?.error && !actionData.field && !cardError ? actionData : null;
  // 新建表单的错误只回显到新建表单：values 带回已填内容（关联条目带名称）
  const newFormError = actionData?.intent === 'concept.save' && !actionData.conceptId ? actionData : undefined;
  return (
    <AppShell email={email} nav={nav}>
      <PageHeader
        title={t('业务概念')}
        description={<><Link to="/knowledge" className="hover:underline">{t('← 业务知识')}</Link>　{t('租户自己的说法与它的定义，关联到目录里的条目')}</>}
      />
      {topError && (
        <Alert variant="destructive" role="alert" className="mb-4">
          <CircleAlert />
          <AlertTitle>{topError.error}</AlertTitle>
        </Alert>
      )}
      {canEdit && !editing && (
        <div className="mb-6 max-w-2xl rounded-2xl border bg-white p-6 shadow-sm" data-concept-form="new">
          <h2 className="mb-4 font-semibold">{t('新建业务概念')}</h2>
          {/* 以现有概念标识作 key：保存成功 302 回来后 loader 多出（或少了）一行，表单重挂载、清空已填内容——
              不然输入框和选择器的状态留在原地，下一次新建会带着上一次的名称、定义与关联（校验失败不改列表，状态照常保留） */}
          <ConceptForm
            key={concepts.map(c => c.conceptId).join('\n')}
            t={t} submitting={submitting}
            values={newFormError?.values}
            error={newFormError}
          />
        </div>
      )}
      {concepts.length === 0 && (
        <div className="max-w-2xl rounded-2xl border bg-white p-6 shadow-sm">
          <p className="text-sm text-slate-500">{t('还没有业务概念。业务概念把租户自己的说法（如「高价值客户」）与它的定义、关联的目录条目放在一起，AI 起草与检索会用到它们。')}</p>
        </div>
      )}
      {concepts.length > 0 && (
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-4">
          {concepts.map(c => (
            <ConceptCard key={c.conceptId} t={t} concept={c} canEdit={canEdit} submitting={submitting}
              editing={editing?.conceptId === c.conceptId ? editing : null}
              saveError={actionData?.intent === 'concept.save' && actionData.conceptId === c.conceptId ? actionData : undefined}
              confirmError={cardError?.conceptId === c.conceptId ? cardError : undefined} />
          ))}
        </ul>
      )}
    </AppShell>
  );
}

/** 一张概念卡：名称、定义、关联条目与需复核徽章；有起草权限时是修改 / 确认仍然有效 / 停用，?edit= 的那张卡展开编辑表单 */
function ConceptCard({ t, concept, canEdit, submitting, editing, saveError, confirmError }: {
  t: T; concept: ConceptView; canEdit: boolean; submitting: boolean;
  editing: { conceptId: string; name: string; definition: string; related: RelatedView[] } | null;
  saveError?: FailureData; confirmError?: FailureData;
}) {
  const c = concept;
  return (
    <li data-concept={c.conceptId} data-needs-review={c.needsReview || undefined} className="rounded-2xl border bg-white p-5 shadow-sm">
      {editing ? (
        <ConceptForm t={t} submitting={submitting} conceptId={editing.conceptId}
          values={{ name: saveError?.values?.name ?? editing.name, definition: saveError?.values?.definition ?? editing.definition, related: saveError?.values?.related ?? editing.related }}
          error={saveError} cancelTo="/knowledge/concepts" />
      ) : (
        <>
          <div className="flex items-start justify-between gap-2">
            <h3 className="font-semibold">{c.name}</h3>
            {c.needsReview && (
              <span data-needs-review-badge className="inline-flex shrink-0 items-center gap-1 text-amber-600"><CircleAlert className="size-4" />{t('需复核')}</span>
            )}
          </div>
          <p className="mt-2 text-sm text-slate-500">{c.definition ?? t('未填写定义')}</p>
          {c.related.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {c.related.map(r => (
                <div key={r.id} data-related={r.id} className="rounded-full bg-slate-100 px-2 py-0.5 text-xs">
                  {r.name ?? <span className="text-slate-400">{r.id} · {t('已不在目录')}</span>}
                </div>
              ))}
            </div>
          )}
          {confirmError?.error && (
            <Alert variant="destructive" role="alert" className="mt-3">
              <CircleAlert />
              <AlertTitle>{confirmError.error}</AlertTitle>
              {confirmError.hint && <AlertDescription>{t('请先修改关联条目再保存')}</AlertDescription>}
            </Alert>
          )}
          {canEdit && (
            <div className="mt-4 flex items-center gap-2">
              <Button asChild variant="outline" size="sm"><Link to={`/knowledge/concepts?edit=${c.conceptId}`}>{t('修改')}</Link></Button>
              {c.needsReview && (
                <Form method="post" data-concept={c.conceptId} data-concept-action="confirm">
                  <input type="hidden" name="intent" value="concept.confirm" />
                  <input type="hidden" name="conceptId" value={c.conceptId} />
                  <Button type="submit" variant="outline" size="sm" disabled={submitting}>{t('确认仍然有效')}</Button>
                </Form>
              )}
              <Form method="post" data-concept={c.conceptId} data-concept-action="retire">
                <input type="hidden" name="intent" value="concept.retire" />
                <input type="hidden" name="conceptId" value={c.conceptId} />
                <Button type="submit" variant="destructive" size="sm" disabled={submitting}>{t('停用')}</Button>
              </Form>
            </div>
          )}
        </>
      )}
    </li>
  );
}

/** 新建与修改共用的表单：名称、关联条目（搜索点选）、定义。校验失败时 defaultValue 回填已填内容，错误按 field 显示在对应输入下方 */
function ConceptForm({ t, submitting, conceptId, values, error, cancelTo }: {
  t: T; submitting: boolean; conceptId?: string;
  values?: ConceptValues;
  error?: FailureData;
  cancelTo?: string;
}) {
  const related = values?.related ?? [];
  const field = error?.field;
  const idPrefix = conceptId ?? 'new';
  return (
    <Form method="post" data-concept-form={conceptId ?? 'new'}>
      <input type="hidden" name="intent" value="concept.save" />
      {conceptId && <input type="hidden" name="conceptId" value={conceptId} />}
      <FieldGroup>
        <Field data-invalid={field === 'name' || undefined}>
          <FieldLabel htmlFor={`concept-name-${idPrefix}`}>{t('名称')}</FieldLabel>
          <Input id={`concept-name-${idPrefix}`} name="name" maxLength={CONCEPT_NAME_MAX_LENGTH}
            defaultValue={values?.name ?? ''} aria-invalid={field === 'name'} placeholder={t('如：高价值客户')} />
          {field === 'name' && error?.error && <FieldError role="alert">{error.error}</FieldError>}
        </Field>
        <RelatedPicker key={related.map(r => r.id).join('\n')} t={t} initial={related}
          invalid={field === 'relatedIds'} error={field === 'relatedIds' ? error?.error : undefined} idPrefix={idPrefix} />
        <Field data-invalid={field === 'definition' || undefined}>
          <FieldLabel htmlFor={`concept-definition-${idPrefix}`}>{t('定义')}</FieldLabel>
          <textarea id={`concept-definition-${idPrefix}`} name="definition" rows={3} maxLength={CONCEPT_DEFINITION_MAX_LENGTH}
            defaultValue={values?.definition ?? ''} aria-invalid={field === 'definition'}
            placeholder={t('什么时候用这个说法？没有关联指标或标签时必填')}
            className="w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50" />
          {field === 'definition' && error?.error && <FieldError role="alert">{error.error}</FieldError>}
        </Field>
        {error?.error && !field && (
          <Alert variant="destructive" role="alert"><CircleAlert /><AlertTitle>{error.error}</AlertTitle></Alert>
        )}
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={submitting}><Plus />{submitting ? t('保存中…') : t('保存')}</Button>
          {cancelTo && <Button asChild variant="outline"><Link to={cancelTo}>{t('取消')}</Link></Button>}
        </div>
      </FieldGroup>
    </Form>
  );
}

/** 关联条目选择器：输入关键词（停顿 300ms 后经搜索接口查目录）点选加成标签，最多 CONCEPT_RELATED_MAX 个；
 * 每个已选条目一个隐藏的 relatedIds 输入，不提供手写标识的输入框。服务端渲染（没有脚本）时搜索不出结果，
 * 但已选条目的隐藏输入仍在，表单照常可提交 */
function RelatedPicker({ t, initial, invalid, error, idPrefix }: {
  t: T; initial: RelatedView[]; invalid?: boolean; error?: string; idPrefix: string;
}) {
  const [selected, setSelected] = useState(initial);
  const [q, setQ] = useState('');
  const fetcher = useFetcher<{ results: { id: string; name: string; kind: string }[] }>();
  const load = useRef(fetcher.load);
  load.current = fetcher.load;
  // 输入停顿后再搜，避免每个字符一次请求；空查询不清上一次的结果（只在提交的查询为空时提示先输入）
  useEffect(() => {
    const query = q.trim();
    if (!query) return;
    const timer = setTimeout(() => load.current(`/knowledge/concepts/search?q=${encodeURIComponent(query)}`), 300);
    return () => clearTimeout(timer);
  }, [q]);
  const busy = fetcher.state !== 'idle';
  const results = (fetcher.data?.results ?? []).filter(r => !selected.some(s => s.id === r.id));
  const add = (r: { id: string; name: string }) => {
    if (selected.length < CONCEPT_RELATED_MAX) setSelected(xs => [...xs, { id: r.id, name: r.name }]);
  };
  return (
    <Field data-invalid={invalid || undefined}>
      <FieldLabel htmlFor={`concept-related-${idPrefix}`}>{t('关联条目')}</FieldLabel>
      {selected.length > 0 && (
        <ul className="flex flex-wrap gap-1.5" data-related-selected>
          {selected.map(r => (
            <li key={r.id} className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-xs">
              {r.name ?? r.id}
              <button type="button" data-remove={r.id} aria-label={t('移除 {name}', { name: r.name ?? r.id })}
                onClick={() => setSelected(xs => xs.filter(x => x.id !== r.id))} className="text-slate-400 hover:text-slate-900">
                <X className="size-3" />
              </button>
              <input type="hidden" name="relatedIds" value={r.id} />
            </li>
          ))}
        </ul>
      )}
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-slate-400" />
        <Input id={`concept-related-${idPrefix}`} type="search" autoComplete="off" value={q} aria-invalid={invalid}
          onChange={e => setQ(e.target.value)} placeholder={t('搜索目录里的实体、字段、指标或标签')} className="pl-8" />
      </div>
      {q.trim() !== '' && (
        <ul data-search-results className="divide-y rounded-lg border">
          {busy ? (
            <li className="px-3 py-2 text-sm text-slate-400">{t('搜索中…')}</li>
          ) : results.length === 0 ? (
            <li className="px-3 py-2 text-sm text-slate-400">{t('没有匹配的条目')}</li>
          ) : results.map(r => (
            <li key={r.id}>
              <button type="button" data-add={r.id} onClick={() => add(r)}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-sm hover:bg-slate-50">
                <span>{r.name}</span>
                <span className="font-mono text-xs text-slate-400">{r.kind}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {invalid && error && <FieldError role="alert">{error}</FieldError>}
      <FieldDescription>{t('最多关联 {max} 个条目，已选 {n} 个', { max: CONCEPT_RELATED_MAX, n: selected.length })}</FieldDescription>
    </Field>
  );
}
