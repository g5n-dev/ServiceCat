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

async function connect(t: TestContext, mode: 'early' | 'disabled' | 'legacy' = 'early') {
  const dataDir = mkdtempSync(join(tmpdir(), 'sc-cascade-'))
  const token = randomUUID()
  for (const [key, value] of Object.entries({
    SERVICECAT_SIM_DEVICES: JSON.stringify([
      { id: 'phone', token, tenant: 'default', agentId: 'mia', autoAnswer: true, engine: 'cascade' },
    ]),
    SERVICECAT_SIM_PHRASES: mode === 'disabled' ? undefined : '1',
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
      assert.equal(((await json(req)) as { stream: boolean }).stream, true)
      assert.ok(!chat, 'a turn must not retry generation after speech has started')
      chat = res
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(delta('您好，'))
      res.write(delta('欢迎致电'))
      res.write(delta('服务中心，'))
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
    mode !== 'early' &&
    waitForUpdate(() => state.sessions[0].messages.some((m) => m.streaming && m.text === phrase))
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
  if (mode === 'early') {
    assert.equal(chat.writableEnded, false)
    assert.deepEqual(spoken, [phrase])
    assert.equal(checkpoint.text, phrase)
    assert.equal(checkpoint.streaming, true)
    assert.equal(firstCheckpoint.pendingReply?.turnId, checkpoint.turnId)
  }
  const settled = () => waitForUpdate(() => !state.sessions[0].pendingReply)
  return {
    state,
    commits: service.store.commitListeners,
    chat,
    spoken,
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
