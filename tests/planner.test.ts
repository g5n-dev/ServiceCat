import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as tick } from 'node:timers/promises'
import { defaultPlanner, readKey, plannerTools, type PlanningAgent } from '../planning.ts'
import { chooseReads } from '../plannerSearch.ts'
import type { Generate } from '../models.ts'
import { createRuntime } from '../server/runtime.ts'
import { openStore } from '../server/store.ts'
import type { Session } from '../shared.ts'
import { environment } from './httpFixture.ts'
import { defaultAutomation } from '../qualityConfig.ts'
import { matchesSource } from '../web/adminData.ts'
import { findRun, plannerHistory, plannerReport } from '../web/plannerHistory.ts'

const sample = '查一下订单 SC20260519 状态和物流，再查耳机保修多久'
const second = '查 SC20260518 的物流'
const trial = (text: string, version = 1) => ({ requestId: randomUUID(), text, version })
const path = (p: PlanningAgent) => '/planners/' + p.id + '/runs'

test('树搜索对有预算的查询排列做选择、扩展、模拟和回传，不触碰输入或真实工具', () => {
  const p = defaultPlanner('mia')
  const reads = plannerTools.map((tool) => ({ tool, subject: tool === 'knowledge.query' ? 0 : 1 }))
  const before = structuredClone(reads)
  for (const iterations of [16, 48, 128]) {
    const result = chooseReads(reads, { ...p, iterations }, 3, 2)
    assert.deepEqual(result, chooseReads(reads, { ...p, iterations }, 3, 2))
    assert.equal(
      result.scores!.reduce((total, s) => total + s.visits, 0),
      iterations,
    )
    assert.ok(result.scores!.every((s) => s.visits > 0 && s.value > 0 && s.value <= 1))
    assert.equal(result.selected.length, 2)
    assert.equal(new Set(result.selected.map(readKey)).size, 2)
  }
  assert.deepEqual(chooseReads(reads, { ...p, strategy: 'priority' }, 1, 2).selected, [reads[0]])
  assert.deepEqual(chooseReads(reads, { ...p, strategy: 'priority' }, 2, 1, [readKey(reads[2])]).selected, [
    reads[2],
  ])
  assert.deepEqual(reads, before)
})

test('独立试跑的目标、拆解、搜索、并行读取、核实、汇合均来自真实任务，版本快照与幂等回执跨重启保留', async (t) => {
  const env = await environment(t)
  const { admin } = env
  const p: PlanningAgent = await admin.call('/planners', defaultPlanner('mia'), 201)
  const request = trial(sample)
  const result = await admin.call(path(p), request)
  const s = env.store.getSession(result.sessionId)!
  assert.equal(s.status, 'ended')
  assert.equal(s.plannerTest?.requestId, request.requestId)
  assert.ok(matchesSource(s, 'sandbox'))
  assert.ok(!matchesSource(s, 'production'))
  assert.ok(env.store.state.events.filter((e) => e.sessionId === s.id).every((e) => e.data.sandbox === true))
  assert.equal((await admin.call('/quality/automation/preview', { config: defaultAutomation })).eligible, 0)
  for (const action of ['resume', 'partial', 'messages', 'takeover'])
    await admin.call('/sessions/' + s.id + '/' + action, { text: sample }, 403)
  assert.equal(s.messages[0].id, result.turnId)
  const saved = s.messages[0].caseInfo!.planning!
  assert.equal(saved.status, 'completed')
  assert.equal(saved.source, 'studio')
  assert.equal(saved.steps[0].node, 'goal')
  assert.equal(saved.steps.at(-1)?.node, 'merge')
  assert.equal(saved.steps.filter((x) => x.node === 'strategy').length, 2)
  assert.ok(saved.steps.filter((x) => x.node === 'strategy').every((x) => x.scores!.length))
  assert.equal(saved.steps.filter((x) => x.node === 'execute' && x.round === 1).length, 2)
  assert.equal(saved.steps.filter((x) => x.node === 'evaluate').length, 2)
  const ids = saved.steps.filter((x) => x.taskId).map((x) => x.taskId)
  assert.equal(ids.length, 3)
  assert.deepEqual(new Set(ids), new Set(env.store.state.tasks.map((x) => x.id)))
  assert.ok(env.store.state.tasks.every((x) => x.status === 'completed' && x.sessionId === s.id))
  assert.ok(saved.steps.every((x) => Number.isFinite(x.duration) && x.duration! >= 0))
  const text = s.messages[1].text
  assert.match(text, /已发货/)
  assert.match(text, /杭州转运中心/)
  assert.match(text, /耳机保修期一年/)
  assert.doesNotMatch(JSON.stringify(saved), /SC20260519|杭州转运中心/)
  assert.equal((await admin.call(path(p), request)).duplicate, true)
  await admin.call(path(p), { ...request, text: second }, 409)
  assert.equal(env.store.state.tasks.length, 3)
  const next = await admin.call('/planners', { ...p, name: '新的设置', strategy: 'priority' })
  assert.equal(next.version, 2)
  assert.deepEqual(env.store.state.workspaceHistory?.[0].changed, ['planners'])
  assert.doesNotMatch(JSON.stringify(env.store.state.workspaceHistory), /新的设置|SC20260519|服务查询规划/)
  await admin.call(path(p), trial(sample), 409)
  await env.reopenWorkspace()
  const persisted = env.store.getSession(s.id)!
  assert.equal(persisted.messages[0].caseInfo?.planning?.profile.version, 1)
  assert.equal(env.store.state.planners?.[0].version, 2)
  assert.equal((await admin.call(path(p), request)).duplicate, true)
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), persisted.messages[0].caseInfo?.planning)
  assert.equal(env.store.state.tasks.length, 3)
})

