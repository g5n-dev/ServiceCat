import assert from 'node:assert/strict'
import { test } from 'node:test'
import { environment } from './httpFixture.ts'
import type { State, EventRecord } from '../shared.ts'
import { buildTurns } from '../turns.ts'
import { replaySequence } from '../web/replaySequence.ts'
import { turnFindings } from '../web/dialogueAnalysis.ts'
import { recordedPath, livePath } from '../web/intentPath.ts'
import { dialogueTimeline, type Step } from '../web/dialogueTimeline.ts'
import { activeVoicePreview, latestIntent, locksIntent, slotHistory } from '../web/intentReading.ts'
import { entitySpans, spokenOrders, mentionIndex, type Mention } from '../web/dialogueEntities.ts'
import { previewHistory } from '../server/previewHistory.ts'

test('预判修订仅归本次输入，补槽沿原意图，审批与执行各有凭据，重启和事件轮换可复盘', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'voice' }, 201)
  const send = (text: string, partial = false) =>
    admin.call('/sessions/' + id + (partial ? '/partial' : '/messages'), { text })
  await send('我想修改收货地址')
  await send('SC20260519')
  await send('改到杭州市西湖区文三路 88 号')
  await send('查订单 SC20260518', true)
  await send('查订单 SC20260518。', true)
  await send('查物流 SC20260519', true)
  await send('查物流 SC20260519')
  const verify = (state: State) => {
    const turns = buildTurns(state)
    const before = structuredClone(turns)
    const steps = dialogueTimeline(turns, id)
    assert.deepEqual(turns, before)
    const read = replaySequence()
    const session = turns[0].session
    const initial = read(state, session)
    const events = [...state.events, { ...state.events[0], id: 'unrelated', sessionId: 'elsewhere' }]
    const tasks = [...state.tasks, { ...state.tasks[0], id: 'unrelated', sessionId: 'elsewhere' }]
    assert.equal(read({ events, tasks }, session), initial)
    tasks[0] = { ...tasks[0], status: 'failed' }
    const next = read({ events, tasks }, session)
    assert.notEqual(next, initial)
    assert.notEqual(read({ events: [], tasks }, session), next)
    assert.notEqual(read(state, { ...session }), initial)
    const decisions = steps.filter((s) => s.stage === 'intent')
    assert.deepEqual(
      decisions.slice(0, 3).map((s) => s.reading?.missing),
      [['orderId'], ['address'], []],
    )
    assert.deepEqual(
      decisions.slice(0, 3).map((s) => s.origin),
      [undefined, 1, 2],
    )
    assert.deepEqual(
      decisions[1].changes.map((c) => c.kind),
      ['已补齐', '待补充'],
    )
    assert.deepEqual(
      decisions[2].changes.map((c) => c.kind),
      ['沿用', '已补齐'],
    )
    assert.deepEqual(
      decisions.slice(0, 3).map((s) => s.locked),
      [true, true, true],
    )
    assert.equal(decisions[3].switched, '意图切换')
    assert.equal(decisions[3].previous?.type, decisions[2].reading?.type)
    assert.notEqual(decisions[3].previous?.type, decisions[3].reading?.type)
    const reads = steps.filter((s) => s.stage === 'prefetch')
    assert.ok(reads.every((s) => !s.job))
    assert.ok(reads.some((s) => s.detail === 'SC20260518'))
    const pre = steps.filter((s) => s.stage === 'preview')
    assert.equal(pre.length, 2)
    assert.equal(pre[1].switched, '预判变化')
    assert.deepEqual(pre[1].changes, [
      { name: 'orderId', before: 'SC20260518', after: 'SC20260519', kind: '已更正' },
    ])
    assert.equal(pre[1].text, '查物流 SC20260519')
    assert.deepEqual(
      pre.map((s) => s.turn.ordinal),
      [4, 4],
    )
    assert.deepEqual(
      steps.filter((s) => s.job && s.turn.ordinal === 3).map((s) => s.label),
      ['等待审批'],
    )
    assert.deepEqual(
      steps.filter((s) => s.job && s.turn.ordinal === 4).map((s) => s.label),
      ['分派任务', '任务完成'],
    )
    const history = turns[0].input.caseInfo?.previews
    assert.equal(history?.steps.length, 2)
    assert.doesNotMatch(JSON.stringify(history), /SC2026|查询订单|查物流/)
    assert.equal(steps.length, new Set(steps.map((s) => s.key)).size)
    const older = dialogueTimeline(buildTurns({ ...state, events: [] }), id)
    assert.deepEqual(
      older.filter((s) => s.stage === 'intent').map((s) => s.locked),
      decisions.map((s) => s.locked),
    )
    const snapshots = older.filter((s) => s.stage === 'preview')
    assert.equal(snapshots.length, 2)
    assert.equal(snapshots[1].changes[0].kind, '已更正')
    assert.equal(snapshots[1].text, undefined)
    assert.ok(snapshots.every((s) => s.partial))
    assert.deepEqual(
      older.filter((s) => s.job).map((s) => s.label),
      ['等待审批', '任务完成'],
    )
  }
  verify(await admin.call('/state'))
  await reopenWorkspace()
  verify(await admin.call('/state'))
})

