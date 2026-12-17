import { expect, test } from '@playwright/test'
import { site } from '#/config/site'
import { content, devLogin, uniqueEmail } from './helpers'

// 可选的开发者 API Key / Remote MCP 底座默认关闭（site.apiKeys.enabled、site.mcp.enabled = false）：
// 经完整 Worker 入口（src/server.ts）访问时 /mcp 仍是 404 页面，/api/v1 与 Key 管理接口和未知 /api 一样 404，设置页没有 API Key 面板
test('开发者 API 默认关闭：/mcp 是 404 页面，/api/v1 与 Key 管理接口 404，设置页不显示 API Key 面板', async ({ page, request }) => {
  test.skip(site.apiKeys.enabled || site.mcp.enabled, '站点已开启开发者 API，默认关闭的断言不适用')

  const mcpGet = await request.get('/mcp')
  expect(mcpGet.status()).toBe(404)
  expect(mcpGet.headers()['content-type']).toContain('text/html')
  expect(mcpGet.headers()['allow']).toBeUndefined()
  // POST 和任何未知页面路径一样交给页面渲染（只接受 HTML，开发服务器回 406），不会进 MCP 协议层
  const rpc = {
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    data: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  }
  const mcpPost = await request.post('/mcp', rpc)
  const pagePost = await request.post('/zz-unknown-page', rpc)
  expect(mcpPost.status()).toBe(pagePost.status())
  expect(await mcpPost.text()).toBe(await pagePost.text())
  expect(await mcpPost.text()).not.toContain('jsonrpc')

  const unknown = await request.get('/api/zz-unknown')
  expect(unknown.status()).toBe(404)
  const v1 = await request.get('/api/v1/account/status', { headers: { authorization: `Bearer ${site.apiKeys.prefix}${'A'.repeat(43)}` } })
  expect(v1.status()).toBe(404)
  expect(await v1.json()).toEqual(await unknown.json())

  await devLogin(page.request, uniqueEmail('devapi-off'))
  expect((await page.request.get('/api/account/api-keys')).status()).toBe(404)
  await page.goto('/dashboard/settings')
  await expect(page.getByRole('heading', { name: content.en.settings.redeemTitle })).toBeVisible()
  await expect(page.getByTestId('api-keys-card')).toHaveCount(0)
})
