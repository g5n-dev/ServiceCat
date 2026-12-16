// Run with node --import tsx scripts/bench-events.ts. Report UTF-8 JSON bytes
// on the SSE connection only, excluding HTTP framing and attachment downloads.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { benchmark, count, unique, verifyOrder } from './bench-local.ts'
import type { Session, State, Task } from '../shared.ts'

assert.ok(process.argv.length <= 3, 'Usage: bench-events [sessions]')
const sessionCount = count(process.argv[2], 60, 'sessions')
const attachmentBytes = 48 * 1024
const query = '查订单 SC20260519'
const followUp = '查订单 SC20260518'
const prefix = 'data:text/plain;base64,'

function attachment(id: string) {
  return Buffer.from((id + '\n').padEnd(attachmentBytes, 'x'))
}

// A single snapshot can span many TCP chunks, including split UTF-8 characters.
function events(response: Response) {
  assert.match(response.headers.get('content-type') || '', /^text\/event-stream/)
  const reader = response.body!.pipeThrough(new TextDecoderStream('utf-8', { fatal: true })).getReader()
  let pending = ''
  return async () => {
    for (;;) {
      let boundary = pending.indexOf('\n\n')
      while (boundary < 0) {
        const { done, value } = await reader.read()
        if (done) {
          assert.equal(pending, '', 'Truncated SSE frame')
          return null
        }
        const start = Math.max(0, pending.length - 1)
        pending += value
        boundary = pending.indexOf('\n\n', start)
      }
      const lines = pending.slice(0, boundary).split('\n')
      pending = pending.slice(boundary + 2)
      const json = lines
        .filter((line) => line.startsWith('data: '))
        .map((line) => line.slice(6))
        .join('\n')
      if (lines.every((line) => line.startsWith(':'))) continue
      assert.ok(json, 'SSE frame without data')
      const event = lines.find((line) => line.startsWith('event: '))?.slice(7)
      if (event === 'heartbeat') continue
      assert.equal(lines.filter((line) => line.startsWith('event:')).length, 1)
      return { event, jsonBytes: Buffer.byteLength(json), data: JSON.parse(json) as Partial<State> }
    }
  }
}

const output = await benchmark(async ({ get, post, origin, state, revoke }) => {
  const ids: string[] = []
  for (let i = 0; i < sessionCount; i++) {
    const { id, agentId } = await post<Session>('/sessions', { agentId: 'mia' })
    assert.ok(id && agentId === 'mia')
    ids.push(id)
    assert.deepEqual(
      await post('/sessions/' + id + '/messages', {
        text: query,
        attachments: [
          { name: id + '.txt', mime: 'text/plain', url: prefix + attachment(id).toString('base64') },
        ],
      }),
      { ok: true },
    )
  }
  assert.equal(new Set(ids).size, sessionCount)
  const stream = await get('/api/events')
  const next = events(stream)
  const sessions = new Map<string, Session>()
  const urls = new Map<string, string>()
  const target = ids[0]
  const tasks = new Map<string, Task>()
  const seen = new Set<string>()
  let settings: State['interruption'] | undefined
  async function receive(stage: 'initial' | 'message' | 'config') {
    const frame = await next()
    assert.ok(frame, 'Stream ended before ' + stage)
    const { event, jsonBytes, data } = frame
    assert.equal(event, stage === 'initial' ? 'snapshot' : 'patch')
    const changed = new Set(stage === 'initial' ? ids : stage === 'message' ? [target] : [])
    assert.ok(data.sessions && data.tasks && data.events)
    assert.deepEqual(new Set(unique(data.sessions, 'stream session').keys()), changed)
    assert.equal(data.tasks.length, changed.size)
    for (const task of data.tasks) {
      assert.ok(task.id && !tasks.has(task.id) && changed.has(task.sessionId), 'Unexpected task in ' + stage)
      tasks.set(task.id, task)
    }
    const expected = state.events.filter((e) => !seen.has(e.id))
    assert.ok(expected.length)
    assert.deepEqual(data.events, JSON.parse(JSON.stringify(expected)))
    for (const e of data.events) {
      assert.ok(!seen.has(e.id))
      seen.add(e.id)
      if (stage === 'config') assert.equal(e.type, 'config.interruption.saved')
      if (stage === 'message') assert.equal(e.sessionId, target)
    }
    if (stage === 'config') assert.equal(data.events.length, 1)
    for (const s of data.sessions) sessions.set(s.id, s)
    const byIntent = new Map([...tasks.values()].map((task) => [task.intentId, task]))
    assert.equal(byIntent.size, stage === 'initial' ? sessionCount : sessionCount + 1)
    if (data.interruption) settings = data.interruption
    assert.equal(sessions.size, sessionCount)
    for (const id of ids) {
      const session = sessions.get(id)!
      const { messages, intents } = session
      const updated = stage !== 'initial' && id === target
      assert.equal(messages.length, updated ? 4 : 2)
      assert.equal(messages[0].text, query)
      assert.equal(intents.length, updated ? 2 : 1)
      verifyOrder(session, 0, byIntent.get(intents[0].id)!, 'SC20260519')
      if (updated) {
        assert.equal(messages[2].text, followUp)
        verifyOrder(session, 1, byIntent.get(intents[1].id)!, 'SC20260518', 1)
      }
      assert.equal(messages[0].attachments?.length, 1)
      assert.ok(messages.slice(1).every((m) => !m.attachments?.length))
      const file = messages[0].attachments?.[0]
      assert.ok(file && file.name === id + '.txt' && file.mime === 'text/plain')
      if (stage !== 'initial') {
        assert.ok(file.url === urls.get(id), 'Changed attachment reference for ' + id)
        continue
      }
      urls.set(id, file.url)
      if (file.url.startsWith(prefix)) {
        assert.ok(attachment(id).equals(Buffer.from(file.url.slice(prefix.length), 'base64')))
      } else {
        const url = new URL(file.url, origin)
        assert.equal(url.origin, origin)
        const response = await get(url.pathname + url.search)
        assert.ok(response.ok && attachment(id).equals(Buffer.from(await response.arrayBuffer())))
      }
    }
    return { event, jsonBytes, threshold: data.interruption?.threshold }
  }
  const initial = await receive('initial')
  assert.deepEqual(settings, state.interruption)
  await delay(100)
  assert.deepEqual(await post('/sessions/' + target + '/messages', { text: followUp }), { ok: true })
  const message = await receive('message')
  const threshold = initial.threshold === 0.05 ? 0.06 : 0.05
  const updated = { ...settings, threshold }
  assert.deepEqual(await post('/interruption', updated), updated)
  const config = await receive('config')
  assert.equal(config.threshold, threshold)
  assert.deepEqual(settings, updated)
  assert.deepEqual(state.interruption, updated)
  assert.equal(state.sessions.length, sessionCount)
  assert.equal(state.tasks.length, tasks.size)
  const messages = [...sessions.values()].flatMap((s) => s.messages)
  unique(messages, 'stream message')
  // Let the 32 ms notification batch settle. End the subscription from the
  // server and drain through EOF so an extra buffered update cannot pass.
  await delay(100)
  revoke()
  assert.equal((await next())?.event, 'expired')
  assert.equal(await next(), null)
  return {
    node: process.version,
    sessionCount,
    attachmentBytes,
    measurement:
      'UTF-8 JSON bytes per SSE event. Excludes framing, attachment downloads and heartbeat/termination events.',
    initial,
    message,
    config,
    verified: { attachments: urls.size, messages: messages.length, threshold },
  }
})
console.log(JSON.stringify(output))
