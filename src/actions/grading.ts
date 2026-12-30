'use server'

import { revalidatePath } from 'next/cache'
import { staffContext } from '@/lib/action-context'
import { presignDownload, storageConfigured } from '@/lib/storage'
import { autoGradeSubmission, DEFAULT_MAX_SCORE, DEFAULT_RUBRIC } from '@/lib/domain/grading'
import { autoGradeWriting, DEFAULT_WRITING_RUBRIC } from '@/lib/domain/grading-writing'
import { composeRubric, parseRubricPoints, rubricMaxScore, serializeRubricPoints, type RubricPoint } from '@/lib/domain/rubric'
import { phaseItemType } from '@/lib/phase-item-type'
import { assignPollVote as assignPollVoteService, assignPollVotesBulk as assignPollVotesBulkService, unassignPollVote as unassignPollVoteService, unifyPollSiblings, type UnifyReport } from '@/lib/domain/poll-unify'
import * as submissionRepo from '@/lib/repo/submissions'
import * as assignmentRepo from '@/lib/repo/assignments'
import * as userRepo from '@/lib/repo/users'
import { logError } from '@/lib/log'
import { parseForm, reqText, optText, reqId, z } from '@/lib/validate'

type ActionState = { error?: string; success?: boolean }

// The manual-override score ceiling, single-sourced from the domain default.
const MAX_SCORE = DEFAULT_MAX_SCORE

// Apply the same score and/or feedback to a set of selected submissions at once.
export async function batchOverride(assignmentId: number, submissionIds: number[], score: number | null, feedback: string): Promise<{ updated?: number; error?: string }> {
  const { user, prisma, t } = await staffContext()
  const ids = (submissionIds ?? []).filter((n) => Number.isInteger(n)).slice(0, 300)
  if (ids.length === 0) return { error: t('grade.batchNeedSel') }
  const fb = (feedback ?? '').trim()
  if (score == null && !fb) return { error: t('grade.batchNeedField') }
  if (score != null && (!Number.isFinite(score) || score < 0 || score > MAX_SCORE)) return { error: t('err.scoreRange') }
  const res = await submissionRepo.applyBatchOverride(prisma, ids, user.schoolId, user.userId, user.role, { score, feedback: fb || null, gradedById: user.userId, at: new Date() })
  revalidatePath(`/dashboard/assignments/${assignmentId}`)
  return { updated: res.count }
}

// Mark everyone in the class who hasn't handed anything in as 缺交 (MISSING) — a
// non-scoring marker, not a 0. Idempotent (re-running skips the already-marked).
export async function markMissing(assignmentId: number): Promise<{ marked?: number; error?: string }> {
  const { user, prisma, t } = await staffContext()
  if (!Number.isInteger(assignmentId)) return { error: t('err.assignNotFound') }
  const a = await assignmentRepo.findDetailForStaff(prisma, assignmentId, user.schoolId, user.userId, user.role)
  if (!a) return { error: t('err.assignNotFound') }
  const roster = await userRepo.listClassRoster(prisma, user.schoolId, a.offering.class.id)
  const submittedIds = new Set(a.submissions.filter((s) => s.status !== 'DRAFT').map((s) => s.studentId))
  const missing = roster.filter((r) => !submittedIds.has(r.id))
  const phaseId = (a.phases.find((p) => p.graded) ?? a.phases[0])?.id
  if (missing.length === 0 || phaseId == null) return { marked: 0 }
  await submissionRepo.createMissingMarkers(prisma, { assignmentId, offeringId: a.offeringId, phaseId, studentIds: missing.map((m) => m.id), gradedById: user.userId, at: new Date() })
  revalidatePath(`/dashboard/assignments/${assignmentId}`)
  return { marked: missing.length }
}

