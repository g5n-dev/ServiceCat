import type { Agent } from '../shared.ts'
import type { Generate, Generation, ModelConfig } from '../models.ts'
import type { ModelDecision } from '../conversation.ts'
import { modelRouteIssue } from '../modelRouteRules.ts'
import { ModelError } from './modelError.ts'
import { voiceWindow } from './voiceWindow.ts'

type Route = { models: ModelConfig[]; preferMs: number }

// A stale agent snapshot must never grant permission to send the prompt to
// another endpoint. Revalidate the entire route at dispatch, without filling
// missing slots from the active model or the catalog.
export function modelRoute(agent: Agent, live: Agent | undefined, catalog: ModelConfig[]): Route | undefined {
  const config = agent.modelRoute
  if (
    !config ||
    !live?.enabled ||
    live.id !== agent.id ||
    live.modelId !== agent.modelId ||
    !Array.isArray(config.alternatives) ||
    !Array.isArray(live.modelRoute?.alternatives) ||
    live.modelRoute?.preferMs !== config.preferMs ||
    live.modelRoute.alternatives.length !== config.alternatives.length ||
    config.alternatives.some((id, i) => live.modelRoute!.alternatives[i] !== id)
  )
    return
  const chats = new Map(catalog.filter((m) => m.kind === 'chat').map((m) => [m.id, m]))
  if (modelRouteIssue(agent, chats)) return
  return {
    models: [agent.modelId!, ...config.alternatives].map((id) => chats.get(id)!),
    preferMs: config.preferMs,
  }
}

type Lane = {
  model: ModelConfig
  controller: AbortController
  prefix: string
  buffered?: boolean
  readyMs?: number
  ended?: boolean
  finishedMs?: number
  failed?: boolean
  noResponse?: ModelError['noResponse']
  // A provider can finish while a local tokenizer is still counting.
  receipt?: Generation
  result?: Generation
}
type Hooks = {
  voice?: 'fixed' | readonly number[]
  report: (decision: ModelDecision, selected?: ModelConfig) => void
  discarded: (model: ModelConfig, result: Generation, durationMs: number) => void
  onPending: (capture: () => void) => void
}

