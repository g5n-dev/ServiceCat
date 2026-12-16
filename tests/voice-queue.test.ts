import assert from 'node:assert/strict'
import { test } from 'node:test'
import { voiceQueue } from '../server/voiceQueue.ts'

function latch() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => (release = resolve))
  return { release, promise }
}

test('voice queue protects a final slot, isolates providers and drops only optional previews', async () => {
  const schedule = voiceQueue()
  const signal = new AbortController().signal
  const gate = latch()
  const started: string[] = []
  function enter(name: string, partial = false, provider = 'A') {
    return schedule(provider, partial, signal, async () => {
      started.push(name)
      await gate.promise
    })
  }
  const jobs = [
    enter('a', true),
    enter('b', true),
    enter('unneeded', true),
    enter('first'),
    enter('waiting'),
    enter('second provider', true, 'B'),
    enter('external', false, ''),
  ]
  assert.deepEqual(started, ['a', 'b', 'first', 'second provider', 'external'])
  gate.release()
  await Promise.all(jobs)
  assert.deepEqual(started, ['a', 'b', 'first', 'second provider', 'external', 'waiting'])
})

test('cancelling a waiting microphone and failing a decoder release their places in FIFO order', async () => {
  const schedule = voiceQueue()
  const normal = new AbortController().signal
  const cancel = new AbortController()
  const first = latch(),
    others = latch()
  const running = [
    schedule('A', false, normal, () => first.promise),
    schedule('A', false, normal, () => others.promise),
    schedule('A', false, normal, () => others.promise),
  ]
  const seen: string[] = []
  const cancelled = schedule('A', false, cancel.signal, async () => {
    seen.push('cancelled')
  })
  const failed = schedule('A', false, normal, async () => {
    seen.push('failed')
    throw new Error('decoder unavailable')
  })
  const next = schedule('A', false, normal, async () => {
    seen.push('next')
  })
  const last = schedule('A', false, normal, async () => {
    seen.push('last')
  })
  cancel.abort()
  await assert.rejects(cancelled, { name: 'AbortError' })
  first.release()
  await assert.rejects(failed, /decoder unavailable/)
  await Promise.all([next, last])
  assert.deepEqual(seen, ['failed', 'next', 'last'])
  others.release()
  await Promise.all(running)
})
