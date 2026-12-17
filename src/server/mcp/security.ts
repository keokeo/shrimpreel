// /mcp 与 /api/v1/* 统一安全中间件（模板共用层，0 站点耦合）。按固定顺序执行，任一步失败立即拦截：
// 1. 禁止 URL query 传 Key（边缘 / 代理访问日志会记录查询串）→ 400 query_key_forbidden，且不打印 url.search
// 2. Host 白名单（防 DNS rebinding）→ 403 invalid_host
// 3. Origin（含沙箱 iframe 的 "null"）与 Sec-Fetch-Site 同源白名单 → 403 bad_origin；不带这两个头的 CLI / IDE 客户端放行
// 4. 响应统一 Cache-Control: no-store、nosniff、noindex，并且绝不下发 Access-Control-Allow-Origin
// 另提供：流式请求体上限读取（413）、D1 等底层异常统一 Fail-Closed 为 503（日志脱敏 Bearer Token）
import type { MiddlewareHandler } from 'hono'
import { site } from '#/config/site'
import type { AppContext } from '../types'
import { ApiError, isProduction } from '../util'

export const QUERY_KEY_PARAMS: ReadonlySet<string> = new Set(['api_key', 'apikey', 'key', 'token', 'access_token', 'auth', 'authorization'])
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'none'])

export const PRIVATE_API_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex',
}

export const QUERY_KEY_FORBIDDEN_MESSAGE = 'API keys must be sent in the Authorization: Bearer <key> header, never in URL query parameters.'
export const SERVICE_UNAVAILABLE_MESSAGE = 'Service temporarily unavailable.'

export type GuardFailure = { readonly status: number; readonly error: string; readonly message?: string }

// 规则 1：查询串里出现 Key 类参数名（大小写不敏感），或查询串含 Key 前缀标记。
// 标记同时查原始查询串和解码后的参数名 / 值，防止 sr%5Flive%5F… 这类百分号编码绕过
export function queryKeyViolation(url: URL, secretMarkers: readonly string[] = []): GuardFailure | null {
  const search = url.search
  if (!search) return null
  const entries = [...url.searchParams]
  const named = entries.some(([name]) => QUERY_KEY_PARAMS.has(name.toLowerCase()))
  const markers = secretMarkers.filter(Boolean).map((marker) => marker.toLowerCase())
  const haystacks = [search, ...entries.flat()].map((text) => text.toLowerCase())
  const marked = markers.some((marker) => haystacks.some((text) => text.includes(marker)))
  return named || marked ? { status: 400, error: 'query_key_forbidden', message: QUERY_KEY_FORBIDDEN_MESSAGE } : null
}

function normalizeHost(hostname: string) {
  return hostname.toLowerCase().replace(/^\[|\]$/g, '')
}

// Host 头可能带端口（example.com:443、[::1]:3000）；解析不了的一律视为非法
function hostHeaderName(value: string): string | null {
  try {
    return normalizeHost(new URL(`http://${value.trim()}`).hostname)
  } catch {
    return null
  }
}

function configuredOrigin(env: Env): URL | null {
  try {
    return new URL(env.SITE_URL)
  } catch {
    return null
  }
}

// 规则 2：生产 / 预发只接受 SITE_URL 主机与 www.<domain>；本地只接受回环地址与 SITE_URL 主机。
// 请求 URL 的主机和显式 Host 头（去掉可选端口）都要在白名单里，防反代 / 本地适配层两者不一致
export function hostViolation(url: URL, env: Env, hostHeader: string | null = null): GuardFailure | null {
  const host = normalizeHost(url.hostname)
  const configured = configuredOrigin(env)
  const allowed = new Set<string>()
  if (configured) allowed.add(normalizeHost(configured.hostname))
  if (isProduction(env)) allowed.add(`www.${site.domain}`)
  else for (const loopback of LOOPBACK_HOSTS) allowed.add(loopback)
  if (!allowed.has(host)) return { status: 403, error: 'invalid_host' }
  if (hostHeader !== null) {
    const headerHost = hostHeaderName(hostHeader)
    if (headerHost === null || !allowed.has(headerHost)) return { status: 403, error: 'invalid_host' }
  }
  return null
}

