'use client'

import { useState } from 'react'

// 一键复制 Markdown 课堂讲评稿(Stage 3)。
export function CopyBriefingButton({ markdown }: { markdown: string }) {
  const [copied, setCopied] = useState(false)

  const onCopy = () => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(markdown)
        setCopied(true)
        setTimeout(() => setCopied(false), 2000)
      } catch {
        setCopied(false)
      }
    })()
  }

  return (
    <button
      type="button"
      onClick={onCopy}
      className="rounded-xl border border-neutral-300 bg-white px-3 py-1.5 text-sm font-medium hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:hover:bg-neutral-800"
    >
      {copied ? '已复制讲评稿' : '复制讲评稿'}
    </button>
  )
}
