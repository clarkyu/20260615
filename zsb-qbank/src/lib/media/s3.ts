// 裸模块名而非 node: 前缀:instrumentation 的 edge 编译会把它们按 next.config 的别名置空。
import { createHash, createHmac } from 'crypto'

// 零依赖 S3 兼容对象存储客户端(Stage 3):原生 crypto AWS SigV4 + fetch,
// 兼容 Cloudflare R2、阿里云 OSS(S3 协议)、MinIO / RustFS。未配置时 storage.ts 自动回落本地 MEDIA_DIR。

export interface S3Config {
  endpoint: string
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
}

export function getS3Config(env: Record<string, string | undefined> = process.env): S3Config | null {
  const endpoint = env.MEDIA_S3_ENDPOINT?.trim()
  const bucket = env.MEDIA_S3_BUCKET?.trim()
  const accessKeyId = env.MEDIA_S3_ACCESS_KEY_ID?.trim()
  const secretAccessKey = env.MEDIA_S3_SECRET_ACCESS_KEY?.trim()
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null
  const region = env.MEDIA_S3_REGION?.trim() || 'auto'
  return { endpoint: endpoint.replace(/\/+$/, ''), bucket, region, accessKeyId, secretAccessKey }
}

const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex')
const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data).digest()

function encodeRfc3986(segment: string): string {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

export function s3ObjectUrl(cfg: S3Config, storageKey: string): URL {
  const cleanKey = storageKey.replace(/^\/+/, '')
  const encodedKey = cleanKey.split('/').map(encodeRfc3986).join('/')
  return new URL(`${cfg.endpoint}/${encodeRfc3986(cfg.bucket)}/${encodedKey}`)
}

function formatAmzDate(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  return { amzDate: iso, dateStamp: iso.slice(0, 8) }
}

export interface SignS3Input {
  method: 'GET' | 'PUT' | 'HEAD' | 'DELETE'
  url: URL
  region: string
  accessKeyId: string
  secretAccessKey: string
  payloadHash: string
  headers?: Record<string, string>
  now?: Date
}

/** 计算 AWS Signature Version 4 请求头(纯函数,可表驱动单测)。 */
export function signS3Request(input: SignS3Input): Record<string, string> {
  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date())
  const baseHeaders: Record<string, string> = {
    host: input.url.host,
    'x-amz-content-sha256': input.payloadHash,
    'x-amz-date': amzDate,
  }
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    const lk = k.toLowerCase()
    if (v !== undefined) baseHeaders[lk] = v.trim()
  }

  const sortedKeys = Object.keys(baseHeaders).sort()
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${baseHeaders[k]!.replace(/\s+/g, ' ')}\n`).join('')
  const signedHeaders = sortedKeys.join(';')

  const queryPairs: Array<[string, string]> = []
  input.url.searchParams.forEach((v, k) => queryPairs.push([encodeRfc3986(k), encodeRfc3986(v)]))
  queryPairs.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&')

  const canonicalRequest = [input.method, input.url.pathname || '/', canonicalQuery, canonicalHeaders, signedHeaders, input.payloadHash].join('\n')
  const credentialScope = `${dateStamp}/${input.region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256(canonicalRequest)].join('\n')

  const kDate = hmac(`AWS4${input.secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, input.region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  return {
    ...baseHeaders,
    authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}

const EMPTY_HASH = sha256('')

export async function s3PutObject(
  cfg: S3Config,
  storageKey: string,
  bytes: Uint8Array,
  contentType = 'application/octet-stream',
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const url = s3ObjectUrl(cfg, storageKey)
  const headers = signS3Request({
    method: 'PUT',
    url,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    payloadHash: sha256(bytes),
    headers: { 'content-type': contentType },
  })
  const res = await fetchImpl(url, { method: 'PUT', headers, body: Buffer.from(bytes) })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`S3 PUT 失败 (${res.status}): ${text.slice(0, 160)}`)
  }
}

export async function s3GetObject(
  cfg: S3Config,
  storageKey: string,
  opts: { range?: string } = {},
  fetchImpl: typeof fetch = fetch,
): Promise<{ bytes: Buffer; status: number; contentRange: string | null } | null> {
  const url = s3ObjectUrl(cfg, storageKey)
  const extra: Record<string, string> = {}
  if (opts.range) extra.range = opts.range
  const headers = signS3Request({
    method: 'GET',
    url,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    payloadHash: EMPTY_HASH,
    headers: extra,
  })
  const res = await fetchImpl(url, { method: 'GET', headers })
  if (res.status === 404) return null
  if (res.status === 416) {
    return { bytes: Buffer.alloc(0), status: 416, contentRange: res.headers.get('content-range') }
  }
  if (!res.ok) {
    throw new Error(`S3 GET 失败 (${res.status})`)
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  return { bytes, status: res.status, contentRange: res.headers.get('content-range') }
}

export async function s3HeadObject(cfg: S3Config, storageKey: string, fetchImpl: typeof fetch = fetch): Promise<{ size: number } | null> {
  const url = s3ObjectUrl(cfg, storageKey)
  const headers = signS3Request({
    method: 'HEAD',
    url,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    payloadHash: EMPTY_HASH,
  })
  const res = await fetchImpl(url, { method: 'HEAD', headers })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`S3 HEAD 失败 (${res.status})`)
  const size = Number(res.headers.get('content-length') ?? '0')
  return { size: Number.isFinite(size) ? size : 0 }
}

export async function s3DeleteObject(cfg: S3Config, storageKey: string, fetchImpl: typeof fetch = fetch): Promise<void> {
  const url = s3ObjectUrl(cfg, storageKey)
  const headers = signS3Request({
    method: 'DELETE',
    url,
    region: cfg.region,
    accessKeyId: cfg.accessKeyId,
    secretAccessKey: cfg.secretAccessKey,
    payloadHash: EMPTY_HASH,
  })
  const res = await fetchImpl(url, { method: 'DELETE', headers })
  if (res.status === 404) return
  if (!res.ok) throw new Error(`S3 DELETE 失败 (${res.status})`)
}
