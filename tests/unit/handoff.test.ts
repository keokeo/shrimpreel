import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { handoffRoutes } from '../../src/server/handoff'
import { HANDOFF_MAX_AGE_MS, HANDOFF_TTL_MS, expiredHandoffKeys, sweepHandoff } from '../../src/server/retention'
import { ApiError } from '../../src/server/util'

const NOW = Date.parse('2026-10-31T12:00:00Z')
const minutesAgo = (n: number) => new Date(NOW - n * 60_000)

describe('手机传图中转对象的清理', () => {
  it('只选出上传超过 HANDOFF_MAX_AGE_MS（20 分钟）的对象', () => {
    const objects = [
      { key: 'handoff/a/pending', uploaded: minutesAgo(21) },
      { key: 'handoff/b/photo', uploaded: minutesAgo(19) },
      { key: 'handoff/c/taken', uploaded: minutesAgo(180) },
    ]
    expect(expiredHandoffKeys(objects, NOW)).toEqual(['handoff/a/pending', 'handoff/c/taken'])
  })

  it('分页列出所有对象，只删过期的', async () => {
    const pages = [
      { objects: [{ key: 'handoff/a/photo', uploaded: minutesAgo(90) }, { key: 'handoff/b/photo', uploaded: minutesAgo(5) }], truncated: true, cursor: 'next' },
      { objects: [{ key: 'handoff/c/pending', uploaded: minutesAgo(70) }], truncated: false },
    ]
    const deleted: string[] = []
    const seen: Array<{ prefix?: string; cursor?: string }> = []
    const env = {
      MEDIA: {
        list: async (options: { prefix?: string; cursor?: string }) => {
          seen.push(options)
          return pages[options.cursor ? 1 : 0]
        },
        delete: async (keys: string[]) => void deleted.push(...keys),
      },
    } as unknown as Env
    expect(await sweepHandoff(env, NOW)).toBe(2)
    expect(deleted).toEqual(['handoff/a/photo', 'handoff/c/pending'])
    expect(seen.map((s) => s.prefix)).toEqual(['handoff/', 'handoff/'])
  })

  it('POST /take 走 PUBLIC_LIMITER 按客户端 IP 限流，超限返回 429 且不读 R2', async () => {
    const app = new Hono()
      .onError((err, c) => (err instanceof ApiError ? c.json({ error: err.code }, err.status as 429) : c.text('err', 500)))
      .route('/api/handoff', handoffRoutes)
    const get = vi.fn(async () => null)
    const limit = vi.fn(async () => ({ success: false }))
    const response = await app.request(
      '/api/handoff/take',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '198.51.100.9' },
        body: JSON.stringify({ token: 'a'.repeat(32) }),
      },
      { PUBLIC_LIMITER: { limit }, MEDIA: { get } } as unknown as Env,
    )
    expect(response.status).toBe(429)
    expect(limit).toHaveBeenCalledWith({ key: 'handoff-take:198.51.100.9' })
    expect(get).not.toHaveBeenCalled()
  })

  describe('POST /take 实时校验照片可取窗口（不依赖 Cron 删除）', () => {
    const app = new Hono()
      .onError((err, c) => (err instanceof ApiError ? c.json({ error: err.code }, err.status as 410) : c.text('err', 500)))
      .route('/api/handoff', handoffRoutes)
    const take = (env: Env) =>
      app.request('/api/handoff/take', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'b'.repeat(43) }) }, env)
    function media(uploadedMinutesAgo: number) {
      const deleted: string[] = []
      const put = vi.fn(async () => ({}))
      const env = {
        PUBLIC_LIMITER: { limit: async () => ({ success: true }) },
        MEDIA: {
          get: async (key: string) =>
            key.endsWith('/photo')
              ? { uploaded: new Date(Date.now() - uploadedMinutesAgo * 60_000), body: new ReadableStream(), httpMetadata: { contentType: 'image/jpeg' }, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
              : null,
          head: async () => null,
          put,
          delete: async (key: string) => void deleted.push(key),
        },
      } as unknown as Env
      return { env, deleted, put }
    }

    it(`上传后 ${HANDOFF_TTL_MS / 60_000} 分钟内取走：返回照片并留下 taken 标记`, async () => {
      const { env, deleted, put } = media(HANDOFF_TTL_MS / 60_000 - 1)
      const res = await take(env)
      expect(res.status).toBe(200)
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
      expect(put).toHaveBeenCalledWith(expect.stringMatching(/\/taken$/), expect.any(Uint8Array))
      expect(deleted).toEqual([expect.stringMatching(/\/photo$/)])
    })

    it('超过可取窗口立即 410，并当场删掉照片，不再交付', async () => {
      const { env, deleted, put } = media(HANDOFF_TTL_MS / 60_000 + 1)
      const res = await take(env)
      expect(res.status).toBe(410)
      expect(await res.json()).toEqual({ error: 'handoff_expired' })
      expect(deleted).toEqual([expect.stringMatching(/\/photo$/)])
      expect(put).not.toHaveBeenCalled()
    })
  })

  it('物理留存上限 = 二维码有效期 + 照片可取窗口，远小于原来的 1 小时', () => {
    expect(HANDOFF_MAX_AGE_MS).toBe(2 * HANDOFF_TTL_MS)
    expect(HANDOFF_MAX_AGE_MS).toBeLessThanOrEqual(20 * 60_000)
  })
})
