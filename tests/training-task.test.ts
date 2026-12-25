import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildTurns } from '../turns.ts'
import { taskEvidence } from '../trainingTask.ts'
import { trainingInputSchema, trainingSteps, type TrainingInput, type TrainingRecord } from '../training.ts'
import { environment } from './httpFixture.ts'

const task = {
  goal: '确认订单状态',
  expectedTools: ['order.query'],
  expectedState: '已告知',
  observedState: '已告知',
}
const input: TrainingInput = {
  source: { sessionId: 'session', messageId: 'm' },
  prompt: '查订单',
  label: { kind: 'sft', response: '已发货' },
  note: '审阅意见',
  task,
}

function sample() {
  const sessionId = 'session',
    intentId = 'i'
  const intent = {
    id: intentId,
    messageId: 'm',
    capabilityId: 'order.query',
    createdAt: 1,
    type: 'order.query',
    status: 'completed',
    risk: 'low' as const,
    revision: 1,
    confidence: 1,
    entities: {},
  }
  const job = {
    intentId,
    sessionId,
    id: 'lookup',
    capabilityId: 'order.query',
    status: 'completed',
    createdAt: 1,
    updatedAt: 2,
    attempts: 1,
    input: { token: 'private' },
    result: { key: 'private' },
    error: 'private',
  }
  const event = {
    id: 'dispatch',
    sessionId,
    intentId,
    taskId: job.id,
    type: 'execution.dispatched',
    traceId: 'trace',
    version: 1,
    tenantId: 'tenant',
    time: 1,
    data: { key: 'private' },
  }
  const [turn] = buildTurns({
    sessions: [
      {
        id: sessionId,
        name: 'test',
        agentId: 'mia',
        channel: 'voice',
        status: 'active',
        createdAt: 1,
        updatedAt: 2,
        intents: [intent],
        messages: [
          { id: 'm', role: 'user', text: input.prompt, createdAt: 1 },
          { id: 'r', role: 'assistant', text: '回复', createdAt: 2 },
        ],
      },
    ],
    events: [event],
    tasks: [job],
    badCases: [],
  })
  return { turn, event, job }
}

test('工具按首次派发排序，重试不重复，预期可重复，证据不包含参数或结果', () => {
  const { turn, event, job } = sample()
  turn.jobs.push({ ...job, id: 'follow', capabilityId: 'follow' }, { ...job, id: 'again' })
  turn.events.push(
    { ...event, taskId: 'again' },
    { ...event, taskId: 'follow' },
    { ...event, taskId: 'lookup' },
  )
  const ordered = { ...input, task: { ...task, expectedTools: ['order.query', 'order.query', 'follow'] } }
  const evidence = taskEvidence(ordered, [turn])!
  assert.equal(evidence.verdict, 'pass')
  assert.deepEqual(
    evidence.turns[0].tools.map((t) => t.id),
    ['lookup', 'again', 'follow'],
  )
  assert.equal(JSON.stringify(evidence).includes('private'), false)
  assert.equal(
    taskEvidence({ ...ordered, task: { ...task, expectedTools: ['order.query', 'follow', 'order.query'] } }, [
      turn,
    ])?.tools,
    'fail',
  )
  turn.events.splice(1, 1)
  assert.equal(taskEvidence(ordered, [turn])?.verdict, 'unknown')
})

test('无调用须有对应轮次，未核实、待审批、待回执及丢失记录均不算任务通过', () => {
  const { turn, job } = sample()
  for (const status of ['waiting_approval', 'queued', 'paused', 'running', 'verifying', 'uncertain']) {
    job.status = status
    assert.equal(taskEvidence(input, [turn])?.verdict, 'unknown')
  }
  for (const status of ['failed', 'cancelled']) {
    job.status = status
    assert.equal(taskEvidence(input, [turn])?.verdict, 'fail')
  }
  job.status = 'completed'
  const assess = (observedState: string, expectedTools = task.expectedTools) =>
    taskEvidence({ ...input, task: { ...task, observedState, expectedTools } }, [turn])!
  assert.equal(assess('未告知').verdict, 'fail')
  assert.equal(assess(' ').verdict, 'unknown')
  assert.equal(assess('已告知', []).verdict, 'fail')
  turn.jobs = []
  assert.equal(assess('已告知', []).verdict, 'unknown')
  turn.events = []
  turn.intents = []
  assert.equal(assess('已告知', []).verdict, 'pass')
  turn.responses = []
  assert.equal(assess('已告知', []).verdict, 'unknown')
  assert.equal(taskEvidence(input, []), undefined)
  assert.equal(taskEvidence({ ...input, source: undefined }, [turn]), undefined)
  assert.equal(trainingInputSchema.safeParse({ ...input, source: undefined }).success, false)
  for (const invalid of [
    { goal: '  ' },
    { expectedState: '' },
    { expectedTools: [''] },
    { expectedTools: new Array(101).fill('a') },
    { verdict: 'pass' },
  ])
    assert.equal(trainingInputSchema.safeParse({ ...input, task: { ...task, ...invalid } }).success, false)
})

