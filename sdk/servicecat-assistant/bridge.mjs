// stdio-only MCP. Loading the plugin performs no network activity.
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { proposalSchema, validateProposal } from './proposal.mjs'

const trusted = process.env.SERVICECAT_TRUSTED_ORIGIN
const sessions = new Map()
const maxBytes = 512 * 1024
const decoder = new TextDecoder('utf-8', { fatal: true })
const tools = [
  {
    name: 'read_request',
    description:
      'Only for a human-initiated /servicecat:configure command. Read one paired ServiceCat request.',
    inputSchema: {
      type: 'object',
      properties: { pairing: { type: 'string', pattern: '^[A-Za-z0-9_-]+$', maxLength: 2048 } },
      required: ['pairing'],
      additionalProperties: false,
    },
  },
  {
    name: 'propose',
    description: 'Return one draft for human review after read_request. Never applies changes.',
    inputSchema: {
      type: 'object',
      properties: { handle: { type: 'string' }, proposal: proposalSchema },
      required: ['handle', 'proposal'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false },
  },
]

function exact(obj, keys) {
  return (
    obj &&
    typeof obj === 'object' &&
    Object.keys(obj).length === keys.length &&
    keys.every((k) => Object.hasOwn(obj, k))
  )
}

class Failure extends Error {}
function pairingData(pairing) {
  if (typeof pairing !== 'string' || !/^[A-Za-z0-9_-]{1,2048}$/.test(pairing)) throw new Failure()
  const bytes = Buffer.from(pairing, 'base64url')
  if (bytes.toString('base64url') !== pairing) throw new Failure()
  const data = JSON.parse(decoder.decode(bytes))
  if (!exact(data, ['base', 'code'])) throw new Failure()
  const { base, code } = data
  if (
    typeof base !== 'string' ||
    typeof code !== 'string' ||
    !/^[a-zA-Z0-9_-]{43}$/.test(code) ||
    /^sk-sp-/i.test(code)
  )
    throw new Failure()
  const url = new URL(base)
  // Raw equality excludes credentials, encoded path aliases, dot segments, queries and fragments.
  if (
    url.origin + url.pathname !== base ||
    !/^\/(?:t\/[a-z][a-z0-9-]{1,30}[a-z0-9]\/)?api\/copilot\/bridge$/.test(url.pathname)
  )
    throw new Failure()
  const local =
    url.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
    Number(url.port) > 0
  // The trusted origin must be configured outside the pairing, before launching Claude Code.
  const remote = url.protocol === 'https:' && url.origin === trusted && !url.hostname.includes('*')
  if (!local && !remote)
    throw new Failure('地址未授权。仅允许带端口的本机 HTTP 或启动 Claude Code 前独立指定的可信 HTTPS 站点。')
  return { url, code }
}

function post({ url, code }, payload) {
  const body = JSON.stringify(payload)
  if (Buffer.byteLength(body) > maxBytes) throw new Failure()
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http
    const req = transport.request(
      url,
      {
        method: 'POST',
        agent: false,
        rejectUnauthorized: true,
        ...(url.hostname === 'localhost' && url.protocol === 'http:' ? { hostname: '127.0.0.1' } : {}),
        headers: {
          Host: url.host,
          Authorization: 'Bearer ' + code,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        signal: AbortSignal.timeout(10000),
      },
      (res) => {
        // Native http(s) never follows a Location header. Do not forward upstream errors to the model.
        res.on('error', reject)
        if (res.statusCode !== 200 || Number(res.headers['content-length']) > maxBytes) {
          reject(new Failure('工作台拒绝了请求。请检查配对是否过期或已被使用。'))
          res.destroy()
          return
        }
        let size = 0
        const chunks = []
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > maxBytes) {
            reject(new Failure())
            res.destroy()
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => {
          try {
            resolve(JSON.parse(decoder.decode(Buffer.concat(chunks))))
          } catch {
            reject(new Failure())
          }
        })
      },
    )
    req.on('error', reject)
    req.end(body)
  })
}