test('同轮并行订单彼此独立，历史筛选不借用其他会话，清空临时稿后不串入后续终稿', async (t) => {
  const { admin } = await environment(t)
  const ids: string[] = []
  for (let n = 0; n < 2; n++) {
    const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'chat' }, 201)
    ids.push(id)
    const path = '/sessions/' + id
    await admin.call(path + '/partial', { text: '查订单 SC99999999' })
    await admin.call(path + '/partial', { text: '' })
    await admin.call(path + '/messages', { text: '查订单 SC20260518，再查物流 SC20260519' })
  }
  const state: State = await admin.call('/state')
  const turns = buildTurns(state)
  for (const id of ids) {
    const steps = dialogueTimeline(turns, id)
    const decisions = steps.filter((s) => s.stage === 'intent')
    assert.equal(decisions.length, 2)
    assert.ok(steps.every((s) => s.turn.session.id === id && !s.switched && s.stage !== 'preview'))
    assert.ok(decisions.every((s) => s.changes.every((c) => c.before === undefined)))
    assert.deepEqual(
      new Set(steps.filter((s) => s.job).map((s) => s.job?.input.orderId)),
      new Set(['SC20260518', 'SC20260519']),
    )
    assert.ok(steps.filter((s) => s.job).every((s) => s.reading?.slots.orderId === s.job?.input.orderId))
  }
})

test('预判摘要保存首项及最近变化，不存未提交的参数和原文，同词不同语音回执隔离', () => {
  function sample(n: number, owner = 'turn'): EventRecord {
    return {
      sessionId: 's',
      time: n,
      id: String(n),
      type: 'voice.intent',
      traceId: 'speech',
      tenantId: 't',
      version: 1,
      data: {
        turnId: owner,
        revision: n,
        type: n % 2 ? 'order.query' : 'logistics.query',
        source: 'rules',
        text: '私密',
        entities: { address: '地点' },
      },
    }
  }
  const rows = Array.from({ length: 46 }, (_, i) => sample(i + 1))
  rows.push(sample(47, 'other'))
  const history = previewHistory(rows, 's', 'turn')!
  assert.equal(history.steps.length, 24)
  assert.equal(history.steps.at(0)?.revision, 1)
  assert.equal(history.steps.at(-1)?.revision, 46)
  assert.ok(history.truncated)
  assert.doesNotMatch(JSON.stringify(history), /私密|地点|other/)
  assert.equal(previewHistory(rows, 'other', 'turn'), undefined)
  const session = { id: 's', status: 'active', messages: [] } as unknown as State['sessions'][number]
  assert.equal(activeVoicePreview(session, rows)?.id, '47')
  assert.equal(
    activeVoicePreview(session, [...rows, { ...sample(48), data: { type: '', turnId: 'other' } }]),
    undefined,
  )
})

