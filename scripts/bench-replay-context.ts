// Run with node --import tsx scripts/bench-replay-context.ts [rounds] [--samples] [--gc] [--measure-allocations] [--unique-orders] [--nodes=N] [variant ...].
// Compare identical and varied histories separately. Only the synchronous
// sandbox is timed. No transport, persistent data or providers are needed.
import assert from 'node:assert/strict'
import { getHeapStatistics } from 'node:v8'
import { performance, PerformanceObserver, type PerformanceEntry } from 'node:perf_hooks'
import { flowError } from '../flowRules.ts'
import { maxBranchHistory } from '../sandbox.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { evaluateSandbox, evaluateSandboxAsync } from '../server/sandbox.ts'
import { seed } from '../server/seed.ts'
import { latency } from './bench-stats.ts'

const args = process.argv.slice(2)
const rounds = args[0] && /^\d+$/.test(args[0]) ? Number(args.shift()) : 40
assert(Number.isSafeInteger(rounds) && rounds > 0)
const variants = ['short', 'repeated', 'varied', 'orders']
const distinct = args.includes('--unique-orders')
const flowSize = args.find((arg) => arg.startsWith('--nodes='))
const nodes = flowSize && Number(flowSize.slice('--nodes='.length))
if (flowSize) assert(typeof nodes === 'number' && Number.isInteger(nodes) && nodes >= 5 && nodes <= 250)
const selected = args.filter(
  (arg) =>
    arg !== '--samples' &&
    arg !== '--gc' &&
    arg !== '--measure-allocations' &&
    arg !== '--unique-orders' &&
    arg !== flowSize,
)
if (distinct) assert.deepEqual(selected, ['orders'], 'Use --unique-orders with the orders variant only')
assert(
  selected.every((arg) => variants.includes(arg)),
  'Unknown replay variant',
)
// Report the planning thread separately from wall time. This makes
// scheduling delays visible when an integration suite runs concurrently.
const cpu =
  typeof process.threadCpuUsage === 'function' && process.platform !== 'win32'
    ? process.threadCpuUsage
    : undefined
const sandbox = { tools: {} }
const questions = ['今天', '周末', '门店', '客服', '线上', '假期', '节日', '工作日'].flatMap((topic) =>
  ['营业时间', '营业时间有变化吗', '营业时间是几点', '营业时间会延长吗', '营业时间能发给我吗'].map(
    (question) => topic + question,
  ),
)

