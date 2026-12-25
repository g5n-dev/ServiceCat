import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import type { Session } from '../conversation.ts'
import type { SimDevice } from '../sim.ts'
import { simResponse } from '../server/simResponse.ts'
import { simUplinks } from '../server/simUplink.ts'
import { voiceHistory, type HistoryFilter } from '../server/voiceRouting.ts'

async function fixture(t: TestContext, historyFilter?: HistoryFilter) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const call = new AbortController()
  let turn = new AbortController()
  t.after(() => {
    call.abort()
    for (const client of server.clients) client.terminate()
    server.close()
  })
  for (const [key, value] of Object.entries({
    SERVICECAT_REALTIME_KEY: 'fixture',
    SERVICECAT_REALTIME_URL: 'ws://127.0.0.1:' + address.port + '/?model=test',
  })) {
    const prior = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (prior === undefined) delete process.env[key]
      else process.env[key] = prior
    })
  }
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
    engine: 'realtime',
    provider: 'openai',
    ready: true,
    canDial: false,
    status: 'connected',
    rxBytes: 0,
    txBytes: 0,
  }
  const open = simUplinks(device, session, call.signal, historyFilter)
  const events: string[] = []
  const accept = simResponse({
    session,
    store: {
      commitSession: (_, stage) => stage(),
      emit: (name, _, data) => {
        events.push(name + ':' + data?.turnId)
      },
    },
    failure: (stage) => {
      events.push('failed:' + stage)
    },
    playLive: (id) => {
      events.push('play:' + id)
    },
    flush: () => {},
  })
  async function answer(id: string, interrupt = false) {
    turn.abort()
    turn = new AbortController()
    const history: string[] = []
    const connected = once(server, 'connection')
    const input = open(turn.signal, true)
    const [peer] = (await connected) as [WebSocket]
    function push(type: string, data = {}) {
      peer.send(JSON.stringify({ type, ...data }))
    }
    peer.on('message', (raw) => {
      const { type, item } = JSON.parse(String(raw))
      if (type === 'session.update') push('session.updated')
      if (type === 'conversation.item.create') history.push(item.content[0].text)
      if (type === 'response.create') push('response.output_audio.delta', { delta: 'AQI=' })
      if (type === 'response.cancel') push('response.done', { response: { status: 'cancelled' } })
    })
    for (let i = 0; i < 6; i++) input.push(Buffer.alloc(640))
    input.finish()
    const reply = await input.reply(() => {})
    assert.ok('stream' in reply && reply.lateTranscript)
    const completion = accept(
      id,
      reply.transcript,
      {
        engine: 'realtime',
        mode: 'realtime',
        provider: 'openai',
        reason: 'configured',
        historyMessages: history.length,
        durationMs: 0,
        candidates: [],
      },
      performance.now(),
      turn.signal,
      reply,
    )
    if (interrupt) {
      push('response.output_audio_transcript.delta', { delta: '已生成片段' })
      // A provider acknowledgement fences the preceding transcript event.
      await new Promise<void>((resolve) => {
        peer.once('pong', () => resolve())
        peer.ping()
      })
      turn.abort()
    } else {
      push('response.output_audio_transcript.done', { transcript: '答' + id })
      push('response.done', { response: { status: 'completed' } })
    }
    await completion
    return {
      history,
      peer,
      late: reply.lateTranscript,
      transcribe: () =>
        push('conversation.item.input_audio_transcription.completed', { transcript: '问' + id }),
    }
  }
  return { answer, session, device, events, call }
}

test('实时语音 · 流式上行每个历史窗口只复核一次，失效答复不进入模型连接', async (t) => {
  let snapshots = 0
  const { answer, session } = await fixture(t, () => {
    snapshots++
    return (m) => (m.text === '失效答复' ? '' : m.text)
  })
  session.messages.push(
    { id: 'u1', role: 'user', text: '问题一', createdAt: 1 },
    { id: 'a1', turnId: 'u1', role: 'assistant', text: '失效答复', createdAt: 2 },
    { id: 'u2', role: 'user', text: '问题二', createdAt: 3 },
    { id: 'a2', turnId: 'u2', role: 'assistant', text: '有效答复', createdAt: 4 },
  )
  const result = await answer('C', true)
  assert.deepEqual(result.history, ['问题一', '问题二', '有效答复'])
  assert.equal(snapshots, 1)
})

