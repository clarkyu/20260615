'use client'

import { useMemo } from 'react'
import { alignOralWords } from '@/lib/grading/oral'

// 口语逐词差异高亮(Stage 3):绿 = 准确读出、红删除线 = 漏读、橙 = 多读或误读。
// 零第三方依赖,同时供学生端成绩/反馈与教师端批改队列复用。
export function OralWordDiff({
  reference,
  transcript,
  wordAccuracy,
  wpm,
  compact = false,
}: {
  reference: string
  transcript: string
  wordAccuracy?: number | null
  wpm?: number | null
  compact?: boolean
}) {
  const tokens = useMemo(() => alignOralWords(reference, transcript), [reference, transcript])
  if (tokens.length === 0) return null

  const missCount = tokens.filter((t) => t.status === 'miss').length
  const extraCount = tokens.filter((t) => t.status === 'extra').length
  const accPct = typeof wordAccuracy === 'number' ? Math.round(wordAccuracy * 100) : null

  return (
    <div className={`rounded-xl border border-neutral-200 bg-white dark:border-neutral-700 dark:bg-neutral-900 ${compact ? 'mt-2 p-2.5' : 'mt-2 p-3'}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-500 dark:text-neutral-400">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-neutral-700 dark:text-neutral-200">逐词比对</span>
          {accPct !== null ? (
            <span className="rounded-full bg-blue-100 px-2 py-0.5 text-blue-800 dark:bg-blue-950 dark:text-blue-200">词匹配率 {accPct}%</span>
          ) : null}
          {typeof wpm === 'number' && wpm > 0 ? (
            <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">语速 {wpm} 词 / 分</span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-emerald-700 dark:text-emerald-300">绿：正确</span>
          <span className="text-red-600 dark:text-red-400">红：漏读（{missCount}）</span>
          <span className="text-amber-700 dark:text-amber-300">橙：多读 / 误读（{extraCount}）</span>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-1 text-[15px] leading-relaxed">
        {tokens.map((t, idx) =>
          t.status === 'hit' ? (
            <span key={idx} className="rounded px-1 text-emerald-800 dark:text-emerald-300">
              {t.word}
            </span>
          ) : t.status === 'miss' ? (
            <span key={idx} className="rounded bg-red-100 px-1.5 text-red-700 line-through dark:bg-red-950/70 dark:text-red-300" title="漏读">
              {t.word}
            </span>
          ) : (
            <span key={idx} className="rounded border border-dashed border-amber-400 bg-amber-50 px-1.5 text-amber-800 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-200" title="多读或误读">
              +{t.word}
            </span>
          ),
        )}
      </div>
    </div>
  )
}
