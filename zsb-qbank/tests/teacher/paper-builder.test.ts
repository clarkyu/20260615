import { describe, it, expect, afterAll } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  PAPER_TEMPLATES,
  buildPaperFromDraft,
  createEmptyItem,
  scaleRubric,
  slugifyPaperId,
} from '@/lib/teacher/paper-builder'
import { paperSchema, stripAnswers } from '@/lib/schema/paper'
import { validateDraft } from '@/lib/import/draft'
import { getDb } from '@/lib/db/client'
import { papers } from '@/lib/db/schema'
import { upsertPaper } from '@/lib/db/import-paper'
import { assemblePaper } from '@/lib/db/queries'

describe('paper-builder 教师可视化新建作业包(Stage 4)', () => {
  it.each(PAPER_TEMPLATES)('内置模板「$name」通过 buildPaperFromDraft、validateDraft 与 paperSchema 校验且满分 100', (tpl) => {
    const draft = tpl.build(2026)
    const built = buildPaperFromDraft(draft)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.paper.totalScore).toBe(100)
    expect(paperSchema.safeParse(built.paper).success).toBe(true)
    expect(validateDraft(built.paper).ok).toBe(true)
  })

  it('硬约束 1:脱稿背诵(oral_recite)原文只存 answer.reference,经 stripAnswers 绝不下发给学生', () => {
    const draft = PAPER_TEMPLATES.find((t) => t.key === 'oral-pack')!.build(2026)
    const built = buildPaperFromDraft(draft)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const client = stripAnswers(built.paper)
    const json = JSON.stringify(client)
    // 第 3 题为脱稿背诵,原文绝不出现在学生端载荷中
    expect(json).not.toContain('Success does not come overnight')
    // 第 1 题为看文朗读,朗读正文仍可见
    expect(json).toContain('wakes up your brain')
  })

  it('支持多选/判断/简答/写作与 scaleRubric 等比缩放(总和精确等于题分)', () => {
    const dims = [
      { name: '内容', weight: 45, desc: '切题' },
      { name: '语言', weight: 35, desc: '准确' },
      { name: '时长', weight: 20, desc: '合理' },
    ]
    for (const total of [1, 5, 12.5, 20, 40, 70]) {
      const r = scaleRubric(dims, total)
      expect(r.every((d) => d.maxScore > 0)).toBe(true)
      expect(r.reduce((s, d) => s + d.maxScore, 0)).toBe(total)
    }

    const multi = {
      ...createEmptyItem('multi_choice', 'mc1'),
      score: 10,
      stem: 'Select all vowel letters.',
      options: [
        { key: 'A', text: 'a' },
        { key: 'B', text: 'b' },
        { key: 'C', text: 'e' },
      ],
      correctKeys: ['A', 'C'],
    }
    const built = buildPaperFromDraft({
      id: slugifyPaperId('Unit 3 Practice', 2026),
      title: 'Unit 3 Practice',
      year: 2026,
      region: '校本',
      durationMinutes: 20,
      status: 'published',
      items: [multi],
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.paper.id).toBe('unit-3-practice-2026')
    expect(built.paper.sections[0]?.groups[0]?.items[0]).toMatchObject({
      type: 'multi_choice',
      answer: { correct: ['A', 'C'] },
      origin: 'teacher',
      status: 'approved',
    })
  })

  it('拦截非法编号、空题目、缺失参考原文或未勾选正确答案', () => {
    const bad = buildPaperFromDraft({
      id: '非法 编号',
      title: '',
      year: 2026,
      region: '校本',
      durationMinutes: 0,
      status: 'draft',
      items: [createEmptyItem('oral_recite', 'r1'), createEmptyItem('single_choice', 's1')],
    })
    expect(bad.ok).toBe(false)
    if (bad.ok) return
    expect(bad.errors.some((e) => e.includes('试卷编号'))).toBe(true)
    expect(bad.errors.some((e) => e.includes('背诵参考原文'))).toBe(true)
    expect(bad.errors.some((e) => e.includes('缺少题干'))).toBe(true)
  })
})

const dbUrl = process.env.DATABASE_URL
const createdPaperIds: string[] = []

describe.skipIf(!dbUrl)('paper-builder 落库与整卷装配(真库)', () => {
  afterAll(async () => {
    if (createdPaperIds.length === 0) return
    const db = getDb()
    for (const id of createdPaperIds) await db.delete(papers).where(eq(papers.id, id))
  })

  it('新建口语演讲包经 upsertPaper 写入后可由 assemblePaper 完整装回', async () => {
    const pid = `test-stage4-pack-${Date.now()}`
    const draft = { ...PAPER_TEMPLATES[1]!.build(2026), id: pid, status: 'published' as const }
    const built = buildPaperFromDraft(draft)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    createdPaperIds.push(pid)

    const db = getDb()
    const saved = await upsertPaper(db, built.paper)
    expect(saved).toMatchObject({ paperId: pid, items: 3, scoreSum: 100 })
    const assembled = await assemblePaper(db, pid)
    expect(assembled?.title).toBe(draft.title)
    expect(assembled?.sections.flatMap((s) => s.groups.flatMap((g) => g.items))).toHaveLength(3)
  })
})
