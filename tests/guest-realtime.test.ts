import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { realtimeFixture as fixture } from './guestRealtimeFixture.ts'
import { interimTranscript } from '../server/realtimePreview.ts'
import { realtimeInput } from '../server/realtimeInput.ts'
import { buildTurns } from '../turns.ts'
import { dialogueTimeline } from '../web/dialogueTimeline.ts'
import { activeVoicePreview, hypothesis } from '../web/intentReading.ts'

const options = { timeout: 15000 }
const query = '查订单 SC20260519'

test('长句上行 · 最后一次写完再提交，断开后丢弃积压和迟到的写入确认', () => {
  for (const cancel of [false, true]) {
    const input = realtimeInput(3)
    const sent: number[] = []
    let resume!: () => void
    input.push(Buffer.alloc(640, 1))
    input.push(Buffer.alloc(640, 2))
    input.attach({
      push(frame) {
        sent.push(frame[0])
        if (sent.length === 1) resume = input.pause()
      },
      finish: () => sent.push(-1),
    })
    input.push(Buffer.alloc(640, 3))
    input.finish()
    assert.deepEqual(sent, [1])
    if (cancel) input.close()
    resume()
    resume()
    assert.deepEqual(sent, cancel ? [1] : [1, 2, 3, -1])
  }
})

for (const provider of ['dashscope', 'openai'] as const) {
  test(provider + ' · 未提前发送的 60 秒话段按原顺序上传并只提交一次', options, async (t) => {
    const f = await fixture(t, true, provider)
    const mic = await f.open('hybrid')
    f.turns.push({ text: query })
    mic.send(1)
    const { speechId } = await mic.next('start')
    await until(() => f.events.includes('session.update'))
    assert.equal(f.audio.length, 0)
    mic.send(6)
    const final = await mic.next('final')
    assert.equal(final.text, query)
    assert.equal(final.speechId, speechId)
    const pcm = Buffer.concat(f.audio)
    const frameBytes = provider === 'openai' ? 960 : 640
    assert.equal(pcm.length, 3000 * frameBytes)
    for (let i = 0; i < 3000; i++) assert.equal(pcm.readUInt16LE(i * frameBytes), i)
    assert.equal(f.events.filter((s) => s === 'input_audio_buffer.commit').length, 1)
    assert.equal(f.session.messages.filter((m) => m.role === 'user').length, 1)
  })
}

test('实时中间稿 · 追加式转写去重，未授权早传时先等话段确认，替换式转写允许改口', () => {
  const seen: string[] = []
  const preview = interimTranscript((text) => seen.push(text), false)
  const delta = { type: 'conversation.item.input_audio_transcription.delta', item_id: 'u1' }
  const first = { ...delta, event_id: 'a', delta: '查' }
  preview.update(first)
  preview.update(first)
  preview.update({ ...delta, event_id: 'b', delta: '订单' })
  assert.deepEqual(seen, [])
  preview.committed('u1')
  preview.update({ ...delta, event_id: 'c', text: '查', stash: '物流' }, 'u1')
  preview.update({ ...delta, event_id: 'd', text: '查物流', stash: ' SC20260519' }, 'u1')
  assert.deepEqual(seen, ['查订单', '查物流', '查物流 SC20260519'])
})

test('实时中间稿 · 话段错位和超长片段只撤销预判，不继续发布旧修订', () => {
  for (const invalid of [
    { item_id: 'u2', text: '其他话段' },
    { item_id: 'u1', text: '查'.repeat(251) },
  ]) {
    const seen: string[] = []
    const preview = interimTranscript((text) => seen.push(text), true)
    preview.update({ text: query, item_id: 'u1' })
    preview.update(invalid)
    preview.update({ text: '申请退款', item_id: 'u1' })
    preview.committed('u1')
    assert.deepEqual(seen, [query, ''])
  }
})
async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await delay(10)
  }
  assert.fail('waiting for loopback result')
}

