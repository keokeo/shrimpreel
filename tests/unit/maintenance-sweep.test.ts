import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { cronTasks, PRODUCTION_CRON, runCronTasks } from '#/server/cron'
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
})
