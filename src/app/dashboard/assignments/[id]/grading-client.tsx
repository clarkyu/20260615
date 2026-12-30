'use client'

import { useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Sparkles, Play, FileSpreadsheet, Pencil, ClipboardCheck, CheckCheck, UserX, BarChart3, CheckCircle2 } from 'lucide-react'
import { runGrading, overrideScore, getSubmissionMediaUrl, acceptAiForAssignment, markMissing as markMissingAction, batchOverride, savePhaseGradingConfig, assignPollVote, assignPollVotesBulk, unassignPollVote, unifyPollSiblingsAction } from '@/actions/grading'
import { estimateGrading, formatTokens } from '@/lib/ai/cost'
import { DEFAULT_PERCEPTION_MODEL, DEFAULT_JUDGE_MODEL } from '@/lib/ai/registry'
import { useT } from '@/components/i18n-provider'
import { FormMessage } from '@/components/form-message'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/select'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Badge, statusTone } from '@/components/ui/badge'
import { useConfirm } from '@/components/ui/confirm'
import { RubricPointsEditor } from '@/components/rubric-points-editor'
import type { RubricPoint } from '@/lib/domain/rubric'
import { groupUnmatched, type UnmatchedRow } from '@/lib/poll-workbench'
import { GradeFocus } from './grade-focus'

interface Row {
  id: number
  studentName: string
  studentNo: string
  className: string
  phaseId: number
  phaseOrder?: number
  phaseLabel?: string
  status: string
  needsReview: boolean
  aiScore: number | null
  finalScore: number | null
  feedback: string
  hasVideo: boolean
  hasAudio: boolean
  hasImage: boolean
  canAiGrade: boolean
  maxScore: number
  durationSec: number
  recitedText: string
  violations: number
}
interface ModelOpt { id: string; label: string }
// 一个可 AI 评阅的环节 + 它当前保存的批阅配置（评分标准 + 分值 + 感知/评分模型）。
interface PhaseCfg { id: number; label: string; itemType: 'speech' | 'writing'; rubric: string; rubricPoints: RubricPoint[]; perceptionModel: string; judgeModel: string; sentenceCount: number }
// 表单里现编的一套批阅配置（标准文字 + 分值 + 两模型）——分值与标准分开编辑。
type CfgState = { rubric: string; rubricPoints: RubricPoint[]; perceptionModel: string; judgeModel: string }
interface PollResult {
  phaseId: number
  // 可作「统一其它班」的模板:纯单选投票(无答案键、≥2 选项)。
  canUnify: boolean
  phaseLabel?: string
  total: number
  correctChoice: string | null
  correctCount: number | null
  options: { label: string; count: number; correct: boolean; notes: VoteNote[] }[]
  // 原文与任何选项不符的作答(计入 total 但未落任何选项)——老师人工比对后归票。
  // history = 该生本环节的其它提交(旧 attempt),只读展示;统计与归票都只作用于最新一次。
  unmatched: UnmatchedRow[]
  // 按环节的「未投票」名单:名册里没有本环节非草稿提交的学生(仅草稿的标出来)。
  nonVoters: { name: string; studentNo: string; draftOnly: boolean }[]
}
// 归票留痕:该选项名下由原文归入的一票(学生 + 原始作答),可撤销。
interface VoteNote { submissionId: number; studentName: string; studentNo: string; source: string }
// UnmatchedRow(未归票作答行)与 groupUnmatched(相同作答聚组)在 lib/poll-workbench
// ——纯函数入 lib 单测(复查 R23)。