export function allowedOrigins(url: URL, env: Env): ReadonlySet<string> {
  const origins = new Set<string>()
  const configured = configuredOrigin(env)
  if (configured) origins.add(configured.origin)
  origins.add(`https://www.${site.domain}`)
  if (!isProduction(env)) {
    for (const port of new Set([url.port, configured?.port ?? ''])) {
      const suffix = port ? `:${port}` : ''
      origins.add(`http://localhost${suffix}`)
      origins.add(`http://127.0.0.1${suffix}`)
    }
  }
  return origins
}

// 规则 3：带 Origin（含字符串 "null"）必须在白名单；带 Sec-Fetch-Site 必须是 same-origin / none
export function originViolation(request: Request, url: URL, env: Env): GuardFailure | null {
  const origin = request.headers.get('origin')
  if (origin !== null && !allowedOrigins(url, env).has(origin)) return { status: 403, error: 'bad_origin' }
  const fetchSite = request.headers.get('sec-fetch-site')
  if (fetchSite !== null && !ALLOWED_FETCH_SITES.has(fetchSite.toLowerCase())) return { status: 403, error: 'bad_origin' }
  return null
}

export function securityViolation(request: Request, env: Env, secretMarkers: readonly string[] = []): GuardFailure | null {
  const url = new URL(request.url)
  return queryKeyViolation(url, secretMarkers) ?? hostViolation(url, env, request.headers.get('host')) ?? originViolation(request, url, env)
}

export function privateJson(payload: unknown, status = 200, headers: Readonly<Record<string, string>> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', ...PRIVATE_API_HEADERS, ...headers },
  })
}

export function applyPrivateHeaders(headers: Headers) {
  for (const [key, value] of Object.entries(PRIVATE_API_HEADERS)) headers.set(key, value)
  headers.delete('Access-Control-Allow-Origin')
  headers.delete('Access-Control-Allow-Credentials')
}

// 挂在 /mcp 与 /api/v1/*：secretMarkers 传 Key 前缀（如 site.apiKeys.prefix），查询串里出现即拒绝
export function mcpAndApiV1SecurityMiddleware(options: { secretMarkers?: readonly string[] } = {}): MiddlewareHandler<AppContext> {
  return async (c, next) => {
    const failure = securityViolation(c.req.raw, c.env, options.secretMarkers ?? [])
    if (failure) {
      const body = failure.message ? { error: failure.error, message: failure.message } : { error: failure.error }
      return privateJson(body, failure.status)
    }
    await next()
    applyPrivateHeaders(c.res.headers)
  }
}

// 流式读取请求体，超过 maxBytes 立即取消读取并 413（先看 Content-Length，再按实际字节数兜底）
export async function readBodyLimited(request: Request, maxBytes: number): Promise<string> {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await request.body?.cancel().catch(() => {})
    throw new ApiError(413, 'request_too_large')
  }
  if (!request.body) return ''
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new ApiError(413, 'request_too_large')
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

// 日志脱敏：Bearer 凭据与 xxx_live_ 形态的 Key 一律打码
export function redactSecrets(text: string) {
  return text.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').replace(/\b([a-z0-9]+_live_)[A-Za-z0-9_-]+/gi, '$1[redacted]')
}

export function logFailClosed(label: string, error: unknown) {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  console.error(`[api-fail-closed] ${label}: ${redactSecrets(detail).slice(0, 500)}`)
}

export function serviceUnavailable() {
  return new ApiError(503, 'service_unavailable', SERVICE_UNAVAILABLE_MESSAGE)
}

// 业务 ApiError 原样抛出；其余（D1 / R2 / KV 底层异常）记脱敏日志后一律 503，绝不降级放行
export async function failClosed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (error) {
    if (error instanceof ApiError) throw error
    logFailClosed(label, error)
    throw serviceUnavailable()
  }
}

export function isServiceUnavailable(error: unknown) {
  return !(error instanceof ApiError) || error.code === 'service_unavailable'
}
