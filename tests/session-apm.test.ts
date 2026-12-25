import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EventRecord, Intent, Session, Task } from '../shared.ts'
import { formatCount } from '../web/tokenText.ts'
import { turnTimings } from '../web/turnView.ts'
import {
  durationOf,
  attemptDuration,
  failureEvent,
  modelStats,
  modelDetails,
  ms,
  nodeState,
  sessionTraces,
  turnDag,
  type ApmNode,
} from '../sessionApm.ts'

function event(
  id: string,
  type: string,
  data: EventRecord['data'] = {},
  refs: Partial<EventRecord> = {},
): EventRecord {
  return {
    id,
    type,
    data,
    version: 1,
    sessionId: 'a',
    tenantId: 'default',
    traceId: 't1',
    time: 100,
    ...refs,
  }
}
function session(...branches: string[]): Session {
  return {
    id: 'a',
    name: '测试会话',
    channel: 'voice',
    agentId: 'mia',
    status: 'active',
    createdAt: 100,
    updatedAt: 200,
    messages: [{ id: 'u', text: '查订单并咨询营业时间', role: 'user', createdAt: 100 }],
    intents: branches.map((id): Intent => ({
      id,
      type: id,
      confidence: 1,
      revision: 1,
      status: 'matched',
      entities: {},
      risk: 'low',
      createdAt: 100,
      messageId: 'u',
    })),
  }
}
function job(id: string, intentId: string, dependsOn?: string): Task {
  return {
    id,
    intentId,
    dependsOn,
    sessionId: 'a',
    capabilityId: intentId,
    status: 'completed',
    input: {},
    createdAt: 100,
    updatedAt: 120,
    attempts: 1,
  }
}
function dag(events: EventRecord[]) {
  return turnDag({ id: 'group', at: 100, events })
}
function ids(nodes: ApmNode[]) {
  return nodes.map((n) => n.id).sort()
}

test('并行模型共用调用节点，候选回执只计用量，仲裁和未选中结果均不抢占终态', () => {
  const refs = { intentId: 'order' }
  const start = event('begin', 'model.started', { modelId: 'a', model: 'primary', candidateCount: 3 }, refs)
  const receipt = event(
    'paid',
    'model.completed',
    {
      modelId: 'b',
      model: 'discarded',
      routeDisposition: 'discarded',
      durationMs: 60,
      totalTokens: 11,
    },
    refs,
  )
  const decision = event(
    'pick',
    'model.arbitrated',
    {
      durationMs: 85,
      candidates: [{ id: 'c', name: 'winner', provider: 'provider-c', status: 'selected' }],
    },
    refs,
  )
  const first = event('first', 'model.first_token', { durationMs: 90 }, refs)
  const result = event(
    'ok',
    'model.completed',
    { modelId: 'c', model: 'winner', durationMs: 130, totalTokens: 7 },
    refs,
  )
  const events = [start, receipt, decision, first, result]
  const [group] = sessionTraces({ events, tasks: [] }, session('order'))
  const nodes = turnDag(group)
  assert.equal(nodes.length, 1)
  assert.deepEqual(nodes[0].events, events)
  assert.equal(durationOf(nodes[0]), 130)
  assert.equal(nodeState(nodes[0]), 'ok')
  assert.deepEqual(modelDetails(nodes[0]), {
    model: 'winner',
    modelId: 'c',
    provider: 'provider-c',
    done: result,
  })
  assert.equal(group.turn!.firstToken, 90)
  assert.equal(new Map(turnTimings(group.turn!)).get('模型耗时'), 130)
  assert.equal(modelStats(events).total, 18)
  assert.equal(modelStats(events).completed, 1)
  assert.equal(modelStats(events).discarded, 1)

  for (const subset of [
    [receipt],
    [start, receipt],
    [start, receipt, decision],
    [start, receipt, decision, first],
  ]) {
    const [pending] = dag(subset)
    assert.equal(nodeState(pending), 'pending')
    assert.equal(durationOf(pending), undefined)
    assert.equal(modelDetails(pending).done, undefined)
  }
  const stopped = dag([
    start,
    receipt,
    decision,
    first,
    event('stop', 'runtime.interrupted', { generation: true }),
  ])
  assert.deepEqual(stopped.map(nodeState), ['interrupted', 'interrupted'])
  assert.equal(modelDetails(stopped[0]).model, 'winner')
  assert.equal(durationOf(stopped[0]), undefined)
  const failed = dag([
    start,
    receipt,
    event('fail', 'model.failed', { modelId: 'c', durationMs: 105 }, refs),
    decision,
  ])
  assert.deepEqual(failed.map(nodeState), ['error'])
  assert.equal(durationOf(failed[0]), 105)
  assert.equal(modelDetails(failed[0]).done, undefined)
})

