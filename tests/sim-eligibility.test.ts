import assert from 'node:assert/strict'
import { test } from 'node:test'
import { seed } from '../server/seed.ts'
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

test('并行仲裁 · 能在提交音频前排除的候选不建立模型连接', async () => {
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

test('并行仲裁 · 已关闭的追问不会禁止后续问候，纯端到端不触发工作区识别', async () => {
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
