// app/routes/quality.tsx —— 数据质量（有 sources:read 的成员）：本租户最近的内置断言结果（来自 silver._assertion_runs）与隔离区里不合格行的样本（silver._quarantine），
// 以及最近一次成功打通里连了太多源记录的匹配值（只有加盐哈希、记录数与数据源名，见 ADR-0039）。有 sources:write 的成员可以把其中的值标为不参与匹配、
// 或撤销：写平台表、记审计，并在同一个事务里入队一次强制重算打通的合并；页面列出已标记的值（哈希、标记人、时间）。
// 合并时映射的自定义断言也记在 silver._assertion_runs，显示为「自定义：<字段> <检查>」。每次请求只读挂载本租户的数据湖读取；样本只来自标准层，敏感字段只有哈希。失败的 error 断言标红，warn 标琥珀色。
// ?task=<任务 ID> 只看这一次任务的记录（#838，不是 UUID 时忽略），隔离区每行还显示来源映射「源 · 表 → 实体」并链到映射详情页
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { data, Form, Link, useNavigation } from 'react-router';
import type { Route } from './+types/quality';
import { can, requirePermission } from '~/.server/access';
import { errorTextFor } from '~/.server/i18n';
import { excludeValue, ExclusionError, includeValue, listExcludedValues } from '~/.server/identity-exclusions';
import { latestIdentitySummary } from '~/.server/merges';
import { navFor } from '~/.server/nav';
import { HOT_VALUE_THRESHOLD } from '~/.server/pipeline/identity-engine';
import { ASSERTION_LABELS, describeCustom, SAMPLE_LIMIT, type AssertionLevel, type AssertionResult } from '~/.server/pipeline/assertions';
import { latestResultCheck, mappingLabels, QUALITY_QUARANTINE, QUALITY_RUNS, readQuality } from '~/.server/quality';
import { listSources } from '~/.server/sources';
import { UUID } from '~/.server/tenants';
import { useT } from '~/lib/i18n';
import { AppShell } from '~/components/app-shell';
import { PageHeader } from '~/components/page-header';
import { StatTile } from '~/components/stat-tile';
import { Alert, AlertTitle } from '~/components/ui/alert';
import { Button } from '~/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '~/components/ui/table';

export function meta({}: Route.MetaArgs) {
  return [{ title: '数据质量 · CRM 数据分析平台' }];
}

export async function loader({ request }: Route.LoaderArgs) {
  const member = await requirePermission(request, 'sources:read');
  // ?task=<任务 ID> 只看这一次任务（#838）；不是 UUID 时忽略，当作没有筛选
  const task = new URL(request.url).searchParams.get('task');
  const taskFilter = task && UUID.test(task) ? task : null;
  const { runs, quarantine } = await readQuality(member.tenant.id, { taskId: taskFilter ?? undefined });
  // 「最近一次」按每个结果层任务（每个定义、每个模板任务）最近一次运行汇总（#1329），不只看最后完成的一个：
  // 合并任务的自定义断言也写运行记录，error 失败时还会回滚、不留记录，所以只数结果层任务
  const check = await latestResultCheck(member.tenant.id);
  const latest = check?.assertions ?? [];
  // 结果里的 sources 是数据源 ID（工作进程不读平台库），在这里换成名字；删掉的数据源照旧显示 ID
  const [identity, sources, excluded, mappingNames] = await Promise.all([
    latestIdentitySummary(member.tenant.id), listSources(member), listExcludedValues(member.tenant.id),
    mappingLabels(member.tenant.id, quarantine.flatMap(q => (q.mappingId ? [q.mappingId] : []))),
  ]);
  const names = new Map(sources.map(s => [s.id, s.name]));
  const hot = (identity?.hot ?? []).map(h => ({ rule: h.rule, hash: h.hash, records: h.records, sources: h.sources.map(id => names.get(id) ?? id) }));
  return {
    email: member.email,
    nav: navFor(member),
    canWrite: can(member.role, 'sources:write'),
    runs,
    /** 隔离区行的来源映射：ID 与显示名（映射已删除时 mappingLabel 为 null，页面只显 ID） */
    quarantine: quarantine.map(q => ({ ...q, mappingLabel: q.mappingId ? mappingNames.get(q.mappingId) ?? null : null })),
    /** 按任务筛选时的任务 ID；null 表示未筛选 */
    taskFilter,
    labels: labelsFor(runs.flatMap(r => r.assertions).map(a => a.name)),
    /** 最近一次成功打通的热值；还没成功打通过时为 null */
    hot: identity ? hot : null,
    hotThreshold: HOT_VALUE_THRESHOLD,
    /** 不参与匹配的值；标记人已被移除时 createdBy 为 null */
    excluded: excluded.map(e => ({ ...e, createdAt: e.createdAt.toISOString() })),
    limits: { runs: QUALITY_RUNS, quarantine: QUALITY_QUARANTINE, sample: SAMPLE_LIMIT },
    latest: {
      /** 「最近一次」统计覆盖的结果层任务数（每个任务键各取最近一次运行） */
      tasks: check?.tasks ?? 0,
      /** 有 error / warn 级失败断言的任务里各自最近完成的一个：两格提示各链到它的 ?task= 筛选（#1363） */
      failedErrorTaskId: check?.failedErrorTaskId,
      failedWarnTaskId: check?.failedWarnTaskId,
      errors: failedChecks(latest, 'error'),
      warns: failedChecks(latest, 'warn'),
    },
  };
}

