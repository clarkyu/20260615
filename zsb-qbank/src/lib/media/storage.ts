// 裸模块名而非 node: 前缀:instrumentation 的 edge 编译会把它们按 next.config 的别名置空。
import { createHash } from 'crypto'
import { promises as fsp } from 'fs'
import { dirname, join, resolve } from 'path'
import { getS3Config, s3DeleteObject, s3GetObject, s3HeadObject, s3PutObject } from './s3'

// 口语 / 演讲媒体文件存储(Stage 2 / Stage 3):
//   · 配置 MEDIA_S3_ENDPOINT + MEDIA_S3_BUCKET + 密钥 → 走零依赖 S3v4 对象存储(R2 / OSS / MinIO)
//   · 否则默认走本地持久卷 MEDIA_DIR(默认 ./data/media),docker compose 挂载 ./media
// 所有 key 强制白名单防路径穿越。

const SAFE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9/_-]{2,180}\.[a-z0-9]{2,6}$/

export function mediaStorageMode(env: Record<string, string | undefined> = process.env): 's3' | 'local' {
  return getS3Config(env) ? 's3' : 'local'
}

export function mediaRootDir(env: Record<string, string | undefined> = process.env): string {
  const configured = env.MEDIA_DIR?.trim()
  return configured ? resolve(configured) : resolve(process.cwd(), 'data', 'media')
}

export function isValidStorageKey(key: string): boolean {
  return SAFE_KEY.test(key) && !key.includes('..') && !key.startsWith('/')
}

export function resolveMediaPath(storageKey: string, env: Record<string, string | undefined> = process.env): string {
  if (!isValidStorageKey(storageKey)) throw new Error('非法的媒体存储键')
  const root = mediaRootDir(env)
  const full = resolve(root, storageKey)
  if (!full.startsWith(root + '/') && full !== root) throw new Error('非法路径')
  return full
}

export function buildStorageKey(attemptId: string, mediaId: string, ext: string): string {
  const cleanExt = ext.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'bin'
  const cleanAttempt = attemptId.replace(/[^a-zA-Z0-9-]/g, '')
  const cleanMedia = mediaId.replace(/[^a-zA-Z0-9-]/g, '')
  return join(cleanAttempt, `${cleanMedia}.${cleanExt}`).replace(/\\/g, '/')
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function saveMediaBytes(
  storageKey: string,
  bytes: Uint8Array,
  env?: Record<string, string | undefined>,
  contentType = 'application/octet-stream',
): Promise<void> {
  if (!isValidStorageKey(storageKey)) throw new Error('非法的媒体存储键')
  const s3 = getS3Config(env)
  if (s3) {
    await s3PutObject(s3, storageKey, bytes, contentType)
    return
  }
  const full = resolveMediaPath(storageKey, env)
  await fsp.mkdir(dirname(full), { recursive: true })
  await fsp.writeFile(full, bytes)
}

export async function readMediaBytes(storageKey: string, env?: Record<string, string | undefined>): Promise<Buffer | null> {
  if (!isValidStorageKey(storageKey)) throw new Error('非法的媒体存储键')
  const s3 = getS3Config(env)
  if (s3) {
    const out = await s3GetObject(s3, storageKey)
    return out ? out.bytes : null
  }
  const full = resolveMediaPath(storageKey, env)
  try {
    return await fsp.readFile(full)
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw e
  }
}

export async function readMediaRange(
  storageKey: string,
  range: string,
  env?: Record<string, string | undefined>,
): Promise<{ bytes: Buffer; status: number; contentRange: string | null } | null> {
  if (!isValidStorageKey(storageKey)) throw new Error('非法的媒体存储键')
  const s3 = getS3Config(env)
  if (s3) {
    return s3GetObject(s3, storageKey, { range })
  }
  const buf = await readMediaBytes(storageKey, env)
  if (!buf) return null
  const total = buf.length
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
  if (!m) return { bytes: buf, status: 200, contentRange: null }
  const start = m[1] ? Number(m[1]) : 0
  const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || end >= total) {
    return { bytes: Buffer.alloc(0), status: 416, contentRange: `bytes */${total}` }
  }
  const chunk = buf.subarray(start, end + 1)
  return { bytes: chunk, status: 206, contentRange: `bytes ${start}-${end}/${total}` }
}

export async function statMediaFile(storageKey: string, env?: Record<string, string | undefined>): Promise<{ size: number } | null> {
  if (!isValidStorageKey(storageKey)) throw new Error('非法的媒体存储键')
  const s3 = getS3Config(env)
  if (s3) return s3HeadObject(s3, storageKey)
  const full = resolveMediaPath(storageKey, env)
  try {
    const s = await fsp.stat(full)
    return { size: s.size }
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw e
  }
}

export async function deleteMediaFile(storageKey: string, env?: Record<string, string | undefined>): Promise<void> {
  if (!isValidStorageKey(storageKey)) throw new Error('非法的媒体存储键')
  const s3 = getS3Config(env)
  if (s3) {
    await s3DeleteObject(s3, storageKey)
    return
  }
  const full = resolveMediaPath(storageKey, env)
  await fsp.unlink(full).catch(() => undefined)
}
