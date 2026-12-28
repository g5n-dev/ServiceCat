import { invalidHistoricalQuote } from './feeQuote.ts'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Message, Session, State } from '../shared.ts'
import { maxBranchInputs, type BranchReport, type BranchTurn } from '../sandbox.ts'
import { replayCheckpoint } from './replayCheckpoint.ts'
import { createRuntime } from './runtime.ts'
import { sandboxSchema } from './sandbox.ts'
import type { RuntimeContext } from './tasks.ts'
import { resumeAssistant, selectedIntents } from './turnResume.ts'
import { readTurnHistory, type HistoryInput } from './turnHistory.ts'

const key = z.string().trim().min(1).max(128)
export const branchSchema = z.strictObject({
  sessionId: key,
  messageId: key,
  inputs: z.array(z.string().trim().min(1).max(12000)).min(1).max(maxBranchInputs),
  sandbox: sandboxSchema,
})
type Request = z.infer<typeof branchSchema>
type Knowledge = Pick<RuntimeContext, 'search' | 'promptFilter'>

// An allowlist prevents new workspace features from silently inheriting
// live data. In particular createTasks can recover jobs during construction.
// Omitting orders gives each branch its own built-in sample inventory.
function isolate(source: State, session: Session): State {
  return structuredClone({
    agents: source.agents.filter((a) => a.id === session.agentId),
    capabilities: source.capabilities.map(({ secret: _, ...rest }) => rest),
    connections: source.connections?.map(({ secret: _, ...rest }) => rest),
    models: source.models.filter((m) => m.kind === 'chat').map((m) => ({ ...m, baseUrl: '', hasKey: false })),
    rules: source.rules,
    flows: source.flows.map((f) => ({
      ...f,
      nodes: f.nodes.map((n) => (n.type === 'wait' ? { ...n, value: '0' } : n)),
    })),
    policy: source.policy,
    interruption: source.interruption,
    settings: source.settings,
    sessions: [session],
    tasks: [],
    events: [],
    cards: [],
    versions: [],
    evaluations: [],
  })
}

export async function replayBranch(
  state: State,
  session: Session,
  input: Request,
  knowledge: Knowledge,
  signal: AbortSignal,
  checkpoint = replayCheckpoint(signal),
  readHistory = readTurnHistory,
): Promise<BranchReport | undefined> {
  signal.throwIfAborted()
  const source = readHistory(session, input.messageId)
  if (
    !source ||
    source.error === 'control' ||
    source.error === 'human' ||
    session.id !== input.sessionId ||
    !state.agents.some((a) => a.id === session.agentId && a.enabled)
  )
    return
  if (source.error === 'tooLong') throw Error('前文过长，无法完整回放。请选择更早的轮次。')
  const { prefix, anchor, ordinal, positions: prefixPositions } = source
  // Capture the requested branch before the first yield. An unchanged
  // anchor keeps its attachment marker, while all new turns are text-only.
  const inputs = input.inputs.map((text, i) =>
    i === 0 && text === anchor.text
      ? anchor
      : { text, attached: false, interrupted: false, aiResumed: i === 0 ? anchor.aiResumed : undefined },
  )
  const stale = invalidHistoricalQuote(state, session, input.messageId, anchor.text, knowledge.search)
  const snapshot = isolate(state, {
    id: randomUUID(),
    name: '沙盒',
    status: 'active',
    channel: session.channel,
    agentId: session.agentId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
    intents: [],
    sandbox: true,
    simulation: { delayMs: 0, fail: false, sandbox: input.sandbox },
    ...(session.phone && { phone: { direction: session.phone.direction, phase: 'connected' as const } }),
  })
  async function run(local: State, inputs: HistoryInput[]) {
    signal.throwIfAborted()
    const call = local.sessions[0]
    const deny = (): never => {
      throw Error('回放禁止访问外部服务')
    }
    let denied: string | undefined
    const runtime = createRuntime({
      invalidQuoteTurn: (id) => (id === denied ? stale : undefined),
      state: local,
      ...knowledge,
      save() {},
      emit() {},
      decrypt: deny,
      generate: deny,
    })
    const positions = new Map<string, number>()
    async function send(item: HistoryInput, position: number) {
      const { text, attached, interrupted, aiResumed } = item
      if (aiResumed) resumeAssistant(call)
      if (call.status !== 'active') throw Error('前文已结束或转人工，无法继续回放。')
      signal.throwIfAborted()
      if (!call.simulation?.sandbox) deny()
      const id = randomUUID()
      if (stale && item === anchor) denied = id
      positions.set(id, position)
      // Presence affects acknowledgements and continuation. The isolated
      // runtime receives one empty marker, never a file or its metadata.
      const marker = attached ? [{ name: '', mime: '', url: '' }] : []
      await runtime.send(call.id, text, marker, { id })
      const input = call.messages.findLast((m) => m.id === id)!
      if (interrupted) (input.caseInfo ??= {}).interrupted = true
      // The isolated runtime can finish entirely in microtasks. Keep one
      // scheduling budget across both runs so socket closes can be observed.
      const pause = checkpoint()
      if (pause) await pause
      return input
    }
    // Prefix turns only rebuild context. Project receipts and replies
    // solely for the original turn and the requested branch.
    function describe(input: Message): BranchTurn {
      const { id, text } = input
      const own = call.intents.filter((i) => i.messageId === id)
      const resumed = selectedIntents(call, input)
      const jobs = local.tasks.filter((job) => own.some((i) => i.id === job.intentId)).reverse()
      const from = input.caseInfo?.continuedFrom
      return {
        text,
        reply: call.messages
          .filter((m) => m.turnId === id && m.role === 'assistant')
          .map((m) => m.text)
          .join('\n')
          .slice(0, 12000),
        intents: (resumed.length ? resumed : own).map((i) => ({
          type: i.type,
          status: i.status,
          orderId: i.entities.orderId,
          ...(i.inquiryFor && { inquiryFor: i.inquiryFor, inquiryResult: i.inquiryResult }),
          ...(i.entities.shipping_status && { shipping_status: i.entities.shipping_status }),
          ...(i.entities.order_time && { order_time: i.entities.order_time }),
          ruleId: i.ruleId,
        })),
        jobs: jobs.map(({ capabilityId, status }) => ({ capabilityId, status })),
        resumedFrom: from ? positions.get(from) : undefined,
        clarification: !!(input.caseInfo?.continuationChoice || input.caseInfo?.orderClarification),
        handoff: call.status === 'human',
      }
    }
    try {
      for (const [i, item] of prefix.entries()) {
        await send(item, prefixPositions[i])
        if (item.feeClosed && call.intents.length) delete call.intents.at(-1)!.feeContext
      }
      const rows: BranchTurn[] = []
      for (const value of inputs) {
        rows.push(describe(await send(value, ordinal + rows.length)))
        if (call.status !== 'active') break
      }
      return rows
    } finally {
      runtime.close()
    }
  }
  // The snapshot is already private. Only a second execution requires a
  // separate copy, taken before either runtime can mutate its own state.
  const same = inputs.length === 1 && inputs[0] === anchor
  const [original] = await run(same ? snapshot : structuredClone(snapshot), [anchor])
  const branch = same ? [original] : await run(snapshot, inputs)
  signal.throwIfAborted()
  return { contextCount: prefix.length, original, branch }
}
