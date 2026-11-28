import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cronTasks, PRODUCTION_CRON, runCronTasks } from '#/server/cron'
import { runScheduledMaintenance } from '#/server/jobs'
import { sweepExpiredMedia, sweepHandoff } from '#/server/retention'
import { d1Shim, kvShim, migrate } from './d1-sqlite'

// 只看维护任务的调度：清理函数本身由 handoff.test.ts、retention.test.ts 覆盖
vi.mock('#/server/retention', async (importOriginal) => ({
  ...(await importOriginal<typeof import('#/server/retention')>()),
  sweepHandoff: vi.fn(async () => 0),
  sweepExpiredMedia: vi.fn(async () => ({ uploads: 0, outputs: 0 })),
}))
vi.mock('#/server/notifications', () => ({ runNotificationCron: vi.fn(async () => {}), notifyGenerationFinished: vi.fn(async () => {}) }))
vi.mock('#/server/alerts', async (importOriginal) => ({ ...(await importOriginal<typeof import('#/server/alerts')>()), runHealthCheck: vi.fn(async () => {}) }))
vi.mock('#/server/backup', () => ({ runDailyBackup: vi.fn(async () => null) }))

const at = (minute: number) => Date.UTC(2026, 10, 5, 3, minute)

describe('手机传图中转对象：每个 5 分钟档都清理', () => {
  let env: Env
  beforeEach(() => {
    vi.clearAllMocks()
    const sqlite = new DatabaseSync(':memory:')
    migrate(sqlite)
    env = { DB: d1Shim(sqlite), KV: kvShim(), D1_BACKUP_MODE: 'time-travel' } as unknown as Env
  })

  it('一小时 12 次调用每次都跑 sweepHandoff，媒体留存仍只在整点档', async () => {
    for (let i = 0; i < 12; i++) await Promise.all(runCronTasks(env, cronTasks(PRODUCTION_CRON, at(i * 5))))
    expect(sweepHandoff).toHaveBeenCalledTimes(12)
    expect(sweepExpiredMedia).toHaveBeenCalledTimes(1)
  })

  it('任务清扫抛错时仍照常执行扫码照片清扫与媒体留存清扫，不短路后续步骤', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const brokenDb = {
      prepare: () => {
        throw new Error('D1_ERROR: generations query failed')
      },
    } as unknown as D1Database
    const brokenEnv = { ...env, DB: brokenDb } as unknown as Env
    await expect(runScheduledMaintenance(brokenEnv, { jobSweep: true, fullSweep: false, mediaSweep: true })).resolves.toBeUndefined()
    expect(sweepHandoff).toHaveBeenCalledTimes(1)
    expect(sweepExpiredMedia).toHaveBeenCalledTimes(1)
    expect(errorSpy).toHaveBeenCalledWith('stuck job sweep failed', expect.any(Error))

    // 反过来：handoff 清扫抛错时也不阻断媒体留存清扫
    vi.mocked(sweepHandoff).mockRejectedValueOnce(new Error('R2 list failed'))
    await expect(runScheduledMaintenance(env, { jobSweep: true, fullSweep: false, mediaSweep: true })).resolves.toBeUndefined()
    expect(sweepExpiredMedia).toHaveBeenCalledTimes(2)
    expect(errorSpy).toHaveBeenCalledWith('handoff sweep failed', expect.any(Error))
    errorSpy.mockRestore()
  })
})