function checkText(text, target) {
  if (
    text.includes(target.code) ||
    /(?:sk-sp-|sk-(?:ant-)?[\w.-]{8,}|(?:LTAI|AKIA|ghp_|github_pat_)[\w-]{12,}|Bearer\s+\S{6,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i.test(
      text,
    ) ||
    /(?:api[-_ ]?key|access[-_ ]?(?:key|token)|secret|password|authorization|token|servicecat_session[\w-]*|密钥|密码|配对码)["']?\s*[:=：]\s*["']?[^\s"',}]{4,}/i.test(
      text,
    ) ||
    /(?:open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=)\S+/i.test(
      text,
    )
  ) {
    throw new Failure('内容疑似包含凭据，已停止。请在工作台移除敏感信息后重新配对。')
  }
}

async function invoke({ name, arguments: args }) {
  const now = Date.now()
  for (const [id, s] of sessions) if (s.until <= now) sessions.delete(id)
  if (name === 'read_request' && exact(args, ['pairing'])) {
    const target = pairingData(args.pairing)
    const result = await post(target, { action: 'read' })
    if (
      typeof result?.prompt !== 'string' ||
      !result.prompt.trim() ||
      result.prompt.length > 1200 ||
      typeof result.lang !== 'string' ||
      !['zh-CN', 'en'].includes(result.lang) ||
      typeof result.context !== 'string' ||
      result.context.length > 160
    )
      throw new Failure()
    const { prompt, lang, context } = result
    const handle = randomBytes(20).toString('base64url')
    const data = { handle, prompt, lang, context }
    checkText(prompt, target)
    checkText(context, target)
    if (JSON.stringify(data).includes(args.pairing)) throw new Failure()
    if (sessions.size >= 8) sessions.delete(sessions.keys().next().value)
    sessions.set(handle, { ...target, pairing: args.pairing, until: now + 5 * 60 * 1000 })
    return data
  }
  if (name === 'propose' && exact(args, ['handle', 'proposal'])) {
    const target = sessions.get(args.handle)
    if (!target) throw new Failure('请先在本次会话中读取有效请求。')
    const proposal = args.proposal
    if (!validateProposal(proposal)) throw new Failure('建议格式不符合要求，请按工具声明检查字段。')
    if (proposal.summary.includes(target.pairing) || proposal.summary.includes(args.handle))
      throw new Failure()
    checkText(proposal.summary, target)
    sessions.delete(args.handle)
    const result = await post(target, { action: 'propose', proposal })
    if (result?.ok !== true) throw new Failure()
    return { ok: true }
  }
  throw new Failure()
}

function write(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}
let initialized = false
async function handle(line) {
  let request
  try {
    request = JSON.parse(decoder.decode(line))
  } catch {
    return
  }
  // Never execute notifications as tools.
  if (request?.jsonrpc !== '2.0' || !(typeof request.id === 'string' || Number.isSafeInteger(request.id)))
    return
  const { id, method, params } = request
  const reply = (result) => write({ jsonrpc: '2.0', id, result })
  if (method === 'initialize') {
    const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
    initialized = true
    sessions.clear()
    return reply({
      protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'servicecat', version: '1.0.0' },
    })
  }
  if (method === 'ping') return reply({})
  if (initialized && method === 'tools/list') return reply({ tools })
  if (initialized && method === 'tools/call') {
    try {
      const data = await invoke(params)
      return reply({ content: [{ type: 'text', text: JSON.stringify(data) }] })
    } catch (e) {
      const text =
        (e instanceof Failure && e.message) || '配对无效、连接失败或响应格式错误，请检查工作台并重新配对。'
      return reply({ isError: true, content: [{ type: 'text', text }] })
    }
  }
  write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
}

// Split lines before decoding so UTF-8 can cross pipe chunks. Drop oversized
// messages through the next newline, without consuming unbounded memory.
let parts = [],
  size = 0
for await (const chunk of process.stdin) {
  let i = 0
  while (i < chunk.length) {
    const end = chunk.indexOf(10, i)
    const piece = chunk.subarray(i, end === -1 ? chunk.length : end)
    size += piece.length
    if (size <= maxBytes) parts.push(piece)
    if (end === -1) break
    if (size <= maxBytes) await handle(Buffer.concat(parts))
    else write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request too large' } })
    parts = []
    size = 0
    i = end + 1
  }
}
