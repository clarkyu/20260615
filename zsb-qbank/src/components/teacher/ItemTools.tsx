'use client'

import { useRef, useState } from 'react'
import { useRouter } from 'next/navigation'

// 教师端小题工具(M6):生成解析、生成干扰项(采纳后写入 content.distractors,训练一级脚手架用)、
// 生成变式题(以草稿入库,审核通过才会被训练抽到);草稿行的通过 / 删除。
// 走 /api/teacher/items/:id/explain 与 /api/teacher/items/generate,都用 jobs/:id 轮询。
//
// 「生成解析」这个按钮是 2026-09-17 补的:接口、提示词、worker、去重入队、测试全都在,
// SPEC §9.4 也列着 `POST /api/teacher/items/:id/explain`,**唯独没有任何界面调用它** ——
// 和登出那次(D74)是同一个形状:每一块都对,合起来老师点不到。见 D76。

type JobResult = {
  distractors?: string[]
  created?: Array<{ id: string; number: number }>
  rejected?: string[]
  explain?: { explanation: string; knowledgeTags: string[]; difficulty: number; commonMistakes: string[] }
}

async function pollJob(jobId: string, timeoutMs = 120_000): Promise<{ status: string; result?: JobResult; error?: string }> {
  const started = Date.now()
  for (;;) {
    const res = await fetch(`/api/teacher/jobs/${jobId}`)
    const j = (await res.json()) as { job?: { status: string; result?: JobResult; error?: string } }
    if (j.job?.status === 'done' || j.job?.status === 'failed') return j.job
    if (Date.now() - started > timeoutMs) return { status: 'failed', error: '超时' }
    await new Promise((r) => setTimeout(r, 2000))
  }
}

type Busy = 'distractors' | 'variants' | 'adopt' | 'explain' | 'adoptExplain'

