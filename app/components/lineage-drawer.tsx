// app/components/lineage-drawer.tsx —— 数据地图的标准层表字段抽屉：固定在右侧，列出表的行数与每个字段的说明；
// 有明细时（sources:read）每个字段再列出各映射的源表、表达式与源列，标出敏感哈希、值字典、扩展字段与兜底，兜底的附上最近一次合并的兜底统计。
// 关闭是去掉 ?node= 的链接；有明细时带「聚焦此表」链接，进入单表聚焦画布。
// 实体登记的字段带业务说明（ADR-0041）：任何角色看得到当前说明与历史（可折叠），有 definitions:draft 的成员可以编辑，清空是保存空内容；
// 有明细时每个映射来源下另有映射字段说明（这个数据源在这个字段上的特殊之处），有 sources:write 的成员可以编辑。
// 头部下面是实体的业务知识面板（ADR-0046）；每个字段行有「业务知识」链接（?field=），展开的那个字段在行后面接一个字段面板（不带说明区，说明由上面的 Note 编辑）。
// 表头另给有已发布合并组（ADR-0032）的实体一行说明：版本、存活规则与按优先级的组员映射名并链到 /merge-groups；查看者只有版本、规则与组员数（组员名里有数据源名与源表名，loader 里就不下发）。
// 源表抽屉（TableDrawer，只给 sources:read）按源列列出它影响的标准层字段、映射与表达式
import { Fragment, type ReactNode } from 'react';
import { Form, Link } from 'react-router';
import { AlertTriangle, ArrowRight, BookOpen, Focus, Lightbulb, Lock, NotebookPen, Puzzle, X } from 'lucide-react';
import type { NoteVersion } from '~/.server/business-notes';
import type { EntityEntry, FieldEntry } from '~/.server/catalog';
import type { KnowledgePanel as Panel } from '~/.server/knowledge/panel';
import { KnowledgePanel } from '~/components/knowledge-panel';
import { noteKey } from '~/lib/business-note-key';
import { fallbackText } from '~/lib/fallback';
import { useT } from '~/lib/i18n';
import type { FieldDrawer, FieldSource } from '~/lib/lineage-fields';
import type { TableImpact } from '~/lib/lineage-search';
import { Badge } from '~/components/ui/badge';
import { Button } from '~/components/ui/button';

const ASIDE = 'fixed inset-y-0 right-0 z-50 w-[28rem] max-w-full overflow-y-auto rounded-l-2xl border bg-white shadow-xl';

/** 一个字段的业务说明：当前内容（空串为没有或已清空）与每一版，从旧到新 */
export interface FieldNote { current: string; history: NoteVersion[] }

/** 抽屉里一个业务知识面板：目标、目录条目与面板内容 */
export interface DrawerKnowledge { targetId: string; system: EntityEntry | FieldEntry; panel: Panel }

/** 抽屉表头的合并组说明（最新已发布版本）：有 sources:read 时带按优先级排列的组员映射名与 /merge-groups 链接；查看者只有版本、规则与组员数 */
export type DrawerMergeGroup = { version: number; rule: string; members: string[]; href: string } | { version: number; rule: string; count: number };

/**
 * focusHref：单表聚焦画布的链接，没有 sources:read 时为 null；notes：实体登记的字段的业务说明与其各映射来源的映射字段说明，键是 noteKey（扩展字段没有）；
 * canNote / canMappingNote：能否编辑实体字段 / 映射字段的说明；noteError：上一次保存失败的说明（noteKey）、原因与提交的内容（编辑框里留着）；
 * knowledge：实体与展开字段（openField）的业务知识面板，不在目录里时为 null；fieldHref：展开某个字段（null 为收起）的链接；knowledgeError：按 targetId 取上一次面板提交的错误；
 * mergeGroup：这个实体最新已发布的合并组（没有时为 null），说明见 DrawerMergeGroup
 */
