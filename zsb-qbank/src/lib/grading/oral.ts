import type { MediaAnswer } from '@/lib/schema/paper'
import { clampScore, type AiGradeResult, type WritingRubricDim } from './ai-postprocess'
import { wordSequence } from './normalize'

// 口语 / 演讲纯函数(硬约束 2):词匹配率(LCS)、语速(WPM)、时长封顶、时长展示格式化。
// 零 DB / 网络依赖,可表驱动单测。

export interface WordAccuracyStats {
  /** 0..1 之间(保留 3 位小数),matchedWords / refWords */
  accuracy: number
  matchedWords: number
  refWords: number
  spokenWords: number
  /** 参考文本中未读出的词(最多列 12 个,给评分提示词和教师参考) */
  missingWords: string[]
  /** 学生多读或误读出的词(最多列 12 个) */
  extraWords: string[]
}

/**
 * 基于最长公共子序列(LCS)计算朗读/背诵转写与参考原文的词级匹配率。
 * 对漏词/插入词稳健,不会因中间少读一词导致后续全部错位。
 */
export function wordAccuracy(reference: string, transcript: string): WordAccuracyStats {
  const ref = wordSequence(reference)
  const got = wordSequence(transcript)
  if (ref.length === 0 || got.length === 0) {
    return {
      accuracy: 0,
      matchedWords: 0,
      refWords: ref.length,
      spokenWords: got.length,
      missingWords: ref.slice(0, 12),
      extraWords: got.slice(0, 12),
    }
  }
  // 限制最大比对长度,防极端长文本占用内存(口语朗读/背诵通常 ≤ 300 词)
  const a = ref.slice(0, 400)
  const b = got.slice(0, 400)
  const m = a.length
  const n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = 1; i <= m; i++) {
    const row = dp[i]!
    const prev = dp[i - 1]!
    const ai = a[i - 1]
    for (let j = 1; j <= n; j++) {
      row[j] = ai === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, row[j - 1]!)
    }
  }

  // 回溯拿到未命中的参考词与多读词
  const missing: string[] = []
  const extra: string[] = []
  let i = m
  let j = n
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1]) {
      i--
      j--
    } else if (i > 0 && (j === 0 || dp[i - 1]![j]! >= dp[i]![j - 1]!)) {
      missing.push(a[i - 1]!)
      i--
    } else {
      extra.push(b[j - 1]!)
      j--
    }
  }
  missing.reverse()
  extra.reverse()

  const matched = dp[m]![n]!
  return {
    accuracy: Math.round((matched / m) * 1000) / 1000,
    matchedWords: matched,
    refWords: m,
    spokenWords: n,
    missingWords: missing.slice(0, 12),
    extraWords: extra.slice(0, 12),
  }
}

/** 语速(词/分钟);时长 ≤ 0 或无词返回 0。 */
export function wordsPerMinute(transcript: string, durationSec: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0
  const words = wordSequence(transcript).length
  if (words === 0) return 0
  return Math.round((words / durationSec) * 60)
}

/**
 * 口语时长硬性封顶(与 applyWritingWordFloor 同风格):
 * 实测时长不足最低要求的一半时,「时长/流利/状态」维度不得分(无该维度按满分 15%、至少 0.5 分),
 * 以封顶方式处理,避免模型已扣分时重复扣分。
 */
export function applyOralDurationFloor(
  result: AiGradeResult,
  durationSec: number,
  minDurationSec: number,
  fullScore: number,
  rubric: WritingRubricDim[],
): AiGradeResult {
  if (!Number.isFinite(durationSec) || durationSec <= 0 || minDurationSec <= 0) return result
  if (durationSec >= minDurationSec * 0.5) return result
  const dim = rubric.find((d) => /时长|流利|状态/.test(d.name))
  const penalty = dim ? dim.maxScore : Math.max(0.5, Math.round(fullScore * 0.15 * 2) / 2)
  const cap = clampScore(fullScore - penalty, fullScore)
  const actual = Math.max(1, Math.round(durationSec))
  const issue = `时长明显不足：实际 ${actual} 秒，建议不少于 ${minDurationSec} 秒`
  const issues = result.issues.some((x) => /时长/.test(x)) ? result.issues : [...result.issues, issue]
  return { ...result, score: Math.min(result.score, cap), issues }
}

export function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '00:00'
  const total = Math.round(sec)
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}

export function summarizeMediaAnswer(answer: Pick<MediaAnswer, 'mediaKind' | 'durationSec'>): string {
  const kindLabel = answer.mediaKind === 'video' ? '视频' : '音频'
  return answer.durationSec > 0 ? `${kindLabel} · ${formatDuration(answer.durationSec)}` : `${kindLabel}已提交`
}

export interface OralDiffToken {
  word: string
  status: 'hit' | 'miss' | 'extra'
}

interface KeyedWord {
  display: string
  key: string
}

function keyedWords(text: string): KeyedWord[] {
  const cleaned = text
    .normalize('NFKC')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
  const out: KeyedWord[] = []
  for (const m of cleaned.matchAll(/[A-Za-z0-9']+/g)) {
    const raw = m[0]
    if (!raw || /^'+$/.test(raw)) continue
    out.push({ display: raw, key: raw.toLowerCase() })
    if (out.length >= 400) break
  }
  return out
}

/**
 * 逐词 LCS 对齐(Stage 3):把朗读/背诵转写与参考原文对齐为 hit(正确) / miss(漏读) / extra(多读/误读),
 * 保留参考文本原始大小写便于阅读;与 wordAccuracy 共享同一套词法切分。
 */
export function alignOralWords(reference: string, transcript: string): OralDiffToken[] {
  const a = keyedWords(reference)
  const b = keyedWords(transcript)
  if (a.length === 0 && b.length === 0) return []
  if (a.length === 0) return b.map((w) => ({ word: w.display, status: 'extra' }))
  if (b.length === 0) return a.map((w) => ({ word: w.display, status: 'miss' }))

  const m = a.length
  const n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = 1; i <= m; i++) {
    const row = dp[i]!
    const prev = dp[i - 1]!
    const ai = a[i - 1]!.key
    for (let j = 1; j <= n; j++) {
      row[j] = ai === b[j - 1]!.key ? prev[j - 1]! + 1 : Math.max(prev[j]!, row[j - 1]!)
    }
  }

  const tokens: OralDiffToken[] = []
  let i = m
  let j = n
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1]!.key === b[j - 1]!.key) {
      tokens.push({ word: a[i - 1]!.display, status: 'hit' })
      i--
      j--
    } else if (i > 0 && (j === 0 || dp[i - 1]![j]! >= dp[i]![j - 1]!)) {
      tokens.push({ word: a[i - 1]!.display, status: 'miss' })
      i--
    } else {
      tokens.push({ word: b[j - 1]!.display, status: 'extra' })
      j--
    }
  }
  tokens.reverse()
  return tokens
}