test(
  '实时语音 · 后一轮先完成转写时，历史无孤立回复，迟到原文只回填原轮一次',
  { timeout: 6000 },
  async (t) => {
    const { answer, session, device, events } = await fixture(t)
    const a = await answer('A')
    const b = await answer('B')
    assert.deepEqual(b.history, [])
    assert.equal(session.messages[0].caseInfo?.modelQueuePeakBytes, 2)
    assert.equal(a.peer.readyState, WebSocket.OPEN)
    b.transcribe()
    await b.late
    assert.deepEqual(
      session.messages.map((m) => m.text),
      ['', '答A', '问B', '答B'],
    )
    assert.deepEqual(
      voiceHistory(session, device).map((m) => m.text),
      ['问B', '答B'],
    )
    a.transcribe()
    await a.late
    assert.deepEqual(
      session.messages.map((m) => m.text),
      ['问A', '答A', '问B', '答B'],
    )
    assert.deepEqual(voiceHistory(session, { ...device, historyLimit: 1 }), [])
    const c = await answer('C', true)
    assert.deepEqual(c.history, ['问A', '答A', '问B', '答B'])
    assert.equal(await c.late, '')
    assert.equal(session.messages.at(-1)?.caseInfo?.interrupted, true)
    assert.deepEqual(events, [
      'message.received:A',
      'play:A',
      'response.generated:A',
      'message.received:B',
      'play:B',
      'response.generated:B',
      'asr.completed:B',
      'asr.completed:A',
      'message.received:C',
      'play:C',
      'runtime.interrupted:C',
      'asr.failed:C',
    ])
  },
)

test('实时语音 · 等待转写的连接最多保留两个，超时可观测，结束通话不再回填', { timeout: 8000 }, async (t) => {
  const { answer, session, device, events, call } = await fixture(t)
  const a = await answer('A')
  const b = await answer('B')
  const c = await answer('C')
  assert.equal(await a.late, '')
  assert.equal(b.peer.readyState, WebSocket.OPEN)
  assert.equal(c.peer.readyState, WebSocket.OPEN)
  assert.equal(events.at(-1), 'asr.failed:A')
  assert.equal(await b.late, '')
  await c.late
  assert.deepEqual(
    events.filter((e) => e.startsWith('asr.')),
    ['asr.failed:A', 'asr.failed:B', 'asr.failed:C'],
  )
  assert.deepEqual(voiceHistory(session, device), [])
  const d = await answer('D')
  call.abort()
  session.status = 'ended'
  assert.equal(await d.late, '')
  assert.equal(events.at(-1), 'response.generated:D')
})

test('实时语音 · 迟到的转写不能改写人工校正、替换后的消息或接管会话', { timeout: 6000 }, async (t) => {
  const { answer, session, events } = await fixture(t)
  const a = await answer('A')
  session.messages[0].text = '已校正'
  a.transcribe()
  await a.late
  const b = await answer('B')
  session.messages[2] = { ...session.messages[2] }
  b.transcribe()
  await b.late
  const c = await answer('C')
  session.status = 'human'
  c.transcribe()
  await c.late
  assert.deepEqual(
    session.messages.map((m) => m.text),
    ['已校正', '答A', '', '答B', '', '答C'],
  )
  assert.ok(!events.some((e) => e.startsWith('asr.')))
})

test(
  '实时语音 · 停播后仍接收原话，只保留取消之前已生成的内容，不能重放或串轮',
  { timeout: 6000 },
  async (t) => {
    const { answer, session, events, device } = await fixture(t)
    const first = await answer('A', true)
    assert.equal(session.messages.length, 1)
    assert.equal(session.messages[0].caseInfo?.interruptedSpeech, '已生成片段')
    first.peer.send(JSON.stringify({ type: 'response.output_audio_transcript.delta', delta: '过期回复' }))
    const second = await answer('B')
    second.transcribe()
    await second.late
    first.transcribe()
    assert.equal(await first.late, '问A')
    assert.deepEqual(
      session.messages.map((m) => m.text),
      ['问A', '问B', '答B'],
    )
    assert.deepEqual(
      voiceHistory(session, device).map((m) => m.text),
      ['问A', '问B', '答B'],
    )
    assert.equal(session.messages[0].caseInfo?.interruptedSpeech, '已生成片段')
    assert.equal(events.filter((e) => e === 'asr.completed:A').length, 1)
    assert.ok(!events.includes('response.generated:A'))
  },
)
