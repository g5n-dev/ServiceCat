import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { defaultOrchestration } from '../voiceOrchestration.ts'
import { buildTurns } from '../turns.ts'
import { sessionTraces } from '../sessionApm.ts'
import { voicePath, voiceReport } from '../web/voicePath.ts'
import { browserReceipts } from '../web/turnFollowUp.ts'
import { environment } from './httpFixture.ts'

async function workspace(t: TestContext, baseUrl = 'http://127.0.0.1:4321/v1') {
  const env = await environment(t)
  const create = async (name: string, kind = 'chat'): Promise<string> =>
    (
      await env.admin.call(
        '/models',
        { name, model: name, kind, provider: 'openai', stream: true, baseUrl },
        201,
      )
    ).id
  const planner = await create('planner')
  const fast = await create('fast')
  const backup = await create('backup')
  const agent = { ...env.store.state.agents[0], modelId: planner }
  const config = { ...defaultOrchestration, reflexModelId: fast }
  const saved = () => env.store.state.agents.find((a) => a.id === agent.id)!
  return { env, create, planner, fast, backup, agent, config, saved }
}

test('双路拒绝非法参数、缺失引用、非对话模型和重复绑定，同时支持本地分类与竞速共存', async (t) => {
  const { env, create, planner, fast, backup, agent, config, saved } = await workspace(t)
  const tts = await create('speaker', 'tts')
  const save = (patch: object, code = 400) =>
    env.admin.call('/agents', { ...agent, voiceOrchestration: config, ...patch }, code)
  for (const modelId of ['', fast, 'absent', tts]) await save({ modelId })
  await save({ modelRoute: { alternatives: [fast], preferMs: 0 } })
  for (const patch of [
    { reflexModelId: tts },
    { reflexModelId: 'absent' },
    { reflexModelId: planner },
    { signals: [] },
    { signals: ['urgent', 'urgent'] },
    { signals: ['fake'] },
    { signals: ['__proto__'] },
    { historyLimit: -1 },
    { historyLimit: 16 },
    { delayMs: 0.5 },
    { delayMs: 2001 },
    { timeoutMs: 49 },
    { timeoutMs: 3001 },
    { trigger: 'custom' },
    { style: 'ai' },
    { delivery: 'now' },
    { fallback: 'random' },
    { instructions: '自定义' },
  ])
    await save({ voiceOrchestration: { ...config, ...patch } })
  assert.ok(!saved().voiceOrchestration)
  const local = { ...config, reflexModelId: '', historyLimit: 0, delayMs: 0, timeoutMs: 50 }
  await save({ voiceOrchestration: local }, 200)
  assert.deepEqual(saved().voiceOrchestration, local)
  const largest = { ...config, historyLimit: 15, delayMs: 2000, timeoutMs: 3000 }
  await save({ voiceOrchestration: largest, modelRoute: { alternatives: [backup], preferMs: 55 } }, 200)
  assert.deepEqual(saved().voiceOrchestration, largest)
  assert.deepEqual(saved().modelRoute?.alternatives, [backup])
})

test('保留旧表单配置，拦截未授权变更、过期覆盖和引用删除，版本恢复后重启仍保留', async (t) => {
  const { env, agent, config, saved, fast, backup } = await workspace(t)
  const { admin } = env
  const operator = await env.account('operator')
  const configured = { ...agent, voiceOrchestration: config }
  await operator.call('/agents', configured, 403)
  await admin.call('/agents', configured)
  for (const patch of [
    { enabled: false },
    { id: 'copy' },
    { modelId: backup },
    { voiceOrchestration: null },
    { voiceOrchestration: { ...config, trigger: 'all' } },
  ])
    await operator.call('/agents', { ...configured, ...patch }, 403)
  await admin.call('/agents', { ...agent, enabled: false }, 409)
  await admin.call('/agents', { ...agent, modelId: backup }, 409)
  await operator.call('/agents', { ...agent, description: '保留语音' })
  assert.deepEqual(saved().voiceOrchestration, config)
  assert.equal(saved().description, '保留语音')
  await admin.call('/agents', { ...agent, voiceOrchestration: null, previous: configured }, 409)
  await admin.call('/models/' + fast, undefined, 409, 'DELETE')
  const snapshot = await admin.call('/versions', { note: '语音编排' })
  const rollback = '/versions/' + snapshot.id + '/rollback'
  await admin.call('/agents', { ...saved(), voiceOrchestration: null, previous: saved() })
  assert.ok(!('voiceOrchestration' in saved()))
  await operator.call(rollback, {}, 403)
  await admin.call(rollback, {})
  await env.reopenWorkspace()
  assert.deepEqual(saved().voiceOrchestration, config)
  await admin.call('/agents', { ...saved(), voiceOrchestration: null })
  const prior = env.store.state.versions.find((v) => v.id === snapshot.id)!.agents[0]
  prior.voiceOrchestration = { ...config, delayMs: -1 }
  await admin.call(rollback, {}, 400)
  prior.voiceOrchestration = config
  await admin.call('/models/' + fast, undefined, 200, 'DELETE')
  await admin.call(rollback, {}, 400)
  assert.ok(!saved().voiceOrchestration)
})