test(
  '访客混合语音 · 预判和只读快照不创建任务，终稿仅加句号时复用一次，无二次 ASR 或原声生成',
  options,
  async (t) => {
    const f = await fixture(t)
    const mic = await f.open('hybrid', true)
    f.turns.push({ text: query + '。', draft: query })
    mic.send(1)
    const { speechId } = await mic.next('start')
    mic.send(2)
    const draft = await mic.next('partial')
    assert.equal(draft.speechId, speechId)
    assert.deepEqual(draft.estimate, { labels: ['订单查询'], source: 'rules' })
    const forecast = f.state.events.find((e) => e.type === 'voice.intent' && e.data.speechId === speechId)
    assert.equal(forecast?.data.type, 'order.query')
    assert.doesNotMatch(JSON.stringify(forecast!.data), /SC2026|entities|"text"/)
    assert.equal(f.session.messages.length, 0)
    assert.equal(f.session.intents.length, 0)
    assert.equal(f.state.tasks.length, 0)
    assert.equal(Buffer.concat(f.audio).length, 4 * 640)
    mic.send(3)
    const final = await mic.next('final')
    assert.equal(final.routed, 'workspace')
    assert.equal(final.speechId, speechId)
    await until(() => f.session.messages.length >= 2 && !f.session.pendingReply)
    assert.equal(f.session.messages[0].caseInfo?.dispatch?.partial, 1)
    assert.equal(forecast?.data.turnId, f.session.messages[0].id)
    assert.equal(f.session.messages[0].caseInfo?.previews?.steps[0]?.id, forecast?.id)
    assert.equal((await f.guest.call('/state')).sessions[0].messages[0].caseInfo, undefined)
    assert.equal(f.state.tasks.length, 1)
    assert.equal(Buffer.concat(f.audio).length, 8 * 640)
    assert.equal(f.events.filter((s) => s === 'input_audio_buffer.commit').length, 1)
    assert.ok(!f.events.includes('response.create'))
    await f.guest.call('/sessions/' + f.id + '/messages', { text: final.text, clientMessageId: speechId })
    assert.equal(f.state.tasks.length, 1)
    assert.equal(f.session.messages.length, 2)
  },
)

test('语音预判 · 同个意图只改编号也能回放，版本去重且绝不向员工或客户泄露未提交的值', options, async (t) => {
  const f = await fixture(t)
  const mic = await f.open('hybrid', true)
  f.turns.push({
    draft: '查订单',
    revisions: ['查订单 SC20260518', '查订单 SC20260518。', query],
    text: query,
  })
  mic.send(1)
  await mic.next('start')
  mic.send(2)
  for (let i = 0; i < 4; i++) {
    const partial = await mic.next('partial')
    assert.equal(partial.estimate.slots, undefined)
    assert.equal(partial.estimate.entities, undefined)
  }
  const before = await f.admin.call('/state')
  const latest = activeVoicePreview(f.session, before.events)
  assert.deepEqual(hypothesis(latest!)?.slots, { orderId: 2 })
  assert.doesNotMatch(
    JSON.stringify(before.events.filter((e: { type: string }) => e.type === 'voice.intent')),
    /SC2026|查订单|entities/,
  )
  assert.equal(f.state.tasks.length, 0)
  mic.send(3)
  await mic.next('final')
  await until(() => f.session.messages.length >= 2 && !f.session.pendingReply)
  const journal = f.session.messages[0].caseInfo!.previews!
  assert.doesNotMatch(JSON.stringify(journal), /SC2026|查订单/)
  assert.equal(journal.steps.length, 3)
  assert.equal(activeVoicePreview(f.session, f.state.events), undefined)
  assert.equal(f.state.tasks.length, 1)
  assert.equal(f.state.tasks[0].input.orderId, 'SC20260519')
  for (const events of [f.state.events, []]) {
    const steps = dialogueTimeline(buildTurns({ ...f.state, events }), f.id)
    const predictions = steps.filter((s) => s.stage === 'preview')
    assert.equal(predictions.length, 3)
    assert.deepEqual(
      predictions.map((p) => p.changes[0].kind),
      ['待补充', '已补齐', '已更正'],
    )
    assert.deepEqual(
      predictions.map((p) => p.reading?.slots.orderId),
      [undefined, 1, 2],
    )
    assert.ok(predictions.every((p) => !p.switched && !p.text))
    const last = steps.find((s) => s.stage === 'intent')
    assert.equal(last?.changes[0].kind, '终稿值')
    assert.equal(last?.reading?.slots.orderId, 'SC20260519')
  }
  const visible = await f.guest.call('/state')
  assert.doesNotMatch(JSON.stringify(visible), /voice\.intent|previews|SC20260518/)
})