test('会话实体目录不含关联案例、描述和正文，客户和坐席没有知识管理权限', async (t) => {
  const { admin, guest, account } = await environment(t)
  const root = '/knowledge/ontology'
  const item = {
    name: '银杉耳机',
    type: 'product',
    identifier: { kind: 'product', prefix: 'ZX', digits: 4 },
    description: '不应展示',
  }
  await admin.call(root + '/nodes', item)
  const path = root + '/mentions'
  const rows: Mention[] = await admin.call(path)
  assert.deepEqual(await (await account('operator')).call(path), rows)
  const node = rows.find((n) => n.name === item.name)!
  assert.deepEqual(Object.keys(node).sort(), ['id', 'identifier', 'name', 'type'])
  assert.ok(rows.some((n) => n.type === 'keyword'))
  assert.doesNotMatch(JSON.stringify(rows), /不应展示|messageId|sessionId/)
  await guest.call(path, undefined, 403)
  await (await account('agent')).call(path, undefined, 403)
})

test('精确实体标注保留大小写、全宽字符、重复词和 emoji 偏移；槽位优先，不把单词的一部分误标为编号', () => {
  const nodes: Mention[] = [
    { id: 'a', type: 'product', name: '银杉耳机', identifier: { prefix: 'ZX', kind: 'product', digits: 4 } },
    { id: 'b', type: 'organization', name: '银杉' },
    { id: 'c', type: 'keyword', name: 'track' },
    { id: 'd', type: 'keyword', name: '耳机' },
  ]
  const index = mentionIndex(nodes)
  const text = '🌳银杉耳机 ＺＸ００６８ track TRACK tracking A-SC20260519 SC20260519 银杉耳机'
  const matches = entitySpans(text, [], index)
  assert.deepEqual(
    matches.map((s) => text.slice(s.start, s.end)),
    ['银杉耳机', 'ＺＸ００６８', 'track', 'TRACK', 'SC20260519', '银杉耳机'],
  )
  assert.deepEqual(
    matches.map((s) => s.mentions.map((n) => n.id).join()),
    ['a', 'a', 'c', 'c', '', 'a'],
  )
  const original = structuredClone(nodes)
  const spans = entitySpans(
    '银杉耳机科技园',
    [
      {
        id: 'a',
        type: 'order.address',
        confidence: 1,
        revision: 1,
        status: 'matched',
        risk: 'high',
        createdAt: 1,
        entities: { address: '银杉耳机科技园' },
      },
    ],
    index,
  )
  assert.equal(spans.length, 1)
  assert.equal(spans[0].end, 7)
  assert.equal(spans[0].fields[0].name, 'address')
  assert.equal(spans[0].mentions.length, 0)
  assert.deepEqual(nodes, original)
})

test('同轮独立订单按原文选择，保留服务端优先级，重号、父子和缺少原文时不猜顺序', () => {
  const plans = ['SC20260519', 'SC20260518'].map((orderId, n) => ({
    id: 'order-' + n,
    type: 'order.query',
    rank: n + 1,
    confidence: 1,
    revision: 1,
    status: 'matched',
    risk: 'low' as const,
    createdAt: 1,
    entities: { orderId },
  }))
  const text = '查订单 ＳＣ２０２６０５１８ 再查物流 sc20260519'
  const original = structuredClone(plans)
  assert.deepEqual(
    spokenOrders(plans, text).map((i) => i.rank),
    [2, 1],
  )
  assert.deepEqual(plans, original)
  for (const value of [undefined, 'SC20260518', text + ' SC20260518', 'ABC_SC20260518 SC20260519']) {
    assert.equal(spokenOrders(plans, value), plans)
  }
  const child = [plans[0], { ...plans[1], parentIntentId: plans[0].id }]
  const same = [plans[0], { ...plans[1], entities: plans[0].entities }]
  assert.equal(spokenOrders(child, text), child)
  assert.equal(spokenOrders(same, text), same)
})

