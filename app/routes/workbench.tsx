// app/routes/workbench.tsx —— 数据查询工作台（有沙箱权限的分析师、数据工程师，ADR-0036）：写一条只读 SQL，在本租户只读挂载的数据湖上执行，
// 只能读标准层 silver、结果层 gold、自己的沙箱、分享给自己的沙箱表与按数据源名的原始层视图（敏感列是哈希），结果最多 1 万行、不导出；执行中可以取消（中止请求即中断查询），每次查询都记进审计日志。
// 填上表名可以把 SELECT 的结果保存为个人沙箱表（SANDBOX_TTL_DAYS 天后过期），「我的沙箱表」列出表名、行数、过期时间与分享给了谁，
// 可以按邮箱分享给本租户有沙箱权限的成员或撤销；主人也可以提前删除（确认后撤销分享、入队 sandbox.expire 清理湖里的数据，只有主人能删）；
// 「分享给我的」列出别人分享来的表（只读，在查询里按 sandbox_<主人>.<表名> 读）。
// 左侧目录树按 标准层 / 结果层 / 我的沙箱 / 分享给我的 列出能读的表、字段类型、行数与湖中位置，点表名把带引号的引用插进 SQL 框；
// 「原始层」按数据源名列出回放后当前状态的视图（敏感列是哈希），每个数据源默认折叠，名字与保留名冲突的数据源给出没挂载的原因。
// 「AI 起草」把需求与能读的表名、字段名发给模型服务，起草的 SQL 通过白名单校验后填进编辑框、不执行（ADR-0043），没通过时编辑框保留原来的 SQL。
// 结果上方的「请 AI 解读」先由服务端重新执行、列出要发送与剔除的列，成员确认后再执行一次，把前 INTERPRET_ROWS 行（剔除敏感列与哈希列）发给模型服务，显示解读；
// 租户没打开「发送脱敏样本」时只发 SQL、列名与类型、行数和列统计，确认框与解读结果都写明没有发送样本行，并请租户管理员到「模型服务」页打开。
// 解读存进本人的助手对话：隐藏字段 conversationId 带着这次的对话，同一页面再解读追加到同一个对话。
// ?sql= 把 SQL 填进编辑框、不执行（助手侧栏里解读消息的「在工作台重新执行」链接到这里）；表单都提交到不带 ?sql 的 /workbench。
// SQL 框是 SqlEditor（CodeMirror，客户端加载）：DuckDB 高亮，按同一份目录补全 schema / 表 / 字段，Ctrl/⌘+Enter 执行
import { useMemo, useRef } from 'react';
import { data, Form, Link, useNavigation } from 'react-router';
import { AlertTriangle, CheckCircle2, ChevronRight, CircleAlert, Database, Sparkles, Table2 } from 'lucide-react';
import type { Route } from './+types/workbench';
import { can, requirePermission } from '~/.server/access';
import { ConversationError } from '~/.server/assistant/conversations';
import type { CurrentMember } from '~/.server/auth';
import { errorText, errorTextFor, formatServer } from '~/.server/i18n';
import { getLocale } from '~/.server/locale';
import { navFor } from '~/.server/nav';
import {
  dropSandboxTable, listCatalog, listSandboxTables, listSharedWithMe, runQuery, SANDBOX_TTL_DAYS, sandboxSchema, saveAsSandbox, shareSandboxTable,
  unshareSandboxTable, WORKBENCH_ROWS, WORKBENCH_TIMEOUT_MS, WorkbenchError, type CatalogEntry, type RawCatalogSource, type WorkbenchCatalog,
} from '~/.server/workbench';
import { draftWorkbenchSql, interpretResult, MAX_REQUEST, previewInterpretation, WorkbenchAiError } from '~/.server/workbench-ai';
import { AppShell } from '~/components/app-shell';
import { DraftAmbiguity } from '~/components/draft-ambiguity';
import { PageHeader } from '~/components/page-header';
import { SqlEditor, type SqlEditorHandle } from '~/components/sql-editor';
import { Alert, AlertDescription, AlertTitle } from '~/components/ui/alert';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { Label } from '~/components/ui/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '~/components/ui/table';
import { msg, useT, type Locale } from '~/lib/i18n';
import { completionSchema } from '~/lib/sql-completion';

export function meta({}: Route.MetaArgs) {
  return [{ title: '查询 · CRM 数据分析平台' }];
}

