import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { turnMentions } from '../server/turnMentions.ts'
import { turnFindings } from '../web/dialogueAnalysis.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { buildTurns, type Turn } from '../turns.ts'
import type { State } from '../shared.ts'
import { jobReceipts } from '../jobReceipts.ts'
import { readPreviewPlan } from '../conversation.ts'
import { dialogueTimeline } from '../web/dialogueTimeline.ts'
import { intentSchedule, liveSchedules, waitReason } from '../web/scheduleEvidence.ts'
import { previewPlan } from '../server/previewHistory.ts'
import { environment } from './httpFixture.ts'
import { realtimeFixture } from './guestRealtimeFixture.ts'

const text = '我要查订单 SC20260518，然后修改地址到杭州市文三路88号，再查物流，另外营业时间'
async function sample(t: Parameters<typeof environment>[0]) {
  const workspace = await environment(t)
  const { admin, guest, reopenWorkspace } = workspace
  const get = async (): Promise<State> => admin.call('/state')
  const base = (await get()).rules
  const policy = base.map(({ id, priority }) => ({
    id,
    priority: id === 'order.query' ? 50 : priority,
    parentId: id === 'order.address' ? 'order.query' : id === 'logistics.query' ? 'order.address' : undefined,
  }))
  await admin.call('/rules/priority/apply', { base, rules: policy })
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'chat' }, 201)
  const say = (text: string, partial = false) =>
    admin.call('/sessions/' + id + (partial ? '/partial' : '/messages'), { text })
  return { admin, guest, get, id, say, policy, reopenWorkspace, workspace }
}
function evidence(turn: Turn) {
  const source = { ...turn, sessionId: turn.session.id, messageId: turn.input.id }
  const steps = dialogueTimeline([turn], turn.session.id)
  const schedule = (through: (typeof steps)[number]) => intentSchedule(source, { steps, through })
  return { source, steps, schedule }
}
test('同句三级意图和独立查询按当时优先级展示，审批不占分派序号，重启和调序不改旧轮次', async (t) => {
  const { say, admin, get, id, reopenWorkspace, policy, workspace } = await sample(t)
  await say('我想查订单 SC20260518，然后修改地址到杭州市文三路88号', true)
  await say(text, true)
  await say(text + '。', true)
  let state = await get()
  assert.equal(state.tasks.length, 0)
  assert.equal(state.sessions[0].intents.length, 1)
  assert.equal(state.sessions[0].intents[0].status, 'provisional')
  await say(text)
  state = await get()
  const [turn] = buildTurns(state)
  const { steps, schedule, source } = evidence(turn)
  const before = structuredClone(turn)
  const visible = intentSchedule(source)
  assert.deepEqual(
    visible.rows.map((r) => [
      r.intent.type,
      r.rank,
      r.priority,
      r.parent?.rank,
      r.depth,
      r.status,
      r.dispatch?.order,
    ]),
    [
      ['order.query', 1, 50, undefined, 0, 'completed', 1],
      ['order.address', 2, 70, 1, 1, 'waiting_approval', undefined],
      ['logistics.query', 3, 60, 2, 2, 'dependent', undefined],
      ['knowledge.query', 4, 30, undefined, 0, 'completed', 2],
    ],
  )
  const predicted = steps.filter((s) => s.stage === 'preview')
  assert.deepEqual(
    predicted.map((s) => s.reading?.plan?.count),
    [2, 4],
  )
  assert.equal(predicted[1].label, '候选变化')
  assert.equal(predicted[1].reading?.plan?.items[1].approval, true)
  assert.deepEqual(
    predicted[1].reading?.plan?.items.map((i) => i.parent),
    [undefined, 1, 2, undefined],
  )
  assert.doesNotMatch(
    JSON.stringify(turn.input.caseInfo?.previews),
    /杭州市|SC2026|parentIntentId|intentId|entities/,
  )
  assert.deepEqual(schedule(predicted.at(-1)!).rows, [])
  assert.equal(schedule(steps.find((s) => s.stage === 'intent')!).rows.length, 1)
  assert.deepEqual(
    schedule(steps.find((s) => s.event?.type === 'execution.dispatched')!).rows.map((r) => r.status),
    ['running', 'dependent', 'dependent', 'queued'],
  )
  assert.deepEqual(
    schedule(steps.at(-1)!).rows.map((r) => r.status),
    visible.rows.map((r) => r.status),
  )
  assert.deepEqual(turn, before)
  const address = turn.jobs.find((j) => j.capabilityId === 'order.address')!
  await admin.call('/tasks/' + address.id + '/approve', {})
  const after = await get()
  const done = evidence(buildTurns(after)[0])
  assert.deepEqual(
    intentSchedule(done.source).rows.map((r) => r.dispatch?.order),
    [1, 3, 4, 2],
  )
  const waiting = done.steps.find((s) => s.event?.type === 'execution.waiting_approval')!
  const approved = done.steps.find((s) => s.event?.type === 'execution.approved')!
  const earlier = done.schedule(waiting)
  const third = visible.rows[2].intent.id
  assert.equal(waitReason(visible.rows, third)?.key, waiting.key)
  assert.equal(waitReason(earlier.rows, third)?.cause.rank, 2)
  assert.equal(waitReason(earlier.rows)?.key, waiting.key)
  assert.equal(waitReason(done.schedule(approved).rows, third)?.key, approved.key)
  assert.equal(waitReason(done.schedule(done.steps.at(-1)!).rows, third), undefined)
  const firstDispatch = done.steps.find((s) => s.event?.type === 'execution.dispatched')!
  const atStart = done.schedule(firstDispatch)
  assert.equal(waitReason(atStart.rows, third)?.cause.rank, 1)
  assert.equal(waitReason(atStart.rows, third)?.key, firstDispatch.key)
  assert.equal(waitReason(atStart.rows, atStart.rows[3].intent.id), undefined)
  assert.equal(earlier.rows[2].status, 'dependent')
  assert.equal(earlier.rows[1].dispatch, undefined)
  assert.equal(done.schedule(approved).rows[1].status, 'approved')
  assert.equal(done.schedule(approved).rows[2].dispatch, undefined)
  assert.deepEqual(
    done.schedule(done.steps.at(-1)!).rows.map((r) => r.status),
    Array(4).fill('completed'),
  )
  assert.deepEqual(done.schedule(waiting), earlier)
  await admin.call('/rules/priority/apply', {
    base: after.rules,
    rules: policy.map((r) => ({ ...r, priority: 0, parentId: undefined })),
  })
  await reopenWorkspace()
  const reopened = await get()
  const saved = evidence(buildTurns(reopened)[0])
  assert.deepEqual(
    intentSchedule(saved.source).rows.map((r) => [r.priority, r.parent?.rank]),
    [
      [50, undefined],
      [70, 1],
      [60, 2],
      [30, undefined],
    ],
  )
  const expected = saved.steps.filter((s) => s.stage === 'tool' && s.event).map((s) => s.key)
  assert.ok(expected.length >= 9)
  const jobs = new Map(saved.source.jobs.map((j) => [j.id, j]))
  const original = saved.source.events
  for (let n = 0; n <= original.length; n++) {
    const events = original.slice(n)
    assert.deepEqual(
      jobReceipts(jobs, events).map((r) => r.event.id),
      expected,
    )
    assert.deepEqual(
      jobReceipts(
        jobs,
        original.filter((_, i) => i !== n),
      ).map((r) => r.event.id),
      expected,
    )
    const partial = evidence({ ...saved.source, events })
    assert.deepEqual(
      partial.steps.filter((s) => s.stage === 'tool').map((s) => s.key),
      expected,
    )
  }
  assert.doesNotMatch(
    JSON.stringify(Array.from(jobs.values(), (j) => j.receiptLog)),
    /SC202605|文三路|杭州市|查询订单|operator|payload|input|result/,
  )
  for (let n = 0; n < 3002; n++) workspace.store.emit('fixture.rotation')
  workspace.store.save()
  await reopenWorkspace()
  const rotated = await get()
  assert.equal(rotated.events.length, 3000)
  assert.ok(rotated.events.every((e) => e.type === 'fixture.rotation'))
  const compact = evidence(buildTurns(rotated)[0])
  assert.deepEqual(
    compact.steps.filter((s) => s.stage === 'preview').map((s) => s.reading?.plan?.count),
    [2, 4],
  )
  const archivedSteps = (view: typeof saved) =>
    view.steps
      .filter((s) => s.stage === 'intent' || s.stage === 'tool')
      .map((s) => [s.key, s.actor, s.at, s.label])
  assert.deepEqual(archivedSteps(compact), archivedSteps(saved))
  assert.deepEqual(
    compact.source.input.caseInfo?.registrations?.map((r) => r.range && text.slice(...r.range)),
    ['订单', '修改地址', '物流', '营业时间'],
  )
  const archived = compact.steps.filter((s) => s.stage === 'tool')
  assert.deepEqual(
    archived.map((s) => s.key),
    expected,
  )
  assert.ok(archived.every((s) => s.partial && s.event))
  for (const view of [intentSchedule(compact.source), compact.schedule(compact.steps.at(-1)!)]) {
    assert.equal(view.incomplete, false)
    assert.deepEqual(
      view.rows.map((r) => r.dispatch?.order),
      [1, 3, 4, 2],
    )
    assert.deepEqual(
      view.rows.map((r) => r.status),
      Array(4).fill('completed'),
    )
  }
  const wait = archived.find((s) => s.event?.type === 'execution.waiting_approval')!
  assert.equal(compact.schedule(wait).rows[2].status, 'dependent')
  assert.equal(waitReason(compact.schedule(wait).rows, third)?.key, waiting.key)
  // If the state survives without its receipt, the old queued state must
  // not be offered as proof of the later approval wait.
  const lost = {
    ...source,
    events: source.events.filter((e) => e.id !== waiting.key),
    jobs: source.jobs.map((j) => ({ ...j, receiptLog: undefined })),
  }
  assert.equal(waitReason(intentSchedule(lost).rows, third), undefined)
  assert.equal(compact.schedule(wait).rows[1].dispatch, undefined)
  for (const sessionId of ['foreign', undefined]) {
    const legacy = evidence({
      ...compact.source,
      jobs: compact.source.jobs.map((j) => ({
        ...j,
        receiptLog: sessionId ? { ...j.receiptLog!, sessionId } : undefined,
      })),
    })
    for (const view of [intentSchedule(legacy.source), legacy.schedule(legacy.steps.at(-1)!)]) {
      assert.equal(view.incomplete, true)
      assert.ok(view.rows.every((r) => !r.dispatch))
    }
  }
  assert.equal(
    liveSchedules(new Map([[turn.input.id, turn.intents]]), id, state).get(turn.input.id)?.rows[2].status,
    'dependent',
  )
})

