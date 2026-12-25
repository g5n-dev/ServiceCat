import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { WebSocketServer, type WebSocket } from 'ws'
import { realtimeTurn, type RealtimeGate, type RealtimeProvider } from '../server/realtime.ts'
import { realtimeInput } from '../server/realtimeInput.ts'
import { highWater } from '../server/realtimeStream.ts'

const transcription = 'conversation.item.input_audio_transcription.'
const create = 'response.create'
const cancel = 'response.cancel'
const instructions = '只询问客户方便接听的时间。'
const timeout = 5000

async function start(t: TestContext, provider: RealtimeProvider, mode = 'match') {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const openai = provider === 'openai'
  const key = openai ? 'SERVICECAT_REALTIME_' : 'SERVICECAT_DASHSCOPE_REALTIME_'
  const model = openai ? 'gpt-realtime' : 'qwen3.5-omni-flash-realtime'
  const audioType = openai ? 'response.output_audio' : 'response.audio'
  for (const [name, value] of Object.entries({
    [key + 'URL']: 'ws://127.0.0.1:' + address.port + '/?model=' + model,
    [key + 'KEY']: 'local-test',
  })) {
    const old = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (old === undefined) delete process.env[name]
      else process.env[name] = old
    })
  }

  const previews: string[] = [],
    finals: string[] = [],
    events: string[] = []
  const updates: { instructions: string }[] = []
  const state = { checks: 0, current: true, settled: false }
  const advice = {
    instructions,
    current: () => {
      state.checks++
      return state.current
    },
    confirmed: () => {
      events.push('confirmed')
      if (mode === 'callback') throw Error('private error')
    },
  }
  const gate: RealtimeGate = (text) => {
    finals.push(text)
    if (mode === 'direct') return true
    if (mode === 'reject') return false
    if (mode === 'change') return { ...advice, instructions: '改为询问其他信息。' }
    if (mode === 'mutated') advice.instructions = '已切换至其他话术。'
    return advice
  }
  gate.preview = (text) => {
    previews.push(text)
    return text === '你好' ? advice : undefined
  }
  const input = realtimeInput()
  const controller = new AbortController()
  const result = realtimeTurn(input, controller.signal, provider, [], true, undefined, 'early', gate)
  const mark = () => {
    state.settled = true
  }
  void result.then(mark, mark)
  const [peer] = (await once(server, 'connection')) as [WebSocket]
  const closed = once(peer, 'close')
  const send = (type: string, data: object = {}) => peer.send(JSON.stringify({ type, ...data }))
  const ready = new Promise<void>((resolve) => {
    peer.on('message', (raw) => {
      const { type, session } = JSON.parse(String(raw))
      events.push(type)
      if (type === 'session.update') {
        updates.push(session)
        if (updates.length === 1) send('session.updated', { session })
      }
      if (type === 'input_audio_buffer.append') resolve()
    })
  })
  input.push(Buffer.alloc(640))
  input.push(Buffer.alloc(640))
  await ready

  // WebSocket order makes the pong a barrier for all earlier server events.
  async function sync() {
    const pong = once(peer, 'pong')
    peer.ping()
    await pong
  }
  const delta = (delta: string, item_id = 'turn') => send(transcription + 'delta', { delta, item_id })
  const final = (transcript = '你好！', item_id = 'turn') =>
    send(transcription + 'completed', { transcript, item_id })
  const ack = () => send('session.updated', { session: updates[1] })
  const audio = (bytes = 2) => send(audioType + '.delta', { delta: Buffer.alloc(bytes).toString('base64') })
  const done = () => {
    send(audioType + '_transcript.done', { transcript: '方便什么时候回电？' })
    send('response.done', { response: { status: 'completed' } })
  }
  const requests = () => events.filter((type) => type.startsWith('response.'))
  async function prepare() {
    input.finish()
    delta('你好')
    await sync()
    assert.equal(updates.length, 2)
    assert.deepEqual(requests(), [])
  }
  async function generate() {
    await prepare()
    ack()
    await sync()
    assert.deepEqual(requests(), [create])
  }
  return {
    controller,
    peer,
    closed,
    send,
    input,
    result,
    sync,
    ack,
    audio,
    done,
    state,
    requests,
    updates,
    delta,
    final,
    previews,
    finals,
    prepare,
    generate,
    events,
  }
}