export async function runGrading(prevState: unknown, formData: FormData): Promise<ActionState> {
  const { user, prisma, t } = await staffContext()
  const parsed = parseForm(
    z.object({
      submissionId: reqId,
      // 写作环节不需要感知模型；口语（视频/音频）分支内仍强校验非空。
      perceptionModel: optText(100),
      judgeModel: reqText('err.needModels', 100),
      rubric: optText(2000),
    }),
    formData,
  )
  if (!parsed.ok) return { error: t(parsed.error) }
  const { submissionId, perceptionModel, judgeModel } = parsed.data

  const submission = await submissionRepo.findForStaff(prisma, submissionId, user.schoolId, user.userId, user.role)
  if (!submission) return { error: t('err.subNoAccess') }

  // 标准/分值分离：把环节分值拼进 rubric、满分取分值之和（无分值 → 满分默认）。分值优先取表单
  // （评分页现编即时生效，与现编 rubric 一致）；表单没带则回退该环节已存的分值。用原始 formData
  // 取值以区分「没带」（回退 DB）与「带了空数组」（老师清空 = 回退默认满分）；optText 会把两者都并成 null。
  const rawPoints = formData.get('rubricPoints')
  const points = typeof rawPoints === 'string' && rawPoints.length <= 4000
    ? parseRubricPoints(rawPoints)
    : parseRubricPoints(submission.phase?.rubricPoints)

  const hasMedia = Boolean(submission.videoKey || submission.audioKey)
  const itemType = phaseItemType(submission.phase ?? submission.assignment)

  let res: { ok: true; needsReview: boolean } | { ok: false; error: string }
  if (hasMedia) {
    if (!perceptionModel) return { error: t('err.needModels') }
    const rubric = parsed.data.rubric || DEFAULT_RUBRIC
    const composed = composeRubric(rubric, points)
    res = await autoGradeSubmission(prisma, submission, {
      perceptionModel,
      judgeModel,
      rubric: composed.text,
      maxScore: composed.maxScore ?? DEFAULT_MAX_SCORE,
      graderUserId: user.userId,
    })
  } else if (itemType === 'writing' && submission.recitedText?.trim()) {
    const rubric = parsed.data.rubric || DEFAULT_WRITING_RUBRIC
    const composed = composeRubric(rubric, points)
    const content = submission.phase ?? submission.assignment
    res = await autoGradeWriting(prisma, submission, {
      judgeModel,
      rubric: composed.text,
      maxScore: composed.maxScore ?? DEFAULT_MAX_SCORE,
      instructions: (submission.phase?.instructions || submission.assignment.instructions) ?? undefined,
      referenceSentences: content.sentences.map((s) => ({ order: s.order, text: s.text })),
      graderUserId: user.userId,
      background: false,
    })
  } else {
    return { error: t('err.nothingToGrade') }
  }

  // res.error is an i18n key (e.g. err.mediaUnavailable) or a raw model message; t()
  // translates the former and passes the latter through unchanged.
  if (!res.ok) return { error: res.error ? t(res.error) : t('err.gradeFail') }

  revalidatePath(`/dashboard/assignments/${submission.assignmentId}`)
  return { success: true }
}

// 保存某环节的批阅配置（评分标准 + 分值 + 感知/评分模型）。空串/空数组=清空，回退到作业/平台
// 默认（分值清空 = 回退默认满分）。标准（rubric 文字）与分值（rubricPoints）分开存、分开覆盖。
// applyToAssignmentIds：勾选的兄弟作业（其它班的同名/同批次作业）——保存后把同一份配置
// 同步到它们同序的环节。
export async function savePhaseGradingConfig(assignmentId: number, phaseId: number, rubric: string, perceptionModel: string, judgeModel: string, rubricPoints: RubricPoint[] = [], applyToAssignmentIds: number[] = []): Promise<ActionState> {
  const { user, prisma, t } = await staffContext()
  if (!Number.isInteger(phaseId)) return { error: t('err.assignNotFound') }
  const data = {
    rubric: (rubric ?? '').trim().slice(0, 2000) || null,
    rubricPoints: serializeRubricPoints(Array.isArray(rubricPoints) ? rubricPoints : []),
    defaultPerceptionModel: (perceptionModel ?? '').trim().slice(0, 100) || null,
    defaultJudgeModel: (judgeModel ?? '').trim().slice(0, 100) || null,
  }
  const res = await assignmentRepo.updatePhaseGradingConfig(prisma, phaseId, user.schoolId, user.userId, user.role, data)
  if (res.count === 0) return { error: t('err.subNoAccess') }
  // 同步到勾选的兄弟作业：写到各自同序环节（repo 内按 目标作业 id + 本人 offering scope）。
  const targets = (Array.isArray(applyToAssignmentIds) ? applyToAssignmentIds : []).filter((n) => Number.isInteger(n))
  if (targets.length > 0) {
    await assignmentRepo.applyPhaseConfigToSiblings(prisma, phaseId, user.schoolId, user.userId, user.role, targets, data)
  }
  if (Number.isInteger(assignmentId)) revalidatePath(`/dashboard/assignments/${assignmentId}`)
  return { success: true }
}

