'use client'

import { useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import {
  CLASS_PERF_ID,
  computeClassGradebook,
  defaultEqualWeights,
  gradebookToCsvRows,
  serializeWeightParam,
  type GradeBand,
  type GradebookAssignmentInput,
  type GradebookCellInput,
  type GradebookStudentInput,
} from '@/lib/stats/gradebook'
import { matchClassPerfToRoster, parseClassPerfText } from '@/lib/stats/class-perf-paste'
import { toCsvWithBom } from '@/lib/stats/csv'
import { MODE_LABEL } from '@/lib/teacher/item-preview'

// 班级学期成绩册交互工作台(Stage 4 + Stage 5):
// 教师可自由调节各次任务权重(设为 0 即排除)、导入雨课堂 / 超星 / Excel 课堂表现分、
// 切换缺交口径(计 0 分 / 跳过重归一),实时重算全班跨量表百分制加权总评、等级与排名,
// 并按当前权重一键导出 Excel CSV。

const BAND_CLS: Record<GradeBand, string> = {
  优秀: 'bg-emerald-100 text-emerald-900 dark:bg-emerald-900 dark:text-emerald-100',
  良好: 'bg-blue-100 text-blue-900 dark:bg-blue-900 dark:text-blue-100',
  中等: 'bg-lime-100 text-lime-900 dark:bg-lime-900 dark:text-lime-100',
  及格: 'bg-amber-100 text-amber-900 dark:bg-amber-900 dark:text-amber-100',
  待提高: 'bg-red-100 text-red-900 dark:bg-red-900 dark:text-red-100',
  '—': 'bg-neutral-100 text-neutral-500 dark:bg-neutral-800 dark:text-neutral-400',
}

type SortMode = 'rank' | 'asc' | 'name'

export function GradebookView({
  classId,
  className,
  assignments,
  students,
  cells,
}: {
  classId: string
  className: string
  assignments: GradebookAssignmentInput[]
  students: GradebookStudentInput[]
  cells: Record<string, GradebookCellInput>
}) {
  const assignmentIds = useMemo(() => assignments.map((a) => a.id), [assignments])
  const [weights, setWeights] = useState<Record<string, number>>(() => defaultEqualWeights(assignmentIds))
  const [missingZero, setMissingZero] = useState(true)
  const [sortBy, setSortBy] = useState<SortMode>('rank')

  // 课堂表现分(雨课堂 / 超星 / Excel)导入状态
  const [showClassPerf, setShowClassPerf] = useState(false)
  const [classPerfLabel, setClassPerfLabel] = useState('课堂表现')
  const [classPerfText, setClassPerfText] = useState('')
  const [classPerfWeight, setClassPerfWeight] = useState(0)
  const fileRef = useRef<HTMLInputElement | null>(null)

  const parsedClassPerf = useMemo(() => parseClassPerfText(classPerfText), [classPerfText])
  const matchedClassPerf = useMemo(
    () => (parsedClassPerf.rows.length > 0 ? matchClassPerfToRoster(parsedClassPerf.rows, students) : null),
    [parsedClassPerf.rows, students],
  )
  const hasClassPerf = Boolean(matchedClassPerf && matchedClassPerf.matched > 0)

  const updateClassPerfText = (next: string) => {
    setClassPerfText(next)
    const parsed = parseClassPerfText(next)
    const matched = parsed.rows.length > 0 ? matchClassPerfToRoster(parsed.rows, students) : null
    if (matched && matched.matched > 0 && classPerfWeight === 0) {
      setClassPerfWeight(20)
    } else if (!matched || matched.matched === 0) {
      setClassPerfWeight(0)
    }
  }

  const clearClassPerf = () => {
    setClassPerfText('')
    setClassPerfWeight(0)
    if (fileRef.current) fileRef.current.value = ''
  }

  const onPickClassPerfFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    const text = await file.text()
    updateClassPerfText(text)
    setShowClassPerf(true)
  }

  const gb = useMemo(
    () =>
      computeClassGradebook(className, assignments, students, cells, {
        weights,
        missingZero,
        classPerf: hasClassPerf
          ? {
              label: classPerfLabel,
              weight: classPerfWeight,
              scoresByUserId: matchedClassPerf!.scoresByUserId,
            }
          : null,
      }),
    [className, assignments, students, cells, weights, missingZero, hasClassPerf, classPerfLabel, classPerfWeight, matchedClassPerf],
  )

  const sortedStudents = useMemo(() => {
    const copy = [...gb.students]
    if (sortBy === 'name') {
      return copy.sort((a, b) => a.name.localeCompare(b.name))
    }
    if (sortBy === 'asc') {
      return copy.sort((a, b) => {
        if (a.weightedScore !== null && b.weightedScore !== null) return a.weightedScore - b.weightedScore || a.name.localeCompare(b.name)
        if (a.weightedScore !== null) return -1
        if (b.weightedScore !== null) return 1
        return a.name.localeCompare(b.name)
      })
    }
    return copy.sort((a, b) => {
      if (a.rank !== null && b.rank !== null) return a.rank - b.rank || a.name.localeCompare(b.name)
      if (a.rank !== null) return -1
      if (b.rank !== null) return 1
      return a.name.localeCompare(b.name)
    })
  }, [gb.students, sortBy])

  const exportUrl = useMemo(() => {
    const p = new URLSearchParams()
    if (assignmentIds.length > 0) p.set('weights', serializeWeightParam(weights, assignmentIds))
    p.set('missingZero', missingZero ? '1' : '0')
    return `/api/teacher/classes/${classId}/gradebook.csv?${p.toString()}`
  }, [classId, assignmentIds, weights, missingZero])

  const downloadCombinedCsv = () => {
    const csv = toCsvWithBom(gradebookToCsvRows(gb))
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `${className}-学期成绩册.csv`
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  const resetEqual = () => setWeights(defaultEqualWeights(assignmentIds))
  const activeCount = gb.assignments.filter((a) => a.weight > 0).length

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {[
          ['班级人数', `${gb.summary.studentCount} 人`],
          ['计入任务', `${activeCount} / ${gb.assignments.length}`],
          ['班级均分', gb.summary.mean !== null ? `${gb.summary.mean} 分` : '—'],
          ['及格率', gb.summary.passRate !== null ? `${Math.round(gb.summary.passRate * 100)}%` : '—'],
          ['优秀率', gb.summary.excellentRate !== null ? `${Math.round(gb.summary.excellentRate * 100)}%` : '—'],
        ].map(([k, v]) => (
          <div key={String(k)} className="rounded-2xl border border-neutral-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900">
            <p className="text-xs text-neutral-500">{k}</p>
            <p className="mt-0.5 text-xl font-bold">{v}</p>
          </div>
        ))}
      </div>

      <section className="rounded-2xl border border-neutral-200 bg-white p-4 dark:border-neutral-800 dark:bg-neutral-900">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="font-semibold">任务权重与口径设置</h2>
            <p className="mt-0.5 text-xs text-neutral-500">
              各次任务先按满分折算为百分制，再按下方权重加权（当前总权重 {gb.totalWeight}）；权重设为 0 即排除该任务。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <button
              type="button"
              onClick={() => setShowClassPerf((v) => !v)}
              className="rounded-xl border border-neutral-300 px-3 py-1.5 hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800"
            >
              {hasClassPerf ? `课堂表现已匹配 ${matchedClassPerf!.matched} 人` : '导入课堂表现分'}
            </button>
            <button
              type="button"
              onClick={resetEqual}
              className="rounded-xl border border-neutral-300 px-3 py-1.5 hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800"
            >
              均分权重
            </button>
            {hasClassPerf ? (
              <button
                type="button"
                onClick={downloadCombinedCsv}
                className="rounded-xl bg-blue-600 px-4 py-1.5 font-medium text-white"
              >
                导出成绩册 CSV
              </button>
            ) : (
              <a href={exportUrl} className="rounded-xl bg-blue-600 px-4 py-1.5 font-medium text-white">
                导出成绩册 CSV
              </a>
            )}
          </div>
        </div>

        {showClassPerf ? (
          <div className="mt-3 space-y-3 rounded-xl border border-blue-200 bg-blue-50/50 p-3 text-sm dark:border-blue-900 dark:bg-blue-950/20">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="font-medium">导入课堂表现分（支持雨课堂、超星或 Excel 粘贴与 CSV 文件）</p>
                <p className="text-xs text-neutral-500">
                  每行写「姓名，分数」或直接复制多列表格（百分制，0 到 100 分），按姓名自动匹配本班花名册，仅在当前浏览器本地合算导出。
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="cursor-pointer rounded-lg border border-neutral-300 bg-white px-3 py-1 text-xs hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:hover:bg-neutral-800">
                  选择 CSV 文件
                  <input
                    ref={fileRef}
                    type="file"
                    accept=".csv,.tsv,.txt,text/csv,text/plain"
                    onChange={onPickClassPerfFile}
                    className="hidden"
                  />
                </label>
                {classPerfText ? (
                  <button
                    type="button"
                    onClick={clearClassPerf}
                    className="rounded-lg border border-neutral-300 px-2.5 py-1 text-xs text-neutral-600 hover:bg-neutral-100 dark:border-neutral-700 dark:text-neutral-300"
                  >
                    清空
                  </button>
                ) : null}
              </div>
            </div>

            <div className="grid gap-3 md:grid-cols-[1fr_200px]">
              <textarea
                rows={4}
                value={classPerfText}
                onChange={(e) => updateClassPerfText(e.target.value)}
                placeholder={['姓名，分数', '张三，92', '李四，88.5'].join('\n')}
                className="w-full rounded-xl border border-neutral-300 bg-white p-2.5 font-mono text-xs dark:border-neutral-700 dark:bg-neutral-950"
              />
              <div className="space-y-2 text-xs">
                <label className="block space-y-1">
                  <span className="text-neutral-500">列名称</span>
                  <input
                    value={classPerfLabel}
                    onChange={(e) => setClassPerfLabel(e.target.value)}
                    className="w-full rounded-lg border border-neutral-300 bg-white px-2.5 py-1.5 text-sm dark:border-neutral-700 dark:bg-neutral-950"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-neutral-500">课堂表现权重</span>
                  <input
                    type="number"
                    min={0}
                    max={1000}
                    value={classPerfWeight}
                    onChange={(e) => setClassPerfWeight(Math.max(0, Math.round(Number(e.target.value) || 0)))}
                    className="w-full rounded-lg border border-neutral-300 bg-white px-2.5 py-1.5 text-right text-sm dark:border-neutral-700 dark:bg-neutral-950"
                  />
                </label>
              </div>
            </div>

            {matchedClassPerf ? (
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <span className="font-medium text-emerald-700 dark:text-emerald-400">
                  已匹配 {matchedClassPerf.matched} / {matchedClassPerf.totalStudents} 人
                </span>
                {matchedClassPerf.unmatched.length > 0 ? (
                  <span className="text-amber-700 dark:text-amber-400">
                    未匹配 {matchedClassPerf.unmatched.length} 人：
                    {matchedClassPerf.unmatched
                      .slice(0, 8)
                      .map((u) => u.name)
                      .join('、')}
                    {matchedClassPerf.unmatched.length > 8 ? ' 等' : ''}
                  </span>
                ) : null}
                {matchedClassPerf.duplicates.length > 0 ? (
                  <span className="text-amber-700 dark:text-amber-400">
                    重复姓名取最后一行：{matchedClassPerf.duplicates.join('、')}
                  </span>
                ) : null}
                {parsedClassPerf.skipped.length > 0 ? (
                  <span className="text-neutral-500">忽略无法解析的行 {parsedClassPerf.skipped.length} 条</span>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 border-t border-neutral-100 pt-3 text-sm dark:border-neutral-800">
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2">
              <input type="radio" checked={missingZero} onChange={() => setMissingZero(true)} />
              <span>缺交按 0 分计（学期总评推荐）</span>
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" checked={!missingZero} onChange={() => setMissingZero(false)} />
              <span>缺交跳过（按已交任务重归一）</span>
            </label>
          </div>
          <label className="flex items-center gap-2 text-xs text-neutral-500">
            排序
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as SortMode)}
              className="rounded-lg border border-neutral-300 px-2 py-1 text-sm text-neutral-900 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
            >
              <option value="rank">总评从高到低</option>
              <option value="asc">总评从低到高</option>
              <option value="name">按学生姓名</option>
            </select>
          </label>
        </div>

        {gb.assignments.length > 0 ? (
          <div className="mt-3 grid gap-2 md:grid-cols-2 lg:grid-cols-3">
            {gb.assignments.map((a) => {
              const isClassPerf = a.id === CLASS_PERF_ID
              return (
                <div
                  key={a.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-neutral-200 p-2.5 text-sm dark:border-neutral-800"
                >
                  <div className="min-w-0">
                    {isClassPerf ? (
                      <span className="block truncate font-medium text-emerald-700 dark:text-emerald-400">{a.title}</span>
                    ) : (
                      <Link href={`/teacher/stats?assignmentId=${a.id}`} className="block truncate font-medium text-blue-600 hover:underline">
                        {a.title}
                      </Link>
                    )}
                    <p className="text-xs text-neutral-500">
                      {isClassPerf ? '课堂导入' : (MODE_LABEL[a.mode] ?? a.mode)} · 满分 {a.fullScore} ·{' '}
                      {isClassPerf ? '已录' : '已交'} {a.submittedCount} / {gb.summary.studentCount}
                      {a.avgPct !== null ? ` · 均分 ${a.avgPct}%` : ''}
                    </p>
                  </div>
                  <label className="flex shrink-0 items-center gap-1 text-xs text-neutral-500">
                    权重
                    <input
                      type="number"
                      min={0}
                      max={1000}
                      value={isClassPerf ? classPerfWeight : (weights[a.id] ?? 0)}
                      onChange={(e) => {
                        const v = Math.max(0, Math.round(Number(e.target.value) || 0))
                        if (isClassPerf) setClassPerfWeight(v)
                        else setWeights((prev) => ({ ...prev, [a.id]: v }))
                      }}
                      className="w-16 rounded-lg border border-neutral-300 px-2 py-1 text-right text-sm text-neutral-900 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
                    />
                  </label>
                </div>
              )
            })}
          </div>
        ) : (
          <p className="mt-3 text-sm text-neutral-400">这个班级还没有布置过任务。</p>
        )}
      </section>

      <section className="overflow-x-auto rounded-2xl border border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900">
        <table className="w-full border-collapse text-sm">
          <thead className="bg-neutral-100 text-left dark:bg-neutral-800">
            <tr>
              <th className="p-3">排名</th>
              <th className="p-3">学生</th>
              <th className="p-3">加权总评</th>
              <th className="p-3">等级</th>
              <th className="p-3">完成度</th>
              {gb.assignments.map((a) => (
                <th key={a.id} className="p-3 whitespace-nowrap">
                  <span className="block max-w-36 truncate">{a.title}</span>
                  <span className="text-xs font-normal text-neutral-500">
                    满分 {a.fullScore} · 权重 {a.weight}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sortedStudents.map((s) => (
              <tr key={s.userId} className="border-t border-neutral-200 dark:border-neutral-800">
                <td className="p-3 font-mono text-neutral-500">{s.rank ?? '—'}</td>
                <td className="p-3 whitespace-nowrap font-medium">
                  <Link href={`/teacher/stats?studentId=${s.userId}`} className="text-blue-600 hover:underline">
                    {s.name}
                  </Link>
                </td>
                <td className="p-3 font-semibold">
                  {s.weightedScore !== null ? `${s.weightedScore}` : '—'}
                  {s.hasPending ? <span className="ml-1 text-xs font-normal text-amber-600">含待评</span> : null}
                </td>
                <td className="p-3">
                  <span className={`rounded-full px-2 py-0.5 text-xs ${BAND_CLS[s.band]}`}>{s.band}</span>
                </td>
                <td className="p-3 whitespace-nowrap text-neutral-500">
                  {s.submittedCount} / {activeCount}
                </td>
                {s.cells.map((c) => {
                  const submitted = c.status === 'submitted' || c.status === 'graded' || c.status === 'released'
                  return (
                    <td key={c.assignmentId} className="p-3 whitespace-nowrap">
                      {!submitted ? (
                        <span className="text-xs text-neutral-400">
                          {c.assignmentId === CLASS_PERF_ID ? '未录入' : c.status === 'in_progress' ? '作答中' : '未交'}
                        </span>
                      ) : c.score === null ? (
                        <span className="text-xs text-amber-600">待评</span>
                      ) : (
                        <span>
                          {c.score}
                          {c.pct !== null && c.assignmentId !== CLASS_PERF_ID ? (
                            <span className="ml-1 text-xs text-neutral-400">（{c.pct}%）</span>
                          ) : null}
                          {c.pending ? <span className="ml-1 text-xs text-amber-600">待评</span> : null}
                        </span>
                      )}
                    </td>
                  )
                })}
              </tr>
            ))}
            {sortedStudents.length === 0 ? (
              <tr>
                <td className="p-6 text-center text-neutral-400" colSpan={5 + gb.assignments.length}>
                  班级里还没有学生。
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </section>
    </div>
  )
}
