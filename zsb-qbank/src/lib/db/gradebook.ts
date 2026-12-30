import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { Db } from './client'
import { assignments, attempts, classMembers, classes, items, responses, users } from './schema'
import { studentAnswerText } from '@/lib/ai/prompts'
import { studentAnswerSchema } from '@/lib/schema/paper'
import type { GradebookAssignmentInput, GradebookCellInput, GradebookStudentInput } from '@/lib/stats/gradebook'

// 班级学期成绩册数据装载(Stage 4):按与 assignmentRoster / loadStudentOverview 完全一致的口径
// 聚合班级成员 × 全班任务(每人每任务取最近一次已交作答,未交才取作答中)及满分、待评标记。

export interface LoadedClassGradebook {
  classId: string
  className: string
  joinCode: string
  assignments: GradebookAssignmentInput[]
  students: GradebookStudentInput[]
  cells: Record<string, GradebookCellInput>
}

export async function loadClassGradebookData(db: Db, teacherId: string, classId: string): Promise<LoadedClassGradebook | null> {
  const cls = await db.query.classes.findFirst({ where: and(eq(classes.id, classId), eq(classes.teacherId, teacherId)) })
  if (!cls) return null

  const memberRows = await db
    .select({ userId: classMembers.userId, name: users.name })
    .from(classMembers)
    .innerJoin(users, eq(users.id, classMembers.userId))
    .where(eq(classMembers.classId, cls.id))
    .orderBy(asc(classMembers.joinedAt))

  const taskRows = await db
    .select()
    .from(assignments)
    .where(eq(assignments.classId, cls.id))
    .orderBy(asc(assignments.createdAt))

  const students: GradebookStudentInput[] = memberRows.map((m) => ({
    userId: m.userId,
    name: m.name ?? '（未命名）',
  }))

  if (taskRows.length === 0) {
    return { classId: cls.id, className: cls.name, joinCode: cls.joinCode, assignments: [], students, cells: {} }
  }

  // 计算每个任务的真实满分(整卷 = 该卷全部已审核小题分值和;勾选子集 = 所选小题分值和)
  const paperIds = [...new Set(taskRows.map((t) => t.paperId).filter((x): x is string => Boolean(x)))]
  const itemRows = paperIds.length
    ? await db
        .select({ id: items.id, paperId: items.paperId, score: items.score })
        .from(items)
        .where(and(inArray(items.paperId, paperIds), eq(items.status, 'approved')))
    : []

  const taskItemsById = new Map<string, Set<string>>()
  const gradebookAssignments: GradebookAssignmentInput[] = taskRows.map((t) => {
    const scoped = itemRows.filter((it) => it.paperId === t.paperId && (!t.itemIds?.length || t.itemIds.includes(it.id)))
    taskItemsById.set(t.id, new Set(scoped.map((it) => it.id)))
    const fullScore = scoped.reduce((sum, it) => sum + it.score, 0)
    return {
      id: t.id,
      title: t.title,
      mode: t.mode,
      fullScore,
      createdAt: t.createdAt.toISOString(),
    }
  })

  // 取每个学生在每个任务下的代表性作答:优先最近一次已交的,其次作答中的
  const taskIds = taskRows.map((t) => t.id)
  const studentIds = students.map((s) => s.userId)
  const attemptRows =
    studentIds.length > 0
      ? await db
          .select()
          .from(attempts)
          .where(and(inArray(attempts.assignmentId, taskIds), inArray(attempts.userId, studentIds)))
          .orderBy(sql`(${attempts.status} = 'in_progress')`, desc(attempts.startedAt))
      : []

  const repAttempt = new Map<string, typeof attempts.$inferSelect>()
  for (const a of attemptRows) {
    if (!a.assignmentId) continue
    const key = `${a.userId}|${a.assignmentId}`
    if (!repAttempt.has(key)) repAttempt.set(key, a)
  }

  // 检查已交作答是否存在待评非空小题
  const submittedIds = [...repAttempt.values()].filter((a) => a.status !== 'in_progress').map((a) => a.id)
  const respRows =
    submittedIds.length > 0
      ? await db
          .select({ attemptId: responses.attemptId, itemId: responses.itemId, score: responses.score, answer: responses.answer })
          .from(responses)
          .where(inArray(responses.attemptId, submittedIds))
      : []

  const pendingByAttempt = new Set<string>()
  const attemptAssignmentMap = new Map<string, string>()
  for (const a of repAttempt.values()) if (a.assignmentId) attemptAssignmentMap.set(a.id, a.assignmentId)
  for (const r of respRows) {
    if (r.score !== null) continue
    const aid = attemptAssignmentMap.get(r.attemptId)
    const scope = aid ? taskItemsById.get(aid) : undefined
    if (scope && !scope.has(r.itemId)) continue
    const txt = studentAnswerText(studentAnswerSchema.safeParse(r.answer).data ?? null)
    if (txt.trim() !== '') pendingByAttempt.add(r.attemptId)
  }

  const cells: Record<string, GradebookCellInput> = {}
  for (const [key, a] of repAttempt.entries()) {
    cells[key] = {
      status: a.status,
      score: a.status === 'in_progress' ? null : a.totalScore,
      pending: a.status !== 'in_progress' && pendingByAttempt.has(a.id),
    }
  }

  return {
    classId: cls.id,
    className: cls.name,
    joinCode: cls.joinCode,
    assignments: gradebookAssignments,
    students,
    cells,
  }
}
