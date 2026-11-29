import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { sellingPlans, site } from '#/config/site'
import { app } from '#/server/app'
import { activePaymentProviderId } from '#/server/payments'
import { paymentProviderProblems } from '#/server/runtime-config'
import { DEFAULT_SETTINGS, dailyCapGuard, generationsToday, getSettings, mergeSettings, parseSettingsPatch } from '#/server/settings'
import { ApiError, sha256Hex } from '#/server/util'
import { type Stmt, d1Shim, kvShim, migrate } from './d1-sqlite'

const invalid = (input: unknown) => {
  try {
    parseSettingsPatch(input)
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 400, code: 'invalid_setting' })
    return (error as ApiError).message
  }
  throw new Error('expected invalid_setting')
}

describe('后台提交的运营参数', () => {
  it('未知字段、类型不对、越界或超长都整体拒绝，并说明是哪一项', () => {
    expect(invalid({ signupBonusCredits: 10, FAL_KEY: 'x' })).toContain('FAL_KEY')
    expect(invalid({ signupBonusCredits: 1001 })).toContain('0–1000')
    expect(invalid({ signupBonusCredits: 1.5 })).toContain('注册赠送积分')
    expect(invalid({ signupBonusCredits: '10' })).toContain('注册赠送积分')
    expect(invalid({ generationDailyCap: -1 })).toContain('全站每日生成上限')
    expect(invalid({ maintenance: 'true' })).toContain('开或关')
    expect(invalid({ 'announcement.en': 'x'.repeat(201) })).toContain('200')
    expect(invalid({})).toBe('没有要保存的参数')
    expect(invalid([])).toBe('没有要保存的参数')
    expect(invalid(null)).toBe('没有要保存的参数')
  })

  it('公告压成一行纯文本；首尾和连续空白不算进长度', () => {
    expect(parseSettingsPatch({ 'announcement.zh': '  新功能\n上线   了 ', maintenance: true })).toEqual({ 'announcement.zh': '新功能 上线 了', maintenance: true })
    expect(parseSettingsPatch({ 'announcement.en': ` ${'x'.repeat(200)}\n\n` })).toEqual({ 'announcement.en': 'x'.repeat(200) })
  })

  it('邀请奖励的上限跟随 site.ts：site.ts 关闭邀请时只能是 0', () => {
    if (site.referralRewardCredits > 0) expect(parseSettingsPatch({ referralRewardCredits: 1000 })).toEqual({ referralRewardCredits: 1000 })
    else expect(invalid({ referralRewardCredits: 1 })).toContain('邀请奖励积分')
  })
})

describe('存值合并', () => {
  it('没有存值时取 site.ts 默认；非法、越界和已删除字段的存值丢弃', () => {
    expect(mergeSettings({})).toEqual(DEFAULT_SETTINGS)
    expect(DEFAULT_SETTINGS.signupBonusCredits).toBe(site.signupBonusCredits)
    const merged = mergeSettings({ signupBonusCredits: 5000, signupBonusValidDays: 7, maintenance: 1, removedField: true, 'announcement.en': 'Hi' })
    expect(merged.signupBonusCredits).toBe(site.signupBonusCredits)
    expect(merged.signupBonusValidDays).toBe(7)
    expect(merged.maintenance).toBe(false)
    expect(merged['announcement.en']).toBe('Hi')
    expect(merged).not.toHaveProperty('removedField')
  })
})

