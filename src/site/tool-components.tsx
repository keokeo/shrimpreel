// 站点层：工具页里真正干活的交互组件，键 = src/site/tool-registry.ts 里工具的 slug。
// 工具页（src/components/ToolPage.tsx）在 H1 和直接答案下面渲染它；没登记的工具只显示说明、规格、FAQ 和相关工具。
// 组件里的文案同样要有 en 和 zh 两份（放在 src/content/<locale>.ts），不要写死字符串。
//
// 例：
//   import { PhotoToDance } from '#/components/PhotoToDance'
//   export const toolComponents: ToolComponentMap = { 'photo-to-dance-video': PhotoToDance }
import type { ComponentType } from 'react'

export type ToolComponentMap = Readonly<Record<string, ComponentType<{ slug: string }>>>

export const toolComponents: ToolComponentMap = {}