test('访客原声 · 仅问候播原声，改口丢弃旧快照，退款进入同一审批链', options, async (t) => {
  const f = await fixture(t)
  const mic = await f.open('native', true)
  f.turns.push({ text: '你好' }, { text: '查订单 SC20260518', draft: query }, { text: '申请退款 SC20260518' })
  mic.send(5)
  const start = await mic.next('start')
  assert.equal((await mic.next('final')).routed, 'native')
  const audio = await mic.next('audio')
  assert.equal(audio.speechId, start.speechId)
  assert.match(audio.audio, /^data:audio\/wav;base64,UklG/)
  const projection = (await f.guest.call('/state')).sessions[0]
  assert.equal(projection.messages[1].nativeVoice, true)
  assert.equal(projection.messages[1].id, audio.messageId)
  assert.equal(projection.messages[0].caseInfo, undefined)
  mic.send(1)
  await mic.next('start')
  mic.send(2)
  await mic.next('partial')
  mic.send(3)
  assert.equal((await mic.next('final')).routed, 'workspace')
  await until(() => !f.session.pendingReply)
  assert.equal(f.session.messages[2].caseInfo?.dispatch?.partial, 0)
  assert.deepEqual(
    f.state.tasks.map((job) => job.input.orderId),
    ['SC20260518'],
  )
  mic.send(5)
  await mic.next('start')
  assert.equal((await mic.next('final')).routed, 'workspace')
  await until(() => f.state.tasks.length === 2)
  assert.equal(f.state.tasks.filter((job) => job.status === 'waiting_approval').length, 1)
  assert.equal(f.events.filter((e) => e === 'response.create').length, 1)
})

test('实时访问 · 未授权、无合成的混合模式、重复麦克风与无效预览均被拒绝', options, async (t) => {
  const f = await fixture(t, false)
  async function refused(method: string, extra = '') {
    const ws = f.connect(method, extra)
    await assert.rejects(once(ws, 'open'))
  }
  await refused('hybrid')
  await refused('other')
  await refused('native', '&method=hybrid')
  delete process.env.SERVICECAT_GUEST_REALTIME_EARLY
  await refused('native', '&early=1')
  delete process.env.SERVICECAT_GUEST_REALTIME_PROVIDER
  await refused('native')
  assert.equal((await f.guest.call('/state')).voice.realtime, undefined)
  process.env.SERVICECAT_GUEST_REALTIME_PROVIDER = 'dashscope'
  process.env.SERVICECAT_GUEST_REALTIME_EARLY = '1'
  const mic = await f.open('native', true)
  await refused('native')
  f.turns.push({ text: query, draft: query })
  mic.send(1)
  await mic.next('start')
  mic.send(2)
  await mic.next('partial')
  mic.send(4)
  await mic.next('error')
  assert.equal(f.events.includes('input_audio_buffer.commit'), false)
  assert.equal(f.state.tasks.length, 0)
})

test('实时语音 · 判尾前不发送未授权的前缀，连续起话保留两次终稿顺序', options, async (t) => {
  const f = await fixture(t)
  const mic = await f.open('hybrid')
  f.turns.push({ text: query, wait: true }, { text: '嗯' })
  mic.send(1)
  const one = await mic.next('start')
  mic.send(2)
  await until(() => f.events.includes('session.update'))
  assert.equal(f.audio.length, 0)
  mic.send(3)
  await until(() => !!f.releases.length)
  mic.send(5)
  const two = await mic.next('start')
  f.releases[0]()
  assert.equal((await mic.next('final')).speechId, one.speechId)
  assert.equal((await mic.next('final')).speechId, two.speechId)
  assert.deepEqual(
    f.session.messages.filter((m) => m.role === 'user').map((m) => m.text),
    [query, '嗯'],
  )
  assert.equal(f.state.tasks.length, 1)
})

test('实时语音 · 接管后立刻恢复也不能追认旧的退款话段', options, async (t) => {
  const f = await fixture(t)
  const mic = await f.open('native')
  f.turns.push({ text: '申请退款 SC20260518', wait: true })
  mic.send(5)
  await mic.next('start')
  await until(() => !!f.releases.length)
  const closed = once(mic.socket, 'close')
  await f.admin.call('/sessions/' + f.id + '/takeover', {})
  await f.admin.call('/sessions/' + f.id + '/resume', {})
  f.releases[0]()
  await closed
  assert.equal(f.session.status, 'active')
  assert.equal(f.state.tasks.length, 0)
  assert.equal(f.session.messages.filter((m) => m.role === 'user').length, 0)
})

