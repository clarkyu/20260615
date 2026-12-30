'use client'

import { useEffect, useRef, useState } from 'react'
import { FeedbackCard } from '@/components/play/FeedbackCard'
import { oralReadContent, speechContent, type PlayItem } from '@/lib/play/types'
import { formatDuration } from '@/lib/grading/oral'
import { useAttemptStore } from '@/lib/sync/attempt-store'

// 口语朗读 / 背诵 / 演讲题渲染器(Stage 2):
//   · 单列、≥ 44px 触控区、零外部重型库(严守 200 KB 首屏 JS 预算)
//   · 优先使用浏览器 MediaRecorder(自动协商 WebM / MP4 兼容 iOS Safari 与微信);
//     若受限 WebView 不支持 MediaRecorder,自动降级为原生拍照/录音文件选择器
//   · 上传至 POST /api/media/upload 校验魔数落库后,通过 setAnswer 写入 Dexie + 同步队列
//   · 严格遵守硬约束 8(全角标点、中英文与数字间加空格)

const AUDIO_MIMES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus']
const VIDEO_MIMES = ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']

function pickMime(kind: 'audio' | 'video'): string | undefined {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return undefined
  const candidates = kind === 'video' ? VIDEO_MIMES : AUDIO_MIMES
  return candidates.find((m) => MediaRecorder.isTypeSupported(m))
}

const ORAL_MODE_TITLE: Record<string, string> = {
  read_aloud: '口语朗读',
  recite: '脱稿背诵',
  shadow: '跟读模仿',
}

