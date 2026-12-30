import type { AssignmentStats, ItemStat } from './assignment-stats'
import { ITEM_TYPE_LABEL } from '@/lib/teacher/item-preview'

// 课堂讲评报告纯函数(Stage 3):零 LLM、零 DB 依赖,从任务学情直接生成可课堂投屏或复制发微信群的讲评摘要。
// 覆盖:重点讲评小题(Top 5 薄弱题)、薄弱知识点排行、口语班级诊断(平均词匹配率/语速/全班高频漏读词)、需重点关注学生。

export interface FocusItemBrief {
  itemId: string
  number: number
  type: string
  sectionTitle: string
  rate: number
  fullScore: number
  avgScore: number | null
  topWrong: Array<{ answer: string; count: number }>
  topMissedWords: Array<{ word: string; count: number }>
  avgWordAccuracy: number | null
  avgWpm: number | null
}

export interface TagMastery {
  tag: string
  itemCount: number
  avgRate: number
}

export interface OralClassSummary {
  oralItems: number
  avgWordAccuracy: number | null
  avgWpm: number | null
  topMissedWords: Array<{ word: string; count: number }>
}

export interface ClassBriefing {
  meta: {
    title: string
    className: string
    paperTitle: string
    fullScore: number
    submitted: number
    totalStudents: number
    mean: number | null
    median: number | null
    pendingStudents: number
  }
  focusItems: FocusItemBrief[]
  weakTags: TagMastery[]
  oralSummary: OralClassSummary | null
  attention: {
    notSubmitted: string[]
    pendingReview: string[]
    lowScore: Array<{ name: string; score: number; rate: number }>
  }
}

export function buildClassBriefing(
  stats: AssignmentStats,
  meta: { title: string; className: string; paperTitle: string },
): ClassBriefing {
  // 1. 重点讲评题:按正确率/得分率升序取前 5(有有效得分率才参与)
  const focusItems: FocusItemBrief[] = stats.items
    .filter((it): it is ItemStat & { rate: number } => it.rate !== null)
    .sort((a, b) => a.rate - b.rate || a.number - b.number)
    .slice(0, 5)
    .map((it) => ({
      itemId: it.itemId,
      number: it.number,
      type: it.type,
      sectionTitle: it.sectionTitle,
      rate: it.rate,
      fullScore: it.fullScore,
      avgScore: it.avgScore,
      topWrong: it.topWrong,
      topMissedWords: it.topMissedWords,
      avgWordAccuracy: it.avgWordAccuracy,
      avgWpm: it.avgWpm,
    }))

  // 2. 薄弱知识点排行
  const byTag = new Map<string, { sumRate: number; count: number }>()
  for (const it of stats.items) {
    if (it.rate === null) continue
    for (const raw of it.knowledgeTags) {
      const tag = raw.trim()
      if (!tag) continue
      const cur = byTag.get(tag) ?? { sumRate: 0, count: 0 }
      cur.sumRate += it.rate
      cur.count++
      byTag.set(tag, cur)
    }
  }
  const weakTags: TagMastery[] = [...byTag.entries()]
    .map(([tag, v]) => ({ tag, itemCount: v.count, avgRate: Math.round((v.sumRate / v.count) * 1000) / 1000 }))
    .sort((a, b) => a.avgRate - b.avgRate || b.itemCount - a.itemCount || a.tag.localeCompare(b.tag))
    .slice(0, 8)

  // 3. 口语 / 演讲班级汇总
  const oralItems = stats.items.filter((it) => it.type === 'oral_read' || it.type === 'speech')
  let oralSummary: OralClassSummary | null = null
  if (oralItems.length > 0) {
    const accs = oralItems.map((it) => it.avgWordAccuracy).filter((x): x is number => x !== null)
    const wpms = oralItems.map((it) => it.avgWpm).filter((x): x is number => x !== null)
    const missed = new Map<string, number>()
    for (const it of oralItems) {
      for (const m of it.topMissedWords) missed.set(m.word, (missed.get(m.word) ?? 0) + m.count)
    }
    oralSummary = {
      oralItems: oralItems.length,
      avgWordAccuracy: accs.length ? Math.round((accs.reduce((a, b) => a + b, 0) / accs.length) * 1000) / 1000 : null,
      avgWpm: wpms.length ? Math.round(wpms.reduce((a, b) => a + b, 0) / wpms.length) : null,
      topMissedWords: [...missed.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 8)
        .map(([word, count]) => ({ word, count })),
    }
  }

  // 4. 需重点关注学生
  const notSubmitted = stats.students.filter((s) => s.status === 'not_started' || s.status === 'in_progress').map((s) => s.name)
  const pendingReview = stats.students.filter((s) => s.pending).map((s) => s.name)
  const lowScore = stats.students
    .filter((s) => !s.pending && typeof s.totalScore === 'number' && stats.fullScore > 0 && s.totalScore / stats.fullScore < 0.6)
    .map((s) => ({
      name: s.name,
      score: s.totalScore!,
      rate: Math.round((s.totalScore! / stats.fullScore) * 1000) / 1000,
    }))
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))

  return {
    meta: {
      title: meta.title,
      className: meta.className,
      paperTitle: meta.paperTitle,
      fullScore: stats.fullScore,
      submitted: stats.distribution.submitted,
      totalStudents: stats.students.length,
      mean: stats.distribution.mean,
      median: stats.distribution.median,
      pendingStudents: stats.distribution.pendingStudents,
    },
    focusItems,
    weakTags,
    oralSummary,
    attention: { notSubmitted, pendingReview, lowScore },
  }
}

