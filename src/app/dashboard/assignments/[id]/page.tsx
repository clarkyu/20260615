import { cache } from 'react'
import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { ChevronLeft, Eye } from 'lucide-react'
import { requireStaff, getCurrentUser } from '@/lib/auth'
import { getDb } from '@/lib/db'
import { getT } from '@/lib/i18n-server'
import { modelsForCapability } from '@/lib/ai/registry'
import { countViolations } from '@/lib/domain/grading'
import { parseRubricPoints, rubricMaxScore } from '@/lib/domain/rubric'
import { representativeSubmission } from '@/lib/domain/submit'
import { phaseItemType } from '@/lib/phase-item-type'
import { parseChoices, sameChoiceSet } from '@/lib/choices'
import { clip } from '@/lib/text'
import * as assignmentRepo from '@/lib/repo/assignments'
import * as userRepo from '@/lib/repo/users'
import { GradingClient } from './grading-client'

// generateMetadata 与页面主体共用这一份详情读取(React cache 同请求去重,复查 R23):
// 页签标题不再单独多查一次。Scoped exactly like the page(own offering for a TEACHER,
// 学生一律 null)so a guessed id can't leak another teacher's title.
const loadAssignmentDetail = cache(async (assignmentId: number) => {
  const user = await getCurrentUser()
  if (!user?.schoolId || user.role === 'STUDENT') return null
  const prisma = await getDb()
  return assignmentRepo.findDetailForStaff(prisma, assignmentId, user.schoolId, user.userId, user.role)
})

// Tab title = the assignment's own title (teachers often have several grading tabs open).
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  const { t } = await getT()
  const fallback = { title: t('nav.assignments') }
  const id = Number((await params).id)
  if (!Number.isInteger(id)) return fallback
  const a = await loadAssignmentDetail(id)
  return a ? { title: a.title } : fallback
}

