import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTick } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { defaultInterruption } from '../speech.ts'
import { simCapture } from '../server/simCapture.ts'
import { appendPcm } from '../server/pcm.ts'
import { voiceObserver, type VoiceObserverSummary } from '../server/voiceObserver.ts'

// The observer sees the same quiet prefix, attack and tail as either
// the workspace WAV or a realtime uplink, without stealing its writer.
function captureTurn(primary: 'cascade' | 'realtime', observer: ReturnType<typeof voiceObserver>) {
  const capture = simCapture({ ...defaultInterruption, attackMs: 60, endMs: 480, adaptive: false })
  const frames = Array.from({ length: 31 }, (_, i) => Buffer.alloc(640, i < 2 || i >= 7 ? 0 : 19 + i))
  const received: Buffer[] = []
  const start = performance.now()
  let endpoints = 0
  for (const [i, frame] of frames.entries()) {
    const step = capture.accept(frame, start + i * 20)
    if (step === 'start') {
      capture.observe(observer.push)
      if (primary === 'realtime') capture.forward((buf) => received.push(buf))
    } else if (step) {
      endpoints++
      if (Buffer.isBuffer(step)) {
        assert.equal(primary, 'cascade')
        received.push(step.subarray(44))
      } else assert.equal(primary, 'realtime')
      observer.finish()
    }
  }
  assert.equal(endpoints, 1)
  assert.deepEqual(Buffer.concat(received), Buffer.concat(frames))
  return frames
}

