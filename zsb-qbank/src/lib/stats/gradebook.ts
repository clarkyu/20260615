// 班级学期成绩册 / 多任务加权总评(Stage 4,纯函数,零 DB/网络依赖):
// 借鉴 Hi-Homework review.ts 与 P0 跨量表归一化经验:
//   · 每个任务先按各自满分归一化为 0–100 百分制(解决 40 分演讲 + 100 分真题 + 50 分抽测混算偏差)
//   · 支持教师按任务分配整数权重(weight=0 即排除非正式练习),默认均分 Σ=100
//   · 支持「缺交按 0 分计(missingZero=true,学期定论)」与「缺交跳过重归一(missingZero=false)」两种口径
//   · 输出每位学生加权总评、等级、并列排名(1, 2, 2, 4),及全班均值/中位/及格率/优秀率与 CSV 行。

export interface GradebookAssignmentInput {
  id: string
  title: string
  mode: string
  fullScore: number
  createdAt: string
}

export interface GradebookStudentInput {
  userId: string
  name: string
}

export interface GradebookCellInput {
  status: string // not_started | in_progress | submitted | graded | released
  score: number | null
  pending: boolean
}

export const CLASS_PERF_ID = '__class_perf__'

export interface GradebookClassPerfInput {
  /** 列标题,默认「课堂表现」 */
  label?: string
  /** 权重(非负整数;设为 0 即仅展示不计入总评) */
  weight: number
  /** userId -> 百分制分数(0–100) */
  scoresByUserId: Record<string, number | null | undefined>
}

export interface GradebookOptions {
  /** assignmentId -> 权重(非负整数;未传时按默认均分权重) */
  weights?: Record<string, number>
  /** true:缺交计 0 分(默认);false:仅对已交且有效权重任务重归一 */
  missingZero?: boolean
  /** 可选:外部导入的课堂表现分(雨课堂 / 超星 / Excel),作为 100 分制列纳入加权总评与 CSV 导出 */
  classPerf?: GradebookClassPerfInput | null
}

export interface GradebookCell {
  assignmentId: string
  status: string
  score: number | null
  fullScore: number
  /** 归一化百分制(0–100,保留 1 位小数);未交或无有效满分为 null */
  pct: number | null
  pending: boolean
}

export type GradeBand = '优秀' | '良好' | '中等' | '及格' | '待提高' | '—'

export interface GradebookStudentRow {
  userId: string
  name: string
  cells: GradebookCell[]
  submittedCount: number
  missingCount: number
  hasPending: boolean
  /** 百分制加权总评(0–100,保留 1 位小数);无可算任务时为 null */
  weightedScore: number | null
  band: GradeBand
  /** 并列排名(1, 2, 2, 4);总评为 null 时为 null */
  rank: number | null
}

export interface GradebookAssignmentSummary {
  id: string
  title: string
  mode: string
  fullScore: number
  weight: number
  submittedCount: number
  submissionRate: number
  avgScore: number | null
  avgPct: number | null
}

export interface ClassGradebook {
  className: string
  missingZero: boolean
  totalWeight: number
  assignments: GradebookAssignmentSummary[]
  students: GradebookStudentRow[]
  summary: {
    studentCount: number
    rankedCount: number
    mean: number | null
    median: number | null
    passRate: number | null
    excellentRate: number | null
  }
}

const SUBMITTED = new Set(['submitted', 'graded', 'released'])
const round1 = (x: number) => Math.round(x * 10) / 10

/** 为 n 个任务生成默认均分整数权重(Σ = 100,余数给第一项)。 */
export function defaultEqualWeights(assignmentIds: string[]): Record<string, number> {
  const n = assignmentIds.length
  const out: Record<string, number> = {}
  if (n === 0) return out
  const base = Math.floor(100 / n)
  const rem = 100 - base * n
  assignmentIds.forEach((id, idx) => {
    out[id] = base + (idx < rem ? 1 : 0)
  })
  return out
}

export function gradeBandOf(score: number | null): GradeBand {
  if (score === null) return '—'
  if (score >= 90) return '优秀'
  if (score >= 80) return '良好'
  if (score >= 70) return '中等'
  if (score >= 60) return '及格'
  return '待提高'
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return round1(s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2)
}