// 响应里有查询结果：浏览器与中间代理都不留副本
export const headers = () => ({ 'Cache-Control': 'no-store' });

/** 目录树；读不出来时给出原因，页面其余部分照常 */
async function loadCatalog(member: CurrentMember, locale: Locale): Promise<{ catalog: WorkbenchCatalog | null; catalogError?: string }> {
  try {
    return { catalog: await listCatalog(member) };
  } catch (e) {
    if (e instanceof WorkbenchError) return { catalog: null, catalogError: errorText(locale, e) };
    throw e;
  }
}

/** ?sql= 最多的字数，超过时忽略 */
const MAX_SQL_PARAM = 20_000;

export async function loader({ request }: Route.LoaderArgs) {
  const member = await requirePermission(request, 'sandbox');
  const sqlParam = new URL(request.url).searchParams.get('sql') ?? '';
  return {
    initialSql: sqlParam.length > MAX_SQL_PARAM ? '' : sqlParam,
    ...await loadCatalog(member, await getLocale(request)),
    email: member.email, nav: navFor(member), maxRows: WORKBENCH_ROWS, timeoutSeconds: WORKBENCH_TIMEOUT_MS / 1000,
    sandbox: sandboxSchema(member.memberId), sandboxTables: await listSandboxTables(member), sharedWithMe: await listSharedWithMe(member),
    ttlDays: SANDBOX_TTL_DAYS, maxRequest: MAX_REQUEST,
    // 缺定义的词旁的「新建业务概念」链接（#1672）只给有起草权限的成员（现在的角色矩阵里能打开工作台的都有，链接跟着组件的 props 走）
    canDraft: can(member.role, 'definitions:draft'),
  };
}

export async function action({ request }: Route.ActionArgs) {
  const member = await requirePermission(request, 'sandbox');
  const form = await request.formData();
  const sql = String(form.get('sql') ?? '');
  const name = String(form.get('name') ?? '').trim();
  const intent = String(form.get('intent') ?? 'query');
  const email = String(form.get('email') ?? '');
  const need = String(form.get('request') ?? '');
  const conversationId = String(form.get('conversationId') ?? '') || null;
  try {
    // AI 起草（ADR-0043）：只把通过校验的 SQL 填进编辑框，不执行、不带结果；draftId 每次都不同，同样的草稿再起草一次也会重新填进编辑框
    if (intent === 'draft') {
      // 歧义候选的点选（#1627）：收集 choice:<词> 字段（词可能含空格或标点，按前缀截出，不用 split）传给起草核对。
      // 每组 radio 前有组件渲染的同名隐藏空值：一个都没选时提交的是空串，服务端按「标识不在候选里」核对为过期；
      // 选了时 radio 的值排在隐藏值之后，每个词取最后提交的一个
      const picked = new Map<string, string>();
      for (const [k, v] of form.entries()) if (k.startsWith('choice:')) picked.set(k.slice('choice:'.length), String(v));
      const chosen = [...picked].map(([term, entryId]) => ({ term, entryId }));
      // 缺定义的补充（#1672）：照 choice: 的写法收 supply:<词> 字段（每个词取最后提交的一个），空串（还没补）去掉
      const supplyText = new Map<string, string>();
      for (const [k, v] of form.entries()) if (k.startsWith('supply:')) supplyText.set(k.slice('supply:'.length), String(v).trim());
      const supplies = [...supplyText].filter(([, text]) => text).map(([term, text]) => ({ term, text }));
      const draft = await draftWorkbenchSql(member, need, request.signal, chosen, supplies);
      // 一词多义先停下（#1626）或缺必备口径（#1672）：不调模型，带表单里原来的 sql 回去让编辑框内容不变，也不带 draftId，编辑框的 key 不换；
      // 点选的口径伪造或过期（#1627）时 400：页面提示重新选择，候选重新列出
      if (!('sql' in draft)) {
        // 这次提交的补充内容（词 → 内容）一起带回，补充框回显已填的内容（只回显在页面上，不进审计、不写库）
        const hold = { sql, name, intent, request: need, ambiguity: draft.ambiguity, missing: draft.missing, supplies: Object.fromEntries(supplies.map(s => [s.term, s.text])) };
        return draft.stale ? data({ ...hold, stale: true }, { status: 400 }) : hold;
      }
      return { ...draft, name, intent, request: need, draftId: crypto.randomUUID() };
    }
    // AI 解读（ADR-0043）：预览不请求模型；确认时服务端按 SQL 重新执行，不信客户端传来的行；两步都带上这次执行的结果，表格照常显示
    if (intent === 'interpret_preview') {
      const { result, ...preview } = await previewInterpretation(member, sql);
      return { sql, name, intent, preview, result, conversationId };
    }
    if (intent === 'interpret') {
      const { result, conversationId: savedConversationId, ...interpretation } = await interpretResult(member, sql, form.get('confirmed') === '1', conversationId, request.signal);
      return { sql, name, intent, interpretation, result, conversationId: savedConversationId };
    }
    if (intent === 'save') return { sql, name, saved: await saveAsSandbox(member, name, sql, request.signal) };
    if (intent === 'share') {
      // shareId 与上面的 draftId 同一写法：每次成功都不同，把同一邮箱再分享一次也会换 key、清空输入框
      return { sql: '', name: '', notice: `已把 ${name} 分享给 ${await shareSandboxTable(member, name, email)}`, shareId: crypto.randomUUID() };
    }
    if (intent === 'unshare') {
      return { sql: '', name: '', notice: `已撤销 ${name} 对 ${await unshareSandboxTable(member, name, email)} 的分享` };
    }
    // 主人提前删除：只有自己的表能删，别人的表与已删的表 404（WorkbenchError 带状态），湖里的数据由入队的 sandbox.expire 随后清理
    if (intent === 'drop') {
      await dropSandboxTable(member, name);
      return { sql: '', name: '', notice: formatServer(await getLocale(request), msg('已删除沙箱表 {name}，分享一并撤销，湖里的数据随后清理', { name })) };
    }
    return { sql, name, result: await runQuery(member, sql, request.signal), conversationId };
  } catch (e) {
    if (e instanceof WorkbenchError || e instanceof WorkbenchAiError || e instanceof ConversationError) {
      // email 带回去：分享失败时输入框 defaultValue 把刚填的邮箱填回去，方便修改
      return data({ sql, name, intent, request: need, error: await errorTextFor(request, e), conversationId, email }, { status: e.status });
    }
    throw e;
  }
}

