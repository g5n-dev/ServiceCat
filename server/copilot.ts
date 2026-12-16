import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { generationFields, generationUsage, type Generate } from '../models.ts'
import { measureTokens } from './tokenMeter.ts'
import type { TokenCounts } from '../usage.ts'
import type { createAuth } from './auth.ts'
import type { openStore } from './store.ts'
import {
  dashboardAllowed,
  localCopilot,
  copilotInstruction,
  copilotSchema,
  type CopilotProposal,
} from '../copilot.ts'

const lifetime = 5 * 60_000
const digest = (code: string) => createHash('sha256').update(code).digest('hex')
const handle = z.strictObject({ id: z.uuid() })
const copilotInput = z.strictObject({
  prompt: z.string().trim().min(1).max(1200),
  lang: z.enum(['zh-CN', 'en']),
  context: z.string().trim().max(160),
})
const suggest = copilotInput.extend({ modelId: z.string().min(1).max(128) })
const command = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read') }),
  z.strictObject({ action: z.literal('propose'), proposal: copilotSchema }),
])

function checkText(value: string) {
  if (
    /(?:^|[^\w-])(?:sk-[\w.-]{6,}|(?:LTAI|AKIA|ghp_|github_pat_)[\w-]{12,}|Bearer\s+\S{6,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|[\w-]{43}(?![\w-]))/i.test(
      value,
    ) ||
    /(?:api[-_ ]?key|access[-_ ]?(?:key|token)|secret|password|authorization|token|servicecat_session[\w-]*|密钥|密码|配对码)["']?\s*[:=：]\s*["']?[^\s"',}]{4,}/i.test(
      value,
    ) ||
    /(?:open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/|qyapi\.weixin\.qq\.com\/cgi-bin\/webhook\/send\?key=)\S+/i.test(
      value,
    )
  )
    throw Error('请勿提供密钥或凭据')
}

function checkProposal(proposal: CopilotProposal) {
  checkText(proposal.summary)
  for (const item of proposal.changes) checkText(item.key + '=' + item.value)
}

type Pair = {
  role: string
  id: string
  expiresAt: number
  valid: () => boolean
  expire: NodeJS.Timeout
  unsubscribe: () => void
  waiting?: { hash: string; input: z.infer<typeof copilotInput>; read?: boolean }
  proposal?: CopilotProposal
  submitting?: boolean
  usage?: TokenCounts
}

