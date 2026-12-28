import { Router } from 'express'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { State } from '../../shared.ts'
import { providerForFamily, type MatrixBinding, type MatrixBindingRole, type ModelConfig } from '../../models.ts'
import { loadLeaderboardMatrix } from './leaderboardMatrix.ts'

const bindingBody = z.strictObject({
  dirId: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(128).optional(),
  baseUrl: z.string().trim().max(512).optional(),
  role: z.enum(['agent', 'simulator']).optional(),
  hasKey: z.boolean().optional(),
})

type LeaderboardDeps = {
  state: State
  commitConfig: (stage: () => void) => void
  emit: (type: string, sessionId: string, data: Record<string, unknown>) => void
}

/**
 * τ² core leaderboard routes.
 *
 * The matrix projection is read-only; `/bindings` persists the operator's
 * local deployment mapping. A saved binding drives a ModelConfig in
 * `state.models` so the entry is selectable in race/agent/simulator flows.
 * Real-connected state is never recorded here: it is set only after a real
 * probe succeeds through the existing model gateway.
 */
export function createLeaderboardRoutes({ state, commitConfig, emit }: LeaderboardDeps) {
  const router = Router()

  function matrix() {
    return loadLeaderboardMatrix()
  }

  function bindings(): MatrixBinding[] {
    return state.matrixBindings ?? []
  }

  router.get('/leaderboard', (_req, res) => {
    try {
      const matrixData = matrix()
      const byDir = new Map(bindings().map((b) => [b.dirId, b]))
      res.json({
        ...matrixData,
        primary: matrixData.primary.map((entry) => ({
          ...entry,
          binding: byDir.get(entry.dirId) ?? null,
        })),
      })
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'leaderboard unavailable' })
    }
  })

  router.post('/bindings', (req, res) => {
    const parsed = bindingBody.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'invalid binding' })
      return
    }
    const { dirId, model, baseUrl, role, hasKey } = parsed.data

    const matrixData = matrix()
    const entry = matrixData.primary.find((e) => e.dirId === dirId)
    if (!entry) {
      res.status(404).json({ error: 'leaderboard entry not found' })
      return
    }

    // Official API ID when present; otherwise the operator must supply one.
    const modelId = (model ?? entry.apiModel ?? '').trim()
    if (!modelId) {
      res.status(400).json({ error: '该条目未公开 API 模型 ID，需用户填写模型 ID' })
      return
    }
    const resolvedBaseUrl = (baseUrl ?? '').trim()
    const resolvedRole: MatrixBindingRole = role ?? 'agent'

    const existing = bindings().find((b) => b.dirId === dirId)
    const provider = providerForFamily(entry.adapter.family)
    // The deterministic adapter's LLM user currently speaks chat/completions.
    // Vertex native is a valid agent transport, but saving it as a simulator
    // would only fail later in the resolver; reject before creating state.
    if (provider === 'vertex' && resolvedRole === 'simulator') {
      res.status(409).json({ error: 'Vertex 原生模型当前仅支持客服 Agent；官方用户模拟器请绑定 GPT-5.2' })
      return
    }

    const stage = () => {
      const modelIdKey = existing?.modelId ?? randomUUID()
      const savedModel = state.models.find((m) => m.id === modelIdKey)
      const config: ModelConfig = {
        id: modelIdKey,
        name: entry.displayName ?? dirId,
        provider,
        model: modelId,
        kind: 'chat',
        baseUrl: resolvedBaseUrl,
        active: true,
        hasKey: hasKey ?? savedModel?.hasKey ?? false,
        timeoutMs: 20000,
        maxTokens: 1024,
        stream: true,
      }
      state.models = [
        ...state.models.filter((m) => m.id !== modelIdKey),
        config,
      ]
      const binding: MatrixBinding = {
        dirId,
        displayName: entry.displayName,
        family: entry.adapter.family,
        modelId: modelIdKey,
        model: modelId,
        baseUrl: resolvedBaseUrl,
        role: resolvedRole,
        hasKey: config.hasKey,
        savedAt: Date.now(),
      }
      state.matrixBindings = [...bindings().filter((b) => b.dirId !== dirId), binding]
      emit('tau2.binding.saved', '', {
        dirId,
        modelId: modelIdKey,
        provider,
        model: modelId,
        role: resolvedRole,
        family: entry.adapter.family,
      })
    }

    try {
      commitConfig(stage)
      const binding = bindings().find((b) => b.dirId === dirId)
      res.json(binding)
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'binding save failed' })
    }
  })

  router.delete('/bindings/:dirId', (req, res) => {
    const { dirId } = req.params
    const existing = bindings().find((b) => b.dirId === dirId)
    if (!existing) {
      res.status(404).json({ error: 'binding not found' })
      return
    }
    const stage = () => {
      state.models = state.models.filter((m) => m.id !== existing.modelId)
      state.matrixBindings = bindings().filter((b) => b.dirId !== dirId)
      emit('tau2.binding.removed', '', { dirId, modelId: existing.modelId })
    }
    commitConfig(stage)
    res.json({ ok: true })
  })

  return { router, close() {} }
}
