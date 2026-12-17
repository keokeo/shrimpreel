// 开发者 API 的前端辅助（共用层，前后端都可引用）：MCP 客户端配置片段与环境变量名，全部从 site 推出，不写死站点名。
import { site } from '#/config/site'

// 品牌名转成 MCP 服务名，如 'Neon Shuffle AI' → 'neon-shuffle-ai'
export function mcpServerSlug(brandName: string = site.brandName) {
  return (
    brandName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'site'
  )
}

// 推荐用户把 Key 放进的环境变量，如 NEON_SHUFFLE_AI_API_KEY
export function apiKeyEnvVar(brandName: string = site.brandName) {
  return `${mcpServerSlug(brandName).replace(/-/g, '_').toUpperCase()}_API_KEY`
}

// Cursor / Claude Code 等客户端的 mcp.json 片段：Key 用环境变量引用，不把明文写进配置文件（容易被提交进仓库）
export function mcpClientConfig(origin: string, brandName: string = site.brandName) {
  return JSON.stringify(
    {
      mcpServers: {
        [mcpServerSlug(brandName)]: {
          type: 'http',
          url: `${origin}/mcp`,
          headers: { Authorization: `Bearer \${env:${apiKeyEnvVar(brandName)}}` },
        },
      },
    },
    null,
    2,
  )
}
