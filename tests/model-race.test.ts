import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import type { Generate, Generation } from '../models.ts'
import type { Session } from '../conversation.ts'
import { createRuntime } from '../server/runtime.ts'
import { openStore } from '../server/store.ts'
import { modelRoute } from '../server/modelRace.ts'
import { ModelError } from '../server/modelError.ts'
import { defaultWindows, voiceWindow } from '../server/voiceWindow.ts'
import { buildTurns } from '../turns.ts'
import { orchestration } from '../turnOrchestration.ts'

type Input = Parameters<Generate>[0]
function pending(input: Input) {
  let finish!: (result: Generation) => void, reject!: (error: Error) => void
  const result = new Promise<Generation>((resolve, fail) => {
    finish = resolve
    reject = fail
  })
  return {
    ...input,
    result,
    done(text: string) {
      input.onGenerationEnd?.()
      finish({ text, inputTokens: 3, outputTokens: 4 })
    },
    fail(error = Error('provider private failure')) {
      input.onGenerationEnd?.()
      reject(error)
    },
    stream(text: string) {
      input.onToken(text, 'stream')
    },
  }
}
function setup(t: TestContext, preferMs = 0, alternatives = ['small']) {
  const dir = mkdtempSync(join(tmpdir(), 'model-race-'))
  const store = openStore(dir, false)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  const session: Session = {
    id: 's',
    agentId: 'mia',
    name: 'test',
    channel: 'sim',
    status: 'active',
    messages: [],
    intents: [],
    createdAt: 1,
    updatedAt: 1,
  }
  const { state } = store
  const agent = state.agents.find((a) => a.id === 'mia')!
  agent.modelId = 'big'
  agent.modelRoute = { preferMs, alternatives }
  for (const id of ['big', 'small', 'medium'])
    state.models.push({
      id,
      name: id,
      model: id + '-v2',
      kind: 'chat',
      provider: 'openai',
      active: id === 'big',
      stream: true,
      baseUrl: 'http://localhost',
      timeoutMs: 3000,
      hasKey: true,
      maxTokens: 300,
    })
  store.startSession(session)
  const calls: Record<string, ReturnType<typeof pending>> = {}
  const tokens: string[] = []
  const runtime = createRuntime({
    ...store,
    decrypt: (s) => s,
    generate: (input) => (calls[input.modelId] = pending(input)).result,
    stream: (_s, _m, text) => tokens.push(text),
  })
  t.after(() => {
    runtime.close()
    db.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const saved = (): Session =>
    JSON.parse(String(db.prepare("SELECT body FROM sessions WHERE id='s'").get()!.body))
  const spoken: string[] = []
  const deliver = Object.assign(
    (_id: string, _turn: string, text: string) => {
      spoken.push(text)
      return true
    },
    {
      progressive: { windows: defaultWindows, idle: () => false, onDrain: () => () => {} },
    },
  )
  const send = () => runtime.send('s', '您好', [], { id: 'turn' }, undefined, deliver)
  return { calls, tokens, session, agent, state, saved, send, spoken, runtime, db }
}

test('并行级联 · 首个可播前缀立即锁定一路，其他请求的迟到文本与错误无权进入会话', async (t) => {
  const f = setup(t, 0, ['small', 'medium'])
  const sent = f.send()
  await tick()
  const { big, small, medium } = f.calls
  assert.deepEqual(Object.keys(f.calls), ['big', 'small', 'medium'])
  assert.deepEqual(big.messages, small.messages)
  assert.notEqual(big.messages[0], small.messages[0])
  big.stream('很快')
  medium.stream('https://example.com，')
  small.stream('请稍')
  small.stream('等。')
  await tick()
  assert.deepEqual(f.spoken, ['请稍等。'])
  assert.equal(big.signal.aborted, true)
  assert.equal(medium.signal.aborted, true)
  assert.equal(small.signal.aborted, false)
  const [input, answer] = f.saved().messages
  assert.equal(answer.streaming, true)
  assert.equal(answer.model, 'small-v2')
  assert.deepEqual(
    input.caseInfo?.modelDecision?.candidates.map((c) => c.status),
    ['cancelled', 'selected', 'cancelled'],
  )
  big.stream('私密回复')
  big.done('私密回复')
  medium.fail()
  small.stream('现在为您详细介绍。')
  small.done('请稍等。现在为您详细介绍。')
  await sent
  const saved = f.saved()
  assert.deepEqual(f.spoken, ['请稍等。', '现在为您详细介绍。'])
  assert.equal(saved.messages.length, 2)
  assert.equal(saved.messages[1].text, f.spoken.join(''))
  assert.deepEqual(saved.messages[0].caseInfo?.model, { id: 'small', name: 'small-v2', failed: false })
  assert.equal(saved.messages[0].caseInfo?.modelDecision?.reason, 'first')
  assert.doesNotMatch(JSON.stringify([saved, f.state.events]), /私密回复|private failure|example.com/)
  assert.equal(f.state.events.filter((e) => e.type === 'model.completed').length, 1)
})

test('并行文本 · 主模型在窗口内可用，已完成的候选单独计量，内容不进入草稿', async (t) => {
  const f = setup(t, 1500)
  f.session.channel = 'chat'
  const sent = f.send()
  await tick()
  const { big, small } = f.calls
  small.onToken('丢弃的内容', 'buffered')
  small.done('丢弃的内容')
  await tick()
  assert.deepEqual(f.tokens, [])
  big.stream('这是最终选中的主模型，')
  await tick()
  assert.deepEqual(f.tokens, ['这是最终选中的主模型，'])
  big.done(f.tokens[0])
  await sent
  const route = f.saved().messages[0].caseInfo?.modelDecision
  assert.equal(route?.reason, 'primary')
  assert.deepEqual(
    route.candidates.map((c) => c.status),
    ['selected', 'discarded'],
  )
  const completed = f.state.events.filter((e) => e.type === 'model.completed')
  assert.equal(completed.length, 2)
  assert.equal(completed.find((e) => e.data.routeDisposition === 'discarded')?.data.modelId, 'small')
  assert.doesNotMatch(JSON.stringify([f.saved(), f.state.events]), /丢弃的内容/)
})

test('主模型超过等待上限，备选顺序按可用时间决定，未等终稿也可以播', async (t) => {
  const f = setup(t, 15, ['small', 'medium'])
  const sent = f.send()
  await tick()
  const { big, small, medium } = f.calls
  medium.stream('请稍等。')
  small.stream('请继续。')
  await new Promise<void>((r) => big.signal.addEventListener('abort', () => r(), { once: true }))
  assert.deepEqual(f.spoken, ['请稍等。'])
  medium.done('请稍等。')
  await sent
  const decision = f.saved().messages[0].caseInfo?.modelDecision
  assert.equal(decision?.reason, 'timeout')
  assert.equal(decision?.candidates[2].status, 'selected')
  assert.equal(small.signal.aborted, true)
})

test('主模型失败立即放行备选，候选先失效则尝试剩余路', async (t) => {
  const f = setup(t, 1800, ['small', 'medium'])
  const sent = f.send()
  await tick()
  const { big, small, medium } = f.calls
  small.stream('请稍等。')
  await tick()
  small.fail()
  medium.done('成功')
  big.fail()
  await sent
  const decision = f.saved().messages[0].caseInfo?.modelDecision
  assert.equal(decision?.reason, 'fallback')
  assert.deepEqual(
    decision?.candidates.map((c) => c.status),
    ['failed', 'failed', 'selected'],
  )
  assert.equal(f.saved().messages[1].text, '成功')
  assert.deepEqual(f.spoken, [])
})

test('打断先保存各路的状态及已完成的计量，再终止请求；迟到事件不能复活草稿', async (t) => {
  const f = setup(t, 1500, ['small', 'medium'])
  const sent = f.send()
  await tick()
  const { big, small, medium } = f.calls
  small.done('私密备选')
  medium.stream('请稍等。')
  await tick()
  f.runtime.interrupt('s')
  await sent
  const saved = f.saved()
  assert.equal(saved.messages.length, 1)
  assert.equal(saved.messages[0].caseInfo?.modelDecision?.reason, 'cancelled')
  assert.equal(saved.messages[0].caseInfo?.interrupted, true)
  assert.ok(big.signal.aborted && medium.signal.aborted)
  big.done('不允许')
  medium.stream('不允许')
  medium.fail()
  await tick()
  assert.deepEqual(f.saved(), saved)
  assert.deepEqual(f.spoken, [])
  assert.equal(f.state.events.filter((e) => e.type === 'model.completed').length, 1)
})

test('全部无效时只回退一次，内部错误不出现在客户的回复里', async (t) => {
  const f = setup(t)
  const sent = f.send()
  await tick()
  f.calls.big.fail()
  f.calls.small.done(' ')
  await sent
  const saved = f.saved()
  assert.equal(saved.messages[0].caseInfo?.modelDecision?.reason, 'failed')
  assert.equal(orchestration(buildTurns(f.state)[0]).kind, 'failed')
  assert.equal(saved.messages.filter((m) => m.role === 'assistant').length, 1)
  assert.doesNotMatch(JSON.stringify(saved), /private failure/)
})

test('竞速全部超时或空答才计无响应，其他故障和成功候选各自保留结果', async (t) => {
  for (const [primary, fallback, reason, kind] of [
    ['timeout', 'timeout', 'timeout', 'no_response'],
    ['empty', 'empty', 'empty', 'no_response'],
    ['timeout', 'empty', 'timeout', 'no_response'],
    ['empty', 'error', 'model_failed', 'failed'],
    ['timeout', 'success', undefined, 'yield'],
  ] as const) {
    const f = setup(t)
    const sent = f.send()
    await tick()
    f.calls.big.fail(new ModelError('private failure', 502, primary))
    if (fallback === 'success') f.calls.small.done('正常回复')
    else if (fallback === 'error') f.calls.small.fail()
    else f.calls.small.fail(new ModelError('private failure', 502, fallback))
    await sent
    const saved = f.saved()
    assert.equal(saved.messages[0].caseInfo?.orchestration?.reason, reason)
    const [turn] = buildTurns({ sessions: [saved], events: [], tasks: [] })
    assert.equal(orchestration(turn).kind, kind)
    assert.equal(saved.messages.filter((m) => m.role === 'assistant').length, 1)
    assert.doesNotMatch(JSON.stringify([saved, f.state.events]), /private failure/)
  }
})

test('播出后胜者断流，保留已落库前缀，禁止补入另一模型或本地回复', async (t) => {
  const f = setup(t)
  const sent = f.send()
  await tick()
  f.calls.small.stream('请稍等。')
  await tick()
  f.calls.small.fail()
  f.calls.big.done('这是另一路的结果')
  await sent
  const saved = f.saved()
  assert.equal(saved.messages[0].caseInfo?.model?.failed, true)
  assert.equal(saved.messages[0].caseInfo?.interrupted, true)
  assert.deepEqual(
    saved.messages.map((m) => m.text),
    ['您好', '请稍等。'],
  )
})

test('超长备选在等待期间只保留终稿路径，不发布缺头或缺尾的片段', async (t) => {
  const f = setup(t, 1600)
  f.session.channel = 'chat'
  const sent = f.send()
  await tick()
  const text = '正文'.repeat(2100)
  f.calls.small.stream(text)
  f.calls.big.fail()
  await tick()
  f.calls.small.stream('结尾')
  f.calls.small.done(text + '结尾')
  await sent
  assert.deepEqual(f.tokens, [])
  assert.equal(f.saved().messages[1].text, text + '结尾')
})

test('未配置、轮次限制、无效或已撤销的候选绑定都不能扩大分发', async (t) => {
  for (const reason of ['off', 'brief', 'review', 'bad-id', 'duplicate', 'too-many']) {
    const f = setup(t)
    if (reason === 'off') delete f.agent.modelRoute
    if (reason === 'brief') f.session.brief = { note: '指定范围' }
    if (reason === 'review') f.state.policy.approval = 'all'
    if (reason === 'bad-id') f.agent.modelRoute!.alternatives = ['missing']
    if (reason === 'duplicate') f.agent.modelRoute!.alternatives = ['big']
    if (reason === 'too-many') f.agent.modelRoute!.alternatives = ['small', 'medium', 'other']
    const sent = f.send()
    await tick()
    assert.deepEqual(Object.keys(f.calls), ['big'], reason)
    f.calls.big.done('完整回复')
    await sent
    assert.equal(f.saved().messages[0].caseInfo?.modelDecision, undefined)
  }
  const { agent, state } = setup(t)
  assert.equal(modelRoute(agent, { ...agent, modelRoute: undefined }, state.models), undefined)
  assert.equal(modelRoute(agent, { ...agent, enabled: false }, state.models), undefined)
})

test('增量窗口 · 不截断链接、数字、控制结构；超长尾部回退到上一个安全边界', () => {
  for (const text of [
    '订单为123。',
    '请支付1,000元。',
    'https://service.test',
    '调用函数，',
    '<name>您好。',
    '请访问网址.',
  ]) {
    assert.equal(voiceWindow(text, 0, defaultWindows).batch, undefined, text)
  }
  assert.deepEqual(voiceWindow('请稍等。' + '啊'.repeat(96), 3, defaultWindows).batch, {
    target: 32,
    characters: 4,
    reason: 'limit',
  })
  assert.deepEqual(voiceWindow('请稍等。', 3, defaultWindows), { pending: true })
  assert.deepEqual(voiceWindow('请稍等。', 3, defaultWindows, true).batch, {
    target: 32,
    characters: 4,
    reason: 'drain',
  })
  assert.equal(voiceWindow('请稍等。', 5, defaultWindows).stop, true)
})

test('供应商已完成且本地令牌计量尚未结束时，整包回复按网络到达时间竞争', async (t) => {
  const f = setup(t)
  const sent = f.send()
  await tick()
  const { big, small } = f.calls
  small.onGenerationEnd?.({ text: '简短', inputTokens: 0, outputTokens: 0 })
  await tick()
  assert.equal(big.signal.aborted, true)
  big.done('主模型')
  small.done('简短')
  await sent
  assert.equal(f.saved().messages[1].text, '简短')
  assert.equal(f.saved().messages[0].caseInfo?.model?.id, 'small')
})

test('尚未补齐令牌的已完成备选被舍弃时保留供应商已知的用量，未知部分留空', async (t) => {
  const f = setup(t, 1000)
  const sent = f.send()
  await tick()
  const { big, small } = f.calls
  small.onGenerationEnd?.({
    text: '备选内容',
    inputTokens: 25,
    outputTokens: 0,
    usage: { input: 25, output: null, total: null },
  })
  await tick()
  big.done('主模型')
  await sent
  small.done('备选内容')
  await tick()
  assert.equal(f.saved().messages[0].caseInfo?.modelDecision?.candidates[1].status, 'discarded')
  const discarded = f.state.events.filter(
    (e) => e.type === 'model.completed' && e.data.routeDisposition === 'discarded',
  )
  assert.equal(discarded.length, 1)
  assert.equal(discarded[0].data.inputTokens, 25)
  assert.equal(discarded[0].data.outputTokens, null)
  assert.doesNotMatch(JSON.stringify(discarded), /备选内容/)
})

test('兼容接口回退完整 JSON 时，获选文字首屏无需等待本地补算且不伪造首 token', async (t) => {
  const f = setup(t)
  f.session.channel = 'chat'
  const sent = f.send()
  await tick()
  const { small } = f.calls
  small.onToken('好。', 'buffered')
  assert.deepEqual(f.tokens, [])
  small.onGenerationEnd?.({ text: '好。', inputTokens: 0, outputTokens: 0 })
  await tick()
  assert.deepEqual(f.tokens, ['好。'])
  small.done('好。')
  await sent
  assert.deepEqual(f.tokens, ['好。'])
  assert.equal(f.saved().messages[0].caseInfo?.firstToken, undefined)
})

test('打断事务被拒时保留在途候选，随后正常仲裁且不重复计量', async (t) => {
  const f = setup(t, 1800)
  const sent = f.send()
  await tick()
  const { small, big } = f.calls
  small.done('备选')
  await tick()
  const before = f.saved()
  f.db.exec(`CREATE TRIGGER reject_interrupt BEFORE INSERT ON events
    WHEN json_extract(NEW.body,'$.type')='runtime.interrupted'
    BEGIN SELECT RAISE(ABORT,'reject_interrupt'); END`)
  try {
    assert.throws(() => f.runtime.interrupt('s'), /reject_interrupt/)
  } finally {
    f.db.exec('DROP TRIGGER reject_interrupt')
  }
  assert.equal(big.signal.aborted, false)
  assert.equal(f.session.messages[0].caseInfo?.modelDecision, undefined)
  assert.deepEqual(f.saved(), before)
  big.done('主模型')
  await sent
  assert.equal(f.saved().messages[0].caseInfo?.modelDecision?.reason, 'primary')
  assert.equal(f.state.events.filter((e) => e.type === 'model.completed').length, 2)
  assert.equal(f.state.events.filter((e) => e.type === 'model.arbitrated').length, 1)
})

test('三路配置遇到查单时仍只执行一个正式任务，候选不读取工具结果', async (t) => {
  const f = setup(t, 0, ['small', 'medium'])
  const text = '查询订单 SC20260518'
  f.runtime.partial('s', text)
  await f.runtime.send('s', text)
  assert.deepEqual(Object.keys(f.calls), [])
  assert.equal(f.state.tasks.length, 1)
  assert.equal(f.state.tasks[0].attempts, 1)
  assert.equal(f.saved().messages[0].caseInfo?.modelDecision, undefined)
})