const dateTime = (d: Date | string) => new Date(d).toLocaleString('zh-CN', { hour12: false });
// 列表里用的短格式：沙箱表 7 天就过期，不需要年份（形如 11/29 14:03）
const shortDateTime = (d: Date | string) =>
  new Date(d).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });

const ERROR_TITLES: Record<string, string> = {
  draft: 'AI 没有起草 SQL', interpret_preview: 'AI 没有解读结果', interpret: 'AI 没有解读结果',
  save: '沙箱表没有保存', share: '没有分享', unshare: '没有撤销分享', drop: '沙箱表没有删除',
};

/** 目录树的四节：标题与说明 */
const CATALOG_SECTIONS: { key: Exclude<keyof WorkbenchCatalog, 'raw'>; title: string; empty: string }[] = [
  { key: 'silver', title: '标准层 silver', empty: '还没有标准层表' },
  { key: 'gold', title: '结果层 gold', empty: '还没有结果层表' },
  { key: 'mine', title: '我的沙箱', empty: '还没有沙箱表' },
  { key: 'shared', title: '分享给我的', empty: '没有人分享表给你' },
];

/** 租户没打开「发送脱敏样本」时的说明：分析师打不开「模型服务」页，所以请租户管理员去开，链接只是辅助 */
function SamplesOff() {
  return (
    <p className="text-sm text-slate-500" data-interpret-samples="off">
      本次没有发送样本行。如需让 AI 参考脱敏后的样本行，请租户管理员在<Link to="/model-provider" className="mx-0.5 underline">「模型服务」</Link>页打开「发送脱敏样本」。
    </p>
  );
}

