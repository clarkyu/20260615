import type { PrismaClient, SubmissionStatus, Role } from '@prisma/client'
import { Prisma } from '@prisma/client'
import { offeringScopeFor } from './scope'

// Submission data access. A submission belongs to a school through assignment.offering;
// staff reads/writes are scoped by the shared staff-ownership filter (lib/repo/scope)
// nested under assignment.offering — a TEACHER only reaches their OWN offerings'
// submissions, an admin the whole school.
const staffSub = (schoolId: number | null | undefined, userId: number, role: Role) =>
  ({ assignment: { offering: offeringScopeFor(schoolId, userId, role) } })

// One submission the staff member may grade, with its assignment + ordered
// reference sentences (everything autoGradeSubmission needs).
export function findForStaff(prisma: PrismaClient, id: number, schoolId: number | null | undefined, userId: number, role: Role) {
  return prisma.submission.findFirst({
    where: { id, ...staffSub(schoolId, userId, role) },
    include: {
      phase: { include: { sentences: { orderBy: { order: 'asc' } } } },
      assignment: { include: { sentences: { orderBy: { order: 'asc' } } } },
    },
  })
}

// One student's own submissions, trimmed to what the points tally needs
// (status / score / dates). Own-data read — no school scope required.
export function listForStudentPoints(prisma: PrismaClient, studentId: number) {
  return prisma.submission.findMany({
    where: { studentId },
    select: { status: true, finalScore: true, gradedAt: true, createdAt: true },
  })
}

export function listShadowTakes(prisma: PrismaClient, submissionId: number) {
  return prisma.shadowTake.findMany({
    where: { submissionId },
    orderBy: { order: 'asc' },
    select: { order: true, audioKey: true, aiScore: true, spokenText: true },
  })
}

// 甲·分流:读学生在某作业「选题·分流」环节(selectionMode='branch')里选的题目——最新非草稿提交的
// recitedText。没有分流选题环节 / 学生还没选 → null。用于提交门:带门环节仅放行选中对应题目的学生。
export async function findChosenTopic(prisma: PrismaClient, assignmentId: number, studentId: number): Promise<string | null> {
  const selPhase = await prisma.phase.findFirst({ where: { assignmentId, selectionMode: 'branch' }, select: { id: true } })
  if (!selPhase) return null
  const sub = await prisma.submission.findFirst({
    where: { phaseId: selPhase.id, studentId, status: { not: 'DRAFT' } },
    orderBy: { attempt: 'desc' },
    select: { recitedText: true },
  })
  return sub?.recitedText?.trim() || null
}

// 读学生在某作业「选题」环节(theme 或 branch,不含纯民调 poll)里选定的主题——最新非草稿提交的
// recitedText。没有选题环节 / 学生还没选 → null。评分时喂给判分,让评语按所选主题有针对性(B)。
export async function findChosenTheme(prisma: PrismaClient, assignmentId: number, studentId: number): Promise<string | null> {
  const selPhase = await prisma.phase.findFirst({
    where: { assignmentId, selectionMode: { in: ['theme', 'branch'] } },
    orderBy: { order: 'asc' },
    select: { id: true },
  })
  if (!selPhase) return null
  const sub = await prisma.submission.findFirst({
    where: { phaseId: selPhase.id, studentId, status: { not: 'DRAFT' } },
    orderBy: { attempt: 'desc' },
    select: { recitedText: true },
  })
  return sub?.recitedText?.trim() || null
}

// 约定 a·参照本人文本:读学生在某作业「本环节之前、最近一个 text/writing 环节」的提交文本
// (最新非草稿 recitedText)。用于下游口语环节(朗读/背诵检测)按各自写作环节交的文本逐句评分。
// 没有前置写作环节 / 学生没交文本 → null(调用方回退到本环节自身的 sentences)。
export async function findPriorText(prisma: PrismaClient, assignmentId: number, studentId: number, beforeOrder: number): Promise<string | null> {
  const textPhase = await prisma.phase.findFirst({
    where: { assignmentId, itemType: 'writing', order: { lt: beforeOrder } },
    orderBy: { order: 'desc' },
    select: { id: true },
  })
  if (!textPhase) return null
  const sub = await prisma.submission.findFirst({
    where: { phaseId: textPhase.id, studentId, status: { not: 'DRAFT' }, recitedText: { not: null } },
    orderBy: { attempt: 'desc' },
    select: { recitedText: true },
  })
  return sub?.recitedText?.trim() || null
}

// 归票:把一份提交的作答改写为某个选项的规范原文(投票分布按 recitedText 与选项精确
// 匹配计票)。needsReview 一并清掉——投票环节不进复核列表,留着会变成幽灵计数。
// voteSourceText 归票留痕(原始作答,undefined = 不动该列):有它即可无损撤销。
// 维护工具与 staff 路径都由调用方先做 scope/合法性校验,再按 id 写入。
export function setPollAnswer(prisma: PrismaClient, id: number, choice: string, voteSourceText?: string | null) {
  return prisma.submission.update({
    where: { id },
    data: { recitedText: choice, needsReview: false, ...(voteSourceText !== undefined ? { voteSourceText } : {}) },
  })
}

// 撤销归票:作答恢复为归票留痕的原文,清掉留痕。调用方先校验 scope + 留痕存在。
export function revertPollAnswer(prisma: PrismaClient, id: number, originalText: string) {
  return prisma.submission.update({ where: { id }, data: { recitedText: originalText, voteSourceText: null } })
}

// 批量归票的前置读(staff scoped):一组提交 + 各自环节的投票配置。越权的 id 直接
// 查不出来(数量不齐 → 调用方整体拒绝)。草稿/缺交同责(复查 R19):草稿学生还在改、
// 本就不计票;缺交没有作答,归票等于凭空造票。工作台不列这两类,只有伪造/过期请求会带进来。
export function listPollAssignables(prisma: PrismaClient, ids: number[], schoolId: number | null | undefined, userId: number, role: Role) {
  return prisma.submission.findMany({
    where: { id: { in: ids }, status: { notIn: ['DRAFT', 'MISSING'] }, ...staffSub(schoolId, userId, role) },
    select: {
      id: true, assignmentId: true, recitedText: true, voteSourceText: true,
      phase: { select: { id: true, requireChoice: true, multiChoice: true, correctChoice: true, choicesJson: true } },
    },
  })
}

// ── 评阅补登(维护,平台级按 schoolId+标题 钉租户;见 domain/grading-backfill) ────