/** 解析 URL 查询串里的权重参数,形如 `id1:30,id2:70`。 */
export function parseWeightParam(raw: string | null | undefined, allowedIds: string[]): Record<string, number> | undefined {
  if (!raw || !raw.trim()) return undefined
  const allowed = new Set(allowedIds)
  const parsed: Record<string, number> = {}
  let hits = 0
  for (const part of raw.split(',')) {
    const [id, val] = part.split(':')
    if (!id || !allowed.has(id)) continue
    const n = Number(val)
    if (!Number.isFinite(n) || n < 0 || n > 1000) continue
    parsed[id] = Math.round(n)
    hits++
  }
  return hits > 0 ? parsed : undefined
}

/** 序列化权重对象供导出 CSV 链接复用。 */
export function serializeWeightParam(weights: Record<string, number>, assignmentIds: string[]): string {
  return assignmentIds.map((id) => `${id}:${Math.max(0, Math.round(weights[id] ?? 0))}`).join(',')
}

export function computeClassGradebook(
  className: string,
  assignments: GradebookAssignmentInput[],
  students: GradebookStudentInput[],
  cellMap: Record<string, GradebookCellInput>, // key = `${userId}|${assignmentId}`
  opts: GradebookOptions = {},
): ClassGradebook {
  const missingZero = opts.missingZero ?? true
  const defaults = defaultEqualWeights(assignments.map((a) => a.id))
  const effectiveAssignments: GradebookAssignmentInput[] = [...assignments]
  const weights: Record<string, number> = {}
  for (const a of assignments) {
    const w = opts.weights?.[a.id]
    weights[a.id] = typeof w === 'number' && Number.isFinite(w) && w >= 0 ? Math.round(w) : (defaults[a.id] ?? 0)
  }

  let effectiveCellMap = cellMap
  if (opts.classPerf) {
    const cpWeight = Number.isFinite(opts.classPerf.weight) && opts.classPerf.weight >= 0 ? Math.round(opts.classPerf.weight) : 0
    effectiveAssignments.push({
      id: CLASS_PERF_ID,
      title: opts.classPerf.label?.trim() || '课堂表现',
      mode: 'classroom',
      fullScore: 100,
      createdAt: '',
    })
    weights[CLASS_PERF_ID] = cpWeight
    effectiveCellMap = { ...cellMap }
    for (const st of students) {
      const rawScore = opts.classPerf.scoresByUserId[st.userId]
      if (typeof rawScore === 'number' && Number.isFinite(rawScore)) {
        effectiveCellMap[`${st.userId}|${CLASS_PERF_ID}`] = {
          status: 'graded',
          score: round1(Math.min(100, Math.max(0, rawScore))),
          pending: false,
        }
      }
    }
  }

  const activeAssignments = effectiveAssignments.filter((a) => (weights[a.id] ?? 0) > 0)
  const totalWeight = activeAssignments.reduce((s, a) => s + (weights[a.id] ?? 0), 0)

  const rows: GradebookStudentRow[] = students.map((st) => {
    let submittedCount = 0
    let missingCount = 0
    let hasPending = false
    let weightedSum = 0
    let effectiveWeight = 0

    const cells: GradebookCell[] = effectiveAssignments.map((a) => {
      const raw = effectiveCellMap[`${st.userId}|${a.id}`]
      const status = raw?.status ?? 'not_started'
      const isSubmitted = SUBMITTED.has(status)
      const score = isSubmitted && typeof raw?.score === 'number' ? raw.score : null
      const pending = isSubmitted && raw?.pending === true
      const pct = score !== null && a.fullScore > 0 ? round1(Math.min(100, Math.max(0, (score / a.fullScore) * 100))) : null
      const w = weights[a.id] ?? 0

      if (w > 0) {
        if (isSubmitted) {
          submittedCount++
          if (pending) hasPending = true
          if (pct !== null) {
            weightedSum += pct * w
            effectiveWeight += w
          } else if (missingZero) {
            effectiveWeight += w
          }
        } else {
          missingCount++
          if (missingZero) effectiveWeight += w
        }
      }

      return { assignmentId: a.id, status, score, fullScore: a.fullScore, pct, pending }
    })

    const weightedScore = effectiveWeight > 0 ? round1(weightedSum / effectiveWeight) : null
    return {
      userId: st.userId,
      name: st.name,
      cells,
      submittedCount,
      missingCount,
      hasPending,
      weightedScore,
      band: gradeBandOf(weightedScore),
      rank: null,
    }
  })

  // 并列竞争排名(1, 2, 2, 4)
  const ranked = rows
    .filter((r) => r.weightedScore !== null)
    .sort((a, b) => (b.weightedScore ?? 0) - (a.weightedScore ?? 0) || a.name.localeCompare(b.name))
  let prevScore: number | null = null
  let prevRank = 0
  ranked.forEach((r, idx) => {
    if (prevScore !== null && r.weightedScore === prevScore) {
      r.rank = prevRank
    } else {
      r.rank = idx + 1
      prevRank = r.rank
      prevScore = r.weightedScore
    }
  })

  const assignmentSummaries: GradebookAssignmentSummary[] = effectiveAssignments.map((a, ai) => {
    const submittedScores: number[] = []
    const submittedPcts: number[] = []
    let subCount = 0
    for (const r of rows) {
      const c = r.cells[ai]!
      if (SUBMITTED.has(c.status)) {
        subCount++
        if (c.score !== null && !c.pending) submittedScores.push(c.score)
        if (c.pct !== null && !c.pending) submittedPcts.push(c.pct)
      }
    }
    return {
      id: a.id,
      title: a.title,
      mode: a.mode,
      fullScore: a.fullScore,
      weight: weights[a.id] ?? 0,
      submittedCount: subCount,
      submissionRate: students.length > 0 ? Math.round((subCount / students.length) * 1000) / 1000 : 0,
      avgScore: submittedScores.length ? round1(submittedScores.reduce((s, x) => s + x, 0) / submittedScores.length) : null,
      avgPct: submittedPcts.length ? round1(submittedPcts.reduce((s, x) => s + x, 0) / submittedPcts.length) : null,
    }
  })

  const validTotals = rows.map((r) => r.weightedScore).filter((x): x is number => x !== null)
  const summary = {
    studentCount: students.length,
    rankedCount: validTotals.length,
    mean: validTotals.length ? round1(validTotals.reduce((a, b) => a + b, 0) / validTotals.length) : null,
    median: median(validTotals),
    passRate: validTotals.length ? Math.round((validTotals.filter((x) => x >= 60).length / validTotals.length) * 1000) / 1000 : null,
    excellentRate: validTotals.length ? Math.round((validTotals.filter((x) => x >= 90).length / validTotals.length) * 1000) / 1000 : null,
  }

  return {
    className,
    missingZero,
    totalWeight,
    assignments: assignmentSummaries,
    students: rows,
    summary,
  }
}

