// Replay a strictly scoped projection of published τ² retail actions. No LLM
// or external API. The task is to execute the supplied reads, not infer them.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { maxReads, noAssistance } from '../agentPolicy.ts'
import type { Session } from '../conversation.ts'
import { seed } from '../server/seed.ts'
import { createRuntime } from '../server/runtime.ts'

type Sample = { id: string; orders: string[] }
const { tasks, ...source } = JSON.parse(readFileSync('tests/fixtures/tau2-retail/reads.json', 'utf8')) as {
  tasks: Sample[]
  originalTasks: number
  revision: string
  blob: string
}
// Optional provenance check against the unmodified upstream JSON. Ordinary
// CI remains offline and carries only the reduced list of IDs.
if (process.argv[2]) {
  const bytes = readFileSync(process.argv[2])
  const actual = createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex')
  assert.equal(actual, source.blob, 'retail tasks are from a different Git blob')
  type Action = { name: string; arguments: { order_id?: string } }
  type Original = { id: string; evaluation_criteria: { actions?: Action[] } }
  const rows: Original[] = JSON.parse(bytes.toString('utf8'))
  assert.equal(rows.length, source.originalTasks)
  const projected = rows
    .map(({ id, evaluation_criteria }) => ({
      id,
      orders: [
        ...new Set(
          (evaluation_criteria.actions ?? [])
            .filter((a) => a.name === 'get_order_details')
            .map((a) => a.arguments.order_id),
        ),
      ],
    }))
    .filter((t) => t.orders.length)
  assert.deepEqual(projected, tasks, 'unexpected retail task projection')
}
const key = (id: string) => id.replace(/^#/, '')
const hash = (ids: string[]) =>
  createHash('sha256')
    .update([...ids].sort().join(','))
    .digest()[0]
// Keep variants sharing even one order together. No order seen in tuning
// can leak into the held-out task set through a different combination.
const partitions: Sample[][] = []
for (const task of tasks) {
  const prior = partitions.filter((g) => g.some((s) => s.orders.some((o) => task.orders.includes(o))))
  for (const group of prior) partitions.splice(partitions.indexOf(group), 1)
  partitions.push([task, ...prior.flat()])
}
const selection: Sample[] = [],
  validation: Sample[] = []
for (const group of partitions) {
  const ids = [...new Set(group.flatMap((t) => t.orders))]
  ;(hash(ids) % 4 === 0 ? validation : selection).push(...group)
}
assert.ok(selection.length && validation.length)
assert.ok(!selection.some((s) => s.orders.some((o) => validation.some((v) => v.orders.includes(o)))))
async function replay(task: Sample, readLimit: number) {
  const state = seed(false)
  const agent = state.agents[0]
  agent.assistance = { ...noAssistance, readLimit }
  state.models = [
    {
      id: 'local',
      model: 'trace',
      kind: 'chat',
      baseUrl: '',
      name: 'trace',
      provider: 'openai',
      active: true,
      stream: false,
      timeoutMs: 1000,
      maxTokens: 500,
      hasKey: false,
    },
  ]
  const session: Session = {
    id: 'trace',
    name: 'test',
    agentId: agent.id,
    createdAt: 1,
    updatedAt: 1,
    status: 'active',
    channel: 'chat',
    intents: [],
    messages: [],
  }
  state.sessions = [session]
  const orders = task.orders.map(key)
  state.orders = orders.map((id) => ({ id, address: 'PRIVATE', status: '未发货' }))
  const snapshot = structuredClone(state.orders)
  let calls = 0
  const runtime = createRuntime({
    state,
    save() {},
    decrypt: () => assert.fail(),
    emit() {},
    async generate(request) {
      const step = calls++
      assert.ok(request.tools?.some((t) => t.name === 'get_order_details'))
      const observations = request.toolRounds?.flat() ?? []
      assert.equal(observations.length, step)
      for (const [i, obs] of observations.entries()) {
        assert.ok(obs.content.includes(orders[i]) && !obs.content.includes('PRIVATE'))
      }
      const next = orders[step]
      return {
        text: next ? '' : 'end',
        inputTokens: 0,
        outputTokens: 0,
        ...(next
          ? { toolCalls: [{ id: 'call' + step, name: 'get_order_details', arguments: { order_id: next } }] }
          : {}),
      }
    },
  })
  try {
    const start = performance.now()
    // 'Check' now selects the rule-based order route. Exercise the assisted
    // planner with the same open question as the agent runtime tests.
    const query = task.orders.join('、') + (orders.length === 1 ? ' 这一笔现在怎样了' : ' 这几笔现在怎样了')
    await runtime.send(session.id, query)
    const ms = performance.now() - start
    const actual = [...state.tasks].reverse().map((j) => j.input.orderId)
    const n = Math.min(readLimit, orders.length)
    const planner = session.messages.find((m) => m.role === 'user')?.caseInfo?.safety?.planner
    assert.ok(planner, 'expected assisted reads for retail task ' + task.id)
    assert.equal(planner.reads, n)
    assert.deepEqual(actual, orders.slice(0, n))
    assert.ok(state.tasks.every((j) => j.capabilityId === 'order.query' && j.status === 'completed'))
    assert.equal(calls, Math.min(orders.length + 1, readLimit))
    assert.deepEqual(state.orders, snapshot)
    const answer = session.messages.at(-1)?.text ?? ''
    assert.ok(actual.every((id) => answer.includes(String(id))) && !answer.includes('PRIVATE'))
    return { id: task.id, completed: n === orders.length, needed: orders.length, executed: n, calls, ms }
  } finally {
    runtime.close()
  }
}
async function evaluate(rows: Sample[], readLimit: number) {
  const results = []
  for (const task of rows) results.push(await replay(task, readLimit))
  const times = results.map((v) => v.ms).sort((a, b) => a - b)
  return {
    readLimit,
    tasks: rows.length,
    fullyCovered: results.filter((r) => r.completed).length,
    expectedReads: results.reduce((a, r) => a + r.needed, 0),
    executedReads: results.reduce((a, r) => a + r.executed, 0),
    requests: results.reduce((a, r) => a + r.calls, 0),
    medianMs: +times[Math.floor(times.length / 2)].toFixed(3),
    p95Ms: +times[Math.ceil(times.length * 0.95) - 1].toFixed(3),
  }
}
const scores = []
for (let k = 1; k <= maxReads; k++) scores.push(await evaluate(selection, k))
const best = [...scores].sort(
  (a, b) => b.fullyCovered - a.fullyCovered || a.requests - b.requests || a.readLimit - b.readLimit,
)[0]
console.log(
  JSON.stringify(
    {
      source,
      scope:
        'ordered unique get_order_details, scripted model, synthetic orders, real in-memory ServiceCat scheduler; no writes or model quality score',
      node: process.version,
      split: 'group on shared order IDs, SHA256(sorted unique ids joined by comma)[0] modulo 4 == 0 held out',
      selectedOn: selection.map((t) => t.id),
      heldOut: validation.map((t) => t.id),
      selection: scores,
      objective: 'maximize fully covered tasks, then minimize requests, then limit',
      recommended: best.readLimit,
      validation: await evaluate(validation, best.readLimit),
    },
    null,
    2,
  ),
)