test('预演与正式路由共享规则但不会生成会话、事件、任务、模型调用或修改配置', async (t) => {
  const { env, agent, config } = await workspace(t)
  const { admin, store } = env
  await admin.call('/agents', { ...agent, voiceOrchestration: config })
  const before = structuredClone(store.state)
  const preview = (text: string, flowId = '', status = 200) =>
    admin.call('/preview', { text, agentId: agent.id, voice: { flowId } }, status)
  assert.equal((await preview('等了这么久，我很着急，怎么办？')).path, 'plain')
  assert.equal((await preview('嗯')).path, 'control')
  const order = await preview('请取消订单 SC20260518')
  assert.equal(order.path, 'business')
  assert.ok(order.calls.length)
  assert.equal(order.approval, true)
  assert.equal((await preview('帮我取消订单')).path, 'clarify')
  const simulate = (text: string, input: object, status = 200) =>
    admin.call('/preview', { text, agentId: agent.id, voice: { flowId: '', ...input } }, status)
  const orderText = '取消订单 SC20260518'
  const low = await simulate(orderText, { minConfidence: 0.95, confidence: 0.94 })
  assert.deepEqual(low, { path: 'clarify', recognition: 'low', intents: [], calls: [], approval: false })
  const atThreshold = await simulate(orderText, { minConfidence: 0.95, confidence: 0.95 })
  assert.equal(atThreshold.path, 'business')
  assert.equal(atThreshold.recognition, 'accepted')
  const conflict = await simulate(orderText, { confidence: 1, alternative: '取消订单 SC20260519' })
  assert.deepEqual(conflict, { ...low, recognition: 'conflict' })
  const same = await simulate('查订单 SC20260519', { alternative: '请查订单 SC20260519' })
  assert.equal(same.recognition, 'equivalent')
  assert.deepEqual(same.calls, ['order.query'])
  for (const bad of [{ minConfidence: -1 }, { confidence: 1.01 }, { alternative: 'x'.repeat(501) }])
    await simulate(orderText, bad, 400)
  await preview('普通问题', 'unknown', 400)
  await preview('。'.repeat(513), '', 400)
  await admin.call(
    '/preview',
    { agentId: agent.id, text: '语音', voice: { flowId: '', modelId: 'bad' } },
    400,
  )
  assert.deepEqual(store.state, before)
})

test(
  '真实本机 Ollama · 本地信号和独立分类配置分别接入规划层，计量与链路同轮可查',
  { skip: process.env.SERVICECAT_TEST_OLLAMA !== '1', timeout: 150000 },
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
    assert.ok(local, requested ? '未找到指定的本机对话模型' : '请准备本机对话模型')
    // Distinct role settings on one locally installed model. Timing and
    // classification quality vary with hardware, warm-up and scheduling.
    const bind = async (name: string, maxTokens: number) =>
      (
        await admin.call(
          '/models',
          {
            baseUrl,
            kind: 'chat',
            model: local.name,
            provider: 'ollama',
            name,
            temperature: 0,
            stream: true,
            maxTokens,
          },
          201,
        )
      ).id as string
    const modelId = await bind('本机规划', 128)
    const fast = await bind('本机反射', 12)
    for (const reflexModelId of ['', fast]) {
      const agent = store.state.agents[0]
      await admin.call('/agents', {
        ...agent,
        modelId,
        voiceOrchestration: { ...defaultOrchestration, reflexModelId, delayMs: 0, timeoutMs: 3000 },
      })
      const { id } = await admin.call('/sessions', { channel: 'voice', agentId: agent.id }, 201)
      await admin.call('/sessions/' + id + '/messages', {
        text: '我非常着急，请问要怎么办',
        recognition: { confidence: 0.96 },
      })
      const session = store.getSession(id)!
      const [group] = sessionTraces(store.state, session)
      const path = voicePath(group)
      const pair = path.pair
      assert.ok(pair)
      assert.ok(pair.plannerMs !== undefined && pair.plannerReadyMs !== undefined)
      assert.equal(path.nodes.planner.state, 'active')
      assert.equal(path.nodes.merge.state, 'active')
      assert.equal(path.reports.reply, undefined)
      const replies = session.messages.filter((m) => m.role === 'assistant')
      assert.equal(replies.length, 1)
      assert.ok(!replies[0].streaming && replies[0].text.trim())
      const charges = group.events.filter((e) => e.type === 'model.completed')
      assert.equal(charges.filter((e) => e.data.modelId === modelId).length, 1)
      const classifiers = charges.filter((e) => e.data.modelId === fast && e.data.stage === 'voice_reflex')
      if (reflexModelId) {
        assert.ok(['classified', 'invalid', 'timeout', 'cancelled'].includes(pair.outcome!))
        assert.ok(classifiers.length <= 1)
        if (pair.outcome === 'classified' || pair.outcome === 'invalid') assert.equal(classifiers.length, 1)
      } else {
        assert.equal(pair.outcome, 'local')
        assert.equal(pair.merge, 'bridged')
        assert.equal(classifiers.length, 0)
        assert.ok(replies[0].text.startsWith('我明白您很着急。'))
      }
      assert.equal(store.state.tasks.length, 0)
      t.diagnostic('voice-path ' + JSON.stringify(voiceReport(path)))
    }
  },
)