// Presigned playback URL (video or audio) so the teacher can review before grading.
export async function getSubmissionMediaUrl(submissionId: number, kind: 'video' | 'audio' | 'image' = 'video'): Promise<{ url?: string; error?: string }> {
  const { user, prisma, t } = await staffContext()
  if (!storageConfigured()) return { error: t('err.storageNot') }
  const submission = await submissionRepo.findForStaff(prisma, submissionId, user.schoolId, user.userId, user.role)
  const key = kind === 'audio' ? submission?.audioKey : kind === 'image' ? submission?.imageKey : submission?.videoKey
  if (!key) return { error: t('err.noVideo') }
  try {
    return { url: await presignDownload(key) }
  } catch {
    return { error: t('err.videoUrlFail') }
  }
}

// Per-sentence shadowing takes for teacher review (ordered, presigned for playback).
export async function getShadowTakeUrls(submissionId: number): Promise<{ takes?: { order: number; url: string; score: number | null; spokenText: string | null }[]; error?: string }> {
  const { user, prisma, t } = await staffContext()
  if (!storageConfigured()) return { error: t('err.storageNot') }
  const submission = await submissionRepo.findForStaff(prisma, submissionId, user.schoolId, user.userId, user.role)
  if (!submission) return { error: t('err.subNoAccess') }
  const takes = await submissionRepo.listShadowTakes(prisma, submissionId)
  // Presign every take in parallel — a shadowing review can have many sentences, and
  // each presign is an independent async signing op; serial awaits would stack their
  // latency. Promise.all preserves order; a take whose URL can't be signed is skipped.
  const signed = await Promise.all(
    takes.map(async (tk) => {
      try {
        return { order: tk.order, url: await presignDownload(tk.audioKey), score: tk.aiScore, spokenText: tk.spokenText }
      } catch (err) {
        // Drop the unsignable take from the review, but leave a breadcrumb — otherwise a
        // sentence just vanishes from the teacher's list with no trace of which one or why.
        logError('getShadowTakeUrls', 'shadow take presign failed', err, { submissionId, order: tk.order })
        return null
      }
    }),
  )
  return { takes: signed.filter((x): x is NonNullable<typeof x> => x !== null) }
}

// 统一其它班到本投票环节:apply=false 出预览报告(零写入),apply=true 执行改型 + 自动归票。
// 错误统一翻译;成功把各目标班评分页与本页一并 revalidate。
export async function unifyPollSiblingsAction(phaseId: number, apply: boolean): Promise<UnifyReport> {
  const { user, prisma, t } = await staffContext()
  if (!Number.isInteger(phaseId)) return { ok: false, error: t('err.subNoAccess') }
  const res = await unifyPollSiblings(prisma, user.schoolId, user.userId, user.role, phaseId, apply)
  if (!res.ok) return { ok: false, error: t(res.error) }
  if (apply) {
    revalidatePath('/dashboard/assignments')
    for (const tgt of res.targets) revalidatePath(`/dashboard/assignments/${tgt.assignmentId}`)
  }
  return res
}

// 人工归票:老师把投票环节里「未归票作答」(原文与任何选项不符)比对确认后归到某选项。
export async function assignPollVote(submissionId: number, choice: string): Promise<ActionState> {
  const { user, prisma, t } = await staffContext()
  const picked = (choice ?? '').trim()
  if (!Number.isInteger(submissionId) || !picked) return { error: t('err.badChoice') }
  const res = await assignPollVoteService(prisma, user.schoolId, user.userId, user.role, submissionId, picked)
  if (!res.ok) return { error: t(res.error) }
  revalidatePath(`/dashboard/assignments/${res.assignmentId}`)
  return { success: true }
}

