// app/components/assistant-feedback.tsx —— 助手回复下的「这次回答不对」反馈（#1506，#1458 拆分 2）：本人选一个原因
//（不该追问 / 没出计划 / 口径不对 / 其他，可附一句话备注，最多 200 字）提交，服务端把它存进这条 assistant 消息并记审计，
// 供采题（#1458）。提交成功用返回的 feedback 更新本地状态、不重读对话（/assistant 的 shouldRevalidate 是 false）；
// 已反馈时所有人都显示「已反馈：{原因}」与备注（被分享人只读），本人另有「重新反馈」可覆盖旧的；出错显示 fetcher.data.error。
// readOnly（被分享人）且没有已提交的反馈时什么都不渲染。入口是小号灰字按钮，表单与已反馈状态用 rounded-lg border 卡片（照 KnowledgeAskCard）。
// 界面文字按界面语言翻译（ADR-0060）；提交的 body 只带 conversationId、index、reason 与 note，没有语言相关内容
import { useEffect, useState } from 'react';
import { useFetcher } from 'react-router';
import { Button } from '~/components/ui/button';
import { Input } from '~/components/ui/input';
import { useT, type T } from '~/lib/i18n';

/** 消息上存着的反馈（服务端是 conversations.ts 的 MessageFeedback，这里只声明客户端用到的形状：不从 .server 模块做值导入） */
export interface Feedback { reason: string; note?: string; at: string }

/** /assistant 的 feedback 提交结果：成功 { ok, feedback }，出错 { error } */
type FeedbackResult = { ok?: true; feedback?: Feedback; error?: string };

const JSON_POST = { method: 'post', action: '/assistant', encType: 'application/json' } as const;
/** 原因代码 → 显示文案，键的顺序即表单里的显示顺序；未知代码回落「其他」。值写成 t => t('…')，中文原文是翻译键、不计入 i18n 棘轮（ADR-0060）。
 *  与 .server 里的 FEEDBACK_REASONS 保持一致（客户端组件不从 .server 值导入，自己持有一份） */
const REASON_LABELS: Record<string, (t: T) => string> = {
  needless_clarify: t => t('不该追问'),
  no_plan: t => t('没出计划'),
  wrong_definition: t => t('口径不对'),
  other: t => t('其他'),
};
/** 备注的上限：与服务端 FEEDBACK_NOTE_MAX 一致（截断在服务端再做一次） */
const NOTE_MAX = 200;

/** 原因代码的显示文案（未知代码回落「其他」，与服务端写入时校验过的取值一致） */
const reasonLabel = (t: T, reason: string): string => (REASON_LABELS[reason] ?? REASON_LABELS.other)(t);

export function AssistantFeedback({ conversationId, index, feedback, readOnly }: {
  conversationId: string; index: number; feedback?: Feedback; readOnly?: boolean;
}) {
  const t = useT();
  // 本地状态：提交成功后取返回值，不重读对话（feedback prop 只作初值）
  const [current, setCurrent] = useState(feedback);
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState<string | undefined>(undefined);
  const [note, setNote] = useState('');
  const submit = useFetcher<FeedbackResult>();

  useEffect(() => {
    if (submit.state === 'idle' && submit.data?.ok && submit.data.feedback) {
      setCurrent(submit.data.feedback);
      setOpen(false);
    }
  }, [submit.state, submit.data]);

  // 被分享人只读：没有已提交的反馈时不渲染任何东西
  if (readOnly && !current) return null;
  // 未反馈的入口：小号灰字按钮，点开才出现表单卡片
  if (!open && !current) {
    return (
      <button type="button" data-feedback-open className="mt-1 text-xs text-slate-400 underline-offset-2 hover:underline" onClick={() => { setReason(undefined); setNote(''); setOpen(true); }}>
        {t('这次回答不对')}
      </button>
    );
  }
  return (
    <div data-feedback className="mt-2 space-y-2 rounded-lg border bg-slate-50 p-3 text-xs">
      {current && (
        <p className="text-slate-500">
          {t('已反馈：{reason}', { reason: reasonLabel(t, current.reason) })}
          {current.note && <span className="block text-slate-400">{t('备注：{note}', { note: current.note })}</span>}
        </p>
      )}
      {/* 本人已反馈时可覆盖：表单用已提交的原因与备注预填（这里 current 一定有值——没有时上面已经提前返回） */}
      {!readOnly && !open && (
        <Button type="button" size="xs" variant="ghost" data-feedback-edit onClick={() => { setReason(current?.reason); setNote(current?.note ?? ''); setOpen(true); }}>
          {t('重新反馈')}
        </Button>
      )}
      {open && (
        <>
          <fieldset data-feedback-form className="flex flex-col gap-1">
            <legend className="text-slate-500">{t('哪里不对？')}</legend>
            {Object.keys(REASON_LABELS).map(r => (
              <label key={r} className="flex items-center gap-1.5">
                <input type="radio" name={`feedback-reason-${index}`} checked={reason === r} onChange={() => setReason(r)} />
                <span>{reasonLabel(t, r)}</span>
              </label>
            ))}
          </fieldset>
          <Input
            aria-label={t('一句话说明哪里不对（可选）')}
            value={note}
            maxLength={NOTE_MAX}
            onChange={e => setNote(e.target.value)}
            placeholder={t('一句话说明哪里不对（可选）')}
            className="h-8"
          />
          <div className="flex gap-2">
            <Button
              type="button"
              size="xs"
              disabled={reason === undefined || submit.state !== 'idle'}
              onClick={() => reason !== undefined && submit.submit({ intent: 'feedback', conversationId, index, reason, ...(note.trim() ? { note } : {}) }, JSON_POST)}
            >{t('提交')}</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => setOpen(false)}>{t('取消')}</Button>
          </div>
        </>
      )}
      {submit.data?.error && <p role="alert" className="text-red-600">{submit.data.error}</p>}
    </div>
  );
}