/** 左侧目录树：schema → 表（行数、位置）→ 字段（类型）；点表名调用 onInsert 插入引用 */
function CatalogTree({ catalog, error, onInsert }: { catalog: WorkbenchCatalog | null; error?: string; onInsert: (ref: string) => void }) {
  return (
    <aside className="space-y-3 self-start rounded-2xl border bg-white p-4 text-sm shadow-sm" data-catalog-tree>
      <h2 className="text-base font-semibold">目录</h2>
      {!catalog ? <p className="flex items-start gap-1 text-red-600"><CircleAlert className="size-4 shrink-0" />{error}</p> : CATALOG_SECTIONS.map(({ key, title, empty }) => (
        <details key={key} open className="group/section" data-section={key}>
          <summary className="flex cursor-pointer list-none items-center gap-1 font-medium">
            <ChevronRight className="size-4 transition-transform group-open/section:rotate-90" />
            {title}<span className="text-slate-400">{catalog[key].length}</span>
          </summary>
          {catalog[key].length === 0 ? <p className="py-1 pl-5 text-slate-400">{empty}</p> : (
            <ul className="space-y-1 py-1 pl-3">
              {catalog[key].map(t => <CatalogTableItem key={t.ref} table={t} onInsert={onInsert} />)}
            </ul>
          )}
        </details>
      ))}
      {catalog && <RawSection sources={catalog.raw} onInsert={onInsert} />}
      <span hidden data-catalog-end />
    </aside>
  );
}

