import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import {
  computeClassGradebook,
  defaultEqualWeights,
  gradeBandOf,
  gradebookToCsvRows,
  parseWeightParam,
  serializeWeightParam,
  type GradebookAssignmentInput,
  type GradebookCellInput,
  type GradebookStudentInput,
} from '@/lib/stats/gradebook'
import { getDb, type Db } from '@/lib/db/client'
import { assignments, attempts, classMembers, classes, items, responses, users } from '@/lib/db/schema'
import { loadClassGradebookData } from '@/lib/db/gradebook'

const AS: GradebookAssignmentInput[] = [
  { id: 't-speech', title: 'Unit 1 演讲', mode: 'practice', fullScore: 40, createdAt: '2026-09-01T00:00:00Z' },
  { id: 't-exam', title: '期中模考', mode: 'exam', fullScore: 100, createdAt: '2026-09-15T00:00:00Z' },
  { id: 't-warmup', title: '课前热身', mode: 'practice', fullScore: 20, createdAt: '2026-09-20T00:00:00Z' },
]

const ST: GradebookStudentInput[] = [
  { userId: 'u1', name: '张一' },
  { userId: 'u2', name: '李二' },
  { userId: 'u3', name: '王三' },
  { userId: 'u4', name: '赵四' },
]

const CELLS: Record<string, GradebookCellInput> = {
  // 张一:演讲 32/40(80%) + 模考 90/100(90%) → 权重 40:60 = 86.0(良好)
  'u1|t-speech': { status: 'graded', score: 32, pending: false },
  'u1|t-exam': { status: 'released', score: 90, pending: false },
  'u1|t-warmup': { status: 'graded', score: 10, pending: false },
  // 李二:演讲 40/40(100%) + 模考 80/100(80%) → 权重 40:60 = 88.0(良好)
  'u2|t-speech': { status: 'graded', score: 40, pending: false },
  'u2|t-exam': { status: 'released', score: 80, pending: false },
  // 王三:与张一同分 86.0 → 并列第 2(1, 2, 2, 4)
  'u3|t-speech': { status: 'graded', score: 32, pending: false },
  'u3|t-exam': { status: 'released', score: 90, pending: false },
  // 赵四:只交了演讲 36/40(90%),缺交模考
  'u4|t-speech': { status: 'graded', score: 36, pending: false },
}

describe('computeClassGradebook 班级学期成绩册(Stage 4)', () => {
  it('默认均分权重 Σ=100,权重查询参数解析与序列化闭环', () => {
    const eqW = defaultEqualWeights(['a', 'b', 'c'])
    expect(eqW).toEqual({ a: 34, b: 33, c: 33 })
    const raw = serializeWeightParam({ 't-speech': 40, 't-exam': 60, 't-warmup': 0 }, ['t-speech', 't-exam', 't-warmup'])
    expect(raw).toBe('t-speech:40,t-exam:60,t-warmup:0')
    expect(parseWeightParam(raw, ['t-speech', 't-exam', 't-warmup'])).toEqual({ 't-speech': 40, 't-exam': 60, 't-warmup': 0 })
    expect(gradeBandOf(92)).toBe('优秀')
    expect(gradeBandOf(85)).toBe('良好')
    expect(gradeBandOf(75)).toBe('中等')
    expect(gradeBandOf(60)).toBe('及格')
    expect(gradeBandOf(59.9)).toBe('待提高')
    expect(gradeBandOf(null)).toBe('—')
  })

  it('跨量表百分制归一化 + 权重 0 排除 + 并列排名(1, 2, 2, 4) + 缺交计 0 口径', () => {
    const gb = computeClassGradebook('2026 级 1 班', AS, ST, CELLS, {
      weights: { 't-speech': 40, 't-exam': 60, 't-warmup': 0 },
      missingZero: true,
    })
    expect(gb.totalWeight).toBe(100)
    const byId = new Map(gb.students.map((s) => [s.userId, s]))
    expect(byId.get('u2')).toMatchObject({ weightedScore: 88, band: '良好', rank: 1, submittedCount: 2, missingCount: 0 })
    expect(byId.get('u1')).toMatchObject({ weightedScore: 86, band: '良好', rank: 2, submittedCount: 2, missingCount: 0 })
    expect(byId.get('u3')).toMatchObject({ weightedScore: 86, band: '良好', rank: 2, submittedCount: 2, missingCount: 0 })
    // 赵四:90% * 0.4 + 0% * 0.6 = 36.0 → 排第 4(跳过 3!)
    expect(byId.get('u4')).toMatchObject({ weightedScore: 36, band: '待提高', rank: 4, submittedCount: 1, missingCount: 1 })
    expect(gb.summary).toMatchObject({ studentCount: 4, rankedCount: 4, mean: 74, median: 86, passRate: 0.75, excellentRate: 0 })
  })

  it('缺交跳过重归一(missingZero=false)只按已交任务折算,并能导出完整 CSV 行', () => {
    const gb = computeClassGradebook('2026 级 1 班', AS, ST, CELLS, {
      weights: { 't-speech': 40, 't-exam': 60, 't-warmup': 0 },
      missingZero: false,
    })
    const u4 = gb.students.find((s) => s.userId === 'u4')!
    expect(u4).toMatchObject({ weightedScore: 90, band: '优秀', rank: 1 })

    const csv = gradebookToCsvRows(gb)
    expect(String(csv[0]?.[0])).toContain('2026 级 1 班 · 学期成绩册')
    expect(csv[1]?.slice(0, 4)).toEqual(['排名', '学生', '加权总评（百分制）', '等级'])
    expect(csv[2]?.[1]).toBe('赵四')
    expect(csv[2]?.[2]).toBe(90)
  })
})