// Each provider only sees a copy of the approved prompt. No tool execution,
// session state or draft is fanned out. Completed but unused responses still
// have to be metered. A losing request can ignore abort and even emit late data.
export function raceModels(route: Route, generate: Generate, hooks: Hooks): Generate {
  return (input) =>
    new Promise<Generation>((resolve, reject) => {
      const start = input.startedAt ?? performance.now()
      const elapsed = () => Math.round(performance.now() - start)
      const lanes: Lane[] = route.models.map((model) => ({
        model,
        controller: new AbortController(),
        prefix: '',
      }))
      const primary = lanes[0]
      const ready: Lane[] = []
      let winner: Lane | undefined,
        closed = false
      let timer: NodeJS.Timeout | undefined
      let deadline: number | undefined
      function close() {
        closed = true
        clearTimeout(timer)
        input.signal.removeEventListener('abort', abort)
        for (const lane of lanes) if (!lane.result && !lane.failed) lane.controller.abort()
      }
      function fail(error: unknown) {
        if (closed) return
        close()
        reject(error)
      }
      function abort() {
        fail(input.signal.reason)
      }
      function report(reason: ModelDecision['reason']) {
        const durationMs = elapsed()
        const candidates = lanes.map((lane): ModelDecision['candidates'][number] => ({
          id: lane.model.id,
          name: lane.model.model,
          provider: lane.model.provider,
          status:
            lane === winner ? 'selected' : lane.failed ? 'failed' : lane.receipt ? 'discarded' : 'cancelled',
          durationMs: lane.finishedMs ?? durationMs,
          readyMs: lane.readyMs,
        }))
        for (const lane of lanes)
          if (lane !== winner && lane.receipt)
            hooks.discarded(lane.model, lane.receipt, lane.finishedMs ?? durationMs)
        hooks.report({ preferMs: route.preferMs, durationMs, reason, candidates }, winner?.model)
      }
      function finish(lane: Lane) {
        if (!closed && lane === winner && lane.result) {
          close()
          resolve(lane.result)
        }
      }
      function select(lane: Lane, reason: ModelDecision['reason']) {
        winner = lane
        clearTimeout(timer)
        for (const other of lanes)
          if (other !== lane) {
            other.prefix = ''
            if (!other.result && !other.failed) other.controller.abort()
          }
        report(reason)
        for (const other of lanes) if (other !== lane) other.result = undefined
        if (closed) return
        if (lane.prefix) input.onToken(lane.prefix, lane.buffered ? 'buffered' : 'stream')
        lane.prefix = ''
        if (lane.ended) input.onGenerationEnd?.()
        finish(lane)
      }
      function elect() {
        if (closed || winner) return
        try {
          const first = ready.find((lane) => !lane.failed)
          if (!first) {
            if (lanes.every((lane) => lane.failed)) {
              report('failed')
              // Keep provider messages private. A hard failure in any lane
              // rules out no-response, even if the other lanes timed out.
              const reason = lanes.every((lane) => lane.noResponse)
                ? lanes.some((lane) => lane.noResponse === 'timeout')
                  ? 'timeout'
                  : 'empty'
                : undefined
              fail(new ModelError('候选模型均未返回可用回复', 502, reason))
            }
            return
          }
          if (primary.failed) return select(first, 'fallback')
          if (!route.preferMs) return select(first, 'first')
          if (first !== primary && deadline !== undefined && performance.now() >= deadline)
            return select(first, 'timeout')
          if (primary.readyMs !== undefined) return select(primary, 'primary')
          deadline ??= performance.now() + route.preferMs
          clearTimeout(timer)
          timer = setTimeout(elect, Math.ceil(deadline - performance.now()))
        } catch (error) {
          fail(error)
        }
      }
      function qualify(lane: Lane) {
        if (lane.readyMs !== undefined) return
        lane.readyMs = elapsed()
        ready.push(lane)
        // Launch every configured lane, including with synchronous transports.
        queueMicrotask(elect)
      }
      function token(lane: Lane, part: string, mode?: 'stream' | 'buffered') {
        if (closed || lane.ended || lane.failed || !part || (winner && winner !== lane)) return
        if (lane.buffered) return
        if (winner) return input.onToken(part, mode)
        // Never retain unbounded deltas during a primary preference window.
        // A complete response remains available through the provider result.
        if (mode !== 'stream' || lane.prefix.length + part.length > 4096) {
          lane.prefix = ''
          lane.buffered = true
          return
        }
        lane.prefix += part
        if (lane.readyMs !== undefined) return
        if (
          voiceWindow(lane.prefix, 0, hooks.voice === 'fixed' ? undefined : hooks.voice).batch ||
          (!hooks.voice && lane.prefix.trim().length >= 16)
        )
          qualify(lane)
      }
      async function run(lane: Lane) {
        if (closed) return
        function end(response?: Generation) {
          if (lane.ended) return
          lane.ended = true
          if (closed || (winner && winner !== lane)) return
          if (response?.text.trim()) {
            // JSON providers return a complete snapshot, never a delta. Reveal
            // a bounded snapshot only to the winning text draft before metering.
            if (!hooks.voice && lane.buffered && !winner && response.text.length <= 4096)
              lane.prefix = response.text
            lane.receipt = { ...response, text: '' }
            lane.finishedMs = elapsed()
            if (!winner) qualify(lane)
          }
          if (lane === winner) input.onGenerationEnd?.(response)
        }
        try {
          const result = await generate({
            ...input,
            modelId: lane.model.id,
            messages: input.messages.map((message) => ({ ...message })),
            signal: lane.controller.signal,
            onToken: (part, mode) => token(lane, part, mode),
            onGenerationEnd: end,
          })
          if (closed || (winner && winner !== lane)) return
          end(result)
          if (!result.text.trim()) throw new ModelError('模型返回为空', 502, 'empty')
          lane.receipt = { ...result, text: '' }
          lane.result = result
          lane.finishedMs ??= elapsed()
          if (winner) finish(lane)
          else qualify(lane)
        } catch (error) {
          if (closed || (winner && winner !== lane)) return
          if (winner) return fail(error)
          lane.failed = true
          if (error instanceof ModelError) lane.noResponse = error.noResponse
          lane.prefix = ''
          lane.finishedMs = elapsed()
          queueMicrotask(elect)
        }
      }
      if (input.signal.aborted) return abort()
      input.signal.addEventListener('abort', abort, { once: true })
      // Capture in the caller's interrupt transaction, before irreversible abort.
      hooks.onPending(() => {
        if (!closed && !winner) report('cancelled')
      })
      for (const lane of lanes) void run(lane)
    })
}
