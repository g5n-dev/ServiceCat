// Isolate the cost of recording a media observation in the same SQLite build.
// Both modes perform a durable transaction per event. No browser or provider.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Session } from '../conversation.ts'
import { openStore } from '../server/store.ts'

function exercise(messages: number, append: boolean) {
  const dir = mkdtempSync(join(tmpdir(), 'servicecat-append-'))
  const mode = append ? 'event' : 'session'
  let store = openStore(dir, false)
  const now = Date.now()
  const s: Session = {
    id: 'fixture',
    status: 'active',
    name: 'local',
    channel: 'sim',
    agentId: 'mia',
    createdAt: now,
    updatedAt: now,
    intents: [],
    messages: Array.from({ length: messages }, (_, i) => ({
      role: 'user',
      id: 'm' + i,
      text: 'x'.repeat(1024),
      createdAt: now,
    })),
  }
  try {
    store.startSession(s)
    let rewrites = 0
    Object.defineProperty(s, 'toJSON', {
      value() {
        rewrites++
        return { ...s }
      },
    })
    const timings: number[] = []
    const iterations = 100
    for (let i = -10; i < iterations; i++) {
      if (i === 0) rewrites = 0
      const data = { turnId: s.messages.at(-1)!.id, waitMs: i + 10 }
      const start = performance.now()
      if (append) store.appendEvent('sim.delivery', s.id, data)
      else {
        store.emit('sim.delivery', s.id, data)
        store.save()
      }
      if (i >= 0) timings.push(performance.now() - start)
    }
    const writesDuringRun = rewrites
    store.close()
    store = openStore(dir, false)
    assert.equal(store.state.events.filter((e) => e.type === 'sim.delivery').length, iterations + 10)
    assert.equal(store.getSession(s.id)?.messages.length, messages)
    assert.equal(writesDuringRun, append ? 0 : iterations)
    timings.sort((a, b) => a - b)
    return {
      mode,
      messages,
      iterations,
      rewrites: writesDuringRun,
      p50ms: +timings[49].toFixed(4),
      p95ms: +timings[94].toFixed(4),
    }
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
console.log(
  JSON.stringify(
    { node: process.version, rows: [10, 300, 1000].flatMap((n) => [exercise(n, false), exercise(n, true)]) },
    null,
    2,
  ),
)