test('独立意图从同一输入分叉，仅按明确的父意图和任务依赖连线，回复汇合后才播放', () => {
  const order = { intentId: 'order' }
  const hours = { intentId: 'hours' }
  const cancel = { intentId: 'cancel' }
  const state = {
    tasks: [job('check', 'order'), job('update', 'cancel', 'check'), job('info', 'hours')],
    events: [
      event('start', 'audio.speech.started'),
      event('spoken', 'asr.completed', { latencyMs: 19 }),
      event('input', 'message.received', { messageId: 'u' }),
      event('order', 'intent.recognized', {}, order),
      event('order-policy', 'policy.evaluated', {}, order),
      event('match', 'capability.matched', {}, order),
      event('check', 'execution.created', {}, { ...order, taskId: 'check' }),
      event('hours', 'intent.recognized', {}, hours),
      event('hours-policy', 'policy.evaluated', {}, hours),
      event('info', 'execution.created', {}, { ...hours, taskId: 'info' }),
      event('cancel', 'intent.recognized', { parentIntentId: 'order' }, cancel),
      event('cancel-policy', 'policy.evaluated', {}, cancel),
      // A retained execution event without dependsOn still has its durable task.
      event('update', 'execution.queued', {}, { ...cancel, taskId: 'update' }),
      event('checked', 'execution.completed', { durationMs: 80 }, { ...order, taskId: 'check' }),
      event('updated', 'execution.completed', { durationMs: 90 }, { ...cancel, taskId: 'update' }),
      event('answered', 'execution.completed', { durationMs: 10 }, { ...hours, taskId: 'info' }),
      event('reply', 'response.generated', { durationMs: 95 }),
      event('voice', 'tts.completed', { turnId: 'u', durationMs: 40 }, { traceId: 'audio' }),
    ],
  }
  const groups = sessionTraces(state, session('order', 'hours', 'cancel'))
  assert.equal(groups.length, 1)
  const nodes = turnDag(groups[0])
  const node = (id: string) => nodes.find((n) => n.id === id)!
  assert.deepEqual(ids(node('input').parents), ['start'])
  assert.equal(durationOf(node('start')), 19)
  assert.deepEqual(ids(node('order').parents), ['input'])
  assert.deepEqual(ids(node('hours').parents), ['input'])
  assert.equal(node('order').depth, node('hours').depth)
  assert.deepEqual(
    node('order-policy').events.map((e) => e.id),
    ['order-policy', 'match'],
  )
  assert.deepEqual(ids(node('cancel').parents), ['order-policy'])
  assert.deepEqual(ids(node('update').parents), ['cancel-policy', 'check'])
  assert.deepEqual(ids(node('reply').parents), ['info', 'update'])
  assert.deepEqual(ids(node('voice').parents), ['reply'])
  for (const [index, n] of nodes.entries()) {
    assert.ok(n.parents.every((p) => nodes.slice(0, index).includes(p)))
    assert.equal(n.depth, 1 + Math.max(-1, ...n.parents.map((p) => p.depth)))
  }
  assert.deepEqual(
    nodes.flatMap((n) => n.events.map((e) => e.id)).sort(),
    state.events.map((e) => e.id).sort(),
  )
})