test('仅允许自动合成已提交接话前缀，回执与正式答案分开去重，访客不可读取分类和双路参数', async (t) => {
  let ready!: (res: ServerResponse) => void
  const pending = new Promise<ServerResponse>((resolve) => {
    ready = resolve
  })
  const audio: string[] = []
  const provider = createServer(async (req, res) => {
    let body = ''
    for await (const part of req) body += part.toString()
    const payload = JSON.parse(body)
    if (req.url?.endsWith('/audio/speech')) {
      audio.push(payload.input)
      return res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(Buffer.from([1, 2, 3]))
    }
    ready(res)
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  t.after(() => {
    provider.closeAllConnections()
    provider.close()
  })
  const addr = provider.address()
  assert.ok(addr && typeof addr !== 'string')
  const { env, agent, config, create } = await workspace(t, 'http://127.0.0.1:' + addr.port + '/v1')
  await create('speaker', 'tts')
  const { admin, guest, store } = env
  await admin.call('/agents', { ...agent, voiceOrchestration: { ...config, delayMs: 0, reflexModelId: '' } })
  const { id } = await guest.call('/sessions', { channel: 'voice' }, 201)
  const base = '/sessions/' + id
  const sent = guest.call(base + '/messages', { text: '我非常着急，请问要怎么办' })
  const res = await pending
  const live = await guest.call('/state')
  assert.doesNotMatch(
    JSON.stringify(live),
    /voiceOrchestration|voicePair|voiceBypass|reflexModelId|voice_reflex|plannerModel/,
  )
  const reply = live.sessions[0].messages.at(-1)
  assert.equal(reply.streaming, true)
  assert.equal(reply.voiceLead, reply.text.length)
  const attempt = { messageId: reply.id, attemptId: randomUUID(), manual: false }
  const synth = { ...attempt, sessionId: id, part: 'lead', text: reply.text }
  for (const patch of [{ text: '我' }, { part: undefined }, { part: 'other' }, { manual: true }])
    await guest.call('/models/speech', { ...synth, ...patch }, 400)
  assert.equal((await guest.request('/models/speech', synth)).status, 200)
  assert.deepEqual(audio, [reply.text])
  const report = (data: object) => guest.call(base + '/playback', { ...attempt, phase: 'ended', ...data })
  await report({})
  await report({ part: 'lead', manual: true })
  await report({ part: 'lead' })
  await report({ part: 'lead' })
  assert.equal(browserReceipts(buildTurns(store.state)[0]).length, 0)
  assert.equal(browserReceipts(buildTurns(store.state)[0], 'lead').length, 1)
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '请具体说一下。' }, finish_reason: 'stop' }],
    }),
  )
  await sent
  await report({})
  const [turn] = buildTurns(store.state)
  assert.equal(browserReceipts(turn)[0]?.phase, 'ended')
  assert.equal(turn.input.caseInfo?.voicePair?.merge, 'bridged')
  const final = (await guest.call('/state')).sessions[0].messages.at(-1)
  assert.equal(final.text, reply.text + '请具体说一下。')
  assert.ok(!('voiceLead' in final))
  await env.reopenWorkspace()
  assert.equal(env.store.getSession(id)?.messages[0].caseInfo?.voicePair?.merge, 'bridged')
})
