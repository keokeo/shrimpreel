#!/usr/bin/env node
// 在本机 workerd 里运行一份已构建的 Worker（vite build 产出的 <outDir>/server/wrangler.json），只用于预渲染和本地测量。
// 去掉只有远端实现的 Media Transformations 绑定，其余绑定都由本地 miniflare 模拟，不访问 Cloudflare 账户资源、不发布。
// 临时配置写在系统临时目录（路径改成绝对路径），不会混进要部署的 <outDir>/server。
//
//   node scripts/local-worker.mjs --outDir dist --port 8791 [--upstream https://<site.domain>] [--migrate]
//
// --upstream：让 Worker 看到的请求地址换成该源（例如正式域名），用于核对正式域上的收录头和跳转。
// --migrate：启动前对临时本地 D1 应用 migrations/，供需要访问 /api/me 等数据库接口的浏览器验收使用。
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const TMP_ROOT = resolve(tmpdir())
const WRANGLER_BIN = fileURLToPath(new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url))

export function localWorkerConfig(outDir, dir) {
  const target = resolve(ROOT, outDir)
  if (!target.startsWith(ROOT + sep) && !target.startsWith(TMP_ROOT + sep)) {
    throw new Error(`local-worker: outDir 超出允许目录范围：${outDir}`)
  }
  const serverDir = join(target, 'server')
  const config = JSON.parse(readFileSync(join(serverDir, 'wrangler.json'), 'utf8'))
  delete config.media
  // 正式配置带 custom_domain routes 时，wrangler dev 默认按 http://<route> 注入请求 URL，触发 canonicalSiteRedirect 301 到 https；需要测正式域时由下方 --upstream 显式指定协议和主机
  delete config.routes
  delete config.configPath
  delete config.userConfigPath
  config.main = resolve(serverDir, config.main)
  if (config.assets?.directory) config.assets.directory = resolve(serverDir, config.assets.directory)
  for (const db of config.d1_databases ?? []) db.migrations_dir = join(ROOT, 'migrations')
  const file = join(dir, 'wrangler.local.json')
  writeFileSync(file, JSON.stringify(config, null, 2))
  return file
}

export async function startLocalWorker({ outDir, port = 8791, upstream, inspectorPort, migrate = false, quiet = true }) {
  const numPort = Number(port)
  if (!Number.isInteger(numPort) || numPort < 1 || numPort > 65535) throw new Error(`local-worker: 非法端口号 ${port}`)
  const dir = mkdtempSync(join(tmpdir(), 'sr-local-worker-'))
  const stateDir = join(dir, 'state')
  const config = localWorkerConfig(outDir, dir)
  // 不把账户凭据交给本地 wrangler：确保只跑本地模拟，不会意外连到 Cloudflare 账户
  const childEnv = { ...process.env, CI: '1' }
  delete childEnv.CLOUDFLARE_API_TOKEN
  delete childEnv.CLOUDFLARE_ACCOUNT_ID
  if (migrate) {
    const res = spawnSync(process.execPath, [WRANGLER_BIN, 'd1', 'migrations', 'apply', 'DB', '--local', '-c', config, '--persist-to', stateDir], {
      cwd: dir,
      encoding: 'utf8',
      env: childEnv,
    })
    if (res.status !== 0) {
      rmSync(dir, { recursive: true, force: true })
      throw new Error(`local-worker migrations failed:\n${res.stdout ?? ''}\n${res.stderr ?? ''}`)
    }
  }
  const args = [WRANGLER_BIN, 'dev', '-c', config, '--port', String(numPort), '--ip', '127.0.0.1', '--local', '--persist-to', stateDir, '--show-interactive-dev-session=false']
  if (inspectorPort) args.push('--inspector-port', String(inspectorPort))
  if (upstream) {
    const u = new URL(upstream)
    args.push('--local-upstream', u.host, '--upstream-protocol', u.protocol.replace(':', ''))
  }
  const child = spawn(process.execPath, args, { cwd: dir, stdio: quiet ? ['ignore', 'pipe', 'pipe'] : 'inherit', env: childEnv })
  let log = ''
  child.stdout?.on('data', (chunk) => (log += chunk))
  child.stderr?.on('data', (chunk) => (log += chunk))
  const base = `http://127.0.0.1:${numPort}`
  const stop = () =>
    new Promise((done) => {
      const cleanup = () => {
        rmSync(dir, { recursive: true, force: true })
        done()
      }
      if (child.exitCode !== null) return cleanup()
      child.once('exit', cleanup)
      child.kill('SIGTERM')
    })
  const deadline = Date.now() + 60_000
  for (;;) {
    if (child.exitCode !== null) {
      await stop()
      throw new Error(`wrangler dev exited early:\n${log.slice(-4000)}`)
    }
    try {
      const res = await fetch(`${base}/api/health`)
      if (res.ok) break
    } catch {}
    if (Date.now() > deadline) {
      await stop()
      throw new Error(`wrangler dev did not start:\n${log.slice(-4000)}`)
    }
    await new Promise((r) => setTimeout(r, 300))
  }
  return { base, log: () => log, stop }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2)
  const value = (name, fallback) => {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : fallback
  }
  const worker = await startLocalWorker({
    outDir: value('--outDir', 'dist'),
    port: Number(value('--port', '8791')),
    upstream: value('--upstream'),
    migrate: args.includes('--migrate'),
    quiet: false,
  })
  console.log(`local worker ready at ${worker.base}`)
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => worker.stop().then(() => process.exit(0)))
}