// 批量归票:工作台里相同作答的一组提交,一次归到同一选项(每份各自留痕原文)。
export async function assignPollVotesBulk(submissionIds: number[], choice: string): Promise<ActionState> {
  const { user, prisma, t } = await staffContext()
  const picked = (choice ?? '').trim()
  if (!Array.isArray(submissionIds) || submissionIds.length === 0 || !picked) return { error: t('err.badChoice') }
  const res = await assignPollVotesBulkService(prisma, user.schoolId, user.userId, user.role, submissionIds, picked)
  if (!res.ok) return { error: t(res.error) }
  // 批量可跨作业:每个受影响的作业都要 revalidate,不止第一个(复查 R19)。
  for (const id of res.assignmentIds ?? [res.assignmentId]) revalidatePath(`/dashboard/assignments/${id}`)
  return { success: true }
}

// 撤销归票:恢复留痕原文,该票退出票数分布、回到「未归票作答」。
export async function unassignPollVote(submissionId: number): Promise<ActionState> {
  const { user, prisma, t } = await staffContext()
  if (!Number.isInteger(submissionId)) return { error: t('err.subNoAccess') }
  const res = await unassignPollVoteService(prisma, user.schoolId, user.userId, user.role, submissionId)
  if (!res.ok) return { error: t(res.error) }
  revalidatePath(`/dashboard/assignments/${res.assignmentId}`)
  return { success: true }
}

// Teacher manual override — the AI score is advisory, the teacher's is final.
export async function overrideScore(prevState: unknown, formData: FormData): Promise<ActionState> {
  const { user, prisma, t } = await staffContext()
  const parsed = parseForm(
    z.object({
      submissionId: reqId,
      score: z.coerce.number({ error: 'err.scoreRange' }).min(0, 'err.scoreRange'),
      feedback: optText(2000),
    }),
    formData,
  )
  if (!parsed.ok) return { error: t(parsed.error) }
  const { submissionId, score, feedback } = parsed.data

  const submission = await submissionRepo.findForStaff(prisma, submissionId, user.schoolId, user.userId, user.role)
  if (!submission) return { error: t('err.subNoAccess') }

  // 上限跟随该环节 rubricPoints 之和（如 10 分作文、12 分连词成句、或 >100 附加分环节）；无分值配置回退 100。
  const phaseMax = rubricMaxScore(parseRubricPoints(submission.phase?.rubricPoints)) ?? MAX_SCORE
  if (score > phaseMax) {
    return { error: phaseMax === MAX_SCORE ? t('err.scoreRange') : t('err.scoreRangeMax', { max: phaseMax }) }
  }

  await submissionRepo.applyTeacherOverride(prisma, submission.id, {
    teacherScore: score,
    finalScore: score,
    feedback: feedback || submission.feedback,
    gradedById: user.userId,
  })
  revalidatePath(`/dashboard/assignments/${submission.assignmentId}`)
  return { success: true }
}

// Bulk "trust the AI on the rest": accept the AI score as final for every
// still-pending-review submission in an assignment that already has an AI score.
// Rows without an AI score still need a human, so they're left untouched.
export async function acceptAiForAssignment(prevState: unknown, formData: FormData): Promise<ActionState & { count?: number }> {
  const { user, prisma, t } = await staffContext()
  const parsed = parseForm(z.object({ assignmentId: reqId }), formData)
  if (!parsed.ok) return { error: t(parsed.error) }
  const assignmentId = parsed.data.assignmentId

  const assignment = await assignmentRepo.findForSchool(prisma, assignmentId, user.schoolId, user.userId, user.role)
  if (!assignment) return { error: t('err.subNoAccess') }

  const count = await submissionRepo.acceptAiForAssignment(prisma, assignmentId, user.userId, new Date())
  revalidatePath(`/dashboard/assignments/${assignmentId}`)
  return { success: true, count }
}
