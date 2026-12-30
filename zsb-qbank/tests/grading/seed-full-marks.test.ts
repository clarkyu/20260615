import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { paperSchema, type Item, type StudentAnswer } from '@/lib/schema/paper'
import { gradeObjective, isObjectiveType } from '@/lib/grading/objective'
import { normalizeText, wordSequence } from '@/lib/grading/normalize'

// 硬约束 2 / SPEC §5.5:种子试卷的每个客观题都要有「参考答案得满分」的用例,
// 防止答案键与判分规则脱节。fill/translate_c2e_fill 逐个 accepted 全验;
// reorder 通过穷举词块排列找出能拼出参考句的下标序列(词块 ≤5,穷举安全)。
// 同时校验训练模式一级脚手架(distractors)覆盖 26 道填空/汉译英且永不与 accepted 撞车。

const SEED_FILES = [
  { label: '2025 湖北真题', file: 'paper-2025-hubei-english.json' },
  { label: '2026 湖北真题', file: 'paper-2026-hubei-english.json' },
] as const

const seeds = SEED_FILES.map(({ label, file }) => {
  const paper = paperSchema.parse(JSON.parse(readFileSync(join(__dirname, '..', '..', 'seed', file), 'utf-8')))
  const items = paper.sections.flatMap((s) => s.groups.flatMap((g) => g.items))
  const objective = items.filter((it) => isObjectiveType(it.type))
  const scaffoldable = items.filter((it): it is Extract<Item, { type: 'fill' | 'translate_c2e_fill' }> => it.type === 'fill' || it.type === 'translate_c2e_fill')
  return { label, paper, objective, scaffoldable }
})

function* permutations(n: number): Generator<number[]> {
  const arr = Array.from({ length: n }, (_, i) => i)
  function* helper(k: number): Generator<number[]> {
    if (k === n) {
      yield [...arr]
      return
    }
    for (let i = k; i < n; i++) {
      ;[arr[k], arr[i]] = [arr[i]!, arr[k]!]
      yield* helper(k + 1)
      ;[arr[k], arr[i]] = [arr[i]!, arr[k]!]
    }
  }
  yield* helper(0)
}

function referenceAnswers(it: Item): StudentAnswer[] {
  if (it.type === 'fill' || it.type === 'translate_c2e_fill') {
    return it.answer.accepted.map((a) => ({ type: 'text', value: a }))
  }
  if (it.type === 'reorder') {
    const out: StudentAnswer[] = []
    for (const acc of it.answer.accepted) {
      const want = wordSequence(acc)
      for (const perm of permutations(it.content.chunks.length)) {
        const got = wordSequence(perm.map((i) => it.content.chunks[i]).join(' '))
        if (got.length === want.length && got.every((w, i) => w === want[i])) {
          out.push({ type: 'sequence', chunkIndexes: perm })
          break
        }
      }
    }
    return out
  }
  if (it.type === 'single_choice' || it.type === 'multi_choice' || it.type === 'true_false') {
    return [{ type: 'choice', keys: it.answer.correct }]
  }
  return []
}

describe.each(seeds)('种子试卷客观题($label):参考答案必得满分', ({ objective, scaffoldable }) => {
  it('客观题共 32 个(10 短文填空 + 6 连词成句 + 10 阅读填词 + 6 汉译英)', () => {
    expect(objective).toHaveLength(32)
  })

  it('每道客观题参考答案均得满分', () => {
    for (const it of objective) {
      const refs = referenceAnswers(it)
      expect(refs.length, `第 ${it.number} 题必须有可拼出的参考答案`).toBeGreaterThan(0)
      for (const ref of refs) {
        const r = gradeObjective(it, ref)
        expect(r.verdict, `第 ${it.number} 题参考答案 ${JSON.stringify(ref)} 判分应为 correct`).toBe('correct')
        expect(r.score, `第 ${it.number} 题得分应等于满分`).toBe(it.score)
      }
    }
  })

  it('26 道填空 / 汉译英均具备 3 个去重且不与参考答案撞车的干扰项(一级脚手架)', () => {
    expect(scaffoldable).toHaveLength(26)
    for (const it of scaffoldable) {
      const ds = it.content.distractors ?? []
      expect(ds.length, `第 ${it.number} 题应有 3 个干扰项`).toBe(3)
      const normAccepted = new Set(it.answer.accepted.map((a) => normalizeText(a)))
      const normDs = ds.map((d) => normalizeText(d))
      expect(new Set(normDs).size, `第 ${it.number} 题干扰项不能重复`).toBe(3)
      for (const d of ds) {
        expect(normAccepted.has(normalizeText(d)), `第 ${it.number} 题干扰项 ${JSON.stringify(d)} 与参考答案撞车`).toBe(false)
        // 每个干扰项作为学生答案提交给判分器都不应判对
        const r = gradeObjective(it, { type: 'text', value: d })
        expect(r.verdict, `第 ${it.number} 题干扰项 ${JSON.stringify(d)} 不得判为 correct`).not.toBe('correct')
      }
    }
  })
})