export function ItemTools({
  itemId,
  type,
  distractors,
  hasExplanation,
}: {
  itemId: string
  type: string
  distractors: string[] | undefined
  hasExplanation?: boolean
}) {
  const router = useRouter()
  const [busy, setBusy] = useState<Busy | null>(null)
  const [msg, setMsg] = useState<string | null>(null)
  const [proposed, setProposed] = useState<string[] | null>(null)
  const [explainDraft, setExplainDraft] = useState<NonNullable<JobResult['explain']> | null>(null)
  const scaffoldable = type === 'fill' || type === 'translate_c2e_fill'
  const variantable = scaffoldable || type === 'reorder'
  // 不再因为「这题不能出变式」就整个不渲染:解析对每种题型都有意义,
  // 早先那个 early return 正是「老师点不到生成解析」的最后一道门。

  const run = (mode: 'distractors' | 'variants') => {
    setBusy(mode)
    setMsg(null)
    void (async () => {
      try {
        const res = await fetch('/api/teacher/items/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ itemId, mode, count: 3 }) })
        const j = (await res.json().catch(() => null)) as { jobId?: string; error?: { message?: string } } | null
        if (!res.ok || !j?.jobId) {
          setMsg(j?.error?.message ?? '发起失败')
          return
        }
        const job = await pollJob(j.jobId)
        if (job.status !== 'done') {
          setMsg(`失败：${job.error === 'ai_not_configured' ? 'AI 未配置' : (job.error ?? '未知错误')}`)
          return
        }
        if (mode === 'distractors') setProposed(job.result?.distractors ?? [])
        else {
          setMsg(`已生成 ${job.result?.created?.length ?? 0} 道草稿${job.result?.rejected?.length ? `（${job.result.rejected.length} 道不合格已丢弃）` : ''}，在下方「待审核变式」里审核`)
          router.refresh()
        }
      } catch {
        setMsg('网络不太好，再试一次')
      } finally {
        setBusy(null)
      }
    })()
  }
  const runExplain = () => {
    setBusy('explain')
    setMsg(null)
    void (async () => {
      try {
        const res = await fetch(`/api/teacher/items/${itemId}/explain`, { method: 'POST' })
        const j = (await res.json().catch(() => null)) as { jobId?: string; error?: { message?: string } } | null
        if (!res.ok || !j?.jobId) {
          setMsg(j?.error?.message ?? '发起失败')
          return
        }
        const job = await pollJob(j.jobId)
        if (job.status !== 'done' || !job.result?.explain) {
          setMsg(`失败：${job.error === 'ai_not_configured' ? 'AI 未配置' : (job.error ?? '未知错误')}`)
          return
        }
        setExplainDraft(job.result.explain)
      } catch {
        setMsg('网络不太好，再试一次')
      } finally {
        setBusy(null)
      }
    })()
  }
  // 草稿要老师确认才写回小题(与 SPEC §5.4 一致:AI 出草稿,人定稿)。
  // 连 knowledgeTags / difficulty 一起采纳——题库筛选和训练抽题都按这两个字段走。
  const adoptExplain = () => {
    if (!explainDraft) return
    setBusy('adoptExplain')
    void (async () => {
      try {
        const res = await fetch(`/api/teacher/items/${itemId}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            explanation: explainDraft.explanation,
            knowledgeTags: explainDraft.knowledgeTags,
            difficulty: explainDraft.difficulty,
          }),
        })
        if (!res.ok) {
          setMsg('保存失败')
          return
        }
        setExplainDraft(null)
        setMsg('解析已采纳')
        router.refresh()
      } finally {
        setBusy(null)
      }
    })()
  }
  const adopt = () => {
    if (!proposed) return
    setBusy('adopt')
    void (async () => {
      try {
        const res = await fetch(`/api/teacher/items/${itemId}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: { distractors: proposed } }) })
        if (!res.ok) {
          setMsg('保存失败')
          return
        }
        setProposed(null)
        setMsg('干扰项已采纳')
        router.refresh()
      } finally {
        setBusy(null)
      }
    })()
  }
  return (
    <div className="mt-1 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={!!busy} onClick={runExplain} className="rounded-lg border border-neutral-300 px-2 py-1 disabled:opacity-60 dark:border-neutral-700">
          {busy === 'explain' ? '生成中…' : hasExplanation ? '重生成解析' : '生成解析'}
        </button>
        {scaffoldable ? (
          <button type="button" disabled={!!busy} onClick={() => run('distractors')} className="rounded-lg border border-neutral-300 px-2 py-1 disabled:opacity-60 dark:border-neutral-700">
            {busy === 'distractors' ? '生成中…' : distractors?.length ? `干扰项（${distractors.length}）重生成` : '生成干扰项'}
          </button>
        ) : null}
        {variantable ? (
          <button type="button" disabled={!!busy} onClick={() => run('variants')} className="rounded-lg border border-neutral-300 px-2 py-1 disabled:opacity-60 dark:border-neutral-700">
            {busy === 'variants' ? '生成中…' : '生成 3 道变式'}
          </button>
        ) : null}
        {msg ? <span className="text-neutral-500">{msg}</span> : null}
      </div>
      {explainDraft ? (
        <div className="mt-1 rounded-lg border border-neutral-200 p-2 dark:border-neutral-800">
          <p className="whitespace-pre-wrap">
            AI 解析草稿：<span className="font-medium">{explainDraft.explanation}</span>
          </p>
          <p className="mt-1 text-neutral-500">
            建议标签：{explainDraft.knowledgeTags.join('、') || '无'} · 建议难度：{explainDraft.difficulty}
            {explainDraft.commonMistakes.length ? ` · 易错：${explainDraft.commonMistakes.join('、')}` : ''}
          </p>
          <p className="mt-1">
            <button type="button" disabled={busy === 'adoptExplain'} onClick={adoptExplain} className="rounded-lg bg-blue-600 px-2 py-1 text-white disabled:opacity-60">
              采纳
            </button>
            <button type="button" onClick={() => setExplainDraft(null)} className="ml-1 rounded-lg border border-neutral-300 px-2 py-1 dark:border-neutral-700">
              放弃
            </button>
          </p>
        </div>
      ) : null}
      {scaffoldable && distractors?.length && !proposed ? <p className="mt-1 text-neutral-500">当前干扰项：{distractors.join(' / ')}</p> : null}
      {proposed ? (
        <p className="mt-1">
          AI 建议：<span className="font-medium">{proposed.join(' / ')}</span>
          <button type="button" disabled={busy === 'adopt'} onClick={adopt} className="ml-2 rounded-lg bg-blue-600 px-2 py-1 text-white disabled:opacity-60">
            采纳
          </button>
          <button type="button" onClick={() => setProposed(null)} className="ml-1 rounded-lg border border-neutral-300 px-2 py-1 dark:border-neutral-700">
            放弃
          </button>
        </p>
      ) : null}
    </div>
  )
}