test('重复分派和多步骤只算一个启动，忽略串会话、错意图、缺失游标、父链环和已轮换的首次尝试', async (t) => {
  const { get, say } = await sample(t)
  await say(text)
  const [turn] = buildTurns(await get())
  const { source, steps, schedule } = evidence(turn)
  const first = source.events.find((e) => e.type === 'execution.dispatched')!
  const extra = { ...first, id: 'retry', data: { ...first.data, attempts: 2 } }
  const job = source.jobs.find((j) => j.id === first.taskId)!
  const multiple = { ...job, id: 'another-task' }
  const updated = {
    ...source,
    jobs: [...source.jobs, multiple],
    events: [
      { ...first, sessionId: 'other', intentId: turn.intents[3].id, id: 'foreign' },
      { ...first, intentId: turn.intents[3].id, id: 'invalid' },
      first,
      extra,
      { ...first, id: 'second-call', taskId: multiple.id },
      ...source.events,
    ],
  }
  const checked = intentSchedule(updated)
  assert.equal(checked.incomplete, false)
  assert.deepEqual(
    checked.rows.map((r) => r.dispatch?.order),
    [1, undefined, undefined, 2],
  )
  assert.equal(checked.rows[0].dispatch?.key, first.id)
  assert.equal(intentSchedule({ ...updated, events: [extra, ...source.events] }).incomplete, true)
  assert.equal(schedule({ ...steps[0], key: 'missing' }).rows.length, 0)
  const legacy = intentSchedule({
    ...source,
    intents: source.intents.map((i, n) => ({
      ...i,
      priority: n ? undefined : 0,
      rank: undefined,
      parentIntentId: n === 0 ? i.id : 'absent',
    })),
  })
  assert.equal(legacy.rows[0].priority, 0)
  assert.equal(legacy.ranked, false)
  assert.ok(legacy.rows.every((r) => r.depth === 0 && !r.parent && !r.rank))
  assert.equal(legacy.rows[1].priority, undefined)
  const protectedPlan = previewPlan(Array.from({ length: 16 }, () => ({ intent: turn.intents[0] })))!
  assert.equal(protectedPlan.items.length, 8)
  assert.equal(protectedPlan.count, 16)
  const malformed = {
    count: 2,
    items: [
      { type: 'order.query', parent: 1, entities: { orderId: 'private' } },
      { type: 'logistics.query', parent: -1, missing: 'private' },
    ],
  }
  assert.deepEqual(readPreviewPlan(malformed), {
    count: 2,
    items: [{ type: 'order.query' }, { type: 'logistics.query' }],
  })
})

