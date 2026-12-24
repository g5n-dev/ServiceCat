import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { json } from 'node:stream/consumers'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import type { Session } from '../shared.ts'

const phrase = '您好，欢迎致电服务中心，'
const middle = '现在我来为您介绍，'
const tail = ' 请稍等。'
const failedReasons = ['length', 'content_filter', 'tool_calls'] as const
const compact = (text: string) => text.replace(/\s+/gu, '')
const delta = (content: string) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return '127.0.0.1:' + address.port
}

async function connect(
  t: TestContext,
  mode: 'race' | 'early' | 'fixed' | 'disabled' | 'legacy' = 'early',
  opening = ['您好，', '欢迎致电', '服务中心，'],
  computeWindows?: number[],
) {
  const prefix = opening.join('')
  const incremental = mode === 'race' || mode === 'early' || mode === 'fixed'
  const dataDir = mkdtempSync(join(tmpdir(), 'sc-cascade-'))
  const token = randomUUID()
  for (const [key, value] of Object.entries({
    SERVICECAT_SIM_DEVICES: JSON.stringify([
      {
        id: 'phone',
        token,
        tenant: 'default',
        agentId: 'mia',
        autoAnswer: true,
        engine: 'cascade',
        computeWindows,
      },
    ]),
    SERVICECAT_SIM_PHRASES: mode === 'disabled' ? undefined : '1',
    SERVICECAT_SIM_PROGRESSIVE: mode === 'fixed' ? '0' : undefined,
  })) {
    const previous = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const service = await createApp({ dataDir, detect: false, demos: false })
  const { state } = service.store
  const db = new DatabaseSync(join(dataDir, 'studio.sqlite'), { readOnly: true })
  const row = db.prepare('SELECT body FROM sessions WHERE id=?')
  const saved = (): Session => JSON.parse(String(row.get(state.sessions[0].id)!.body))

  const spoken: string[] = []
  const checkpoints: Session[] = []
  const candidates: string[] = []
  let primaryStarted!: () => void
  const started = new Promise<void>((resolve) => {
    primaryStarted = resolve
  })
  let primaryClosed!: () => void
  const closed = new Promise<void>((resolve) => {
    primaryClosed = resolve
  })
  let chat: ServerResponse | undefined
  function finish(reason: 'stop' | (typeof failedReasons)[number]) {
    assert.ok(chat && !chat.writableEnded)
    chat.write(delta(tail))
    chat.end('data: ' + JSON.stringify({ choices: [{ finish_reason: reason }] }) + '\n\ndata: [DONE]\n\n')
  }
  const model = createServer(async (req, res) => {
    if (req.url === '/v1/audio/transcriptions') {
      req.resume()
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ text: '我想咨询你们的服务' }))
    }
    if (req.url === '/v1/chat/completions') {
      const body = (await json(req)) as { stream: boolean; model: string }
      assert.equal(body.stream, true)
      if (mode === 'race') {
        candidates.push(body.model)
        if (body.model === 'chat') {
          res.on('close', primaryClosed)
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(delta('尚'))
          primaryStarted()
          return
        }
        await started
      }
      assert.ok(!chat, 'a turn must not retry generation after speech has started')
      chat = res
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const text of opening) res.write(delta(text))
      // Early mode cannot receive the tail until the device confirms actual downlink bytes.
      return
    }
    assert.equal(req.url, '/v1/audio/speech')
    checkpoints.push(saved())
    spoken.push(((await json(req)) as { input: string }).input)
    res.writeHead(200, { 'content-type': 'audio/mpeg' })
    // Opaque bytes identify the request that produced each device clip.
    res.end(Buffer.alloc(16, spoken.length))
  })
  const baseUrl = 'http://' + (await listen(model)) + '/v1'
  state.interruption.mode = 'immediate'
  for (const kind of ['asr', 'chat', 'tts'] as const)
    state.models.push({
      kind,
      name: kind,
      id: kind,
      model: kind,
      active: true,
      baseUrl,
      hasKey: false,
      stream: kind === 'chat',
      timeoutMs: 8000,
      provider: 'openai',
      maxTokens: 128,
    })
  if (mode === 'race') {
    state.models.push({
      ...state.models.find((m) => m.kind === 'chat')!,
      id: 'fast',
      model: 'fast',
      active: false,
    })
    state.agents[0].modelId = 'chat'
    state.agents[0].modelRoute = { alternatives: ['fast'], preferMs: 0 }
  }
  state.agents[0].flowId = 'model-only'
  state.flows.push({
    id: 'model-only',
    enabled: true,
    name: '纯模型',
    nodes: [
      { id: 'start', label: '请求', x: 0, y: 0, type: 'trigger', value: '*' },
      { id: 'talk', label: '答复', x: 100, y: 0, type: 'model', value: '请回答问题' },
    ],
    edges: [{ id: 'edge', source: 'start', target: 'talk' }],
  })
  const app = createServer(service.app)
  const host = await listen(app)
  const stop = mountVoice(app, service)
  const flow = mode !== 'legacy'
  const socket = new WebSocket('ws://' + host + '/api/sim/phone/stream', {
    headers: { authorization: 'Bearer ' + token, ...(flow && { 'X-ServiceCat-Media': 'flow-v1' }) },
  })
  t.after(() => {
    socket.terminate()
    stop()
    for (const server of [model, app]) {
      server.closeAllConnections()
      server.close()
    }
    db.close()
    service.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  let callId = ''
  const signal = AbortSignal.timeout(7000)
  const messages = on(socket, 'message', { close: ['close'], signal })
  // Observe the same post-commit notifications as the playback cursor.
  function waitForUpdate(ready: () => boolean) {
    return new Promise<void>((resolve, reject) => {
      function unwatch() {
        service.store.listeners.delete(watch)
        signal.removeEventListener('abort', expire)
      }
      function expire() {
        unwatch()
        reject(signal.reason)
      }
      function watch() {
        if (!ready()) return
        unwatch()
        resolve()
      }
      signal.throwIfAborted()
      service.store.listeners.add(watch)
      signal.addEventListener('abort', expire, { once: true })
    })
  }
  async function read(type: string) {
    const next = await messages.next()
    assert.ok(!next.done)
    const [bytes, binary] = next.value
    assert.equal(binary, type === 'binary')
    if (binary) return bytes
    const frame = JSON.parse(String(bytes))
    assert.equal(frame.type, type)
    if (callId) assert.equal(frame.callId, callId)
    return frame
  }
  const report = (type: string, fields: object = {}) =>
    socket.send(JSON.stringify({ type, ...(callId && { callId }), ...fields }))
  await read('ready')
  report('ring')
  callId = (await read('ringing')).callId
  await read('answer')
  report('connected')
  assert.equal(!!(await read('stream')).flow, flow)
  let frames = 0
  async function upload(loud = false) {
    for (let n = 0; n < 4; n++) socket.send(Buffer.alloc(640, loud ? 17 : 0))
    frames += 4
    if (flow) assert.equal((await read('captured')).frames, frames)
  }
  const preview =
    !incremental &&
    waitForUpdate(() => state.sessions[0].messages.some((m) => m.streaming && m.text === prefix))
  await upload(true)
  for (let i = 0; i < 6; i++) await upload()

  async function clip(index: number) {
    const { clipId } = await read('play')
    assert.deepEqual(await read('binary'), Buffer.alloc(16, index))
    const end = await read('playEnd')
    assert.equal(end.clipId, clipId)
    assert.equal(end.bytes, 16)
    if (flow) report('consumed', { clipId, bytes: end.bytes })
    return clipId as string
  }
  if (preview) {
    await preview
    assert.deepEqual(spoken, [])
    finish('stop')
  }
  const first = await clip(1)
  const [firstCheckpoint] = checkpoints
  assert.ok(firstCheckpoint)
  assert.ok(chat)
  const checkpoint = firstCheckpoint.messages.find((m) => m.role === 'assistant')!
  if (incremental) {
    assert.equal(chat.writableEnded, false)
    assert.deepEqual(spoken, [prefix])
    assert.equal(checkpoint.text, prefix)
    assert.equal(checkpoint.streaming, true)
    assert.equal(firstCheckpoint.pendingReply?.turnId, checkpoint.turnId)
  }
  const settled = () => waitForUpdate(() => !state.sessions[0].pendingReply)
  return {
    state,
    commits: service.store.commitListeners,
    chat,
    spoken,
    candidates,
    closed,
    first,
    checkpoint,
    checkpoints,
    report,
    read,
    clip,
    upload,
    saved,
    finish,
    settled,
    waitForUpdate,
  }
}

test('SIM 级联 · 首短语先落库再下行，模型结束后仅播放余文', async (t) => {
  const call = await connect(t)
  call.report('played', { clipId: call.first })
  const done = call.settled()
  call.finish('stop')
  await done
  const next = await call.clip(2)
  assert.notEqual(call.first, next)
  call.report('played', { clipId: next })
  await call.upload()
  const { messages } = call.saved()
  const stats = messages[0].caseInfo!
  assert.equal(stats.voiceRouting?.engine, 'cascade')
  assert.equal(stats.voicePhrase?.characters, phrase.length)
  assert.equal(stats.model?.failed, false)
  assert.ok(typeof stats.firstToken === 'number' && typeof stats.simDownlinkMs === 'number')
  const answers = messages.filter((m) => m.role === 'assistant')
  assert.equal(answers.length, 1)
  assert.equal(answers[0].id, call.checkpoint.id)
  assert.equal(answers[0].streaming, false)
  assert.equal(answers[0].text, phrase + tail)
  assert.equal(compact(call.spoken.join('')), compact(answers[0].text))
  assert.equal(call.state.events.filter((e) => e.type === 'sim.downlink').length, 1)
  assert.equal(call.state.events.filter((e) => e.type === 'response.generated').length, 1)
})

test('SIM 级联 · 两段均在模型结束前下行，逐段落库并只合成未交付的余文', async (t) => {
  const call = await connect(t)
  call.report('played', { clipId: call.first })
  await call.upload()
  call.chat.write(delta(middle))
  const second = await call.clip(2)
  assert.equal(call.chat.writableEnded, false)
  assert.deepEqual(call.spoken, [phrase, middle])
  const draft = call.checkpoints[1].messages.find((m) => m.id === call.checkpoint.id)
  assert.equal(draft?.streaming, true)
  assert.equal(draft.text, phrase + middle)
  call.report('played', { clipId: second })
  await call.upload()
  call.finish('stop')
  const last = await call.clip(3)
  call.report('played', { clipId: last })
  await call.upload()
  assert.equal(new Set([call.first, second, last]).size, 3)
  const { messages } = call.saved()
  assert.equal(messages[0].caseInfo?.voicePhrase?.count, 2)
  assert.equal(messages[0].caseInfo?.voicePhrase?.characters, phrase.length + middle.length)
  assert.equal(messages.length, 2)
  assert.equal(messages[1].id, call.checkpoint.id)
  assert.equal(messages[1].text, phrase + middle + tail)
  assert.equal(compact(call.spoken.join('')), compact(messages[1].text))
  assert.equal(call.state.events.filter((e) => e.type === 'sim.downlink').length, 1)
  assert.equal(call.state.events.filter((e) => e.type === 'response.generated').length, 1)
})

test('SIM 级联 · 首短语播放中打断会取消上游，迟到的播放回执不会恢复生成', async (t) => {
  const call = await connect(t)
  const cancelled = once(call.chat, 'close', { signal: AbortSignal.timeout(3000) })
  const done = call.settled()
  call.report('barge', { clipId: call.first, stopMs: 3 })
  assert.equal((await call.read('stop')).clipId, call.first)
  await cancelled
  await done
  call.report('played', { clipId: call.first })
  await call.upload()
  const session = call.saved()
  assert.equal(session.messages[0].caseInfo?.interrupted, true)
  assert.equal(session.pendingReply, undefined)
  assert.deepEqual(call.spoken, [phrase])
  assert.ok(!call.state.events.some((e) => e.type === 'response.generated'))
})

test('SIM 级联 · 终稿已提交但首段仍在播放，打断会丢弃排队中的余文', async (t) => {
  const call = await connect(t)
  const done = call.settled()
  call.finish('stop')
  await done
  // consumed only returns credit. Without played the next clip must remain queued.
  await call.upload()
  assert.deepEqual(call.spoken, [phrase])
  call.report('barge', { clipId: call.first, stopMs: 2 })
  assert.equal((await call.read('stop')).clipId, call.first)
  call.report('played', { clipId: call.first })
  await call.upload()
  assert.deepEqual(call.spoken, [phrase])
  assert.equal(call.saved().messages.at(-1)?.text, phrase + tail)
  assert.equal(call.state.events.filter((e) => e.type === 'sim.interrupted').length, 1)
})

for (const race of [false, true])
  test(
    'SIM 级联 · ' +
      (race ? '过滤提交时收到首段 played' : '首段未播完收到过滤') +
      '，停止当前音频并撤销排队短语',
    async (t) => {
      const call = await connect(t)
      const queued = call.waitForUpdate(
        () => call.state.events.filter((e) => e.type === 'voice.phrase_ready').length === 2,
      )
      call.chat.write(delta(middle))
      await queued
      assert.equal(call.saved().messages.at(-1)?.text, phrase + middle)
      assert.deepEqual(call.spoken, [phrase])
      const done = call.settled()
      // Race the batched store notification by acknowledging the old clip as soon
      // as the refusal commits. This must not start synthesis of a queued phrase.
      let raced = false
      if (race)
        call.commits.add((events) => {
          if (!events.some((e) => e.type === 'model.failed')) return
          raced = true
          call.report('played', { clipId: call.first })
        })
      call.finish('content_filter')
      assert.equal((await call.read('stop')).clipId, call.first)
      await done
      assert.equal(raced, race)
      call.report('played', { clipId: call.first })
      await call.upload()
      assert.deepEqual(call.spoken, [phrase])
      assert.equal(call.saved().messages[0].caseInfo?.interrupted, true)
      assert.equal(call.state.events.filter((e) => e.type === 'sim.interrupted').length, 1)
      assert.ok(!call.state.events.some((e) => e.type === 'response.generated'))
    },
  )

for (const reason of failedReasons)
  test('SIM 级联 · 首短语已播后收到 ' + reason + '，保留已交付记录且不播余文或替代答案', async (t) => {
    const call = await connect(t)
    call.report('played', { clipId: call.first })
    await call.upload()
    const done = call.settled()
    call.finish(reason)
    await done
    await call.upload()
    const { messages } = call.saved()
    const answers = messages.filter((m) => m.role === 'assistant')
    assert.equal(answers.length, 1)
    assert.equal(answers[0].id, call.checkpoint.id)
    assert.equal(answers[0].streaming, false)
    assert.equal(answers[0].text, phrase)
    assert.equal(messages[0].caseInfo?.interrupted, true)
    assert.equal(messages[0].caseInfo?.model?.failed, true)
    assert.deepEqual(call.spoken, [phrase])
    assert.ok(!call.state.events.some((e) => e.type === 'model.completed' || e.type === 'response.generated'))
  })

for (const mode of ['disabled', 'legacy'] as const)
  test('SIM 级联 · ' + mode + ' 保持整轮提交后一次合成', async (t) => {
    const call = await connect(t, mode)
    assert.deepEqual(call.spoken, [phrase + tail])
    assert.equal(call.checkpoint.streaming, false)
    call.report('played', { clipId: call.first })
  })

const short = '您好啊，'

test('SIM 级联 · 每次只给出一组短停顿，计算窗口逐步扩展后只补读未交付的结尾', async (t) => {
  // The first request must reach the gateway while the provider is blocked
  // after four characters, before it can supply another word or final event.
  const call = await connect(t, 'early', ['您', '好啊', '，'])
  const stages = [
    short,
    '请放心，我在听，',
    '先打开，主界面，往下滑，找服务，',
    '点进去，选帮助，找客服，选在线，点开始，说需求，等片刻，就好了，',
    '也可以，去首页，选我的，找订单，点详情，看记录，查物流，看状态，有疑问，随时说，我帮您，接着查，',
  ]
  assert.deepEqual(
    stages.map((s) => s.length),
    [4, 8, 16, 32, 48],
  )
  let current = call.first
  for (let i = 1; i < stages.length; i++) {
    // No played ACK yet. Generate the next batch as independent four-character
    // deltas. Thus underflow cannot mask an erroneously fixed-size window.
    const ready = call.waitForUpdate(
      () => call.state.events.filter((e) => e.type === 'voice.phrase_ready').length >= i + 1,
    )
    for (let j = 0; j < stages[i].length; j += 4) call.chat.write(delta(stages[i].slice(j, j + 4)))
    await ready
    const prefix = stages.slice(0, i + 1).join('')
    assert.equal(call.saved().messages.at(-1)?.text, prefix)
    assert.deepEqual(call.spoken, stages.slice(0, i))
    call.report('played', { clipId: current })
    current = await call.clip(i + 1)
    assert.equal(call.chat.writableEnded, false)
    assert.deepEqual(call.spoken, stages.slice(0, i + 1))
    const draft = call.checkpoints[i].messages.find((m) => m.id === call.checkpoint.id)
    assert.equal(draft?.text, prefix)
    assert.equal(draft.streaming, true)
  }
  call.report('played', { clipId: current })
  const done = call.settled()
  call.finish('stop')
  await done
  const last = await call.clip(stages.length + 1)
  call.report('played', { clipId: last })
  await call.upload()
  assert.deepEqual(call.spoken, [...stages, tail.trim()])
  const { messages } = call.saved()
  assert.equal(messages[1].id, call.checkpoint.id)
  assert.equal(messages[1].text, stages.join('') + tail)
  const metrics = messages[0].caseInfo?.voicePhrase
  assert.ok(metrics)
  assert.equal(metrics.count, stages.length)
  assert.equal(metrics.characters, stages.join('').length)
  assert.deepEqual(
    metrics.windows,
    stages.map(({ length }) => ({ target: length, characters: length, reason: 'target' })),
  )
  assert.equal(call.state.events.filter((e) => e.type === 'sim.downlink').length, 1)
  assert.equal(call.state.events.filter((e) => e.type === 'response.generated').length, 1)
})

test('SIM 级联 · 关闭渐进计算后仍可增量合成，起始四字停顿与下一段合并', async (t) => {
  const call = await connect(t, 'fixed', [short, '请放心，'])
  call.report('played', { clipId: call.first })
  call.finish('stop')
  const last = await call.clip(2)
  call.report('played', { clipId: last })
  await call.upload()
  assert.deepEqual(call.spoken, [short + '请放心，', tail.trim()])
})

test('SIM 级联 · 中断同时丢弃已排队窗口和不足下一窗口的短停顿，旧 played 不触发合成', async (t) => {
  const call = await connect(t, 'early', [short])
  const queued = call.waitForUpdate(
    () => call.state.events.filter((e) => e.type === 'voice.phrase_ready').length >= 2,
  )
  const second = '请放心，我在听，'
  call.chat.write(delta(second + '别着急，'))
  await queued
  assert.equal(call.saved().messages.at(-1)?.text, short + second)
  const done = call.settled()
  call.report('barge', { clipId: call.first, stopMs: 3 })
  assert.equal((await call.read('stop')).clipId, call.first)
  await done
  call.report('played', { clipId: call.first })
  await delay(180) // Wait past the drain deadline to catch a late wake-up after cancellation.
  await call.upload()
  assert.deepEqual(call.spoken, [short])
  const { messages } = call.saved()
  assert.equal(messages[0].caseInfo?.interrupted, true)
  assert.equal(messages[1].text, short + second)
  assert.equal(messages[1].streaming, false)
  assert.ok(!call.state.events.some((e) => e.type === 'response.generated'))
})

for (const pending of [false, true])
  test(
    'SIM 级联 · ' +
      (pending ? '首段未播完时不提前释放，收到 played 后' : '终端已播空，') +
      '模型停顿时可合成不足目标的完整短语',
    async (t) => {
      const call = await connect(t, 'early', [short])
      const played = () => call.report('played', { clipId: call.first })
      if (!pending) {
        played()
        await call.upload()
      }
      const complete = '请放心，'
      call.chat.write(delta(complete + '我'))
      if (pending) {
        // consumed has returned all credit, but without played the next short
        // fragment must not become a committed prefix even after the deadline.
        await delay(200)
        assert.equal(call.saved().messages.at(-1)?.text, short)
        assert.equal(call.state.events.filter((e) => e.type === 'voice.phrase_ready').length, 1)
        played()
      }
      // No further model output is allowed until this clip reaches the device.
      const second = await call.clip(2)
      assert.equal(call.chat.writableEnded, false)
      assert.deepEqual(call.spoken, [short, complete])
      assert.equal(call.saved().messages.at(-1)?.text, short + complete)
      call.report('played', { clipId: second })
      const done = call.settled()
      call.chat.write(delta('可以帮忙'))
      call.finish('stop')
      await done
      const last = await call.clip(3)
      call.report('played', { clipId: last })
      await call.upload()
      const { messages } = call.saved()
      assert.equal(messages[1].text, short + complete + '我可以帮忙' + tail)
      assert.equal(compact(call.spoken.join('')), compact(messages[1].text))
      assert.deepEqual(messages[0].caseInfo?.voicePhrase?.windows, [
        { target: 4, characters: 4, reason: 'target' },
        { target: 8, characters: 4, reason: 'drain' },
      ])
    },
  )

test('SIM 级联 · 两路真实 SSE 争用时首个安全前缀立即合成，落选连接随即关闭', { timeout: 9000 }, async (t) => {
  const call = await connect(t, 'race', ['请稍', '等。'])
  assert.deepEqual(call.candidates.sort(), ['chat', 'fast'])
  await call.closed
  assert.equal(call.checkpoint.model, 'fast')
  const decision = call.checkpoints[0].messages[0].caseInfo?.modelDecision
  assert.deepEqual(
    decision?.candidates.map((c) => c.status),
    ['cancelled', 'selected'],
  )
  assert.deepEqual(call.spoken, ['请稍等。'])
  call.report('played', { clipId: call.first })
  const done = call.settled()
  call.finish('stop')
  await done
  const next = await call.clip(2)
  call.report('played', { clipId: next })
  await call.upload()
  assert.equal(compact(call.spoken.join('')), compact('请稍等。' + tail))
  assert.equal(call.saved().messages[0].caseInfo?.model?.id, 'fast')
  assert.equal(call.state.events.filter((e) => e.type === 'model.completed').length, 1)
})

test('级联 · 设备自定义首个计算窗口，两句合并并按配置限制提前段数', async (t) => {
  const call = await connect(t, 'early', ['请稍等。', '现在继续。'], [9])
  call.report('played', { clipId: call.first })
  call.chat.write(delta('这一段要留到最后。'))
  await delay(160)
  assert.deepEqual(call.spoken, ['请稍等。现在继续。'])
  const done = call.settled()
  call.finish('stop')
  await done
  await call.clip(2)
  assert.deepEqual(call.saved().messages[0].caseInfo?.voicePhrase?.windows, [
    { target: 9, characters: 9, reason: 'target' },
  ])
  assert.equal(compact(call.spoken.join('')), compact('请稍等。现在继续。这一段要留到最后。' + tail))
})