export function DraftItemActions({ itemId }: { itemId: string }) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const act = (approve: boolean) => {
    setBusy(true)
    setMsg(null)
    void (async () => {
      try {
        const res = approve
          ? await fetch(`/api/teacher/items/${itemId}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ status: 'approved' }) })
          : await fetch(`/api/teacher/items/${itemId}`, { method: 'DELETE' })
        if (!res.ok) {
          setMsg(approve ? '通过失败' : '删除失败')
          return
        }
        router.refresh()
      } finally {
        setBusy(false)
      }
    })()
  }
  return (
    <span className="inline-flex items-center gap-1 text-xs">
      <button type="button" disabled={busy} onClick={() => act(true)} className="rounded-lg bg-emerald-600 px-2 py-1 text-white disabled:opacity-60">
        通过
      </button>
      <button type="button" disabled={busy} onClick={() => act(false)} className="rounded-lg border border-red-300 px-2 py-1 text-red-700 disabled:opacity-60 dark:border-red-800 dark:text-red-300">
        删除
      </button>
      {msg ? <span className="text-red-600">{msg}</span> : null}
    </span>
  )
}

export interface ScaffoldableItem {
  id: string
  number: number
  hasDistractors: boolean
}

interface DistractorDraft {
  id: string
  number: number
  distractors: string[]
}

// 整卷批量补齐一级脚手架干扰项(SPEC §6 / §5.4):只针对尚未配置干扰项的填空 / 汉译英题，
// 逐题调用既有的 POST /api/teacher/items/generate 与轮询，生成后统一由教师核对再采纳写入。
export function BatchDistractors({ items }: { items: ScaffoldableItem[] }) {
  const router = useRouter()
  const stopRef = useRef(false)
  const [running, setRunning] = useState(false)
  const [adopting, setAdopting] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [drafts, setDrafts] = useState<DistractorDraft[]>([])
  const [msg, setMsg] = useState<string | null>(null)

  if (items.length === 0) return null
  const missing = items.filter((it) => !it.hasDistractors)
  const covered = items.length - missing.length

  const startBatch = () => {
    if (missing.length === 0 || running) return
    stopRef.current = false
    setRunning(true)
    setMsg(null)
    setProgress({ done: 0, total: missing.length })
    void (async () => {
      const generated: DistractorDraft[] = []
      try {
        for (let i = 0; i < missing.length; i++) {
          if (stopRef.current) {
            setMsg('已停止，已生成的草稿仍可在下方采纳。')
            break
          }
          const target = missing[i]!
          const res = await fetch('/api/teacher/items/generate', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ itemId: target.id, mode: 'distractors', count: 3 }),
          })
          const j = (await res.json().catch(() => null)) as { jobId?: string; error?: { message?: string } } | null
          if (!res.ok || !j?.jobId) {
            setMsg(`失败：${j?.error?.message ?? '发起失败'}`)
            break
          }
          const job = await pollJob(j.jobId)
          if (job.status !== 'done') {
            const reason = job.error === 'ai_not_configured' ? 'AI 未配置' : (job.error ?? '未知错误')
            setMsg(`失败：${reason}`)
            if (job.error === 'ai_not_configured') break
          } else {
            const ds = job.result?.distractors ?? []
            if (ds.length >= 2) {
              generated.push({ id: target.id, number: target.number, distractors: ds })
              setDrafts([...generated])
            }
          }
          setProgress({ done: i + 1, total: missing.length })
        }
      } catch {
        setMsg('网络不太好，再试一次')
      } finally {
        setRunning(false)
      }
    })()
  }

  const adoptAll = () => {
    if (drafts.length === 0 || adopting) return
    setAdopting(true)
    setMsg(null)
    void (async () => {
      let saved = 0
      const remaining: DistractorDraft[] = []
      try {
        for (const d of drafts) {
          const res = await fetch(`/api/teacher/items/${d.id}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ content: { distractors: d.distractors } }),
          })
          if (res.ok) saved++
          else remaining.push(d)
        }
        setDrafts(remaining)
        setMsg(remaining.length === 0 ? `已采纳 ${saved} 题干扰项` : `已采纳 ${saved} 题，另有 ${remaining.length} 题保存失败`)
        if (saved > 0) router.refresh()
      } catch {
        setMsg('网络不太好，再试一次')
      } finally {
        setAdopting(false)
      }
    })()
  }

  return (
    <section className="mt-3 rounded-2xl border border-neutral-200 bg-white p-3 text-sm dark:border-neutral-800 dark:bg-neutral-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-neutral-600 dark:text-neutral-300">
          <span className="font-medium text-neutral-900 dark:text-neutral-100">一级脚手架干扰项：</span>
          已配置 {covered} / {items.length} 题
          {missing.length === 0 ? <span className="ml-2 text-emerald-700 dark:text-emerald-300">全部填空与汉译英均已配置干扰项，训练模式一级脚手架可直接启用。</span> : null}
        </div>
        {missing.length > 0 ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={running || adopting}
              onClick={startBatch}
              className="rounded-lg border border-blue-300 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-700 disabled:opacity-60 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300"
            >
              {running && progress ? `生成中（${progress.done} / ${progress.total}）…` : `批量生成干扰项（缺失 ${missing.length} 题）`}
            </button>
            {running ? (
              <button
                type="button"
                onClick={() => {
                  stopRef.current = true
                }}
                className="rounded-lg border border-neutral-300 px-2.5 py-1.5 text-xs dark:border-neutral-700"
              >
                停止
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
      {msg ? <p className="mt-2 text-xs text-neutral-500">{msg}</p> : null}
      {drafts.length > 0 ? (
        <div className="mt-3 space-y-2 border-t border-neutral-100 pt-2 text-xs dark:border-neutral-800">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-neutral-600 dark:text-neutral-300">{`已生成 ${drafts.length} 题干扰项草稿，核对后采纳写入题库：`}</span>
            <div className="flex items-center gap-2">
              <button type="button" disabled={running || adopting} onClick={adoptAll} className="rounded-lg bg-blue-600 px-2.5 py-1 text-white disabled:opacity-60">
                {`全部采纳（${drafts.length} 题）`}
              </button>
              <button type="button" disabled={running || adopting} onClick={() => setDrafts([])} className="rounded-lg border border-neutral-300 px-2 py-1 dark:border-neutral-700">
                全部放弃
              </button>
            </div>
          </div>
          <ul className="space-y-1">
            {drafts.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-2 rounded-lg bg-neutral-50 px-2 py-1 dark:bg-neutral-800/50">
                <span>
                  <span className="font-mono text-neutral-500">{`第 ${d.number} 题：`}</span>
                  <span className="font-medium">{d.distractors.join(' / ')}</span>
                </span>
                <button type="button" disabled={adopting} onClick={() => setDrafts((prev) => prev.filter((x) => x.id !== d.id))} className="text-neutral-500 hover:underline">
                  放弃
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  )
}