const pctText = (r: number) => `${Math.round(r * 100)}%`

/** 导出课堂讲评 Markdown 稿(便于教师粘贴到微信群、教案或投屏)。 */
export function briefingToMarkdown(b: ClassBriefing): string {
  const lines: string[] = []
  lines.push(`# ${b.meta.title} · 课堂讲评摘要`)
  lines.push('')
  const scoreSummary =
    b.meta.mean !== null
      ? `平均 ${b.meta.mean} 分 / 中位 ${b.meta.median ?? '—'} 分（满分 ${b.meta.fullScore} 分）`
      : `暂无完整成绩（满分 ${b.meta.fullScore} 分）`
  lines.push(`- 班级：${b.meta.className}（已交 ${b.meta.submitted} / ${b.meta.totalStudents} 人）`)
  lines.push(`- 试卷：${b.meta.paperTitle}`)
  lines.push(`- 整体：${scoreSummary}${b.meta.pendingStudents ? `；另有 ${b.meta.pendingStudents} 人含待评小题` : ''}`)

  if (b.focusItems.length > 0) {
    lines.push('')
    lines.push('## 一、重点讲评题（得分率最低前 5 题）')
    for (const it of b.focusItems) {
      const label = ITEM_TYPE_LABEL[it.type] ?? it.type
      const hints: string[] = []
      if (it.topWrong.length > 0) hints.push(`常见错答：${it.topWrong.slice(0, 3).map((w) => `${w.answer}（${w.count}）`).join('、')}`)
      if (it.topMissedWords.length > 0) hints.push(`高频漏读词：${it.topMissedWords.slice(0, 3).map((w) => `${w.word}（${w.count}）`).join('、')}`)
      if (it.avgWordAccuracy !== null) hints.push(`词匹配率 ${pctText(it.avgWordAccuracy)}`)
      lines.push(`- 第 ${it.number} 题（${label}，${it.sectionTitle}）：得分率 ${pctText(it.rate)}${hints.length ? `；${hints.join('；')}` : ''}`)
    }
  }

  if (b.weakTags.length > 0) {
    lines.push('')
    lines.push('## 二、薄弱知识点')
    lines.push(b.weakTags.map((t) => `- ${t.tag}：${pctText(t.avgRate)}（${t.itemCount} 题）`).join('\n'))
  }

  if (b.oralSummary) {
    lines.push('')
    lines.push('## 三、口语 / 演讲班级表现')
    const parts: string[] = []
    if (b.oralSummary.avgWordAccuracy !== null) parts.push(`平均词匹配率 ${pctText(b.oralSummary.avgWordAccuracy)}`)
    if (b.oralSummary.avgWpm !== null) parts.push(`平均语速 ${b.oralSummary.avgWpm} 词 / 分`)
    if (parts.length) lines.push(`- 整体指标：${parts.join('，')}`)
    if (b.oralSummary.topMissedWords.length > 0) {
      lines.push(`- 全班高频漏读词：${b.oralSummary.topMissedWords.map((w) => `${w.word}（${w.count}）`).join('、')}`)
    }
  }

  const hasAttention = b.attention.notSubmitted.length > 0 || b.attention.pendingReview.length > 0 || b.attention.lowScore.length > 0
  if (hasAttention) {
    lines.push('')
    lines.push('## 四、重点关注名单')
    if (b.attention.notSubmitted.length > 0) lines.push(`- 未交卷（${b.attention.notSubmitted.length} 人）：${b.attention.notSubmitted.join('、')}`)
    if (b.attention.pendingReview.length > 0) lines.push(`- 待人工复核（${b.attention.pendingReview.length} 人）：${b.attention.pendingReview.join('、')}`)
    if (b.attention.lowScore.length > 0) {
      lines.push(`- 低于 60%（${b.attention.lowScore.length} 人）：${b.attention.lowScore.map((s) => `${s.name}（${s.score} 分）`).join('、')}`)
    }
  }

  return lines.join('\n')
}
