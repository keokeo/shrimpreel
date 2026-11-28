// scripts/build-release.mjs 的类型声明，供 tests/unit/prerender.test.ts 引用
export function freePort(): Promise<number>
export function assertDistinctAssetPaths(paths?: readonly string[]): void
export function templateHasConsent(template: string): boolean
export function verifyPrerenderedHtml(
  html: string,
  options: { path: string; template: string; nonce: string | undefined; expectedConsent: 'granted' | 'denied' },
): void
export function prerender(outDir: string, options?: { log?: (message: string) => void }): Promise<Array<{ path: string; bytes: number }>>
export function verifyPrerender(outDir: string, options?: { log?: (message: string) => void }): Promise<void>
