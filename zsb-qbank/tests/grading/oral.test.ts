import { describe, it, expect } from 'vitest'
import { alignOralWords, applyOralDurationFloor, formatDuration, summarizeMediaAnswer, wordAccuracy, wordsPerMinute } from '@/lib/grading/oral'
import type { AiGradeResult, WritingRubricDim } from '@/lib/grading/ai-postprocess'

describe('wordAccuracy (LCS 词匹配率)', () => {
  it('完全一致(忽略大小写与标点)得 1.0,无遗漏与多读词', () => {
    const stats = wordAccuracy(
      'No matter how old we are, we should never give up our dreams!',
      'no matter how old we are we should never give up our dreams',
    )
    expect(stats.accuracy).toBe(1)
    expect(stats.matchedWords).toBe(13)
    expect(stats.refWords).toBe(13)
    expect(stats.spokenWords).toBe(13)
    expect(stats.missingWords).toEqual([])
    expect(stats.extraWords).toEqual([])
  })

  it('中间漏词与插词时保持后续对齐,准确列出 missingWords / extraWords', () => {
    const stats = wordAccuracy(
      'More young travelers today choose slow travel in one city.',
      'More young today choose very slow travel in one city',
    )
    expect(stats.refWords).toBe(10)
    expect(stats.matchedWords).toBe(9)
    expect(stats.accuracy).toBe(0.9)
    expect(stats.missingWords).toEqual(['travelers'])
    expect(stats.extraWords).toEqual(['very'])
  })

  it('空参考文本或空转写返回 0', () => {
    expect(wordAccuracy('hello world', '').accuracy).toBe(0)
    expect(wordAccuracy('hello world', '').missingWords).toEqual(['hello', 'world'])
    expect(wordAccuracy('', 'hello').accuracy).toBe(0)
  })
})

describe('wordsPerMinute (语速)', () => {
  it('正常计算词/分,非法时长或空文本返回 0', () => {
    expect(wordsPerMinute('one two three four five six', 3)).toBe(120)
    expect(wordsPerMinute('hello world', 0)).toBe(0)
    expect(wordsPerMinute('hello world', -5)).toBe(0)
    expect(wordsPerMinute('   ', 15)).toBe(0)
  })
})

describe('applyOralDurationFloor (时长硬性封顶)', () => {
  const rubric: WritingRubricDim[] = [
    { name: '内容切题', maxScore: 14 },
    { name: '语言表达', maxScore: 12 },
    { name: '语音流利', maxScore: 8 },
    { name: '结构与时长', maxScore: 6 },
  ]
  const baseResult: AiGradeResult = {
    score: 38,
    keyPointsHit: ['明确点出习惯'],
    issues: [],
    feedback: '表达流畅。',
    confidence: 0.9,
  }

  it('实测时长达到最低要求一半及以上不封顶', () => {
    const out = applyOralDurationFloor(baseResult, 15, 30, 40, rubric)
    expect(out.score).toBe(38)
    expect(out.issues).toEqual([])
  })

  it('实测时长不足最低要求一半时按时长维度满分封顶(不双扣)', () => {
    // fullScore=40, 匹配到「语音流利」(maxScore=8) → cap = 32
    const out = applyOralDurationFloor(baseResult, 10, 30, 40, rubric)
    expect(out.score).toBe(32)
    expect(out.issues.some((i) => i.includes('时长明显不足'))).toBe(true)

    // AI 已经只给了 25 分(低于 cap=32),不应再次扣分
    const alreadyLow = applyOralDurationFloor({ ...baseResult, score: 25 }, 10, 30, 40, rubric)
    expect(alreadyLow.score).toBe(25)
  })
})

describe('formatDuration / summarizeMediaAnswer', () => {
  it('格式化 mm:ss 与媒体摘要文案', () => {
    expect(formatDuration(0)).toBe('00:00')
    expect(formatDuration(9)).toBe('00:09')
    expect(formatDuration(75.4)).toBe('01:15')
    expect(summarizeMediaAnswer({ mediaKind: 'audio', durationSec: 23 })).toBe('音频 · 00:23')
    expect(summarizeMediaAnswer({ mediaKind: 'video', durationSec: 65 })).toBe('视频 · 01:05')
    expect(summarizeMediaAnswer({ mediaKind: 'audio', durationSec: 0 })).toBe('音频已提交')
  })
})

describe('alignOralWords (逐词差异高亮对齐)', () => {
  it('完全一致时全部为 hit 并保留参考文本原始大小写', () => {
    const tokens = alignOralWords("I'd love Slow Travel!", "i'd love slow travel")
    expect(tokens).toEqual([
      { word: "I'd", status: 'hit' },
      { word: 'love', status: 'hit' },
      { word: 'Slow', status: 'hit' },
      { word: 'Travel', status: 'hit' },
    ])
  })

  it('准确标注漏读(miss)与多读/误读(extra)', () => {
    const tokens = alignOralWords('More young travelers choose slow travel.', 'More young choose very slow travel')
    expect(tokens).toEqual([
      { word: 'More', status: 'hit' },
      { word: 'young', status: 'hit' },
      { word: 'travelers', status: 'miss' },
      { word: 'choose', status: 'hit' },
      { word: 'very', status: 'extra' },
      { word: 'slow', status: 'hit' },
      { word: 'travel', status: 'hit' },
    ])
  })

  it('空参考文本或空转写安全返回全 extra / 全 miss / 空数组', () => {
    expect(alignOralWords('', '')).toEqual([])
    expect(alignOralWords('Hello world', '')).toEqual([
      { word: 'Hello', status: 'miss' },
      { word: 'world', status: 'miss' },
    ])
    expect(alignOralWords('', 'extra word')).toEqual([
      { word: 'extra', status: 'extra' },
      { word: 'word', status: 'extra' },
    ])
  })
})
