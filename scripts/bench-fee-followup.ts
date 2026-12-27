// node --import tsx scripts/bench-fee-followup.ts [rounds] [full|follow] [--gc] [--measure-allocations]
// Add --expose-gc before --import for allocation measurements.
// Time only synchronous sandbox planning. "full" repeats all qualifiers
// explicitly and can also be run on the revision before follow-ups existed.
import assert from 'node:assert/strict'
import { performance, PerformanceObserver, type PerformanceEntry } from 'node:perf_hooks'
import { getHeapStatistics } from 'node:v8'
import { maxBranchHistory } from '../sandbox.ts'
import { prepareEvaluations } from '../server/evaluationContext.ts'
import { evaluateSandbox, evaluateSandboxAsync } from '../server/sandbox.ts'
import { seed } from '../server/seed.ts'
import { latency } from './bench-stats.ts'

const args = process.argv.slice(2)
const watchGc = args.includes('--gc')
const measure = args.includes('--measure-allocations')
const positionals = args.filter((arg) => arg !== '--gc' && arg !== '--measure-allocations')
const rounds = positionals[0] && /^\d+$/.test(positionals[0]) ? Number(positionals.shift()) : 20
assert(positionals.length <= 1)
const mode = positionals[0]
const collect = globalThis.gc
const total = () => getHeapStatistics().total_allocated_bytes
if (measure)
  assert(
    collect && typeof total() === 'number',
    'Allocation measurement requires --expose-gc and V8 total_allocated_bytes',
  )
assert(Number.isSafeInteger(rounds) && rounds > 0)
assert(!mode || mode === 'full' || mode === 'follow')
const cpu = process.platform === 'win32' ? undefined : process.threadCpuUsage
const sandbox = { tools: {} }
const action = 'knowledge.query'

for (const prefix of [3, maxBranchHistory]) {
  for (const variant of mode ? [mode] : ['full', 'follow']) {
    const state = seed(false)
    state.sessions = []
    state.evaluations = []
    const expected: string[] = []
    for (let i = 0; i < 30; i++) {
      const id = 'session-' + i
      const [first, next] = i % 2 ? ['北京', '上海'] : ['上海', '北京']
      const fee = '退款 SC' + (20261001 + i) + '，需要手续费吗？'
      const input =
        variant === 'follow'
          ? [fee, first + '门店的', '那会员呢？', '那' + next + '门店呢？']
          : [fee, first + '门店' + fee, first + '门店会员' + fee, next + '门店会员' + fee]
      // Keep the final turn at a location change and enter every cycle
      // with a complete fee question, including the longest histories.
      const padding = (prefix + 1) % input.length
      const messages = Array.from({ length: prefix + 1 }, (_, n) => ({
        id: id + '-' + n,
        role: 'user' as const,
        text: n < padding ? '营业时间' : input[(n - padding) % input.length],
        createdAt: n,
      }))
      const anchor = messages.at(-1)!
      state.sessions.push({
        id,
        agentId: 'mia',
        name: '',
        channel: 'chat',
        status: 'active',
        messages,
        intents: [],
        createdAt: 0,
        updatedAt: prefix,
      })
      state.evaluations.push({
        agentId: 'mia',
        id: 'case-' + i,
        text: anchor.text,
        expected: action,
        origin: { kind: 'turn', sessionId: id, messageId: anchor.id },
      })
      expected.push(next + '门店会员退款手续费')
    }
    const saved = structuredClone(state)
    const prepare = prepareEvaluations(state)
    for (const [i, item] of state.evaluations.entries()) {
      const plans = prepare(item).plan()
      assert.equal(plans.length, 1)
      const [plan] = plans
      assert.deepEqual(
        plan.calls.map((c) => c.id),
        [action],
      )
      assert.deepEqual(plan.intent.entities, {})
      if (variant === 'follow') {
        assert.equal(plan.inputText, expected[i])
        assert.equal(plan.intent.feeFollowUp?.query, expected[i])
      } else assert.equal(plan.intent.feeFollowUp, undefined)
    }
    function check(rows: ReturnType<typeof evaluateSandbox>) {
      assert.equal(rows.length, state.evaluations.length)
      for (const [i, row] of rows.entries()) {
        assert.equal(row.actual, action)
        assert.equal(row.passed, true)
        assert.equal(row.contextCount, prefix)
        assert.deepEqual(row.origin, state.evaluations[i].origin)
        assert.deepEqual(row.steps, [])
      }
    }
    check(await evaluateSandboxAsync(state, sandbox, undefined, new AbortController().signal))
    const starts: number[] = []
    const events: PerformanceEntry[] = []
    const allocated: number[] = []
    const observer = watchGc
      ? new PerformanceObserver((list) => events.push(...list.getEntries()))
      : undefined
    observer?.observe({ entryTypes: ['gc'] })
    const wall: number[] = [],
      thread: number[] = []
    for (let n = -5; n < rounds; n++) {
      // Keep both counter reads and all result validation outside the timer.
      const before = measure ? total() : 0
      const started = cpu?.()
      const t = performance.now()
      const rows = evaluateSandbox(state, sandbox)
      const elapsed = performance.now() - t
      const usage = cpu?.(started)
      const bytes = measure ? total() - before : 0
      check(rows)
      if (n >= 0) {
        if (observer) starts.push(t)
        if (measure) allocated.push(bytes)
        wall.push(elapsed)
        if (usage) thread.push((usage.user + usage.system) / 1000)
      }
    }
    if (observer) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      events.push(...observer.takeRecords())
      observer.disconnect()
    }
    // A GC can overlap sample boundaries. Only count the intersection
    // with each measured batch, preserving its chronological position.
    const overlap = starts.map((start, i) =>
      events.reduce((sum, event) => {
        const end = Math.min(start + wall[i], event.startTime + event.duration)
        return sum + Math.max(0, end - Math.max(start, event.startTime))
      }, 0),
    )
    let allocation
    if (measure && collect) {
      // Individual deltas include snapshot overhead. Use an independent
      // whole-window measurement to compare total allocation costs.
      const boundary = () => {
        collect()
        return total()
      }
      const start = boundary(),
        control = boundary()
      const batches = 40
      let last
      for (let i = 0; i < batches; i++) last = evaluateSandbox(state, sandbox)
      const end = boundary()
      assert.ok(last)
      check(last)
      allocation = {
        batches,
        emptyBytes: control - start,
        allocatedBytes: end - control,
      }
    }
    assert.deepEqual(state, saved)
    console.log(
      JSON.stringify({
        name: 'fee-replay',
        variant,
        prefix,
        batch: expected.length,
        ...latency(wall),
        ...(thread.length && { threadCpu: latency(thread) }),
        wall,
        thread,
        ...(observer && {
          gc: {
            batchesWithGc: overlap.filter((ms) => ms > 0).length,
            totalMs: overlap.reduce((sum, ms) => sum + ms, 0),
          },
        }),
        ...(allocation && { allocation }),
        ...((observer || measure) && {
          samples: wall.map((elapsedMs, i) => ({
            batchNumber: i + 1,
            elapsedMs,
            ...(thread.length && { threadCpuMs: thread[i] }),
            ...(observer && { gcMs: overlap[i] }),
            ...(measure && { allocatedBytes: allocated[i] }),
          })),
        }),
      }),
    )
  }
}
