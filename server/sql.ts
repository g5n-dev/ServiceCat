import { execFile } from 'node:child_process'
import { lstatSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Capability } from '../shared.ts'
import { lookupQuery, sqlSyntax } from '../sqlLookup.ts'
import { ToolError } from './connections.ts'

const sourceName = /^[A-Za-z][\w-]{0,63}$/
export function sqlSources(dir: string) {
  try {
    if (lstatSync(dir).isDirectory())
      return readdirSync(dir, { withFileTypes: true })
        .filter((file) => file.isFile() && file.name.endsWith('.sqlite'))
        .map((file) => file.name.slice(0, -7))
        .filter((name) => sourceName.test(name))
        .sort()
  } catch {
    /* Missing or unreadable sources are never advertised. */
  }
  return []
}

export function validateSql(cap: Capability) {
  if (!cap.source || !sourceName.test(cap.source)) throw new ToolError('请填写有效的 SQL 数据源别名')
  if (cap.url || cap.connectionId || cap.method || cap.tool || cap.secret)
    throw new ToolError('SQL 仅使用租户数据源，不能附带网络地址或凭据')
  try {
    return lookupQuery(cap.query)
  } catch {
    throw new ToolError(sqlSyntax)
  }
}

export function prepareSql(cap: Capability, input: Record<string, unknown>) {
  const { sql, params } = validateSql(cap)
  const bindings: Record<string, string | number> = {}
  for (const key of params) {
    const value = Object.hasOwn(input, key) ? input[key] : undefined
    if (
      !(typeof value === 'string' && value.trim()) &&
      !(typeof value === 'number' && Number.isFinite(value))
    )
      throw new ToolError('缺少参数 · ' + key)
    bindings[':' + key] = value as string | number
  }
  return { sql, bindings }
}

type Lookup = ReturnType<typeof prepareSql>
type Result = { rows: Record<string, unknown>[]; message?: string }
let running = 0
const worker = fileURLToPath(new URL('./sqlQuery.mjs', import.meta.url))

// SQLite's synchronous API cannot be interrupted on the event loop. Isolate
// each bounded read and kill it on cancellation or a deadline.
export async function sqlLookup(
  dir: string | undefined,
  cap: Capability,
  lookup: Lookup,
  signal: AbortSignal,
) {
  if (!dir || !cap.source || !sourceName.test(cap.source)) throw new ToolError('本租户未挂载此 SQL 数据源')
  signal.throwIfAborted()
  if (running >= 4) throw new ToolError('SQL 查询繁忙，请稍后重试', false, true)
  const data = JSON.stringify({ file: join(dir, cap.source + '.sqlite'), ...lookup })
  if (Buffer.byteLength(data) > 131072) throw new ToolError('SQL 请求超过 128 KiB')
  return new Promise<Result>((resolve, reject) => {
    const processHandle = execFile(
      process.execPath,
      ['--no-warnings', '--max-old-space-size=64', worker],
      { signal, killSignal: 'SIGKILL', timeout: cap.timeoutMs, env: {}, maxBuffer: 262144 },
      (error, stdout) => {
        if (!error) {
          try {
            return resolve(JSON.parse(stdout))
          } catch {
            /* malformed output */
          }
        }
        reject(new ToolError('SQL 查询失败，请核对数据源、表、字段和返回大小'))
      },
    )
    running++
    processHandle.once('close', () => {
      running--
    })
    // Early cancellation can close the pipe before the write completes.
    processHandle.stdin?.on('error', () => {}).end(data)
  })
}
