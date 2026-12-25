import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session } from '../shared.ts'
import type { Plan } from '../server/intentPlan.ts'
import { seed } from '../server/seed.ts'
import { decideReply } from '../server/turnReply.ts'
import { turnModelInput } from '../server/turnModelInput.ts'
import { failedAttempt, intentState, recoverAttempt, type Job } from '../server/taskState.ts'
import { controlTask, ReceiptConflict } from '../server/taskControl.ts'

function plan(type: string): Plan {
  return {
    intent: Object.freeze({
      id: type,
      type,
      confidence: 1,
      revision: 1,
      status: 'matched',
      createdAt: 1,
      risk: 'low',
      entities: {},
    }),
    calls: [],
    steps: [],
    waitMs: 0,
  }
}
function fixture(status: string, extra: Partial<Job> = {}): Job {
  return Object.freeze({
    status,
    id: 'job',
    intentId: 'i',
    sessionId: 's',
    capabilityId: 'order.query',
    createdAt: 1,
    updatedAt: 1,
    input: {},
    attempts: 0,
    ...extra,
  })
}

test('冻结计划可重复决定本地回复和转人工，交付前不会改变会话或意图', () => {
  const state = seed(false)
  const input = Object.freeze({ status: 'active' as const, name: '测试' })
  const transfer = Object.freeze({ ...plan('human.transfer'), handoff: '接入坐席' })
  const read = Object.freeze({ ...plan('order.query'), reply: '忽略模板' })
  const groups = [
    { plan: read, jobs: [fixture('completed', { result: { message: '真实结果' } })] },
    { plan: transfer, jobs: [] },
  ]
  for (let i = 0; i < 2; i++) {
    const result = decideReply(groups, state, state.agents[0], input, '查询并转人工', true)
    assert.deepEqual(result.handoffs, ['human.transfer'])
    assert.deepEqual(result.completed, [transfer.intent])
    assert.equal(result.local, '真实结果\n接入坐席')
    assert.equal(result.decision, undefined)
    assert.equal(input.status, 'active')
    assert.equal(transfer.intent.status, 'matched')
  }
})

test('模型输入只解码足够的 UTF-8 文本，隔离的混合请求不向模型提供附件或其他轮次', () => {
  const state = seed(false)
  const session: Session = {
    id: 's',
    name: '会话',
    agentId: state.agents[0].id,
    status: 'active',
    channel: 'chat',
    intents: [],
    createdAt: 1,
    updatedAt: 1,
    messages: [{ id: 'u', role: 'user', text: '私有历史', createdAt: 1 }],
  }
  const text = '文'.repeat(11998) + '🌱' + '外'.repeat(300000)
  const node = plan('knowledge.query')
  const args = {
    agent: state.agents[0],
    session,
    decision: { node },
    modelNodes: [node],
    text: '正文',
    attachments: [
      {
        name: 'a.txt',
        mime: 'text/plain',
        url: 'data:text/plain;base64,' + Buffer.from(text).toString('base64'),
      },
      { name: 'a.png', mime: 'image/png', url: 'data:image/png;base64,AQ==' },
    ],
    historyText: () => assert.fail('没有知识过滤器时不应调用'),
  }
  const regular = turnModelInput(args)
  assert.equal(regular.messages.at(-1)?.content, '私有历史\na.txt\n' + text.slice(0, 12000))
  assert.equal(regular.images.length, 1)
  const scoped = turnModelInput({ ...args, decision: { node, input: '独立子句' } })
  assert.deepEqual(scoped.messages.slice(1), [{ role: 'user', content: '独立子句' }])
  assert.deepEqual(scoped.images, [])
  assert.equal(session.messages[0].text, '私有历史')
})

test('状态归约区分已上报、被撤销与未知结果，顺序变化保持优先级且不会读取任务正文', () => {
  const receipt = { receiptId: 'r', executedAt: 1, reportedAt: 2, source: 'entry' as const }
  const review = fixture('waiting_approval', { receipt })
  const cancelled = fixture('cancelled', { error: '被撤销' })
  const failed = fixture('uncertain', { error: '待核实' })
  const completed = new Proxy(fixture('completed'), {
    get(target, key, receiver) {
      if (key === 'result') assert.fail('不应加载大结果')
      return Reflect.get(target, key, receiver)
    },
  })
  assert.equal(intentState([completed]).status, 'completed')
  assert.equal(intentState([completed, review, cancelled]).status, 'waiting_approval')
  for (const list of [
    [review, cancelled, failed],
    [failed, review, cancelled],
  ])
    assert.deepEqual(intentState(list), { status: 'failed', reason: '待核实' })
})

test('任务控制先生成不可见的状态补丁，旧回执、未完成父级和不安全重试被拒绝', () => {
  const receipt = Object.freeze({
    receiptId: 'r',
    executedAt: 1,
    reportedAt: 2,
    source: 'entry' as const,
    withdrawalAt: 3,
  })
  const review = fixture('waiting_approval', { receipt })
  const base = { parentReady: true, feedback: true, now: 4, operator: '值班' }
  const decision = { receiptId: 'r', note: '已核实' }
  assert.throws(() => controlTask(review, 'accept', { ...base, decision }), ReceiptConflict)
  const accepted = controlTask(review, 'accept', { ...base, decision: { ...decision, withdrawalAt: 3 } })
  assert.equal(accepted.patch?.receipt?.review, 'accepted')
  assert.equal(review.receipt?.review, undefined)
  assert.throws(
    () => controlTask(fixture('waiting_approval'), 'approve', { ...base, parentReady: false }),
    /父意图/,
  )
  assert.throws(() => controlTask(fixture('failed'), 'retry', base), /幂等/)
  const retry = controlTask(fixture('failed', { safe: true, approval: true, approvedAt: 1 }), 'retry', base)
  assert.equal(retry.status, 'waiting_approval')
  assert.ok(Object.hasOwn(retry.patch!, 'approvedAt'))
  assert.equal(retry.patch?.approvedAt, undefined)
})

test('请求离开本机后超时、取消或拒写，恢复决策不得自动重放未知写操作', () => {
  const job = fixture('running', { attempts: 1 })
  const failed = {
    completing: false,
    dispatched: true,
    cancelled: true,
    aborted: true,
    retries: 3,
    error: { message: '已取消' },
  }
  assert.equal(failedAttempt(job, failed).status, 'uncertain')
  assert.equal(failedAttempt(job, { ...failed, completing: true }).status, 'uncertain')
  assert.equal(recoverAttempt(job, true).status, 'uncertain')
  const read = fixture('running', { attempts: 1, safe: true })
  assert.equal(failedAttempt(read, failed).status, 'cancelled')
  assert.deepEqual(failedAttempt(read, { ...failed, cancelled: false }), { status: 'queued', retryMs: 200 })
  assert.equal(recoverAttempt(read, true).status, 'queued')
  assert.equal(recoverAttempt(fixture('created', { approval: true }), true).status, 'waiting_approval')
})
