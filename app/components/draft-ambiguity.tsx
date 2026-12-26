// app/components/draft-ambiguity.tsx —— 起草（#827）与一句话解析（#853）共用的歧义提示：检索（draftSearch）判出的歧义词与候选，
// 候选只放标识与名称（不放口径取值）、链到业务知识页，成员确认或改写；最后一段用法提示由调用方给（起草与解析各一句）。
// 词的默认指向生效的组不再歧义（ADR-0056）；业务知识页不能直接设默认指向，提示不写「去这里设默认」。
// select（#1627，工作台起草）：每组候选渲染成单选，字段名 choice:<词>、值是条目标识，随起草表单一起提交；
// 不加 required（起草区的「执行」「保存」在同一个表单里，漏选由服务端按过期处理）；不传 select 时保持只读的用法（定义起草页在用）。
// missing（#1672，ADR-0063）：缺必备口径的词各一个补充输入框（字段名 supply:<词>，最多 200 字，与 .server/workbench-ai 的
// MAX_SUPPLY 一致——客户端组件不能引 .server 模块），随起草表单一起提交；有 definitions:draft（canDraft）时词旁带
// 「新建业务概念」链接（/knowledge/concepts?name=<词>&definition=<已填内容>，只预填不保存），链接的 definition 跟着输入框的值变。
// supplies 是上次提交的补充内容（词 → 内容）：停下时服务端列全部缺定义的词（已补的也在），输入框与链接用它作初值回显，
// 已补的那一行不会消失，下次提交照样带上。
// ambiguity 允许为空：只有缺定义时也渲染同一个提示块（工作台起草一次列全、一次提交）
import { Fragment, useState } from 'react';
import { useT } from '~/lib/i18n';
import type { DraftAmbiguity as Ambiguity } from '~/.server/catalog/draft-search';

/** 缺的必备口径（#1672）：与 .server/catalog/missing-concepts 的 MissingTerm 同形——客户端组件不能引 .server 模块，这里自己写一份 */
export interface MissingTermView { term: string; reason: 'undefined' | 'budget' }

/** 一个缺定义的词：一行说明加补充输入框（supply:<词>），有起草权限时带「新建业务概念」链接（definition 带上已填内容，没填只带 name） */
function SupplyRow({ term, initial, canDraft }: { term: string; initial?: string; canDraft?: boolean }) {
  const t = useT();
  const [text, setText] = useState(initial ?? '');
  return (
    <div className="mt-2">
      <p className="font-medium">「{term}」{t('还没有定义')}</p>
      <div className="mt-1 flex flex-wrap items-center gap-2">
        <input
          name={`supply:${term}`} maxLength={200} value={text} onChange={e => setText(e.target.value)} data-supply={term}
          placeholder={t('补一句定义或数字，如：近一年下单 ≥ 5 次')}
          className="w-72 rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-sm outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
        />
        {canDraft && (
          <a
            className="underline underline-offset-2" data-supply-link={term}
            href={`/knowledge/concepts?${new URLSearchParams(text ? { name: term, definition: text } : { name: term })}`}
            // 空格编成 +（URLSearchParams）而不是 %20：跟 React Router 在客户端给 <Form> 算 action 的编码一致，否则预填页控制台报水合不一致（浏览器验收发现）
          >
            {t('新建业务概念')}
          </a>
        )}
      </div>
    </div>
  );
}

/** 歧义与缺定义提示块：ambiguity 的词与候选（链接到 /knowledge?item=<id>），missing 的词各一个补充输入框；select 时每组是单选 */
export function DraftAmbiguity({ ambiguity, missing, supplies, canDraft, hint, select }: {
  ambiguity?: Ambiguity | null; missing?: MissingTermView[]; supplies?: Record<string, string>; canDraft?: boolean; hint: string; select?: boolean;
}) {
  const t = useT();
  return (
    <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900" data-ambiguity>
      <p className="font-medium">{ambiguity ? t('这些词有多种理解') : t('这些业务概念还没有定义')}</p>
      {ambiguity?.groups.map(g => select ? (
        <div key={g.term} className="mt-2">
          <p className="font-medium">「{g.term}」{t('可能指')}</p>
          {/* radio 不加 required（不拦同一个表单里的「执行」「保存」）：一个都没选时提交的是这个同名隐藏空值，
              服务端核对「标识不在候选里」按过期处理（400、重新列出）；选了时 radio 的值排在后面，服务端取每个词的最后一个 */}
          <input type="hidden" name={`choice:${g.term}`} value="" />
          {g.candidates.map(c => (
            <label key={c.id} className="mt-1 flex items-center gap-2">
              <input type="radio" name={`choice:${g.term}`} value={c.id} className="size-4" />
              <span>{c.name}</span>
              <a className="underline underline-offset-2" href={`/knowledge?item=${encodeURIComponent(c.id)}`}>{t('业务知识')}</a>
            </label>
          ))}
        </div>
      ) : (
        <p key={g.term}>
          「{g.term}」可能指
          {g.candidates.map((c, i) => (
            <Fragment key={c.id}>
              {i > 0 && '、'}
              <a className="underline underline-offset-2" href={`/knowledge?item=${encodeURIComponent(c.id)}`}>{c.name}</a>
            </Fragment>
          ))}
        </p>
      ))}
      {missing?.map(m => <SupplyRow key={m.term} term={m.term} initial={supplies?.[m.term]} canDraft={canDraft} />)}
      <p>{hint}</p>
    </div>
  );
}
