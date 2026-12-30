import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { paperSchema, stripAnswers } from '@/lib/schema/paper'

const SEED_FILES = [
  { label: '2025 湖北真题', file: 'paper-2025-hubei-english.json', sampleAnswer: 'biggest' },
  { label: '2026 湖北真题', file: 'paper-2026-hubei-english.json', sampleAnswer: 'proudly' },
] as const

const seeds = SEED_FILES.map((s) => ({
  ...s,
  raw: JSON.parse(readFileSync(join(__dirname, '..', '..', 'seed', s.file), 'utf-8')),
}))

describe.each(seeds)('paperSchema($label)', ({ raw, sampleAnswer }) => {
  it('种子文件整体通过校验,结构计数为 6 大题 / 8 题组 / 43 小题 / 总分 100', () => {
    const parsed = paperSchema.safeParse(raw)
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    const p = parsed.data
    expect(p.sections).toHaveLength(6)
    expect(p.sections.flatMap((s) => s.groups)).toHaveLength(8)
    const items = p.sections.flatMap((s) => s.groups.flatMap((g) => g.items))
    expect(items).toHaveLength(43)
    expect(items.reduce((sum, it) => sum + it.score, 0)).toBe(100)
    expect(p.totalScore).toBe(100)
    // 题号连续且唯一(1..43)。
    expect([...new Set(items.map((it) => it.number))].sort((a, b) => a - b)).toEqual(Array.from({ length: 43 }, (_, i) => i + 1))
  })

  it('删改任意关键字段能报出准确错误(以 answer.accepted 为例)', () => {
    const broken = structuredClone(raw)
    delete broken.sections[0].groups[0].items[0].answer.accepted
    const parsed = paperSchema.safeParse(broken)
    expect(parsed.success).toBe(false)
    if (parsed.success) return
    const paths = parsed.error.issues.map((i) => i.path.join('.'))
    expect(paths.some((p) => p.includes('answer'))).toBe(true)
  })

  it('占位符与小题对应:每个含 {{n}} 的 frame,其 n 都能在本组小题题号中找到', () => {
    const p = paperSchema.parse(raw)
    for (const s of p.sections) {
      for (const g of s.groups) {
        const numbers = new Set(g.items.map((it) => String(it.number)))
        for (const m of (g.frame ?? '').matchAll(/\{\{(\w+)\}\}/g)) {
          expect(numbers.has(m[1] ?? '')).toBe(true)
        }
      }
    }
  })

  it('stripAnswers(硬约束 1):剥离 answer、explanation 与 content.distractors,不改原对象', () => {
    const p = paperSchema.parse(raw)
    const client = stripAnswers(p)
    const clientItems = client.sections.flatMap((s) => s.groups.flatMap((g) => g.items))
    expect(clientItems).toHaveLength(43)
    for (const it of clientItems) {
      expect('answer' in it).toBe(false)
      expect('explanation' in it).toBe(false)
      expect('distractors' in (it.content as Record<string, unknown>)).toBe(false)
      expect(it.number).toBeGreaterThan(0)
    }
    // 序列化整卷后不出现第 1 题参考答案文本。
    const json = JSON.stringify(client)
    expect(json.includes(sampleAnswer)).toBe(false)
    expect(json.includes('"distractors"')).toBe(false)
    // 原对象未被修改。
    const first = p.sections[0]?.groups[0]?.items[0]
    expect(first && 'answer' in first).toBe(true)
    expect(first?.type === 'fill' && (first.content.distractors?.length ?? 0) === 3).toBe(true)
  })
})

describe('paperSchema(2026 口语与演讲综合示范卷)', () => {
  const oralRaw = JSON.parse(readFileSync(join(__dirname, '..', '..', 'seed', 'paper-2026-oral-speech-demo.json'), 'utf-8'))

  it('通过 schema 校验:3 大题 / 5 小题 / 总分 100(含 single_choice / oral_read / speech)', () => {
    const parsed = paperSchema.safeParse(oralRaw)
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    const p = parsed.data
    expect(p.id).toBe('english-oral-speech-unit-1')
    expect(p.sections).toHaveLength(3)
    const items = p.sections.flatMap((s) => s.groups.flatMap((g) => g.items))
    expect(items).toHaveLength(5)
    expect(items.reduce((sum, it) => sum + it.score, 0)).toBe(100)
    expect(items.map((it) => it.type)).toEqual(['single_choice', 'single_choice', 'oral_read', 'oral_read', 'speech'])
  })

  it('stripAnswers(硬约束 1):背诵题 reference 与演讲题 sample 绝不下发给学生端', () => {
    const p = paperSchema.parse(oralRaw)
    const client = stripAnswers(p)
    const json = JSON.stringify(client)
    // 第 4 题为背诵题(mode=recite),原文只在 answer.reference 里,剥离后客户端绝不可见
    expect(json).not.toContain('never give up our dreams')
    // 第 5 题演讲范文只在 answer.sample 里,剥离后客户端绝不可见
    expect(json).not.toContain('reading English aloud for fifteen minutes')
    // 第 3 题朗读题(mode=read_aloud)的 content.passage 仍保留供学生看文朗读
    expect(json).toContain('choose slow travel')
  })
})