export function GradingClient(props: {
  assignmentId: number
  title: string
  category?: string | null
  sentenceCount: number
  studentCount: number
  classes: { id: number; name: string }[]
  rows: Row[]
  pollResults: PollResult[]
  phases: PhaseCfg[]
  syncSiblings: { assignmentId: number; offeringId: number; className: string }[]
  notSubmitted: { name: string; studentNo: string }[]
  perceptionModels: ModelOpt[]
  judgeModels: ModelOpt[]
  defaultRubric: string
}) {
  const t = useT()
  const confirm = useConfirm()
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [busyId, setBusyId] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)

  // Seed from the SYSTEM defaults (DeepSeek V4 Pro judge / Gemini perception) so the UI
  // reflects the same default the auto-grader uses; fall back to the first option only if
  // a default somehow isn't offered.
  const defaultPerception = (props.perceptionModels.some((m) => m.id === DEFAULT_PERCEPTION_MODEL) ? DEFAULT_PERCEPTION_MODEL : props.perceptionModels[0]?.id) ?? ''
  const defaultJudge = (props.judgeModels.some((m) => m.id === DEFAULT_JUDGE_MODEL) ? DEFAULT_JUDGE_MODEL : props.judgeModels[0]?.id) ?? ''
  // 每环节一套批阅配置（评分标准 + 感知/评分模型）。初值取该环节已保存的，空则回退到
  // 默认模型 / 默认评分标准。逐条评阅、本环节全部评阅、聚焦评阅都按各自环节的这套配置走。
  const seedCfg = (p: PhaseCfg): CfgState => ({
    rubric: p.rubric || props.defaultRubric,
    rubricPoints: p.rubricPoints ?? [],
    perceptionModel: p.itemType === 'writing' ? '' : (p.perceptionModel || defaultPerception),
    judgeModel: p.judgeModel || defaultJudge,
  })
  const [cfgByPhase, setCfgByPhase] = useState<Record<number, CfgState>>(
    () => Object.fromEntries(props.phases.map((p) => [p.id, seedCfg(p)])),
  )
  const cfgFor = (phaseId: number): CfgState => cfgByPhase[phaseId] ?? { rubric: props.defaultRubric, rubricPoints: [], perceptionModel: defaultPerception, judgeModel: defaultJudge }
  const patchCfg = (phaseId: number, patch: Partial<CfgState>) =>
    setCfgByPhase((prev) => ({ ...prev, [phaseId]: { ...cfgFor(phaseId), ...patch } }))

  const [editing, setEditing] = useState<number | null>(null)
  const [statusFilter, setStatusFilter] = useState('')
  const [phaseFilter, setPhaseFilter] = useState<string>('')
  const [search, setSearch] = useState('')
  const [reviewOnly, setReviewOnly] = useState(false)
  const [focusIdx, setFocusIdx] = useState<number | null>(null)
  // Snapshot the worklist when focus opens so a background refresh (after each save)
  // can't shift the list under the index — otherwise the index would point at a
  // different submission, especially with the "only to-review" filter on.
  const [focusRows, setFocusRows] = useState<Row[]>([])
  // Multi-select for batch grading.
  const [selected, setSelected] = useState<Set<number>>(new Set())
  const [batchScore, setBatchScore] = useState('')
  const [batchFeedback, setBatchFeedback] = useState('')

  // AI-first triage: rows the AI has handed to the teacher vs. ones it finished.
  const submitted = useMemo(() => props.rows.filter((r) => r.status !== 'DRAFT' && r.status !== 'MISSING'), [props.rows])
  const reviewQueue = useMemo(() => submitted.filter((r) => r.needsReview), [submitted])
  const aiAcceptable = useMemo(() => reviewQueue.filter((r) => r.aiScore != null).length, [reviewQueue])
  const doneCount = submitted.length - reviewQueue.length

  // The AI-gradable queue for a phase = its UPLOADED/FLAGGED rows (matches what
  // "本环节全部 AI 评阅" runs and what the token/费用 estimate is computed over).
  const pendingForPhase = (phaseId: number) => props.rows.filter((r) => r.phaseId === phaseId && (r.status === 'UPLOADED' || r.status === 'FLAGGED'))
  const statuses = useMemo(() => [...new Set(props.rows.map((r) => r.status))], [props.rows])
  // 列表的「按环节」筛选覆盖所有有提交的环节（含自由文本/手写，不止能 AI 评阅的）。
  const phaseOptions = useMemo(() => {
    const m = new Map<number, string>()
    for (const r of props.rows) if (r.phaseId && !m.has(r.phaseId)) m.set(r.phaseId, r.phaseLabel ?? '')
    return [...m.entries()].map(([id, label]) => ({ id, label }))
  }, [props.rows])
  const visibleRows = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return props.rows.filter(
      (r) =>
        (!reviewOnly || (r.needsReview && r.status !== 'DRAFT')) &&
        (!statusFilter || r.status === statusFilter) &&
        (!phaseFilter || r.phaseId === Number(phaseFilter)) &&
        (!needle || r.studentName.toLowerCase().includes(needle) || r.studentNo.toLowerCase().includes(needle)),
    )
  }, [props.rows, statusFilter, phaseFilter, search, reviewOnly])

  const toggleSel = (id: number) => setSelected((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  const allVisibleSelected = visibleRows.length > 0 && visibleRows.every((r) => selected.has(r.id))
  function toggleAllVisible() {
    setSelected((prev) => {
      const n = new Set(prev)
      if (allVisibleSelected) visibleRows.forEach((r) => n.delete(r.id))
      else visibleRows.forEach((r) => n.add(r.id))
      return n
    })
  }
  async function applyBatch() {
    const sc = batchScore.trim()
    const scoreNum = sc === '' ? null : Number(sc)
    if (scoreNum == null && !batchFeedback.trim()) { setError(t('grade.batchNeedField')); return }
    if (!(await confirm({ body: t('grade.batchConfirm', { n: selected.size }) }))) return
    setError(null)
    startTransition(async () => {
      const res = await batchOverride(props.assignmentId, [...selected], scoreNum, batchFeedback)
      if (res.error) setError(res.error)
      else { setSelected(new Set()); setBatchScore(''); setBatchFeedback(''); router.refresh() }
    })
  }

  async function markMissing() {
    if (!(await confirm({ body: t('grade.markMissingConfirm', { n: props.notSubmitted.length }) }))) return
    setError(null)
    startTransition(async () => {
      const res = await markMissingAction(props.assignmentId)
      if (res.error) setError(res.error)
      else router.refresh()
    })
  }

  function acceptAi() {
    setError(null)
    startTransition(async () => {
      const fd = new FormData()
      fd.set('assignmentId', String(props.assignmentId))
      const res = await acceptAiForAssignment(null, fd)
      if (res.error) setError(res.error)
      else router.refresh()
    })
  }

  // Grade one submission with ITS phase's saved config (the per-row 「AI 评阅」 button).
  function grade(submissionId: number, phaseId: number) {
    const cfg = cfgFor(phaseId)
    const row = props.rows.find((r) => r.id === submissionId)
    setError(null)
    setBusyId(submissionId)
    startTransition(async () => {
      const fd = new FormData()
      fd.set('submissionId', String(submissionId))
      fd.set('perceptionModel', row && !row.hasVideo && !row.hasAudio ? '' : cfg.perceptionModel)
      fd.set('judgeModel', cfg.judgeModel)
      fd.set('rubric', cfg.rubric)
      fd.set('rubricPoints', JSON.stringify(cfg.rubricPoints))
      const res = await runGrading(null, fd)
      setBusyId(null)
      if (res.error) setError(res.error)
      else router.refresh()
    })
  }

  // 本环节全部 AI 评阅：对该环节所有待评且满足 AI 评阅条件（音/视频或写作文本）的逐个跑，按本环节配置。
  function gradePhase(phaseId: number) {
    const cfg = cfgFor(phaseId)
    const targets = pendingForPhase(phaseId).filter((r) => r.canAiGrade)
    if (targets.length === 0) return
    setError(null)
    startTransition(async () => {
      for (const r of targets) {
        const fd = new FormData()
        fd.set('submissionId', String(r.id))
        fd.set('perceptionModel', r.hasVideo || r.hasAudio ? cfg.perceptionModel : '')
        fd.set('judgeModel', cfg.judgeModel)
        fd.set('rubric', cfg.rubric)
        fd.set('rubricPoints', JSON.stringify(cfg.rubricPoints))
        const res = await runGrading(null, fd)
        if (res.error) { setError(res.error); break }
      }
      router.refresh()
    })
  }

  // 保存本环节批阅配置到该环节（之后自动评阅 / 重评都按此执行）。
  // 同步目标：勾选的兄弟作业 assignmentId（默认全选）。保存某环节配置时一并写到它们同序环节。
  const [syncTargets, setSyncTargets] = useState<Set<number>>(() => new Set(props.syncSiblings.map((s) => s.assignmentId)))
  const toggleSync = (assignmentId: number) =>
    setSyncTargets((prev) => {
      const next = new Set(prev)
      if (next.has(assignmentId)) next.delete(assignmentId)
      else next.add(assignmentId)
      return next
    })

  function savePhaseCfg(phaseId: number) {
    const cfg = cfgFor(phaseId)
    setError(null)
    startTransition(async () => {
      const res = await savePhaseGradingConfig(props.assignmentId, phaseId, cfg.rubric, cfg.perceptionModel, cfg.judgeModel, cfg.rubricPoints, [...syncTargets])
      if (res.error) setError(res.error)
      else router.refresh()
    })
  }

  async function watch(submissionId: number, kind: 'video' | 'audio' | 'image') {
    setError(null)
    const res = await getSubmissionMediaUrl(submissionId, kind)
    if (res.error) setError(res.error)
    else if (res.url) window.open(res.url, '_blank')
  }

  function saveOverride(submissionId: number, score: string, feedback: string) {
    setBusyId(submissionId)
    startTransition(async () => {
      const fd = new FormData()
      fd.set('submissionId', String(submissionId))
      fd.set('score', score)
      fd.set('feedback', feedback)
      const res = await overrideScore(null, fd)
      setBusyId(null)
      if (res.error) setError(res.error)
      else { setEditing(null); router.refresh() }
    })
  }

  return (
    <div className="space-y-4 py-2">
      <div className="flex items-start justify-between gap-3">
        <div>
          {props.category ? <Badge tone="primary" className="mb-1">{props.category}</Badge> : null}
          <h1 className="text-2xl font-bold tracking-tight">{props.title}</h1>
          <p className="text-sm text-muted-foreground">{props.sentenceCount} {t('asg.sentences')} · {props.studentCount} {t('grade.students')}</p>
        </div>
        <Link href={`/dashboard/assignments/${props.assignmentId}/edit`}>
          <Button variant="outline" size="sm"><Pencil className="h-4 w-4" />{t('asg.edit')}</Button>
        </Link>
      </div>

      {submitted.length > 0 ? (
        <Card className={reviewQueue.length > 0 ? 'border-primary/30 bg-primary/5' : ''}>
          <CardContent className="space-y-3 p-4">
            <div className="flex items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="text-sm font-semibold">{t('grade.reviewTitle')}</div>
                <div className="mt-0.5 text-xs text-muted-foreground">{t('grade.reviewSummary', { done: doneCount, total: submitted.length })}</div>
              </div>
              <div className="shrink-0 text-right">
                <div className="text-3xl font-extrabold leading-none tabular-nums">{reviewQueue.length}</div>
                <div className="text-[11px] text-muted-foreground">{t('grade.toReview')}</div>
              </div>
            </div>
            {reviewQueue.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant={reviewOnly ? 'default' : 'outline'} onClick={() => setReviewOnly((v) => !v)}>
                  <ClipboardCheck className="h-3.5 w-3.5" />{t('grade.reviewOnly')}
                </Button>
                {aiAcceptable > 0 ? (
                  <Button size="sm" variant="secondary" disabled={pending} onClick={acceptAi}>
                    <CheckCheck className="h-3.5 w-3.5" />{t('grade.acceptAll')}（{aiAcceptable}）
                  </Button>
                ) : null}
              </div>
            ) : (
              <p className="flex items-center gap-1.5 text-xs text-success"><CheckCheck className="h-4 w-4" />{t('grade.allReviewed')}</p>
            )}
          </CardContent>
        </Card>
      ) : null}

      {props.pollResults.map((poll, i) => (
        <Card key={i}>
          <CardHeader>
            <CardTitle className="flex items-center gap-1.5 text-base">
              <BarChart3 className="h-4 w-4 text-primary" />
              {t('grade.pollResults')}{poll.phaseLabel ? ` · ${poll.phaseLabel}` : ''}
            </CardTitle>
            <CardDescription>
              {t('grade.pollTotal', { n: poll.total })}
              {poll.correctCount != null
                ? ` · ${t('grade.correctRate', { pct: poll.total > 0 ? Math.round((poll.correctCount / poll.total) * 100) : 0 })}`
                : ''}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {poll.options.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t('grade.pollNoOptions')}</p>
            ) : (
              poll.options.map((o, j) => {
                const pct = poll.total > 0 ? Math.round((o.count / poll.total) * 100) : 0
                return (
                  <div key={j} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span className={'flex min-w-0 flex-1 items-center gap-1.5 whitespace-pre-wrap break-words ' + (o.correct ? 'font-medium text-success' : '')}>
                        {o.correct ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> : null}{o.label}
                      </span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">{o.count} · {pct}%</span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-secondary">
                      <div className={'h-full rounded-full ' + (o.correct ? 'bg-success' : 'bg-primary')} style={{ width: `${pct}%` }} />
                    </div>
                    {o.notes.length > 0 ? (
                      <details className="mt-1">
                        <summary className="tap cursor-pointer text-xs text-muted-foreground">{t('poll.optionNotes', { n: o.notes.length })}</summary>
                        <div className="mt-1 space-y-1.5">
                          {o.notes.map((nt) => (
                            <VoteNoteRow key={nt.submissionId} note={nt} />
                          ))}
                        </div>
                      </details>
                    ) : null}
                  </div>
                )
              })
            )}
            {poll.nonVoters.length > 0 ? (
              <details className="rounded-xl border border-border/70">
                <summary className="tap cursor-pointer p-3 text-sm font-medium text-muted-foreground">
                  {t('poll.nonVoters', { n: poll.nonVoters.length })}
                </summary>
                <div className="space-y-1 border-t border-border/60 p-3 text-xs">
                  {poll.nonVoters.map((s, i) => (
                    <div key={i} className="flex items-center justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate">
                        {s.name || s.studentNo}
                        {s.name && s.studentNo ? <span className="ml-1 text-muted-foreground">{s.studentNo}</span> : null}
                      </span>
                      <span className={'shrink-0 ' + (s.draftOnly ? 'font-medium text-warning' : 'text-muted-foreground')}>
                        {s.draftOnly ? t('poll.draftOnly') : t('poll.neverVoted')}
                      </span>
                    </div>
                  ))}
                </div>
              </details>
            ) : null}
            {poll.unmatched.length > 0 ? (
              <details className="rounded-xl border border-warning/40 bg-warning/5">
                <summary className="tap cursor-pointer p-3 text-sm font-medium text-warning">
                  {t('poll.unmatched', { n: poll.unmatched.length })}
                </summary>
                <div className="space-y-2 border-t border-border/60 p-3">
                  <p className="text-xs text-muted-foreground">{t('poll.unmatchedHint')}</p>
                  {/* 相同作答聚成一组整组归票(人数降序);单独作答仍逐条(带历史)。 */}
                  {groupUnmatched(poll.unmatched).map((g) =>
                    g.rows.length === 1 ? (
                      <UnmatchedVoteRow key={g.rows[0].submissionId} row={g.rows[0]} options={poll.options.map((o) => o.label)} />
                    ) : (
                      <GroupVoteRow key={g.key} text={g.text} rows={g.rows} options={poll.options.map((o) => o.label)} />
                    ),
                  )}
                </div>
              </details>
            ) : null}
            {poll.canUnify ? <UnifyPollPanel phaseId={poll.phaseId} /> : null}
          </CardContent>
        </Card>
      ))}

      {props.notSubmitted.length > 0 ? (
        <Card className="border-warning/30 bg-warning/5">
          <CardContent className="p-4">
            <details>
              <summary className="flex cursor-pointer items-center justify-between gap-3">
                <span className="flex items-center gap-1.5 text-sm font-semibold text-warning">
                  <UserX className="h-4 w-4" />{t('grade.notSubmitted')}
                </span>
                <span className="text-2xl font-extrabold tabular-nums text-warning">{props.notSubmitted.length}</span>
              </summary>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {props.notSubmitted.map((s) => (
                  <span key={s.studentNo} className="rounded-lg bg-secondary px-2 py-1 text-xs">
                    {s.name}<span className="ml-1 text-muted-foreground">{s.studentNo}</span>
                  </span>
                ))}
              </div>
              <Button size="sm" variant="outline" className="mt-3" disabled={pending} onClick={markMissing}>
                {t('grade.markMissing', { n: props.notSubmitted.length })}
              </Button>
            </details>
          </CardContent>
        </Card>
      ) : null}

      {props.phases.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('grade.cfgTitle')}</CardTitle>
            <CardDescription>{t('grade.cfgDesc')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {props.syncSiblings.length > 0 ? (
              <div className="space-y-2 rounded-xl border border-primary/30 bg-primary/5 p-3">
                <div className="text-xs font-medium">{t('grade.syncBatchTitle')}</div>
                <div className="flex flex-wrap gap-2">
                  {props.syncSiblings.map((s) => (
                    <label key={s.assignmentId} className={'tap flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs ' + (syncTargets.has(s.assignmentId) ? 'border-primary bg-primary/10 font-medium' : 'border-input')}>
                      <input type="checkbox" checked={syncTargets.has(s.assignmentId)} onChange={() => toggleSync(s.assignmentId)} className="h-3.5 w-3.5 accent-primary" />
                      {s.className}
                    </label>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">{t('grade.syncBatchHint')}</p>
              </div>
            ) : null}
            {props.phases.map((p) => {
              const cfg = cfgFor(p.id)
              const pend = pendingForPhase(p.id).filter((r) => r.canAiGrade)
              const isWriting = p.itemType === 'writing'
              const est = estimateGrading(
                pend.map((r) => ({ hasVideo: r.hasVideo, hasAudio: r.hasAudio, hasImage: r.hasImage, durationSec: r.durationSec, recitedLen: r.recitedText.length })),
                { perceptionModel: isWriting ? '' : cfg.perceptionModel, judgeModel: cfg.judgeModel, rubricLen: cfg.rubric.length, sentencesLen: p.sentenceCount * 50 },
              )
              const body = (
                <div className="space-y-3">
                  <div className={isWriting ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-1 gap-3 sm:grid-cols-2'}>
                    {!isWriting ? (
                      <div className="space-y-1.5">
                        <Label>{t('grade.perceptionModel')}</Label>
                        <Select value={cfg.perceptionModel} onChange={(e) => patchCfg(p.id, { perceptionModel: e.target.value })} aria-label={t('grade.perceptionModel')}>
                          {props.perceptionModels.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                        </Select>
                      </div>
                    ) : null}
                    <div className="space-y-1.5">
                      <Label>{t('grade.judgeModel')}</Label>
                      <Select value={cfg.judgeModel} onChange={(e) => patchCfg(p.id, { judgeModel: e.target.value })} aria-label={t('grade.judgeModel')}>
                        {props.judgeModels.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
                      </Select>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label>{t('grade.rubric')}</Label>
                    <Textarea value={cfg.rubric} onChange={(e) => patchCfg(p.id, { rubric: e.target.value })} rows={3} placeholder={t('grade.rubricPh')} />
                  </div>
                  <RubricPointsEditor value={cfg.rubricPoints} onChange={(v) => patchCfg(p.id, { rubricPoints: v })} />
                  <div className="rounded-xl bg-secondary p-3">
                    <div className="text-xs font-medium text-muted-foreground">{t('grade.estimate')}</div>
                    <div className="mt-1 text-sm">
                      {pend.length === 0
                        ? t('grade.estimateNone')
                        : t('grade.estimateLine', { n: pend.length, tokens: formatTokens(est.totalTokens), cny: est.cny.toFixed(2), usd: est.usd.toFixed(2) })}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" disabled={pending} onClick={() => savePhaseCfg(p.id)}>{t('grade.saveCfg')}</Button>
                    {pend.length > 0 ? (
                      <Button size="sm" variant="secondary" disabled={pending} onClick={() => gradePhase(p.id)}>
                        <Sparkles className="h-4 w-4" />{t('grade.gradePhase', { n: pend.length })}
                      </Button>
                    ) : null}
                  </div>
                </div>
              )
              return props.phases.length === 1 ? (
                <div key={p.id}>{body}</div>
              ) : (
                <details key={p.id} className="rounded-xl border border-input">
                  <summary className="tap flex cursor-pointer items-center justify-between gap-2 p-3 text-sm font-medium">
                    <span className="min-w-0 truncate">{p.label}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">{pend.length > 0 ? t('grade.pendN', { n: pend.length }) : t('grade.allReviewed')}</span>
                  </summary>
                  <div className="border-t border-border/60 p-3">{body}</div>
                </details>
              )
            })}
          </CardContent>
        </Card>
      ) : null}

      {props.classes.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">{t('grade.exportTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {props.classes.map((c) => (
              <a key={c.id} href={`/dashboard/assignments/${props.assignmentId}/export?classId=${c.id}`}>
                <Button variant="outline" size="sm"><FileSpreadsheet className="h-4 w-4" />{c.name}</Button>
              </a>
            ))}
          </CardContent>
        </Card>
      ) : null}

      {error ? <FormMessage>{error}</FormMessage> : null}

      <Card>
        <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
          <CardTitle className="text-base">{t('grade.subTitle')}</CardTitle>
          {props.rows.length > 0 ? (
            <Button
              size="sm"
              onClick={() => {
                const first = visibleRows.findIndex((r) => r.needsReview && r.status !== 'DRAFT')
                setFocusRows(visibleRows)
                setFocusIdx(first >= 0 ? first : 0)
              }}
            >
              <ClipboardCheck className="h-4 w-4" />{t('grade.focus')}
            </Button>
          ) : null}
        </CardHeader>
        <CardContent className="space-y-2">
          {props.rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('grade.noSub')}</p>
          ) : (
            <>
            {phaseOptions.length > 1 ? (
              <Select value={phaseFilter} onChange={(e) => setPhaseFilter(e.target.value)} aria-label={t('grade.byPhase')}>
                <option value="">{t('grade.allPhases')}</option>
                {phaseOptions.map((p) => <option key={p.id} value={String(p.id)}>{p.label}</option>)}
              </Select>
            ) : null}
            <div className="grid grid-cols-2 gap-2">
              <Select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label={t('grade.subTitle')}>
                <option value="">{t('filter.allStatus')}</option>
                {statuses.map((s) => (
                  <option key={s} value={s}>{t('st.' + s)}</option>
                ))}
              </Select>
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('filter.searchStudent')} aria-label={t('filter.searchStudent')} className="h-11" />
            </div>

            {visibleRows.length > 0 ? (
              <div className="flex items-center justify-between gap-2 text-xs">
                <label className="flex items-center gap-1.5">
                  <input type="checkbox" checked={allVisibleSelected} onChange={toggleAllVisible} className="h-4 w-4 accent-primary" />
                  {t('grade.selectAll')}
                </label>
                {selected.size > 0 ? (
                  <button type="button" onClick={() => setSelected(new Set())} className="font-medium text-primary hover:underline">{t('grade.clearSel', { n: selected.size })}</button>
                ) : null}
              </div>
            ) : null}
            {selected.size > 0 ? (
              <div className="space-y-2 rounded-xl border border-primary/30 bg-primary/5 p-3">
                <p className="text-xs font-medium">{t('grade.batchTitle', { n: selected.size })}</p>
                <div className="flex gap-2">
                  <Input value={batchScore} onChange={(e) => setBatchScore(e.target.value)} type="number" min={0} max={100} placeholder={t('grade.score')} aria-label={t('grade.score')} className="h-10 w-24" />
                  <Input value={batchFeedback} onChange={(e) => setBatchFeedback(e.target.value)} placeholder={t('grade.batchFeedbackPh')} aria-label={t('grade.batchFeedbackPh')} className="h-10 flex-1" />
                </div>
                <Button size="sm" className="w-full" disabled={pending} onClick={applyBatch}>{t('grade.batchApply', { n: selected.size })}</Button>
              </div>
            ) : null}

            {visibleRows.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">{t('filter.none')}</p>
            ) : null}
            {visibleRows.map((r) => (
              <div key={r.id} className={'rounded-xl border p-3 text-sm ' + (selected.has(r.id) ? 'border-primary bg-primary/5' : 'border-border/70')}>
                <div className="flex items-center gap-2">
                  <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggleSel(r.id)} className="h-4 w-4 shrink-0 accent-primary" aria-label={r.studentName} />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{r.studentName} <span className="text-muted-foreground">{r.studentNo}</span></div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <span>{r.className}</span>
                      {r.phaseLabel ? <Badge tone="primary">{r.phaseLabel}</Badge> : null}
                      <Badge tone={statusTone(r.status)}>{t('st.' + r.status)}</Badge>
                      {r.needsReview && r.status !== 'DRAFT' ? <Badge tone="warning">{t('grade.needsReview')}</Badge> : null}
                      {r.violations > 0 ? <span className="text-warning">⚠️ {r.violations} {t('grade.leftCount')}</span> : null}
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    {r.finalScore != null ? <div className="text-xl font-extrabold">{r.finalScore}</div> : <div className="text-muted-foreground">—</div>}
                    {r.aiScore != null ? <div className="text-[11px] text-muted-foreground">AI {r.aiScore}</div> : null}
                  </div>
                </div>
                {r.feedback ? <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{r.feedback}</p> : null}
                {r.recitedText ? (
                  <details className="mt-1.5 text-xs">
                    <summary className="cursor-pointer text-muted-foreground">{t('grade.text')}</summary>
                    <pre className="mt-1 whitespace-pre-wrap rounded-lg bg-secondary p-2 font-sans">{r.recitedText}</pre>
                  </details>
                ) : null}
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {r.canAiGrade ? (
                    <Button size="sm" disabled={pending && busyId === r.id} onClick={() => grade(r.id, r.phaseId)}>
                      <Sparkles className="h-3.5 w-3.5" />{busyId === r.id && pending ? t('grade.running') : t('grade.run')}
                    </Button>
                  ) : null}
                  {r.hasVideo ? <Button size="sm" variant="outline" onClick={() => watch(r.id, 'video')}><Play className="h-3.5 w-3.5" />{t('grade.watch')}</Button> : null}
                  {r.hasAudio ? <Button size="sm" variant="outline" onClick={() => watch(r.id, 'audio')}><Play className="h-3.5 w-3.5" />{t('grade.listen')}</Button> : null}
                  {r.hasImage ? <Button size="sm" variant="outline" onClick={() => watch(r.id, 'image')}><Play className="h-3.5 w-3.5" />{t('grade.viewImage')}</Button> : null}
                  <Button size="sm" variant="ghost" onClick={() => setEditing(editing === r.id ? null : r.id)}>{t('grade.override')}</Button>
                </div>
                {editing === r.id ? <OverrideForm row={r} disabled={pending} t={t} onSave={(s, fb) => saveOverride(r.id, s, fb)} /> : null}
              </div>
            ))}
            </>
          )}
        </CardContent>
      </Card>

      {focusIdx !== null && focusRows[focusIdx] ? (
        <GradeFocus
          rows={focusRows}
          index={focusIdx}
          setIndex={setFocusIdx}
          onClose={() => setFocusIdx(null)}
          cfgFor={cfgFor}
          onChanged={() => router.refresh()}
        />
      ) : null}
    </div>
  )
}