test('从已锁定到待补、取消、未匹配的状态独立，只在明确的续接关系里保留槽位轨迹', async (t) => {
  const { admin } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'chat' }, 201)
  const path = '/sessions/' + id + '/messages'
  for (const text of ['我想修改收货地址', 'SC20260518', '地址改为上海市徐汇区天平路100号'])
    await admin.call(path, { text })
  const state: State = await admin.call('/state')
  const session = state.sessions.find((row) => row.id === id)!
  const last = latestIntent(session)!
  assert.ok(locksIntent(last))
  assert.equal(locksIntent({ ...last, status: 'blocked' }), false)
  assert.equal(locksIntent({ ...last, status: 'cancelled' }), false)
  assert.equal(locksIntent({ ...last, status: 'provisional' }), false)
  const current = slotHistory(session, state.events, last)
  assert.deepEqual(
    current.map((s) => [s.change.name, s.change.kind]),
    [
      ['orderId', '待补充'],
      ['orderId', '已补齐'],
      ['address', '待补充'],
      ['address', '已补齐'],
    ],
  )
  assert.equal(new Set(current.map((s) => s.key)).size, current.length)
  assert.equal(slotHistory(session, state.events, { ...last, resumesId: undefined }).length, 2)
  const provisional = {
    ...last,
    id: 'tentative',
    messageId: undefined,
    type: 'unknown',
    status: 'provisional',
  }
  session.intents.push(provisional)
  assert.equal(latestIntent(session), last)
  provisional.status = 'unknown'
  assert.equal(latestIntent(session), provisional)
  assert.equal(locksIntent(provisional), false)
})

test('同一录音的版本可还原，预判与终稿含同组并列意图时不虚报切换', async (t) => {
  const { admin } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'voice' }, 201)
  await admin.call('/sessions/' + id + '/messages', { text: '查订单 SC20260518，再查物流 SC20260519' })
  const state: State = await admin.call('/state')
  const turn = buildTurns(state).find((t) => t.session.id === id)!
  const entry = turn.events.find((e) => e.type === 'intent.recognized')!
  const make = (n: number, labels: string[], type: string, slots?: Record<string, number>): EventRecord => ({
    ...entry,
    id: 'voice-' + n,
    type: 'voice.intent',
    time: turn.input.createdAt - 120 + n,
    intentId: undefined,
    data: { turnId: turn.input.id, type, revision: n, labels, source: 'rules', slots },
  })
  const drafts = [
    make(1, ['订单查询'], 'order.query', { orderId: 1 }),
    make(2, ['订单查询'], 'order.query', { orderId: 2 }),
    make(3, ['订单查询', '物流查询'], 'order.query / logistics.query'),
  ]
  turn.events.unshift(...drafts)
  turn.input.caseInfo = { ...turn.input.caseInfo, previews: previewHistory(drafts, id, turn.input.id) }
  const steps = dialogueTimeline([turn], id)
  assert.equal(steps.filter((s) => s.stage === 'intent' && s.switched).length, 0)
  assert.equal(steps.filter((s) => s.stage === 'preview' && s.switched).length, 1)
  const initial = steps.find((s) => s.stage === 'preview')!
  const findings = turnFindings(steps, initial)
  assert.deepEqual(findings[0].span, { label: '提前', ms: 119 })
  assert.deepEqual(findings.find((f) => f.label === '已更正')?.field, {
    name: 'orderId',
    before: 1,
    after: 2,
    kind: '已更正',
  })
  const archive = slotHistory(turn.session, [], turn.intents[0])
  assert.equal(archive.at(-1)?.change.kind, '终稿值')
  assert.equal(archive.at(-1)?.change.before, undefined)
  assert.deepEqual(
    slotHistory(turn.session, turn.events, turn.intents[1]).map((s) => s.change.kind),
    ['已识别'],
  )
  const secondary = steps.filter((s) => s.actor === turn.intents[1].id)
  assert.ok(secondary.every((s) => s.changes.every((c) => c.before === undefined)))
  const trace = livePath(turn.events, turn.jobs, id, turn.intents[0].id)
  assert.ok(trace.length)
  assert.deepEqual(
    trace.map((p) => p.key),
    steps.filter((s) => s.actor === turn.intents[0].id && s.point).map((s) => s.point!.key),
  )
  assert.deepEqual(livePath(turn.events, turn.jobs, 'unrelated', turn.intents[0].id), [])
})