for (const provider of ['openai', 'dashscope'] as const) {
  test(
    provider + ' · 上传中的命中延至 commit 生成，已完成的候选等到同一终稿才交付',
    { timeout },
    async (t) => {
      const p = await start(t, provider)
      p.delta('你')
      p.delta('好')
      p.delta('。')
      await p.sync()
      assert.equal(p.updates.length, 1)
      assert.deepEqual(p.requests(), [])
      assert.deepEqual(p.previews, ['你', '你好'])
      p.input.finish()
      await p.sync()
      assert.deepEqual(p.events.slice(-2), ['input_audio_buffer.commit', 'session.update'])
      assert.deepEqual(p.updates[1], { instructions: p.updates[0].instructions + '\n' + instructions })
      p.ack()
      p.ack()
      await p.sync()
      assert.deepEqual(p.events.slice(-2), ['confirmed', create])
      assert.equal(p.events.filter((type) => type === 'confirmed').length, 1)
      assert.deepEqual(p.requests(), [create])
      p.audio()
      p.done()
      await p.sync()
      assert.equal(p.state.settled, false)
      assert.equal(p.state.checks, 2)
      p.final()
      const reply = await p.result
      assert.ok('parts' in reply)
      assert.equal(reply.transcript, '你好！')
      assert.equal(reply.bytes, 2)
      assert.equal(reply.text, '方便什么时候回电？')
      assert.deepEqual(p.finals, ['你好！'])
      assert.equal(p.state.checks, 4)
    },
  )

  test(provider + ' · 上传结束前撤销权限，提交后不发送补充指示或生成请求', { timeout }, async (t) => {
    const p = await start(t, provider)
    p.delta('你好')
    await p.sync()
    assert.deepEqual(p.previews, ['你好'])
    assert.equal(p.state.checks, 0)
    p.state.current = false
    p.input.finish()
    await p.sync()
    assert.equal(p.state.checks, 1)
    assert.equal(p.state.settled, false)
    assert.equal(p.events.at(-1), 'input_audio_buffer.commit')
    assert.deepEqual(p.updates.slice(1), [])
    p.final()
    assert.deepEqual(await p.result, { redirect: true, transcript: '你好！' })
    await p.closed
    assert.deepEqual(p.updates.slice(1), [])
    assert.deepEqual(p.requests(), [])
    assert.deepEqual(p.finals, [])
  })

  test(provider + ' · 提前到达的音频留在私有缓冲，终稿准入后增量播放并保留全部帧', { timeout }, async (t) => {
    const p = await start(t, provider)
    await p.generate()
    for (let i = 0; i < 8; i++) p.audio()
    await p.sync()
    assert.deepEqual(p.state, { checks: 1, current: true, settled: false })
    p.final()
    p.final()
    const reply = await p.result
    assert.ok('stream' in reply)
    assert.equal(reply.lateTranscript, undefined)
    p.audio()
    p.done()
    assert.equal(await reply.stream.pump(p.controller.signal, async () => {}), 18)
    assert.deepEqual(await reply.stream.result, {
      status: 'completed',
      bytes: 18,
      text: '方便什么时候回电？',
    })
    assert.deepEqual(p.finals, ['你好！'])
    assert.equal(p.state.checks, 3)
    assert.deepEqual(p.requests(), [create])
  })

  test(provider + ' · 终稿在确认前到达，同一指示只生成一次', { timeout }, async (t) => {
    const p = await start(t, provider)
    await p.prepare()
    p.final()
    await p.sync()
    assert.deepEqual(p.finals, ['你好！'])
    assert.ok(!p.events.includes('confirmed'))
    assert.deepEqual(p.requests(), [])
    p.ack()
    await p.sync()
    assert.deepEqual(p.events.slice(-2), ['confirmed', create])
    p.audio()
    p.done()
    const reply = await p.result
    assert.ok('stream' in reply)
    assert.equal((await reply.stream.result).status, 'completed')
    assert.deepEqual(p.requests(), [create])
    assert.equal(p.state.checks, 3)
  })

  test(provider + ' · 中间转写改口即撤销，迟到的旧帧和完成事件不能覆盖新终稿', { timeout }, async (t) => {
    const p = await start(t, provider)
    await p.generate()
    p.audio()
    p.delta('，但我想查询')
    p.delta('订单')
    p.audio()
    p.done()
    await p.sync()
    assert.deepEqual(p.requests(), [create, cancel])
    assert.deepEqual(p.previews, ['你好'])
    assert.equal(p.state.settled, false)
    p.final('你好，但我想查询订单')
    assert.deepEqual(await p.result, { redirect: true, transcript: '你好，但我想查询订单' })
    await p.closed
    assert.deepEqual(p.requests(), [create, cancel])
  })
}

