import { z } from 'zod'

// 内容模型的唯一事实来源(SPEC §4.4):种子导入、API 入参、数据库 JSONB 列共用本文件。
// 改模型先改这里,再改其余(CLAUDE.md 硬约束 4)。

export const paperStatusSchema = z.enum(['draft', 'published', 'archived'])
export const groupKindSchema = z.enum(['cloze', 'reading_fill', 'reading_qa', 'standalone'])
export const itemTypeSchema = z.enum([
  'fill',
  'reorder',
  'short_answer',
  'translate_e2c',
  'translate_c2e_fill',
  'writing',
  'single_choice',
  'multi_choice',
  'true_false',
  'oral_read',
  'speech',
])
export type ItemType = z.infer<typeof itemTypeSchema>

const itemBase = {
  number: z.number().int().positive(),
  score: z.number().positive(),
  explanation: z.string().optional(),
  knowledgeTags: z.array(z.string()).default([]),
  difficulty: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  contextSnippet: z.string().optional(),
  origin: z.enum(['official', 'teacher', 'ai']).optional(),
  status: z.enum(['draft', 'approved']).optional(),
}

export const fillItemSchema = z.object({
  ...itemBase,
  type: z.literal('fill'),
  content: z.object({
    blank: z.number().int().positive(),
    hint: z.string().optional(),
    maxWords: z.number().int().positive(),
    /** 训练模式一级脚手架的干扰变形(AI 生成、教师审核后存入,SPEC §6) */
    distractors: z.array(z.string()).optional(),
  }),
  answer: z.object({
    accepted: z.array(z.string()).min(1),
    acceptedPatterns: z.array(z.string()).optional(),
    caseSensitive: z.boolean().optional(),
  }),
})

export const reorderItemSchema = z.object({
  ...itemBase,
  type: z.literal('reorder'),
  content: z.object({ chunks: z.array(z.string()).min(2) }),
  answer: z.object({ accepted: z.array(z.string()).min(1) }),
})

const subjectiveAnswer = z.object({ reference: z.string(), keyPoints: z.array(z.string()), rubric: z.string() })

export const shortAnswerItemSchema = z.object({
  ...itemBase,
  type: z.literal('short_answer'),
  content: z.object({ question: z.string() }),
  answer: subjectiveAnswer,
})

export const translateE2CItemSchema = z.object({
  ...itemBase,
  type: z.literal('translate_e2c'),
  content: z.object({ source: z.string() }),
  answer: subjectiveAnswer,
})

export const translateC2EFillItemSchema = z.object({
  ...itemBase,
  type: z.literal('translate_c2e_fill'),
  content: z.object({
    zh: z.string(),
    frame: z.string(),
    hint: z.string().optional(),
    maxWords: z.number().int().positive(),
    /** 训练模式一级脚手架的干扰变形(AI 生成、教师审核后存入,SPEC §6) */
    distractors: z.array(z.string()).optional(),
  }),
  answer: z.object({ accepted: z.array(z.string()).min(1), acceptedPatterns: z.array(z.string()).optional() }),
})

export const writingItemSchema = z.object({
  ...itemBase,
  type: z.literal('writing'),
  content: z.object({
    genre: z.string(),
    persona: z.string().optional(),
    prompt: z.string(),
    requirements: z.array(z.string()),
    minWords: z.number().int().positive(),
    maxWords: z.number().int().positive().optional(),
  }),
  answer: z.object({
    sample: z.string(),
    rubric: z.array(z.object({ name: z.string(), maxScore: z.number().positive(), desc: z.string() })),
  }),
})

export const choiceItemSchema = z.object({
  ...itemBase,
  type: z.enum(['single_choice', 'multi_choice', 'true_false']),
  content: z.object({ stem: z.string(), options: z.array(z.object({ key: z.string(), text: z.string() })).min(2) }),
  answer: z.object({ correct: z.array(z.string()).min(1) }),
})

const oralRubricSchema = z.array(z.object({ name: z.string(), maxScore: z.number().positive(), desc: z.string() })).min(1)

/** 口语朗读 / 背诵 / 跟读(Stage 2):固定文本或逐句朗读;背诵模式下原文放 answer.reference 不提前下发。 */
export const oralReadItemSchema = z.object({
  ...itemBase,
  type: z.literal('oral_read'),
  content: z.object({
    prompt: z.string(),
    passage: z.string().optional(),
    sentences: z.array(z.string().min(1)).optional(),
    mode: z.enum(['read_aloud', 'recite', 'shadow']).default('read_aloud'),
    mediaKind: z.enum(['audio', 'video']).default('audio'),
    minDurationSec: z.number().int().positive().default(5),
    maxDurationSec: z.number().int().positive().default(180),
    demoAudioUrl: z.string().optional(),
  }),
  answer: z.object({
    reference: z.string().min(1),
    keyPoints: z.array(z.string()).default([]),
    rubric: oralRubricSchema,
  }),
})

