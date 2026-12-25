import assert from 'node:assert/strict'
import { test } from 'node:test'
import { seed } from '../server/seed.ts'
import { createRuntime } from '../server/runtime.ts'
import { arbitrate } from '../server/simArbitration.ts'
import type { Session } from '../conversation.ts'
import type { SimDevice } from '../sim.ts'

function fixture() {
  const state = seed(false)
  const session: Session = {
    name: 'test',
    id: 's',
    channel: 'sim',
    status: 'active',
    agentId: 'mia',
    messages: [],
    intents: [],
    createdAt: 0,
    updatedAt: 0,
  }
  const device: SimDevice = {
    id: 'a',
    agentId: 'mia',
    engine: 'parallel',
    provider: 'openai',
    ready: true,
    canDial: false,
    status: 'connected',
    rxBytes: 0,
    txBytes: 0,
  }
  let connections = 0,
    reads = 0
  const run = () =>
    arbitrate({
      state,
      session,
      device,
      signal: AbortSignal.timeout(2000),
      recognize: async () => {
        reads++
        return '您好'
      },
      realtime: async () => {
        connections++
        return { audio: Buffer.alloc(2), mime: 'audio/wav', transcript: '您好', text: '回复' }
      },
    })
  return { run, session, device, state, counts: () => ({ connections, reads }) }
}

test('级联问候候选 · 能在提交音频前排除的候选不建立模型连接', async () => {
  for (const reason of ['empty', 'missing', 'pending', 'topic'] as const) {
    const f = fixture()
    if (reason === 'empty') f.device.greetings = []
    if (reason === 'missing')
      f.session.intents.push({
        id: 'i',
        type: 'order.query',
        status: 'missing',
        risk: 'low',
        revision: 1,
        createdAt: 0,
        confidence: 1,
        entities: {},
      })
    if (reason === 'pending') f.session.pendingReply = { startedAt: 1, turnId: 'm', text: 'reply' }
    if (reason === 'topic') f.state.agents[0].topic = { ...f.state.agents[0].topic!, enabled: true }
    const result = await f.run()
    assert.equal(result.engine, 'cascade')
    assert.equal(result.reason, 'policy')
    assert.deepEqual(f.counts(), { connections: 0, reads: 1 }, reason)
  }
})

test('级联问候候选 · 已关闭的追问不会禁止后续问候，纯端到端不触发工作区识别', async () => {
  const f = fixture()
  f.session.intents.push({
    id: 'i',
    type: 'order.query',
    status: 'missing',
    contextClosed: true,
    risk: 'low',
    revision: 1,
    createdAt: 0,
    confidence: 1,
    entities: {},
  })
  assert.equal((await f.run()).reason, 'greeting')
  f.device.greetings = []
  f.device.engine = 'realtime'
  assert.equal((await f.run()).reason, 'configured')
  assert.deepEqual(f.counts(), { connections: 2, reads: 1 })
})

test('路由上下文只包含明确授权的已提交对话，未选音频与原文不进入摘要', async () => {
  const { state, session, device } = fixture()
  session.messages.push(
    { id: 'u', role: 'user', text: '历史原文', createdAt: 1 },
    { id: 'a', role: 'assistant', text: '已提交', createdAt: 2 },
    { id: 's', role: 'system', text: '内部策略', createdAt: 3 },
    { id: 'd', role: 'assistant', streaming: true, text: '生成中', createdAt: 4 },
  )
  const run = async (expected: string[]) => {
    const decision = await arbitrate({
      state,
      session,
      device,
      signal: AbortSignal.timeout(3000),
      recognize: async (report) => {
        report('asr')
        return '您好'
      },
      realtime: async (_signal, context, submit) => {
        assert.deepEqual(
          context.map((m) => m.text),
          expected,
        )
        submit('realtime-model', context.length)
        return { audio: Buffer.alloc(2), mime: 'audio/wav', transcript: '不一致', text: '未采用文本' }
      },
    })
    assert.equal(decision.reason, 'disagreement')
    assert.equal(decision.routing.historyMessages, expected.length)
    assert.deepEqual(
      decision.routing.candidates.map((c) => [c.status, c.model]),
      [
        ['selected', 'asr'],
        ['discarded', 'realtime-model'],
      ],
    )
    assert.doesNotMatch(JSON.stringify(decision), /内部策略|历史原文|已提交|生成中|未采用文本|不一致/)
  }
  await run([])
  device.historyLimit = 1
  await run(['已提交'])
  device.historyLimit = 6
  await run(['历史原文', '已提交'])
  device.provider = 'dashscope'
  await run([])
})

test('级联问候候选只在启用历史时复核已发布的图谱答复，删除引用后不再发送原文', async (t) => {
  const { state, session, device } = fixture()
  state.sessions = [session]
  let linked = true,
    snapshots = 0
  const anchor = '飞鸟通行卡'
  const passage = '携带凭证到服务站换领。'
  const graph = { entityId: 'doc', anchor, relations: ['references'] }
  const runtime = createRuntime({
    state,
    save() {},
    emit() {},
    decrypt: () => assert.fail(),
    generate: async () => assert.fail(),
    promptFilter() {
      snapshots++
      return { isCurrent: () => true, filterCopies: (text) => text }
    },
    search: () =>
      linked
        ? [
            {
              id: 'guide',
              entityId: 'doc',
              liveRevision: 'v1',
              scope: 'tenant',
              title: '指南',
              passage,
              score: 48,
              retrieval: { graph, fusion: 0, final: 7 },
            },
          ]
        : [],
  })
  t.after(() => runtime.close())
  await runtime.send(session.id, anchor)
  assert.equal(session.messages.at(-1)?.text, passage)
  const run = async (expected: string[]) => {
    const decision = await arbitrate({
      device,
      session,
      state,
      historyFilter: runtime.historyFilter,
      signal: AbortSignal.timeout(2000),
      recognize: async () => '您好',
      realtime: async (_signal, context) => {
        assert.deepEqual(
          context.map((m) => m.text),
          expected,
        )
        return { audio: Buffer.alloc(2), mime: 'audio/wav', transcript: '您好', text: '回复' }
      },
    })
    assert.equal(decision.engine, 'realtime')
  }
  await run([])
  assert.equal(snapshots, 0)
  device.historyLimit = 6
  await run([anchor, passage])
  linked = false
  await run([anchor])
  assert.equal(snapshots, 2)
  assert.equal(session.messages.at(-1)?.text, passage)
})