test('流程路径使用已记录的名字和条件，历史格式不完整时不猜测分支', () => {
  const data = {
    flowId: 'f',
    nodeIds: ['a', 'b'],
    steps: ['识别 · order.query', '开始', '检查地址', '风险校验'],
    branches: [{ nodeId: 'b', branch: 'no' }],
    testedSlots: [{ nodeId: 'b', field: 'address' }],
  }
  const e = {
    id: 'e',
    time: 100,
    sessionId: 's',
    intentId: 'i',
    type: 'policy.evaluated',
    data,
  } as unknown as EventRecord
  const points = recordedPath(e)
  assert.deepEqual(
    points.map((p) => p.title),
    ['开始', '检查地址'],
  )
  assert.equal(points[0].field, undefined)
  assert.equal(points[1].field, 'address')
  const prefixed = ['顺序 1 · 优先级 60', '当前主题 · 售后', '采用会话背景中的订单号', ...data.steps]
  assert.deepEqual(recordedPath({ ...e, data: { ...data, steps: prefixed } }), points)
  assert.deepEqual(recordedPath({ ...e, data: { ...data, nodeOffset: 4, steps: prefixed } }), points)
  assert.deepEqual(recordedPath({ ...e, data: { ...data, nodeOffset: 8, steps: prefixed } }), [])
  assert.equal(points[1].branch, 'no')
  assert.equal(recordedPath({ ...e, data: { ...data, branches: [] } })[1].branch, undefined)
  assert.deepEqual(recordedPath({ ...e, data: { ...data, steps: ['识别 · order.query', '开始'] } }), [])
  assert.deepEqual(recordedPath({ ...e, data: { ...data, steps: ['开始', '检查地址', '风险校验'] } }), [])
})

test('分析按同轮同一任务配对审批与实际调用，重试只计最后一次，摘要不会补造时长', () => {
  const event = (type: string, id: string, at: number, turnId = 'one') =>
    ({
      key: id + '-' + at,
      stage: 'tool',
      changes: [],
      label: type,
      at,
      turn: { input: { id: turnId }, session: { id: 's' } },
      job: { id },
      event: { type: 'execution.' + type },
    }) as unknown as Step
  const rows = [
    event('waiting_approval', 'a', 2),
    event('waiting_approval', 'b', 4),
    event('waiting_approval', 'a', 6, 'other'),
    event('approval_invalidated', 'b', 8),
    event('approved', 'b', 10),
    event('approved', 'a', 19),
    event('dispatched', 'a', 28),
    event('dispatched', 'b', 33),
    event('retrying', 'a', 40),
    event('dispatched', 'a', 43),
    event('completed', 'a', 47),
    event('failed', 'b', 52),
    { ...event('completed', 'c', 81), partial: true, event: undefined },
  ]
  const ongoing = turnFindings(rows.slice(0, 8), rows[0])
  assert.deepEqual(
    ongoing.filter((f) => f.label === 'dispatched').map((f) => f.step.key),
    ['a-28', 'b-33'],
  )
  assert.ok(ongoing.filter((f) => f.label === 'dispatched').every((f) => !f.span))
  const facts = turnFindings(rows, rows[0])
  assert.equal(facts.filter((f) => f.label === 'dispatched').length, 0)
  assert.deepEqual(
    facts.flatMap((f) => (f.span ? [[f.step.key, f.span.ms]] : [])),
    [
      ['a-19', 17],
      ['a-47', 4],
      ['b-52', 19],
    ],
  )
  assert.ok(facts.every((f) => f.step.turn.input.id === 'one'))
  assert.equal(facts.at(-1)?.span, undefined)
})