describe('读取与每日上限（SQLite）', () => {
  let sqlite: DatabaseSync
  let db: D1Database
  let kv: ReturnType<typeof kvShim>
  let seq = 0

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    // 只测计数，不建用户
    sqlite.exec('PRAGMA foreign_keys = OFF')
    db = d1Shim(sqlite) as unknown as D1Database
    kv = kvShim()
  })

  const env = () => ({ DB: db, KV: kv }) as unknown as Env
  const store = (key: string, raw: string) => sqlite.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, '2026-01-01')`).run(key, raw)
  const generation = (createdAt: string) => {
    const id = `gen_${++seq}`
    return db
      .prepare(
        `INSERT INTO generations (id, user_id, template_id, duration_id, duration_seconds, credits_cost, upload_id, provider, created_at, updated_at)
         VALUES (?, 'u', 't', 'd', 5, 1, 'up', 'mock', ?, ?)`,
      )
      .bind(id, createdAt, createdAt)
  }
  const run = (statements: D1PreparedStatement[]) => db.batch(statements as unknown as Stmt[] as unknown as D1PreparedStatement[])

  it('KV 未命中时读 D1 并写回缓存；缓存期内改 D1 不生效，清缓存后生效；坏 JSON 的行忽略', async () => {
    store('signupBonusCredits', '3')
    store('signupBonusValidDays', '{oops')
    expect((await getSettings(env())).signupBonusCredits).toBe(3)
    expect(JSON.parse(kv.store.get('settings:v1')!)).toEqual({ signupBonusCredits: 3 })

    sqlite.prepare(`UPDATE settings SET value = '9' WHERE key = 'signupBonusCredits'`).run()
    expect((await getSettings(env())).signupBonusCredits).toBe(3)
    kv.store.clear()
    const fresh = await getSettings(env())
    expect(fresh.signupBonusCredits).toBe(9)
    expect(fresh.signupBonusValidDays).toBe(site.signupBonusValidDays)
  })

  it('共享 KV 读写抛错或返回非对象时回退 D1；D1 也失败时安全回退默认值', async () => {
    store('signupBonusCredits', '7')
    const throwingKv = {
      get: async () => {
        throw new Error('KV GET failed: 429 Too Many Requests')
      },
      put: async () => {
        throw new Error('KV PUT failed: quota exceeded')
      },
    } as unknown as KVNamespace
    expect((await getSettings({ DB: db, KV: throwingKv } as unknown as Env)).signupBonusCredits).toBe(7)

    // KV 存了非对象 JSON（如数组/数字）时不能当作配置对象，应回退 D1
    kv.store.set('settings:v1', JSON.stringify(['bad']))
    expect((await getSettings(env())).signupBonusCredits).toBe(7)

    // KV 与 D1 同时故障时降级到 site.ts 默认值，不抛 500
    const brokenDb = {
      prepare: () => {
        throw new Error('D1_ERROR: unavailable')
      },
    } as unknown as D1Database
    expect(await getSettings({ DB: brokenDb, KV: throwingKv } as unknown as Env)).toEqual(DEFAULT_SETTINGS)
  })

  it('D1 查询 settings 抛错时：关键写门禁（failClosed / checkout / generations）返回 503 fail-closed，只读展示路径（/api/me）保持优雅降级', async () => {
    const now = '2026-11-29T00:00:00.000Z'
    const future = new Date(Date.now() + 86400_000).toISOString()
    sqlite.prepare(`INSERT INTO users (id, email, role, status, credits, created_at) VALUES ('usr_u', 'u@example.com', 'user', 'active', 100, ?)`).run(now)
    const token = 'buyer-fault-token'
    sqlite.prepare(`INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 'usr_u', ?, ?)`).run(await sha256Hex(token), future, now)

    // 即使 KV 中缓存着 maintenance: false，failClosed 门禁也必须直读 D1，且 D1 抛错时返回 503 而非放行
    kv.store.set('settings:v1', JSON.stringify({ maintenance: false, checkoutPaused: false }))
    const baseDb = d1Shim(sqlite)
    const settingsFailingDb = {
      ...baseDb,
      prepare(sql: string) {
        if (/FROM\s+settings\b/i.test(sql)) {
          return {
            bind: () => settingsFailingDb.prepare(sql),
            all: async () => {
              throw new Error('D1_ERROR: settings table read failed')
            },
            first: async () => {
              throw new Error('D1_ERROR: settings table read failed')
            },
            run: async () => {
              throw new Error('D1_ERROR: settings table read failed')
            },
          }
        }
        return baseDb.prepare(sql)
      },
    } as unknown as D1Database

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      // 1) 直接调用 getSettings({ fresh: true, failClosed: true }) 在 D1 失败时抛 503 settings_unavailable
      await expect(
        getSettings({ DB: settingsFailingDb, KV: kv } as unknown as Env, { fresh: true, failClosed: true }),
      ).rejects.toMatchObject({ status: 503, code: 'settings_unavailable' })

      // 2) 非门禁默认读取在 KV 缺失 + D1 抛错时仍优雅降级返回默认值，不抛错
      const emptyKv = kvShim()
      expect(await getSettings({ DB: settingsFailingDb, KV: emptyKv } as unknown as Env)).toEqual(DEFAULT_SETTINGS)

      const faultEnv = {
        DB: settingsFailingDb,
        KV: emptyKv,
        APP_ENV: 'development',
        SITE_URL: 'http://localhost',
        PAYMENT_PROVIDER: 'mock',
        VIDEO_PROVIDER: 'mock',
      } as unknown as Env

      // 3) 结账写入门禁 POST /api/checkout：D1 读取 settings 抛错 -> 返回 503，不建单不放行
      const checkoutRes = await app.fetch(
        new Request('http://localhost/api/checkout', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie: `sid=${token}` },
          body: JSON.stringify({ packageId: site.packages[0]!.id, locale: 'en' }),
        }),
        { ...faultEnv, KV: kv } as unknown as Env,
      )
      expect(checkoutRes.status).toBe(503)
      expect(await checkoutRes.json()).toEqual({ error: 'settings_unavailable' })
      expect((sqlite.prepare('SELECT COUNT(*) AS n FROM orders').get() as { n: number }).n).toBe(0)

      // 4) AI 生成写入门禁 POST /api/generations：D1 读取 settings 抛错 -> 返回 503，不扣分不建任务
      const genRes = await app.fetch(
        new Request('http://localhost/api/generations', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie: `sid=${token}` },
          body: JSON.stringify({ uploadId: 'upl_1', durationId: '5s', consent: true, locale: 'en' }),
        }),
        { ...faultEnv, KV: kv } as unknown as Env,
      )
      expect(genRes.status).toBe(503)
      expect(await genRes.json()).toEqual({ error: 'settings_unavailable' })
      expect((sqlite.prepare('SELECT COUNT(*) AS n FROM generations').get() as { n: number }).n).toBe(0)

      // 5) 只读展示路径 GET /api/me：即便 KV 为空且 D1 读取 settings 抛错，仍返回 200 并降级为默认公告，避免整站白屏
      const meRes = await app.fetch(
        new Request('http://localhost/api/me', {
          headers: { cookie: `sid=${token}` },
        }),
        faultEnv,
      )
      expect(meRes.status).toBe(200)
      expect(await meRes.json()).toMatchObject({
        user: { id: 'usr_u' },
        config: { notice: { maintenance: false, checkoutPaused: false } },
      })
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('后台开启维护模式时 KV.put 与 KV.delete 均失败但 KV.get 仍返回旧缓存：结账路由立即返回 503 且 getSettings 绕过陈旧 KV', async () => {
    const now = '2026-11-28T00:00:00.000Z'
    const future = new Date(Date.now() + 86400_000).toISOString()
    sqlite.prepare(`INSERT INTO users (id, email, role, status, credits, created_at) VALUES ('usr_admin', 'admin@example.com', 'admin', 'active', 0, ?)`).run(now)
    sqlite.prepare(`INSERT INTO users (id, email, role, status, credits, created_at) VALUES ('usr_buyer', 'buyer@example.com', 'user', 'active', 0, ?)`).run(now)
    const adminToken = 'admin-sess-token'
    const buyerToken = 'buyer-sess-token'
    sqlite.prepare(`INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 'usr_admin', ?, ?)`).run(await sha256Hex(adminToken), future, now)
    sqlite.prepare(`INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, 'usr_buyer', ?, ?)`).run(await sha256Hex(buyerToken), future, now)

    // KV 预先存着维护模式关闭的旧缓存
    kv.store.set('settings:v1', JSON.stringify({ maintenance: false }))
    const deleteSpy = vi.fn(async () => {
      throw new Error('KV DELETE failed: quota exceeded')
    })
    const staleKv = {
      get: kv.get.bind(kv),
      put: async () => {
        throw new Error('KV PUT failed: quota exceeded')
      },
      delete: deleteSpy,
    } as unknown as KVNamespace
    const appEnv = {
      DB: db,
      KV: staleKv,
      APP_ENV: 'development',
      SITE_URL: 'http://localhost',
      PAYMENT_PROVIDER: 'mock',
      ADMIN_EMAILS: 'admin@example.com',
    } as unknown as Env

    // 1) 管理员开启维护模式：D1 落库，KV.put 失败后会尝试 KV.delete
    const saveRes = await app.fetch(
      new Request('http://localhost/api/admin/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie: `sid=${adminToken}` },
        body: JSON.stringify({ values: { maintenance: true } }),
      }),
      appEnv,
    )
    expect(saveRes.status).toBe(200)
    expect(deleteSpy).toHaveBeenCalledWith('settings:v1')
    // 确认 KV 里依然留着旧缓存 maintenance: false
    expect(await staleKv.get('settings:v1', { type: 'json' })).toEqual({ maintenance: false })

    // 2) getSettings 立即绕过已脏 KV 读到 D1 中的 maintenance: true
    expect((await getSettings(appEnv)).maintenance).toBe(true)

    // 3) 即使换到另一份全新 KV/DB 包装对象（模拟跨 Worker 实例），普通用户发起真实结账仍立刻被拦截返回 503
    const freshWrapperEnv = {
      ...appEnv,
      DB: d1Shim(sqlite) as unknown as D1Database,
      KV: { get: kv.get.bind(kv), put: staleKv.put, delete: staleKv.delete } as unknown as KVNamespace,
    } as unknown as Env
    const checkoutRes = await app.fetch(
      new Request('http://localhost/api/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie: `sid=${buyerToken}` },
        body: JSON.stringify({ packageId: site.packages[0]!.id, locale: 'en' }),
      }),
      freshWrapperEnv,
    )
    expect(checkoutRes.status).toBe(503)
    expect(await checkoutRes.json()).toMatchObject({ error: 'maintenance' })

    // 4) 当 KV.put 失败但 KV.delete 成功时，旧缓存被直接清除，后续读取自然回源 D1
    const deleteOkKv = {
      get: kv.get.bind(kv),
      put: async () => {
        throw new Error('KV PUT failed')
      },
      delete: kv.delete.bind(kv),
    } as unknown as KVNamespace
    kv.store.set('settings:v1', JSON.stringify({ maintenance: true }))
    const offRes = await app.fetch(
      new Request('http://localhost/api/admin/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost', cookie: `sid=${adminToken}` },
        body: JSON.stringify({ values: { maintenance: false } }),
      }),
      { ...appEnv, KV: deleteOkKv } as unknown as Env,
    )
    expect(offRes.status).toBe(200)
    expect(kv.store.has('settings:v1')).toBe(false)
    expect((await getSettings({ DB: db, KV: deleteOkKv } as unknown as Env)).maintenance).toBe(false)
  })

  it('每日上限按 UTC 自然日计数；超出时整个 batch 回滚，昨天的不算', async () => {
    const now = '2026-10-21T23:59:00.000Z'
    await run([generation('2026-10-20T23:59:59.999Z')])
    await run([generation('2026-10-21T00:00:00.000Z')])
    expect(await generationsToday(db, now)).toBe(1)

    await run([generation(now), ...dailyCapGuard(db, 2, now)])
    expect(await generationsToday(db, now)).toBe(2)
    await expect(run([generation(now), ...dailyCapGuard(db, 2, now)])).rejects.toThrow(/CHECK constraint/)
    expect(await generationsToday(db, now)).toBe(2)
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM credit_guard').get()).toEqual({ n: 0 })

    expect(dailyCapGuard(db, 0, now)).toEqual([])
    await run([generation(now)])
    expect(await generationsToday(db, now)).toBe(3)
  })
})

describe('后台切换收款渠道', () => {
  const products = JSON.stringify(Object.fromEntries([...site.packages, ...sellingPlans].map((pack) => [pack.id, `prod_${pack.id}`])))
  const env = (vars: Record<string, string>) => ({ APP_ENV: 'production', PAYMENT_PROVIDER: 'dodo', ...vars }) as unknown as Env

  it('只看目标支付商自己的配置：密钥、商品 ID 齐全才放行，问题说明里不含密钥值', () => {
    const ready = env({ WAFFO_MERCHANT_ID: 'MER_x', WAFFO_PRIVATE_KEY: 'secret-value', WAFFO_PRODUCTS: products, WAFFO_STORE_ID: 'STO_x', WAFFO_ENVIRONMENT: 'prod' })
    expect(paymentProviderProblems(ready, 'waffo')).toEqual([])
    // 当前 PAYMENT_PROVIDER（dodo）缺密钥不影响切到 waffo
    const noProducts = paymentProviderProblems(env({ WAFFO_MERCHANT_ID: 'MER_x', WAFFO_PRIVATE_KEY: 'secret-value', WAFFO_PRODUCTS: '{}' }), 'waffo')
    expect(noProducts.join()).toContain('WAFFO_PRODUCTS')
    expect(noProducts.join()).not.toContain('secret-value')
    expect(paymentProviderProblems(env({ STRIPE_PRODUCTS: products }), 'stripe').join()).toContain('STRIPE_SECRET_KEY')
    // Key 模式和环境不一致（live 环境配了 test Key）也拦下
    const mismatch = env({ STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x', STRIPE_PRODUCTS: products, STRIPE_ENVIRONMENT: 'live' })
    expect(paymentProviderProblems(mismatch, 'stripe').join()).toContain('test 模式')
  })

  it('覆盖值优先于 PAYMENT_PROVIDER；空值跟随部署配置；生产环境不接受 mock', () => {
    expect(activePaymentProviderId(env({}), 'waffo')).toBe('waffo')
    expect(activePaymentProviderId(env({}), '')).toBe('dodo')
    expect(() => activePaymentProviderId(env({}), 'mock')).toThrow(ApiError)
    expect(parseSettingsPatch({ paymentProvider: 'stripe' })).toEqual({ paymentProvider: 'stripe' })
    expect(invalid({ paymentProvider: 'mock' })).toContain('收款渠道')
    expect(invalid({ paymentProvider: 'paypal' })).toContain('收款渠道')
  })
})
