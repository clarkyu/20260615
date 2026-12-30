'use client'

import { useState } from 'react'
import Link from 'next/link'
import {
  BUILDER_KIND_META,
  PAPER_TEMPLATES,
  buildPaperFromDraft,
  createEmptyItem,
  slugifyPaperId,
  type BuilderItem,
  type BuilderItemKind,
  type BuilderPaperDraft,
} from '@/lib/teacher/paper-builder'

// 教师端可视化作业包 / 口语与演讲新建器(Stage 4):
// 一键套用课堂模板或自由增删题目,调用现有 PUT /api/teacher/papers/:id 校验落库。

const ALL_KINDS: BuilderItemKind[] = [
  'oral_read_aloud',
  'oral_recite',
  'speech',
  'single_choice',
  'multi_choice',
  'true_false',
  'short_answer',
  'writing',
]

export function PaperBuilder() {
  const defaultYear = 2026
  const [draft, setDraft] = useState<BuilderPaperDraft>(() => PAPER_TEMPLATES[0]!.build(defaultYear))
  const [busy, setBusy] = useState(false)
  const [errors, setErrors] = useState<string[]>([])
  const [saved, setSaved] = useState<{ id: string; items: number; totalScore: number; status: string } | null>(null)

  const totalScore = draft.items.reduce((sum, it) => sum + (Number.isFinite(it.score) ? it.score : 0), 0)

  const applyTemplate = (tplKey: string) => {
    const tpl = PAPER_TEMPLATES.find((t) => t.key === tplKey)
    if (!tpl) return
    setSaved(null)
    setErrors([])
    const fresh = tpl.build(defaultYear)
    const suffix = Math.random().toString(36).slice(2, 6)
    setDraft({ ...fresh, id: `${fresh.id}-${suffix}` })
  }

  const updateItem = (uid: string, patch: Partial<BuilderItem>) => {
    setDraft((prev) => ({
      ...prev,
      items: prev.items.map((it) => (it.uid === uid ? { ...it, ...patch } : it)),
    }))
  }

  const addItem = (kind: BuilderItemKind) => {
    setDraft((prev) => ({ ...prev, items: [...prev.items, createEmptyItem(kind)] }))
  }

  const removeItem = (uid: string) => {
    setDraft((prev) => ({ ...prev, items: prev.items.filter((it) => it.uid !== uid) }))
  }

  const moveItem = (idx: number, delta: -1 | 1) => {
    const target = idx + delta
    if (target < 0 || target >= draft.items.length) return
    setDraft((prev) => {
      const next = [...prev.items]
      const [moved] = next.splice(idx, 1)
      next.splice(target, 0, moved!)
      return { ...prev, items: next }
    })
  }

  const save = (status: 'draft' | 'published') => {
    setErrors([])
    setSaved(null)
    const built = buildPaperFromDraft({ ...draft, status })
    if (!built.ok) {
      setErrors(built.errors)
      return
    }
    setBusy(true)
    void (async () => {
      try {
        const res = await fetch(`/api/teacher/papers/${encodeURIComponent(built.paper.id)}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(built.paper),
        })
        const json = (await res.json().catch(() => null)) as {
          ok?: boolean
          paper?: { id: string; items: number; totalScore: number }
          error?: { message?: string }
          issues?: Array<{ path: string; message: string }>
        } | null
        if (!res.ok || !json?.ok || !json.paper) {
          const msgs: string[] = []
          if (json?.error?.message) msgs.push(json.error.message)
          for (const i of json?.issues ?? []) msgs.push(`${i.path}：${i.message}`)
          setErrors(msgs.length ? msgs : ['保存失败，请检查内容后再试'])
          return
        }
        setSaved({ id: json.paper.id, items: json.paper.items, totalScore: json.paper.totalScore, status })
      } catch {
        setErrors(['网络不太好，请稍后再试'])
      } finally {
        setBusy(false)
      }
    })()
  }

  return (
    <div className="space-y-6">
      <section className="rounded-2xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
        <p className="text-sm font-semibold">一键套用课堂模板</p>
        <p className="mt-1 text-xs text-neutral-500">选一套模板快速改字即可发布，也可以在下方任意增删题型。</p>
        <div className="mt-3 grid gap-2 md:grid-cols-3">
          {PAPER_TEMPLATES.map((tpl) => (
            <button
              key={tpl.key}
              type="button"
              onClick={() => applyTemplate(tpl.key)}
              className="rounded-xl border border-neutral-200 p-3 text-left hover:border-blue-500 dark:border-neutral-700"
            >
              <p className="text-sm font-medium">{tpl.name}</p>
              <p className="mt-1 text-xs text-neutral-500">{tpl.desc}</p>
            </button>
          ))}
        </div>
      </section>

      <section className="rounded-2xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
        <h2 className="font-semibold">基本信息</h2>
        <div className="mt-3 grid gap-3 text-sm md:grid-cols-2">
          <label className="flex flex-col gap-1">
            <span className="text-neutral-500">作业包 / 试卷名称</span>
            <input
              type="text"
              value={draft.title}
              onChange={(e) => setDraft({ ...draft, title: e.target.value })}
              placeholder="例如：大学英语 Unit 2 口语朗读与演讲"
              className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="flex items-center justify-between text-neutral-500">
              <span>唯一编号（英文小写、数字、连字符）</span>
              <button
                type="button"
                onClick={() => setDraft({ ...draft, id: slugifyPaperId(draft.title, draft.year, Math.random().toString(36).slice(2, 6)) })}
                className="text-xs text-blue-600 hover:underline"
              >
                自动生成
              </button>
            </span>
            <input
              type="text"
              value={draft.id}
              onChange={(e) => setDraft({ ...draft, id: e.target.value })}
              placeholder="例如：oral-unit-2-2026"
              className="rounded-xl border border-neutral-300 px-3 py-2 font-mono dark:border-neutral-700 dark:bg-neutral-950"
            />
          </label>
          <div className="grid grid-cols-3 gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-neutral-500">年份</span>
              <input
                type="number"
                value={draft.year}
                onChange={(e) => setDraft({ ...draft, year: Number(e.target.value) })}
                className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-neutral-500">来源 / 范围</span>
              <input
                type="text"
                value={draft.region}
                onChange={(e) => setDraft({ ...draft, region: e.target.value })}
                className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-neutral-500">建议时长（分钟）</span>
              <input
                type="number"
                min={1}
                max={360}
                value={draft.durationMinutes}
                onChange={(e) => setDraft({ ...draft, durationMinutes: Number(e.target.value) })}
                className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
              />
            </label>
          </div>
          <div className="flex items-end justify-end text-sm text-neutral-500">
            当前共 <span className="mx-1 font-semibold text-neutral-900 dark:text-neutral-100">{draft.items.length}</span> 题，合计{' '}
            <span className="mx-1 font-semibold text-blue-600">{totalScore}</span> 分
          </div>
        </div>
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-semibold">题目清单</h2>
          <div className="flex flex-wrap gap-1.5 text-xs">
            {ALL_KINDS.map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => addItem(k)}
                className="rounded-lg border border-blue-600 px-2.5 py-1.5 text-blue-700 hover:bg-blue-50 dark:text-blue-300 dark:hover:bg-blue-950"
              >
                + {BUILDER_KIND_META[k].label}
              </button>
            ))}
          </div>
        </div>

        {draft.items.map((it, idx) => (
          <div key={it.uid} className="rounded-2xl border border-neutral-200 bg-white p-4 text-sm dark:border-neutral-800 dark:bg-neutral-900">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-neutral-100 pb-2 dark:border-neutral-800">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-lg bg-neutral-100 px-2 py-0.5 font-mono font-semibold dark:bg-neutral-800">第 {idx + 1} 题</span>
                <span className="font-medium text-blue-700 dark:text-blue-300">{BUILDER_KIND_META[it.kind].label}</span>
                <label className="flex items-center gap-1 text-xs text-neutral-500">
                  分值
                  <input
                    type="number"
                    min={0.5}
                    step={0.5}
                    value={it.score}
                    onChange={(e) => updateItem(it.uid, { score: Number(e.target.value) })}
                    className="w-16 rounded-lg border border-neutral-300 px-2 py-1 text-sm text-neutral-900 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                  />
                </label>
                <label className="flex items-center gap-1 text-xs text-neutral-500">
                  难度
                  <select
                    value={it.difficulty}
                    onChange={(e) => updateItem(it.uid, { difficulty: Number(e.target.value) as 1 | 2 | 3 })}
                    className="rounded-lg border border-neutral-300 px-2 py-1 text-sm text-neutral-900 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                  >
                    <option value={1}>基础</option>
                    <option value={2}>中等</option>
                    <option value={3}>进阶</option>
                  </select>
                </label>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <button type="button" disabled={idx === 0} onClick={() => moveItem(idx, -1)} className="rounded border border-neutral-300 px-2 py-1 disabled:opacity-40 dark:border-neutral-700">
                  上移
                </button>
                <button
                  type="button"
                  disabled={idx === draft.items.length - 1}
                  onClick={() => moveItem(idx, 1)}
                  className="rounded border border-neutral-300 px-2 py-1 disabled:opacity-40 dark:border-neutral-700"
                >
                  下移
                </button>
                <button type="button" onClick={() => removeItem(it.uid)} className="rounded border border-red-300 px-2 py-1 text-red-600 dark:border-red-800">
                  删除
                </button>
              </div>
            </div>

            <div className="mt-3 grid gap-3">
              {it.kind === 'oral_read_aloud' || it.kind === 'oral_recite' ? (
                <>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-neutral-500">任务要求</span>
                    <input
                      type="text"
                      value={it.prompt}
                      onChange={(e) => updateItem(it.uid, { prompt: e.target.value })}
                      className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-neutral-500">
                      {it.kind === 'oral_recite' ? '背诵参考原文（仅存入参考答案，作答时绝不下发给学生）' : '学生看文朗读原文'}
                    </span>
                    <textarea
                      rows={3}
                      value={it.kind === 'oral_recite' ? it.reference : it.passage}
                      onChange={(e) => updateItem(it.uid, it.kind === 'oral_recite' ? { reference: e.target.value } : { passage: e.target.value })}
                      placeholder="粘贴或输入英文段落…"
                      className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                    />
                  </label>
                  <div className="grid grid-cols-3 gap-2">
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">提交形式</span>
                      <select
                        value={it.mediaKind}
                        onChange={(e) => updateItem(it.uid, { mediaKind: e.target.value as 'audio' | 'video' })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      >
                        <option value="audio">录音</option>
                        <option value="video">视频</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">最短时长（秒）</span>
                      <input
                        type="number"
                        min={3}
                        value={it.minDurationSec}
                        onChange={(e) => updateItem(it.uid, { minDurationSec: Number(e.target.value) })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">最长时长（秒）</span>
                      <input
                        type="number"
                        min={10}
                        value={it.maxDurationSec}
                        onChange={(e) => updateItem(it.uid, { maxDurationSec: Number(e.target.value) })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                  </div>
                </>
              ) : null}

              {it.kind === 'speech' ? (
                <>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-neutral-500">演讲题目（英文）</span>
                    <input
                      type="text"
                      value={it.topic}
                      onChange={(e) => updateItem(it.uid, { topic: e.target.value })}
                      placeholder="例如：A Habit That Changed Me"
                      className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-neutral-500">演讲说明</span>
                    <input
                      type="text"
                      value={it.prompt}
                      onChange={(e) => updateItem(it.uid, { prompt: e.target.value })}
                      className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                    />
                  </label>
                  <div className="grid gap-3 md:grid-cols-2">
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">演讲要点（每行一条）</span>
                      <textarea
                        rows={3}
                        value={it.requirementsText}
                        onChange={(e) => updateItem(it.uid, { requirementsText: e.target.value })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">参考演讲稿（仅交卷/发布后可见）</span>
                      <textarea
                        rows={3}
                        value={it.sample}
                        onChange={(e) => updateItem(it.uid, { sample: e.target.value })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                  </div>
                  <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">提交形式</span>
                      <select
                        value={it.mediaKind}
                        onChange={(e) => updateItem(it.uid, { mediaKind: e.target.value as 'audio' | 'video' })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      >
                        <option value="video">视频</option>
                        <option value="audio">录音</option>
                      </select>
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">备稿倒计时（秒）</span>
                      <input
                        type="number"
                        min={0}
                        value={it.prepSeconds}
                        onChange={(e) => updateItem(it.uid, { prepSeconds: Number(e.target.value) })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">最短时长（秒）</span>
                      <input
                        type="number"
                        min={10}
                        value={it.minDurationSec}
                        onChange={(e) => updateItem(it.uid, { minDurationSec: Number(e.target.value) })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">最长时长（秒）</span>
                      <input
                        type="number"
                        min={20}
                        value={it.maxDurationSec}
                        onChange={(e) => updateItem(it.uid, { maxDurationSec: Number(e.target.value) })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                  </div>
                </>
              ) : null}

              {it.kind === 'single_choice' || it.kind === 'multi_choice' || it.kind === 'true_false' ? (
                <>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-neutral-500">题干</span>
                    <textarea
                      rows={2}
                      value={it.stem}
                      onChange={(e) => updateItem(it.uid, { stem: e.target.value })}
                      placeholder="输入英文或双语题干…"
                      className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                    />
                  </label>
                  {it.kind === 'true_false' ? (
                    <div className="flex items-center gap-4 text-sm">
                      <span className="text-xs text-neutral-500">正确答案：</span>
                      {(['T', 'F'] as const).map((k) => (
                        <label key={k} className="flex items-center gap-1.5">
                          <input
                            type="radio"
                            name={`tf-${it.uid}`}
                            checked={it.correctKeys.includes(k)}
                            onChange={() => updateItem(it.uid, { correctKeys: [k] })}
                          />
                          {k === 'T' ? '正确（True）' : '错误（False）'}
                        </label>
                      ))}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-xs text-neutral-500">选项（勾选正确答案）：</p>
                      {it.options.map((opt, oi) => {
                        const checked = it.correctKeys.includes(opt.key)
                        return (
                          <div key={opt.key} className="flex items-center gap-2">
                            <input
                              type={it.kind === 'multi_choice' ? 'checkbox' : 'radio'}
                              name={`choice-${it.uid}`}
                              checked={checked}
                              onChange={() => {
                                if (it.kind === 'single_choice') updateItem(it.uid, { correctKeys: [opt.key] })
                                else {
                                  const next = checked ? it.correctKeys.filter((k) => k !== opt.key) : [...it.correctKeys, opt.key].sort()
                                  updateItem(it.uid, { correctKeys: next })
                                }
                              }}
                            />
                            <span className="w-6 font-mono font-semibold">{opt.key}</span>
                            <input
                              type="text"
                              value={opt.text}
                              onChange={(e) => {
                                const next = it.options.map((o, j) => (j === oi ? { ...o, text: e.target.value } : o))
                                updateItem(it.uid, { options: next })
                              }}
                              placeholder={`选项 ${opt.key}`}
                              className="flex-1 rounded-xl border border-neutral-300 px-3 py-1.5 dark:border-neutral-700 dark:bg-neutral-950"
                            />
                          </div>
                        )
                      })}
                    </div>
                  )}
                </>
              ) : null}

              {it.kind === 'short_answer' ? (
                <>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-neutral-500">问题</span>
                    <textarea
                      rows={2}
                      value={it.stem}
                      onChange={(e) => updateItem(it.uid, { stem: e.target.value })}
                      className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-neutral-500">参考答案</span>
                    <textarea
                      rows={2}
                      value={it.reference}
                      onChange={(e) => updateItem(it.uid, { reference: e.target.value })}
                      className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                    />
                  </label>
                </>
              ) : null}

              {it.kind === 'writing' ? (
                <>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">文体</span>
                      <input
                        type="text"
                        value={it.genre}
                        onChange={(e) => updateItem(it.uid, { genre: e.target.value })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">最少词数</span>
                      <input
                        type="number"
                        min={20}
                        value={it.minWords}
                        onChange={(e) => updateItem(it.uid, { minWords: Number(e.target.value) })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                  </div>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-neutral-500">题目要求</span>
                    <textarea
                      rows={2}
                      value={it.prompt}
                      onChange={(e) => updateItem(it.uid, { prompt: e.target.value })}
                      className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                    />
                  </label>
                  <div className="grid gap-3 md:grid-cols-2">
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">写作要点（每行一条）</span>
                      <textarea
                        rows={3}
                        value={it.requirementsText}
                        onChange={(e) => updateItem(it.uid, { requirementsText: e.target.value })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                    <label className="flex flex-col gap-1">
                      <span className="text-xs text-neutral-500">参考范文</span>
                      <textarea
                        rows={3}
                        value={it.sample}
                        onChange={(e) => updateItem(it.uid, { sample: e.target.value })}
                        className="rounded-xl border border-neutral-300 px-3 py-2 dark:border-neutral-700 dark:bg-neutral-950"
                      />
                    </label>
                  </div>
                </>
              ) : null}

              <div className="grid gap-2 md:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-neutral-500">知识点标签（逗号分隔，用于学情与专项训练）</span>
                  <input
                    type="text"
                    value={it.tagsText}
                    onChange={(e) => updateItem(it.uid, { tagsText: e.target.value })}
                    placeholder="例如：英文朗读，连读，过去完成时"
                    className="rounded-xl border border-neutral-300 px-3 py-1.5 dark:border-neutral-700 dark:bg-neutral-950"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-neutral-500">解析（可选）</span>
                  <input
                    type="text"
                    value={it.explanation}
                    onChange={(e) => updateItem(it.uid, { explanation: e.target.value })}
                    placeholder="提交或发布成绩后展示给学生的讲评提示"
                    className="rounded-xl border border-neutral-300 px-3 py-1.5 dark:border-neutral-700 dark:bg-neutral-950"
                  />
                </label>
              </div>
            </div>
          </div>
        ))}
      </section>

      {errors.length > 0 ? (
        <div className="rounded-2xl border border-red-300 bg-red-50 p-4 text-sm text-red-700 dark:border-red-800 dark:bg-red-950/40 dark:text-red-300">
          <p className="font-semibold">保存前请先修正以下问题：</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5">
            {errors.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {saved ? (
        <div className="rounded-2xl border border-emerald-300 bg-emerald-50 p-4 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200">
          <p className="font-semibold">
            已保存为{saved.status === 'published' ? '已发布试卷' : '草稿'}（共 {saved.items} 题，满分 {saved.totalScore} 分）。
          </p>
          <div className="mt-2 flex flex-wrap gap-3">
            <Link href={`/teacher/papers/${encodeURIComponent(saved.id)}`} className="font-medium text-blue-600 hover:underline">
              查看整卷
            </Link>
            <Link href={`/teacher/assignments?paperId=${encodeURIComponent(saved.id)}`} className="font-medium text-blue-600 hover:underline">
              立即发布班级任务 →
            </Link>
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => save('draft')}
          className="rounded-xl border border-neutral-300 bg-white px-4 py-2 text-sm font-medium disabled:opacity-60 dark:border-neutral-700 dark:bg-neutral-900"
        >
          {busy ? '保存中…' : '保存为草稿'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => save('published')}
          className="rounded-xl bg-blue-600 px-5 py-2 text-sm font-medium text-white disabled:opacity-60"
        >
          {busy ? '保存中…' : '保存并发布'}
        </button>
      </div>
    </div>
  )
}