test('仅剩审计记录时按事件 dependsOn 连接任务，缺失或前向引用不伪造父节点', () => {
  const nodes = dag([
    event('one', 'execution.created', { dependsOn: 'third' }, { taskId: 'first' }),
    event('two', 'execution.created', { dependsOn: 'first' }, { taskId: 'second' }),
    event('three', 'execution.created', { dependsOn: 'missing' }, { taskId: 'third' }),
  ])
  assert.deepEqual(
    nodes.map((n) => ids(n.parents)),
    [[], ['one'], []],
  )
})

test('下一轮开始后审批原任务，保留原回复时看到的待批状态，回执不接到新轮次', () => {
  const s = session('order')
  s.messages.push({ id: 'v', role: 'user', text: '谢谢', createdAt: 200 })
  const refs = { intentId: 'order', taskId: 'write' }
  const late = { ...refs, traceId: 't2', time: 300 }
  const events = [
    event('input', 'message.user', { messageId: 'u' }),
    event('intent', 'intent.recognized', {}, { intentId: 'order' }),
    event('job', 'execution.created', {}, refs),
    event('wait', 'execution.waiting_approval', {}, refs),
    event('answer', 'response.generated', { durationMs: 25 }),
    event('next', 'message.user', { messageId: 'v' }, { traceId: 't2', time: 200 }),
    event('approved', 'execution.approved', {}, late),
    event('control', 'task.control', { action: 'approve' }, late),
    event('sent', 'execution.dispatched', {}, late),
    event('done', 'execution.completed', { durationMs: 213 }, late),
  ]
  const [second, first] = sessionTraces({ events, tasks: [job('write', 'order')] }, s)
  assert.equal(second.id, 'v')
  assert.deepEqual(
    second.events.map((e) => e.id),
    ['next'],
  )
  const nodes = turnDag(first)
  const [waiting, approved] = nodes.filter((n) => n.kind === 'tool')
  assert.deepEqual(
    waiting.events.map((e) => e.id),
    ['job', 'wait'],
  )
  assert.equal(nodeState(waiting), 'pending')
  assert.equal(durationOf(waiting), undefined)
  assert.deepEqual(ids(approved.parents), ['answer', 'job'])
  assert.deepEqual(
    approved.events.map((e) => e.id),
    ['approved', 'control', 'sent', 'done'],
  )
  assert.equal(nodeState(approved), 'ok')
  assert.equal(durationOf(approved), 213)
  assert.equal(first.turn?.latency, 25)
})

test('未产生用户消息的识别失败可单独检查，跨会话复用轨迹、消息及任务编号仍隔离', () => {
  const refs = { traceId: 'orphan', time: 300 }
  const events = [
    event('user', 'message.user', { messageId: 'u' }),
    event('complete', 'model.completed', { inputTokens: 3, outputTokens: 2 }),
    event(
      'other',
      'model.completed',
      { inputTokens: 100, outputTokens: 200 },
      { sessionId: 'b', taskId: 'shared', intentId: 'order' },
    ),
    event('config', 'audio.configured', {}, refs),
    event('audio', 'audio.speech.started', {}, refs),
    event('preview', 'asr.preview', { durationMs: 77 }, refs),
    event('fail', 'asr.failed', {}, refs),
    event('unrelated', 'asr.completed', { durationMs: 999 }, { ...refs, sessionId: 'b' }),
    event('queue', 'asr.overloaded', {}, { traceId: 'queue', time: 400 }),
  ]
  const tasks = [{ ...job('shared', 'order'), sessionId: 'b' }]
  const [queue, failed, current] = sessionTraces({ events, tasks }, session('order'))
  assert.equal(queue.at, 400)
  assert.equal(nodeState(turnDag(queue)[0]), 'error')
  assert.equal(failed.turn, undefined)
  assert.equal(failed.id, 'trace-orphan')
  assert.deepEqual(
    failed.events.map((e) => e.id),
    ['audio', 'preview', 'fail'],
  )
  const [asr] = turnDag(failed)
  assert.equal(nodeState(asr), 'error')
  assert.equal(durationOf(asr), undefined)
  assert.deepEqual(
    current.events.map((e) => e.id),
    ['user', 'complete'],
  )
  assert.deepEqual(current.turn?.jobs, [])
  assert.equal(modelStats(current.events).total, 5)
})

