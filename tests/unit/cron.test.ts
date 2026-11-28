import { existsSync, readFileSync } from 'node:fs'
import ts from 'typescript'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PRODUCTION_CRON, cronTasks, logicalBackupEnabled, runCronTasks } from '#/server/cron'
import { runScheduledMaintenance } from '#/server/jobs'
import { runNotificationCron } from '#/server/notifications'
import { runHealthCheck } from '#/server/alerts'
import { runDailyBackup } from '#/server/backup'

vi.mock('#/server/jobs', () => ({ runScheduledMaintenance: vi.fn(async () => {}) }))
vi.mock('#/server/notifications', () => ({ runNotificationCron: vi.fn(async () => {}) }))
vi.mock('#/server/alerts', () => ({ runHealthCheck: vi.fn(async () => {}) }))
vi.mock('#/server/backup', () => ({ runDailyBackup: vi.fn(async () => null) }))

// 站点仓库可能另有 wrangler.production.jsonc（正式配置与本地开发配置分开），有就以它为准
const hasProduction = existsSync('wrangler.production.jsonc')
const hasStaging = existsSync('wrangler.staging.jsonc')
const configFiles = [hasProduction ? 'wrangler.production.jsonc' : 'wrangler.jsonc', ...(hasStaging ? ['wrangler.staging.jsonc'] : [])]
const readConfig = (file: string) => ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8')).config
const at = (minute: number) => Date.UTC(2026, 10, 5, 3, minute)

beforeEach(() => vi.clearAllMocks())

