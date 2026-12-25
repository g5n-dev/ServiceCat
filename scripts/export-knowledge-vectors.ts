// Explicit offline import only. Never open the application store or send a
// conversation. The operator supplies a separately reviewed vocabulary.
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { normalize } from '../server/knowledgeQuery.ts'
import { privateEncoder } from '../server/knowledgeEmbedding.ts'

export async function exportVectors(
  vocabulary: unknown,
  { endpoint, model, threshold, key }: { endpoint: string; model: string; threshold: number; key?: string },
) {
  if (
    !Array.isArray(vocabulary) ||
    !vocabulary.length ||
    vocabulary.length > 8192 ||
    !vocabulary.every((x) => typeof x === 'string' && normalize(x).length > 0 && normalize(x).length <= 24)
  )
    throw Error('词表需为 1–8192 个词的 JSON 数组，归一化后每词最多 24 个字符')
  if (!model.trim() || !(threshold >= 0.5 && threshold <= 1)) throw Error('请指定模型和 0.5–1 的候选阈值')
  const url = new URL(endpoint)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))
    )
  )
    throw Error('嵌入地址须为 HTTPS 或本机 HTTP，不含凭据、参数和片段')
  const terms = [...new Set(vocabulary.map(normalize))]
  const vectors: Record<string, number[]> = Object.create(null)
  for (let offset = 0; offset < terms.length; offset += 32) {
    const input = terms.slice(offset, offset + 32)
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key && { authorization: 'Bearer ' + key }) },
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
      body: JSON.stringify({ model, input, encoding_format: 'float' }),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw Error('嵌入服务返回 ' + response.status)
    }
    const chunks: Buffer[] = []
    let total = 0
    for await (const part of response.body) {
      total += part.byteLength
      if (total > 4 * 1024 * 1024) throw Error('单批响应超过 4 MiB')
      chunks.push(Buffer.from(part))
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !('data' in parsed) ||
      !Array.isArray(parsed.data) ||
      parsed.data.length !== input.length
    )
      throw Error('嵌入返回数量不匹配')
    for (const row of parsed.data) {
      if (
        !row ||
        !Number.isInteger(row.index) ||
        !input[row.index] ||
        vectors[input[row.index]] ||
        !Array.isArray(row.embedding) ||
        row.embedding.length * terms.length > 1_000_000 ||
        !row.embedding.every(Number.isFinite)
      )
        throw Error('词向量编号、取值或大小无效')
      vectors[input[row.index]] = row.embedding
    }
  }
  const result = { version: 1, threshold, vectors }
  if (!privateEncoder(result)) throw Error('词向量维度或取值无效')
  return result
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [input, output] = process.argv.slice(2)
  const {
    SERVICECAT_VECTOR_URL: endpoint,
    SERVICECAT_VECTOR_MODEL: model,
    SERVICECAT_VECTOR_KEY: key,
    SERVICECAT_VECTOR_THRESHOLD: cutoff,
  } = process.env
  if (!input || !output || !endpoint || !model || !cutoff)
    throw Error(
      '请指定词表与输出文件，并设置 SERVICECAT_VECTOR_URL、SERVICECAT_VECTOR_MODEL、SERVICECAT_VECTOR_THRESHOLD',
    )
  const exported = await exportVectors(JSON.parse(readFileSync(input, 'utf8')), {
    endpoint,
    model,
    key,
    threshold: Number(cutoff),
  })
  const json = JSON.stringify(exported)
  if (Buffer.byteLength(json) > 16 * 1024 * 1024) throw Error('向量包超过 16 MiB')
  writeFileSync(output, json, { flag: 'wx', mode: 0o600 })
}
