'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'

// 运维看板失败任务重试按钮(Stage 5):调用 POST /api/teacher/ops/retry。
export function RetryJobsButton({ jobIds, label, small = false }: { jobIds?: string[]; label: string; small?: boolean }) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)

  const run = () => {
    setBusy(true)
    setMsg(null)
    void (async () => {
      try {
        const res = await fetch('/api/teacher/ops/retry', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(jobIds ? { jobIds } : {}),
        })
        const json = (await res.json().catch(() => null)) as { ok?: boolean; retried?: number; error?: { message?: string } } | null
        if (!res.ok || !json?.ok) {
          setMsg(json?.error?.message ?? '重试失败')
          return
        }
        setMsg(`已重新入队 ${json.retried ?? 0} 条`)
        router.refresh()
      } catch {
        setMsg('网络不太好，请稍后再试')
      } finally {
        setBusy(false)
      }
    })()
  }

  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        disabled={busy}
        onClick={run}
        className={
          small
            ? 'rounded-lg border border-blue-600 px-2.5 py-1 text-xs font-medium text-blue-700 disabled:opacity-60 dark:text-blue-300'
            : 'rounded-xl bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-60'
        }
      >
        {busy ? '提交中…' : label}
      </button>
      {msg ? <span className="text-xs text-neutral-500">{msg}</span> : null}
    </span>
  )
}