export default async function AssignmentDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const assignmentId = Number(id)
  if (!Number.isInteger(assignmentId)) notFound()

  const user = await requireStaff()
  const prisma = await getDb()
  const { t } = await getT()
  if (!user.schoolId) redirect('/dashboard')

  const assignment = await loadAssignmentDetail(assignmentId)
  if (!assignment) notFound()

  // A submission is per-phase: keep ONE representative per (student, phase) — the latest
  // NON-DRAFT attempt when one exists, else the in-progress draft. Same contract as the
  // student's own status screens (domain/submit.representativeSubmission): starting a redo
  // creates a higher-attempt DRAFT which must NOT shadow the already-submitted attempt —
  // otherwise a cast vote vanishes from the poll tally and a graded row shows as 未提交
  // the moment a student taps 重做 (audit R1). Rows arrive attempt-DESC per student, and
  // the per-key subsequence keeps that order, which representativeSubmission requires.
  const multiPhase = assignment.phases.length > 1
  const byStudentPhase = new Map<string, (typeof assignment.submissions)[number][]>()
  for (const s of assignment.submissions) {
    const key = `${s.studentId}:${s.phaseId ?? 0}`
    const list = byStudentPhase.get(key) ?? []
    list.push(s)
    byStudentPhase.set(key, list)
  }
  const latestByStudentPhase = new Map<string, (typeof assignment.submissions)[number]>()
  for (const [key, subs] of byStudentPhase) {
    const rep = representativeSubmission(subs)
    if (rep) latestByStudentPhase.set(key, rep)
  }

  // 单选投票环节按「票数分布」整体呈现（见下方 pollResults），不逐个学生进评分列表。
  const pollPhaseIds = new Set(assignment.phases.filter((p) => p.requireChoice).map((p) => p.id))
  const phaseById = new Map(assignment.phases.map((p) => [p.id, p]))

  const rows = [...latestByStudentPhase.values()]
    .filter((s) => !pollPhaseIds.has(s.phaseId ?? -1))
    .map((s) => {
      const phase = s.phaseId != null ? phaseById.get(s.phaseId) : undefined
      const itemType = phaseItemType(phase ?? assignment)
      const text = s.recitedText ?? ''
      return {
        id: s.id,
        studentName: s.student.name ?? '',
        studentNo: s.student.studentNo ?? '',
        className: assignment.offering.class.name,
        phaseId: s.phaseId ?? 0,
        phaseOrder: s.phase?.order ?? 0,
        phaseLabel: multiPhase ? (s.phase?.title?.trim() || t('phase.nth', { n: s.phase?.order ?? 0 })) : undefined,
        status: s.status,
        needsReview: s.needsReview,
        aiScore: s.aiScore,
        finalScore: s.finalScore,
        feedback: s.feedback ?? '',
        hasVideo: Boolean(s.videoKey),
        hasAudio: Boolean(s.audioKey),
        hasImage: Boolean(s.imageKey),
        canAiGrade: Boolean(s.videoKey || s.audioKey || (itemType === 'writing' && text.trim())),
        maxScore: rubricMaxScore(parseRubricPoints(phase?.rubricPoints)) ?? 100,
        durationSec: s.durationSec ?? 0,
        recitedText: text,
        violations: countViolations(s.violations),
      }
    })
    .sort((a, b) => a.studentNo.localeCompare(b.studentNo) || a.phaseOrder - b.phaseOrder)

  // 可 AI 评阅的环节（口语音/视频 + 写作文本；纯投票/客观填空/纯手写不走 AI）+ 各自已保存的批阅配置，
  // 供老师「按环节」配置评分标准/模型并预估用量。
  const phases = assignment.phases
    .filter((p) => {
      if (pollPhaseIds.has(p.id)) return false
      const kind = phaseItemType(p)
      return kind === 'speech' || (kind === 'writing' && (p.requireFreeText || p.requireText))
    })
    .map((p) => ({
      id: p.id,
      label: p.title?.trim() || t('phase.nth', { n: p.order }),
      itemType: phaseItemType(p) as 'speech' | 'writing',
      rubric: p.rubric ?? '',
      rubricPoints: parseRubricPoints(p.rubricPoints),
      perceptionModel: p.defaultPerceptionModel ?? '',
      judgeModel: p.defaultJudgeModel ?? '',
      sentenceCount: p._count.sentences,
    }))

  // 选择环节的票数分布：每个环节统计每个选项被选了多少次（取每个学生该环节的最新一次）。
  // 单选（correctChoice）/ 多选（correctChoices，全对才算对）设了答案的当作有正确答案的题：
  // 标出正确项并算正确率。学生作答：多选是 JSON 数组、单选是选项文本。
  // 名册在此就取(下方「未提交」也用):投票卡按环节精确列「未投票」名单——
  // 交过别的环节、唯独没投本环节的学生,整作业维度的「未提交」看不出来。
  const roster = await userRepo.listClassRoster(prisma, user.schoolId, assignment.offering.class.id)
  // 投票统计既排草稿也排缺交(MISSING):缺交是老师打的标记、不是学生的一票——计进去会
  // 虚增票基数、压低各选项占比/正确率,还把被标缺交的学生从「未投票」名单里错误移除
  // (复查 R2)。被标缺交的学生落回「未投票·未提交」,与事实一致。
  const pollSubs = [...latestByStudentPhase.values()].filter((s) => s.status !== 'DRAFT' && s.status !== 'MISSING')
  const pollResults = assignment.phases
    .filter((p) => p.requireChoice)
    .map((p) => {
      const subs = pollSubs.filter((s) => s.phaseId === p.id)
      const isMulti = p.multiChoice
      const correctSet = isMulti ? parseChoices(p.correctChoices) : []
      const correct = isMulti ? null : (p.correctChoice?.trim() || null)
      const hasKey = isMulti ? correctSet.length > 0 : correct != null
      const selectedOf = (s: (typeof subs)[number]) => (isMulti ? parseChoices(s.recitedText) : [(s.recitedText ?? '').trim()].filter(Boolean))
      const correctNorm = new Set(correctSet.map((c) => c.trim()))
      // 与任何选项不符的作答(计入 total 但未落任何选项)——多为环节改型前的历史文本。
      // 仅**纯投票**的单选提供人工归票:有答案键的单选是客观判分题,人工改写作答不会
      // 重跑判分,会让答案/正确率/分数互相矛盾(复查 R8;domain 侧同有围栏)。
      // 多选存 JSON 数组,也不在此列。归票操作只对「每人最新一次」
      // (统计口径),但把该生本环节的**全部提交历史**一并带出(每次内容可能不同、
      // 归票也可能不同——老师看全再定),旧次只读展示:各写了什么/当前归在哪。
      const optionSet = new Set(parseChoices(p.choicesJson).map((o) => o.trim()))
      const unmatched = isMulti || hasKey
        ? []
        : subs
            .filter((s) => { const v = (s.recitedText ?? '').trim(); return v !== '' && !optionSet.has(v) })
            .map((s) => {
              // 发给前端的文本一律截断(复查 R11):长文作答(默写可达 2 万字)×几十学生
              // ×历史多次,不截会把本页 RSC 载荷推到 MB 级。归票比对读开头就够;
              // textLen 供前端聚组作组键——截断后相同的两篇长文不会误并成「相同作答」。
              // 归票/撤销的留痕走服务端读库原文,与这里的展示截断无关。
              const full = (s.recitedText ?? '').trim()
              return {
                submissionId: s.id,
                studentName: s.student.name ?? '',
                studentNo: s.student.studentNo ?? '',
                text: clip(full, 400),
                textLen: full.length,
                history: assignment.submissions
                  .filter((h) => h.studentId === s.studentId && (h.phaseId ?? 0) === p.id && h.status !== 'DRAFT' && h.id !== s.id)
                  .map((h) => {
                    const v = (h.recitedText ?? '').trim()
                    return {
                      attempt: h.attempt,
                      // 旧次当前算哪个选项(命中即它的票面),不算票——统计只看最新一次。
                      option: optionSet.has(v) ? v : null,
                      text: clip(h.voteSourceText ?? v, 160),
                    }
                  })
                  .sort((a, b) => b.attempt - a.attempt),
              }
            })
      // 按环节的「未投票」:名册里没有本环节非草稿提交的学生;有草稿的标出来
      // (打了字/选了项但没点最后提交——提醒学生点完即可计票)。
      const voters = new Set(subs.map((s) => s.studentId))
      const drafters = new Set(assignment.submissions.filter((s) => (s.phaseId ?? 0) === p.id && s.status === 'DRAFT').map((s) => s.studentId))
      const nonVoters = roster
        .filter((r) => !voters.has(r.id))
        .map((r) => ({ name: r.name ?? '', studentNo: r.studentNo ?? '', draftOnly: drafters.has(r.id) }))
      return {
        unmatched,
        nonVoters,
        phaseId: p.id,
        // 可作「统一其它班」模板:纯单选投票(无答案键、≥2 选项)。
        canUnify: !isMulti && !hasKey && parseChoices(p.choicesJson).length >= 2,
        phaseLabel: multiPhase ? (p.title?.trim() || t('phase.nth', { n: p.order })) : undefined,
        total: subs.length,
        correctChoice: correct,
        correctCount: hasKey
          ? subs.filter((s) => (isMulti ? sameChoiceSet(selectedOf(s), correctSet) : (s.recitedText ?? '').trim() === correct)).length
          : null,
        options: parseChoices(p.choicesJson).map((label) => ({
          label,
          // 计数与 notes/correct 同口径:两侧都 trim(复查 R20)——选项文本带首尾空白时,
          // 三处口径不一会出现「计数 0、名下却有归票留痕」的自相矛盾。
          count: subs.filter((s) => selectedOf(s).some((v) => v.trim() === label.trim())).length,
          correct: isMulti ? correctNorm.has(label.trim()) : correct != null && label.trim() === correct,
          // 归票留痕:这个选项名下由原文归入的票(学生 + 原始作答),可查可撤销。
          notes: isMulti
            ? []
            : subs
                .filter((s) => (s.recitedText ?? '').trim() === label.trim() && s.voteSourceText != null)
                .map((s) => ({ submissionId: s.id, studentName: s.student.name ?? '', studentNo: s.student.studentNo ?? '', source: clip(s.voteSourceText as string, 120) })),
        })),
      }
    })

  // Who hasn't handed anything in yet: the class roster minus everyone with a
  // non-DRAFT submission (any phase). Lets the teacher chase up missing students —
  // they never appear in the submissions list because they have no row.
  const submittedIds = new Set(assignment.submissions.filter((s) => s.status !== 'DRAFT').map((s) => s.studentId))
  const notSubmitted = roster
    .filter((r) => !submittedIds.has(r.id))
    .map((r) => ({ name: r.name ?? '', studentNo: r.studentNo ?? '' }))

  const sem = assignment.offering.semester === '2' ? t('teach.sem2') : t('teach.sem1')

  // This teacher's other classes' copies of this assignment (same batch, or same
  // title+course for already-published/legacy ones) — the grading screen offers to sync
  // a phase's 评阅配置 to them (发布后改一次标准 → 同步到这些班,含老作业).
  const syncSiblings = await assignmentRepo.findSyncSiblings(prisma, assignment.id, user.schoolId, user.userId, user.role)

  return (
    <div>
      <div className="mb-3 flex items-center justify-between gap-3">
        <Link href={`/dashboard/teaching/${assignment.offeringId}`} className="inline-flex min-w-0 items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ChevronLeft className="h-4 w-4 shrink-0" />
          <span className="truncate">{assignment.offering.course.name} · {assignment.offering.class.name} · {assignment.offering.year} {sem}</span>
        </Link>
        <Link href={`/dashboard/assignments/${assignment.id}/preview`} className="tap inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground">
          <Eye className="h-3.5 w-3.5" />{t('preview.view')}
        </Link>
      </div>
      <GradingClient
        assignmentId={assignment.id}
        title={assignment.title}
        category={assignment.category}
        sentenceCount={assignment._count.sentences}
        studentCount={new Set([...latestByStudentPhase.values()].map((s) => s.studentId)).size}
        classes={[{ id: assignment.offering.class.id, name: assignment.offering.class.name }]}
        rows={rows}
        pollResults={pollResults}
        phases={phases}
        syncSiblings={syncSiblings}
        notSubmitted={notSubmitted}
        perceptionModels={modelsForCapability('perception').map((m) => ({ id: m.id, label: m.label }))}
        judgeModels={modelsForCapability('judge').map((m) => ({ id: m.id, label: m.label }))}
        defaultRubric={assignment.rubric ?? ''}
      />
    </div>
  )
}