test('ASR 结束后等待问候候选期间会话变化，迟到的问候即使转写一致也不能覆盖较新消息', async () => {
  const { state, session, device } = fixture()
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  const selecting = arbitrate({
    state,
    session,
    device,
    signal: AbortSignal.timeout(3000),
    recognize: async () => '您好',
    realtime: async () => {
      await pending
      return { audio: Buffer.alloc(2), mime: 'audio/wav', transcript: '您好', text: '旧消息' }
    },
  })
  await new Promise<void>((resolve) => setImmediate(resolve))
  session.messages.push({ id: 'new', role: 'user', text: '新消息', createdAt: Date.now() })
  release()
  const result = await selecting
  assert.equal(result.reason, 'changed')
  assert.equal(result.engine, 'cascade')
  assert.deepEqual(
    result.routing.candidates.map((c) => c.status),
    ['selected', 'discarded'],
  )
  assert.ok(!('reply' in result))
})

test('落选候选直到取消后才返回，不会改写已提交的路由快照', async () => {
  const { state, session, device } = fixture()
  let release!: () => void
  const late = new Promise<void>((resolve) => {
    release = resolve
  })
  const decision = await arbitrate({
    state,
    session,
    device,
    signal: AbortSignal.timeout(3000),
    recognize: async () => '查订单 SC20260518',
    realtime: async (signal, _context, submit) => {
      await late
      assert.ok(signal.aborted)
      submit('too-late', 4)
      return { audio: Buffer.alloc(2), mime: 'audio/wav', transcript: '您好', text: '晚到的回复' }
    },
  })
  const copy = structuredClone(decision.routing)
  assert.deepEqual(
    copy.candidates.map((c) => c.status),
    ['selected', 'cancelled'],
  )
  release()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(decision.routing, copy)
})

test('每台 SIM 设备的计算窗口与发送起始额度独立校验，拒绝无界或倒序配置', async (t) => {
  const { loadBindings } = await import('../server/simProtocol.ts')
  const previous = process.env.SERVICECAT_SIM_DEVICES
  t.after(() => {
    if (previous === undefined) delete process.env.SERVICECAT_SIM_DEVICES
    else process.env.SERVICECAT_SIM_DEVICES = previous
  })
  function read(computeWindows: number[], initialBytes = 3072) {
    process.env.SERVICECAT_SIM_DEVICES = JSON.stringify([
      { agentId: 'mia', id: 'a', tenant: 'default', token: 'x'.repeat(40), computeWindows, initialBytes },
    ])
    return loadBindings('default')[0]
  }
  const config = read([5, 8, 30])
  assert.equal(config.initialBytes, 3072)
  assert.deepEqual(config.computeWindows, [5, 8, 30])
  for (const windows of [[], [0], [3, 8], [5, 4], [5.2], [5, 50], [4, 5, 6, 7, 8, 9]])
    assert.throws(() => read(windows), /配置无效/)
  for (const initial of [0, 1024, 2048.5, 8193]) assert.throws(() => read([4], initial), /配置无效/)
})

test('主路、转写和输出分别计证，受控业务交接不发起工作区 ASR', async () => {
  for (const [engine, routing, expected, owner] of [
    ['cascade', 'direct', [1, 0], 'workspace'],
    ['realtime', 'direct', [0, 1], 'native'],
    ['realtime', 'intent', [0, 1], 'workspace'],
    ['realtime', 'guided', [0, 1], 'workspace'],
    ['parallel', 'direct', [1, 1], 'workspace'],
  ] as const) {
    const f = fixture()
    const text = '我要查询订单 SC20260519'
    let asr = 0,
      remote = 0
    const result = await arbitrate({
      ...f,
      device: { ...f.device, engine, realtimeRouting: routing },
      signal: AbortSignal.timeout(2000),
      recognize: async (selected) => {
        asr++
        selected('asr')
        return text
      },
      realtime: async (_signal, _context, submitted, gate) => {
        remote++
        submitted('rt', 0)
        if (gate && !gate(text)) return { redirect: true, transcript: text }
        return { audio: Buffer.alloc(2), mime: 'audio/wav', transcript: text, text: '回复' }
      },
    })
    assert.deepEqual([asr, remote], expected)
    assert.equal(result.routing.primary, engine === 'realtime' ? 'realtime' : 'cascade')
    assert.equal(result.routing.output, owner)
    assert.equal(result.routing.input, asr ? 'asr' : 'realtime')
    assert.deepEqual(
      result.routing.candidates.map((c) => Number(c.requested)),
      expected,
    )
    if (!asr && owner === 'workspace')
      assert.deepEqual(
        result.routing.candidates.map((c) => c.status),
        ['skipped', 'transcribed'],
      )
  }
})
