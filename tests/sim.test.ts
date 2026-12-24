import { test } from 'node:test'
import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WebSocket } from 'ws'
import { credential } from './httpFixture.ts'
import { createApp } from '../server/app.ts'
import { streamSpeech } from '../server/model-transport.ts'
import { mountVoice } from '../server/voice.ts'

async function start(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return 'http://127.0.0.1:' + address.port
}

test('SIM 终端 · 设备鉴权、通话控制、语音到业务双向传输及断线清理', { timeout: 30000 }, async (t) => {
  const token = randomUUID(),
    tokenA = randomUUID(),
    tokenOther = randomUUID()
  const number = '+15550100123'
  const dir = mkdtempSync(join(tmpdir(), 'sc-sim-'))
  const prev = process.env.SERVICECAT_SIM_DEVICES
  const password = credential(),
    oldPassword = process.env.SERVICECAT_ADMIN_PASSWORD
  process.env.SERVICECAT_ADMIN_PASSWORD = password
  process.env.SERVICECAT_SIM_DEVICES = JSON.stringify([
    { token, tenant: 'default', id: 'phone', agentId: 'mia', allowDial: [number] },
    { token: tokenOther, tenant: 'support', id: 'phone', agentId: 'mia' },
    {
      token: tokenA,
      tenant: 'default',
      id: 'phone-a',
      agentId: 'mia',
      autoAnswer: true,
      allowedEngines: ['cascade', 'parallel'],
    },
  ])
  const service = await createApp({ dataDir: dir, demos: false, detect: false })
  t.after(() => {
    if (prev === undefined) delete process.env.SERVICECAT_SIM_DEVICES
    else process.env.SERVICECAT_SIM_DEVICES = prev
  })
  if (oldPassword === undefined) delete process.env.SERVICECAT_ADMIN_PASSWORD
  else process.env.SERVICECAT_ADMIN_PASSWORD = oldPassword
  const server = createServer(service.app)
  const base = (await start(server)) + '/api'
  const stop = mountVoice(server, service)
  // Opaque transport bytes. No modem, provider or phone network used.
  const response = Buffer.alloc(17000)
  const speech: string[] = []
  let transcript = '查询订单 SC20260519 的物流'
  let abortTTS!: () => void, releaseTTS!: () => void
  const canceled = new Promise<void>((resolve) => {
    abortTTS = resolve
  })
  const release = new Promise<void>((resolve) => {
    releaseTTS = resolve
  })
  const engine = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    if (req.url === '/v1/audio/transcriptions') {
      assert.ok(body.includes('RIFF'))
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ text: transcript }))
    } else {
      assert.equal(req.url, '/v1/audio/speech')
      speech.push(JSON.parse(body.toString()).input)
      res.setHeader('content-type', 'audio/mpeg')
      if (speech.length === 1) {
        res.once('close', () => {
          if (!res.writableEnded) abortTTS()
        })
        res.write(response.subarray(0, 7))
        return
      }
      if (speech.at(-1) === '坐席回复') {
        res.write(response.subarray(0, 7))
        await release
        res.end(response.subarray(7))
      } else if (speech.at(-1) === 'oversize') {
        res.writeHead(200, { 'content-length': 8388609 })
        res.flushHeaders()
      } else res.end(Buffer.alloc(19))
    }
  })
  const baseUrl = (await start(engine)) + '/v1'
  t.after(() => {
    stop()
    server.closeAllConnections()
    server.close()
    engine.closeAllConnections()
    engine.close()
    service.close()
    rmSync(dir, { recursive: true, force: true })
  })
  let cookie = ''
  async function api(path: string, body?: object, status = 200, method = body ? 'POST' : 'GET') {
    const res = await fetch(base + path, {
      headers: { cookie, 'content-type': 'application/json' },
      method,
      body: JSON.stringify(body),
    })
    const json = await res.json()
    assert.equal(res.status, status, JSON.stringify(json))
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
    return json
  }
  await api('/sim', undefined, 401)
  await api('/client/auth/guest', {})
  await api('/client/sim', undefined, 403)
  const configure = { action: 'configure', engine: 'parallel', arbitrationMs: 120 }
  await api('/client/sim/phone-a', configure, 403)
  cookie = ''
  await api('/auth/login', { name: 'admin', password })
  await api('/sessions', { channel: 'sim', agentId: 'mia' }, 400)
  const fleet = await api('/sim')
  assert.equal(fleet.devices[0].status, 'offline')
  assert.ok(!JSON.stringify(fleet).includes(token) && !JSON.stringify(fleet).includes(number))
  await api('/sim/phone', configure, 403)
  await api('/sim/phone-a', { ...configure, arbitrationMs: 2001 }, 400)
  const offline = await api('/sim/phone-a', configure)
  assert.equal(offline.engine, 'parallel')
  assert.deepEqual(offline.allowedEngines, ['cascade', 'parallel'])
  assert.equal(offline.arbitrationMs, 120)
  assert.equal(offline.status, 'offline')
  assert.ok(!JSON.stringify(offline).includes(tokenA))
  const dial = { action: 'dial', number }
  await api('/sim/phone', dial, 409)
  function connect(key: string, path = '/sim/phone/stream', tenant = '') {
    const root = tenant ? base.replace('/api', '/t/' + tenant + '/api') : base
    return new WebSocket(root.replace('http:', 'ws:') + path, { headers: { Authorization: 'Bearer ' + key } })
  }
  await once(connect('bad'), 'error')
  await once(connect(token, '/sim/other/stream'), 'error')
  function reader(socket: WebSocket) {
    const messages = on(socket, 'message', { close: ['close'] })
    return async function read(binary = false) {
      const msg = await messages.next()
      assert.ok(!msg.done)
      assert.equal(msg.value[1], binary)
      return binary ? msg.value[0] : JSON.parse(String(msg.value[0]))
    }
  }
  await api('/tenants', { slug: 'support', name: '客服', password: credential() }, 201)
  await once(connect(token, undefined, 'support'), 'error')
  const other = connect(tokenOther, undefined, 'support')
  const readOther = reader(other)
  assert.equal((await readOther()).type, 'ready')
  const closed = once(other, 'close')
  await api('/tenants/support', { enabled: false }, 200, 'PATCH')
  await closed
  await once(connect(tokenOther, undefined, 'support'), 'error')
  const socket = connect(token)
  const read = reader(socket)
  socket.on('open', () => socket.send(JSON.stringify({ type: 'capabilities', pause: true })))
  assert.equal((await read()).type, 'ready')
  await once(connect(token), 'error')
  await api('/sim/phone', dial, 409)
  for (const kind of ['asr', 'tts'])
    await api(
      '/models',
      {
        name: kind,
        kind,
        provider: 'openai',
        baseUrl,
        model: kind,
        active: true,
      },
      201,
    )
  await api('/sim/phone', { action: 'dial', number: '+15550100111' }, 403)
  // A auto-answers an inbound ring. B is independently selected for outbound.
  await once(connect(token, '/sim/phone-a/stream'), 'error')
  const socketA = connect(tokenA, '/sim/phone-a/stream')
  const readA = reader(socketA)
  assert.equal((await readA()).type, 'ready')
  assert.equal((await api('/sim/phone-a', { ...configure, engine: 'cascade' })).engine, 'cascade')
  assert.equal(service.store.state.events.filter((e) => e.type === 'sim.configure').length, 2)
  socketA.send(JSON.stringify({ type: 'ring' }))
  const ring = await readA()
  assert.equal(ring.type, 'ringing')
  assert.deepEqual(await readA(), { type: 'answer', callId: ring.callId })
  socketA.send(JSON.stringify({ type: 'connected', callId: ring.callId }))
  assert.equal((await readA()).type, 'stream')
  await api('/sim/phone-a', configure, 409)
  const sessionA = (await api('/sim')).devices[1].sessionId
  const brief = { note: 'For outbound call only', intents: ['logistics.query', 'order.query'] }
  const { callId } = await api('/sim/phone', { ...dial, brief })
  assert.deepEqual(await read(), { type: 'dial', number, callId })
  await api('/sim/phone', dial, 409)
  await api('/sim/phone', { action: 'hangup', callId: randomUUID() }, 409)
  socket.send(JSON.stringify({ type: 'connected', callId }))
  assert.deepEqual(await read(), { type: 'stream', callId })
  const { sessionId } = (await api('/sim')).devices[0]
  await api('/sessions/' + sessionId + '/partial', { text: '网页测试' }, 400)
  await api('/sessions/' + sessionId + '/messages', { text: '网页测试' }, 400)
  const browser = new WebSocket(base.replace('http:', 'ws:') + '/voice/' + sessionId + '?rate=16000', {
    origin: new URL(base).origin,
    headers: { cookie },
  })
  await once(browser, 'error')
  function uplink() {
    for (let i = 0; i < 30; i++) socket.send(Buffer.alloc(640, i < 4 ? 17 : 0))
  }
  uplink()
  const play = await read()
  assert.equal(play.type, 'play')
  assert.equal(play.mime, 'audio/mpeg')
  assert.deepEqual(await read(true), response.subarray(0, 7))
  const session = service.store.getSession(sessionId)!
  assert.deepEqual(session.brief, brief)
  assert.equal(service.store.getSession(sessionA)!.brief, undefined)
  assert.ok(!JSON.stringify(service.store.state.events).includes(brief.note))
  assert.equal(session.channel, 'sim')
  assert.match(session.messages[0].text, /SC20260519/)
  assert.equal(speech[0], session.messages.at(-1)?.text)
  assert.ok(service.store.state.events.some((e) => e.type === 'sim.downlink'))
  assert.equal(typeof session.messages[0].caseInfo?.simDownlinkMs, 'number')
  // An unrelated call's manual interrupt must leave this clip alone.
  await api('/sessions/' + sessionA + '/interrupt', {})
  transcript = '嗯嗯'
  uplink()
  assert.equal((await read()).type, 'hold')
  assert.equal((await read()).type, 'resume')
  transcript = '重新查询物流'
  await api('/sessions/' + sessionId + '/takeover', {})
  assert.deepEqual(await read(), { type: 'stop', clipId: play.clipId, callId })
  await canceled
  await api('/sessions/' + sessionId + '/messages', { role: 'user', text: '网页测试' }, 400)
  // A new operator clip remains interruptible by ordinary caller speech.
  await api('/sessions/' + sessionId + '/messages', { text: '请说' })
  const prompt = await read()
  assert.equal(prompt.type, 'play')
  assert.equal((await read(true)).length, 19)
  assert.deepEqual(await read(), { type: 'playEnd', clipId: prompt.clipId, callId, bytes: 19 })
  uplink()
  assert.deepEqual(await read(), { type: 'hold', clipId: prompt.clipId, callId })
  assert.deepEqual(await read(), { type: 'stop', clipId: prompt.clipId, callId })
  await api('/sessions/' + sessionId + '/messages', { text: '坐席回复' })
  const second = await read()
  assert.equal(second.type, 'play')
  // The model cannot send the rest until the first binary frame reached this device.
  assert.deepEqual(await read(true), response.subarray(0, 7))
  releaseTTS()
  const parts: Buffer[] = []
  let total = 7
  while (total < response.length) {
    const chunk = await read(true)
    assert.ok(chunk.length <= 16384)
    parts.push(chunk)
    total += chunk.length
  }
  assert.deepEqual(Buffer.concat(parts), response.subarray(7))
  assert.deepEqual(await read(), { type: 'playEnd', clipId: second.clipId, callId, bytes: response.length })
  socket.send(JSON.stringify({ type: 'played', clipId: second.clipId, callId }))
  assert.deepEqual(speech.slice(1), ['请说', '坐席回复'])
  assert.notEqual(sessionA, sessionId)
  assert.equal(service.store.getSession(sessionA)?.messages.length, 0)
  assert.equal((await api('/sim')).devices[1].txBytes, 0)
  await api('/sessions/' + sessionA + '/takeover', {})
  await api('/sessions/' + sessionA + '/messages', { text: '仅送至 A' })
  const aClip = await readA()
  assert.equal(aClip.callId, ring.callId)
  assert.equal((await readA(true)).byteLength, 19)
  assert.deepEqual(await readA(), { type: 'playEnd', clipId: aClip.clipId, callId: ring.callId, bytes: 19 })
  assert.equal((await api('/sim')).devices[0].txBytes, response.length + 7 + 19)
  socketA.send(JSON.stringify({ type: 'ended', callId: ring.callId }))
  socketA.close()
  await once(socketA, 'close')
  await api('/sim/phone', { action: 'hangup', callId })
  assert.equal((await read()).type, 'hangup')
  assert.equal(session.status, 'ended')
  socket.send(JSON.stringify({ type: 'ended', callId }))
  socket.send(JSON.stringify({ type: 'ring' }))
  const incoming = await read()
  assert.equal(incoming.type, 'ringing')
  assert.notEqual(incoming.callId, callId)
  await api('/sim/phone', { action: 'answer', callId: incoming.callId })
  assert.equal((await read()).type, 'answer')
  socket.send(JSON.stringify({ type: 'connected', callId: incoming.callId }))
  assert.equal((await read()).type, 'stream')
  const incomingId = (await api('/sim')).devices[0].sessionId
  assert.equal(service.store.getSession(incomingId)!.brief, undefined)
  socket.terminate()
  await once(socket, 'close')
  for (let i = 0; i < 10; i++) if ((await api('/sim')).devices[0].status === 'offline') break
  assert.equal(service.store.getSession(incomingId)?.status, 'ended')
  assert.equal(service.store.listeners.size, 0)
  const offlineStatus = (await api('/sim')).devices[0]
  assert.equal(offlineStatus.disconnectReason, 'disconnect')
  assert.ok(offlineStatus.lastSeenAt <= offlineStatus.disconnectedAt)
  assert.equal(offlineStatus.lastSessionId, incomingId)
  const reconnected = connect(token)
  const next = reader(reconnected)
  assert.equal((await next()).type, 'ready')
  const recovered = (await api('/sim')).devices[0]
  assert.equal(recovered.status, 'idle')
  assert.equal(recovered.sessionId, undefined)
  assert.equal(recovered.callId, undefined)
  assert.equal(recovered.lastSessionId, incomingId)
  await api('/sim/phone', { action: 'hangup', callId: incoming.callId }, 409)
  reconnected.terminate()
  assert.ok(!JSON.stringify(service.store.state.events).includes(number))
  await assert.rejects(
    streamSpeech(service.gateway.resolve('tts'), 'oversize', AbortSignal.timeout(1500), () =>
      assert.fail('oversized body must not reach device'),
    ),
    /帧过长/,
  )
})