async function fixture(
  t: TestContext,
  provider: VoiceObserverSummary['provider'] = 'dashscope',
  primary?: 'cascade' | 'realtime',
) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: false })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const prefix = provider === 'dashscope' ? 'SERVICECAT_DASHSCOPE_REALTIME_' : 'SERVICECAT_REALTIME_'
  const key = process.env[prefix + 'KEY'],
    url = process.env[prefix + 'URL']
  process.env[prefix + 'KEY'] = 'loopback'
  process.env[prefix + 'URL'] = 'ws://127.0.0.1:' + address.port + '/?model=test'
  const call = new AbortController()
  t.after(async () => {
    call.abort()
    for (const [name, value] of [
      ['KEY', key],
      ['URL', url],
    ] as const) {
      if (value === undefined) delete process.env[prefix + name]
      else process.env[prefix + name] = value
    }
    for (const peer of server.clients) peer.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const types: string[] = []
  const uploads: Buffer[] = []
  let submit!: () => void, end!: () => void
  const committed = new Promise<void>((resolve) => {
    submit = resolve
  })
  const closed = new Promise<void>((resolve) => {
    end = resolve
  })
  let send!: (type: string, fields?: object) => void
  server.on('connection', (ws) => {
    send = (type, fields) => ws.send(JSON.stringify({ type, ...fields }))
    ws.once('close', end)
    ws.on('message', (raw) => {
      const { type, audio } = JSON.parse(String(raw))
      types.push(type)
      if (type === 'session.update') send('session.updated')
      if (type === 'input_audio_buffer.append') uploads.push(Buffer.from(audio, 'base64'))
      if (type === 'input_audio_buffer.commit') {
        send('input_audio_buffer.committed', { item_id: 'input' })
        submit()
      }
    })
  })
  const reports: VoiceObserverSummary[] = []
  let reported!: () => void
  const result = new Promise<void>((resolve) => {
    reported = resolve
  })
  const observer = voiceObserver(provider, call.signal, (summary) => {
    reports.push(summary)
    reported()
  })
  const frames = primary ? captureTurn(primary, observer) : [Buffer.alloc(640, 23), Buffer.alloc(640, 42)]
  if (!primary) {
    frames.forEach(observer.push)
    observer.finish()
  }
  observer.finish()
  observer.push(Buffer.alloc(640))
  await committed
  const expected: Buffer[] = []
  appendPcm(Buffer.concat(frames), provider === 'dashscope' ? 16000 : 24000, (data) =>
    expected.push(Buffer.from(data, 'base64')),
  )
  assert.deepEqual(Buffer.concat(uploads), Buffer.concat(expected))
  return {
    observer,
    call,
    closed,
    reports,
    final(transcript: string, item_id = 'input') {
      send('conversation.item.input_audio_transcription.completed', { item_id, transcript })
    },
    unsolicited() {
      send('response.audio.delta', { delta: 'AAAA' })
    },
    async expect(status: VoiceObserverSummary['status']) {
      await Promise.all([result, closed])
      if (status !== 'cancelled') assert.equal(call.signal.aborted, false)
      observer.compare('迟到的主路')
      observer.cancel()
      call.abort()
      await nextTick()
      assert.deepEqual(types, [
        'session.update',
        ...frames.map(() => 'input_audio_buffer.append'),
        'input_audio_buffer.commit',
      ])
      assert.equal(reports.length, 1)
      assert.ok(reports[0].durationMs >= 0)
      assert.deepEqual(reports, [{ provider, status, durationMs: reports[0].durationMs }])
    },
  }
}

test('转写旁路 · 级联主路先到，按统一规则归一化，仅发送当前输入音频', { timeout: 5000 }, async (t) => {
  const f = await fixture(t, 'openai', 'cascade')
  f.observer.compare('查询 订单ＡＢＣ。')
  f.observer.compare('不可覆盖')
  f.final('查询订单abc！')
  await f.expect('agreed')
})

test('转写旁路 · 先收到旁路结果就关闭连接，等待实时主路迟到的终稿', { timeout: 5000 }, async (t) => {
  const f = await fixture(t, 'dashscope', 'realtime')
  f.final('改地址')
  await f.closed
  f.observer.compare('')
  assert.deepEqual(f.reports, [])
  f.observer.compare('查物流')
  await f.expect('disagreed')
})

for (const scenario of ['abort', 'cancel', 'mismatch', 'empty', 'unsolicited'] as const) {
  test('转写旁路 · ' + scenario + ' 不生成音频，只报告一次，不中止主路', { timeout: 5000 }, async (t) => {
    const f = await fixture(t)
    f.observer.compare('客户私密文本')
    switch (scenario) {
      case 'abort':
        f.call.abort()
        break
      case 'cancel':
        f.observer.cancel()
        break
      case 'mismatch':
        f.final('客户私密文本', 'other')
        break
      case 'empty':
        f.final('…。！')
        break
      case 'unsolicited':
        f.unsolicited()
        break
    }
    assert.equal(f.call.signal.aborted, scenario === 'abort')
    await f.expect(scenario === 'abort' || scenario === 'cancel' ? 'cancelled' : 'unavailable')
  })
}

test('转写旁路 · 任一路没有终稿只等待两秒，不继续占用连接', { timeout: 5000 }, async (t) => {
  const [primaryOnly, observerOnly] = await Promise.all([fixture(t, 'openai'), fixture(t, 'dashscope')])
  primaryOnly.observer.compare('仅主路')
  observerOnly.final('仅旁路')
  await observerOnly.closed
  await Promise.all([primaryOnly.expect('timeout'), observerOnly.expect('timeout')])
  for (const f of [primaryOnly, observerOnly]) assert.ok(f.reports[0].durationMs >= 1950)
})

test('转写旁路 · 主路已取消时直接退出，观察回调异常不能传播给主路', async () => {
  const reports: VoiceObserverSummary[] = []
  const observer = voiceObserver('openai', AbortSignal.abort(), (summary) => {
    reports.push(summary)
    throw Error('sink failed')
  })
  observer.push(Buffer.alloc(1))
  observer.finish()
  observer.compare('再见')
  observer.cancel()
  await nextTick()
  assert.equal(reports.length, 1)
  assert.equal(reports[0].status, 'cancelled')
})