const url = process.env.DATABASE_URL
const RUN = `${Date.now()}`

describe.skipIf(!url)('loadClassGradebookData 班级成绩册真库装载(Stage 4)', () => {
  let db: Db
  let teacherId: string
  let studentId: string
  let classId: string
  const assignmentIds: string[] = []
  const attemptIds: string[] = []

  beforeAll(async () => {
    db = getDb()
    const [t] = await db.insert(users).values({ casdoorSub: `test-gb-t-${RUN}`, name: '成绩册老师', role: 'teacher' }).returning({ id: users.id })
    const [s] = await db.insert(users).values({ casdoorSub: `test-gb-s-${RUN}`, name: '成绩册学生', role: 'student' }).returning({ id: users.id })
    teacherId = t!.id
    studentId = s!.id
    const [c] = await db.insert(classes).values({ teacherId, name: `成绩册测试班-${RUN}`, joinCode: `G${RUN.slice(-5)}` }).returning({ id: classes.id })
    classId = c!.id
    await db.insert(classMembers).values({ classId, userId: studentId })

    const oralItems = await db.select({ id: items.id, score: items.score }).from(items).where(eq(items.paperId, 'english-oral-speech-unit-1'))
    expect(oralItems.length).toBe(5)
    // 任务 1:整卷(100 分),学生得分 80
    const [a1] = await db
      .insert(assignments)
      .values({ classId, paperId: 'english-oral-speech-unit-1', title: '口语整卷', mode: 'practice', createdBy: teacherId })
      .returning({ id: assignments.id })
    // 任务 2:子集勾选前 2 题,学生留 1 道待评小题
    const subset = oralItems.slice(0, 2)
    const [a2] = await db
      .insert(assignments)
      .values({ classId, paperId: 'english-oral-speech-unit-1', itemIds: subset.map((x) => x.id), title: '子集小测', mode: 'practice', createdBy: teacherId })
      .returning({ id: assignments.id })
    assignmentIds.push(a1!.id, a2!.id)

    const [att1] = await db
      .insert(attempts)
      .values({ userId: studentId, paperId: 'english-oral-speech-unit-1', assignmentId: a1!.id, mode: 'practice', status: 'graded', totalScore: 80 })
      .returning({ id: attempts.id })
    const [att2] = await db
      .insert(attempts)
      .values({ userId: studentId, paperId: 'english-oral-speech-unit-1', assignmentId: a2!.id, mode: 'practice', status: 'submitted', totalScore: subset[0]!.score })
      .returning({ id: attempts.id })
    attemptIds.push(att1!.id, att2!.id)

    await db.insert(responses).values({
      attemptId: att2!.id,
      itemId: subset[1]!.id,
      answer: { type: 'text', value: 'pending answer' },
      score: null,
      clientUpdatedAt: new Date(),
    })
  })

  afterAll(async () => {
    if (!db) return
    if (attemptIds.length) await db.delete(attempts).where(inArray(attempts.id, attemptIds))
    if (assignmentIds.length) await db.delete(assignments).where(inArray(assignments.id, assignmentIds))
    if (classId) await db.delete(classes).where(eq(classes.id, classId))
    const uids = [teacherId, studentId].filter(Boolean)
    if (uids.length) await db.delete(users).where(inArray(users.id, uids))
  })

  it('准确计算整卷与勾选子集任务满分、代表性作答与待评标记', async () => {
    const data = await loadClassGradebookData(db, teacherId, classId)
    expect(data).not.toBeNull()
    expect(data!.students).toHaveLength(1)
    expect(data!.assignments.map((a) => a.title)).toEqual(['口语整卷', '子集小测'])
    expect(data!.assignments[0]!.fullScore).toBe(100)
    expect(data!.assignments[1]!.fullScore).toBeGreaterThan(0)
    expect(data!.assignments[1]!.fullScore).toBeLessThan(100)

    const cell1 = data!.cells[`${studentId}|${assignmentIds[0]}`]
    const cell2 = data!.cells[`${studentId}|${assignmentIds[1]}`]
    expect(cell1).toMatchObject({ status: 'graded', score: 80, pending: false })
    expect(cell2).toMatchObject({ status: 'submitted', pending: true })

    // 另一位老师无权读取该班成绩册
    expect(await loadClassGradebookData(db, studentId, classId)).toBeNull()
  })
})

