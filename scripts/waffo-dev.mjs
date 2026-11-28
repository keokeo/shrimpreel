// 沿用本地 SITE_URL 的端口，避免收银台付款后回到另一个开发服务。
import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const varsFile = new URL('../.dev.vars', import.meta.url)
const localVars = existsSync(varsFile) ? readFileSync(varsFile, 'utf8') : ''
const configuredUrl = localVars.match(/^\s*SITE_URL\s*=\s*(.*?)\s*$/m)?.[1].replace(/^["']|["']$/g, '')
const url = new URL(configuredUrl || 'http://127.0.0.1:3000')
if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
  throw new Error('Waffo 本地测试需要将 .dev.vars 的 SITE_URL 设为 http://127.0.0.1:<端口> 或 http://localhost:<端口>')
}
const child = spawn(process.execPath, [
  fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url)),
  'dev', '--port', url.port || '80', '--strictPort', '--host', '127.0.0.1',
], {
  stdio: 'inherit',
  env: { ...process.env, SANDBOX_PAYMENT_PROVIDER: 'waffo', SANDBOX_SITE_URL: url.origin },
})
child.on('error', () => { process.exitCode = 1 })
child.on('exit', (code) => { process.exitCode = code ?? 1 })
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