test('物流没有在途信息会触发重规划，受独立上限约束，不重复调用或扩展工具范围', async (t) => {
  const { admin, store } = await environment(t)
  for (const [patch, status, calls, reason] of [
    [{}, 'completed', 2, 'alternate'],
    [{ replans: 0 }, 'failed', 1, 'replanLimit'],
    [{ maxReads: 1, parallel: 1 }, 'failed', 1, 'limit'],
    [{ tools: ['logistics.query'] }, 'failed', 1, 'exhausted'],
    [{ verification: 'receipt' }, 'completed', 1, 'verified'],
  ] as const) {
    const p = await admin.call('/planners', { ...defaultPlanner('mia'), ...patch }, 201)
    const { sessionId } = await admin.call(path(p), trial(second))
    const s = store.getSession(sessionId)!
    const trace = s.messages[0].caseInfo!.planning!
    assert.equal(trace.status, status)
    assert.ok(trace.steps.some((x) => x.reason === reason))
    const jobs = store.state.tasks.filter((x) => x.sessionId === s.id)
    assert.equal(jobs.length, calls)
    assert.equal(new Set(jobs.map((j) => j.capabilityId)).size, calls)
    if (calls === 2) assert.match(s.messages.at(-1)!.text, /未发货/)
    assert.ok(jobs.every((j) => j.input.orderId === 'SC20260518'))
  }
})

