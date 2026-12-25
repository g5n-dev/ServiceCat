// The simulated SIM device, network relay and TTS source own their own clock
// callbacks. Synchronous server work after ws.send must not stall reception.
import assert from 'node:assert/strict'
import { once, on } from 'node:events'
import { createServer } from 'node:http'
import { connect, createServer as tcp, type Server } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { parentPort, workerData } from 'node:worker_threads'
import { WebSocket } from 'ws'
import type { Case } from './bench-media-flow.ts'

const host = '127.0.0.1'
async function listen(server: Server) {
  server.listen(0, host)
  await once(server, 'listening')
  const a = server.address()
  assert(a && typeof a === 'object')
  return a.port
}

// Rate-limit downstream TCP including WebSocket control frames, leaving the
// client -> server path unthrottled. Never queue a whole clip in the proxy.
function relay(port: number, rate: number) {
  return tcp((down) => {
    const up = connect(port, host)
    const close = () => {
      up.destroy()
      down.destroy()
    }
    for (const sock of [up, down]) {
      sock.setNoDelay(true)
      sock.on('error', close).on('close', close)
    }
    down.pipe(up)
    async function forward() {
      let due = 0
      for await (const bytes of up) {
        for (let at = 0; at < bytes.length; at += 4096) {
          const part = bytes.subarray(at, at + 4096)
          due = Math.max(due, performance.now() - 2) + (part.length * 1000) / rate
          const wait = due - performance.now()
          if (wait > 0) await delay(wait)
          if (down.destroyed) return
          if (!down.write(part)) await once(down, 'drain')
        }
      }
    }
    void forward().catch(close)
  })
}

async function simulate({
  setup,
  flow,
  token,
  interruptMs,
}: {
  setup: Case
  flow: boolean
  token: string
  interruptMs: number
}) {
  assert(parentPort)
  const ackRate = setup.name === 'fast-consumer' ? 32 : 8
  let start = 0,
    trigger = 0,
    first = 0,
    received = 0,
    read = 0,
    peak = 0,
    atTrigger = 0
  let callId = '',
    clipId = ''
  let interrupt: NodeJS.Timeout | undefined
  let consumer: NodeJS.Timeout | undefined
  const input = Buffer.alloc(setup.bytes)
  const model = createServer((req, res) => {
    req.resume()
    if (req.url === '/v1/audio/transcriptions') {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ text: '查订单 SC20260519' }))
      return
    }
    assert.equal(req.url, '/v1/audio/speech')
    assert(!start)
    res.setHeader('Content-Type', 'application/octet-stream')
    start = performance.now()
    // A blocked decoder stops releasing credit. The test client still reads
    // the wire so that control packets can be processed, like the SIM bridge.
    if (setup.consumer)
      consumer = setInterval(() => {
        if (read === received || trigger) return
        read += Math.min(received - read, setup.consumer / ackRate)
        if (flow) send({ type: 'consumed', callId, clipId, bytes: read })
      }, 1000 / ackRate)
    interrupt = setTimeout(() => {
      atTrigger = received - read
      trigger = performance.now()
      // Already captured onset, as in tests/sim.test.ts. Measure the cloud
      // control path, deliberately bypassing the gateway-local cut-off.
      for (let i = 0; i < 4; i++) client.send(Buffer.alloc(640, 17))
    }, setup.interruptMs ?? interruptMs)
    if (!setup.source) return res.end(input)
    // Model a paced stream as a control. The other cases inject one burst.
    const block = setup.source / 32
    let offset = 0
    const timer = setInterval(() => {
      res.write(input.subarray(offset, offset + block))
      offset += block
      if (offset >= input.length) {
        clearInterval(timer)
        res.end()
      }
    }, 1000 / 32)
    res.on('close', () => clearInterval(timer))
  })
  const baseUrl = 'http://' + host + ':' + (await listen(model)) + '/v1'
  parentPort.postMessage(baseUrl)
  const [port] = await once(parentPort, 'message')
  const proxy = setup.rate ? relay(port, setup.rate) : undefined
  const address = proxy ? await listen(proxy) : port
  const client = new WebSocket('ws://' + host + ':' + address + '/api/sim/bench/stream', {
    headers: { Authorization: 'Bearer ' + token, ...(flow && { 'X-ServiceCat-Media': 'flow-v1' }) },
    maxPayload: 16384,
    perMessageDeflate: false,
  })
  function send(packet: object) {
    client.send(JSON.stringify(packet))
  }
  const timeout = AbortSignal.timeout(12000)
  try {
    let uploaded = 0
    function upload(limit: number) {
      while (uploaded < Math.min(30, limit)) client.send(Buffer.alloc(640, uploaded++ < 4 ? 17 : 0))
    }
    let window = 0,
      uploadWindow = 0
    for await (const [raw, binary] of on(client, 'message', { close: ['close'], signal: timeout })) {
      if (binary) {
        assert.ok(clipId && start)
        first ||= performance.now()
        assert((raw as Buffer).equals(input.subarray(received, received + raw.length)))
        received += raw.length
        peak = Math.max(peak, received - read)
        continue
      }
      const event = JSON.parse(String(raw))
      if (callId) assert.equal(event.callId, callId)
      switch (event.type) {
        case 'ready':
          send({ type: 'capabilities', pause: true })
          send({ type: 'ring' })
          break
        case 'ringing':
          callId = event.callId
          break
        case 'answer':
          send({ type: 'connected', callId })
          break
        case 'stream':
          assert.equal(!!event.flow, flow, 'unexpected negotiated protocol')
          window = event.flow?.windowBytes ?? 0
          uploadWindow = event.flow?.uploadFrames ?? 30
          upload(uploadWindow)
          break
        case 'captured':
          upload(event.frames + uploadWindow)
          break
        case 'play':
          clipId = event.clipId
          break
        case 'playEnd':
          assert.equal(received, setup.bytes)
          break
        case 'stop': {
          const stopped = performance.now()
          assert.ok(trigger && first && clipId)
          assert.equal(event.clipId, clipId)
          if (flow) assert(peak <= window && window > 0)
          return {
            trigger,
            clipId,
            firstMs: first - start,
            stopMs: stopped - trigger,
            interruptMs: trigger - start,
            peakBytes: peak,
            queuedAtInterrupt: atTrigger,
            lateBytes: received - read - atTrigger,
            discardBytes: received - read,
            consumed: read,
            window,
          }
        }
        default:
          assert.fail('unexpected ' + event.type)
      }
    }
    throw Error('connection closed before stop')
  } finally {
    clearInterval(consumer)
    clearTimeout(interrupt)
    client.terminate()
    proxy?.close()
    model.closeAllConnections()
    model.close()
  }
}

export type Reception = Awaited<ReturnType<typeof simulate>>
assert(parentPort)
parentPort.postMessage(await simulate(workerData))