for (const variant of selected.length ? selected : variants) {
  const state = seed(false)
  // Grow the cancellation branch only. All intermediate lookups still
  // use the short branch, but must select it under the same large DSL.
  if (nodes) {
    const flow = state.flows[0]
    state.agents[0].flowId = flow.id
    const end = flow.edges.find((e) => e.source === 'check')!
    for (let i = flow.nodes.length; i < nodes; i++) {
      const id = 'wait-' + i
      flow.nodes.push({ id, type: 'wait', label: '等待', value: '0', x: i * 100, y: 0 })
      flow.edges.push({ id: 'next-' + i, source: end.source, target: id })
      end.source = id
    }
    assert.equal(flowError(flow), undefined)
  }
  const prefix = variant === 'short' ? 2 : maxBranchHistory
  const depth = prefix - 2
  const inputs = Array.from({ length: depth }, (_, i) => {
    if (variant === 'repeated') return '你们的营业时间'
    if (variant === 'orders') {
      if (i === depth - 1) return '停止'
      return (i % 2 ? '查订单 ＳＣ' : '查物流 SC') + (20260101 + i)
    }
    return questions[i % questions.length]
  })
  state.sessions = []
  state.evaluations = []
  for (let row = 0; row < 30; row++) {
    const id = 'session-' + row
    const text = 'SC' + (20261001 + row)
    const cancel = row % 2 === 0
    const history = distinct
      ? inputs.map((text, i) => text.replace(/\d{8}$/, String(20300000 + row * depth + i)))
      : inputs
    const messages = [...history, cancel ? '取消订单' : '申请退款', '查物流 SC20260519', text].map(
      (text, i) => ({ id: id + '-' + i, role: 'user' as const, text, createdAt: i }),
    )
    state.sessions.push({
      id,
      agentId: 'mia',
      name: '',
      channel: 'voice',
      status: 'active',
      messages,
      intents: [],
      createdAt: 0,
      updatedAt: prefix,
    })
    state.evaluations.push({
      agentId: 'mia',
      id: 'sample-' + row,
      text,
      expected: cancel ? 'order.cancel' : 'order.refund',
      origin: { kind: 'turn', sessionId: id, messageId: messages.at(-1)!.id },
    })
  }
  const uniqueInterjections = new Set(
    state.sessions.flatMap((s) => s.messages.slice(0, depth).map((m) => m.text)),
  ).size
  if (distinct) assert.equal(uniqueInterjections, (depth - 1) * state.evaluations.length + 1)
  const before = structuredClone(state)
  const prepare = prepareEvaluations(state)
  for (const item of state.evaluations) {
    const plans = prepare(item).plan()
    assert.equal(plans.length, 1)
    if (nodes) {
      const cancel = item.expected === 'order.cancel'
      assert.equal(plans[0].nodeIds?.length, cancel ? nodes : 4)
      assert.equal(plans[0].edgeIds?.length, cancel ? nodes - 1 : 3)
      assert.deepEqual(
        plans[0].conditions?.map((c) => c.branch),
        [cancel ? 'yes' : 'no'],
      )
    }
    assert.equal(plans[0].intent.entities.orderId, item.text, variant)
    assert.deepEqual(
      plans[0].calls.map((step) => [step.id, step.approval]),
      [[item.expected, true]],
      variant,
    )
  }
  function verify(rows: ReturnType<typeof evaluateSandbox>) {
    assert.equal(rows.length, state.evaluations.length)
    for (const [i, row] of rows.entries()) {
      const item = state.evaluations[i]
      assert.equal(row.id, item.id)
      assert.equal(row.actual, item.expected)
      assert.equal(row.passed, true)
      assert.deepEqual(row.origin, item.origin)
      assert.equal(row.contextCount, prefix)
      assert.equal(row.contextError, undefined)
      assert.deepEqual(row.steps, [])
    }
  }
  // GC notifications arrive asynchronously. Intersect each event with the
  // sandbox timing window, excluding warm-up, verification and async replay.
  const events: PerformanceEntry[] = []
  const observer = args.includes('--gc')
    ? new PerformanceObserver((list) => events.push(...list.getEntries()))
    : undefined
  observer?.observe({ entryTypes: ['gc'] })
  const starts: number[] = []
  const times: number[] = []
  const thread: number[] = []
  for (let run = -8; run < rounds; run++) {
    const started = cpu?.()
    const start = performance.now()
    const rows = evaluateSandbox(state, sandbox)
    const duration = performance.now() - start
    const usage = cpu?.(started)
    verify(rows)
    if (run >= 0) {
      if (observer) starts.push(start)
      times.push(duration)
      if (usage) thread.push((usage.user + usage.system) / 1000)
    }
  }
  if (observer) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    events.push(...observer.takeRecords())
    observer.disconnect()
  }
  const overlap = starts.map((start, i) =>
    events.reduce((duration, event) => {
      const end = Math.min(start + times[i], event.startTime + event.duration)
      return duration + Math.max(0, end - Math.max(start, event.startTime))
    }, 0),
  )
  verify(await evaluateSandboxAsync(state, sandbox, undefined, new AbortController().signal))
  assert.deepEqual(state, before)
  // Two independent percentiles need not describe the same batch. Retain
  // the paired measurements and their position in the run for slow rows.
  const sample = (i: number) => ({
    batchNumber: i + 1,
    elapsedMs: +times[i].toFixed(3),
    ...(observer && { gcMs: +overlap[i].toFixed(3) }),
    ...(thread.length && { threadCpuMs: +thread[i].toFixed(3) }),
  })
  // This optional pass runs after timed samples. Compare whole windows
  // because per-call snapshots of allocation counters are noisy. Include
  // an empty window and the same full collection at every boundary.
  let allocation
  if (args.includes('--measure-allocations')) {
    const collect = globalThis.gc
    assert.ok(
      collect && typeof getHeapStatistics().total_allocated_bytes === 'number',
      'Allocation measurement requires --expose-gc and V8 total_allocated_bytes',
    )
    const snapshot = () => {
      collect()
      return getHeapStatistics().total_allocated_bytes
    }
    const start = snapshot()
    const control = snapshot()
    const batches = 40
    let last
    for (let i = 0; i < batches; i++) last = evaluateSandbox(state, sandbox)
    const end = snapshot()
    assert.ok(last)
    verify(last)
    assert.deepEqual(state, before)
    allocation = { batches, emptyBytes: control - start, allocatedBytes: end - control }
  }
  const slowSamples = Array.from(times.keys())
    .sort((a, b) => times[a] - times[b])
    .slice(Math.ceil(0.95 * rounds) - 1)
    .map(sample)
  console.log(
    JSON.stringify({
      name: 'sandbox',
      variant,
      batch: state.evaluations.length,
      prefix,
      uniqueInterjections,
      ...(nodes && { nodes }),
      ...(allocation && { allocation }),
      ...latency(times),
      ...(thread.length && { threadCpu: latency(thread) }),
      ...(observer && {
        gc: {
          batchesWithGc: overlap.filter((ms) => ms > 0).length,
          totalMs: +overlap.reduce((sum, ms) => sum + ms, 0).toFixed(3),
        },
      }),
      slowSamples,
      ...(args.includes('--samples') && { samples: Array.from(times.keys(), sample) }),
    }),
  )
}