/** 原始层：每个数据源一组回放后当前状态的视图；没挂载的数据源给出原因 */
function RawSection({ sources, onInsert }: { sources: RawCatalogSource[]; onInsert: (ref: string) => void }) {
  return (
    <details open className="group/section" data-section="raw">
      <summary className="flex cursor-pointer list-none items-center gap-1 font-medium">
        <ChevronRight className="size-4 transition-transform group-open/section:rotate-90" />
        原始层<span className="text-slate-400">{sources.length}</span>
      </summary>
      {sources.length === 0 ? <p className="py-1 pl-5 text-slate-400">还没有数据源</p> : (
        <ul className="space-y-1 py-1 pl-3">
          {sources.map(source => (
            <li key={source.name} data-raw-source={source.name}>
              {/* 数据源多时默认折叠，点名字展开；没挂载的默认展开，原因不被藏起来 */}
              <details className="group/source" open={source.error ? true : undefined}>
                <summary className="flex cursor-pointer list-none items-center gap-1 text-slate-600">
                  <ChevronRight className="size-3.5 shrink-0 text-slate-400 transition-transform group-open/source:rotate-90" />
                  <Database className="size-3.5 shrink-0 text-slate-500" />{source.name}
                  {!source.error && <span className="ml-auto shrink-0 text-xs text-slate-400">{`${source.tables.length} 张表`}</span>}
                </summary>
                {source.error ? <p className="flex items-start gap-1 pl-5 text-xs text-red-600" data-raw-error><CircleAlert className="size-3.5 shrink-0" />{source.error}</p> : source.tables.length === 0
                  ? <p className="pl-5 text-xs text-slate-400">还没有同步的表</p>
                  : (
                    <ul className="space-y-1 py-1 pl-3">
                      {source.tables.map(t => <CatalogTableItem key={t.ref} table={t} onInsert={onInsert} />)}
                    </ul>
                  )}
              </details>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

/** 目录树里的一张表；原始层视图没有行数与位置 */
function CatalogTableItem({ table, onInsert }: { table: CatalogEntry | RawCatalogSource['tables'][number]; onInsert: (ref: string) => void }) {
  const rows = 'rows' in table ? table.rows : undefined;
  const location = 'location' in table ? table.location : undefined;
  return (
    <li>
      <details className="group/table">
        <summary className="flex cursor-pointer list-none items-center gap-1">
          <ChevronRight className="size-3.5 shrink-0 text-slate-400 transition-transform group-open/table:rotate-90" />
          <Table2 className="size-3.5 shrink-0 text-slate-500" />
          {/* 只插入引用，不展开 */}
          <button
            type="button" title={`插入 ${table.ref}`} data-ref={table.ref} data-rows={rows}
            onClick={e => { e.preventDefault(); onInsert(table.ref); }}
            className="truncate font-mono text-left hover:text-primary hover:underline"
          >{table.name}</button>
          {rows !== undefined && <span className="ml-auto shrink-0 text-xs text-slate-400">{`${rows.toLocaleString('zh-CN')} 行`}</span>}
        </summary>
        <div className="space-y-1 py-1 pl-8 text-xs">
          <p className="break-all font-mono text-slate-500">{table.ref}</p>
          {location && <p className="break-all font-mono text-slate-400" title="数据文件所在目录">{location}</p>}
          <ul>
            {table.columns.map(c => (
              <li key={c.name} className="flex gap-2 font-mono"><span className="truncate">{c.name}</span><span className="ml-auto shrink-0 text-slate-400">{c.type}</span></li>
            ))}
          </ul>
        </div>
      </details>
    </li>
  );
}

const cell = (v: unknown) => (v === null || v === undefined ? 'NULL' : typeof v === 'object' ? JSON.stringify(v) : String(v));

export default function Workbench({ loaderData, actionData }: Route.ComponentProps) {
  const { email, nav, maxRows, timeoutSeconds, sandbox, sandboxTables, sharedWithMe, ttlDays, maxRequest, catalog, catalogError, initialSql, canDraft } = loaderData;
  const sqlBox = useRef<SqlEditorHandle>(null);
  /** 在光标处插入表的引用（替换选中的文字） */
  const insertRef = (ref: string) => sqlBox.current?.insert(ref);
  const schema = useMemo(() => (catalog ? completionSchema(catalog) : {}), [catalog]);
  const navigation = useNavigation();
  const t = useT();
  const running = navigation.state === 'submitting';
  const drafting = running && navigation.formData?.get('intent') === 'draft';
  const result = actionData && 'result' in actionData ? actionData.result : null;
  const saved = actionData && 'saved' in actionData ? actionData.saved : null;
  const notice = actionData && 'notice' in actionData ? actionData.notice : null;
  const draftId = actionData && 'draftId' in actionData ? actionData.draftId : null;
  /** 一词多义先停下（#1626）时待选的歧义词与候选，起草区下方列出；缺必备口径（#1672）时待补的词与原因一起回来；
   *  stale（#1627）是点选的口径伪造或过期，400 时与候选一起回来 */
  const ambiguity = actionData && 'ambiguity' in actionData ? actionData.ambiguity : null;
  const missing = actionData && 'missing' in actionData ? actionData.missing ?? null : null;
  const supplied = actionData && 'supplies' in actionData ? actionData.supplies : undefined;
  const stale = actionData && 'stale' in actionData ? actionData.stale : null;
  // 停下块的用法提示按缺什么说：两个都缺说全，只缺一个各说各的
  let holdHint = t('选好每个词的口径后再点「AI 起草」');
  if (missing) holdHint = ambiguity ? t('选好每个词的口径、补上缺的定义后再点「AI 起草」') : t('补上缺的定义后再点「AI 起草」');
  const shareId = actionData && 'shareId' in actionData ? actionData.shareId : null;
  const preview = actionData && 'preview' in actionData ? actionData.preview : null;
  const interpretation = actionData && 'interpretation' in actionData ? actionData.interpretation : null;
  const catalogTruncated = actionData && 'catalogTruncated' in actionData && actionData.catalogTruncated;
  /** 模型起草时所做的口径假设（模型原文，不翻译） */
  const draftNotes = actionData && 'notes' in actionData ? actionData.notes ?? [] : [];
  /** 这个页面上的解读存进的助手对话，表单里一直带着 */
  const conversationId = actionData && 'conversationId' in actionData ? actionData.conversationId ?? '' : '';
  const conversationField = conversationId && <input type="hidden" name="conversationId" value={conversationId} />;
  return (
    <AppShell email={email} nav={nav}>
      <PageHeader
        title="查询"
        description={`对本租户的标准层 silver、结果层 gold、自己的沙箱 ${sandbox} 与原始层视图（数据源名.表名，敏感列是哈希）执行只读 SQL（SELECT / WITH、DESCRIBE、SHOW、SUMMARIZE、EXPLAIN），最多显示 ${maxRows.toLocaleString('zh-CN')} 行，超过 ${timeoutSeconds} 秒自动中断。每次查询都记入审计日志。`}
      />

      <div className="grid items-start gap-6 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <CatalogTree catalog={catalog} error={catalogError} onInsert={insertRef} />
        <div className="min-w-0 space-y-6">
          <Form method="post" action="/workbench" className="space-y-3 rounded-2xl border bg-white p-6 shadow-sm">
            {conversationField}
            <label htmlFor="sql" className="text-sm font-medium">SQL</label>
            {catalogTruncated && (
              <p className="text-sm text-slate-500" data-catalog-truncated>{t('目录太长，AI 起草时只看到了部分表（优先保留 silver 和数据源原始表）')}</p>
            )}
            {draftNotes.length > 0 && (
              <div className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm" data-draft-notes>
                <p className="flex items-center gap-1 font-medium text-amber-700"><Sparkles className="size-4" />{t('AI 的口径假设')}</p>
                <ul className="list-disc space-y-0.5 pl-5 text-slate-700">{draftNotes.map((n, i) => <li key={i}>{n}</li>)}</ul>
              </div>
            )}
            {/* defaultValue 只在挂载时生效：起草后或从侧栏打开 ?sql= 时换 key，让编辑框重新挂载、填入 SQL */}
            <SqlEditor
              key={draftId ?? `sql:${initialSql}`}
              id="sql" name="sql" ref={sqlBox} defaultValue={actionData?.sql ?? initialSql} schema={schema} running={running}
              placeholder={'SELECT * FROM silver.customer LIMIT 100\n-- 结果层的表名带横线，要加引号：gold."rfm__<任务 ID>"'}
            />
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={running}>{running && !drafting ? '执行中…' : '执行'}</Button>
              {/* 发起新的导航会中止进行中的提交，服务端随之中断查询 */}
              {running && <Button asChild variant="outline"><Link to="/workbench" replace>取消</Link></Button>}
              <span className="text-sm text-slate-400">Ctrl / ⌘ + Enter 执行；同一租户同时只能运行一个查询。</span>
            </div>
            <div className="space-y-2 border-t pt-3">
              <Label htmlFor="request">AI 起草</Label>
              <textarea
                id="request" name="request" rows={2} maxLength={maxRequest} defaultValue={actionData && 'request' in actionData ? actionData.request : ''}
                placeholder="用自然语言写下要查什么，如：每个城市的客户数"
                className="w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
              />
              <div className="flex flex-wrap items-center gap-3">
                <Button type="submit" name="intent" value="draft" variant="outline" disabled={running}>{drafting ? '起草中…' : 'AI 起草'}</Button>
                <span className="text-sm text-slate-400">会把需求与你能读的表名、字段名发给模型服务（不发数据）；起草的 SQL 替换编辑框里的内容，不会执行。</span>
              </div>
              {stale && <p className="flex items-center gap-1 text-sm text-red-600" data-stale><CircleAlert className="size-4" />{t('所选口径已失效或不在候选里，请重新选择')}</p>}
              {/* 歧义或缺定义任一存在就列出（#1672）：缺定义只有输入框时也渲染同一个提示块 */}
              {(ambiguity || missing) && (
                <DraftAmbiguity
                  ambiguity={ambiguity} missing={missing ?? undefined} supplies={supplied} canDraft={canDraft} select
                  hint={holdHint}
                />
              )}
              {draftId && <p className="flex items-center gap-1 text-sm text-amber-600" data-drafted><Sparkles className="size-4" />已填入 AI 起草的 SQL，请核对后点「执行」。</p>}
            </div>
            <div className="flex flex-wrap items-center gap-3 border-t pt-3">
              <Label htmlFor="name">保存为沙箱表</Label>
              <Input
                id="name" name="name" defaultValue={actionData?.name ?? ''} placeholder="表名，如 top_customers" spellCheck={false}
                className="w-64 font-mono"
              />
              <Button type="submit" name="intent" value="save" variant="outline" disabled={running}>保存</Button>
              <span className="text-sm text-slate-400">{`把 SELECT 的结果存为 ${sandbox}.<表名>，同名表覆盖，${ttlDays} 天后过期。`}</span>
            </div>
          </Form>

          {saved && (
            <Alert role="status" data-sandbox-saved>
              <CheckCircle2 className="text-emerald-600" />
              <AlertTitle>{`已保存沙箱表 ${saved.name}`}</AlertTitle>
              <AlertDescription>{`${saved.rowCount.toLocaleString('zh-CN')} 行，${dateTime(saved.expiresAt)} 过期。`}</AlertDescription>
            </Alert>
          )}

          {notice && (
            <Alert role="status" data-sandbox-shared>
              <CheckCircle2 className="text-emerald-600" />
              <AlertTitle>{notice}</AlertTitle>
            </Alert>
          )}

          {actionData && 'error' in actionData && (
            <Alert variant="destructive" role="alert">
              <CircleAlert />
              <AlertTitle>{ERROR_TITLES[actionData.intent] ?? '查询没有完成'}</AlertTitle>
              <AlertDescription>{actionData.error}</AlertDescription>
            </Alert>
          )}

          {preview && (
            <div className="space-y-3 rounded-2xl border bg-white p-6 shadow-sm" data-interpret="confirm">
              <h2 className="flex items-center gap-1 text-base font-semibold"><Sparkles className="size-4 text-amber-600" />请 AI 解读</h2>
              <p className="text-sm">
                {preview.samples ? `将发送前 ${preview.rows} 行的这些列：` : '只发送 SQL、列名与类型、行数和这些列的统计，不发送样本行：'}
                <span className="font-mono" data-interpret-sent>{preview.sent.join('、') || '（没有）'}</span>
              </p>
              <p className="text-sm text-slate-500">
                已剔除（系统列、名字像敏感字段的列、取值是哈希的列）：
                <span className="font-mono" data-interpret-dropped>{preview.dropped.join('、') || '（没有）'}</span>
              </p>
              {!preview.samples && <SamplesOff />}
              <Form method="post" action="/workbench" className="flex flex-wrap items-center gap-3">
                <input type="hidden" name="sql" value={actionData?.sql ?? ''} />
                <input type="hidden" name="confirmed" value="1" />
                {conversationField}
                <Button type="submit" name="intent" value="interpret" disabled={running || preview.sent.length === 0}>
                  {running && navigation.formData?.get('intent') === 'interpret' ? '解读中…' : '确认发送'}
                </Button>
                <span className="text-sm text-slate-400">{`确认后会重新执行这条 SQL，把上面这些列${preview.samples ? '' : '的统计'}发给模型服务；解读只谈聚合规律，不点名个人。`}</span>
              </Form>
            </div>
          )}

          {interpretation && (
            <div className="space-y-3 rounded-2xl border bg-white p-6 shadow-sm" data-interpret="result">
              <h2 className="flex items-center gap-1 text-base font-semibold"><Sparkles className="size-4 text-amber-600" />AI 解读</h2>
              <p className="whitespace-pre-wrap text-sm">{interpretation.text}</p>
              {interpretation.unverified.length > 0 && (
                <p className="text-sm text-amber-600" data-interpret="unverified">
                  {t('以下数字在结果里找不到出处，请核对：{numbers}', { numbers: interpretation.unverified.join('、') })}
                </p>
              )}
              <p className="text-sm text-slate-400">
                {`${interpretation.samples ? `依据前 ${interpretation.rows} 行的 ` : `依据 ${interpretation.rows} 行结果的结构与统计（没有发送样本行）：`}${interpretation.columns.join('、')}${interpretation.dropped.length ? `；已剔除 ${interpretation.dropped.join('、')}` : ''}。AI 的解读可能有误，请核对。已存进 AI 助手的「历史对话」。`}
              </p>
              {!interpretation.samples && <SamplesOff />}
            </div>
          )}

          {result && (
            <div className="space-y-3 rounded-2xl border bg-white p-6 shadow-sm" data-workbench-result>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-slate-500">
                  {`${result.rows.length.toLocaleString('zh-CN')} 行，耗时 ${result.durationMs} 毫秒`}
                  {result.truncated && (
                    <span className="ml-2 inline-flex items-center gap-1 text-amber-600" data-truncated>
                      <AlertTriangle className="size-4" />{`结果超过 ${maxRows.toLocaleString('zh-CN')} 行，只显示前 ${maxRows.toLocaleString('zh-CN')} 行`}
                    </span>
                  )}
                </p>
                <Form method="post" action="/workbench">
                  <input type="hidden" name="sql" value={actionData?.sql ?? ''} />
                  {conversationField}
                  <Button type="submit" name="intent" value="interpret_preview" variant="outline" size="sm" disabled={running}>
                    <Sparkles />请 AI 解读
                  </Button>
                </Form>
              </div>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      {result.columns.map((c, i) => <TableHead key={i} title={c.type}>{c.name}</TableHead>)}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {result.rows.map((row, i) => (
                      <TableRow key={i}>
                        {row.map((v, j) => <TableCell key={j} className="font-mono">{cell(v)}</TableCell>)}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}

          <div className="space-y-3 rounded-2xl border bg-white p-6 shadow-sm" data-sandbox-tables>
            <h2 className="text-base font-semibold">我的沙箱表</h2>
            {sandboxTables.length === 0 ? (
              <p className="text-sm text-slate-500">{`还没有沙箱表。执行 SELECT 前填上表名并点「保存」，结果会存进 ${sandbox}，可以在查询里读。`}</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="min-w-[16rem]">表名</TableHead>
                    <TableHead>行数</TableHead>
                    <TableHead>{t('保存 / 过期')}</TableHead>
                    <TableHead>分享给</TableHead>
                    <TableHead className="text-right">{t('操作')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sandboxTables.map(table => (
                    <TableRow key={table.name}>
                      {/* 单元格默认不换行，整串全名太长会把表名左侧截掉：一行认表用的表名、一行查询里要用的全名，都允许换行；列给足宽度，长表名一行放下 */}
                      <TableCell className="min-w-[16rem] whitespace-normal">
                        <div className="break-all font-mono">{table.name}</div>
                        <div className="break-all font-mono text-xs text-slate-400">{`${sandbox}.${table.name}`}</div>
                      </TableCell>
                      <TableCell>{table.rowCount.toLocaleString('zh-CN')}</TableCell>
                      {/* 保存与过期合成一格上下两行（表头标明先后，第二行灰色是过期），给表名列腾宽度。
                          1200px 时这一格只有约 97px：时间后面不再带「保存」「过期」字样，否则要么拆词折行、要么挤压表名列 */}
                      <TableCell>
                        <div>{shortDateTime(table.createdAt)}</div>
                        <div className="text-slate-500">{shortDateTime(table.expiresAt)}</div>
                      </TableCell>
                      <TableCell className="space-y-2 whitespace-normal">
                        {table.sharedWith.map(member => (
                          <Form method="post" action="/workbench" key={member} className="flex items-center gap-2">
                            <input type="hidden" name="name" value={table.name} />
                            <input type="hidden" name="email" value={member} />
                            <span>{member}</span>
                            <Button type="submit" name="intent" value="unshare" variant="outline" size="sm">撤销</Button>
                          </Form>
                        ))}
                        {/* 分享成功（shareId 每次都不同）时换 key 重新挂载、清空邮箱；失败时 key 回到 'share'，defaultValue 把刚填的邮箱填回去（不开 JS 整页刷新时同样成立） */}
                        <Form method="post" action="/workbench" key={shareId ?? 'share'} className="flex flex-wrap items-center gap-2">
                          <input type="hidden" name="name" value={table.name} />
                          <Input
                            name="email" type="email" required placeholder="成员邮箱" aria-label={`把 ${table.name} 分享给`} className="h-8 w-40"
                            defaultValue={actionData && 'error' in actionData && actionData.intent === 'share' && actionData.name === table.name ? actionData.email : ''}
                          />
                          <Button type="submit" name="intent" value="share" variant="outline" size="sm">分享</Button>
                        </Form>
                      </TableCell>
                      <TableCell className="text-right">
                        {/* 危险操作：destructive 加确认（项目里没有对话框组件，照 members / api-keys 的 confirm() 写法） */}
                        <Form
                          method="post"
                          onSubmit={e => { if (!confirm(t('确定删除沙箱表「{name}」？分享会一并撤销，湖里的数据随后清理。', { name: table.name }))) e.preventDefault(); }}
                        >
                          <input type="hidden" name="name" value={table.name} />
                          <Button type="submit" name="intent" value="drop" variant="destructive" size="sm">{t('删除')}</Button>
                        </Form>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            <p className="text-sm text-slate-400">只能分享给本租户有沙箱权限的成员（查看者除外）。对方只能读，不能改，表过期后分享随之失效。</p>
          </div>

          <div className="space-y-3 rounded-2xl border bg-white p-6 shadow-sm" data-shared-with-me>
            <h2 className="text-base font-semibold">分享给我的</h2>
            {sharedWithMe.length === 0 ? (
              <p className="text-sm text-slate-500">还没有人分享沙箱表给你。别人分享后，表会列在这里，可以在查询里只读。</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>主人</TableHead>
                    <TableHead className="min-w-[16rem]">表名</TableHead>
                    <TableHead>过期时间</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sharedWithMe.map(t => (
                    <TableRow key={`${t.schema}.${t.name}`}>
                      <TableCell>{t.owner}</TableCell>
                      {/* 与「我的沙箱表」同样处理：一行表名、一行查询里要用的全名，都允许换行；列给足宽度，过期时间用短格式 */}
                      <TableCell className="min-w-[16rem] whitespace-normal">
                        <div className="break-all font-mono">{t.name}</div>
                        <div className="break-all font-mono text-xs text-slate-400">{`${t.schema}.${t.name}`}</div>
                      </TableCell>
                      <TableCell>{shortDateTime(t.expiresAt)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        </div>
      </div>
    </AppShell>
  );
}