test('改名、重启、移除旧事件后仍能还原各意图的路径，不向访客透露条件或配置', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const flow = structuredClone(env.store.state.flows[0])
  flow.name = '下单服务复核'
  const node = flow.nodes.find((n) => n.type === 'condition')!
  node.label = '检查订单'
  node.value = 'orderId=SC20260518'
  flow.nodes = flow.nodes.filter((n) => n.id !== 'check')
  flow.edges = flow.edges.filter((e) => e.source !== 'check')
  flow.edges.find((e) => e.branch === 'yes')!.target = 'call'
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...env.store.state.agents[0], flowId: flow.id })
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 SC20260518，再查物流 SC20260519' })
  const visible = await guest.call('/state')
  assert.doesNotMatch(JSON.stringify(visible), /下单服务复核|检查订单|orderId=SC20260518|testedSlots/)
  const before: State = await admin.call('/state')
  const first = dialogueTimeline(buildTurns(before), id).filter((s) => s.point?.kind === 'node')
  assert.deepEqual(
    first
      .filter((s) => s.point?.field)
      .map((s) => [s.reading?.slots.orderId, s.point?.branch])
      .sort(),
    [
      ['SC20260518', 'yes'],
      ['SC20260519', 'no'],
    ],
  )
  flow.name = '新流程名'
  node.label = '新节点'
  node.value = 'orderId=SC20260519'
  await admin.call('/flows', flow)
  await env.reopenWorkspace()
  const saved = env.store.getSession(id)!
  const archive = saved.messages.find((m) => m.role === 'user')!.caseInfo!.paths!
  assert.equal(archive.length, 2)
  assert.doesNotMatch(JSON.stringify(archive), /SC202605|新节点|新流程名|orderId=/)
  const old = dialogueTimeline(buildTurns({ ...env.store.state, events: [] }), id).filter(
    (s) => s.point?.kind === 'node',
  )
  assert.deepEqual(
    old.map((s) => s.point),
    first.map((s) => s.point),
  )
  assert.ok(old.every((s) => s.partial && !s.event && s.point?.flowName === '下单服务复核'))
  const [p] = archive
  assert.deepEqual(
    livePath([], [], id, p.intentId, p).map((x) => x.title),
    p.nodes.map((n) => n.label),
  )
  assert.deepEqual(livePath([], [], id, archive[1].intentId, p), [])
  assert.deepEqual(livePath([], [], 'other', p.intentId, p), [])
})

test('未匹配的临时输入不计入提前量，预判失效单独显示，丢失回执时流程和回放的任务摘要一致', async (t) => {
  const { admin } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'chat' }, 201)
  await admin.call('/sessions/' + id + '/messages', { text: '查物流 SC20260519' })
  const state: State = await admin.call('/state')
  const turn = buildTurns(state).find((t) => t.session.id === id)!
  const event = turn.events.find((e) => e.type === 'intent.recognized')!
  const draft = (n: number, type: string) => ({
    ...event,
    id: 'draft-' + n,
    type: 'intent.hypothesis.updated',
    time: turn.input.createdAt - 200 + n,
    data: { type, revision: n },
  })
  turn.events.unshift(draft(1, 'unknown'), draft(2, 'order.query'), draft(3, 'unknown'), draft(4, 'unknown'))
  turn.events = turn.events.filter((e) => e.type !== 'execution.completed')
  const replay = dialogueTimeline([turn], id)
  const preview = replay.filter((s) => s.stage === 'preview')
  assert.deepEqual(
    preview.map((s) => s.label),
    ['意图预判', '预判已撤回'],
  )
  assert.equal(turnFindings(replay, preview[0])[0].span?.ms, 198)
  assert.equal(
    replay.some((s) => s.switched),
    false,
  )
  const track = livePath(turn.events, turn.jobs, id, turn.intents[0].id)
  assert.equal(track.at(-1)?.label, '任务完成')
  assert.equal(replay.filter((s) => s.stage === 'tool').at(-1)?.point?.key, track.at(-1)?.key)
})

