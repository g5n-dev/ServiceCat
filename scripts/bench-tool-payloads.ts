// node --expose-gc --import tsx scripts/bench-tool-payloads.ts
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { cpus } from 'node:os'
import { join } from 'node:path'
import { StatementSync } from 'node:sqlite'
import { project } from '../server/access.ts'
import { openStore } from '../server/store.ts'
import type { User } from '../workspaceContracts.ts'

const count = 100
const resultBytes = 128 * 1024
const iterations = 5
const admin: User = { id: 'benchmark', name: 'benchmark', role: 'admin' }
const taskId = (index: number) => 'task-' + index.toString().padStart(3, '0')
const elapsed = (start: number) => Number((performance.now() - start).toFixed(3))
type Store = ReturnType<typeof openStore>

// Each result has exactly 128 KiB of UTF-8 JSON, including keys and quotes.
// Distinct IDs make cross-row mixups detectable on reopen.
function result(id: string) {
  const row = { id, text: '' }
  row.text = 'x'.repeat(resultBytes - Buffer.byteLength(JSON.stringify(row)))
  return row
}

function populate(store: Store) {
  const at = Date.now()
  const sessionId = 'fixture'
  assert.equal(store.state.tasks.length + store.state.events.length + store.state.sessions.length, 0)
  store.state.sessions.push({
    id: sessionId,
    name: 'fixture',
    agentId: 'mia',
    status: 'ended',
    channel: 'chat',
    createdAt: at,
    updatedAt: at,
    messages: [],
    intents: [],
  })
  for (let i = 0; i < count; i++) {
    const id = taskId(i)
    const intentId = 'intent-' + i
    const value = result(id)
    const capabilityId = 'fixture.lookup'
    store.state.tasks.unshift({
      id,
      sessionId,
      intentId,
      capabilityId,
      status: 'completed',
      attempts: 1,
      createdAt: at,
      updatedAt: at,
      input: { index: i },
      result: value,
    })
    store.emit('execution.completed', sessionId, { capabilityId, result: value }, id, intentId)
  }
  store.save(true)
}

// Count the actual point queries in lazyResult.ts, independently of whether
// JSON serialization happens to touch a property. Restore the method on exit.
const originalGet = StatementSync.prototype.get
let jobs = 0
let events = 0
const countedGet = new Proxy(originalGet, {
  apply(target, statement: StatementSync, args) {
    if (statement.sourceSQL === 'SELECT body FROM jobs WHERE id=?') jobs++
    if (statement.sourceSQL === 'SELECT body FROM events WHERE id=?') events++
    return Reflect.apply(target, statement, args)
  },
})

function heap() {
  if (!globalThis.gc) return
  globalThis.gc()
  return process.memoryUsage().heapUsed
}

function measure(
  make: () => unknown,
  expectedJobs: number,
  expectedEvents: number,
  check: (decoded: unknown) => void,
) {
  let body = ''
  const times: number[] = []
  for (let i = 0; i < iterations; i++) {
    jobs = events = 0
    const start = performance.now()
    body = JSON.stringify(make())
    times.push(elapsed(start))
    assert.equal(jobs, expectedJobs)
    assert.equal(events, expectedEvents)
  }
  const bytes = Buffer.byteLength(body)
  const before = heap()
  const decoded: unknown = JSON.parse(body)
  const after = heap()
  check(decoded)
  return {
    bytes,
    jobReads: jobs,
    eventReads: events,
    medianEncodeMs: times.sort((a, b) => a - b)[Math.floor(times.length / 2)],
    decodedHeapDeltaBytes: before !== undefined && after !== undefined ? after - before : null,
  }
}

type Payload = { result?: unknown; resultDeferred?: boolean }
function verify(compact: boolean) {
  function check(item: Payload, id: string) {
    if (compact) {
      assert.equal(item.resultDeferred, true)
      assert.ok(!Object.hasOwn(item, 'result'))
    } else assert.deepEqual(item.result, result(id))
  }
  return (decoded: unknown) => {
    const view = decoded as {
      tasks: (Payload & { id: string })[]
      events: { taskId: string; data: Payload }[]
    }
    const expected = new Set(Array.from({ length: count }, (_, i) => taskId(i)))
    assert.equal(view.tasks.length, count)
    assert.equal(view.events.length, count)
    assert.deepEqual(new Set(view.tasks.map((t) => t.id)), expected)
    assert.deepEqual(new Set(view.events.map((e) => e.taskId)), expected)
    for (const task of view.tasks) check(task, task.id)
    for (const event of view.events) check(event.data, event.taskId)
  }
}

function snapshots(store: Store) {
  const summary = measure(() => project(store.state, admin, undefined, undefined, true), 0, 0, verify(true))
  const stream = measure(() => project(store.state, admin, undefined, '/api'), 0, 0, verify(true))
  const full = measure(() => project(store.state, admin), count, count, verify(false))
  const id = taskId(42)
  const detail = measure(
    () => {
      const t = store.getTask(id)!
      return { id: t.id, updatedAt: t.updatedAt, result: t.result }
    },
    1,
    0,
    (data) => {
      const row = data as { id: string; result: unknown }
      assert.equal(row.id, id)
      assert.deepEqual(row.result, result(id))
    },
  )
  assert.ok(summary.bytes + detail.bytes < full.bytes)
  jobs = events = 0
  const start = performance.now()
  store.save(true)
  const unchangedSaveMs = elapsed(start)
  assert.equal(jobs + events, 0)
  return {
    full,
    summary,
    stream,
    detail,
    unchangedSaveMs,
    reductionPercent: Number((100 * (1 - summary.bytes / full.bytes)).toFixed(3)),
  }
}

const start = performance.now()
const dir = mkdtempSync(join(process.cwd(), '.bench-tool-payloads-'))
let store: Store | undefined
try {
  StatementSync.prototype.get = countedGet
  const open = () => openStore(dir, false, 'tool-benchmark')
  store = open()
  const seedStart = performance.now()
  populate(store)
  const writeMs = elapsed(seedStart)
  const fresh = snapshots(store)
  store.close()
  store = undefined
  const reopenStart = performance.now()
  store = open()
  const reopenMs = elapsed(reopenStart)
  const reopened = snapshots(store)
  for (const key of ['full', 'summary', 'detail', 'stream'] as const)
    assert.equal(reopened[key].bytes, fresh[key].bytes)
  console.log(
    JSON.stringify(
      {
        node: process.version,
        cpu: cpus()[0]?.model,
        iterations,
        count,
        resultBytes,
        writeMs,
        reopenMs,
        fresh,
        reopened,
        elapsedMs: elapsed(start),
        verified: true,
      },
      null,
      2,
    ),
  )
} finally {
  StatementSync.prototype.get = originalGet
  try {
    store?.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
