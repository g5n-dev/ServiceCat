import { createRequire } from 'node:module'
import type { ValidateFunction } from 'ajv'
import type { Capability } from '../shared.ts'
import { schemaKey, ToolError } from './connections.ts'

const require = createRequire(import.meta.url)
function engine() {
  // Keep prepare() synchronous, including for sandbox and approval checks.
  // Routes that never use a schema don't load the compiler or its formats.
  const { Ajv } = require('ajv') as typeof import('ajv')
  const { default: addFormats } = require('ajv-formats') as typeof import('ajv-formats')
  return addFormats(
    new Ajv({
      strict: false,
      validateFormats: true,
      logger: false,
      ownProperties: true,
      addUsedSchema: false,
    }),
  )
}

export const schemaCacheLimits = { entries: 64, sourceBytes: 512 * 1024 } as const

// Ajv's removeSchema clears its lookup index, but the code generator keeps
// strong references to generated functions. Bound each compiler's lifetime
// independently from the validator LRU, including edits and failed compiles.
// Weak ownership also lets idle workspaces release the compiler before a
// budget is reached. A hot validator can still run without recompilation.
type Compiler = { ajv: ReturnType<typeof engine>; entries: number; bytes: number }
let compiler: WeakRef<Compiler> | undefined
function compilerFor(size: number) {
  let batch = compiler?.deref()
  if (
    !batch ||
    batch.entries >= schemaCacheLimits.entries ||
    batch.bytes + size > schemaCacheLimits.sourceBytes
  ) {
    batch = { ajv: engine(), entries: 0, bytes: 0 }
    compiler = new WeakRef(batch)
  }
  batch.entries++
  batch.bytes += size
  return batch.ajv
}

type Entry = { source: string; validate: ValidateFunction; ref: WeakRef<object>; size: number }
const validators = new WeakMap<object, Entry>()
// The recency list contains only weak references and byte counts. Deleting a
// tenant or abandoning a trial releases even the most recently used validator.
const recent = new Map<WeakRef<object>, number>()
let bytes = 0
function forget(ref: WeakRef<object>) {
  bytes -= recent.get(ref) ?? 0
  recent.delete(ref)
  const key = ref.deref()
  if (key) validators.delete(key)
}

function validator(cap: Capability, source: string) {
  const key = schemaKey(cap)
  const cached = validators.get(key)
  if (cached?.source === source) {
    recent.delete(cached.ref)
    recent.set(cached.ref, cached.size)
    return cached.validate
  }
  if (cached) forget(cached.ref)
  const schema = JSON.parse(source)
  if (schema.$async) throw new ToolError('输入 Schema 不支持异步校验')
  const size = Buffer.byteLength(source)
  const ajv = compilerFor(size)
  let validate: ValidateFunction
  try {
    validate = ajv.compile(schema)
  } finally {
    // Ajv also caches unsuccessful compilations by schema identity.
    ajv.removeSchema(schema)
  }
  if (size <= schemaCacheLimits.sourceBytes) {
    while (recent.size >= schemaCacheLimits.entries || bytes + size > schemaCacheLimits.sourceBytes)
      forget(recent.keys().next().value!)
    const ref = new WeakRef(key)
    recent.set(ref, size)
    bytes += size
    validators.set(key, { source, validate, ref, size })
  }
  return validate
}

export function checkInput(cap: Capability, payload: object) {
  if (!cap.schema?.trim()) return
  try {
    const validate = validator(cap, cap.schema)
    if (!validate(payload)) {
      const details = validate.errors?.map((e) => 'data' + e.instancePath + ' ' + e.message).join(', ')
      throw new ToolError('输入未通过 Schema 校验' + (details ? ' · ' + details : ''))
    }
  } catch (error) {
    if (error instanceof ToolError) throw error
    throw new ToolError('输入 Schema 定义无效')
  }
}
