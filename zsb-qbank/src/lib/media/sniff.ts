// 音视频魔数嗅探与大小限制(Stage 2):纯函数,不碰磁盘与网络。
// 借鉴 Hi-Homework #456 的经验:微信 / 移动端录音偶发空壳、截断或错 MIME,
// 在上传入口用魔数拦截,避免损坏媒体进入存储与 AI 队列。

export type MediaKind = 'audio' | 'video'

export const MAX_MEDIA_BYTES: Record<MediaKind, number> = {
  audio: 15 * 1024 * 1024, // 15 MB (~10+ 分钟语音足够覆盖任何朗读 / 演讲)
  video: 40 * 1024 * 1024, // 40 MB (~5 分钟手机压制视频)
}

export interface SniffedMedia {
  container: 'webm' | 'mp4' | 'ogg' | 'wav' | 'mp3' | 'flac'
  mimeType: string
  ext: string
}

const ASCII = (bytes: Uint8Array, start: number, len: number): string => {
  if (bytes.length < start + len) return ''
  let s = ''
  for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[start + i]!)
  return s
}

/** 根据文件头部魔数识别音视频容器;不识别返回 null。 */
export function sniffMediaBytes(bytes: Uint8Array, kind: MediaKind): SniffedMedia | null {
  if (bytes.length < 12) return null

  // WebM / Matroska: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return {
      container: 'webm',
      mimeType: kind === 'video' ? 'video/webm' : 'audio/webm',
      ext: 'webm',
    }
  }

  // ISO BMFF (MP4 / M4A / MOV / 3GP): offset 4 = "ftyp"
  if (ASCII(bytes, 4, 4) === 'ftyp') {
    const brand = ASCII(bytes, 8, 4).toLowerCase()
    const audioOnlyBrand = brand === 'm4a ' || brand === 'm4b '
    if (kind === 'audio' || audioOnlyBrand) {
      return { container: 'mp4', mimeType: 'audio/mp4', ext: 'm4a' }
    }
    return { container: 'mp4', mimeType: 'video/mp4', ext: 'mp4' }
  }

  // Ogg (Opus / Vorbis): "OggS"
  if (ASCII(bytes, 0, 4) === 'OggS') {
    return {
      container: 'ogg',
      mimeType: kind === 'video' ? 'video/ogg' : 'audio/ogg',
      ext: 'ogg',
    }
  }

  // WAV: "RIFF" ... "WAVE"
  if (ASCII(bytes, 0, 4) === 'RIFF' && ASCII(bytes, 8, 4) === 'WAVE') {
    return { container: 'wav', mimeType: 'audio/wav', ext: 'wav' }
  }

  // FLAC: "fLaC"
  if (ASCII(bytes, 0, 4) === 'fLaC') {
    return { container: 'flac', mimeType: 'audio/flac', ext: 'flac' }
  }

  // MP3: ID3 tag or MPEG frame sync (0xFF + 0xE0 mask, layer != 0)
  if (ASCII(bytes, 0, 3) === 'ID3' || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0 && (bytes[1]! & 0x06) !== 0)) {
    return { container: 'mp3', mimeType: 'audio/mpeg', ext: 'mp3' }
  }

  return null
}

export type ValidateMediaResult =
  | { ok: true; media: SniffedMedia }
  | { ok: false; code: 'empty' | 'too_large' | 'invalid_format' | 'kind_mismatch'; message: string }

/** 统一校验上传字节流:非空、未超限、魔数合法、视频题不误传纯音频专有容器(wav/mp3/flac)。 */
export function validateMediaUpload(bytes: Uint8Array, kind: MediaKind): ValidateMediaResult {
  if (bytes.length === 0) return { ok: false, code: 'empty', message: '录音或视频文件为空，请重新录制' }
  const maxBytes = MAX_MEDIA_BYTES[kind]
  if (bytes.length > maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024))
    return { ok: false, code: 'too_large', message: `文件超过 ${mb} MB 上限，请缩短录制时长后再传` }
  }
  const sniffed = sniffMediaBytes(bytes, kind)
  if (!sniffed) {
    return { ok: false, code: 'invalid_format', message: '无法识别的音视频格式，请重新录制或更换 MP4 / WebM / M4A / MP3 文件' }
  }
  if (kind === 'video' && (sniffed.container === 'wav' || sniffed.container === 'mp3' || sniffed.container === 'flac')) {
    return { ok: false, code: 'kind_mismatch', message: '这道题需要上传视频，不能只传音频文件' }
  }
  return { ok: true, media: sniffed }
}