test('独立入口只允许管理员保存及执行，配置冲突、无效模型、非法工具与越权写入均拒绝', async (t) => {
  const { admin, account, store, guest } = await environment(t)
  const defaults = defaultPlanner('mia')
  const p = await admin.call('/planners', { ...defaults, channel: 'voice' }, 201)
  for (const patch of [
    { tools: ['order.cancel'] },
    { tools: [] },
    { tools: ['order.query', 'order.query'] },
    { agentId: 'bad' },
    { parallel: 4 },
    { maxReads: 7 },
    { modelId: 'unknown' },
    { reviewerId: 'unknown' },
    { extra: true },
    { iterations: 10000 },
    { replans: -1 },
    { instruction: 'unbound' },
    { timeoutMs: 0 },
    { channel: 'all' },
    { name: '  ' },
  ])
    await admin.call('/planners', { ...defaults, ...patch }, 400)
  await admin.call('/planners', { ...defaults, channel: 'both' }, 400)
  await admin.call('/planners', { ...p, version: 0 }, 409)
  await admin.call('/planners/' + p.id, { version: 1 }, 409, 'DELETE')
  const jobs = store.state.tasks.length
  const before = structuredClone(store.state.orders)
  for (const text of [
    '帮我取消订单 SC20260518',
    '订单 SC20260518 改地址到北京海淀区',
    '申请退款 SC20260518',
    '查我的物流',
    '转人工客服',
  ]) {
    const run = await admin.call(path(p), trial(text))
    assert.equal(store.getSession(run.sessionId)?.messages[0].caseInfo?.planning?.status, 'blocked', text)
  }
  assert.equal(store.state.tasks.length, jobs)
  assert.deepEqual(store.state.orders, before)
  const operator = await account('operator')
  const agent = await account('agent')
  for (const client of [agent, operator, guest]) {
    await client.call('/planners', defaults, 403)
    await client.call(path(p), trial(second), 403)
    await client.call('/planners/' + p.id, { version: p.version }, 403, 'DELETE')
  }
  assert.equal((await operator.call('/state')).planners.length, 1)
  for (const client of [guest, agent]) {
    const state = await client.call('/state')
    assert.ok(!state.planners)
    assert.ok(!state.sessions.some((s: Session) => s.id.startsWith('PLAN-')))
  }
  const disabled = await admin.call('/planners', { ...p, channel: 'manual' })
  await admin.call('/planners/' + p.id, { version: 1 }, 409, 'DELETE')
  await admin.call('/planners/' + p.id, { version: disabled.version }, 200, 'DELETE')
  assert.equal(store.state.planners?.length, 0)
})

test('真实对话只接管指定渠道的普通读取，写入沿用审批，访客看不到规划快照', async (t) => {
  const { admin, guest, store } = await environment(t)
  await admin.call('/planners', { ...defaultPlanner('mia'), channel: 'voice' }, 201)
  for (const channel of ['voice', 'chat']) {
    const { id } = await guest.call('/sessions', { channel }, 201)
    await guest.call('/sessions/' + id + '/messages', { text: second })
    const live = store.getSession(id)!
    const trace = live.messages[0].caseInfo?.planning
    if (channel === 'voice') {
      assert.equal(trace?.source, 'conversation')
      assert.equal(trace?.status, 'completed')
    } else assert.equal(trace, undefined)
    assert.doesNotMatch(JSON.stringify(await guest.call('/state')), /plannerTest|planning|replans|plannerId/)
    await guest.call('/sessions/' + id + '/messages', { text: '取消订单 SC20260518' })
    assert.equal(
      store.state.tasks.find((j) => j.sessionId === id && j.capabilityId === 'order.cancel')?.status,
      'waiting_approval',
    )
    assert.equal(store.state.orders!.find((o) => o.id === 'SC20260518')?.status, '未发货')
  }
})

