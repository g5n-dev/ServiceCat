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
import { mountVoice } from '../server/voice.ts'

async function start(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  return 'http://127.0.0.1:' + address.port
}

function reader(socket: WebSocket) {
  const messages = on(socket, 'message', { close: ['close'] })
  return async function read(binary = false) {
    const msg = await messages.next()
    assert.ok(!msg.done)
    assert.equal(msg.value[1], binary)
    return binary ? (msg.value[0] as Buffer) : JSON.parse(String(msg.value[0]))
  }
}

test(
  'SIM 终端 · 端侧 TTS 卸载、REST speak 直发与 /api/sim/:id/media 全双工直推拉流',
  { timeout: 30000 },
  async (t) => {
    const token = randomUUID()
    const number = '+8613800138000'
    const dir = mkdtempSync(join(tmpdir(), 'sc-sim-direct-'))
    const prevDevices = process.env.SERVICECAT_SIM_DEVICES
    const oldPassword = process.env.SERVICECAT_ADMIN_PASSWORD
    const password = credential()
    process.env.SERVICECAT_ADMIN_PASSWORD = password
    process.env.SERVICECAT_SIM_DEVICES = JSON.stringify([
      {
        token,
        tenant: 'default',
        id: 'beepbo-01',
        agentId: 'mia',
        allowDial: [number],
        preferDeviceTts: true,
        allowedEngines: ['cascade'],
      },
    ])

    const service = await createApp({ dataDir: dir, demos: false, detect: false })
    t.after(() => {
      if (prevDevices === undefined) delete process.env.SERVICECAT_SIM_DEVICES
      else process.env.SERVICECAT_SIM_DEVICES = prevDevices
      if (oldPassword === undefined) delete process.env.SERVICECAT_ADMIN_PASSWORD
      else process.env.SERVICECAT_ADMIN_PASSWORD = oldPassword
    })

    const server = createServer(service.app)
    const httpBase = await start(server)
    const base = httpBase + '/api'
    const wsBase = httpBase.replace('http:', 'ws:') + '/api'
    const stopVoice = mountVoice(server, service)

    const engine = createServer(async (req, res) => {
      for await (const _ of req) {
        // drain
      }
      if (req.url === '/v1/audio/transcriptions') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ text: '你好' }))
      } else {
        res.statusCode = 500
        res.end()
      }
    })
    const asrBaseUrl = (await start(engine)) + '/v1'

    t.after(() => {
      stopVoice()
      server.closeAllConnections()
      server.close()
      engine.closeAllConnections()
      engine.close()
      service.close()
      rmSync(dir, { recursive: true, force: true })
    })

    let cookie = ''
    async function api(path: string, body?: object, status = 200) {
      const res = await fetch(base + path, {
        headers: { cookie, 'content-type': 'application/json' },
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
      })
      const json = await res.json()
      assert.equal(res.status, status, JSON.stringify(json))
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie
      return json
    }

    await api('/auth/login', { name: 'admin', password })
    // Only configure ASR — no cloud TTS model! Device's capabilities.tts=true enables call readiness.
    await api(
      '/models',
      {
        name: 'asr',
        kind: 'asr',
        provider: 'openai',
        baseUrl: asrBaseUrl,
        model: 'whisper-1',
        active: true,
      },
      201,
    )

    // /media must reject before SIM device is connected to a call
    const premature = new WebSocket(wsBase + '/sim/beepbo-01/media', {
      headers: { Authorization: 'Bearer ' + token },
    })
    await once(premature, 'error')

    // Connect Android SIM terminal with flow-v1 + pcm24-v1 + capabilities(pause:true, tts:true)
    const simWs = new WebSocket(wsBase + '/sim/beepbo-01/stream', {
      headers: {
        Authorization: 'Bearer ' + token,
        'X-ServiceCat-Media': 'flow-v1',
        'X-ServiceCat-Audio': 'pcm24-v1',
      },
    })
    const readSim = reader(simWs)
    simWs.on('open', () => {
      simWs.send(JSON.stringify({ type: 'capabilities', pause: true, tts: true }))
    })
    assert.equal((await readSim()).type, 'ready')

    // Verify device is ready without cloud TTS thanks to capabilities.tts: true
    const fleet = await api('/sim')
    const devView = fleet.devices.find((d: { id: string }) => d.id === 'beepbo-01')
    assert.equal(devView.deviceTts, true)
    assert.equal(devView.preferDeviceTts, true)
    assert.equal(devView.ready, true)

    // Outbound dial -> connected -> stream(flow-v1)
    const dialed = await api('/sim/beepbo-01', { action: 'dial', number })
    const dialMsg = await readSim()
    assert.equal(dialMsg.type, 'dial')
    assert.equal(dialMsg.number, number)
    const callId: string = dialed.callId
    simWs.send(JSON.stringify({ type: 'connected', callId }))
    const streamMsg = await readSim()
    assert.equal(streamMsg.type, 'stream')
    assert.ok(streamMsg.flow)

    // 1) REST POST /api/sim/:id { action: 'speak' } -> emits { type: 'speak' } to Android phone!
    await api('/sim/beepbo-01', { action: 'speak', callId, text: '您好，这里是客服喵端侧直发播报' })
    const speakDownlink = await readSim()
    assert.equal(speakDownlink.type, 'speak')
    assert.equal(speakDownlink.callId, callId)
    assert.equal(speakDownlink.text, '您好，这里是客服喵端侧直发播报')
    simWs.send(JSON.stringify({ type: 'played', callId, clipId: speakDownlink.clipId }))

    // 2) Connect full-duplex /api/sim/beepbo-01/media client (pull + PCM24 push)
    // Bad token or query string must be rejected
    await once(
      new WebSocket(wsBase + '/sim/beepbo-01/media', { headers: { Authorization: 'Bearer wrong' } }),
      'error',
    )
    await once(
      new WebSocket(wsBase + '/sim/beepbo-01/media?x=1', { headers: { Authorization: 'Bearer ' + token } }),
      'error',
    )

    const mediaWs = new WebSocket(wsBase + '/sim/beepbo-01/media', {
      headers: { Authorization: 'Bearer ' + token },
    })
    const readMedia = reader(mediaWs)
    const mediaReady = await readMedia()
    assert.equal(mediaReady.type, 'ready')
    assert.equal(mediaReady.callId, callId)
    assert.equal(mediaReady.pcm24, true)

    // Duplicate /media connection while one is open must be rejected
    await once(
      new WebSocket(wsBase + '/sim/beepbo-01/media', { headers: { Authorization: 'Bearer ' + token } }),
      'error',
    )

    // Configure pull=true + push mime=audio/pcm;rate=24000, windowBytes=4096
    mediaWs.send(
      JSON.stringify({
        type: 'start',
        pull: true,
        pushRate: 24000,
        mime: 'audio/pcm;rate=24000',
        windowBytes: 4096,
      }),
    )
    const mediaCfg = await readMedia()
    assert.equal(mediaCfg.type, 'configured')
    assert.equal(mediaCfg.mime, 'audio/pcm;rate=24000')

    // Verify zero-copy uplink pull: send 640-byte 20 ms PCM frame from phone -> arrives on mediaWs!
    const uplinkFrame = Buffer.alloc(640, 0x12)
    simWs.send(uplinkFrame)
    const pulledFrame = await readMedia(true)
    assert.equal(pulledFrame.length, 640)
    assert.deepEqual(pulledFrame, uplinkFrame)

    // Verify credit-windowed downlink push: push 2 x 2048 B PCM24 chunks + eos!
    const pushChunk1 = Buffer.alloc(2048, 0x21)
    const pushChunk2 = Buffer.alloc(2048, 0x43)
    mediaWs.send(pushChunk1)
    mediaWs.send(pushChunk2)
    mediaWs.send(JSON.stringify({ type: 'eos' }))

    // Phone receives { type: 'play', mime: 'audio/pcm;rate=24000' } + first 2048B chunk (initialBytes=2048)
    const playStart = await readSim()
    assert.equal(playStart.type, 'play')
    assert.equal(playStart.mime, 'audio/pcm;rate=24000')
    const clip1Id: string = playStart.clipId

    const rx1 = await readSim(true)
    assert.equal(rx1.length, 2048)
    assert.deepEqual(rx1, pushChunk1)
    // Media client receives consumed: 2048
    const consumed1 = await readMedia()
    assert.equal(consumed1.type, 'consumed')
    assert.equal(consumed1.bytes, 2048)

    // Phone sends consumed ACK for first 2048 B -> releases credit for second 2048 B!
    simWs.send(JSON.stringify({ type: 'consumed', callId, clipId: clip1Id, bytes: 2048 }))
    const rx2 = await readSim(true)
    assert.equal(rx2.length, 2048)
    assert.deepEqual(rx2, pushChunk2)
    const consumed2 = await readMedia()
    assert.equal(consumed2.type, 'consumed')
    assert.equal(consumed2.bytes, 4096)

    const playEnd = await readSim()
    assert.equal(playEnd.type, 'playEnd')
    assert.equal(playEnd.clipId, clip1Id)
    assert.equal(playEnd.bytes, 4096)

    // Phone acknowledges final consumed + played -> mediaWs receives drained!
    simWs.send(JSON.stringify({ type: 'consumed', callId, clipId: clip1Id, bytes: 4096 }))
    simWs.send(JSON.stringify({ type: 'played', callId, clipId: clip1Id }))
    const drained = await readMedia()
    assert.equal(drained.type, 'drained')
    assert.equal(drained.bytes, 4096)
    assert.equal(drained.samples, 2048)

    // 3) Verify barge-in propagation during a second direct push stream!
    mediaWs.send(Buffer.alloc(2048, 0x55))
    const play2 = await readSim()
    assert.equal(play2.type, 'play')
    await readSim(true) // 2048B
    await readMedia() // consumed 2048
    // Phone triggers local barge-in!
    simWs.send(JSON.stringify({ type: 'barge', callId, clipId: play2.clipId, stopMs: 4 }))
    const stopOnSim = await readSim()
    assert.equal(stopOnSim.type, 'stop')
    assert.equal(stopOnSim.clipId, play2.clipId)
    const bargeOnMedia = await readMedia()
    assert.equal(bargeOnMedia.type, 'barge')
    assert.equal(bargeOnMedia.stopMs, 4)

    // 4) Ending the call automatically closes the attached /media socket cleanly
    const mediaClosed = once(mediaWs, 'close')
    simWs.send(JSON.stringify({ type: 'ended', callId }))
    await mediaClosed
    simWs.close()
  },
)