/**
 * 标记（exclude）或撤销（include）一个不参与匹配的值（identity-exclusions.ts 检查权限、校验 hot，并在同一个事务里入队合并）。
 * 没做成时把原因与状态码交给页面，其余错误（如无权限的 403 响应）照常抛出
 */
export async function action({ request }: Route.ActionArgs) {
  const member = await requirePermission(request, 'sources:write');
  const form = await request.formData();
  const hash = String(form.get('hash') ?? '');
  try {
    switch (form.get('intent')) {
      case 'exclude':
        await excludeValue(member, hash);
        return { error: null, notice: '已标为不参与匹配，已排队一次合并，打通完成后这些记录各自成组。' };
      case 'include':
        await includeValue(member, hash);
        return { error: null, notice: '已撤销，已排队一次合并重新打通。' };
      default:
        return data({ error: '未知操作', notice: null }, { status: 400 });
    }
  } catch (e) {
    if (e instanceof ExclusionError) return data({ error: await errorTextFor(request, e), notice: null }, { status: e.status });
    throw e;
  }
}

/**
 * 某级别不合格的断言条数。内置断言按任务读到的实体跑，同一次刷新里读同一实体的多个任务会各报一遍同一条断言，
 * 所以按 (level, name, entity) 去重：一条断言在任一任务的最近一次运行里失败就算 1，不随扇出的任务数放大（#1329）
 */
const failedChecks = (assertions: AssertionResult[], level: AssertionLevel) =>
  new Set(assertions.filter(a => a.level === level && a.failed > 0).map(a => `${a.level}\u0000${a.name}\u0000${a.entity}`)).size;

/** 内置断言的中文名，加上运行记录里映射自定义断言（custom:<字段>:<检查>）现转的中文名 */
const labelsFor = (names: string[]): Record<string, string> => ({
  ...ASSERTION_LABELS,
  ...Object.fromEntries(names.filter(n => n.startsWith('custom:')).map(n => [n, describeCustom(n)])),
});

const time = (iso: string) => new Date(iso).toLocaleString('zh-CN');

/** 级别的文字与失败时的状态色 */
const LEVELS: Record<AssertionLevel, { text: string; tone: string }> = {
  error: { text: '阻断', tone: 'text-red-600' },
  warn: { text: '告警', tone: 'text-amber-600' },
};

function Failed({ level, children }: { level: AssertionLevel; children: React.ReactNode }) {
  return <span className={`inline-flex items-center gap-1 ${LEVELS[level].tone}`}><AlertTriangle className="size-4" />{children}</span>;
}

function Outcome({ level, failed }: { level: AssertionLevel; failed: number }) {
  if (!failed) return <span className="inline-flex items-center gap-1 text-emerald-600"><CheckCircle2 className="size-4" />通过</span>;
  return <Failed level={level}>{failed} 行不合格</Failed>;
}

/** 提交一个哈希的标记或撤销 */
function HashAction({ intent, hash, children }: { intent: 'exclude' | 'include'; hash: string; children: React.ReactNode }) {
  const submitting = useNavigation().state === 'submitting';
  return (
    <Form method="post">
      <input type="hidden" name="intent" value={intent} />
      <input type="hidden" name="hash" value={hash} />
      <Button type="submit" variant="outline" size="sm" disabled={submitting} data-intent={intent}>{children}</Button>
    </Form>
  );
}

