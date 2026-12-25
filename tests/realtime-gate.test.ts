import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { WebSocketServer, type WebSocket } from 'ws'
import { realtimeTurn, type RealtimeGate, type RealtimeProvider } from '../server/realtime.ts'
import { realtimeInput } from '../server/realtimeInput.ts'
import { pcmWave } from '../server/pcm.ts'

const final = 'conversation.item.input_audio_transcription.completed'
const failed = 'conversation.item.input_audio_transcription.failed'
const commit = 'input_audio_buffer.commit'
const create = 'response.create'

async function provider(t: TestContext, kind: RealtimeProvider) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  t.after(() => {
    for (const client of server.clients) client.terminate()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const openai = kind === 'openai'
  const prefix = openai ? 'SERVICECAT_REALTIME_' : 'SERVICECAT_DASHSCOPE_REALTIME_'
  const model = openai ? 'gpt-realtime' : 'qwen3.5-omni-flash-realtime'
  const audio = openai ? 'response.output_audio' : 'response.audio'
  for (const [key, value] of Object.entries({
    URL: 'ws://127.0.0.1:' + address.port + '/?model=' + model,
    KEY: 'local-test',
  })) {
    const name = prefix + key
    const old = process.env[name]
    process.env[name] = value
    t.after(() => {
      if (old === undefined) delete process.env[name]
      else process.env[name] = old
    })
  }
  return async (streaming: boolean, gate: RealtimeGate, fault?: 'error' | 'closed' | 'failed' | 'late') => {
    const input = streaming ? realtimeInput() : pcmWave(3200)
    const events: string[] = []
    const requests: string[] = []
    const updates: { instructions: string }[] = []
    const controller = new AbortController()
    const result = realtimeTurn(
      input,
      controller.signal,
      kind,
      [{ role: 'user', text: '历史输入' }],
      streaming,
      undefined,
      streaming && 'early',
      (text) => {
        events.push(text)
        return gate(text)
      },
    )
    const [peer] = (await once(server, 'connection')) as [WebSocket]
    const closed = once(peer, 'close')
    const send = (type: string, data: object = {}) => peer.send(JSON.stringify({ type, ...data }))
    const committed = new Promise<void>((resolve) => {
      peer.on('message', (raw) => {
        const { type, session } = JSON.parse(String(raw))
        requests.push(type)
        if (type === 'session.update') {
          updates.push(session)
          if (updates.length === 1) send('session.updated', { session })
        }
        if (type === commit || type.startsWith('response.')) events.push(type)
        if (type === commit) resolve()
        if (type === create) {
          if (fault === 'error') return send('error')
          if (fault === 'closed') return peer.close()
          if (fault === 'failed') return send('response.done', { response: { status: 'failed' } })
          send(audio + '.delta', { delta: 'AAA=' })
          if (fault === 'late') return send('error')
          send(audio + '_transcript.done', { transcript: '您好。' })
          send('response.done', { response: { status: 'completed' } })
        }
      })
    })
    if (!Buffer.isBuffer(input)) {
      input.push(Buffer.alloc(640))
      input.finish()
      input.finish()
    }
    await committed
    async function guide() {
      const next = once(peer, 'message')
      send(final, { transcript: '你好' })
      send(final, { transcript: '你好' })
      const [frame] = await next
      assert.equal(JSON.parse(String(frame)).type, 'session.update')
      assert.equal(updates.length, 2)
      return updates[1]
    }
    return { controller, events, result, closed, send, peer, guide, updates, requests }
  }
}

for (const kind of ['openai', 'dashscope'] as const) {
  test(kind + ' · 本轮补充指示只更新一次，收到匹配确认并复核后才生成', { timeout: 5000 }, async (t) => {
    const start = await provider(t, kind)
    const instructions = '请先询问客户希望使用的语言。'
    let checks = 0
    const { guide, send, peer, updates, events, result, closed, requests } = await start(
      kind === 'openai',
      () => ({
        instructions,
        current: () => ++checks === 1,
      }),
    )
    const patch = await guide()
    assert.deepEqual(patch, { instructions: updates[0].instructions + '\n' + instructions })
    send('session.updated', { session: updates[0] })
    send('session.updated')
    const pong = once(peer, 'pong')
    peer.ping()
    await pong
    assert.equal(checks, 0)
    assert.deepEqual(events, [commit, '你好'])
    send('session.updated', { session: patch })
    send('session.updated', { session: patch })
    const reply = await result
    assert.ok(!('redirect' in reply))
    if ('stream' in reply) assert.equal((await reply.stream.result).status, 'completed')
    else assert.equal(reply.text, '您好。')
    await closed
    assert.equal(checks, 1)
    assert.deepEqual(events, [commit, '你好', create])
    assert.deepEqual(requests.slice(requests.indexOf(commit)), [commit, 'session.update', create])
    assert.equal(requests.filter((r) => r === 'conversation.item.create').length, kind === 'openai' ? 1 : 0)
  })
  test(
    kind + ' · 补充指示失效、无确认、被拒绝、提前生成或连接关闭均回到工作区',
    { timeout: 5000 },
    async (t) => {
      const start = await provider(t, kind)
      for (const action of ['stale', 'error', 'closed', 'premature', 'throw', 'timeout']) {
        let checks = 0
        const { guide, send, peer, events, result, closed } = await start(true, () => ({
          instructions: '私有补充指示',
          current: () => {
            checks++
            if (action === 'throw') throw Error('private')
            return action !== 'stale'
          },
        }))
        const patch = await guide()
        if (action === 'stale' || action === 'throw') send('session.updated', { session: patch })
        if (action === 'error') send('error', { error: { message: 'private' } })
        if (action === 'closed') peer.close()
        if (action === 'premature') send('response.audio.delta', { delta: 'AAA=' })
        if (action === 'timeout') send('session.updated', { session: { instructions: '未采用本轮指示' } })
        assert.deepEqual(await result, { redirect: true, transcript: '你好' })
        await closed
        assert.deepEqual(events, [commit, '你好'])
        assert.equal(checks, action === 'stale' || action === 'throw' ? 1 : 0)
      }
    },
  )
  for (const streaming of [false, true]) {
    const label = kind + ' ' + (streaming ? 'PCM' : 'WAV')
    test(label + ' · 转写分流仅接受一次最终输入，重复终稿不再生成', { timeout: 5000 }, async (t) => {
      const start = await provider(t, kind)
      const { events, send, result, closed } = await start(streaming, () => true)
      send('conversation.item.input_audio_transcription.delta', { delta: '中间转写' })
      send(final, { transcript: ' 你好 ' })
      send(final, { transcript: '你好' })
      const reply = await result
      assert.ok(!('redirect' in reply))
      assert.equal(reply.transcript, '你好')
      if (streaming) {
        assert.ok('stream' in reply)
        assert.equal(reply.lateTranscript, undefined)
        assert.deepEqual(await reply.stream.result, { status: 'completed', bytes: 2, text: '您好。' })
      } else {
        assert.ok('audio' in reply)
        assert.equal(reply.text, '您好。')
      }
      await closed
      assert.deepEqual(events, [commit, '你好', create])
    })
    test(label + ' · 转交工作区时只返回最终转写，不向供应商请求回复', { timeout: 5000 }, async (t) => {
      const start = await provider(t, kind)
      const { events, send, result, closed } = await start(streaming, () => false)
      send('input_audio_buffer.committed', { item_id: 'audio-user' })
      send(final, { item_id: 'audio-user', transcript: ' 查订单 ' })
      send(final, { item_id: 'audio-user', transcript: '查订单' })
      assert.deepEqual(await result, { redirect: true, transcript: '查订单' })
      await closed
      assert.deepEqual(events, [commit, '查订单'])
    })
  }
}

test('补充指示必须非空且不超过 1200 字符，等待确认时取消不会回退或生成', { timeout: 5000 }, async (t) => {
  const start = await provider(t, 'openai')
  for (const instructions of ['   ', '甲'.repeat(1201)]) {
    const { updates, send, result, closed, events } = await start(false, () => ({
      instructions,
      current: () => true,
    }))
    send(final, { transcript: '你好' })
    assert.deepEqual(await result, { redirect: true, transcript: '你好' })
    await closed
    assert.equal(updates.length, 1)
    assert.deepEqual(events, [commit, '你好'])
  }
  const { guide, controller, result, closed, events } = await start(true, () => ({
    instructions: '甲'.repeat(1200),
    current: () => true,
  }))
  await guide()
  controller.abort(Error('已中断'))
  await assert.rejects(result, { message: '已中断' })
  await closed
  assert.deepEqual(events, [commit, '你好'])
})

test('只用当前音频的终稿分流，转写串轮或上游中途断线时不调用工作区', { timeout: 5000 }, async (t) => {
  const start = await provider(t, 'openai')
  for (const action of ['wrong', 'missing', 'closed']) {
    const { send, peer, result, events, closed } = await start(true, () => false)
    send('input_audio_buffer.committed', { item_id: 'current' })
    if (action === 'closed') peer.close()
    else send(final, { item_id: action === 'wrong' ? 'stale' : undefined, transcript: '查订单' })
    await assert.rejects(result, { message: '实时语音服务未返回有效回复' })
    await closed
    assert.deepEqual(events, [commit])
  }
})

test(
  '等待分流时拒绝提前到达的模型内容、错误或缺失的最终转写，不触发回调或回复',
  { timeout: 5000 },
  async (t) => {
    const start = await provider(t, 'openai')
    for (const [event, data] of [
      ['response.output_audio.delta', { delta: 'AAA=' }],
      ['response.audio_transcript.done', { transcript: '模型输出' }],
      ['response.done', {}],
      [failed, {}],
      [final, { transcript: ' ' }],
      [final, { transcript: '甲'.repeat(12001) }],
      [final, {}],
      ['error', { error: { message: 'private' } }],
    ] as const) {
      const { events, send, result, closed } = await start(true, () => true)
      send(event, data)
      await assert.rejects(result, { message: '实时语音服务未返回有效回复' })
      await closed
      assert.deepEqual(events, [commit])
    }
  },
)

test(
  '取消等待、分流时取消或判断失败均关闭连接，没有生成任务时不发 response.cancel',
  { timeout: 5000 },
  async (t) => {
    const start = await provider(t, 'dashscope')
    for (const reason of ['waiting', 'during', 'throw']) {
      const { controller, events, result, closed, send } = await start(true, () => {
        if (reason === 'throw') throw Error('private')
        controller.abort(Error('已中断'))
        return true
      })
      if (reason === 'waiting') controller.abort(Error('已中断'))
      else send(final, { transcript: '你好' })
      await assert.rejects(result, { message: reason === 'throw' ? '实时语音服务未返回有效回复' : '已中断' })
      await closed
      assert.deepEqual(events, reason === 'waiting' ? [commit] : [commit, '你好'])
    }
  },
)

test('受控模式只在有效终稿之后、首次交付之前接管模型故障', { timeout: 5000 }, async (t) => {
  const start = await provider(t, 'openai')
  for (const reason of ['error', 'closed', 'failed', 'late'] as const) {
    const { send, guide, result, closed, events } = await start(
      true,
      () => ({ instructions: '请核实', current: () => true }),
      reason,
    )
    const patch = await guide()
    send('session.updated', { session: patch })
    const reply = await result
    if (reason === 'late') {
      assert.ok('stream' in reply)
      assert.equal((await reply.stream.result).status, 'failed')
    } else assert.deepEqual(reply, { redirect: true, transcript: '你好' })
    await closed
    assert.equal(events.filter((e) => e === create).length, 1)
  }
})