describe('课堂表现分导入与学期成绩册合并(Stage 5)', () => {
  it('解析 CSV / TSV / 中文逗号 / 3 列含学号与表头,过滤非法行并钳位到 0–100', async () => {
    const { parseClassPerfText, matchClassPerfToRoster } = await import('@/lib/stats/class-perf-paste')

    const pasted = [
      '\uFEFF学号\t姓名\t班级\t签到\t课堂总分',
      '2026001\t张一\t1班\t10\t95',
      '2026002,李二,1班,8,108分',
      '"2026003","王三","1班","9","84.5%"',
      '张一，90', // 重复姓名取最后一条
      '外班同学 88',
      '无效单列行',
    ].join('\n')

    const parsed = parseClassPerfText(pasted)
    expect(parsed.rows).toHaveLength(5)
    expect(parsed.skipped).toHaveLength(1)
    expect(parsed.rows.map((r) => [r.name, r.score])).toEqual([
      ['张一', 95],
      ['李二', 100],
      ['王三', 84.5],
      ['张一', 90],
      ['外班同学', 88],
    ])

    const matched = matchClassPerfToRoster(parsed.rows, ST)
    expect(matched.matched).toBe(3)
    expect(matched.totalStudents).toBe(4)
    expect(matched.scoresByUserId).toEqual({ u1: 90, u2: 100, u3: 84.5 })
    expect(matched.duplicates).toEqual(['张一'])
    expect(matched.unmatched).toEqual([{ name: '外班同学', score: 88 }])
  })

  it('无表头多列(学号, 姓名, 分数)与纯空格两列都能准确提取', async () => {
    const { parseClassPerfText } = await import('@/lib/stats/class-perf-paste')
    const parsed = parseClassPerfText('202601, 张一, 92.4\n李二 77.65\n王三；-5')
    expect(parsed.rows.map((r) => [r.name, r.score])).toEqual([
      ['张一', 92.4],
      ['李二', 77.7],
      ['王三', 0],
    ])
  })

  it('将课堂表现分按权重合算进 ClassGradebook 总评与导出 CSV 行', async () => {
    const { CLASS_PERF_ID } = await import('@/lib/stats/gradebook')
    const gb = computeClassGradebook('2026 级 1 班', AS, ST, CELLS, {
      weights: { 't-speech': 40, 't-exam': 40, 't-warmup': 0 },
      missingZero: true,
      classPerf: {
        label: '雨课堂表现',
        weight: 20,
        scoresByUserId: { u1: 100, u2: 80, u3: 90 }, // 赵四未录入 → 缺交计 0 分
      },
    })

    expect(gb.totalWeight).toBe(100)
    const cpSummary = gb.assignments.find((a) => a.id === CLASS_PERF_ID)
    expect(cpSummary).toMatchObject({ title: '雨课堂表现', mode: 'classroom', fullScore: 100, weight: 20, submittedCount: 3, avgScore: 90 })

    const byId = new Map(gb.students.map((s) => [s.userId, s]))
    // 张一: 80*0.4 + 90*0.4 + 100*0.2 = 32 + 36 + 20 = 88.0
    // 李二: 100*0.4 + 80*0.4 + 80*0.2 = 40 + 32 + 16 = 88.0 (与张一并列第 1!)
    // 王三: 80*0.4 + 90*0.4 + 90*0.2 = 32 + 36 + 18 = 86.0 (排第 3)
    // 赵四: 90*0.4 + 0*0.4 + 0*0.2 = 36.0 (排第 4)
    expect(byId.get('u1')).toMatchObject({ weightedScore: 88, rank: 1 })
    expect(byId.get('u2')).toMatchObject({ weightedScore: 88, rank: 1 })
    expect(byId.get('u3')).toMatchObject({ weightedScore: 86, rank: 3 })
    expect(byId.get('u4')).toMatchObject({ weightedScore: 36, rank: 4 })

    const csv = gradebookToCsvRows(gb)
    expect(csv[1]!.some((h) => String(h).includes('雨课堂表现（满分 100｜权重 20）'))).toBe(true)
    const zhaoRow = csv.find((r) => r[1] === '赵四')!
    expect(zhaoRow[zhaoRow.length - 1]).toBe('未录入')
  })
})
