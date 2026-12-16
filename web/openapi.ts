/** Import operation metadata locally. Never follow remote references or invoke the described service. */
export interface ImportedOperation {
  name: string
  operationId: string
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  url: string
  description: string
  required: string[]
}

const object = (v: unknown): Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
const text = (v: unknown) => (typeof v === 'string' ? v : '')
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

function serviceURL(item: Record<string, unknown>) {
  const server = object(list(item.servers)[0])
  return text(server.url).replace(
    /\{([^}]+)\}/g,
    (token: string, key: string) => text(object(object(server.variables)[key]).default) || token,
  )
}

export function importOperations(json: string): ImportedOperation[] {
  let doc: Record<string, unknown>
  try {
    doc = object(JSON.parse(json))
  } catch {
    throw new Error('无法解析 JSON，请检查文件内容。')
  }
  if (!text(doc.openapi).startsWith('3.')) throw new Error('请使用 OpenAPI 3.x 格式的 JSON 文档。')
  const operations: ImportedOperation[] = []
  for (const [path, entry] of Object.entries(object(doc.paths))) {
    if (!path.startsWith('/') || path.startsWith('//')) continue
    const endpoint = object(entry)
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const operation = object(endpoint[method.toLowerCase()])
      if (!Object.keys(operation).length || operation.$ref) continue
      const base = serviceURL(operation) || serviceURL(endpoint) || serviceURL(doc)
      const required = [...list(endpoint.parameters), ...list(operation.parameters)]
        .map(object)
        .filter((p) => p.required)
        .map((p) => text(p.name))
        .filter(Boolean)
      const operationId = text(operation.operationId)
      operations.push({
        method,
        path,
        name: text(operation.summary) || operationId || `${method} ${path}`,
        operationId,
        description: text(operation.description) || text(operation.summary),
        url: base.replace(/\/+$/, '') + path,
        required: [...new Set(required)],
      })
    }
  }
  if (!operations.length) throw new Error('文档中未找到可导入的 GET、POST、PUT、PATCH 或 DELETE 操作。')
  return operations
}
