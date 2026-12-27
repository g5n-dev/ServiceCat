// node --import tsx scripts/bench-fee-quote.ts [samples] [--pair] [--after]
// Single approval preflight against a real, isolated SQLite publication
// journal. Never approve the task. Keep setup, edits and assertions outside
// the timed region. --baseline is for the previous unbound planner only.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { openStore } from '../server/store.ts'
import { library, knowledgeService } from '../server/knowledge.ts'
import { createRuntime } from '../server/runtime.ts'
import { inspectPlan } from '../server/taskPlan.ts'
import { latency } from './bench-stats.ts'

const n = Number(process.argv[2] ?? 300)
assert(Number.isSafeInteger(n) && n > 0)
const baseline = process.argv.includes('--baseline')
const pair = process.argv.includes('--pair')
const after = process.argv.includes('--after')
assert(!(pair && baseline))
assert(!(after && baseline))
for (const history of [0, 40]) {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-quote-'))
  const store = openStore(dir, false)
  const peer = library(dir, 'tenant')
  const shared = library(dir, 'platform')
  const service = knowledgeService(dir, shared, false, store)
  const publish = (price: string) =>
    peer.save(
      [
        {
          id: 'shop',
          title: '北京门店退款手续费',
          content: '北京门店退款手续费每笔' + price + '元。',
          keywords: ['退款', '手续费'],
        },
      ],
      true,
    )
  const { state } = store
  store.startSession({
    id: 'session',
    name: '测试',
    agentId: 'mia',
    channel: 'chat',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    intents: [],
  })
  const runtime = createRuntime({
    ...store,
    search: service.search,
    promptFilter: service.promptFilter,
    decrypt: () => assert.fail(),
    generate: async () => assert.fail(),
  })
  try {
    if (pair)
      shared.save(
        [
          {
            id: 'peer-shop',
            title: '上海门店退款手续费',
            content: '上海门店退款手续费每笔四元。',
            keywords: ['退款', '手续费'],
          },
        ],
        true,
      )
    publish('五')
    const session = store.getSession('session')!
    const send = (text: string) => runtime.send(session.id, text)
    if (!after)
      for (let i = 0; i < history; i++) await send('北京门店退款 SC' + (20260701 + i) + ' 手续费多少？')
    await send('北京门店退款 SC20260519 手续费多少？')
    assert.match(session.messages.at(-1)!.text, /每笔五元/)
    await send('手续费最多一元，申请退款 SC20260519')
    if (pair) {
      await send('上海门店退款 SC20260518 手续费多少？')
      assert.match(session.messages.at(-1)!.text, /每笔四元/)
    }
    await send((pair ? '我同意手续费，申请退款 SC20260518；' : '') + '费用已确认，请退款 SC20260519')
    const intent = session.intents.at(-1)!
    const task = state.tasks.find((t) => t.intentId === intent.id && t.capabilityId === 'order.refund')!
    assert.equal(task.status, 'waiting_approval')
    assert.equal(!!intent.feeQuote, !baseline)
    assert.equal(task.input.orderId, 'SC20260519')
    const sibling = pair && session.intents.at(-2)!
    const siblingTask =
      sibling && state.tasks.find((t) => t.intentId === sibling.id && t.capabilityId === 'order.refund')!
    // Keep the original owner. These later questions mention both a
    // withdrawal and the real ID but never withdraw either application.
    if (after) {
      const start = session.messages.length
      for (let i = 0; i < history; i++)
        await send(i % 2 ? '怎么撤回订单 SC20260519 的手续费授权？' : '你们的营业时间')
      assert.equal(session.messages.slice(start).filter((m) => m.role === 'user').length, history)
      assert.equal(task.status, 'waiting_approval')
      assert.equal(state.tasks.filter((t) => t.status === 'waiting_approval').length, pair ? 2 : 1)
    }
    const saved = structuredClone([session, state.tasks])
    for (const phase of ['current', 'changed']) {
      if (phase === 'changed') publish('十五')
      const expected = baseline || phase === 'current'
      const check = () => inspectPlan(state, session, intent, task, service.search)
      // Verify visibility of the peer commit separately from steady state.
      const t = performance.now()
      const initial = check()
      const firstMs = performance.now() - t
      const accepted = typeof initial !== 'string'
      assert.equal(accepted, expected)
      const samples: number[] = []
      for (let i = -30; i < n; i++) {
        const start = performance.now()
        const result = check()
        const elapsed = performance.now() - start
        assert.equal(typeof result !== 'string', expected)
        if (i >= 0) samples.push(elapsed)
      }
      // The untouched shop remains valid when the other one changes.
      // Run this outside the timed region and after the first cold read.
      if (pair) {
        assert(sibling && siblingTask && sibling.feeQuote)
        assert.equal(siblingTask.input.orderId, 'SC20260518')
        assert.equal(siblingTask.status, 'waiting_approval')
        assert.equal(siblingTask.attempts, 0)
        assert.equal(typeof inspectPlan(state, session, sibling, siblingTask, service.search), 'object')
      }
      assert.deepEqual([session, state.tasks], saved)
      assert.equal(task.attempts, 0)
      console.log(
        JSON.stringify({
          history,
          phase,
          ...(pair && { pair: true }),
          ...(after && { after: true }),
          accepted,
          firstMs,
          ...latency(samples),
          samples,
        }),
      )
    }
  } finally {
    runtime.close()
    service.close()
    peer.close()
    shared.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
