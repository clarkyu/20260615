// 裸模块名而非 node: 前缀:instrumentation 的 edge 编译会把它们按 next.config 的别名置空。
import { createHash } from 'crypto'
import { promises as fsp } from 'fs'
import { dirname, join, resolve } from 'path'

// 口语 / 演讲媒体文件存储(Stage 2):零外部依赖的本地卷实现(默认 ./data/media),
// 通过 MEDIA_DIR 配置;docker compose 挂载持久卷。key 强制白名单防路径穿越。

const SAFE_KEY = /^[a-zA-Z0-9][a-zA-Z0-9/_-]{2,180}\.[a-z0-9]{2,6}$/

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

export async function saveMediaBytes(storageKey: string, bytes: Uint8Array, env?: Record<string, string | undefined>): Promise<void> {
  const full = resolveMediaPath(storageKey, env)
  await fsp.mkdir(dirname(full), { recursive: true })
  await fsp.writeFile(full, bytes)
}

export async function readMediaBytes(storageKey: string, env?: Record<string, string | undefined>): Promise<Buffer | null> {
  const full = resolveMediaPath(storageKey, env)
  try {
    return await fsp.readFile(full)
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw e
  }
}

export async function statMediaFile(storageKey: string, env?: Record<string, string | undefined>): Promise<{ size: number } | null> {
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
  const full = resolveMediaPath(storageKey, env)
  await fsp.unlink(full).catch(() => undefined)
}