test('APM 按字段汇总估算，已上报总量保持准确，历史缺失和明确零分开计数', () => {
  const measured = event('reported', 'model.completed', { inputTokens: 10, outputTokens: 5, totalTokens: 15 })
  const split = event('split', 'model.completed', {
    inputTokens: 17,
    outputTokens: 3,
    totalTokens: 20,
    estimatedTokens: ['input', 'output'],
  })
  const totals = modelStats([measured, split])
  assert.deepEqual(totals.estimated, ['input', 'output'])
  assert.deepEqual([totals.input, totals.output, totals.total], [27, 8, 35])
  assert.equal(formatCount(totals, 'total'), '35')
  assert.equal(formatCount(totals, 'input'), '≈ 27')
  const mixed = modelStats([
    measured,
    split,
    event('one', 'model.completed', {
      inputTokens: 0,
      outputTokens: 4,
      totalTokens: 4,
      estimatedTokens: ['output', 'total'],
    }),
    event('zero', 'model.completed', { inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    event('legacy', 'model.completed', { inputTokens: 0, outputTokens: 0 }),
    event('old', 'model.completed', { inputTokens: 1 }),
    event('ignored', 'model.failed', { inputTokens: 999, estimatedTokens: ['input'] }),
  ])
  assert.deepEqual(mixed.estimated, ['input', 'output', 'total'])
  assert.deepEqual([mixed.input, mixed.output, mixed.total], [28, 12, 40])
  assert.deepEqual([mixed.inputs, mixed.outputs, mixed.totals, mixed.completed], [5, 4, 4, 6])
  assert.deepEqual(modelStats([measured]).estimated, undefined)
  assert.equal(formatCount(mixed, 'total', mixed.totals < mixed.completed), '≥ ≈ 40')
  assert.equal(formatCount(modelStats([]), 'input', true), '—')
  assert.equal(formatCount(modelStats([measured]), 'output', true), '≥ 5')
})

test('首字等待与整次耗时分开，无时长和未上报 Token 保留空值；单侧计数只贡献下限', () => {
  for (const invalid of [NaN, Infinity, -1, null, undefined, '20']) assert.equal(ms(invalid), undefined)
  assert.equal(ms(0), 0)
  const partial = [
    event('start', 'model.started'),
    event('first', 'model.first_token', { durationMs: 12 }),
    event('empty', 'model.completed', { inputTokens: 0, outputTokens: 0 }),
  ]
  assert.equal(durationOf(dag(partial)[0]), undefined)
  assert.deepEqual(modelStats(partial), {
    completed: 1,
    failed: 0,
    input: null,
    output: null,
    total: null,
    inputs: 0,
    outputs: 0,
    totals: 0,
    first: 12,
  })
  const stats = modelStats([
    ...partial,
    event('first2', 'model.first_token', { durationMs: 70 }),
    event('bad', 'model.first_token', { durationMs: -1 }),
    event('instant', 'model.first_token', { durationMs: 0 }),
    event('full', 'model.completed', { inputTokens: 10, outputTokens: 5 }),
    event('total', 'model.completed', { totalTokens: 7 }),
    event('prompt', 'model.completed', { inputTokens: 3 }),
    event('zero', 'model.completed', { inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
    event('failed', 'model.failed', { inputTokens: 600 }),
    event('mock', 'model.simulated', { outputTokens: 500 }),
    event('mockError', 'model.simulation_failed'),
  ])
  assert.deepEqual(stats, {
    completed: 5,
    failed: 1,
    input: 13,
    output: 5,
    total: 25,
    inputs: 3,
    outputs: 2,
    totals: 3,
    first: 12,
  })
})

test('失败与新一轮模型调用节点独立，沙盒结果、故障、打断及被拒策略可区分', () => {
  const nodes = dag([
    event('start', 'model.started'),
    event('bad', 'model.failed', { durationMs: 75 }),
    event('retry', 'model.started'),
    event('again', 'model.first_token', { durationMs: 1 }),
    event('ok', 'model.completed', { durationMs: 0 }),
    event('sim', 'model.simulated', { sandbox: true }),
    event('simFail', 'model.simulation_failed', { sandbox: true }),
    event('stop', 'runtime.interrupted', { generation: true }),
  ])
  assert.deepEqual(nodes.map(nodeState), ['error', 'ok', 'simulated', 'error', 'interrupted'])
  assert.deepEqual(nodes.slice(0, 2).map(durationOf), [75, 0])
  assert.equal(failureEvent(event('blocked', 'policy.evaluated', { status: 'blocked' })), true)
  assert.equal(failureEvent(event('uncertain', 'execution.uncertain')), true)
  assert.equal(nodeState(dag([event('wait', 'model.started')])[0]), 'pending')
})

test('人工取消后的操作审计不能让已撤销任务重新显示待处理', () => {
  const refs = { taskId: 'one' }
  const nodes = dag([
    event('job', 'execution.waiting_approval', {}, refs),
    event('cancel', 'execution.cancelled', {}, refs),
    event('audit', 'task.control', { action: 'cancel' }, refs),
  ])
  assert.equal(nodeState(nodes.at(-1)!), 'interrupted')
})

test('重试后最新结果缺耗时，不能沿用前一次失败耗时', () => {
  const refs = { taskId: 'one' }
  const events = [
    event('job', 'execution.failed', { durationMs: 4 }, refs),
    event('retry', 'execution.retrying', {}, refs),
    event('dispatch', 'execution.dispatched', {}, refs),
    event('ok', 'execution.completed', {}, refs),
  ]
  const node = dag(events).at(-1)!
  assert.equal(nodeState(node), 'ok')
  assert.equal(durationOf(node), undefined)
})

test('打断或重启仅结束尚未完成的生成，不把首字延迟当总耗时或虚增已完成用量', () => {
  for (const type of ['runtime.interrupted', 'runtime.recovered']) {
    const events = [
      event('done', 'model.completed', { inputTokens: 1, outputTokens: 2 }),
      event('active', 'model.started'),
      event('first', 'model.first_token', { durationMs: 45 }),
      event('stop', type, { generation: true }),
    ]
    const nodes = dag(events)
    assert.deepEqual(nodes.map(nodeState), ['ok', 'interrupted', 'interrupted'])
    assert.equal(durationOf(nodes[1]), undefined)
    assert.equal(modelStats(events).completed, 1)
    assert.equal(modelStats(events).total, 3)
  }
})

test('审批后子任务连接前置结果，最后一次执行不含审批、退避和前次耗时', () => {
  const a = { taskId: 'parent' },
    b = { taskId: 'child' }
  const graph = dag([
    event('wait', 'execution.waiting_approval', {}, a),
    event('hold', 'execution.queued', { dependsOn: 'parent' }, b),
    event('answer', 'response.generated'),
    event('sent', 'execution.dispatched', {}, { ...a, time: 500 }),
    event('done', 'execution.completed', { durationMs: 460 }, { ...a, time: 560 }),
    event('ready', 'execution.dependency_ready', { dependsOn: 'parent' }, { ...b, time: 560 }),
    event('run1', 'execution.dispatched', {}, { ...b, time: 570 }),
    event('fail', 'execution.failed', { durationMs: 480 }, { ...b, time: 580 }),
    event('retry', 'execution.retrying', {}, { ...b, time: 590 }),
    event('run2', 'execution.dispatched', {}, { ...b, time: 780 }),
    event('end', 'execution.completed', { durationMs: 715 }, { ...b, time: 815 }),
  ])
  const final = graph.at(-1)!
  assert.deepEqual(ids(final.parents), ['answer', 'hold', 'sent'])
  assert.equal(durationOf(final), 715)
  assert.equal(attemptDuration(final), 35)
  assert.equal(attemptDuration(graph.at(-2)!), 60)
  assert.equal(attemptDuration(graph[0]), undefined)
  assert.equal(
    attemptDuration(dag([event('end', 'execution.completed', { durationMs: 20 }, a)])[0]),
    undefined,
  )
})