function OverrideForm({ row, disabled, t, onSave }: { row: Row; disabled: boolean; t: (k: string) => string; onSave: (score: string, feedback: string) => void }) {
  const [score, setScore] = useState(row.finalScore != null ? String(row.finalScore) : '')
  const [feedback, setFeedback] = useState(row.feedback)
  return (
    <div className="mt-2.5 space-y-2 border-t border-border/60 pt-2.5">
      <div className="flex items-center gap-2">
        <Label htmlFor={`score-${row.id}`} className="w-14">{t('grade.score')}</Label>
        <Input id={`score-${row.id}`} value={score} onChange={(e) => setScore(e.target.value)} type="number" min={0} max={row.maxScore} className="h-10 w-24" />
      </div>
      <Textarea value={feedback} onChange={(e) => setFeedback(e.target.value)} rows={2} />
      <Button size="sm" disabled={disabled} onClick={() => onSave(score, feedback)}>{t('grade.saveScore')}</Button>
    </div>
  )
}

// 一条「未归票作答」的归票工作台:左边是学生的提交(最新一次醒目 + 历史提交只读),
// 右边是选项按钮——点哪个就把最新一次归到哪个(revalidate 后行消失、票入分布)。
function UnmatchedVoteRow({ row, options }: { row: UnmatchedRow; options: string[] }) {
  const t = useT()
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const assign = (choice: string) => {
    setError(null)
    startTransition(async () => {
      const res = await assignPollVote(row.submissionId, choice)
      if (res?.error) setError(res.error)
      else router.refresh()
    })
  }

  return (
    <div className="rounded-xl bg-secondary/50 p-2.5 text-xs">
      <div className="grid gap-2.5 sm:grid-cols-2">
        {/* 左:学生的提交 */}
        <div className="min-w-0 space-y-1.5">
          <div>
            <span className="font-medium">{row.studentName || row.studentNo}</span>
            {row.studentName && row.studentNo ? <span className="ml-1 text-muted-foreground">{row.studentNo}</span> : null}
          </div>
          <p className="whitespace-pre-wrap break-words rounded-lg bg-background/60 p-2 text-sm">{row.text}</p>
          {row.history.length > 0 ? (
            <details>
              <summary className="tap cursor-pointer text-muted-foreground">{t('poll.history', { n: row.history.length })}</summary>
              <div className="mt-1 space-y-1">
                {row.history.map((h) => (
                  <div key={h.attempt} className="rounded-lg bg-background/40 p-1.5 text-muted-foreground">
                    <span className="font-medium">{t('poll.attemptN', { n: h.attempt })}</span>
                    {h.option ? <span className="ml-1 text-success">→ {h.option}</span> : null}
                    <p className="mt-0.5 whitespace-pre-wrap break-words">{h.text.length > 160 ? `${h.text.slice(0, 160)}…` : h.text}</p>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </div>
        {/* 右:选项即按钮,点了就归 */}
        <OptionButtons heading={t('poll.assignTo')} options={options} pending={pending} onPick={assign} />
      </div>
      {error ? <FormMessage>{error}</FormMessage> : null}
    </div>
  )
}

// 「统一其它班为本投票环节」面板:以本班这个纯单选投票环节为模板,把兄弟班同序的
// 「默写文本」环节统一改型。先预览(零写入,逐班列出可自动归票/待人工数),确认后执行;
// 执行后各班评分页的「未归票作答」承接剩余的人工归票。
function UnifyPollPanel({ phaseId }: { phaseId: number }) {
  const t = useT()
  const confirm = useConfirm()
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [report, setReport] = useState<Awaited<ReturnType<typeof unifyPollSiblingsAction>> | null>(null)
  const [done, setDone] = useState(false)
  // 在途的是预览还是执行——两个按钮各自转菊花,执行时预览钮不再误显 '…'(复查 R14)。
  const [applying, setApplying] = useState(false)

  const run = (apply: boolean) =>
    startTransition(async () => {
      setApplying(apply)
      // 重新预览 = 新一轮快照:清掉上次执行的「已完成」态,报告可再执行(复查 R14)。
      if (!apply) setDone(false)
      const r = await unifyPollSiblingsAction(phaseId, apply)
      setReport(r)
      if (apply && r.ok) {
        setDone(true)
        router.refresh()
      }
    })

  return (
    <details className="rounded-xl border border-input">
      <summary className="tap cursor-pointer p-3 text-sm font-medium">
        {t('poll.unify')}
        <span className="ml-1.5 text-xs font-normal text-muted-foreground">{t('poll.unifySummaryHint')}</span>
      </summary>
      <div className="space-y-2.5 border-t border-border/60 p-3">
        <p className="text-xs text-muted-foreground">{t('poll.unifyHint')}</p>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => run(false)}>
          {pending && !applying ? '…' : t('poll.unifyPreview')}
        </Button>
        {report && !report.ok ? <FormMessage>{report.error}</FormMessage> : null}
        {/* 被跳过的班必须点名(复查 R15):同序环节类型不符的班不会被统一,静默吞掉
            会让老师以为「全都统一了」。 */}
        {report?.ok && report.skipped.length > 0 ? (
          <p className="text-xs font-medium text-warning">{t('poll.unifySkipped', { n: report.skipped.length, classes: report.skipped.map((s) => s.className).join(t('sep.list')) })}</p>
        ) : null}
        {report?.ok ? (
          report.targets.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('poll.unifyNone')}</p>
          ) : (
            <div className="space-y-2">
              {report.targets.map((g) => (
                <details key={g.phaseId} className="rounded-xl bg-secondary/50">
                  <summary className="tap cursor-pointer p-2.5 text-xs">
                    <span className="font-medium">{g.className}</span>
                    <span className="text-muted-foreground"> · {t('poll.unifyRow', { total: g.total, auto: g.alreadyCanonical + g.autoMatched, un: g.unmatched.length })}</span>
                    {g.blank > 0 ? <span className="text-muted-foreground"> · {t('poll.unifyBlank', { n: g.blank })}</span> : null}
                    {g.scored > 0 ? <span className="font-medium text-destructive"> · {t('poll.unifyScored', { n: g.scored })}</span> : null}
                  </summary>
                  {/* 作答明细对比:原文 × 人数 → 命中的选项 / 未匹配。执行前就能看到学生写了什么。 */}
                  <div className="space-y-1.5 border-t border-border/40 p-2.5 text-xs">
                    {g.answers.map((a, i) => (
                      <div key={i} className="flex items-start justify-between gap-2">
                        <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{a.text.length > 160 ? `${a.text.slice(0, 160)}…` : a.text || '—'}</span>
                        <span className="shrink-0 tabular-nums text-muted-foreground">×{a.count}</span>
                        <span className={'max-w-[9rem] shrink-0 truncate ' + (a.matchedOption ? 'text-success' : 'text-warning')}>
                          {a.matchedOption ? `→ ${a.matchedOption}` : t('poll.unifyNoMatch')}
                        </span>
                      </div>
                    ))}
                  </div>
                </details>
              ))}
              {done ? (
                <FormMessage tone="success">{t('poll.unifyDone')}</FormMessage>
              ) : (
                <>
                  {/* 预览是快照,不随后续提交/归票自动更新;执行时服务端按最新数据重算。 */}
                  <p className="text-xs text-muted-foreground">{t('poll.unifySnapshot')}</p>
                  <Button
                    size="sm"
                    disabled={pending || report.targets.some((g) => g.scored > 0)}
                    onClick={async () => {
                      if (await confirm({ body: t('poll.unifyConfirm', { n: report.targets.length }), danger: true, okLabel: t('poll.unifyApply') })) run(true)
                    }}
                  >
                    {pending && applying ? '…' : t('poll.unifyApply')}
                  </Button>
                </>
              )}
            </div>
          )
        ) : null}
      </div>
    </details>
  )
}

// 一条归票留痕:学生 + 原始作答 + 撤销。撤销后该票退出票数分布、回到「未归票作答」。
function VoteNoteRow({ note }: { note: VoteNote }) {
  const t = useT()
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  return (
    <div className="rounded-lg bg-secondary/50 p-2 text-xs">
      <div className="flex items-start justify-between gap-2">
        <span className="min-w-0 flex-1">
          <span className="font-medium">{note.studentName || note.studentNo}</span>
          <span className="ml-1 whitespace-pre-wrap break-words text-muted-foreground">{note.source.length > 120 ? `${note.source.slice(0, 120)}…` : note.source}</span>
        </span>
        <button
          type="button"
          disabled={pending}
          onClick={() => {
            setError(null)
            startTransition(async () => {
              const res = await unassignPollVote(note.submissionId)
              if (res?.error) setError(res.error)
              else router.refresh()
            })
          }}
          className="tap shrink-0 text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
        >
          {pending ? '…' : t('poll.undoAssign')}
        </button>
      </div>
      {error ? <FormMessage>{error}</FormMessage> : null}
    </div>
  )
}

// 归票选项列(单条行与组行共用,复查 R23):标题 + 每个选项一枚整宽按钮,点即归票。
function OptionButtons({ heading, options, pending, onPick }: { heading: string; options: string[]; pending: boolean; onPick: (option: string) => void }) {
  return (
    <div className="space-y-1.5">
      <p className="text-muted-foreground">{heading}</p>
      {options.map((o) => (
        <button
          key={o}
          type="button"
          disabled={pending}
          onClick={() => onPick(o)}
          className="tap block w-full rounded-lg border border-input bg-background px-2.5 py-2 text-left hover:border-primary hover:bg-accent disabled:opacity-50"
        >
          {o}
        </button>
      ))}
    </div>
  )
}

// 一组相同作答的批量归票行:左边作答原文 + 学生名单(可展开),右边选项按钮——
// 点哪个就把整组一次归到哪个(每份各自留痕原文,撤销仍逐条可用)。
function GroupVoteRow({ text, rows, options }: { text: string; rows: UnmatchedRow[]; options: string[] }) {
  const t = useT()
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const assign = (choice: string) => {
    setError(null)
    startTransition(async () => {
      const res = await assignPollVotesBulk(rows.map((r) => r.submissionId), choice)
      if (res?.error) setError(res.error)
      else router.refresh()
    })
  }

  return (
    <div className="rounded-xl border border-primary/25 bg-secondary/50 p-2.5 text-xs">
      <div className="grid gap-2.5 sm:grid-cols-2">
        {/* 左:相同作答原文 + 学生名单 */}
        <div className="min-w-0 space-y-1.5">
          <span className="font-semibold text-primary">{t('poll.groupSame', { n: rows.length })}</span>
          <p className="whitespace-pre-wrap break-words rounded-lg bg-background/60 p-2 text-sm">{text}</p>
          <details>
            <summary className="tap cursor-pointer text-muted-foreground">{t('poll.groupList', { n: rows.length })}</summary>
            <p className="mt-1 whitespace-pre-wrap break-words text-muted-foreground">
              {rows.map((r) => r.studentName || r.studentNo).join(t('sep.list'))}
            </p>
          </details>
        </div>
        {/* 右:选项即按钮,整组一次归 */}
        <OptionButtons heading={t('poll.groupAssignTo', { n: rows.length })} options={options} pending={pending} onPick={assign} />
      </div>
      {error ? <FormMessage>{error}</FormMessage> : null}
    </div>
  )
}