export function LineageDrawer({ drawer, closeHref, focusHref, notes, canNote, canMappingNote, noteError, knowledge, openField, fieldHref, knowledgeError, mergeGroup }: {
  drawer: FieldDrawer; closeHref: string; focusHref: string | null;
  notes: Record<string, FieldNote>; canNote: boolean; canMappingNote: boolean; noteError: { key: string; error: string; note: string } | null;
  knowledge: { entity: DrawerKnowledge | null; field: DrawerKnowledge | null };
  openField: string | null; fieldHref: (field: string | null) => string; knowledgeError: (targetId: string) => string | null;
  mergeGroup: DrawerMergeGroup | null;
}) {
  const t = useT();
  const panelOf = (k: DrawerKnowledge, hideNote = false) => (
    <KnowledgePanel compact hideNote={hideNote} panel={k.panel} system={k.system} targetId={k.targetId} error={knowledgeError(k.targetId)} />
  );
  // 实体字段的说明，或给了 mappingId 时这个映射来源下的映射字段说明；没有下发的（扩展字段、没有明细）不显示
  const noteOf = (field: string, mappingId: string | null = null) => {
    const key = noteKey(drawer.entity, field, mappingId);
    return notes[key] && (
      <Note
        entity={drawer.entity} field={field} mappingId={mappingId} note={notes[key]} canNote={mappingId ? canMappingNote : canNote}
        failure={noteError?.key === key ? noteError : null}
      />
    );
  };
  return (
    <aside data-drawer={drawer.entity} aria-label={`silver.${drawer.entity} 的字段`} className={ASIDE}>
      <div className="sticky top-0 flex items-start justify-between gap-4 border-b bg-white px-6 py-4">
        <div>
          <h2 className="font-mono text-sm font-semibold">{`silver.${drawer.entity}`}</h2>
          <p className="mt-1 text-sm text-slate-500">
            {drawer.label !== drawer.entity && <span className="mr-3">{drawer.label}</span>}
            <span data-drawer-rows={drawer.rows}>{`${drawer.rows.toLocaleString('zh-CN')} 行`}</span>
          </p>
          {mergeGroup && (
            <p data-merge-group={mergeGroup.version} className="mt-1 text-xs text-slate-500">
              {'members' in mergeGroup
                ? t('合并组 v{version} · {rule} · 组员：{members}', { version: mergeGroup.version, rule: mergeGroup.rule, members: mergeGroup.members.join(' > ') })
                : t('合并组 v{version} · {rule} · {count} 个映射', { version: mergeGroup.version, rule: mergeGroup.rule, count: mergeGroup.count })}
              {'members' in mergeGroup && (
                <Link to={mergeGroup.href} className="ml-2 text-slate-600 hover:underline">{t('查看合并组')}</Link>
              )}
            </p>
          )}
          {focusHref && (
            <Link to={focusHref} className="mt-2 inline-flex items-center gap-1 text-xs text-slate-600 hover:underline">
              <Focus className="size-3" />聚焦此表
            </Link>
          )}
        </div>
        <Close href={closeHref} />
      </div>
      {knowledge.entity && <div className="px-6 pt-4">{panelOf(knowledge.entity)}</div>}
      <ul className="divide-y px-6">
        {drawer.fields.map(f => (
          <Fragment key={f.name}>
          <li data-field={f.name} className="space-y-2 py-4">
            <div className="flex items-baseline justify-between gap-2">
              <div>
                <span className="font-mono text-xs font-semibold">{f.name}</span>
                {f.label !== f.name && <span className="ml-2 text-sm">{f.label}</span>}
              </div>
              <Link to={fieldHref(openField === f.name ? null : f.name)} preventScrollReset aria-expanded={openField === f.name} className="inline-flex shrink-0 items-center gap-1 text-xs text-slate-600 hover:underline">
                <Lightbulb className="size-3" />业务知识
              </Link>
            </div>
            {f.description && <p className="text-xs text-slate-500">{f.description}</p>}
            {noteOf(f.name)}
            {'sources' in f && f.sources.map(s => <Source key={s.mapping} source={s}>{noteOf(f.name, s.mapping)}</Source>)}
          </li>
          {/* 另起一个 <li>，不放进上面的字段行：面板里也有 <li> */}
          {openField === f.name && (
            <li data-field-knowledge={f.name} className="pb-4 pt-2">
              {knowledge.field ? panelOf(knowledge.field, true) : <p className="text-sm text-slate-500">这个字段不在语义目录里（敏感字段或系统列），没有业务知识。</p>}
            </li>
          )}
          </Fragment>
        ))}
      </ul>
      {drawer.fields.length === 0 && <p className="px-6 py-4 text-sm text-slate-500">已发布的映射还没有写入这张表的字段。</p>}
    </aside>
  );
}

/** 源表抽屉：这张源表每个被引用的列影响了哪些标准层字段 */
export function TableDrawer({ impact, closeHref }: { impact: TableImpact; closeHref: string }) {
  return (
    <aside data-table-drawer={`${impact.sourceId}:${impact.table}`} aria-label={`${impact.table} 影响的字段`} className={ASIDE}>
      <div className="sticky top-0 flex items-start justify-between gap-4 border-b bg-white px-6 py-4">
        <div>
          <h2 className="font-mono text-sm font-semibold">{impact.table}</h2>
          <p className="mt-1 text-sm text-slate-500">{`${impact.sourceName} · ${impact.columns.length} 个被引用的列`}</p>
        </div>
        <Close href={closeHref} />
      </div>
      <ul className="divide-y px-6">
        {impact.columns.map(({ column, fields }) => (
          <li key={column} data-column={column} className="space-y-2 py-4">
            <div className="font-mono text-xs font-semibold">{column}</div>
            {fields.map(f => (
              <div key={`${f.mapping}:${f.field}`} data-impact={`${column}→${f.entity}.${f.field}`} className="space-y-1.5 rounded-xl bg-slate-50 p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1 font-mono text-slate-900"><ArrowRight className="size-3 text-slate-400" />{`${f.entity}.${f.field}`}</span>
                  <Link to={`/mappings/${f.mapping}`} className="text-slate-500 hover:underline">{`映射 v${f.version}`}</Link>
                </div>
                <code className="block break-all font-mono text-slate-700">{f.expr}</code>
              </div>
            ))}
          </li>
        ))}
      </ul>
      {impact.columns.length === 0 && <p className="px-6 py-4 text-sm text-slate-500">已发布的映射没有引用这张表的列。</p>}
    </aside>
  );
}