function exercise(t: TestContext, generate: Generate, changes: Partial<PlanningAgent> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-plan-'))
  const store = openStore(dir, false)
  const { state } = store
  const profile: PlanningAgent = {
    ...defaultPlanner('mia'),
    id: randomUUID(),
    version: 1,
    channel: 'both',
    modelId: 'split',
    reviewerId: 'review',
    strategy: 'priority',
    ...changes,
  }
  state.planners = [profile]
  for (const id of ['split', 'review'])
    state.models.push({
      id,
      name: id,
      model: id,
      baseUrl: 'http://localhost',
      provider: 'openai',
      hasKey: false,
      stream: true,
      timeoutMs: 5000,
      maxTokens: 200,
      kind: 'chat',
      active: false,
    })
  const session: Session = {
    id: 's',
    name: 'test',
    channel: 'chat',
    agentId: 'mia',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    intents: [],
  }
  store.startSession(session)
  const runtime = createRuntime({ ...store, decrypt: (x) => x, generate })
  t.after(() => {
    runtime.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    dir,
    profile,
    state,
    session,
    runtime,
    store,
    send: (text = sample) => runtime.send('s', text),
    trace: () => session.messages[0].caseInfo!.planning!,
  }
}
const answer = (text: string) => ({ text, inputTokens: 2, outputTokens: 1 })

test('拆解模型限候选编号，评估模型逐项判定，费用分别归账，不向模型传递业务回执或原始订单号', async (t) => {
  const requests: Parameters<Generate>[0][] = []
  const f = exercise(
    t,
    async (req) => {
      requests.push(req)
      assert.ok(!req.tools)
      return answer(req.modelId === 'split' ? '{"picks":[2,1]}' : '{"checks":["ok"]}')
    },
    { parallel: 1 },
  )
  await f.send()
  assert.equal(f.trace().status, 'completed')
  assert.equal(requests.length, 4)
  assert.equal(requests[0].modelId, 'split')
  assert.equal(requests[1].modelId, 'review')
  assert.doesNotMatch(JSON.stringify(requests), /SC20260519|杭州转运中心|保修期一年|上海市/)
  assert.equal(f.trace().steps.find((s) => s.node === 'execute')!.reads![0].tool, 'knowledge.query')
  const billing = f.state.events.filter((e) => e.type === 'model.completed')
  assert.equal(billing.length, 4)
  assert.equal(billing.filter((e) => e.data.stage === 'planner_decomposition').length, 1)
  assert.equal(billing.filter((e) => e.data.stage === 'planner_evaluation').length, 3)
  assert.equal(
    billing.reduce((sum, e) => sum + Number(e.data.inputTokens), 0),
    8,
  )
  assert.doesNotMatch(f.session.messages[1].text, /picks/)
})

test('无效建议和不可用模型退回本地核验，模型不能增加工具、订单、费用或擅自回答', async (t) => {
  const f = exercise(t, async (req) => {
    if (req.modelId === 'review') throw Error('secret model failure')
    return answer('{"picks":[2],"tool":"order.cancel","id":"SC20260518","message":"已取消"}')
  })
  await f.send('查询订单 SC20260519')
  assert.equal(f.trace().status, 'completed')
  assert.equal(f.trace().steps.find((s) => s.node === 'decompose')?.modelIssue, 'rejected')
  assert.equal(f.trace().steps.find((s) => s.node === 'evaluate')?.modelIssue, 'unavailable')
  assert.deepEqual(
    f.state.tasks.map((j) => j.capabilityId),
    ['order.query'],
  )
  assert.doesNotMatch(JSON.stringify(f.session), /secret model failure|SC20260518|已取消/)
  assert.match(f.session.messages[1].text, /已发货/)
})

test('评估模型可以否决结果，不能把空回执提升为已核实', async (t) => {
  const f = exercise(t, async (req) =>
    answer(req.modelId === 'split' ? '{"picks":[1]}' : '{"checks":["review"]}'),
  )
  await f.send('查询订单 SC20260519')
  assert.equal(f.trace().status, 'failed')
  assert.ok(f.trace().steps.some((s) => s.reason === 'review'))
  assert.doesNotMatch(f.session.messages[1].text, /已发货/)
  assert.match(f.session.messages[1].text, /无法核实/)
})

test('配置在规划请求返回前发生变化，不会按过期版本派发任何任务', async (t) => {
  let resolve!: (value: Awaited<ReturnType<Generate>>) => void
  const deferred = {
    promise: new Promise<Awaited<ReturnType<Generate>>>((r) => {
      resolve = r
    }),
    resolve,
  }
  const f = exercise(t, async () => deferred.promise)
  const sending = f.send()
  await tick()
  assert.equal(f.trace().status, 'running')
  f.state.planners = [{ ...f.profile, version: 2, channel: 'manual' }]
  deferred.resolve(answer('{"picks":[1]}'))
  await sending
  assert.equal(f.state.tasks.length, 0)
  assert.equal(f.trace().status, 'failed')
  assert.equal(f.trace().steps.at(-1)?.reason, 'changed')
  assert.match(f.session.messages.at(-1)!.text, /配置已变化/)
})

test('打断立即关闭规划链路，迟到的拆解回复不扣账、不派发、不覆盖下一轮', async (t) => {
  let finish!: (text: string) => void
  const f = exercise(
    t,
    async () =>
      new Promise((resolve) => {
        finish = (text) => resolve(answer(text))
      }),
  )
  const sending = f.send()
  await tick()
  f.runtime.interrupt('s')
  await sending
  assert.equal(f.trace().status, 'cancelled')
  assert.ok(f.trace().steps.every((s) => s.status !== 'running'))
  finish('{"picks":[1]}')
  await tick()
  assert.equal(f.state.tasks.length, 0)
  assert.ok(!f.state.events.some((e) => e.type === 'model.completed'))
  assert.equal(f.session.pendingReply, undefined)
})

test('忽略取消的模型也受总时间预算约束，超时不再追加查询', async (t) => {
  const f = exercise(t, async () => new Promise(() => {}), { timeoutMs: 500 })
  const keep = setTimeout(() => {}, 3000)
  try {
    await f.send()
  } finally {
    clearTimeout(keep)
  }
  assert.equal(f.trace().steps.at(-1)?.reason, 'timeout')
  assert.equal(f.state.tasks.length, 0)
})

test(
  '真实本机 Ollama · 拆解与评估分别接入，真实工具回执和模型计量同轮落库',
  { skip: process.env.SERVICECAT_TEST_OLLAMA !== '1', timeout: 120000 },
  async (t) => {
    const { admin, store } = await environment(t)
    const baseUrl = 'http://127.0.0.1:11434'
    const { models } = await (await fetch(baseUrl + '/api/tags')).json()
    const requested = process.env.SERVICECAT_TEST_MODEL
    const local = models.find(
      (m: { name: string; size: number }) =>
        m.size > 0 &&
        (requested ? m.name === requested : /^(qwen|llama|gemma|mistral|deepseek)/i.test(m.name)) &&
        !/cloud|embed|ocr/i.test(m.name),
    )
    assert.ok(local, '请准备本机对话模型')
    const add = async (name: string) =>
      (
        await admin.call(
          '/models',
          {
            kind: 'chat',
            provider: 'ollama',
            model: local.name,
            baseUrl,
            name,
            stream: true,
            temperature: 0,
            maxTokens: 160,
          },
          201,
        )
      ).id as string
    const modelId = await add('独立规划')
    const reviewerId = await add('结果复核')
    store.state.policy.timeoutMs = 30000
    const p: PlanningAgent = await admin.call(
      '/planners',
      { ...defaultPlanner('mia'), modelId, reviewerId, timeoutMs: 30000 },
      201,
    )
    const { sessionId, turnId } = await admin.call(path(p), trial(sample))
    const s = store.getSession(sessionId)!
    const trace = s.messages[0].caseInfo!.planning!
    const receipts = store.state.events.filter(
      (e) => e.type === 'model.completed' && e.sessionId === s.id && e.data.turnId === turnId,
    )
    assert.ok(receipts.some((e) => e.data.modelId === modelId))
    assert.ok(receipts.some((e) => e.data.modelId === reviewerId))
    assert.equal(new Set(receipts.map((e) => e.traceId)).size, 1)
    assert.equal(trace.steps.find((step) => step.node === 'decompose')?.reason, 'suggested')
    assert.ok(trace.steps.every((s) => !s.modelIssue))
    assert.ok(trace.steps.filter((s) => s.taskId).length >= 3)
    assert.equal(trace.steps.at(-1)?.node, 'merge')
    assert.doesNotMatch(s.messages.at(-1)!.text, /picks|模型/)
    t.diagnostic(
      JSON.stringify({
        model: local.name,
        status: trace.status,
        reads: trace.steps.filter((s) => s.taskId).length,
        durationMs: trace.duration,
        receipts: receipts.length,
        steps: trace.steps.map((s) => s.reason),
      }),
    )
  },
)

test('语音终稿进入规划前撤销临时识别，不留悬挂意图或重复查询', async (t) => {
  const f = exercise(t, async () => assert.fail('纯本地不调用模型'), { modelId: '', reviewerId: '' })
  f.session.channel = 'voice'
  const question = '查询订单 SC20260519'
  const draft = f.runtime.partial('s', question)
  assert.equal(draft?.status, 'provisional')
  await f.send(question)
  assert.equal(f.trace().status, 'completed')
  assert.equal(draft.status, 'cancelled')
  assert.ok(!f.session.intents.some((i) => i.status === 'provisional'))
  assert.equal(f.state.tasks.length, 1)
  assert.equal(f.session.messages.filter((m) => m.role === 'assistant').length, 1)
})

test('评估前权限收紧，即使订单已读取也不向客户交付结果', async (t) => {
  let done!: (value: Awaited<ReturnType<Generate>>) => void
  let evaluating!: () => void
  const called = new Promise<void>((ok) => {
    evaluating = ok
  })
  const f = exercise(
    t,
    async () =>
      new Promise((resolve) => {
        done = resolve
        evaluating()
      }),
    { modelId: '' },
  )
  const send = f.send('查询订单 SC20260519')
  await called
  assert.equal(f.state.tasks[0].status, 'completed')
  f.state.policy.approval = 'all'
  done(answer('{"checks":["ok"]}'))
  await send
  assert.equal(f.trace().steps.at(-1)?.reason, 'changed')
  assert.doesNotMatch(f.session.messages.at(-1)!.text, /已发货|SC20260519/)
})

test('历史查询精确匹配配置、会话和话轮，保留当时的模型和预算，摘要无标识、指令和业务内容', async (t) => {
  const f = exercise(
    t,
    async (req) => answer(req.modelId === 'split' ? '{"picks":[1]}' : '{"checks":["ok"]}'),
    { instruction: '优先处理高端客户', timeoutMs: 30000 },
  )
  f.state.policy = { ...f.state.policy, timeoutMs: 8000, maxConcurrent: 1 }
  await f.send('查询订单 SC20260519')
  const turn = f.session.messages[0].id
  const rows = plannerHistory([f.session])
  assert.equal(rows.length, 1)
  assert.ok(!findRun(rows, 'other', 's', turn))
  assert.ok(!findRun(rows, f.profile.id, 's', 'other'))
  assert.ok(!findRun(rows, f.profile.id, undefined, turn))
  const { trace } = findRun(rows, f.profile.id, 's', turn)!
  f.state.models.find((m) => m.id === 'split')!.name = '新名称'
  f.profile.timeoutMs = 7000
  assert.equal(trace.models[0].name, 'split')
  assert.equal(trace.profile.timeoutMs, 30000)
  assert.equal(trace.timeoutMs, 8000)
  assert.equal(trace.parallel, 1)
  const json = JSON.stringify(plannerReport(trace))
  assert.doesNotMatch(json, /高端客户|SC20260519|已发货|split|新名称|sessionId|taskId|turnId|agentId|modelId/)
  assert.ok(!json.includes(f.profile.id))
  assert.ok(!json.includes(f.state.tasks[0].id))
  assert.ok(!json.includes(turn))
})

test('最终汇合写库失败，落盘状态只保留一次失败收口和已执行的任务', async (t) => {
  const f = exercise(t, async () => answer('{"checks":["ok"]}'), { modelId: '' })
  const db = new DatabaseSync(join(f.dir, 'studio.sqlite'))
  try {
    db.exec(`CREATE TRIGGER reject_reply BEFORE INSERT ON events
      WHEN json_extract(NEW.body, '$.type')='response.generated'
      BEGIN SELECT RAISE(ABORT, 'fixture_rejected'); END`)
    await assert.rejects(f.send('查询订单 SC20260519'), /fixture_rejected|回复保存失败/)
    const saved: Session = JSON.parse(
      String(db.prepare("SELECT body FROM sessions WHERE id='s'").get()!.body),
    )
    assert.equal(saved.pendingReply, undefined)
    assert.equal(f.trace().status, 'failed')
    assert.equal(f.trace().steps.filter((s) => s.node === 'merge').length, 1)
    assert.equal(f.trace().steps.at(-1)?.reason, 'saveFailed')
    assert.ok(f.trace().steps.every((s) => s.status !== 'running'))
    assert.ok(!saved.messages.some((m) => m.role === 'assistant'))
    assert.deepEqual(JSON.parse(JSON.stringify(f.session)), saved)
    assert.equal(f.state.tasks.length, 1)
  } finally {
    db.close()
  }
})

test('服务重启关闭未完成规划，无重复派发或悬挂状态', async (t) => {
  const f = exercise(t, async () => new Promise(() => {}))
  const sent = f.send()
  await tick()
  f.runtime.close()
  await sent
  f.store.close()
  const store = openStore(f.dir, false)
  const runtime = createRuntime({
    ...store,
    decrypt: (s) => s,
    generate: async () => assert.fail('恢复时不能再次调用模型'),
  })
  try {
    const session = store.getSession('s')!
    const trace = session.messages[0].caseInfo!.planning!
    assert.equal(session.pendingReply, undefined)
    assert.equal(trace.status, 'cancelled')
    assert.equal(trace.steps.at(-1)?.reason, 'recovered')
    assert.ok(trace.steps.every((s) => s.status !== 'running'))
    assert.equal(store.state.tasks.length, 0)
  } finally {
    runtime.close()
    store.close()
  }
})

test('多订单互相隔离，工具优先级和读取上限影响实际派发，预算不足明确提示部分完成', async (t) => {
  const { admin, store } = await environment(t)
  const input = '查订单 SC20260518，查物流 SC20260519'
  for (const limit of [1, 2]) {
    const p = await admin.call(
      '/planners',
      {
        ...defaultPlanner('mia'),
        strategy: 'priority',
        tools: ['logistics.query', 'order.query'],
        maxReads: limit,
        parallel: limit,
      },
      201,
    )
    const { sessionId } = await admin.call(path(p), trial(input))
    const session = store.getSession(sessionId)!
    const trace = session.messages[0].caseInfo!.planning!
    const calls = trace.steps.filter((s) => s.node === 'execute')
    assert.equal(calls.length, limit)
    assert.deepEqual(
      calls.map((s) => s.reads?.[0].subject),
      [2, 1].slice(0, limit),
    )
    assert.deepEqual(
      calls.map((s) => store.getTask(s.taskId!)!.input.orderId),
      ['SC20260519', 'SC20260518'].slice(0, limit),
    )
    assert.equal(trace.status, limit === 1 ? 'partial' : 'completed')
    assert.match(session.messages.at(-1)!.text, limit === 1 ? /其余信息未能核实/ : /未发货/)
    assert.match(session.messages.at(-1)!.text, /杭州转运中心/)
  }
})

test('试跑与真实对话都不能绕过收紧后的授权，允许管理员在工具失效后关闭接入', async (t) => {
  const { admin, store, account } = await environment(t)
  const p = await admin.call('/planners', { ...defaultPlanner('mia'), channel: 'both' }, 201)
  const agent = store.state.agents.find((a) => a.id === 'mia')!
  const operator = await account('operator')
  const restricted = { ...agent, capabilityIds: agent.capabilityIds.filter((id) => id !== 'order.query') }
  await operator.call('/agents', restricted, 403)
  await admin.call('/agents', restricted)
  await admin.call(path(p), trial('查订单 SC20260519'), 400)
  const { id } = await admin.call('/sessions', { agentId: 'mia', channel: 'chat' }, 201)
  await admin.call('/sessions/' + id + '/messages', { text: '查订单 SC20260519' })
  assert.ok(!store.state.tasks.some((t) => t.capabilityId === 'order.query'))
  assert.doesNotMatch(store.getSession(id)!.messages.at(-1)!.text, /已发货/)
  await admin.call('/planners', { ...p, channel: 'manual' })
  assert.equal(store.state.planners?.[0].channel, 'manual')
})

test('规划诊断技能离线复现重规划与时序，拒绝无效结构，不回显任意字段或覆盖已有报告', async (t) => {
  const f = exercise(t, async () => assert.fail('不调用模型'), { modelId: '', reviewerId: '' })
  await f.send(second)
  const report = plannerReport(f.trace())
  const input = join(f.dir, 'summary.json')
  const output = join(f.dir, 'timeline.html')
  const cli = (...args: string[]) =>
    spawnSync(
      process.execPath,
      ['.agents/skills/servicecat-voice-orchestration/scripts/planner.mjs', ...args, input],
      { encoding: 'utf8' },
    )
  const extra = '<script>private_customer_text</script>'
  writeFileSync(input, JSON.stringify({ ...report, extra }))
  const result = cli('--html', output)
  assert.equal(result.status, 0, result.stderr)
  const html = readFileSync(output, 'utf8')
  for (const text of [result.stdout, html]) {
    assert.match(text, /追加同一订单的状态查询/)
    assert.match(text, /重规划 1\/1/)
    assert.match(text, /派发 2\/4/)
    assert.doesNotMatch(text, /script>|private_customer_text|SC20260518/)
  }
  assert.equal(cli('--html', output).status, 1)
  assert.equal(readFileSync(output, 'utf8'), html)
  for (const bad of [
    { schema: 'unknown' },
    { limit: -1 },
    { steps: [{ ...report.steps[0], status: extra }] },
    { steps: [{ ...report.steps[0], node: 'toString' }] },
  ]) {
    writeFileSync(input, JSON.stringify({ ...report, ...bad }))
    const failed = cli()
    assert.equal(failed.status, 1)
    assert.ok(!failed.stdout)
    assert.doesNotMatch(failed.stderr, /private_customer_text|summary.json/)
  }
})

test('任务创建被存储拒绝时如实记录未派发，不产生回执、不调用评估模型，也不把异常返回给客户', async (t) => {
  let models = 0
  const f = exercise(
    t,
    async () => {
      models++
      return answer('{"checks":["ok"]}')
    },
    { modelId: '' },
  )
  const db = new DatabaseSync(join(f.dir, 'studio.sqlite'))
  try {
    db.exec(`CREATE TRIGGER reject_task BEFORE INSERT ON events
      WHEN json_extract(NEW.body, '$.type')='execution.created'
      BEGIN SELECT RAISE(ABORT, 'fixture_rejected'); END`)
    await f.send('查询订单 SC20260519')
    const trace = f.trace()
    assert.equal(trace.status, 'failed')
    assert.equal(trace.steps.find((s) => s.node === 'execute')?.reason, 'taskRejected')
    assert.ok(trace.steps.every((s) => !s.taskId && s.status !== 'running'))
    assert.equal(models, 0)
    assert.equal(f.state.tasks.length, 0)
    assert.equal(f.session.pendingReply, undefined)
    assert.equal(f.state.events.find((e) => e.type === 'planner.completed')?.data.reads, 0)
    assert.match(f.session.messages.at(-1)!.text, /无法核实/)
    assert.doesNotMatch(f.session.messages.at(-1)!.text, /已发货|fixture_rejected|undefined/)
    const saved: Session = JSON.parse(
      String(db.prepare("SELECT body FROM sessions WHERE id='s'").get()!.body),
    )
    assert.deepEqual(JSON.parse(JSON.stringify(f.session)), saved)
  } finally {
    db.close()
  }
})

test('中断时仅取消该规划的排队查询，保留别的话轮正在等待的审批', async (t) => {
  const f = exercise(t, async () => assert.fail('本地查询不调用模型'), { modelId: '', reviewerId: '' })
  await f.send('取消订单 SC20260518')
  const waiting = f.state.tasks.find((t) => t.status === 'waiting_approval')
  assert.ok(waiting)
  const sending = f.send('查订单 SC20260519')
  const read = f.state.tasks.find((t) => t.capabilityId === 'order.query' && t.input.orderId === 'SC20260519')
  assert.equal(read?.status, 'queued')
  f.runtime.interrupt('s')
  await sending
  await tick()
  assert.equal(waiting.status, 'waiting_approval')
  assert.equal(read.status, 'cancelled')
  assert.equal(read.attempts, 0)
  assert.ok(!read.result)
  const trace = f.session.messages.findLast((m) => m.role === 'user')!.caseInfo!.planning!
  assert.equal(trace.status, 'cancelled')
  assert.equal(trace.steps.find((s) => s.node === 'execute')?.taskId, read.id)
})
