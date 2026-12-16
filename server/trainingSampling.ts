import { createHash, randomUUID } from 'node:crypto'
import type { RequestHandler } from 'express'
import { z } from 'zod'
import { generationFields, type Generate, type Generation, type ModelConfig } from '../models.ts'
import type { createAuth } from './auth.ts'
import type { openStore } from './store.ts'

const request = z.strictObject({
  prompt: z.string().trim().min(1).max(12000),
  modelId: z.string().trim().min(1).max(128),
  count: z.number().int().min(1).max(8),
})
const outputLimit = 512

// Identify the generation settings without exporting the endpoint or credentials.
function policyLabel(m: ModelConfig) {
  const signature = [m.id, m.provider, m.baseUrl, m.model, m.temperature, Math.min(m.maxTokens, outputLimit)]
  const tag = createHash('sha256').update(JSON.stringify(signature)).digest('hex').slice(0, 12)
  return m.provider + '/' + m.model.slice(0, 94) + '@' + tag
}

export function trainingSampling(
  store: ReturnType<typeof openStore>,
  generate: Generate,
  auth: Pick<ReturnType<typeof createAuth>, 'sessionGuard' | 'onRevoke'>,
) {
  let running: AbortController | undefined
  let closed = false
  const sample: RequestHandler = async (req, res) => {
    const user = res.locals.user
    if (user?.role !== 'admin' && user?.role !== 'operator')
      return res.status(403).json({ error: '没有此操作的权限' })
    const { prompt, modelId, count } = request.parse(req.body)
    const model = store.state.models.find((m) => m.id === modelId && m.kind === 'chat' && m.active)
    if (!model) return res.status(409).json({ error: '请选择已启用的对话模型' })
    if (running) return res.status(429).json({ error: '当前工作空间正在采样，请稍后再试' })

    const valid = auth.sessionGuard(req)
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const unsubscribe = auth.onRevoke(user.id, cancel)
    res.once('close', cancel)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120000)])
    const rolloutId = randomUUID()
    const policy = policyLabel(model)
    const responses: string[] = []
    running = controller

    const stop = () => {
      if (res.destroyed) return true
      if (closed || !valid() || controller.signal.aborted) {
        res.status(403).json({ error: '登录已失效，采样已终止' })
      } else if (signal.aborted) {
        res.status(504).json({ error: '采样超时，请减少候选数量' })
      } else if (!model.active || !store.state.models.includes(model)) {
        res.status(409).json({ error: '模型配置已变更，请重新采样' })
      } else return false
      return true
    }

    try {
      // Never call the agent runtime, submit a task, or silently retry. Each draw
      // is billed independently, even if a later draw prevents returning the group.
      for (let index = 0; index < count; index++) {
        if (stop()) return
        const startedAt = performance.now()
        let output: Generation | undefined
        try {
          output = await generate({
            startedAt,
            modelId,
            messages: [{ role: 'user', content: prompt }],
            outputLimit,
            signal,
            onToken() {},
          })
        } catch (error) {
          // Provider errors may contain private input. Only the workspace budget
          // check has a known message and runs before the transport is invoked.
          if (error instanceof Error && error.message === '已达到工作空间设置的模型预算')
            return res.status(409).json({ error: error.message })
        }
        if (!closed) {
          const data = {
            source: 'training.sample',
            scene: 'training',
            modelId,
            model: model.model,
            provider: model.provider,
            rolloutId,
            index,
            durationMs: output?.modelDurationMs ?? Math.round(performance.now() - startedAt),
          }
          store.commitConfig(() => {
            if (output)
              store.emit('model.completed', '', { ...data, ...generationFields(model.provider, output) })
            else store.emit('model.failed', '', data)
          })
        }
        if (stop()) return
        const text = output?.text.trim()
        if (!text || text.length > 12000)
          return res.status(502).json({ error: '采样失败，请检查对话模型和输出长度' })
        responses.push(text)
      }
      res.json({ policy, rolloutId, responses })
    } finally {
      unsubscribe()
      res.off('close', cancel)
      running = undefined
    }
  }
  return Object.assign(sample, {
    close() {
      closed = true
      running?.abort()
    },
  })
}