/** 口语表达 / 演讲(Stage 2):开放主题 + 要点 + 分维度评分细则;支持音频或录像提交。 */
export const speechItemSchema = z.object({
  ...itemBase,
  type: z.literal('speech'),
  content: z.object({
    topic: z.string(),
    prompt: z.string(),
    requirements: z.array(z.string()).default([]),
    mediaKind: z.enum(['audio', 'video']).default('audio'),
    prepSeconds: z.number().int().nonnegative().default(0),
    minDurationSec: z.number().int().positive().default(15),
    maxDurationSec: z.number().int().positive().default(180),
  }),
  answer: z.object({
    sample: z.string(),
    keyPoints: z.array(z.string()).default([]),
    rubric: oralRubricSchema,
  }),
})

export const itemSchema = z.discriminatedUnion('type', [
  fillItemSchema,
  reorderItemSchema,
  shortAnswerItemSchema,
  translateE2CItemSchema,
  translateC2EFillItemSchema,
  writingItemSchema,
  choiceItemSchema,
  oralReadItemSchema,
  speechItemSchema,
])
export type Item = z.infer<typeof itemSchema>

export const stimulusSchema = z.object({
  kind: z.enum(['passage', 'letter', 'notes', 'dialogue']),
  title: z.string().optional(),
  body: z.string(),
})

export const groupSchema = z.object({
  order: z.number().int().positive(),
  kind: groupKindSchema,
  stimulus: stimulusSchema.optional(),
  frame: z.string().optional(),
  items: z.array(itemSchema).min(1),
})
export type Group = z.infer<typeof groupSchema>

export const sectionSchema = z.object({
  order: z.number().int().positive(),
  code: z.string(),
  title: z.string(),
  instructions: z.string(),
  itemType: itemTypeSchema,
  scorePerItem: z.number().positive(),
  groups: z.array(groupSchema).min(1),
})
export type Section = z.infer<typeof sectionSchema>

export const paperSchema = z.object({
  schemaVersion: z.number().int().positive().optional(),
  id: z.string().min(1),
  title: z.string().min(1),
  year: z.number().int(),
  region: z.string(),
  source: z.string().optional(),
  totalScore: z.number().positive(),
  durationMinutes: z.number().int().positive(),
  status: paperStatusSchema,
  answerKeyNote: z.string().optional(),
  sections: z.array(sectionSchema).min(1),
})
export type Paper = z.infer<typeof paperSchema>

// ── 学生作答(responses.answer 列) ────────────────────────────────────────────
export const mediaAnswerSchema = z.object({
  type: z.literal('media'),
  mediaId: z.uuid(),
  mediaKind: z.enum(['audio', 'video']),
  mimeType: z.string().min(1).max(100),
  durationSec: z.number().min(0).max(3600),
  sizeBytes: z.number().int().min(1).max(100 * 1024 * 1024),
  /** 可选：预转写或备注文本 */
  transcript: z.string().max(10_000).optional(),
})
export type MediaAnswer = z.infer<typeof mediaAnswerSchema>

export const studentAnswerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), value: z.string() }),
  z.object({ type: z.literal('sequence'), chunkIndexes: z.array(z.number().int().nonnegative()) }),
  z.object({ type: z.literal('choice'), keys: z.array(z.string()) }),
  mediaAnswerSchema,
])
export type StudentAnswer = z.infer<typeof studentAnswerSchema>

// ── 剥离答案(CLAUDE.md 硬约束 1) ──────────────────────────────────────────────
// 所有把试卷内容发往客户端的接口都必须经过本函数:去掉 answer 与 explanation
// (解析只在判分反馈里下发),其余字段原样保留。返回全新对象,不改入参。
export type ClientItem = Omit<Item, 'answer' | 'explanation'>
export type ClientGroup = Omit<Group, 'items'> & { items: ClientItem[] }
export type ClientSection = Omit<Section, 'groups'> & { groups: ClientGroup[] }
export type ClientPaper = Omit<Paper, 'sections'> & { sections: ClientSection[] }

export function stripAnswers(paper: Paper): ClientPaper {
  return {
    ...paper,
    sections: paper.sections.map((s) => ({
      ...s,
      groups: s.groups.map((g) => ({
        ...g,
        items: g.items.map((it) => {
          const rest: Record<string, unknown> = { ...it }
          delete rest.answer
          delete rest.explanation
          if (rest.content && typeof rest.content === 'object' && 'distractors' in rest.content) {
            const content = { ...(rest.content as Record<string, unknown>) }
            delete content.distractors
            rest.content = content
          }
          return rest as unknown as ClientItem
        }),
      })),
    })),
  }
}