test('同一单号下连续 45 次改地址，槽位窗口始终保留核对单号和最后一次地址变更', async (t) => {
  const { admin } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'chat' }, 201)
  await admin.call('/sessions/' + id + '/messages', {
    text: '修改地址 SC20260518 地址改为杭州市西湖区文三路 45 号',
  })
  const state: State = await admin.call('/state')
  const turn = buildTurns(state).find((t) => t.session.id === id)!
  const event = turn.events.find((e) => e.type === 'intent.recognized')!
  const intent = turn.intents[0]
  assert.equal(intent.entities.orderId, 'SC20260518')
  const drafts = Array.from({ length: 45 }, (_, n) => ({
    ...event,
    type: 'intent.hypothesis.updated',
    id: 'p' + n,
    time: 100 + n,
    data: {
      type: intent.type,
      revision: n + 1,
      entities: { orderId: intent.entities.orderId, address: '演示地址' + n },
    },
  }))
  const history = slotHistory(turn.session, drafts, { ...intent, revision: 46 })
  assert.equal(history.length, 32)
  assert.equal(history[0].change.name, 'orderId')
  assert.equal(history[0].change.after, 'SC20260518')
  assert.equal(history.at(-1)?.change.before, '演示地址44')
  assert.equal(history.at(-1)?.change.after, intent.entities.address)
})

test('预判归档保留首条可见判断，缺口两侧不虚报切换和更正，原始事件完整时仍能逐项回看', async (t) => {
  const { admin } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'chat' }, 201)
  await admin.call('/sessions/' + id + '/messages', { text: '查物流 SC20260519' })
  const state: State = await admin.call('/state')
  const turn = buildTurns(state).find((t) => t.session.id === id)!
  const event = turn.events.find((e) => e.type === 'intent.recognized')!
  const rows = Array.from({ length: 27 }, (_, n): EventRecord => ({
    ...event,
    time: turn.input.createdAt - 1000 + n,
    type: 'intent.hypothesis.updated',
    id: 'partial-' + n,
    data: {
      type: n === 0 ? 'unknown' : n === 1 ? 'order.query' : 'logistics.query',
      revision: n + 1,
      entities: n ? { orderId: 'SC' + String(20_000_000 + n) } : {},
    },
  }))
  const actor = turn.intents[0]
  actor.revision = 28
  const archive = previewHistory(rows, id, turn.input.id, actor.id)!
  turn.input.caseInfo = { ...turn.input.caseInfo, previews: archive }
  assert.equal(archive.steps.length, 24)
  assert.equal(archive.steps[0].revision, 2)
  assert.equal(archive.steps[1].gapBefore, 'partial-3')
  assert.equal(archive.steps[1].revision, 5)
  assert.equal(previewHistory(rows.slice(0, 1), id, turn.input.id, actor.id), undefined)
  assert.equal(previewHistory(rows.slice(2), id, turn.input.id, actor.id)?.steps[0].gapBefore, true)
  const previews = (events: EventRecord[]) =>
    dialogueTimeline([{ ...turn, events }], id).filter((s) => s.stage === 'preview')
  const short = previews([])
  assert.equal(short[1].gap, true)
  assert.equal(short[1].switched, undefined)
  assert.equal(short[1].changes[0].kind, '已识别')
  assert.equal(short[2].changes[0].kind, '已更正')
  assert.equal(slotHistory(turn.session, [], actor)[1].change.kind, '已识别')
  const full = previews(rows)
  assert.equal(full.length, 26)
  assert.equal(full[1].switched, '预判变化')
  assert.equal(full[1].changes[0].kind, '已更正')
  assert.equal(
    full.some((s) => s.gap),
    false,
  )
  const mixed = previews(rows.slice(5))
  assert.equal(mixed[1].gap, true)
  assert.equal(mixed[2].changes[0].kind, '已识别')
  assert.equal(mixed[2].changes[0].before, undefined)
  assert.equal(mixed[3].changes[0].kind, '已更正')
})