test('意图预判 · 工作区绑定的模型只收脱敏文字，结果计量，改口后只办终稿业务', options, async (t) => {
  const f = await fixture(t)
  await f.admin.call('/models', {
    name: '预判',
    kind: 'chat',
    model: 'intent-fixture',
    provider: 'openai',
    baseUrl: 'http://127.0.0.1:1/v1',
    active: true,
  })
  const id = f.state.models.find((m) => m.kind === 'chat')!.id
  process.env.SERVICECAT_VOICE_INTENT_MODEL = id
  let calls = 0
  f.service.guestVoice.generate = async (request) => {
    calls++
    assert.equal(request.outputLimit, 64)
    assert.equal(request.modelId, id)
    assert.equal(request.tools, undefined)
    assert.doesNotMatch(JSON.stringify(request.messages), /SC20260519|杭州|小喵/)
    return { text: '{"type":"order.query","slots":["orderId"]}', inputTokens: 7, outputTokens: 5 }
  }
  const mic = await f.open('hybrid', true)
  f.turns.push({ text: '查物流 SC20260519', draft: query })
  mic.send(1)
  await mic.next('start')
  mic.send(2)
  assert.equal((await mic.next('partial')).estimate.source, 'rules')
  assert.equal((await mic.next('partial')).estimate.source, 'both')
  assert.equal(f.state.tasks.length, 0)
  const usage = f.state.events.filter(
    (e) => e.type === 'model.completed' && e.data.source === 'intent.preview',
  )
  assert.equal(usage.length, 1)
  assert.equal(usage[0].data.inputTokens, 7)
  mic.send(3)
  const final = await mic.next('final')
  assert.deepEqual(final.estimate, { labels: ['物流查询'], source: 'rules' })
  await until(() => !f.session.pendingReply)
  assert.deepEqual(
    f.session.messages[0].caseInfo?.previews?.steps.map((s) => s.source),
    ['rules', 'both'],
  )
  assert.equal(calls, 1)
  assert.deepEqual(
    f.state.tasks.map((j) => j.capabilityId),
    ['logistics.query'],
  )
  assert.equal(f.session.messages[0].caseInfo?.dispatch?.partial, 0)
})

test('原声不替业务作承诺 · 核验失败交工作区，缺 TTS 只显示文字', options, async (t) => {
  const f = await fixture(t, false)
  const mic = await f.open('native')
  f.setOutput('已为您申请退款。')
  f.turns.push({ text: '你好' })
  mic.send(5)
  await mic.next('start')
  assert.equal((await mic.next('final')).routed, 'workspace')
  await until(() => f.session.messages.length === 2)
  assert.equal(f.state.tasks.length, 0)
  assert.equal(f.session.messages[0].caseInfo?.voiceRouting?.playback, 'none')
  assert.doesNotMatch(f.session.messages[1].text, /申请退款/)
  assert.equal(f.session.messages[1].nativeVoice, undefined)
})

test('分段撤销 · 访客关闭麦克风时，迟到的有效终稿也不能创建业务', options, async (t) => {
  const f = await fixture(t)
  const mic = await f.open('hybrid', true)
  f.turns.push({ text: query, draft: query, wait: true })
  mic.send(1)
  await mic.next('start')
  mic.send(2)
  await mic.next('partial')
  mic.send(3)
  await until(() => !!f.releases.length)
  const closed = once(mic.socket, 'close')
  mic.socket.close()
  await closed
  f.releases[0]()
  await delay(35)
  assert.equal(f.session.messages.length, 0)
  assert.equal(f.state.tasks.length, 0)
})

test('语音预判 · 反复改口超出记录上限时结束展示，不伪造撤回或槽位移除，仍只办理终稿', options, async (t) => {
  const f = await fixture(t)
  const mic = await f.open('hybrid', true)
  const drafts = Array.from({ length: 27 }, (_, i) => (i % 2 ? '查订单 SC20260518' : query))
  f.turns.push({ draft: drafts[0], revisions: drafts.slice(1), text: query })
  mic.send(1)
  await mic.next('start')
  mic.send(2)
  for (const _ of drafts) await mic.next('partial')
  const records = f.state.events.filter((e) => e.type === 'voice.intent')
  assert.equal(records.length, 25)
  assert.equal(records.at(-1)?.data.limited, true)
  assert.equal(activeVoicePreview(f.session, f.state.events), undefined)
  assert.equal(f.state.tasks.length, 0)
  mic.send(3)
  await mic.next('final')
  await until(() => f.session.messages.length >= 2 && !f.session.pendingReply)
  assert.equal(f.session.messages[0].caseInfo?.previews?.truncated, true)
  assert.equal(f.state.tasks.length, 1)
  assert.equal(f.state.tasks[0].input.orderId, 'SC20260519')
  for (const events of [f.state.events, []]) {
    const steps = dialogueTimeline(buildTurns({ ...f.state, events }), f.id)
    const last = steps.filter((s) => s.stage === 'preview').at(-1)!
    assert.equal(last.label, '预判记录已截断')
    assert.deepEqual(last.changes, [])
    assert.equal(
      steps.some((s) => s.label === '预判已撤回'),
      false,
    )
  }
})