test('撤回待审批的父请求终止子链，独立查询按自己的回执完成', async (t) => {
  const { get, say } = await sample(t)
  await say(text)
  await say('撤回订单 SC20260518 的改地址申请')
  const state = await get()
  const [turn] = buildTurns(state).filter((t) => t.ordinal === 1)
  const { source, steps, schedule } = evidence(turn)
  const last = intentSchedule(source)
  assert.deepEqual(
    last.rows.map((r) => r.status),
    ['completed', 'cancelled', 'cancelled', 'completed'],
  )
  assert.deepEqual(
    last.rows.map((r) => r.dispatch?.order),
    [1, undefined, undefined, 2],
  )
  assert.deepEqual(
    schedule(steps.at(-1)!).rows.map((r) => r.status),
    last.rows.map((r) => r.status),
  )
  assert.equal(
    schedule(steps.find((s) => s.event?.type === 'execution.waiting_approval')!).rows[2].status,
    'dependent',
  )
  assert.equal(state.orders!.find((o) => o.id === 'SC20260518')!.address.includes('文三路88'), false)
})
test(
  '访客语音仅向员工提供候选类别和关系，预判不生成任务或在客户端透露优先级',
  { timeout: 15000 },
  async (t) => {
    const f = await realtimeFixture(t)
    const mic = await f.open('hybrid', true)
    const original = '查订单 SC20260518，再查物流 SC20260519'
    f.turns.push({ draft: original, text: '营业时间' })
    mic.send(1)
    await mic.next('start')
    mic.send(2)
    const partial = await mic.next('partial')
    assert.ok(partial.estimate.labels.length > 1)
    assert.doesNotMatch(JSON.stringify(partial.estimate), /priority|parent|SC2026|plan/)
    const event = f.state.events.find((e) => e.type === 'voice.intent')!
    assert.deepEqual(
      readPreviewPlan(event.data.plan)?.items.map((i) => i.priority),
      [60, 20],
    )
    assert.doesNotMatch(JSON.stringify(event.data), /SC2026|entities|text|intentId|ruleId/)
    assert.equal(f.state.tasks.length, 0)
    assert.equal(f.session.intents.length, 0)
    mic.send(3)
    await mic.next('final')
    for (let i = 0; i < 200 && (f.session.messages.length < 2 || f.session.pendingReply); i++) await delay(10)
    const messages = f.session.messages
    assert.doesNotMatch(JSON.stringify(messages[0].caseInfo?.previews), /SC2026/)
    assert.equal(messages[0].caseInfo?.previews?.steps[0].plan?.count, 2)
    assert.deepEqual(
      f.state.tasks.map((t) => t.capabilityId),
      ['knowledge.query'],
    )
  },
)

