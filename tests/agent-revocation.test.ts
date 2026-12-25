import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { noAssistance } from '../agentPolicy.ts'
import type { Generate, Generation } from '../models.ts'
import type { Session, State } from '../shared.ts'
import { createRuntime } from '../server/runtime.ts'
import { protectGeneration } from '../server/turnProtection.ts'
import { unconfirmedAnswer } from '../server/knowledgeQuery.ts'
import { seed } from '../server/seed.ts'

const question = 'SC20260519 这一笔现在怎样了'
const read: Generation = {
  text: '',
  inputTokens: 1,
  outputTokens: 2,
  toolCalls: [{ id: 'call1', name: 'get_order_details', arguments: { order_id: 'SC20260519' } }],
}
const done: Generation = { text: '结束', inputTokens: 1, outputTokens: 1 }

function fixture(readLimit = 3) {
  const state = seed(false)
  const agent = state.agents[0]
  agent.assistance = { ...noAssistance, readLimit, memoryDays: 14 }
  state.models = [
    {
      id: 'local',
      model: 'trace',
      name: 'trace',
      kind: 'chat',
      provider: 'openai',
      active: true,
      stream: false,
      timeoutMs: 1000,
      maxTokens: 500,
      baseUrl: '',
      hasKey: false,
    },
  ]
  const session = (id: string): Session => ({
    id,
    agentId: agent.id,
    ownerId: 'customer',
    name: 'test',
    createdAt: 1,
    updatedAt: 1,
    status: 'active',
    channel: 'chat',
    intents: [],
    messages: [],
  })
  state.sessions = [session('a'), session('b')]
  return state
}

function start(t: TestContext, state: State, generate: Generate, save = () => {}) {
  const runtime = createRuntime({ state, generate, save, emit() {}, decrypt: () => assert.fail() })
  t.after(() => runtime.close())
  return (id: string, text: string) =>
    runtime.send(id, text, [], undefined, undefined, undefined, undefined, 'customer')
}

test('同一客户在另一会话清除偏好后，已开始的规划不得再转发旧偏好', async (t) => {
  const state = fixture()
  const systems: string[] = []
  const send = start(t, state, async ({ messages }) => {
    systems.push(messages[0].content)
    if (systems.length === 1) {
      await send('b', '忘记我的偏好')
      return read
    }
    return done
  })
  await send('b', '记住我喜欢简短回答')
  assert.equal(systems.length, 0)
  await send('a', question)
  assert.match(systems[0], /偏好简短/)
  assert.equal(state.sessions[1].answerPreference?.value, 'forget')
  // Stopping the plan and rebuilding the prompt are both safe.
  assert.equal(state.tasks.length, 0)
  for (const prompt of systems.slice(1)) assert.doesNotMatch(prompt, /偏好简短/)
})

test('完成一次模型选读后重启，规划状态取消且从已提交任务恢复读取次数', async (t) => {
  const state = fixture()
  let saved: State | undefined
  let checkpoint: State | undefined
  let requests = 0
  const send = start(
    t,
    state,
    async () => {
      if (++requests === 1) return read
      // Capture the most recent durable save, not the in-flight mutable trace.
      checkpoint = saved
      return done
    },
    () => {
      saved = structuredClone(state)
    },
  )
  await send('a', question)
  assert.ok(checkpoint?.sessions[0].pendingReply)
  assert.deepEqual(
    checkpoint.tasks.map((job) => job.status),
    ['completed'],
  )
  let repeated = 0
  start(t, checkpoint, async () => {
    repeated++
    return done
  })
  const session = checkpoint.sessions[0]
  const input = session.messages[0]
  assert.equal(session.pendingReply, undefined)
  assert.equal(input.caseInfo?.interrupted, true)
  assert.equal(input.caseInfo?.safety?.planner?.stop, 'cancelled')
  assert.equal(input.caseInfo?.safety?.planner?.reads, 1)
  assert.equal(checkpoint.tasks.length, 1)
  assert.equal(repeated, 0)
})

test('在途默认模型被替换后，旧模型最后一次提议也不得创建任务', async (t) => {
  const state = fixture(1)
  assert.ok(!state.agents[0].modelId)
  const requests: string[] = []
  const send = start(t, state, async ({ modelId }) => {
    requests.push(modelId)
    const previous = state.models[0]
    state.models = [
      { ...previous, active: false },
      { ...previous, id: 'replacement', active: true },
    ]
    return read
  })
  await send('a', question)
  assert.deepEqual(requests, ['local'])
  assert.equal(state.tasks.length, 0)
})

test('生成期间停用知识或智能体后，默认核验也不放行该事实', () => {
  for (const disableAgent of [true, false]) {
    const state = fixture()
    const agent = state.agents[0]
    agent.knowledge = '保修期为一年。'
    let paused = false
    const guard = protectGeneration(
      {
        state,
        search(_text, _now, value) {
          if (paused && value && 'found' in value) value.found = true
          return []
        },
      },
      agent,
      '保修期',
      {},
    )
    assert.equal(guard.token(agent.knowledge), '')
    if (disableAgent) agent.enabled = false
    else paused = true
    assert.deepEqual(guard.finish(agent.knowledge, ''), { withheld: true, text: unconfirmedAnswer })
  }
})
