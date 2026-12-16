// Send successive voice settings to a live Rust WebSocket. Measure from the
// HTTP write through Rust's acknowledgment in the same local Studio process.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { createApp } from '../server/app.ts'
import { mountVoice } from '../server/voice.ts'
import { defaultInterruption } from '../speech.ts'
const dir = mkdtempSync(join(tmpdir(), 'sc-settings-'))
delete process.env.SERVICECAT_ADMIN_PASSWORD
const service = await createApp({ dataDir: dir, detect: false, demos: false })
const server = createServer(service.app)
const stopVoice = mountVoice(server, service)
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
let cookie = ''
const post = async (path: string, data: object) => {
  const r = await fetch(base + '/api/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie },
    body: JSON.stringify(data),
  })
  assert.ok(r.ok, path + ' ' + r.status)
  if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie')!.split(';')[0]
  return r.json()
}
try {
  await post('auth/login', {
    name: 'admin',
    password: readFileSync(join(dir, 'admin-password'), 'utf8').trim(),
  })
  await post('models', {
    kind: 'asr',
    name: '测试门限',
    provider: 'openai',
    baseUrl: 'http://127.0.0.1:' + Number(process.env.SERVICECAT_VOICE_PORT || 4321) + '/v1',
    model: 'whisper-base',
  })
  const { id } = await post('sessions', { channel: 'voice', agentId: 'mia' })
  const ws = new WebSocket(base.replace('http:', 'ws:') + '/api/voice/' + id + '?rate=48000', {
    origin: base,
    headers: { cookie },
  })
  const [raw] = await once(ws, 'message', { signal: AbortSignal.timeout(5000) })
  assert.equal(JSON.parse(String(raw)).type, 'ready')
  const values: number[] = []
  for (let i = 0; i < 24; i++) {
    // Vary phase relative to the legacy timer, keeping the sequence identical.
    await delay(5 + ((i * 67) % 211))
    const threshold = 0.021 + i * 0.001
    const start = performance.now()
    await post('interruption', { ...defaultInterruption, threshold })
    while (true) {
      const event = service.store.state.events.findLast(
        (e) => e.type === 'audio.configured' && e.sessionId === id,
      )
      if (event?.data.threshold === threshold) break
      assert.ok(performance.now() - start < 2000, 'Rust configuration acknowledgment missing')
      await delay(2)
    }
    values.push(Number((performance.now() - start).toFixed(2)))
  }
  assert.equal(
    service.store.state.events.filter((e) => e.type === 'audio.configured').length,
    values.length + 1,
  )
  const sorted = values.toSorted((a, b) => a - b)
  console.log(
    JSON.stringify({
      verified: values.length,
      p50Ms: sorted[11],
      p95Ms: sorted[22],
      maxMs: sorted.at(-1),
      samplesMs: values,
    }),
  )
} finally {
  stopVoice()
  server.closeAllConnections()
  server.close()
  service.close()
  rmSync(dir, { recursive: true, force: true })
}