// 写作补评候选:写作型环节上 已提交/已标记、尚无 AI 分、文本非空的行——AI 文本评分
// 上线前就提交、从未入队的那批(期末考核复盘)。已评(GRADED)/缺交/草稿/卡处理中的
// 一律不碰;有 AI 分的说明评过,也不重评。
export function listWritingBackfillCandidates(prisma: PrismaClient, schoolId: number, title: string) {
  return prisma.submission.findMany({
    where: {
      status: { in: ['UPLOADED', 'FLAGGED'] },
      aiScore: null,
      NOT: [{ recitedText: null }, { recitedText: '' }],
      assignment: { title, offering: { schoolId } },
      phase: { itemType: 'writing' },
    },
    select: { id: true, assignmentId: true },
  })
}

// 媒体探针目标(维护读,平台级按 schoolId+标题 钉租户):还等着评阅、但带着视频指针的
// 行——评阅失败/卡处理中/未评,以及标记了却没有 AI 分的。id 游标分页:探测要对每个
// 对象发一次网络请求,Workers 免费档每请求 ≤50 子请求,必须分批。
export function listMediaProbeTargets(prisma: PrismaClient, schoolId: number, title: string, afterId: number, limit: number) {
  return prisma.submission.findMany({
    where: {
      id: { gt: afterId },
      videoKey: { not: null },
      assignment: { title, offering: { schoolId } },
      OR: [
        { status: { in: ['FAILED', 'PROCESSING', 'UPLOADED'] } },
        { status: 'FLAGGED', aiScore: null },
      ],
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, videoKey: true, durationSec: true, status: true, phase: { select: { order: true } } },
  })
}

// 整段媒体(submission)重评目标:与 listMediaProbeTargets 同状态口径,但**视频或音频皆算**
// (videoKey OR audioKey)。探测(probeSubmissionMedia)要对着 videoKey 发网络请求、只认视频,
// 故它单用上面那支;但「重排评阅」对纯音频提交(audioKey 有、videoKey 空,如朗读/背诵音频)也该
// 覆盖——早前 requeue 复用探测口径,把这类音频整段提交漏在了盲区(评不出分又无端点捞回)。
export function listMediaGradeTargets(prisma: PrismaClient, schoolId: number, title: string, afterId: number, limit: number) {
  return prisma.submission.findMany({
    where: {
      id: { gt: afterId },
      assignment: { title, offering: { schoolId } },
      // 两组 OR(有媒体键 / 未评态)必须各自成组,故用 AND 包起来——Prisma 顶层 OR 只能出现一次。
      AND: [
        { OR: [{ videoKey: { not: null } }, { audioKey: { not: null } }] },
        { OR: [{ status: { in: ['FAILED', 'PROCESSING', 'UPLOADED'] } }, { status: 'FLAGGED', aiScore: null }] },
      ],
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, phase: { select: { order: true } } },
  })
}

// 逐句跟读(shadow)重评目标:逐句音频存在 ShadowTake 行里,不在 videoKey/audioKey——所以
// listMediaProbeTargets 完全看不到它们(期末收官清扫的盲区,163 份真背诵被漏在死信里)。这里
// 按 school+title 圈定、状态同口径(失败/卡死/未评/标记却无分),且必须至少有一条 ShadowTake
// (真有录音),排除空提交。id 游标分页。
export function listShadowGradingTargets(prisma: PrismaClient, schoolId: number, title: string, afterId: number, limit: number) {
  return prisma.submission.findMany({
    where: {
      id: { gt: afterId },
      shadowTakes: { some: {} }, // 有逐句录音才算目标,空提交不碰
      assignment: { title, offering: { schoolId } },
      OR: [
        { status: { in: ['FAILED', 'PROCESSING', 'UPLOADED'] } },
        { status: 'FLAGGED', aiScore: null },
      ],
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, phase: { select: { order: true } } },
  })
}

// 写作(writing)评阅重评目标:AI 文本评分任务失败/卡死(GradingJob.kind='writing' 且
// status ∈ FAILED/PROCESSING/PENDING、attempts≥1——即「至少试评过一次仍没成」的死信/卡行)的
// 提交,按 school+title 圈定,且必须有文本(recitedText 非空)才可评。backfillWritingGrading 只捞
// 「从没入过队」的行(UPLOADED/FLAGGED 且无 AI 分),对已入队又死信的 writing 任务是瞎的——本函数
// 专补这个盲区(与 requeue-shadow-grading 同定位)。attempts≥1 守卫排除刚提交还没试评的新行。
// id 游标分页(与另外两个重评目标同款)。
export function listWritingRequeueTargets(prisma: PrismaClient, schoolId: number, title: string, afterId: number, limit: number) {
  return prisma.submission.findMany({
    where: {
      id: { gt: afterId },
      NOT: [{ recitedText: null }, { recitedText: '' }], // 有文本才可评,空提交不碰
      assignment: { title, offering: { schoolId } },
      gradingJob: { kind: 'writing', status: { in: ['FAILED', 'PROCESSING', 'PENDING'] }, attempts: { gte: 1 } },
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, phase: { select: { order: true } } },
  })
}

