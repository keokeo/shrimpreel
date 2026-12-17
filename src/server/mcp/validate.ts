// 零依赖确定性 JSON Schema 子集校验器（模板共用层，0 站点耦合）：
// type、required、additionalProperties: false、enum、minLength / maxLength（按 Unicode 码点计）、pattern、
// minimum / maximum、x-minBytes / x-maxBytes（UTF-8 字节数）。不支持 $ref、oneOf 等组合关键字，工具 Schema 也不使用它们。
import type { JsonSchema } from './types'

// tooLarge：违反 x-maxBytes（REST 映射为 413，MCP 仍是 -32602）
export type ValidationResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly message: string; readonly tooLarge?: boolean }

const encoder = new TextEncoder()

export function utf8Bytes(value: string) {
  return encoder.encode(value).byteLength
}

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

function matchesType(schema: JsonSchema, value: unknown) {
  if (!schema.type) return true
  const actual = typeOf(value)
  if (schema.type === 'number') return actual === 'number' || actual === 'integer'
  return actual === schema.type
}

const TOO_LARGE = ' UTF-8 bytes (too large)'

function check(schema: JsonSchema, value: unknown, path: string): string | null {
  if (!matchesType(schema, value)) return `${path} must be of type ${schema.type}`
  if (schema.enum && !schema.enum.includes(value as string | number | boolean)) {
    return `${path} must be one of: ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`
  }
  if (typeof value === 'string') {
    const length = [...value].length
    if (schema.minLength !== undefined && length < schema.minLength) return `${path} must be at least ${schema.minLength} characters`
    if (schema.maxLength !== undefined && length > schema.maxLength) return `${path} must be at most ${schema.maxLength} characters`
    const minBytes = schema['x-minBytes']
    const maxBytes = schema['x-maxBytes']
    if (minBytes !== undefined || maxBytes !== undefined) {
      const bytes = utf8Bytes(value)
      if (minBytes !== undefined && bytes < minBytes) return `${path} must be at least ${minBytes} UTF-8 bytes`
      if (maxBytes !== undefined && bytes > maxBytes) return `${path} must be at most ${maxBytes}${TOO_LARGE}`
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) return `${path} does not match the required pattern`
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return `${path} must be a finite number`
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be >= ${schema.minimum}`
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be <= ${schema.maximum}`
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      const error = check(schema.items, value[i], `${path}[${i}]`)
      if (error) return error
    }
  }
  if (schema.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const properties = schema.properties ?? {}
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(record, key) || record[key] === undefined) return `${path === '$' ? '' : `${path}.`}${key} is required`
    }
    for (const [key, child] of Object.entries(record)) {
      const childPath = path === '$' ? key : `${path}.${key}`
      if (!Object.hasOwn(properties, key)) {
        if (schema.additionalProperties === false) return `unexpected property ${childPath}`
        continue
      }
      if (child === undefined) continue
      const error = check(properties[key]!, child, childPath)
      if (error) return error
    }
  }
  return null
}

// 校验工具参数：缺省参数视为 {}；只接受 JSON 对象
export function validateArguments(schema: JsonSchema, value: unknown): ValidationResult {
  const args = value === undefined || value === null ? {} : value
  if (typeof args !== 'object' || Array.isArray(args)) return { ok: false, message: 'arguments must be a JSON object' }
  const error = check(schema, args, '$')
  if (!error) return { ok: true, value: args as Record<string, unknown> }
  return error.endsWith(TOO_LARGE) ? { ok: false, message: error, tooLarge: true } : { ok: false, message: error }
}

// tools/list 下发前剥离 x-* 扩展关键字，保证客户端拿到标准 JSON Schema
export function publicSchema(schema: JsonSchema): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key.startsWith('x-')) continue
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(Object.entries(value as Record<string, JsonSchema>).map(([k, v]) => [k, publicSchema(v)]))
    } else if (key === 'items' && value && typeof value === 'object') {
      out.items = publicSchema(value as JsonSchema)
    } else {
      out[key] = value
    }
  }
  return out
}
