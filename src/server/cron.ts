// Cron 分派：按 controller.cron（触发它的 cron 表达式）和 UTC 分钟决定这一次调用做哪件事。
// Workers 免费版每次 Cron 调用只有 10ms CPU，且全账户最多 5 条 Cron 触发器（同账户的其他站点共用配额），
// 所以每个站只用 1 条 */5 * * * *（wrangler.jsonc 的 triggers.crons），按分钟错峰成三档，重任务互不同档：
//   - 每次：卡住任务补投与超时退款（jobs）
//   - 分钟 % 15 ∈ [5, 10)（5、20、35、50）：加过期清理/对账（sweep），与 jobs 合成一次维护调用
//   - 分钟 % 15 ∈ [10, 15)（10、25、40、55）：加通知重试（notify）与健康检查（health）
//   - 分钟 < 5（整点那一次）：加媒体留存与备份检查（media、backup；D1_BACKUP_MODE=time-travel 时不跑导出）
// 其他表达式（自己另加的整点触发器、单元测试不带 cron）沿用按分钟分层：
// 每次补投卡住任务；分钟 % 15 < 5 加全量清理、对账、通知与健康检查；分钟 < 5 再加媒体留存与每日备份。
import { runHealthCheck } from './alerts'
import { runDailyBackup } from './backup'
import { runScheduledMaintenance } from './jobs'
import { runNotificationCron } from './notifications'

export type CronTask = 'jobs' | 'sweep' | 'notify' | 'health' | 'media' | 'backup'

// 默认（也是唯一推荐）的表达式。改它时同步 wrangler.jsonc / wrangler.staging.jsonc 的 triggers.crons（tests/unit/cron.test.ts 会核对）
export const PRODUCTION_CRON = '*/5 * * * *'

// 每 5 分钟一次时按分钟错峰；用 % 15 的区间而不是等于，触发时刻晚几秒、几分钟也落在同一档
function staggeredTasks(minute: number): CronTask[] {
  const tasks: CronTask[] = ['jobs']
  const slot = minute % 15
  // 过期会话/未付订单、到期积分、年付补发、24 小时内 pending 查单
  if (slot >= 5 && slot < 10) tasks.push('sweep')
  // 邮件重试、下架提醒与健康检查
  else if (slot >= 10) tasks.push('notify', 'health')
  // 媒体留存与每日备份
  else if (minute < 5) tasks.push('media', 'backup')
  return tasks
}

export function cronTasks(cron: string | undefined, scheduledTime: number | undefined): CronTask[] {
  const minute = new Date(scheduledTime ?? Date.now()).getUTCMinutes()
  if (cron === PRODUCTION_CRON) return staggeredTasks(minute)
  const tasks: CronTask[] = ['jobs']
  if (minute % 15 < 5) tasks.push('sweep', 'notify', 'health')
  if (minute < 5) tasks.push('media', 'backup')
  return tasks
}

// D1 备份方式：r2（默认）= Worker 每天把全库导出成 SQL 存进 R2；time-travel = 只依赖 D1 自带的 Time Travel
// （免费版可回到 7 天内任意分钟，付费版 30 天），不在 Cron 里做随数据量增长的全库导出。Workers 免费版建议 time-travel，见 docs/env.md。
export function logicalBackupEnabled(env: Pick<Env, 'D1_BACKUP_MODE'>) {
  return (env.D1_BACKUP_MODE ?? 'r2').trim().toLowerCase() !== 'time-travel'
}

// 每个任务单独返回一个 Promise，交给 ctx.waitUntil；同一次调用里的多个任务并发执行
export function runCronTasks(env: Env, tasks: readonly CronTask[]): Promise<unknown>[] {
  const pending: Promise<unknown>[] = []
  const has = (task: CronTask) => tasks.includes(task)
  // 维护类任务合成一次 runScheduledMaintenance：同一调用里顺序执行，和拆分前一致
  if (has('jobs') || has('sweep') || has('media')) {
    pending.push(runScheduledMaintenance(env, { jobSweep: has('jobs'), fullSweep: has('sweep'), mediaSweep: has('media') }))
  }
  if (has('notify')) pending.push(runNotificationCron(env))
  if (has('health')) pending.push(runHealthCheck(env).catch((error) => console.error('[alert] health check failed', error)))
  if (has('backup') && logicalBackupEnabled(env)) {
    pending.push(runDailyBackup(env).catch((error) => console.error('[alert] d1 backup failed', error)))
  }
  return pending
}
