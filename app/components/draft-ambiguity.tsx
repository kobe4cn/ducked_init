// app/components/draft-ambiguity.tsx —— 起草（#827）与一句话解析（#853）共用的歧义提示：检索（draftSearch）判出的歧义词与候选，
// 候选只放标识与名称（不放口径取值）、链到业务知识页，成员确认或改写；最后一段用法提示由调用方给（起草与解析各一句）。
// 词的默认指向生效的组不再歧义（ADR-0056）；业务知识页不能直接设默认指向，提示不写「去这里设默认」。
// select（#1627，工作台起草）：每组候选渲染成单选，字段名 choice:<词>、值是条目标识，随起草表单一起提交；
// 不加 required（起草区的「执行」「保存」在同一个表单里，漏选由服务端按过期处理）；不传 select 时保持只读的用法（定义起草页在用）
import { Fragment } from 'react';
import { useT } from '~/lib/i18n';
import type { DraftAmbiguity as Ambiguity } from '~/.server/catalog/draft-search';

/** 歧义提示块：词与候选（链接到 /knowledge?item=<id>）加一段 hint；select 时每组是单选 */
export function DraftAmbiguity({ ambiguity, hint, select }: { ambiguity: Ambiguity; hint: string; select?: boolean }) {
  const t = useT();
  return (
    <div className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900" data-ambiguity>
      <p className="font-medium">{select ? t('这些词有多种理解') : '这些词有多种理解'}</p>
      {ambiguity.groups.map(g => select ? (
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
      <p>{hint}</p>
    </div>
  );
}