/** 字段的业务说明、编辑表单与历史；给了 mappingId 时是这个映射的映射字段说明 */
function Note({ entity, field, mappingId, note, canNote, failure }: {
  entity: string; field: string; mappingId: string | null; note: FieldNote; canNote: boolean; failure: { error: string; note: string } | null;
}) {
  const label = mappingId ? '映射说明' : '业务说明';
  return (
    <div className="space-y-1.5">
      {note.current && (
        <p data-note={note.current} className={`whitespace-pre-wrap text-xs text-slate-700 ${mappingId ? '' : 'rounded-xl border border-slate-200 p-3'}`}>
          <span className="mr-1 inline-flex items-center gap-1 font-medium text-slate-900"><NotebookPen className="size-3" />{label}</span>
          {note.current}
        </p>
      )}
      {canNote && (
        <details open={Boolean(failure)} className="text-xs">
          <summary className="cursor-pointer text-slate-500 hover:text-slate-900">{note.current ? `编辑${label}` : `写${label}`}</summary>
          <Form method="post" preventScrollReset className="mt-2 space-y-2">
            <input type="hidden" name="intent" value="note" />
            <input type="hidden" name="entity" value={entity} />
            <input type="hidden" name="field" value={field} />
            {mappingId && <input type="hidden" name="mappingId" value={mappingId} />}
            <textarea
              name="note" rows={3} maxLength={2000} defaultValue={failure?.note ?? note.current} aria-label={`${field} 的${label}`}
              placeholder={mappingId
                ? '这个数据源在这个字段上的特殊之处，最多 2000 字；清空后保存即删除说明'
                : '这个字段在本租户的业务口径，最多 2000 字；清空后保存即删除说明'}
              className="w-full rounded-lg border border-input bg-transparent px-2.5 py-2 text-xs outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
            />
            {failure && <p role="alert" className="text-red-600">{failure.error}</p>}
            <Button type="submit" size="sm" variant="outline">保存说明</Button>
          </Form>
        </details>
      )}
      {note.history.length > 0 && (
        <details data-note-history className="text-xs text-slate-500">
          <summary className="cursor-pointer hover:text-slate-900">{`历史（${note.history.length} 版）`}</summary>
          <div className="mt-2 space-y-2">
            {[...note.history].reverse().map((v, i) => (
              <div key={`${v.at}:${i}`} data-note-version className="border-l-2 pl-2">
                <div>{`${v.by} · ${new Date(v.at).toLocaleString('zh-CN')}`}</div>
                <div className="whitespace-pre-wrap text-slate-700">{v.note || <span className="text-slate-400">（已清空）</span>}</div>
              </div>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

function Close({ href }: { href: string }) {
  return (
    <Link to={href} preventScrollReset aria-label="关闭" className="rounded-lg p-1 text-slate-500 hover:bg-slate-100">
      <X className="size-4" />
    </Link>
  );
}

/** 一个映射里这个字段从哪来；children 是映射字段说明 */
function Source({ source: s, children }: { source: FieldSource; children?: ReactNode }) {
  return (
    <div data-field-mapping={s.mapping} className="space-y-1.5 rounded-xl bg-slate-50 p-3 text-xs">
      <div className="flex items-center justify-between gap-2 text-slate-500">
        <span>{`${s.sourceName} · `}<span className="font-mono">{s.table}</span></span>
        <span>{`v${s.version}`}</span>
      </div>
      <code className="block break-all font-mono text-slate-900">{s.expr}</code>
      {s.sourceColumns.length > 0 && (
        <div className="text-slate-500">源列：<span className="font-mono">{s.sourceColumns.join('、')}</span></div>
      )}
      {(s.sensitive || s.dictionary || s.extension || s.fallback) && (
        <div className="flex flex-wrap gap-1.5">
          {s.sensitive && <Badge variant="outline"><Lock />敏感哈希</Badge>}
          {s.dictionary && <Badge variant="outline"><BookOpen />值字典</Badge>}
          {s.extension && <Badge variant="outline"><Puzzle />扩展字段</Badge>}
          {s.fallback && <Badge variant="outline">{`兜底：${s.fallback.value ?? '空'}`}</Badge>}
        </div>
      )}
      {s.fallback?.stat && (
        <div data-fallback-rows={s.fallback.stat.rows} className="flex items-start gap-1 text-amber-600">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" />
          {fallbackText('最近一次合并', s.fallback.stat)}
        </div>
      )}
      {children}
    </div>
  );
}
