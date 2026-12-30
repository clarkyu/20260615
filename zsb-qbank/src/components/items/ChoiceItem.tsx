'use client'

import { FeedbackCard } from '@/components/play/FeedbackCard'
import { choiceContent, type PlayItem } from '@/lib/play/types'
import { useAttemptStore } from '@/lib/sync/attempt-store'

// 单选 / 多选 / 判断(Stage 2 补齐渲染器):单列大触控卡片(≥ 44px),点击即写本地队列。
export function ChoiceItem({ item }: { item: PlayItem }) {
  const { answers, graded, setAnswer, touchItem } = useAttemptStore()
  const c = choiceContent(item.content)
  const a = answers[item.id]
  const selected = a?.type === 'choice' ? a.keys : []
  const multi = item.type === 'multi_choice'
  const g = graded[item.id]

  const toggle = (key: string) => {
    touchItem(item.id)
    if (!multi) {
      void setAnswer(item.id, { type: 'choice', keys: [key] })
      return
    }
    const next = selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key].sort()
    void setAnswer(item.id, { type: 'choice', keys: next })
  }

  return (
    <div className="rounded-2xl border border-neutral-200 p-3 dark:border-neutral-800">
      <p className="text-[16px] leading-relaxed">
        <span className="mr-1.5 font-semibold">{item.number}.</span>
        {c.stem}
        {multi ? <span className="ml-1.5 text-xs text-neutral-400">（多选）</span> : null}
      </p>
      <div className="mt-2.5 flex flex-col gap-2">
        {c.options.map((opt) => {
          const active = selected.includes(opt.key)
          return (
            <button
              key={opt.key}
              type="button"
              onClick={() => toggle(opt.key)}
              aria-pressed={active}
              className={`flex min-h-11 w-full items-start gap-2.5 rounded-xl border px-3 py-2.5 text-left text-[16px] leading-snug transition ${
                active
                  ? 'border-blue-600 bg-blue-50 text-blue-900 dark:border-blue-500 dark:bg-blue-950/50 dark:text-blue-100'
                  : 'border-neutral-300 bg-white dark:border-neutral-700 dark:bg-neutral-900'
              }`}
            >
              <span
                className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                  active ? 'bg-blue-600 text-white' : 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300'
                }`}
              >
                {opt.key}
              </span>
              <span className="min-w-0 flex-1">{opt.text}</span>
            </button>
          )
        })}
      </div>
      {g ? <FeedbackCard {...g} /> : null}
    </div>
  )
}