test('多次暂停子任务后保留首发和最后状态，完整事件去重，回滚的审批不能写入回放', async (t) => {
  const { get, say, admin, workspace, reopenWorkspace } = await sample(t)
  await say(text)
  const before = await get()
  const child = before.tasks.find((j) => j.capabilityId === 'logistics.query')!
  const parent = before.tasks.find((j) => j.capabilityId === 'order.address')!
  const path = '/tasks/' + child.id + '/'
  const approve = '/tasks/' + parent.id + '/approve'
  const db = new DatabaseSync(join(workspace.dir, 'studio.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER stop_review BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='execution.approved' BEGIN SELECT RAISE(ABORT,'test_rollback'); END",
    )
    const attempt = await admin.request(approve, {})
    assert.ok(!attempt.ok)
    await attempt.text()
  } finally {
    db.exec('DROP TRIGGER IF EXISTS stop_review')
    db.close()
  }
  assert.deepEqual((await get()).tasks, before.tasks)
  for (let n = 0; n < 12; n++) {
    await admin.call(path + 'pause', {})
    await admin.call(path + 'resume', {})
  }
  await reopenWorkspace()
  const current = await get()
  assert.deepEqual(current.tasks.find((j) => j.id === parent.id)!.receiptLog, parent.receiptLog)
  await admin.call(approve, {})
  const after = await get()
  const log = after.tasks.find((j) => j.id === child.id)!.receiptLog!
  assert.equal(log.items.length, 16)
  assert.equal(log.items.filter((i) => i.type === 'execution.dispatched').length, 1)
  assert.equal(log.items.at(-1)?.type, 'execution.completed')
  const complete = evidence(buildTurns(after)[0])
  assert.equal(complete.steps.filter((s) => s.gap).length, 0)
  assert.equal(complete.steps.filter((s) => s.event?.type === 'execution.paused').length, 12)
  assert.equal(complete.steps.filter((s) => s.event?.type === 'execution.approved').length, 1)
  const clipped = evidence({ ...complete.source, events: [] })
  assert.equal(clipped.steps.filter((s) => s.gap).length, 1)
  assert.equal(clipped.schedule(clipped.steps.at(-1)!).rows[2].dispatch?.order, 4)
  assert.equal(clipped.schedule(clipped.steps.at(-1)!).rows[2].status, 'completed')
  const firstLost = complete.source.events.findIndex((e) => e.id === log.items.find((i) => i.gap)?.gap)
  assert.ok(firstLost > 0)
  const tail = complete.source.events.slice(firstLost + 1)
  const partial = evidence({ ...complete.source, events: tail })
  assert.deepEqual(
    partial.steps.filter((s) => s.gap).map((s) => s.key),
    [tail.find((e) => e.taskId === child.id && e.type === 'execution.paused')!.id],
  )
  const truncated = clipped.steps.map((s) =>
    s.actor === child.intentId && s.event?.type === 'execution.completed' ? { ...s, gap: true } : s,
  )
  assert.equal(
    turnFindings(truncated, truncated.at(-1)!).find(
      (f) => f.step.actor === child.intentId && f.step.event?.type === 'execution.completed',
    )?.span,
    undefined,
  )
})

test('多意图原话只标注单一、不冲突的真实词位，拒绝词、重复、缺失和跨轮补值保持未定位', async (t) => {
  const { say, get } = await sample(t)
  await say(text)
  const { rules } = await get()
  const [{ intents }] = buildTurns(await get())
  const matches = (s: string, participants = intents) => {
    const ranges = turnMentions(s, participants, rules)
    return participants.map((i) => {
      const r = ranges.get(i.id)
      return r && s.slice(...r)
    })
  }
  assert.deepEqual(matches('🌟营业时间，修改地址，查物流，查订单'), ['订单', '修改地址', '物流', '营业时间'])
  assert.deepEqual(matches('不要修改地址，物流和快递，订单订单'), [
    undefined,
    undefined,
    undefined,
    undefined,
  ])
  assert.deepEqual(matches('查物流', [intents[2], { ...intents[2], id: 'repeat' }]), [undefined, undefined])
  assert.deepEqual(
    matches('补单 SC20260518，查SC20260519', [
      intents[0],
      { ...intents[0], id: 'another', entities: { orderId: 'SC20260519' } },
    ]),
    ['SC20260518', 'SC20260519'],
  )
})