export function createCopilot(
  store: ReturnType<typeof openStore>,
  auth: ReturnType<typeof createAuth>,
  generate: Generate,
) {
  const router = Router()
  const pairs = new Map<string, Pair>()
  const codes = new Map<string, string>()
  const pending = new Set<AbortController>()
  let closed = false

  function remove(owner: string) {
    const pair = pairs.get(owner)
    if (!pair) return
    pairs.delete(owner)
    if (pair.waiting) codes.delete(pair.waiting.hash)
    clearTimeout(pair.expire)
    pair.unsubscribe()
  }

  function active(owner: string) {
    const pair = pairs.get(owner)
    if (!pair) return
    // Account changes notify onRevoke. Session expiry and logout are specific to the issuing browser.
    if (Date.now() >= pair.expiresAt || !pair.valid()) {
      remove(owner)
      return
    }
    return pair
  }

  router.post('/pair', (req, res) => {
    const input = copilotInput.parse(req.body)
    checkText(input.prompt)
    checkText(input.context)
    const owner = res.locals.user.id
    if (pairs.size >= 64 && !pairs.has(owner)) {
      for (const user of pairs.keys()) active(user)
      if (pairs.size >= 64) return res.status(429).json({ error: '配对数量已达上限，请稍后再试' })
    }
    remove(owner)
    const code = randomBytes(32).toString('base64url')
    const id = randomUUID()
    const expiresAt = Date.now() + lifetime
    const hash = digest(code)
    const dispose = () => remove(owner)
    pairs.set(owner, {
      role: res.locals.user.role,
      id,
      expiresAt,
      valid: auth.sessionGuard(req),
      expire: setTimeout(dispose, lifetime).unref(),
      unsubscribe: auth.onRevoke(owner, dispose),
      waiting: { hash, input },
    })
    codes.set(hash, owner)
    res.json({ id, expiresAt, code })
  })

  router.post(['/status', '/cancel'], (req, res) => {
    const { id } = handle.parse(req.body)
    const owner = res.locals.user.id
    const pair = active(owner)
    if (!pair || pair.id !== id) return res.status(404).json({ error: '配对已失效，请重新配对' })
    if (req.path.toLowerCase().replace(/\/$/, '') === '/cancel') {
      remove(owner)
      return res.json({ ok: true })
    }
    res.json(
      pair.proposal
        ? { status: 'ready', proposal: pair.proposal, usage: pair.usage }
        : { status: pair.waiting?.read ? 'read' : 'waiting' },
    )
  })

  // No cookie authorizes this endpoint. There is no route from a bridge message to a config write.
  async function bridge(req: Request, res: Response) {
    const code = /^Bearer ([\w-]{43})$/i.exec(req.get('authorization') ?? '')?.[1]
    const owner = code && codes.get(digest(code))
    const pair = owner ? active(owner) : undefined
    if (!pair?.waiting || pair.submitting) return res.status(401).json({ error: '配对码无效或已过期' })
    const data = command.parse(req.body)
    if (data.action === 'read') {
      pair.waiting.read = true
      return res.json(pair.waiting.input)
    }
    if (!dashboardAllowed(data.proposal, pair.role))
      return res.status(403).json({ error: '没有此操作的权限' })
    checkProposal(data.proposal)
    if (JSON.stringify(data.proposal).includes(code!)) throw Error('请勿提供密钥或凭据')
    // The pairing protocol sees only the shared request and the returned
    // proposal, never the private client's hidden conversation or API key.
    // Reserve this receipt before awaiting the tokenizer. A rejected write
    // must leave the same receipt retryable without adding a second event.
    pair.submitting = true
    try {
      const usage = await measureTokens([JSON.stringify(pair.waiting.input)], JSON.stringify(data.proposal))
      if (!owner || active(owner) !== pair || closed)
        return res.status(401).json({ error: '配对码无效或已过期' })
      store.commitConfig(() =>
        store.emit('model.completed', '', {
          scene: 'copilot',
          modelId: 'personal-token-plan',
          model: '阿里云 Token Plan',
          personalPlan: true,
          inputTokens: usage.input,
          outputTokens: usage.output,
          totalTokens: usage.total,
          estimatedTokens: usage.estimated,
        }),
      )
      codes.delete(pair.waiting.hash)
      delete pair.waiting
      pair.usage = usage
      pair.proposal = data.proposal
      res.json({ ok: true })
    } finally {
      pair.submitting = false
    }
  }

  router.post('/suggest', async (req, res) => {
    const { modelId, ...input } = suggest.parse(req.body)
    checkText(input.prompt)
    checkText(input.context)
    const model = store.state.models.find((m) => m.active && m.kind === 'chat')
    if (!model) throw Error('请先在模型接入中启用对话模型')
    if (model.id !== modelId) throw Error('模型配置已变化，请刷新后重新确认')
    const host = URL.parse(model.baseUrl)?.hostname.replace(/\.$/, '')
    if (!host || host.startsWith('token-plan.') || host === 'coding.dashscope.aliyuncs.com')
      throw Error('请使用百炼按量付费端点和标准 API Key')
    if (pending.size >= 2) return res.status(429).json({ error: 'AI 正在分析，请稍后重试' })
    const controller = new AbortController()
    const abort = () => controller.abort()
    const unsubscribe = auth.onRevoke(res.locals.user.id, abort)
    pending.add(controller)
    res.once('close', abort)
    try {
      const start = Date.now()
      const local = model.provider === 'ollama' ? localCopilot(input.prompt) : undefined
      const result = await generate({
        modelId,
        ollamaSchema: local?.format,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45000)]),
        onToken: () => {},
        messages: [
          { role: 'system', content: local?.instruction ?? copilotInstruction },
          { role: 'user', content: JSON.stringify(input) },
        ],
      })
      if (closed || controller.signal.aborted) throw Error()
      store.emit('model.completed', '', {
        modelId,
        model: model.model,
        ...generationFields(model.provider, result),
        durationMs: result.modelDurationMs ?? Date.now() - start,
        scene: 'copilot',
      })
      store.save()
      if (
        auth.identify(req)?.id !== res.locals.user.id ||
        !store.state.models.some(
          (m) =>
            m.active &&
            m.id === model.id &&
            m.provider === model.provider &&
            m.model === model.model &&
            m.baseUrl === model.baseUrl,
        )
      )
        throw Error()
      if (result.text.length > 32_768) throw Error()
      const json = result.text.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')
      const proposal = copilotSchema.parse(JSON.parse(json))
      if (!dashboardAllowed(proposal, res.locals.user.role))
        return res.status(403).json({ error: '没有此操作的权限' })
      if (local && !local.accepts(proposal)) throw Error()
      checkProposal(proposal)
      res.json({ proposal, model: model.name, usage: generationUsage(result) })
    } catch {
      throw Error('模型未返回可用建议，请核对模型连接、额度或重试')
    } finally {
      res.off('close', abort)
      pending.delete(controller)
      unsubscribe()
    }
  })

  return {
    router,
    bridge,
    close() {
      closed = true
      for (const owner of pairs.keys()) remove(owner)
      for (const controller of pending) controller.abort()
    },
  }
}