export function OralItem({ item }: { item: PlayItem }) {
  const { attemptId, answers, graded, setAnswer, touchItem } = useAttemptStore()
  const isSpeech = item.type === 'speech'
  const oral = isSpeech ? null : oralReadContent(item.content)
  const sp = isSpeech ? speechContent(item.content) : null
  const mediaKind = isSpeech ? sp!.mediaKind : oral!.mediaKind
  const minDurationSec = isSpeech ? sp!.minDurationSec : oral!.minDurationSec
  const maxDurationSec = isSpeech ? sp!.maxDurationSec : oral!.maxDurationSec
  const prepSeconds = isSpeech ? sp!.prepSeconds : 0

  const saved = answers[item.id]
  const mediaAns = saved?.type === 'media' ? saved : null
  const g = graded[item.id]

  const [recording, setRecording] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [prepLeft, setPrepLeft] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [localUrl, setLocalUrl] = useState<string | null>(null)

  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const chunksRef = useRef<Blob[]>([])
  const startedAtRef = useRef(0)
  const videoPreviewRef = useRef<HTMLVideoElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)

  const stopTracks = () => {
    streamRef.current?.getTracks().forEach((tr) => tr.stop())
    streamRef.current = null
    if (videoPreviewRef.current) videoPreviewRef.current.srcObject = null
  }

  useEffect(() => {
    return () => {
      if (recorderRef.current && recorderRef.current.state !== 'inactive') {
        try {
          recorderRef.current.stop()
        } catch {
          // 忽略卸载期停止异常
        }
      }
      stopTracks()
    }
  }, [])

  useEffect(() => {
    return () => {
      if (localUrl) URL.revokeObjectURL(localUrl)
    }
  }, [localUrl])

  useEffect(() => {
    if (!recording) return
    const id = setInterval(() => {
      const sec = Math.floor((Date.now() - startedAtRef.current) / 1000)
      setElapsed(sec)
      if (sec >= maxDurationSec && recorderRef.current?.state === 'recording') {
        recorderRef.current.stop()
      }
    }, 300)
    return () => clearInterval(id)
  }, [recording, maxDurationSec])

  useEffect(() => {
    if (prepLeft <= 0) return
    const id = setTimeout(() => setPrepLeft((s) => Math.max(0, s - 1)), 1000)
    return () => clearTimeout(id)
  }, [prepLeft])

  const uploadBlob = async (blob: Blob, durationSec: number, filename: string) => {
    if (!attemptId) {
      setError('当前作答还未初始化，请刷新页面后再试')
      return
    }
    setUploading(true)
    setError(null)
    try {
      const form = new FormData()
      form.append('file', blob, filename)
      form.append('attemptId', attemptId)
      form.append('itemId', item.id)
      form.append('kind', mediaKind)
      form.append('durationSec', String(Math.max(1, Math.round(durationSec))))
      const res = await fetch('/api/media/upload', { method: 'POST', body: form })
      const j = (await res.json().catch(() => null)) as {
        mediaId?: string
        mediaKind?: 'audio' | 'video'
        mimeType?: string
        durationSec?: number
        sizeBytes?: number
        error?: { message?: string }
      } | null
      if (!res.ok || !j?.mediaId || !j.mediaKind || !j.mimeType || typeof j.sizeBytes !== 'number') {
        setError(j?.error?.message ?? '上传失败，请检查网络后重试')
        return
      }
      touchItem(item.id)
      await setAnswer(item.id, {
        type: 'media',
        mediaId: j.mediaId,
        mediaKind: j.mediaKind,
        mimeType: j.mimeType,
        durationSec: j.durationSec ?? durationSec,
        sizeBytes: j.sizeBytes,
      })
    } catch {
      setError('网络不太好，上传失败，请重试')
    } finally {
      setUploading(false)
    }
  }

  const startRecording = async () => {
    setError(null)
    touchItem(item.id)
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      setError('当前浏览器不支持直接录制，请点下方按钮从手机录制或选择文件上传')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia(
        mediaKind === 'video' ? { audio: true, video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } } } : { audio: true },
      )
      streamRef.current = stream
      if (mediaKind === 'video' && videoPreviewRef.current) {
        videoPreviewRef.current.srcObject = stream
        await videoPreviewRef.current.play().catch(() => undefined)
      }
      const mimeType = pickMime(mediaKind)
      const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
      chunksRef.current = []
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunksRef.current.push(ev.data)
      }
      rec.onstop = () => {
        const dur = Math.max(1, Math.round((Date.now() - startedAtRef.current) / 1000))
        const finalMime = rec.mimeType || mimeType || (mediaKind === 'video' ? 'video/webm' : 'audio/webm')
        const blob = new Blob(chunksRef.current, { type: finalMime })
        stopTracks()
        setRecording(false)
        if (blob.size === 0) {
          setError('没有录到声音或画面，请检查麦克风权限后重录')
          return
        }
        if (localUrl) URL.revokeObjectURL(localUrl)
        setLocalUrl(URL.createObjectURL(blob))
        const ext = finalMime.includes('mp4') ? (mediaKind === 'video' ? 'mp4' : 'm4a') : 'webm'
        void uploadBlob(blob, dur, `oral-${item.number}.${ext}`)
      }
      recorderRef.current = rec
      startedAtRef.current = Date.now()
      setElapsed(0)
      setRecording(true)
      rec.start(1000)
    } catch {
      stopTracks()
      setRecording(false)
      setError('无法打开麦克风或摄像头，请允许权限，或改用下方文件上传')
    }
  }

  const stopRecording = () => {
    if (recorderRef.current && recorderRef.current.state === 'recording') {
      recorderRef.current.stop()
    }
  }

  const onFilePicked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setError(null)
    if (localUrl) URL.revokeObjectURL(localUrl)
    const objUrl = URL.createObjectURL(file)
    setLocalUrl(objUrl)
    const probe = document.createElement(mediaKind)
    probe.preload = 'metadata'
    probe.src = objUrl
    let uploaded = false
    const go = (dur: number) => {
      if (uploaded) return
      uploaded = true
      void uploadBlob(file, Number.isFinite(dur) && dur > 0 ? dur : minDurationSec, file.name || `oral-${item.number}`)
    }
    probe.onloadedmetadata = () => go(probe.duration)
    probe.onerror = () => go(minDurationSec)
    setTimeout(() => go(minDurationSec), 2500)
  }

  const playbackSrc = mediaAns ? `/api/media/${mediaAns.mediaId}` : localUrl
  const titleLabel = isSpeech ? `演讲：${sp!.topic || '主题表达'}` : ORAL_MODE_TITLE[oral!.mode]

  return (
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3 pb-10">
      <div className="rounded-2xl border border-neutral-200 p-3 dark:border-neutral-800">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-semibold">
            {item.number}. {titleLabel}
          </p>
          <span className="rounded-full bg-neutral-100 px-2.5 py-0.5 text-xs text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
            {mediaKind === 'video' ? '视频提交' : '录音提交'} · 建议 {minDurationSec}–{maxDurationSec} 秒
          </span>
        </div>
        <p className="mt-2 whitespace-pre-wrap text-[16px] leading-relaxed">{isSpeech ? sp!.prompt : oral!.prompt}</p>

        {oral?.passage ? (
          <div className="mt-3 rounded-xl bg-neutral-50 p-3 text-[16px] leading-relaxed dark:bg-neutral-900">
            <p className="whitespace-pre-wrap">{oral.passage}</p>
          </div>
        ) : null}

        {oral && oral.sentences.length > 0 ? (
          <ol className="mt-3 space-y-1.5 rounded-xl bg-neutral-50 p-3 text-[16px] leading-relaxed dark:bg-neutral-900">
            {oral.sentences.map((s, idx) => (
              <li key={idx}>
                <span className="mr-1.5 font-mono text-xs text-neutral-400">{idx + 1}.</span>
                {s}
              </li>
            ))}
          </ol>
        ) : null}

        {oral?.mode === 'recite' ? (
          <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">背诵模式不显示原文，请脱稿清晰朗读或背诵。</p>
        ) : null}

        {oral?.demoAudioUrl ? (
          <div className="mt-3">
            <p className="mb-1 text-xs text-neutral-500">示范音频：</p>
            <audio src={oral.demoAudioUrl} controls className="w-full" />
          </div>
        ) : null}

        {sp && sp.requirements.length > 0 ? (
          <ul className="mt-2.5 space-y-1">
            {sp.requirements.map((r, i) => (
              <li key={i}>
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="checkbox" className="h-4 w-4 shrink-0" aria-label="自查要点" />
                  <span>{r}</span>
                </label>
              </li>
            ))}
          </ul>
        ) : null}

        {prepSeconds > 0 && !recording ? (
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => setPrepLeft(prepLeft > 0 ? 0 : prepSeconds)}
              className="min-h-11 rounded-xl border border-neutral-300 px-3 text-sm dark:border-neutral-700"
            >
              {prepLeft > 0 ? `准备倒计时：${prepLeft} 秒（点此取消）` : `开始 ${prepSeconds} 秒准备计时`}
            </button>
          </div>
        ) : null}
      </div>

      <div className="rounded-2xl border border-neutral-200 p-3 dark:border-neutral-800">
        {mediaKind === 'video' ? (
          <video
            ref={videoPreviewRef}
            muted
            playsInline
            className={`mb-3 aspect-video w-full rounded-xl bg-black object-cover ${recording ? 'block' : 'hidden'}`}
          />
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {!recording ? (
            <button
              type="button"
              disabled={uploading}
              onClick={() => void startRecording()}
              className="min-h-11 flex-1 rounded-xl bg-blue-600 px-4 font-medium text-white disabled:opacity-60"
            >
              {uploading ? '上传中…' : mediaAns ? (mediaKind === 'video' ? '重新录像' : '重新录音') : mediaKind === 'video' ? '开始录像' : '开始录音'}
            </button>
          ) : (
            <button
              type="button"
              onClick={stopRecording}
              className="min-h-11 flex-1 rounded-xl bg-red-600 px-4 font-medium text-white"
            >
              停止录制（{formatDuration(elapsed)}）
            </button>
          )}
          <button
            type="button"
            disabled={recording || uploading}
            onClick={() => fileInputRef.current?.click()}
            className="min-h-11 rounded-xl border border-neutral-300 px-3 text-sm disabled:opacity-60 dark:border-neutral-700"
          >
            {mediaKind === 'video' ? '选择或拍摄视频' : '选择音频文件'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept={mediaKind === 'video' ? 'video/*' : 'audio/*'}
            capture={mediaKind === 'video' ? 'user' : undefined}
            onChange={onFilePicked}
            className="hidden"
          />
        </div>

        {error ? <p className="mt-2 text-sm text-red-600">{error}</p> : null}

        {mediaAns ? (
          <div className="mt-3 space-y-2 rounded-xl bg-emerald-50/60 p-3 dark:bg-emerald-950/30">
            <p className="text-xs font-medium text-emerald-700 dark:text-emerald-300">
              已上传{mediaKind === 'video' ? '视频' : '录音'} · 时长 {formatDuration(mediaAns.durationSec)}
            </p>
            {playbackSrc ? (
              mediaKind === 'video' ? (
                <video src={playbackSrc} controls playsInline className="aspect-video w-full rounded-lg bg-black object-contain" />
              ) : (
                <audio src={playbackSrc} controls className="w-full" />
              )
            ) : null}
          </div>
        ) : null}
      </div>

      {g ? <FeedbackCard {...g} oralRead={!isSpeech} /> : null}
    </div>
  )
}