test('无候选时保持终稿分流，累计文本超过 250 后停止预判', { timeout }, async (t) => {
  const p = await start(t, 'openai', 'direct')
  p.input.finish()
  p.delta('哈'.repeat(250))
  p.delta('哈')
  p.delta('你好')
  await p.sync()
  assert.deepEqual(p.previews, ['哈'.repeat(250)])
  assert.equal(p.updates.length, 1)
  assert.deepEqual(p.requests(), [])
  p.final('很长的一句话')
  await p.sync()
  assert.deepEqual(p.requests(), [create])
  p.audio()
  p.done()
  const reply = await p.result
  assert.ok('stream' in reply)
  assert.equal((await reply.stream.result).status, 'completed')
})

test('预答被拒绝、过期、超时或超限时不得释放内容或改为无指示生成', { timeout }, async (t) => {
  for (const mode of [
    'timeout',
    'expired',
    'rejected',
    'premature',
    'overflow',
    'long',
    'failed',
    'callback',
  ]) {
    const p = await start(t, 'dashscope', mode)
    if (mode === 'overflow' || mode === 'long' || mode === 'failed') {
      await p.generate()
      if (mode === 'overflow') {
        p.audio(highWater)
        p.audio()
      }
      if (mode === 'long') p.delta('哈'.repeat(249))
      if (mode === 'failed') p.send('response.done', { response: { status: 'failed' } })
    } else {
      await p.prepare()
      if (mode === 'timeout') await wait(800)
      if (mode === 'expired') p.state.current = false
      if (mode === 'rejected') p.send('error')
      if (mode === 'premature') p.audio()
      p.ack()
    }
    await p.sync()
    assert.equal(p.state.settled, false)
    p.final()
    assert.deepEqual(await p.result, { redirect: true, transcript: '你好！' }, mode)
    await p.closed
    const expected =
      mode === 'overflow' || mode === 'long' ? [create, cancel] : mode === 'failed' ? [create] : []
    assert.deepEqual(p.requests(), expected, mode)
  }
})

test('已撤销的预答不被迟到的确认或同文终稿重新激活', { timeout }, async (t) => {
  const p = await start(t, 'dashscope')
  await p.prepare()
  p.delta('，等等')
  p.ack()
  p.final()
  assert.deepEqual(await p.result, { redirect: true, transcript: '你好！' })
  await p.closed
  assert.ok(!p.events.includes('confirmed'))
  assert.deepEqual(p.requests(), [])
  assert.deepEqual(p.previews, ['你好'])
})

test('终稿句中标点、决策或播放前的授权变化均丢弃已生成的候选', { timeout }, async (t) => {
  for (const mode of ['different', 'change', 'mutated', 'direct', 'reject', 'final', 'playback']) {
    const p = await start(t, 'openai', mode)
    await p.generate()
    const transcript = mode === 'different' ? '你，好！' : '你好！'
    if (mode === 'final') p.state.current = false
    p.final(transcript)
    if (mode === 'playback') {
      await p.sync()
      assert.equal(p.state.settled, false)
      p.state.current = false
      p.audio()
    }
    assert.deepEqual(await p.result, { redirect: true, transcript }, mode)
    p.send('response.cancelled')
    await p.closed
    assert.deepEqual(p.requests(), [create, cancel])
  }
})

test('没有有效终稿、串轮或取消时不得交付候选和转交工作区', { timeout }, async (t) => {
  for (const mode of ['closed', 'failed', 'foreign', 'abort']) {
    const p = await start(t, 'openai')
    await p.generate()
    p.audio()
    if (mode === 'closed') {
      p.done()
      p.peer.close()
    }
    if (mode === 'failed') p.send(transcription + 'failed')
    if (mode === 'foreign') p.final('你好', 'other')
    if (mode === 'abort') p.controller.abort(Error('本地撤销'))
    await assert.rejects(p.result, { message: mode === 'abort' ? '本地撤销' : '实时语音服务未返回有效回复' })
    assert.deepEqual(p.finals, [])
  }
})