describe('Cron 分派', () => {
  it('正式配置只用 1 条表达式，一小时内的 12 次调用覆盖全部任务且不超免费额度', () => {
    const crons: string[] = readConfig(hasProduction ? 'wrangler.production.jsonc' : 'wrangler.jsonc').triggers.crons
    // 免费版全账户最多 5 条 Cron 触发器：同账户的其他站点共用配额，每个站正式只占 1 条
    expect(crons).toEqual([PRODUCTION_CRON])
    const stagingCount = hasStaging ? readConfig('wrangler.staging.jsonc').triggers.crons.length : 0
    expect(crons.length + stagingCount).toBeLessThanOrEqual(2)
    const tasks = new Set(Array.from({ length: 12 }, (_, i) => cronTasks(PRODUCTION_CRON, at(i * 5))).flat())
    expect([...tasks].sort()).toEqual(['backup', 'health', 'jobs', 'media', 'notify', 'sweep'])
  })

  it('按分钟错峰成三档：清理对账、通知与健康检查、媒体与备份互不同档', () => {
    expect(cronTasks(PRODUCTION_CRON, at(0))).toEqual(['jobs', 'media', 'backup'])
    for (const minute of [5, 20, 35, 50]) expect(cronTasks(PRODUCTION_CRON, at(minute))).toEqual(['jobs', 'sweep'])
    for (const minute of [10, 25, 40, 55]) expect(cronTasks(PRODUCTION_CRON, at(minute))).toEqual(['jobs', 'notify', 'health'])
    for (const minute of [15, 30, 45]) expect(cronTasks(PRODUCTION_CRON, at(minute))).toEqual(['jobs'])
    // 触发时刻晚几秒、几分钟仍落在同一档
    expect(cronTasks(PRODUCTION_CRON, at(4))).toEqual(['jobs', 'media', 'backup'])
    expect(cronTasks(PRODUCTION_CRON, at(9))).toEqual(['jobs', 'sweep'])
    expect(cronTasks(PRODUCTION_CRON, at(14))).toEqual(['jobs', 'notify', 'health'])
    for (let minute = 0; minute < 60; minute++) {
      const tasks = cronTasks(PRODUCTION_CRON, at(minute))
      const heavy = [tasks.includes('sweep'), tasks.includes('notify'), tasks.includes('media')].filter(Boolean)
      expect(heavy.length).toBeLessThanOrEqual(1)
    }
  })

  it('其他表达式（预发整点、单元测试）沿用按分钟分层', () => {
    expect(cronTasks('0 * * * *', at(0))).toEqual(['jobs', 'sweep', 'notify', 'health', 'media', 'backup'])
    expect(cronTasks(undefined, at(15))).toEqual(['jobs', 'sweep', 'notify', 'health'])
    expect(cronTasks(undefined, at(5))).toEqual(['jobs'])
  })

  it('每次调用只启动该表达式与分钟档负责的工作', async () => {
    const env = {} as Env
    await Promise.all(runCronTasks(env, cronTasks(PRODUCTION_CRON, at(15))))
    expect(runScheduledMaintenance).toHaveBeenCalledWith(env, { jobSweep: true, fullSweep: false, mediaSweep: false })
    expect(runNotificationCron).not.toHaveBeenCalled()
    expect(runHealthCheck).not.toHaveBeenCalled()
    expect(runDailyBackup).not.toHaveBeenCalled()

    vi.clearAllMocks()
    await Promise.all(runCronTasks(env, cronTasks(PRODUCTION_CRON, at(5))))
    expect(runScheduledMaintenance).toHaveBeenCalledWith(env, { jobSweep: true, fullSweep: true, mediaSweep: false })
    expect(runNotificationCron).not.toHaveBeenCalled()
    expect(runHealthCheck).not.toHaveBeenCalled()

    vi.clearAllMocks()
    const pending = runCronTasks(env, cronTasks(PRODUCTION_CRON, at(10)))
    await Promise.all(pending)
    expect(runScheduledMaintenance).toHaveBeenCalledWith(env, { jobSweep: true, fullSweep: false, mediaSweep: false })
    expect(runNotificationCron).toHaveBeenCalledWith(env)
    expect(runHealthCheck).toHaveBeenCalledWith(env)
    expect(runDailyBackup).not.toHaveBeenCalled()
  })

  it('D1_BACKUP_MODE=time-travel 时整点档只做卡住任务补投与媒体清理，不做全库导出', async () => {
    const env = { D1_BACKUP_MODE: 'time-travel' } as Env
    expect(logicalBackupEnabled(env)).toBe(false)
    const pending = runCronTasks(env, cronTasks(PRODUCTION_CRON, at(0)))
    await Promise.all(pending)
    expect(pending).toHaveLength(1)
    expect(runScheduledMaintenance).toHaveBeenCalledWith(env, { jobSweep: true, fullSweep: false, mediaSweep: true })
    expect(runDailyBackup).not.toHaveBeenCalled()

    vi.clearAllMocks()
    const defaults = {} as Env
    expect(logicalBackupEnabled(defaults)).toBe(true)
    await Promise.all(runCronTasks(defaults, cronTasks(PRODUCTION_CRON, at(0))))
    expect(runScheduledMaintenance).toHaveBeenCalledWith(defaults, { jobSweep: true, fullSweep: false, mediaSweep: true })
    expect(runDailyBackup).toHaveBeenCalledWith(defaults)
  })

  it('免费版防爆配置：队列（含死信）一次一条，D1_BACKUP_MODE 只能是 r2 或 time-travel', () => {
    for (const file of configFiles) {
      const config = readConfig(file)
      for (const consumer of config.queues.consumers) expect(consumer.max_batch_size, `${file} ${consumer.queue}`).toBe(1)
      expect(['r2', 'time-travel'], file).toContain(config.vars.D1_BACKUP_MODE)
      expect(config.triggers.crons, file).toEqual([PRODUCTION_CRON])
    }
  })

  it('D1_BACKUP_MODE 忽略大小写与空白，未设置时默认 r2', () => {
    expect(logicalBackupEnabled({ D1_BACKUP_MODE: ' Time-Travel ' } as Env)).toBe(false)
    expect(logicalBackupEnabled({ D1_BACKUP_MODE: 'r2' } as Env)).toBe(true)
    expect(logicalBackupEnabled({} as Env)).toBe(true)
  })
})
