import { describe, it, expect } from 'vitest'
import { MAX_MEDIA_BYTES, sniffMediaBytes, validateMediaUpload } from '@/lib/media/sniff'
import { buildStorageKey, isValidStorageKey, resolveMediaPath } from '@/lib/media/storage'

const bytesOf = (...vals: number[]) => {
  const buf = new Uint8Array(Math.max(16, vals.length))
  buf.set(vals)
  return buf
}

const asciiHeader = (s: string, offset = 0, len = 16) => {
  const buf = new Uint8Array(Math.max(len, offset + s.length))
  for (let i = 0; i < s.length; i++) buf[offset + i] = s.charCodeAt(i)
  return buf
}

describe('sniffMediaBytes / validateMediaUpload', () => {
  it('识别 WebM、MP4/M4A、OGG、WAV、FLAC、MP3 头部魔数', () => {
    const webm = bytesOf(0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81)
    expect(sniffMediaBytes(webm, 'audio')).toEqual({ container: 'webm', mimeType: 'audio/webm', ext: 'webm' })
    expect(sniffMediaBytes(webm, 'video')).toEqual({ container: 'webm', mimeType: 'video/webm', ext: 'webm' })

    const mp4 = asciiHeader('ftypisom', 4)
    expect(sniffMediaBytes(mp4, 'video')).toEqual({ container: 'mp4', mimeType: 'video/mp4', ext: 'mp4' })
    expect(sniffMediaBytes(mp4, 'audio')).toEqual({ container: 'mp4', mimeType: 'audio/mp4', ext: 'm4a' })

    const m4a = asciiHeader('ftypM4A ', 4)
    expect(sniffMediaBytes(m4a, 'video')).toEqual({ container: 'mp4', mimeType: 'audio/mp4', ext: 'm4a' })

    const ogg = asciiHeader('OggS')
    expect(sniffMediaBytes(ogg, 'audio')).toEqual({ container: 'ogg', mimeType: 'audio/ogg', ext: 'ogg' })
    expect(sniffMediaBytes(ogg, 'video')).toEqual({ container: 'ogg', mimeType: 'video/ogg', ext: 'ogg' })

    const wav = asciiHeader('RIFF0000WAVE')
    expect(sniffMediaBytes(wav, 'audio')).toEqual({ container: 'wav', mimeType: 'audio/wav', ext: 'wav' })

    const flac = asciiHeader('fLaC')
    expect(sniffMediaBytes(flac, 'audio')).toEqual({ container: 'flac', mimeType: 'audio/flac', ext: 'flac' })

    const mp3Id3 = asciiHeader('ID3\x03\x00')
    expect(sniffMediaBytes(mp3Id3, 'audio')).toEqual({ container: 'mp3', mimeType: 'audio/mpeg', ext: 'mp3' })

    const mp3Sync = bytesOf(0xff, 0xfb, 0x90, 0x64)
    expect(sniffMediaBytes(mp3Sync, 'audio')).toEqual({ container: 'mp3', mimeType: 'audio/mpeg', ext: 'mp3' })
  })

  it('拦截空文件、过短/伪造 HTML、超大文件与视频题误传纯音频容器', () => {
    expect(validateMediaUpload(new Uint8Array(0), 'audio')).toMatchObject({ ok: false, code: 'empty' })
    expect(validateMediaUpload(asciiHeader('<!DOCTYPE html><html>'), 'audio')).toMatchObject({ ok: false, code: 'invalid_format' })
    expect(validateMediaUpload(new Uint8Array(8), 'audio')).toMatchObject({ ok: false, code: 'invalid_format' })

    const oversized = new Uint8Array(MAX_MEDIA_BYTES.audio + 1)
    oversized.set([0x1a, 0x45, 0xdf, 0xa3])
    expect(validateMediaUpload(oversized, 'audio')).toMatchObject({ ok: false, code: 'too_large' })

    const wav = asciiHeader('RIFF0000WAVE')
    expect(validateMediaUpload(wav, 'audio')).toMatchObject({ ok: true, media: { container: 'wav' } })
    expect(validateMediaUpload(wav, 'video')).toMatchObject({ ok: false, code: 'kind_mismatch' })

    const mp3 = asciiHeader('ID3\x03\x00')
    expect(validateMediaUpload(mp3, 'video')).toMatchObject({ ok: false, code: 'kind_mismatch' })
  })
})

describe('media storage key 安全校验', () => {
  it('buildStorageKey 生成安全键,并拒绝路径穿越键', () => {
    const key = buildStorageKey('attempt-123', 'media-456', 'webm')
    expect(key).toBe('attempt-123/media-456.webm')
    expect(isValidStorageKey(key)).toBe(true)

    expect(isValidStorageKey('../etc/passwd')).toBe(false)
    expect(isValidStorageKey('/etc/passwd.webm')).toBe(false)
    expect(isValidStorageKey('a/../../b.mp4')).toBe(false)
    expect(isValidStorageKey('bad key with space.webm')).toBe(false)
    expect(() => resolveMediaPath('../secret.webm', { MEDIA_DIR: '/tmp/zsb-media-test' })).toThrow()
    expect(resolveMediaPath(key, { MEDIA_DIR: '/tmp/zsb-media-test' })).toBe('/tmp/zsb-media-test/attempt-123/media-456.webm')
  })
})