// 上传坏死归档目标:评阅任务卡住/失败(GradingJob.status ∈ FAILED/PENDING/PROCESSING 且
// attempts≥1——即「至少试评过一次仍没成」)的提交,按 school+title 圈定,带上探测所需的媒体键
// (整段 video/audio + 逐句 ShadowTake 音频)与任务类别。resolveMissingMedia 逐个探测,确认
// 「无内容可评」(所有必需媒体皆空/缺)的才归档为缺交——健康的/判不准的一律不碰。
// 为何不只看 FAILED 死信:坏死的行会在 死信→重排(PENDING)→再评(PROCESSING)→再死信 之间循环,
// 只盯 FAILED 会漏掉此刻恰好在 PENDING/PROCESSING 的那些(尤其逐句被重跑后卡在 PENDING)。
// attempts≥1 守卫排除「刚提交、还没试评」的新行(它的媒体可能还在最终一致中,别误判)。
// 已归档(MISSING)的排除,保证重跑幂等。cap 60/次,more 续跑。
export function listStuckGradingTargets(prisma: PrismaClient, schoolId: number, title: string, limit = 60) {
  return prisma.submission.findMany({
    where: {
      status: { not: 'MISSING' },
      gradingJob: { status: { in: ['FAILED', 'PENDING', 'PROCESSING'] }, attempts: { gte: 1 } },
      assignment: { title, offering: { schoolId } },
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: {
      id: true,
      videoKey: true,
      audioKey: true,
      gradingJob: { select: { kind: true, lastError: true } },
      shadowTakes: { select: { audioKey: true } },
    },
  })
}

// 幽灵死信对账目标:提交**已经评出分**(aiScore 或 teacherScore 非空)、且落到已评/待批的
// 稳定态(status ∈ GRADED/FLAGGED),评阅任务却还挂着 FAILED/PENDING(没走到 DONE)的行。
// 成因:某份评过一次(job→DONE、提交拿到 aiScore),后来被批量重排(job 重置 PENDING)、再评时
// 又失败到顶进死信——提交仍留着上次的分,任务却停在 FAILED,只虚增看板「失败/死信」数,老师复核
// 定稿也不会清它(applyTeacherOverride 只改提交、不碰 GradingJob)。这类幽灵重评没意义(已有分)、
// 归档缺交更错(有内容有分),唯一正解是把任务对账成 DONE。
// 只认 FAILED/PENDING:PROCESSING 可能正在评,交给 runner 的围栏终态,别去抢。title 选填——
// 传了按作业圈,不传就全校对账(仍按 schoolId scope)。id 游标分页,与其它维护读同款。
export function listGradedPhantomTargets(prisma: PrismaClient, schoolId: number, title: string | null, afterId: number, limit: number) {
  return prisma.submission.findMany({
    where: {
      id: { gt: afterId },
      status: { in: ['GRADED', 'FLAGGED'] },
      OR: [{ aiScore: { not: null } }, { teacherScore: { not: null } }],
      gradingJob: { status: { in: ['FAILED', 'PENDING'] } },
      assignment: { ...(title ? { title } : {}), offering: { schoolId } },
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, phase: { select: { order: true } } },
  })
}

// 把一批提交的评阅任务对账成 DONE(幽灵死信清理)。status 围栏只碰 FAILED/PENDING——select 与
// update 之间若有任务被 runner 抢成 PROCESSING/已结算成 DONE,这里就不动它(防抢/幂等)。分块避
// D1 绑定参数上限。
export async function markGradingJobsDone(prisma: PrismaClient, submissionIds: number[]): Promise<number> {
  const CHUNK = 100
  let count = 0
  for (let i = 0; i < submissionIds.length; i += CHUNK) {
    const r = await prisma.gradingJob.updateMany({
      where: { submissionId: { in: submissionIds.slice(i, i + CHUNK) }, status: { in: ['FAILED', 'PENDING'] } },
      data: { status: 'DONE', lastError: null },
    })
    count += r.count
  }
  return count
}

// ── 廉价重评(评分标准更新后) ────────────────────────────────────────────────
// 某环节「已定稿(GRADED/FLAGGED)、非老师改分」的提交——评分标准/参照来源改了以后要按新标准重评的目标。
// 老师已改分的(teacherScore 非空)不动:尊重老师终评(重评也只会覆盖 aiScore、finalScore 仍取老师分,
// 白跑一趟)。
export function countRegradeTargets(prisma: PrismaClient, schoolId: number, title: string, order: number) {
  return prisma.submission.count({
    where: {
      status: { in: ['GRADED', 'FLAGGED'] },
      teacherScore: null,
      phase: { order, assignment: { title, offering: { schoolId } } },
    },
  })
}

// 该环节的提交里是否有逐句跟读录音(ShadowTake)——重评时据此判定评阅任务种类:有 ShadowTake=shadow
// (逐句跟读,走 gradeShadowSubmission),否则整段媒体=submission。itemType 只到 speech/writing 粗粒度,
// 区分不了 shadow,所以按「有没有逐句录音」这个硬信号判。
export async function phaseHasShadowTakes(prisma: PrismaClient, schoolId: number, title: string, order: number): Promise<boolean> {
  const one = await prisma.shadowTake.findFirst({
    where: { submission: { phase: { order, assignment: { title, offering: { schoolId } } } } },
    select: { id: true },
  })
  return one != null
}

// 取一批重评目标 + 恢复感知缓存(aiResult)与回退快照(旧评分态)所需的字段。不用游标:apply 会把
// 处理过的行置回 UPLOADED、移出本谓词,所以下一批自然是还没处理的——反复 apply 即分批排空
// (同 resolveMissingMedia 的 more 模式)。
export function listRegradeTargets(prisma: PrismaClient, schoolId: number, title: string, order: number, limit: number) {
  return prisma.submission.findMany({
    where: {
      status: { in: ['GRADED', 'FLAGGED'] },
      teacherScore: null,
      phase: { order, assignment: { title, offering: { schoolId } } },
    },
    orderBy: { id: 'asc' },
    take: limit,
    select: {
      id: true, aiResult: true, perceptionJson: true,
      // 回退快照要存的旧评分态(仅在 regradeSnapshot 尚空时首次捕获)。
      status: true, finalScore: true, aiScore: true, feedback: true, needsReview: true, regradeSnapshot: true,
    },
  })
}

// 重评前置(逐行:perceptionJson/快照每行不同):① 把感知缓存写回(从 aiResult 提取,null=不写,重评会
// 重新感知);② 首次重置存下回退快照(旧评分态,已有则不覆盖——保住最初那份);③ status 置回 UPLOADED
// 让后台重评认领、复用感知、只重判。不碰 aiScore/finalScore/feedback——由重评落库时覆盖(老师分优先仍在
// applyGradeResult 里守着)。
export function resetForRegrade(prisma: PrismaClient, id: number, perceptionJson: string | null, regradeSnapshot: string) {
  return prisma.submission.update({
    where: { id },
    data: { status: 'UPLOADED', regradeSnapshot, ...(perceptionJson !== null ? { perceptionJson } : {}) },
  })
}

// 回退目标(某环节存了回退快照的行——即被重评动过、可还原的行)。同 more 模式:还原后清空快照、移出谓词。
export function countRestoreTargets(prisma: PrismaClient, schoolId: number, title: string, order: number) {
  return prisma.submission.count({
    where: { regradeSnapshot: { not: null }, phase: { order, assignment: { title, offering: { schoolId } } } },
  })
}

export function listRestoreTargets(prisma: PrismaClient, schoolId: number, title: string, order: number, limit: number) {
  return prisma.submission.findMany({
    where: { regradeSnapshot: { not: null }, phase: { order, assignment: { title, offering: { schoolId } } } },
    orderBy: { id: 'asc' },
    take: limit,
    select: { id: true, regradeSnapshot: true },
  })
}

// 一键还原:把回退快照里的旧评分态写回本行并清空快照(重评前是什么样、就还原成什么样)。
export function restoreScoreRow(
  prisma: PrismaClient,
  id: number,
  data: { status: SubmissionStatus; finalScore: number | null; aiScore: number | null; feedback: string | null; needsReview: boolean; aiResult: string | null },
) {
  return prisma.submission.update({ where: { id }, data: { ...data, regradeSnapshot: null } })
}

// 幽灵复核:**纯投票**环节(无答案键)上 needsReview=1 的行。投票不进复核队列,这些是
// 历史遗留,只虚增看板「待批」数。谓词必须钉死「无答案键」——带答案键的单选在答案键
// 缺失/损坏时会**刻意**落 needsReview 转人工(actions/submissions 的客观判分回退),
// 那是正路,不能误清;填空同理排除。
const ghostPollReviewWhere = (schoolId: number, title: string) => ({
  needsReview: true,
  assignment: { title, offering: { schoolId } },
  phase: {
    requireChoice: true,
    fillBlank: false,
    AND: [
      { OR: [{ correctChoice: null }, { correctChoice: '' }] },
      { OR: [{ correctChoices: null }, { correctChoices: '' }, { correctChoices: '[]' }] },
    ],
  },
})

export function countGhostPollReview(prisma: PrismaClient, schoolId: number, title: string) {
  return prisma.submission.count({ where: ghostPollReviewWhere(schoolId, title) })
}

export function clearGhostPollReview(prisma: PrismaClient, schoolId: number, title: string) {
  return prisma.submission.updateMany({ where: ghostPollReviewWhere(schoolId, title), data: { needsReview: false } })
}

// 环节改型为投票后的清理:该环节全部提交退出复核队列(投票不复核;不清会出现
// 待批徽章数得到、评分列表看不见的幽灵)。
export function clearNeedsReviewForPhase(prisma: PrismaClient, phaseId: number) {
  return prisma.submission.updateMany({ where: { phaseId, needsReview: true }, data: { needsReview: false } })
}

// Teacher manual override — their score is final, no further review needed.
export function applyTeacherOverride(
  prisma: PrismaClient,
  id: number,
  data: { teacherScore: number; finalScore: number; feedback: string | null; gradedById: number },
) {
  return prisma.submission.update({
    where: { id },
    data: { ...data, status: 'GRADED', needsReview: false, gradedAt: new Date() },
  })
}

// Apply the same teacher score and/or feedback to many submissions in one write
// (school-scoped). A score → marks them GRADED; feedback-only just sets the text.
export function applyBatchOverride(
  prisma: PrismaClient,
  ids: number[],
  schoolId: number | null | undefined,
  userId: number,
  role: Role,
  opts: { score: number | null; feedback: string | null; gradedById: number; at: Date },
) {
  const data: Prisma.SubmissionUpdateManyMutationInput = {
    ...(opts.score != null
      ? { teacherScore: opts.score, finalScore: opts.score, status: 'GRADED', needsReview: false, gradedById: opts.gradedById, gradedAt: opts.at }
      : {}),
    ...(opts.feedback != null ? { feedback: opts.feedback } : {}),
  }
  // Teacher-scoped: this is a direct id-list mutation with no prior ownership gate, so the
  // teacherId filter here IS the access boundary (a teacher can't override another
  // teacher's submissions by passing their ids).
  return prisma.submission.updateMany({
    where: { id: { in: ids }, ...staffSub(schoolId, userId, role) },
    data,
  })
}

// Bulk "trust the AI on the rest" for an assignment. A scoped raw UPDATE because
// updateMany can't copy aiScore→finalScore:
//  - COALESCE(teacherScore, aiScore): never clobber a score a teacher already set.
//  - exclude FLAGGED (anti-cheat) rows: those must stay for manual review.
//  - bind a JS Date (not CURRENT_TIMESTAMP) so the encoding matches Prisma's DateTime.
export function acceptAiForAssignment(prisma: PrismaClient, assignmentId: number, graderId: number, now: Date) {
  return prisma.$executeRaw`
    UPDATE "Submission"
       SET "finalScore" = COALESCE("teacherScore", "aiScore"),
           "needsReview" = 0,
           "status" = 'GRADED',
           "gradedById" = ${graderId},
           "gradedAt" = ${now}
     WHERE "assignmentId" = ${assignmentId}
       AND "needsReview" = 1
       AND "aiScore" IS NOT NULL
       AND "status" <> 'FLAGGED'`
}

// ── 采纳 AI 评阅结果定稿一个环节(含 FLAGGED) ─────────────────────────────────────
// 某环节「待复核(needsReview)且有 AI 分」的提交计数——采纳-AI 的 dry-run 盘子。含 FLAGGED
// (防作弊)与低置信 GRADED。teacherScore 有无不影响入选(定稿时 COALESCE 仍以老师分为准)。
export function countAcceptAiForPhase(prisma: PrismaClient, phaseIds: number[]) {
  return prisma.submission.count({
    where: { phaseId: { in: phaseIds }, needsReview: true, aiScore: { not: null } },
  })
}

// 同上,但只数其中 FLAGGED(防作弊)那部分——报告里区分 FLAGGED vs 低置信,便于核对影响面。
export function countAcceptAiFlaggedForPhase(prisma: PrismaClient, phaseIds: number[]) {
  return prisma.submission.count({
    where: { phaseId: { in: phaseIds }, needsReview: true, aiScore: { not: null }, status: 'FLAGGED' },
  })
}

// 采纳 AI 评阅结果定稿:把该环节「待复核(needsReview,含 FLAGGED)且有 AI 分」的提交一次性置为
// 已评——finalScore 取 COALESCE(teacherScore, aiScore)(老师若已改分仍以老师为准)、needsReview 清零、
// status 置 GRADED、盖 gradedAt。与 acceptAiForAssignment 的区别:按环节(phaseId)圈定、且**包含
// FLAGGED**(clark 期末环节4 决定:录制违规的合规已按"只奖不罚"并入 AI 分[#425],防作弊标记不再
// 需要逐份人工复核,老师复核与评分直接采纳 AI 评阅结果)。scoped raw UPDATE:updateMany 无法
// aiScore→finalScore 拷贝。phaseId 由调用方从已 scope 的查询(findPhaseRubricTargets)取得。
export function acceptAiForPhaseRows(prisma: PrismaClient, phaseIds: number[], now: Date) {
  return prisma.$executeRaw`
    UPDATE "Submission"
       SET "finalScore" = COALESCE("teacherScore", "aiScore"),
           "needsReview" = 0,
           "status" = 'GRADED',
           "gradedAt" = ${now}
     WHERE "phaseId" IN (${Prisma.join(phaseIds)})
       AND "needsReview" = 1
       AND "aiScore" IS NOT NULL`
}

// Submissions for an assignment by a set of students, newest attempt first — the
// caller keeps the latest per student (score export). Excludes DRAFT so an
// in-progress retry can't hide the student's already-submitted/graded attempt.
// Per-PHASE: one row per submitted phase attempt, latest-first within each phase, with
// the phase's order/title/graded so the caller can aggregate per (student, assignment).
export function listForAssignmentStudents(prisma: PrismaClient, assignmentId: number, studentIds: number[]) {
  return prisma.submission.findMany({
    where: { assignmentId, studentId: { in: studentIds }, status: { not: 'DRAFT' } },
    include: { phase: { select: { order: true, title: true, graded: true, weight: true, rubricPoints: true } } },
    orderBy: [{ studentId: 'asc' }, { phaseId: 'asc' }, { attempt: 'desc' }],
  })
}

// Analytics row: the LATEST non-DRAFT attempt per (student, assignment, phase), with its
// phase.graded/weight/rubricPoints. Shape mirrors domain analytics' RawPhaseRow.
export interface OfferingPhaseRow {
  studentId: number
  assignmentId: number
  phaseId: number | null
  status: string
  finalScore: number | null
  needsReview: boolean
  aiResult: string | null
  phase: { graded: boolean; weight: number; rubricPoints: string | null } | null
}

// The latest non-DRAFT attempt per (student, assignment, PHASE) in an offering — analytics
// only ever uses the latest, so a window function (ROW_NUMBER … WHERE rn=1) returns just those
// rows. That fetches each (potentially large) aiResult blob ONCE instead of for every
// superseded attempt — the aiResult over-fetch fix. The primary filter is still the denormalized
// offeringId; the offeringScopeFor tenant fence is checked once via EXISTS on the offering, so
// the read is safe-by-construction even if a caller forgets to resolve the offering first (P2-8).
export async function listForOfferingLatestFirst(prisma: PrismaClient, offeringId: number, schoolId: number | null | undefined, userId: number, role: Role): Promise<OfferingPhaseRow[]> {
  const teacherFence = role === 'TEACHER' ? Prisma.sql`AND o."teacherId" = ${userId}` : Prisma.empty
  const rows = await prisma.$queryRaw<Array<{
    studentId: number; assignmentId: number; phaseId: number | null; status: string
    finalScore: number | null; needsReview: number | boolean; aiResult: string | null
    phaseGraded: number | boolean | null; phaseWeight: number | null; phaseRubricPoints: string | null
  }>>(Prisma.sql`
    SELECT s."studentId", s."assignmentId", s."phaseId", s."status", s."finalScore", s."needsReview", s."aiResult",
           p."graded" AS "phaseGraded", p."weight" AS "phaseWeight", p."rubricPoints" AS "phaseRubricPoints"
    FROM (
      SELECT "studentId", "assignmentId", "phaseId", "status", "finalScore", "needsReview", "aiResult",
             ROW_NUMBER() OVER (PARTITION BY "studentId", "assignmentId", "phaseId" ORDER BY "attempt" DESC) AS rn
      FROM "Submission"
      WHERE "offeringId" = ${offeringId} AND "status" <> 'DRAFT'
        AND EXISTS (SELECT 1 FROM "CourseOffering" o WHERE o."id" = ${offeringId} AND o."schoolId" = ${schoolId ?? -1} ${teacherFence})
    ) s
    LEFT JOIN "Phase" p ON p."id" = s."phaseId"
    WHERE s.rn = 1
    ORDER BY s."assignmentId", s."phaseId"
  `)
  return rows.map((r) => ({
    studentId: r.studentId,
    assignmentId: r.assignmentId,
    phaseId: r.phaseId,
    status: r.status,
    finalScore: r.finalScore,
    needsReview: Boolean(r.needsReview),
    aiResult: r.aiResult,
    phase: r.phaseId != null ? { graded: Boolean(r.phaseGraded), weight: r.phaseWeight ?? 1, rubricPoints: r.phaseRubricPoints ?? null } : null,
  }))
}

// AI-vs-teacher score pairs for an offering — only submissions a teacher actually
// re-scored (both an AI score and a teacher score present). Feeds the grading
// calibration insight; scoped by offering like the other analytics lists.
export function listScorePairsForOffering(prisma: PrismaClient, offeringId: number, schoolId: number | null | undefined, userId: number, role: Role) {
  return prisma.submission.findMany({
    where: { offeringId, aiScore: { not: null }, teacherScore: { not: null }, ...staffSub(schoolId, userId, role) },
    select: { aiScore: true, teacherScore: true },
  })
}

// School-wide AI-vs-teacher score pairs for the admin calibration card, each carrying its
// offering's teacher so the page can derive BOTH the school-wide number and the per-teacher
// breakdown from one query. Same "both scores present" filter, scoped to the whole school
// via assignment.offering.schoolId (admin-only surface — every offering in the school).
// Bounded to corrections since `since` (by gradedAt): keeps the scan off ever-growing
// history AND makes the signal reflect the AI's RECENT behavior, not stale corrections
// from a since-retired model.
export function listScorePairsForSchool(prisma: PrismaClient, schoolId: number | null | undefined, since: Date) {
  return prisma.submission.findMany({
    where: {
      assignment: { offering: { schoolId: schoolId ?? -1 } },
      aiScore: { not: null },
      teacherScore: { not: null },
      gradedAt: { gte: since },
    },
    select: {
      aiScore: true,
      teacherScore: true,
      assignment: { select: { offering: { select: { teacherId: true, teacher: { select: { name: true } } } } } },
    },
  })
}

// Lighter variant for the gradebook export: it collapses phases and never needs the
// per-sentence detail, so the (potentially large) aiResult JSON is omitted — keeping the
// whole-offering scan cheap in memory even for a big class. Same ordering/dedup contract.
export function listForOfferingGradebook(prisma: PrismaClient, offeringId: number, schoolId: number | null | undefined, userId: number, role: Role) {
  return prisma.submission.findMany({
    where: { offeringId, status: { not: 'DRAFT' }, ...staffSub(schoolId, userId, role) },
    select: { studentId: true, assignmentId: true, phaseId: true, status: true, finalScore: true, needsReview: true, phase: { select: { graded: true, weight: true, rubricPoints: true } } },
    orderBy: [{ studentId: 'asc' }, { assignmentId: 'asc' }, { phaseId: 'asc' }, { attempt: 'desc' }],
  })
}

// Mark a set of non-submitting students as 缺交 (MISSING) for an assignment — one row
// per student on the given phase, no score. Caller passes only students who currently
// have no submission, so the (assignment, phase, student, attempt) unique key is safe.
export function createMissingMarkers(prisma: PrismaClient, params: { assignmentId: number; offeringId: number; phaseId: number; studentIds: number[]; gradedById: number; at: Date }) {
  return prisma.submission.createMany({
    data: params.studentIds.map((studentId) => ({
      assignmentId: params.assignmentId,
      offeringId: params.offeringId,
      phaseId: params.phaseId,
      studentId,
      attempt: 1,
      status: 'MISSING' as const,
      needsReview: false,
      gradedById: params.gradedById,
      gradedAt: params.at,
    })),
  })
}

// 把一批提交归档为缺交(MISSING,无分、不进复核)。上传坏死、无内容可评的提交归档后自动落出
// 看板「已交/待批/失败」各计数(MISSING 全 codebase 当作未提交处理),老师零操作。feedback 留痕
// 归档原因。分块写以避开 D1 绑定参数上限。ids 由调用方从已 scope 的查询取得。
export async function markSubmissionsMissing(prisma: PrismaClient, ids: number[], feedback: string): Promise<number> {
  const CHUNK = 40
  let n = 0
  for (let i = 0; i < ids.length; i += CHUNK) {
    const r = await prisma.submission.updateMany({
      where: { id: { in: ids.slice(i, i + CHUNK) } },
      data: { status: 'MISSING', needsReview: false, feedback },
    })
    n += r.count
  }
  return n
}

// How many of a student's graded submissions are newer than they've seen — drives the
// in-app "new score" red dot. `since` null → everything graded is new.
export function countNewlyGraded(prisma: PrismaClient, studentId: number, since: Date | null) {
  return prisma.submission.count({
    where: { studentId, status: 'GRADED', gradedAt: since ? { gt: since } : { not: null } },
  })
}

// One student's own non-DRAFT submissions in the analytics (RawPhaseRow) shape —
// powers the student's personal 「我的薄弱点」 profile. Latest attempt first per phase.
export function listForStudentLatestFirst(prisma: PrismaClient, studentId: number) {
  return prisma.submission.findMany({
    where: { studentId, status: { not: 'DRAFT' } },
    select: { studentId: true, assignmentId: true, phaseId: true, status: true, finalScore: true, needsReview: true, aiResult: true, phase: { select: { graded: true, weight: true, rubricPoints: true } }, assignment: { select: { title: true } } },
    orderBy: [{ assignmentId: 'asc' }, { phaseId: 'asc' }, { attempt: 'desc' }],
  })
}

// One student's non-DRAFT submissions within ONE offering (RawPhaseRow shape) — for
// the teacher's per-student drill-down. Scoped by assignment.offeringId.
export function listForStudentInOfferingLatestFirst(prisma: PrismaClient, offeringId: number, studentId: number, schoolId: number | null | undefined, userId: number, role: Role) {
  return prisma.submission.findMany({
    where: { studentId, status: { not: 'DRAFT' }, offeringId, ...staffSub(schoolId, userId, role) },
    select: { studentId: true, assignmentId: true, phaseId: true, status: true, finalScore: true, needsReview: true, aiResult: true, phase: { select: { graded: true, weight: true, rubricPoints: true } }, assignment: { select: { title: true } } },
    orderBy: [{ assignmentId: 'asc' }, { phaseId: 'asc' }, { attempt: 'desc' }],
  })
}

// ── grading pipeline (the AI grading state machine; called by the job queue /
//    grading services, keyed by submission id — system-wide, not tenant-scoped) ──

// The reference sentences + eyes-closed flag a grader scores against come from the
// submission's PHASE (each phase owns its own content). The assignment is still
// included for the rubric / pinned models / owning teacher; sentences fall back to
// the assignment for any legacy row without a phase.
const gradingInclude = {
  phase: { include: { sentences: { orderBy: { order: 'asc' as const } } } },
  assignment: { include: { sentences: { orderBy: { order: 'asc' as const } } } },
}

// One submission to auto-grade, with its phase/assignment + ordered reference sentences.
// Submissions whose recording media is older than `cutoff` — the retention sweep target.
// Bounded by `limit` so a scheduled run processes a predictable batch.
export function listExpiredMedia(prisma: PrismaClient, cutoff: Date, limit: number) {
  return prisma.submission.findMany({
    where: { createdAt: { lt: cutoff }, OR: [{ videoKey: { not: null } }, { audioKey: { not: null } }, { imageKey: { not: null } }] },
    select: { id: true, videoKey: true, audioKey: true, imageKey: true },
    orderBy: { createdAt: 'asc' },
    take: limit,
  })
}

// Null the named media pointers once their objects are deleted, so nothing points at a gone
// file. The retention sweep clears only the keys whose R2 object it actually removed, so one
// key whose delete keeps failing can't re-block clearing the siblings that are already gone.
export function clearMediaKeys(prisma: PrismaClient, id: number, cols: readonly ('videoKey' | 'audioKey' | 'imageKey')[]) {
  const data: { videoKey?: null; audioKey?: null; imageKey?: null } = {}
  for (const c of cols) data[c] = null
  return prisma.submission.update({ where: { id }, data })
}

// Per-sentence shadow-take recordings older than `cutoff`. The retention sweep deletes
// the take row + its audio; the submission keeps its overall grade.
export function listExpiredShadowTakes(prisma: PrismaClient, cutoff: Date, limit: number) {
  return prisma.shadowTake.findMany({
    where: { createdAt: { lt: cutoff } },
    select: { id: true, audioKey: true },
    orderBy: { createdAt: 'asc' },
    take: limit,
  })
}

export function deleteShadowTake(prisma: PrismaClient, id: number) {
  return prisma.shadowTake.delete({ where: { id } })
}

export function findGradable(prisma: PrismaClient, id: number) {
  return prisma.submission.findUnique({ where: { id }, include: gradingInclude })
}

// Same, plus the per-sentence shadow takes (for the shadowing grader).
export function findGradableShadow(prisma: PrismaClient, id: number) {
  return prisma.submission.findUnique({
    where: { id },
    include: { ...gradingInclude, shadowTakes: { orderBy: { order: 'asc' } } },
  })
}

// Unconditional entry transition. Used ONLY by the manual, teacher-triggered grade
// (runGrading) — an explicit human action that is authoritative and may re-grade a row
// in any state.
export function markProcessing(prisma: PrismaClient, id: number) {
  return prisma.submission.update({ where: { id }, data: { status: 'PROCESSING' } })
}

// 一次评阅运行的合理寿命上限:PROCESSING 超过它即视为死运行遗留(单次评分远短于此)。
export const PROCESSING_STALE_MS = 15 * 60 * 1000

// GUARDED entry claim for BACKGROUND (durable-queue) runs. Only reopens a still-gradeable
// submission (UPLOADED / FLAGGED); returns count 0 when a teacher (or another run) already
// finalized it in the race window between the grader's status read and this claim. The
// background run must bail on count 0 — otherwise an unconditional reopen (→ PROCESSING)
// would let its later fenced applyGradeResult silently overwrite the teacher's manual grade.
//
// 卡死回收(期末考核复盘):运行中途死掉会把提交永远留在 PROCESSING,而本认领原来只认
// UPLOADED/FLAGGED——这样的行从此无法被后台重评(claim 陷阱,生产一度积压 217 份)。
// 现在允许接管 updatedAt 已过期的 PROCESSING 行;活跃运行会持续更新行(认领本身就会
// bump updatedAt),不会被抢。
//
// FAILED 也可认领(复盘续:requeue 只重置 GradingJob→PENDING、提交仍 FAILED,而本函数
// 原来不认 FAILED → 后台评阅认领 count=0、返回「成功但没评」→ 任务永远退回 PENDING 空转,
// 232 份卡死死循环、lastError 全 null)。队列里存在 PENDING 任务本就是「要重评」的显式信号,
// 提交是 FAILED 恰说明该重试。GRADED(老师已定稿或 AI 成功)不在列 → 绝不重开、不覆盖。
export function claimForProcessing(prisma: PrismaClient, id: number) {
  return prisma.submission.updateMany({
    where: {
      id,
      OR: [
        { status: { in: ['UPLOADED', 'FLAGGED', 'FAILED'] } },
        { status: 'PROCESSING', updatedAt: { lt: new Date(Date.now() - PROCESSING_STALE_MS) } },
      ],
    },
    data: { status: 'PROCESSING' },
  })
}

// Terminal grading writes are FENCED to `status: 'PROCESSING'` (the state markProcessing
// set): only the run that still owns the submission commits. So a concurrent teacher
// override (→ GRADED) or a double-run reclaim can't be clobbered — whoever finalizes
// first wins, the loser's write matches no row.
export function markFailed(prisma: PrismaClient, id: number) {
  return prisma.submission.updateMany({ where: { id, status: 'PROCESSING' }, data: { status: 'FAILED', needsReview: true } })
}

// Model unavailable / nothing to grade — back to the teacher queue (keep FLAGGED).
export function revertToQueue(prisma: PrismaClient, id: number, status: SubmissionStatus) {
  return prisma.submission.updateMany({ where: { id, status: 'PROCESSING' }, data: { status, needsReview: true } })
}

export interface GradeResult {
  status: SubmissionStatus
  needsReview: boolean
  confidence: number | null
  perceptionModel: string
  judgeModel: string
  transcript: string
  aiResult: string
  aiScore: number
  finalScore: number
  feedback: string
  gradedById: number | null
  // Real usage/cost of this grade (null when the providers didn't report usage).
  inputTokens: number | null
  outputTokens: number | null
  costUsd: number | null
  costMicroUsd: number | null // integer µUSD — the bill-grade cost column (usage aggregates on this)
}

// Persist the perception result mid-grade — after perceive succeeds, BEFORE judge runs.
// Fenced to PROCESSING so only the owning run writes. If the grade then fails at judge, this
// cached perception survives on the (FAILED) row, so the durable-queue retry reuses it and
// skips the expensive re-perceive instead of re-billing Gemini for the same video.
export function savePerception(prisma: PrismaClient, id: number, perceptionJson: string) {
  return prisma.submission.updateMany({ where: { id, status: 'PROCESSING' }, data: { perceptionJson } })
}

// Preserve a Gemini File API handle whose upload succeeded but was still PROCESSING at the readiness
// deadline, so the next durable-queue retry polls THAT file (ACTIVE by then) instead of re-uploading.
// Fenced to PROCESSING (the failing run still owns the row here — markFailed comes after). geminiFileAt
// stamps freshness (files expire ~48h; the reader skips a staler handle).
export function saveGeminiFile(prisma: PrismaClient, id: number, uri: string, name: string) {
  return prisma.submission.updateMany({ where: { id, status: 'PROCESSING' }, data: { geminiFileUri: uri, geminiFileName: name, geminiFileAt: new Date() } })
}

// Drop a preserved Gemini file handle (perceive succeeded → the file was used + deleted). Fenced to
// PROCESSING so only the owning run clears it.
export function clearGeminiFile(prisma: PrismaClient, id: number) {
  return prisma.submission.updateMany({ where: { id, status: 'PROCESSING' }, data: { geminiFileUri: null, geminiFileName: null, geminiFileAt: null } })
}

// Fenced to PROCESSING (see markFailed): a late AI write never overwrites a teacher
// override or a faster concurrent run. Clears the mid-grade perception cache — the finalized
// aiResult now holds the full result, so the cache is no longer needed.
export function applyGradeResult(prisma: PrismaClient, id: number, data: GradeResult) {
  return prisma.submission.updateMany({ where: { id, status: 'PROCESSING' }, data: { ...data, gradedAt: new Date(), perceptionJson: null, geminiFileUri: null, geminiFileName: null, geminiFileAt: null } })
}

export interface ShadowResult {
  needsReview: boolean
  aiScore: number
  finalScore: number
  confidence: number
  feedback: string
  // Real usage/cost of this shadow grade (null when the provider didn't report usage).
  inputTokens: number | null
  outputTokens: number | null
  costUsd: number | null
  costMicroUsd: number | null // integer µUSD — the bill-grade cost column (usage aggregates on this)
}

export function applyShadowResult(prisma: PrismaClient, id: number, data: ShadowResult) {
  return prisma.submission.updateMany({ where: { id, status: 'PROCESSING' }, data: { status: 'GRADED', ...data, gradedAt: new Date() } })
}

export function setShadowTakeScore(prisma: PrismaClient, takeId: number, data: { aiScore: number; spokenText: string }) {
  return prisma.shadowTake.update({ where: { id: takeId }, data })
}

// ── student-facing reads/writes (a student only ever touches their own rows) ──

// Anything past DRAFT counts as an attempt used — including FAILED (a genuine
// grading error after submit still consumed the attempt), else a student would
// get a free extra try whenever AI grading errored.
const ACTIVE_STATUSES: SubmissionStatus[] = ['UPLOADED', 'PROCESSING', 'GRADED', 'FLAGGED', 'FAILED']
// A submission is identified per PHASE now: the unique key is
// (assignmentId, phaseId, studentId, attempt) so the phases of one assignment each
// get their own independent attempts/grades.
const byAttempt = (assignmentId: number, phaseId: number, studentId: number, attempt: number) =>
  ({ assignmentId_phaseId_studentId_attempt: { assignmentId, phaseId, studentId, attempt } })
export type MediaKeyField = { videoKey?: string; audioKey?: string; imageKey?: string }

// Attempts already used for this phase (anything past DRAFT) — drives the per-phase
// maxAttempts gate.
export function countActiveAttempts(prisma: PrismaClient, phaseId: number, studentId: number) {
  return prisma.submission.count({ where: { phaseId, studentId, status: { in: ACTIVE_STATUSES } } })
}

// Upsert the draft for an attempt, stamping a media key (re-recording overwrites it).
// offeringId (= the assignment's offering) is denormalized onto the row at create so
// per-offering reads can use the index; it never changes, so update leaves it be.
export function upsertDraftWithMedia(prisma: PrismaClient, assignmentId: number, offeringId: number, phaseId: number, studentId: number, attempt: number, keyField: MediaKeyField) {
  return prisma.submission.upsert({
    where: byAttempt(assignmentId, phaseId, studentId, attempt),
    update: { ...keyField, status: 'DRAFT' },
    create: { assignmentId, offeringId, phaseId, studentId, attempt, ...keyField, status: 'DRAFT' },
  })
}

// Ensure a draft row exists for the attempt (no media yet — used by shadowing).
export function upsertDraft(prisma: PrismaClient, assignmentId: number, offeringId: number, phaseId: number, studentId: number, attempt: number) {
  return prisma.submission.upsert({
    where: byAttempt(assignmentId, phaseId, studentId, attempt),
    update: { status: 'DRAFT' },
    create: { assignmentId, offeringId, phaseId, studentId, attempt, status: 'DRAFT' },
  })
}

export function findOwn(prisma: PrismaClient, id: number, studentId: number) {
  return prisma.submission.findFirst({ where: { id, studentId } })
}

// 学生轮询自己这份提交的评阅进度(排队中/评阅中/已评)。只认本人的行(studentId 钉死),
// 只取折算进度需要的三个字段——每 10 秒一次的轮询读,越轻越好。
export function findOwnGradingProgress(prisma: PrismaClient, id: number, studentId: number) {
  return prisma.submission.findFirst({
    where: { id, studentId },
    select: { status: true, finalScore: true, gradingJob: { select: { status: true } } },
  })
}

export function findOwnAttempt(prisma: PrismaClient, phaseId: number, studentId: number, attempt: number) {
  return prisma.submission.findFirst({ where: { phaseId, studentId, attempt } })
}

export function findOwnAttemptWithTakeCount(prisma: PrismaClient, phaseId: number, studentId: number, attempt: number) {
  return prisma.submission.findFirst({
    where: { phaseId, studentId, attempt },
    include: { _count: { select: { shadowTakes: true } } },
  })
}

export function updateMediaMeta(prisma: PrismaClient, id: number, data: { sizeBytes: number | null; durationSec: number | null; violations?: string | null }) {
  return prisma.submission.update({ where: { id }, data })
}

// Idempotent submit: only the call that moves DRAFT→submitted matches, so
// concurrent/duplicate finishes can't double-grade or reset a finalized row.
// needsReview defaults true (media/text → AI or teacher looks); a 单选投票 passes
// false so a no-score poll vote never clogs the teacher's 待批 queue.
export function flipDraft(prisma: PrismaClient, id: number, status: SubmissionStatus, needsReview = true) {
  return prisma.submission.updateMany({ where: { id, status: 'DRAFT' }, data: { status, needsReview } })
}

// 单选题（设了正确答案）客观判分：DRAFT→GRADED，写 finalScore、无需复核。
// Fenced to DRAFT，与 flipDraft 一样幂等：并发/重复 finish 不会重复判分或覆盖已定稿的行。
export function flipDraftGraded(prisma: PrismaClient, id: number, score: number) {
  return prisma.submission.updateMany({
    where: { id, status: 'DRAFT' },
    data: { status: 'GRADED', finalScore: score, needsReview: false, gradedAt: new Date() },
  })
}

export function upsertShadowTake(prisma: PrismaClient, submissionId: number, order: number, audioKey: string) {
  return prisma.shadowTake.upsert({
    where: { submissionId_order: { submissionId, order } },
    update: { audioKey },
    create: { submissionId, order, audioKey },
  })
}

export function upsertRecitedText(prisma: PrismaClient, assignmentId: number, offeringId: number, phaseId: number, studentId: number, attempt: number, text: string) {
  return prisma.submission.upsert({
    where: byAttempt(assignmentId, phaseId, studentId, attempt),
    update: { recitedText: text, textSubmittedAt: new Date() },
    create: { assignmentId, offeringId, phaseId, studentId, attempt, recitedText: text, textSubmittedAt: new Date(), status: 'DRAFT' },
  })
}

// 成绩档案树:全 scope 内按 (环节, 状态) 聚合提交数与均分——一次 groupBy 供档案页
// 计算每班每环节「已交/已评/均分」。零学生个体数据。
export function phaseStatsForStaff(prisma: PrismaClient, schoolId: number | null | undefined, userId: number, role: Role) {
  return prisma.submission.groupBy({
    by: ['phaseId', 'status'],
    where: { phaseId: { not: null }, assignment: { offering: offeringScopeFor(schoolId, userId, role) } },
    _count: { _all: true },
    _avg: { finalScore: true },
  })
}

// 学生本人成绩档案:跨全部课头取本人提交(与 listForOfferingGradebook 同行形,复用
// analytics 的 latestPhaseSubmissions/collapsePhases 同一算术源)。隐私边界:where studentId。
export function listForStudentArchive(prisma: PrismaClient, studentId: number) {
  return prisma.submission.findMany({
    where: { studentId, status: { not: 'DRAFT' } },
    select: {
      studentId: true,
      assignmentId: true,
      phaseId: true,
      status: true,
      finalScore: true,
      needsReview: true,
      updatedAt: true,
      phase: { select: { graded: true, weight: true, rubricPoints: true, order: true, title: true } },
      assignment: {
        select: {
          id: true,
          title: true,
          mode: true,
          dueAt: true,
          offering: { select: { id: true, year: true, semester: true, course: { select: { name: true } }, class: { select: { name: true } } } },
        },
      },
    },
    orderBy: [{ assignmentId: 'asc' }, { phaseId: 'asc' }, { attempt: 'desc' }],
  })
}