test('真实来源重建单轮与区间任务，隔离伪造字段、旧证据与原有训练格式', async (t) => {
  const { admin, guest, store } = await environment(t)
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  for (const text of ['你好', '查订单 SC20260518', '查订单 SC20260519'])
    await guest.call('/sessions/' + sessionId + '/messages', { text })
  const session = store.getSession(sessionId)!
  const [a, b] = session.messages.filter((m) => m.role === 'user')
  a.caseInfo = { ...a.caseInfo, simDownlinkMs: 0 }
  const selected = {
    ...input,
    source: { sessionId, messageId: a.id },
    prompt: a.text,
    task: { ...task, expectedTools: [] },
  }
  const base = '/training'
  const ref = ({ id, revision }: TrainingRecord) => ({ id, revision })
  const create = (input: TrainingInput, previous: ReturnType<typeof ref> | null = null) => ({
    input,
    previous,
  })
  const exportRow = (r: TrainingRecord, format: string, status = 200) =>
    admin.call(base + '/export', { records: [ref(r)], format }, status)
  await admin.call(base, { input: { ...selected, taskEvidence: { verdict: 'pass' } }, previous: null }, 400)
  const row: TrainingRecord = await admin.call(base, create(selected))
  assert.deepEqual(row.taskEvidence?.turns, [{ messageId: a.id, ordinal: 1, tvoiceMs: 0, tools: [] }])
  assert.deepEqual(await admin.call(base, create(selected)), row)
  const edited = create({ ...selected, task: { ...selected.task, observedState: '' } }, ref(row))
  const newer: TrainingRecord = await admin.call(base, edited)
  assert.equal(newer.revision, 2)
  assert.equal(newer.taskEvidence?.verdict, 'unknown')
  assert.deepEqual(await admin.call(base, edited), newer)
  const steps = trainingSteps(session, a.id, b.id)
  const trace: TrainingInput = {
    ...selected,
    task,
    label: { kind: 'trajectory', steps, endMessageId: b.id, score: 80 },
  }
  const record: TrainingRecord = await admin.call(base, create(trace))
  assert.deepEqual(
    record.taskEvidence?.turns.map((r) => [r.messageId, r.tvoiceMs]),
    [
      [a.id, 0],
      [b.id, null],
    ],
  )
  assert.equal(record.taskEvidence?.verdict, 'pass')
  const exported = JSON.parse((await exportRow(record, 'task')).jsonl)
  assert.deepEqual(exported, { source: selected.source, task, taskEvidence: record.taskEvidence })
  assert.deepEqual(Object.keys(JSON.parse((await exportRow(record, 'trajectory')).jsonl)), [
    'messages',
    'score',
  ])
  const job = store.state.tasks.find((j) => j.id === record.taskEvidence!.turns[1].tools[0].id)!
  job.status = 'uncertain'
  await exportRow(record, 'task', 409)
  await exportRow(record, 'raw', 409)
  assert.equal((await exportRow(record, 'trajectory')).count, 1)
  const refreshed: TrainingRecord = await admin.call(base, create(trace, ref(record)))
  assert.equal(refreshed.revision, 2)
  assert.equal(refreshed.taskEvidence?.tools, 'unknown')
  await exportRow(record, 'task', 409)
  assert.equal((await exportRow(refreshed, 'task')).count, 1)
})

test('多工具首发记录轮转后不能把重试当作首次派发，完整记录与单工具仍可判定', () => {
  const { turn, event, job } = sample()
  job.attempts = 2
  turn.jobs.push({ ...job, id: 'follow', capabilityId: 'follow', attempts: 1 })
  const dispatch = (taskId: string, attempts: number) => ({ ...event, taskId, data: { attempts } })
  turn.events = [dispatch(job.id, 1), dispatch('follow', 1), dispatch(job.id, 2)]
  const judge = (expectedTools: string[]) =>
    taskEvidence({ ...input, task: { ...task, expectedTools } }, [turn])!
  const actual = ['order.query', 'follow']
  const rotated = ['follow', 'order.query']
  assert.equal(judge(actual).verdict, 'pass')
  assert.equal(judge(rotated).verdict, 'fail')
  turn.events.shift()
  for (const expected of [actual, rotated]) {
    const evidence = judge(expected)
    assert.equal(evidence.tools, 'unknown')
    assert.equal(evidence.state, 'pass')
    assert.equal(evidence.verdict, 'unknown')
  }
  turn.jobs.pop()
  turn.events.shift()
  assert.equal(judge(['order.query']).verdict, 'pass')
})
