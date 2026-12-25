import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { FlowNode, Session, State } from '../shared.ts'
import { createRuntime } from '../server/runtime.ts'
import { seed } from '../server/seed.ts'
import { canSimTakeover } from '../server/voicePolicy.ts'

function fixture(t: TestContext, channel: Session['channel'] = 'sim') {
  const state = seed(false)
  const session: Session = {
    id: 'call',
    name: '来电',
    agentId: state.agents[0].id,
    channel,
    status: 'active',
    messages: [],
    intents: [],
    createdAt: 1,
    updatedAt: 1,
  }
  state.sessions = [session]
  state.models = (['tts', 'asr'] as const).map((kind) => ({
    id: kind,
    kind,
    name: kind,
    provider: 'openai',
    baseUrl: 'http://127.0.0.1:1/v1',
    model: kind,
    hasKey: false,
    timeoutMs: 1000,
    maxTokens: 100,
    stream: false,
    active: true,
  }))
  const events: string[] = []
  const runtime = createRuntime({
    state,
    save() {},
    emit(type) {
      events.push(type)
    },
    decrypt: () => assert.fail(),
    generate: async () => assert.fail(),
  })
  t.after(() => runtime.close())
  return { state, session, events, runtime, ask: () => runtime.send(session.id, '转人工') }
}

function useFlow(state: State, intermediate?: 'wait' | 'capability') {
  const nodes: FlowNode[] = []
  const add = (type: FlowNode['type'], value: string) =>
    nodes.push({ id: type, type, value, label: type, x: nodes.length, y: 0 })
  add('trigger', 'human.transfer')
  if (intermediate) add(intermediate, intermediate === 'wait' ? '10' : 'knowledge.query')
  add('handoff', '已经接入坐席。')
  state.flows = [
    {
      id: 'flow',
      name: '人工转接',
      enabled: true,
      nodes,
      edges: nodes.slice(1).map((node, i) => ({ id: node.id, source: nodes[i].id, target: node.id })),
    },
  ]
  state.agents[0].flowId = 'flow'
}

function denied({ session, events }: ReturnType<typeof fixture>) {
  assert.equal(session.status, 'active')
  assert.equal(session.intents.at(-1)?.status, 'failed')
  assert.match(session.messages.at(-1)!.text, /无法转接人工客服/)
  assert.doesNotMatch(session.messages.at(-1)!.text, /已经接入|已转交|已转接/)
  assert.notEqual(session.messages[0].caseInfo?.orchestration?.reason, 'handoff')
  assert.ok(!events.includes('session.handoff'))
}

test('SIM 自动接待可仅配实时转写，转人工前仍须具备工作区识别和合成能力', async (t) => {
  for (const kind of ['tts', 'asr']) {
    for (const flow of [false, true]) {
      const f = fixture(t)
      if (flow) useFlow(f.state)
      f.state.models.find((m) => m.kind === kind)!.active = false
      assert.equal(canSimTakeover(f.state), false)
      await f.ask()
      denied(f)
      if (!flow) assert.equal(f.state.tasks[0].status, 'failed')
      f.state.models.find((m) => m.kind === kind)!.active = true
      assert.equal(canSimTakeover(f.state), true)
      await f.ask()
      assert.equal(f.session.status, 'human')
      assert.equal(f.events.filter((type) => type === 'session.handoff').length, 1)
    }
  }
})

test('审批或流程等待期间停用模型会阻止交接，已完成的工具保留原回执', async (t) => {
  const approval = fixture(t)
  approval.state.policy.approval = 'all'
  await approval.ask()
  const job = approval.state.tasks[0]
  assert.equal(job.status, 'waiting_approval')
  approval.state.models = []
  approval.runtime.task(job.id, 'approve')
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(job.status, 'failed')
  denied(approval)
  const wait = fixture(t)
  useFlow(wait.state, 'wait')
  const sent = wait.ask()
  wait.state.models = []
  await sent
  denied(wait)
  const afterTool = fixture(t)
  useFlow(afterTool.state, 'capability')
  afterTool.state.models = []
  await afterTool.ask()
  denied(afterTool)
  assert.equal(afterTool.state.tasks[0].status, 'completed')
  assert.equal(afterTool.state.tasks[0].capabilityId, 'knowledge.query')
})

test('普通聊天转人工不依赖语音模型', async (t) => {
  for (const flow of [false, true]) {
    const f = fixture(t, 'chat')
    if (flow) useFlow(f.state)
    f.state.models = []
    await f.ask()
    assert.equal(f.session.status, 'human')
  }
})