export default function Quality({ loaderData, actionData }: Route.ComponentProps) {
  const { email, nav, canWrite, runs, quarantine, taskFilter, hot, hotThreshold, excluded, labels, limits, latest } = loaderData;
  const t = useT();
  const label = (name: string) => labels[name] ?? name;
  const isExcluded = (hash: string) => excluded.some(e => e.hash === hash);
  // 「最近一次」两个统计各自的提示：写统计覆盖了几个结果层任务；该级别有失败任务时链到其中最新的一个，只看它的断言与隔离区（#1363，
  // 两格不能共用同一个元素：失败数为 0 的一格只写任务数、不带链到另一级别失败任务的「查看样本」）
  const latestHint = (failedTaskId?: string) => latest.tasks ? (
    <>
      {t('{tasks, plural, other {覆盖 # 个结果层任务}}', { tasks: latest.tasks })}
      {failedTaskId && <>，<Link className="underline" to={`/quality?task=${failedTaskId}`}>{t('查看样本')}</Link></>}
    </>
  ) : t('还没有运行记录');
  return (
    <AppShell email={email} nav={nav}>
      <PageHeader title="数据质量" description="结果层任务计算前对标准层做的内置检查，以及合并时映射里写的自定义断言。阻断级失败时任务不产出新快照（自定义断言则是这个映射合并失败），告警级只记录；不合格行的样本放在隔离区，敏感字段只有哈希。" />

      {taskFilter && (
        <p className="text-sm text-slate-500" data-task-filter>
          只看任务 <span className="font-mono text-xs">{taskFilter}</span>。<Link to="/quality" className="text-slate-900 underline">看全部</Link>
        </p>
      )}

      <div className="grid gap-4 sm:grid-cols-3">
        <StatTile label="最近一次阻断失败" value={latest.errors} tone={latest.errors ? 'text-red-600' : undefined} hint={latestHint(latest.failedErrorTaskId)} />
        <StatTile label="最近一次告警" value={latest.warns} tone={latest.warns ? 'text-amber-600' : undefined} hint={latestHint(latest.failedWarnTaskId)} />
        <StatTile label="隔离区样本" value={quarantine.length} hint={`最近 ${limits.quarantine} 行`} />
      </div>

      {actionData?.error && <Alert variant="destructive" role="alert"><AlertTitle>{actionData.error}</AlertTitle></Alert>}
      {actionData?.notice && <Alert role="status"><CheckCircle2 /><AlertTitle>{actionData.notice}</AlertTitle></Alert>}

      {hot?.length ? (
        <div className="rounded-2xl border border-amber-200 bg-white p-6 shadow-sm" data-hot-values>
          <h2 className="mb-1 inline-flex items-center gap-2 text-lg font-semibold text-amber-700"><AlertTriangle className="size-5" />身份打通：一个值连了太多记录</h2>
          <p className="mb-4 text-sm text-slate-500">最近一次打通里，下面的匹配值各连了 {hotThreshold} 条以上源记录，可能是占位号或代填号，会把不相干的人合成一个统一消费者。{canWrite ? '确认是这类值时可以标为不参与匹配：之后的打通里只靠它相连的记录各自成组，标错了可以撤销。' : '有修改数据源权限的成员可以把它标为不参与匹配。'}</p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>匹配字段</TableHead>
                <TableHead>哈希</TableHead>
                <TableHead>记录数</TableHead>
                <TableHead>数据源</TableHead>
                {canWrite && <TableHead />}
              </TableRow>
            </TableHeader>
            <TableBody>
              {hot.map(h => (
                <TableRow key={`${h.rule}-${h.hash}`} data-hot-hash={h.hash}>
                  <TableCell>{h.rule}</TableCell>
                  <TableCell className="font-mono text-xs" title={h.hash}>{h.hash.slice(0, 16)}…</TableCell>
                  <TableCell>{h.records.toLocaleString('zh-CN')}</TableCell>
                  <TableCell>{h.sources.join('、')}</TableCell>
                  {canWrite && (
                    <TableCell className="text-right">
                      {isExcluded(h.hash) ? <span className="text-slate-500">已标为不参与匹配</span> : <HashAction intent="exclude" hash={h.hash}>不参与匹配</HashAction>}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        <div className="rounded-2xl border bg-white p-6 shadow-sm">
          <h2 className="mb-1 text-lg font-semibold">身份打通：一个值连了太多记录</h2>
          <p className="text-slate-500">{hot ? `没有发现一个值连了 ${hotThreshold} 条以上记录。` : '还没有成功打通过。合并 customer 映射时打通，连了太多源记录的匹配值会列在这里。'}</p>
        </div>
      )}

      {excluded.length ? (
        <div className="rounded-2xl border bg-white p-6 shadow-sm" data-excluded-values>
          <h2 className="mb-1 text-lg font-semibold">不参与匹配的值</h2>
          <p className="mb-4 text-sm text-slate-500">每次合并的身份打通都把这些值当作没有值；只靠它们相连的记录各自成组，其他字段仍能连起来的照样合并。</p>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>哈希</TableHead>
                <TableHead>标记时的记录数</TableHead>
                <TableHead>标记人</TableHead>
                <TableHead>时间</TableHead>
                {canWrite && <TableHead />}
              </TableRow>
            </TableHeader>
            <TableBody>
              {excluded.map(e => (
                <TableRow key={e.hash} data-excluded-hash={e.hash}>
                  <TableCell className="font-mono text-xs" title={e.hash}>{e.hash.slice(0, 16)}…</TableCell>
                  <TableCell>{e.records.toLocaleString('zh-CN')}</TableCell>
                  <TableCell>{e.createdBy ?? <span className="text-slate-400">已移除的成员</span>}</TableCell>
                  <TableCell className="text-slate-500">{time(e.createdAt)}</TableCell>
                  {canWrite && <TableCell className="text-right"><HashAction intent="include" hash={e.hash}>撤销</HashAction></TableCell>}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        <div className="rounded-2xl border bg-white p-6 shadow-sm" data-excluded-values>
          <h2 className="mb-1 text-lg font-semibold">不参与匹配的值</h2>
          <p className="text-slate-500">还没有。在上面的告警里把占位号、代填号这类值标为不参与匹配后，会列在这里，可以撤销。</p>
        </div>
      )}

      {runs.length ? (
        <div className="rounded-2xl border bg-white p-6 shadow-sm">
          <h2 className="mb-4 text-lg font-semibold">最近 {limits.runs} 次检查</h2>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>时间</TableHead>
                <TableHead>任务</TableHead>
                <TableHead>实体</TableHead>
                <TableHead>行数</TableHead>
                <TableHead>断言</TableHead>
                <TableHead>级别</TableHead>
                <TableHead>结果</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {runs.flatMap(run => run.assertions.map(a => (
                <TableRow key={`${run.taskId}-${run.entity}-${a.name}`} data-assertion={a.name} data-failed={a.failed > 0 ? 'true' : 'false'}>
                  <TableCell className="text-slate-500">{time(run.at)}</TableCell>
                  <TableCell className="font-mono text-xs text-slate-500">{run.taskId}</TableCell>
                  <TableCell>silver.{run.entity}</TableCell>
                  <TableCell>{run.rows.toLocaleString('zh-CN')}</TableCell>
                  <TableCell>{label(a.name)}{a.detail && <span className="ml-1 text-slate-400">（{a.detail}）</span>}</TableCell>
                  <TableCell>{LEVELS[a.level].text}</TableCell>
                  <TableCell><Outcome level={a.level} failed={a.failed} /></TableCell>
                </TableRow>
              )))}
            </TableBody>
          </Table>
        </div>
      ) : (
        <div className="rounded-2xl border bg-white p-6 text-slate-500 shadow-sm">还没有检查记录。RFM 等结果层任务运行时会先检查标准层，结果记在这里。</div>
      )}

      {quarantine.length ? (
        <div className="rounded-2xl border bg-white p-6 shadow-sm">
          <h2 className="mb-4 text-lg font-semibold">隔离区</h2>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>时间</TableHead>
                <TableHead>断言</TableHead>
                <TableHead>实体</TableHead>
                <TableHead>键</TableHead>
                <TableHead>来源映射</TableHead>
                <TableHead>行</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {quarantine.map((q, i) => (
                <TableRow key={i} data-quarantine-key={q.key}>
                  <TableCell className="text-slate-500">{time(q.at)}</TableCell>
                  <TableCell><Failed level={q.level}>{label(q.assertion)}</Failed></TableCell>
                  <TableCell>silver.{q.entity}</TableCell>
                  <TableCell className="font-mono text-xs">{q.key}</TableCell>
                  <TableCell data-quarantine-mapping={q.mappingId ?? undefined}>{q.mappingLabel
                    ? <Link to={`/mappings/${q.mappingId}`} className="hover:underline">{q.mappingLabel}</Link>
                    : <span className="font-mono text-xs text-slate-400">{q.mappingId}</span>}</TableCell>
                  <TableCell className="max-w-xl whitespace-normal break-all font-mono text-xs text-slate-500">{q.row}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : (
        <div className="rounded-2xl border bg-white p-6 text-slate-500 shadow-sm">隔离区是空的。断言失败时，每条断言最多 {limits.sample} 行不合格行的样本会放在这里。</div>
      )}
    </AppShell>
  );
}