/** 导出学期成绩册 CSV 行(可直接传给 toCsvWithBom)。 */
export function gradebookToCsvRows(gb: ClassGradebook): unknown[][] {
  const rows: unknown[][] = [
    [
      `${gb.className} · 学期成绩册`,
      `缺交口径：${gb.missingZero ? '缺交计 0 分' : '缺交跳过重归一'}`,
      `总权重 ${gb.totalWeight}`,
      gb.summary.mean !== null ? `班级均分 ${gb.summary.mean}` : '',
      gb.summary.passRate !== null ? `及格率 ${Math.round(gb.summary.passRate * 100)}%` : '',
    ],
    [
      '排名',
      '学生',
      '加权总评（百分制）',
      '等级',
      '已交 / 计入任务',
      ...gb.assignments.map((a) => `${a.title}（满分 ${a.fullScore}｜权重 ${a.weight}）`),
    ],
  ]

  const activeCount = gb.assignments.filter((a) => a.weight > 0).length
  const sorted = [...gb.students].sort((a, b) => {
    if (a.rank !== null && b.rank !== null) return a.rank - b.rank || a.name.localeCompare(b.name)
    if (a.rank !== null) return -1
    if (b.rank !== null) return 1
    return a.name.localeCompare(b.name)
  })

  for (const s of sorted) {
    rows.push([
      s.rank ?? '',
      s.name,
      s.weightedScore ?? '',
      s.band,
      `${s.submittedCount} / ${activeCount}`,
      ...s.cells.map((c) => {
        if (!SUBMITTED.has(c.status)) return c.assignmentId === CLASS_PERF_ID ? '未录入' : '未交'
        if (c.score === null) return '待评'
        return `${c.score}${c.pending ? '（待评）' : ''}`
      }),
    ])
  }

  rows.push([])
  rows.push([
    '',
    '班级平均（原始分 / 百分制）',
    gb.summary.mean ?? '',
    gb.summary.median !== null ? `中位 ${gb.summary.median}` : '',
    '',
    ...gb.assignments.map((a) => (a.avgScore !== null ? `${a.avgScore}（${a.avgPct ?? '—'}%）` : '—')),
  ])
  return rows
}
