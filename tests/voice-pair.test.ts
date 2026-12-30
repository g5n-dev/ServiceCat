import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises'
import type { Generate, Generation } from '../models.ts'
import type { Session } from '../shared.ts'
import { buildTurns } from '../turns.ts'
import { recentCalls } from '../systemApm.ts'
import { sessionTraces, turnDag, modelDetails } from '../sessionApm.ts'
import { turnTimings } from '../web/turnView.ts'
import { voicePath } from '../web/voicePath.ts'
import { createRuntime } from '../server/runtime.ts'
import { guestPlayback } from '../server/guestSignals.ts'
import { openStore } from '../server/store.ts'
import { defaultWindows } from '../server/voiceWindow.ts'
import { prepareVoicePair } from '../server/voicePair.ts'
import {
  defaultOrchestration,
  detectVoiceCues,
  voiceCues,
  previewMerge,
  type VoiceOrchestration,
} from '../voiceOrchestration.ts'

function setup(t: TestContext, patch: Partial<VoiceOrchestration> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-pair-'))
  const store = openStore(dir, false)
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  const { state } = store
  const agent = state.agents[0]
  agent.modelId = 'main'
  agent.voiceOrchestration = {
    ...defaultOrchestration,
    reflexModelId: 'fast',
    delayMs: 0,
    timeoutMs: 2500,
    ...patch,
  }
  for (const id of ['main', 'fast', 'second'])
    state.models.push({
      id,
      model: id + '-chat',
      name: id,
      kind: 'chat',
      active: id === 'main',
      baseUrl: 'http://localhost',
      provider: 'openai',
      hasKey: false,
      stream: true,
      timeoutMs: 5000,
      maxTokens: 200,
    })
  const session: Session = {
    id: 's',
    name: '测试',
    agentId: agent.id,
    channel: 'voice',
    status: 'active',
    messages: [],
    intents: [],
    createdAt: 1,
    updatedAt: 1,
  }
  store.startSession(session)
  const calls: Record<string, Parameters<Generate>[0] & { done: (text: string) => void; fail: () => void }> =
    {}
  const streamed: string[] = []
  const runtime = createRuntime({
    ...store,
    decrypt: (s) => s,
    generate: (input) =>
      new Promise<Generation>((resolve, reject) => {
        const done = (text: string) => {
          const result = { text, inputTokens: 4, outputTokens: 1 }
          input.onGenerationEnd?.(result)
          resolve(result)
        }
        calls[input.modelId] = { ...input, done, fail: () => reject(Error('private error')) }
      }),
    stream: (_, __, text) => streamed.push(text),
  })
  t.after(() => {
    runtime.close()
    db.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const info = () => session.messages.findLast((m) => m.role === 'user')?.caseInfo
  const pair = () => info()?.voicePair
  const send = (text = '我非常着急，请问要怎么办') => runtime.send('s', text)
  const saved = (): Session =>
    JSON.parse(String(db.prepare("SELECT body FROM sessions WHERE id='s'").get()!.body))
  return { state, session, calls, streamed, info, pair, send, agent, runtime, db, saved, store, dir }
}

test('接话或终稿保存失败时只保留已提交的前缀，分类用量不漏记，运行链路结束等待', async (t) => {
  for (const stage of ['voice.merged', 'response.generated']) {
    const f = setup(t)
    const final = stage === 'response.generated'
    f.db.exec(`CREATE TRIGGER reject_reply BEFORE INSERT ON events
      WHEN json_extract(NEW.body, '$.type')='${stage}'
      BEGIN SELECT RAISE(ABORT, 'fixture_rejected'); END`)
    const result = assert.rejects(f.send(), /fixture_rejected|回复保存失败/)
    await tick()
    f.calls.fast.done('urgent')
    await tick()
    assert.equal(f.calls.main.signal.aborted, !final)
    f.calls.main.done('不能当成已保存的正式回答。')
    await result
    const saved = f.saved()
    assert.equal(saved.pendingReply, undefined)
    assert.equal(
      saved.messages.some((m) => m.streaming),
      false,
    )
    const responses = saved.messages.filter((m) => m.role === 'assistant')
    assert.deepEqual(
      responses.map((m) => m.text),
      final ? ['我明白您很着急。'] : [],
    )
    if (final) assert.equal(responses[0].interrupted, true)
    assert.deepEqual(JSON.parse(JSON.stringify(f.session)), saved)
    assert.equal(f.pair()?.merge, final ? 'bridged' : 'save_failed')
    assert.equal(f.info()?.orchestration?.reason, 'save_failed')
    const types = f.state.events.map((e) => e.type)
    assert.equal(types.filter((e) => e === 'model.completed').length, final ? 2 : 1)
    assert.equal(types.filter((e) => e === 'response.failed').length, 1)
    assert.ok(!types.includes('response.generated'))
    const { nodes } = voicePath(sessionTraces(f.state, f.session)[0])
    assert.equal(nodes.merge.state, 'failed')
    assert.equal(nodes.merge.text, '回复保存失败')
    assert.notEqual(nodes.reflex.state, 'pending')
  }
})

test('双路同轮发起，快路仅见本句脱敏文本，慢路按层截取历史，先发接话后去重拼接', async (t) => {
  const f = setup(t, { historyLimit: 1 })
  f.session.messages.push(
    { role: 'user', id: 'before', text: '历史问题', createdAt: 2 },
    { role: 'assistant', id: 'earlier', text: '历史答案', createdAt: 3 },
  )
  const sent = f.send('我非常着急，手机13812345678，请问要怎么办')
  await tick()
  const { main, fast } = f.calls
  assert.ok(main && fast)
  assert.equal(main.messages.length, 3)
  assert.equal(main.messages[1].content, '历史答案')
  assert.equal(fast.messages.length, 2)
  assert.equal(fast.messages[1].content, main.messages.at(-1)!.content)
  assert.doesNotMatch(JSON.stringify(fast.messages), /13812345678|历史答案|历史问题/)
  assert.equal(fast.tools, undefined)
  assert.equal(fast.images, undefined)
  fast.onToken('不应公开的快路文字', 'stream')
  fast.done('urgent')
  await tick()
  const lead = '我明白您很着急。'
  assert.equal(f.session.messages.at(-1)?.text, lead)
  assert.equal(f.session.messages.at(-1)?.voiceLead, lead.length)
  assert.equal(f.info()?.firstToken, undefined)
  main.onToken('我明白您', 'stream')
  main.onToken('很着急。请您再具体说说。', 'stream')
  main.done(lead + '请您再具体说说。')
  await sent
  assert.deepEqual(f.streamed, [lead + '请您再具体说说。'])
  assert.equal(f.session.messages.at(-1)?.text, lead + '请您再具体说说。')
  assert.equal(f.session.messages.filter((m) => m.role === 'assistant').length, 2)
  assert.deepEqual(f.pair()?.signals, ['urgent', 'steps', 'request'])
  assert.equal(f.pair()?.merge, 'bridged')
  assert.equal(f.pair()?.historyMessages, 1)
  assert.ok(f.info()?.firstToken !== undefined)
  assert.doesNotMatch(JSON.stringify([f.session, f.state.events]), /不应公开的快路文字/)
  const receipts = f.state.events.filter((e) => e.type === 'model.completed')
  assert.equal(receipts.length, 2)
  const traces = sessionTraces(f.state, f.session)
  const nodes = turnDag(traces[0]).filter((n) => n.kind === 'model')
  assert.deepEqual(
    nodes.map((n) => modelDetails(n).modelId),
    ['main', 'fast'],
  )
  assert.equal(nodes[0].depth, nodes[1].depth)
  assert.deepEqual(
    recentCalls(f.state.events).calls.map((c) => c.status),
    ['success', 'success'],
  )
  const mainMs = receipts.find((e) => e.data.modelId === 'main')!.data.durationMs
  assert.equal(turnTimings(buildTurns(f.state)[0]).find((r) => r[0] === '模型耗时')![1], mainMs)
})

test('传输结束即按分类接话，计量尚未完成时可提交主回答，迟到的 Token 计数不重复记账', async (t) => {
  const f = setup(t)
  const sent = f.send()
  await tick()
  const raw = { text: 'clarify', inputTokens: 4, outputTokens: 1 }
  f.calls.fast.onGenerationEnd?.(raw)
  assert.equal(f.pair()?.outcome, 'classified')
  assert.equal(f.session.messages.at(-1)?.text, '好的，我来说明一下。')
  f.calls.main.done('这是一条说明。')
  await sent
  f.calls.fast.done('urgent')
  await tick()
  const charges = f.state.events.filter(
    (e) => e.type === 'model.completed' && e.data.stage === 'voice_reflex',
  )
  assert.equal(charges.length, 1)
  assert.equal(charges[0].data.inputTokens, 4)
  assert.equal(f.session.messages.at(-1)?.text, '好的，我来说明一下。这是一条说明。')
})

test('慢路先到不等快路。迟到的回包不能覆盖或生成新消息', async (t) => {
  const f = setup(t)
  const sent = f.send()
  await tick()
  f.calls.main.onToken('这是正式回答。', 'stream')
  assert.ok(f.calls.fast.signal.aborted)
  f.calls.main.done('这是正式回答。')
  await sent
  f.calls.fast.done('empathy')
  await tick()
  assert.equal(f.pair()?.merge, 'planner_first')
  assert.equal(f.pair()?.outcome, 'cancelled')
  assert.equal(f.session.messages.at(-1)?.text, '这是正式回答。')
  assert.equal(f.state.events.filter((e) => e.type === 'response.generated').length, 1)
})

test('本地接话等待不阻塞正式回答，跳过无信号时不请求额外模型', async (t) => {
  const f = setup(t, { reflexModelId: '', delayMs: 2000 })
  const sent = f.send()
  await tick()
  assert.equal(f.pair()?.outcome, 'local')
  assert.equal(f.pair()?.merge, 'waiting')
  f.calls.main.done('只有正式回答。')
  await sent
  assert.equal(f.pair()?.merge, 'planner_first')
  f.agent.voiceOrchestration = { ...defaultOrchestration, reflexModelId: 'fast' }
  const next = f.send('周末能去吗')
  await tick()
  assert.equal(f.pair()?.merge, 'no_signal')
  assert.ok(!f.calls.fast)
  f.calls.main.done('请问您想去哪里？')
  await next
})

test('快路超时可退回本地，输出越界可跳过，均不透传模型正文或污染业务结果', async (t) => {
  const f = setup(t, { timeoutMs: 50 })
  let sent = f.send()
  await tick()
  await delay(80)
  assert.ok(f.calls.fast.signal.aborted)
  assert.equal(f.pair()?.outcome, 'timeout')
  assert.equal(f.pair()?.tone, 'urgent')
  assert.equal(f.pair()?.merge, 'bridged')
  f.calls.fast.done('我已经帮您取消订单。')
  f.calls.main.done('请您说明问题。')
  await sent
  f.agent.voiceOrchestration = { ...f.agent.voiceOrchestration!, timeoutMs: 1000, fallback: 'skip' }
  sent = f.send()
  await tick()
  f.calls.fast.done('未经确认的业务结果')
  await tick()
  f.calls.main.done('请问具体情况？')
  await sent
  assert.equal(f.pair()?.outcome, 'invalid')
  assert.equal(f.pair()?.merge, 'skipped')
  assert.equal(f.info()?.model?.failed, false)
  assert.doesNotMatch(JSON.stringify([f.state.events, f.session]), /已经帮您取消|未经确认的业务结果/)
  assert.equal(f.state.tasks.length, 0)
})

test('只在获准的语音轮接话。文字、业务写入、低置信度、无效绑定都不发快路', async (t) => {
  const f = setup(t)
  f.session.channel = 'chat'
  const text = f.send()
  await tick()
  f.calls.main.done('好。')
  await text
  assert.ok(!f.pair())
  f.session.channel = 'voice'
  await f.send('请尽快取消订单 SC20260518')
  assert.equal(f.state.tasks.filter((j) => j.status === 'waiting_approval').length, 1)
  assert.ok(!f.pair())
  await f.runtime.send('s', '我很着急', [], undefined, undefined, undefined, { confidence: 0.1 })
  assert.equal(f.info()?.recognition?.decision, 'low')
  assert.ok(!f.pair())
  assert.ok(!f.calls.fast)
  const original = structuredClone(f.agent)
  f.agent.voiceOrchestration = undefined
  assert.equal(
    prepareVoicePair(f.state, original, [
      { role: 'system', content: '' },
      { role: 'user', content: '紧急' },
    ]),
    undefined,
  )
})

test('工作台实际调用模式支持电话、语音和数字人，沙盒始终隔离两路且不创建用量', async (t) => {
  for (const channel of ['voice', 'phone', 'avatar'] as const) {
    const f = setup(t)
    f.session.channel = channel
    if (channel === 'phone') f.session.phone = { direction: 'inbound', phase: 'connected' }
    f.session.simulation = { delayMs: 0, fail: false }
    const sent = f.send()
    await tick()
    assert.ok(f.calls.fast && f.calls.main, channel)
    f.calls.fast.done('clarify')
    f.calls.main.done('这里可以帮到您。')
    await sent
    assert.equal(f.pair()?.merge, 'bridged')
    assert.equal(f.info()?.voiceBypass, undefined)
    const sandbox = setup(t)
    sandbox.session.channel = channel
    sandbox.session.simulation = { delayMs: 0, fail: false, sandbox: { tools: {}, model: '模拟答复' } }
    await sandbox.send()
    assert.deepEqual(sandbox.calls, {})
    assert.equal(sandbox.info()?.voiceBypass, 'sandbox')
    assert.equal(
      sandbox.state.events.some((e) => e.type === 'model.completed'),
      false,
    )
  }
})

test('打断同时封住两路，存储保留打断快照。会话更新后不补发旧接话', async (t) => {
  const f = setup(t)
  const sent = f.send()
  await tick()
  f.runtime.interrupt('s')
  assert.ok(f.calls.main.signal.aborted && f.calls.fast.signal.aborted)
  f.calls.fast.done('urgent')
  f.calls.main.done('禁止恢复')
  await sent
  assert.equal(f.pair()?.merge, 'interrupted')
  assert.equal(f.info()?.interrupted, true)
  assert.equal(f.session.messages.length, 1)
  const next = f.send()
  await tick()
  f.agent.voiceOrchestration = undefined
  f.calls.fast.done('urgent')
  await tick()
  f.calls.main.done('修改之后的正式答复')
  await next
  assert.equal(f.pair()?.merge, 'changed')
  assert.equal(f.session.messages.at(-1)?.text, '修改之后的正式答复')
})

test('生成先打断、接话回执后到时，仍能结束原短句的播放观察，不能启动新播放或冒充整句', async (t) => {
  const f = setup(t)
  const sent = f.send()
  await tick()
  f.calls.fast.done('urgent')
  await tick()
  const message = f.session.messages.at(-1)!
  const receipt = { messageId: message.id, attemptId: randomUUID(), manual: false, part: 'lead' }
  const observe = (phase: string, extra = {}) => {
    const data = guestPlayback(f.session, f.state.events, { ...receipt, phase, ...extra })
    if (data) f.store.recordSpeech(f.session, 'voice.playback', data)
    return data
  }
  assert.ok(observe('playing'))
  const active = voicePath(sessionTraces(f.state, f.session)[0])
  assert.equal(active.nodes.output.state, 'pending')
  assert.equal(active.mergeSummary, '已选择接话，等待正式回答')
  f.runtime.interrupt('s')
  assert.equal(message.interrupted, true)
  assert.equal(observe('playing', { attemptId: randomUUID() }), undefined)
  assert.equal(observe('ended', { part: undefined }), undefined)
  assert.equal(observe('interrupted', { attemptId: randomUUID() }), undefined)
  assert.ok(observe('interrupted'))
  assert.equal(observe('ended'), undefined)
  f.calls.main.done('不得恢复')
  await sent
  const path = voicePath(sessionTraces(f.state, f.session)[0])
  assert.equal(path.reports.lead?.phase, 'interrupted')
  assert.equal(path.reports.reply, undefined)
  assert.equal(path.nodes.output.state, 'stopped')
  assert.equal(path.nodes.planner.forwarded, false)
  assert.equal(path.mergeSummary, '已选择接话，正式回答被打断')
  assert.equal(path.nodes.merge.state, 'stopped')
})

test('打断事务失败不会取消仍有效的两路，也不会留下错误的打断记录或重复计量', async (t) => {
  const f = setup(t, { delayMs: 1500 })
  const sent = f.send()
  await tick()
  const { main, fast } = f.calls
  fast.onGenerationEnd?.({ text: 'urgent', inputTokens: 4, outputTokens: 1 })
  f.db.exec(`CREATE TRIGGER reject_interrupt BEFORE INSERT ON events
    WHEN json_extract(NEW.body, '$.type')='runtime.interrupted'
    BEGIN SELECT RAISE(ABORT, 'reject_interrupt'); END`)
  assert.throws(() => f.runtime.interrupt('s'), /reject_interrupt/)
  assert.equal(f.pair()?.merge, 'waiting')
  assert.ok(!main.signal.aborted && !fast.signal.aborted)
  assert.ok(!f.state.events.some((e) => e.type === 'runtime.interrupted' || e.type === 'model.completed'))
  fast.done('urgent')
  main.done('这轮继续回答。')
  await sent
  assert.equal(f.pair()?.merge, 'planner_first')
  assert.equal(f.pair()?.outcome, 'classified')
  assert.equal(f.info()?.interrupted, undefined)
  assert.equal(f.saved().messages.at(-1)?.text, '这轮继续回答。')
  assert.equal(f.state.events.filter((e) => e.type === 'model.completed').length, 2)
})

test('工作区重启不会复跑未结束的双路，也不会把已提交前缀算作完整回答', async (t) => {
  for (const lead of [false, true]) {
    const f = setup(t)
    const sent = f.send()
    await tick()
    if (lead) f.calls.fast.done('urgent')
    await tick()
    f.runtime.close()
    if (!lead) f.calls.fast.done('urgent')
    f.calls.main.done('关闭后的迟到文字。')
    await sent
    f.store.close()
    const reopened = openStore(f.dir, false)
    const runtime = createRuntime({
      ...reopened,
      decrypt: (s) => s,
      generate: async () => assert.fail('重启时不调用模型'),
    })
    try {
      const [session] = reopened.state.sessions
      const path = voicePath(sessionTraces(reopened.state, session)[0])
      assert.equal(session.pendingReply, undefined)
      assert.equal(path.pair?.merge, lead ? 'bridged' : 'interrupted')
      assert.equal(path.nodes.merge.state, 'stopped')
      assert.equal(path.nodes.planner.state, 'stopped')
      assert.equal(path.reports.reply, undefined)
      assert.equal(session.messages.filter((m) => m.role === 'assistant').length, lead ? 1 : 0)
      assert.doesNotMatch(JSON.stringify(session.messages), /迟到文字/)
    } finally {
      runtime.close()
      reopened.close()
    }
  }
})

test('增量播报接话只入队一次，正式回复失败不替换已交付的片段', async (t) => {
  const f = setup(t, { reflexModelId: '' })
  f.session.channel = 'sim'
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
  const sent = f.runtime.send('s', '我很着急', [], { id: 'turn' }, undefined, deliver)
  await tick()
  assert.deepEqual(spoken, ['我明白您很着急。'])
  f.calls.main.fail()
  await sent
  assert.equal(f.info()?.interrupted, true)
  assert.equal(f.session.messages.at(-1)?.text, spoken[0])
  assert.equal(f.info()?.voicePhrase?.count, 1)
  assert.equal(f.info()?.model?.failed, true)
})

test('双路与原有规划层竞速共存，采用的模型与接话分类分别计量', async (t) => {
  const f = setup(t, { delivery: 'final' })
  f.agent.modelRoute = { alternatives: ['second'], preferMs: 0 }
  const sent = f.send()
  await tick()
  f.calls.fast.done('clarify')
  await tick()
  assert.equal(f.session.messages.at(-1)?.text, '')
  f.calls.second.done('说明开始。')
  await sent
  assert.ok(f.calls.main.signal.aborted)
  assert.equal(f.info()?.model?.id, 'second')
  assert.equal(f.pair()?.merge, 'bridged')
  assert.equal(f.session.messages.at(-1)?.text, '好的，我来说明一下。说明开始。')
  assert.equal(f.session.messages.at(-1)?.voiceLead, undefined)
})

test('接话决策预演明确时间基准，信号可单独关闭', () => {
  const test = { ...defaultOrchestration, reflexModelId: 'fast' }
  assert.equal(new Set(voiceCues.map((v) => v[0])).size, 28)
  assert.equal(previewMerge(test, '我着急', 220, 100).reason, 'planner_first')
  assert.equal(previewMerge(test, '我着急', 600, 900).at, 400)
  assert.equal(previewMerge({ ...test, fallback: 'skip' }, '我着急', 600, 900).reason, 'skipped')
  assert.equal(previewMerge({ ...test, signals: ['thanks'] }, '我着急', 600, 90).reason, 'no_signal')
})

test('28 项文本信号均有独立样例，明确否定不触发催促或安抚，保留后续线索', () => {
  const examples = [
    '投诉',
    '失望',
    '生气',
    '担心',
    '太难了',
    '好几次',
    '还是不行',
    '我很着急',
    '快点',
    '等太久',
    '就要截止',
    '立刻',
    '好了吗，还没好',
    '说重点',
    '没听懂',
    '解释',
    '没听清',
    '详细',
    '为什么',
    '怎么办',
    '区别',
    '您好',
    '有人吗',
    '谢谢',
    '请问',
    '还有一点',
    '对吗',
    '不太清楚',
  ]
  assert.equal(examples.length, voiceCues.length)
  for (const [index, [id, , tone]] of voiceCues.entries()) {
    assert.deepEqual(detectVoiceCues(examples[index], [id]), { hits: [id], tone })
    assert.deepEqual(detectVoiceCues(examples[index], []).hits, [])
  }
  const match = (text: string) => detectVoiceCues(text, defaultOrchestration.signals)
  for (const text of ['我不着急，不用加急', '没有生气，也不太担心', 'Not urgent, no hurry', 'I am not angry'])
    assert.deepEqual(match(text).hits, [], text)
  assert.deepEqual(match('不用着急，但我还是不明白').hits, ['confused'])
  assert.deepEqual(match('不着急，可事情没解决，我真的很担心。').hits, ['worried', 'unresolved'])
  assert.equal(match('上周不着急，今天很着急。').tone, 'urgent')
})
