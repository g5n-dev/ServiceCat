// Node 22.16+. Upload in order and let the caller decide when to retry.
import { createReadStream, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const bytes = 4 * 1024 * 1024
const count = 1000
function credential({ token, tokenFile }) {
  if (!!token === !!tokenFile) throw new Error('请提供一个接入令牌或令牌文件')
  if (tokenFile) {
    try {
      token = readFileSync(tokenFile, 'utf8').trim()
    } catch {
      throw new Error('无法读取令牌文件')
    }
  }
  if (typeof token !== 'string' || !/^[!-~]{1,4096}$/.test(token)) throw new Error('接入令牌格式无效')
  return token
}

async function* readLines(input) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let pending = ''
  for await (const chunk of input) {
    pending += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let start = 0,
      index
    while ((index = pending.indexOf('\n', start)) !== -1) {
      const line = pending.slice(start, index).replace(/\r$/, '')
      if (line.trim()) yield line
      start = index + 1
    }
    pending = pending.slice(start)
    if (Buffer.byteLength(pending) > bytes) throw new Error('单行日志超过 4 MiB')
  }
  pending += decoder.decode()
  if (pending.trim()) yield pending
}

export function createEvidenceClient({ baseUrl, run, profile, profileId, timeoutMs = 30000, ...auth }) {
  const url = URL.parse(baseUrl)
  if (
    !url ||
    url.username ||
    url.password ||
    /[?#]/.test(baseUrl) ||
    (url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))
  )
    throw new Error('请填写 HTTPS 基础地址，本机回环地址也可使用 HTTP')
  if (typeof run !== 'string' || !run.trim()) throw new Error('请填写实验名称')
  if (profile && profileId) throw new Error('映射配置与配置 ID 只能选一个')
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300000)
    throw new Error('超时应在 1 至 300000 毫秒之间')
  const token = credential(auth)
  const endpoint = url.href.replace(/\/+$/, '') + '/ingest'
  const envelope = { version: 1, run: run.trim(), profile, profileId }

  async function send(source, input, signal) {
    const data = typeof input === 'string' ? { content: input } : { rows: input }
    if (
      typeof input === 'string'
        ? !input.trim()
        : !Array.isArray(input) || input.length < 1 || input.length > count
    )
      throw new Error('请提交非空内容，单批行数不超过 1000')
    return upload(JSON.stringify({ ...envelope, source, ...data }), signal)
  }

  async function upload(body, signal) {
    if (Buffer.byteLength(body) > bytes) throw new Error('单批请求不能超过 4 MiB')
    const timeout = AbortSignal.timeout(timeoutMs)
    const abort = signal ? AbortSignal.any([signal, timeout]) : timeout
    let response, result
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body,
        redirect: 'error',
        signal: abort,
      })
      if (response.ok) result = await response.json()
      else await response.body?.cancel()
    } catch {
      if (signal?.aborted) throw new Error('上传已取消')
      if (timeout.aborted) throw new Error('上传超时')
      throw new Error('接入请求失败，请检查服务地址与响应格式')
    }
    if (!response.ok)
      throw Object.assign(new Error('接入服务返回 HTTP ' + response.status), { status: response.status })
    if (
      !['added', 'updated', 'unchanged'].every(
        (key) => Number.isSafeInteger(result?.[key]) && result[key] >= 0,
      )
    )
      throw new Error('接入服务响应格式无效')
    return result
  }
  async function chunks(input, logs, { batchSize = count, signal, onBatch } = {}) {
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > count)
      throw new Error('每批行数应在 1 至 1000 之间')
    const source = logs ? 'sidecar' : 'sdk'
    const metadata = JSON.stringify({ ...envelope, source })
    const prefix = metadata.slice(0, -1) + (logs ? ',"content":"' : ',"rows":[')
    const separator = logs ? '\\n' : ','
    const suffix = logs ? '"}' : ']}'
    const base = Buffer.byteLength(prefix + suffix)
    const totals = { batches: 0, added: 0, updated: 0, unchanged: 0 }
    let buffer = [],
      size = base
    async function flush() {
      const result = await upload(prefix + buffer.join(separator) + suffix, signal)
      totals.batches++
      for (const key of ['added', 'updated', 'unchanged']) totals[key] += result[key]
      buffer = []
      size = base
      await onBatch?.({ ...totals })
    }
    for await (const row of input) {
      if (!logs && (!row || typeof row !== 'object' || Array.isArray(row))) throw new Error('每行必须为对象')
      // An iterator may reuse its row and nested fields on the next pull.
      // Keep the exact encoded bytes we budgeted for this batch.
      const encoded = JSON.stringify(row)
      if (!logs && !encoded?.startsWith('{')) throw new Error('每行必须为对象')
      const value = logs ? encoded.slice(1, -1) : encoded
      const item = Buffer.byteLength(value)
      if (item + base > bytes) throw new Error('单行请求超过 4 MiB')
      if (buffer.length && size + item + separator.length > bytes) await flush()
      size += item + (buffer.length ? separator.length : 0)
      buffer.push(value)
      if (buffer.length === batchSize) await flush()
    }
    if (buffer.length) await flush()
    if (!totals.batches) throw new Error('没有可上传的数据行')
    return totals
  }
  return {
    ingest: (input, options) => send('sdk', input, options?.signal),
    probe: (row, options) => send('probe', [row], options?.signal),
    batch: (rows, options) => chunks(rows, false, options),
    sidecar: (stream, options) => chunks(readLines(stream), true, { batchSize: 1, ...options }),
  }
}

async function main() {
  let values
  try {
    ;({ values } = parseArgs({
      options: Object.fromEntries(
        ['base-url', 'run', 'profile-id', 'token-file', 'batch-size', 'file'].map((k) => [
          k,
          { type: 'string' },
        ]),
      ),
    }))
  } catch {
    throw new Error('支持参数 --base-url --run --token-file --profile-id --file --batch-size')
  }
  const client = createEvidenceClient({
    baseUrl: values['base-url'],
    run: values.run,
    profileId: values['profile-id'],
    tokenFile: values['token-file'],
  })
  const file = values.file && values.file !== '-'
  const batchSize = values['batch-size'] === undefined ? (file ? count : 1) : Number(values['batch-size'])
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > count)
    throw new Error('每批行数应在 1 至 1000 之间')
  const input = file ? createReadStream(values.file) : process.stdin
  const summary = await client.sidecar(input, { batchSize })
  console.log(JSON.stringify(summary))
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    // OS errors can include the path to a private file. Never print those paths.
    console.error(error?.code ? '读取日志失败，请检查路径和 UTF-8 编码' : error.message)
    process.exitCode = 1
  })
}
