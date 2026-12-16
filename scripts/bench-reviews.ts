// Run with tsx scripts/bench-reviews.ts. Only disposable data and loopback HTTP.
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { randomUUID as id } from 'node:crypto'
import express from 'express'
import { createChallenges } from '../server/challenges.ts'
import { openStore } from '../server/store.ts'
import assert from 'node:assert/strict'
import type { User } from '../server/auth.ts'
import type { Server } from 'node:http'
import type { ChallengeHub, ReviewerReport } from '../challenges.ts'
import { cpus } from 'node:os'
const dir = mkdtempSync(join(tmpdir(), 'sc-stats-bench-'))
const users: User[] = Array.from({ length: 20 }, (_, i) => ({
  id: id(),
  role: i ? 'agent' : 'admin',
  name: 'user' + i,
}))
const staff = () => users
const path = join(dir, 'challenges.sqlite')
const store = openStore(dir, false)
let review = createChallenges(dir, 'default', store, staff)
let server: Server | undefined
try {
  const db = new DatabaseSync(path)
  const add = db.prepare(
    'INSERT INTO missions(id,title,creator,requestId,digest,copies,createdAt) VALUES(?,?,?,?,?,2,?)',
  )
  const q = db.prepare('INSERT INTO questions(id,missionId,position,body) VALUES(?,?,?,?)')
  const seat = db.prepare('INSERT INTO assignments(itemId,owner,slot) VALUES(?,?,?)')
  const vote = db.prepare('UPDATE assignments SET vote=? WHERE itemId=? AND slot=?')
  const done = db.prepare('UPDATE questions SET result=? WHERE id=?')
  const tick = Date.now(),
    first = id()
  db.exec('BEGIN IMMEDIATE')
  for (let i = 0; i < 1000; i++) {
    const mid = i ? id() : first
    const at = tick - i * 3_600_000
    add.run(mid, '日常复核 ' + i, users[0].id, id(), 'a'.repeat(64), at)
    for (let j = 0; j < 20; j++) {
      const item = id(),
        messageId = id()
      const snapshot = {
        id: item,
        messageId,
        sessionId: id(),
        ordinal: j + 1,
        input: { id: messageId, role: 'user', text: '请问我的订单什么时候可以送达？', createdAt: at },
        responses: [
          {
            id: id(),
            role: 'assistant',
            text: '上海仓刚刚发出，预计明天到达。'.repeat(12),
            createdAt: at + 3000,
          },
        ],
        intents: ['order.query', 'logistics.query'],
      }
      q.run(item, mid, j, JSON.stringify(snapshot))
      const votes = []
      for (let k = 0; k < 2; k++) {
        const owner = users[(j * 2 + k) % users.length].id
        seat.run(item, owner, k)
        const ballot = JSON.stringify({
          at: at + 5000,
          by: owner,
          verdict: j % 4 ? 'pass' : 'fail',
          issue: j % 4 ? undefined : 'intent',
          note: j % 4 ? '符合预期' : '未识别完整意图',
          activeMs: 5432,
        })
        vote.run(ballot, item, k)
        votes.push(ballot)
      }
      done.run(votes[0], item)
    }
  }
  db.exec('COMMIT')

  const output: Record<string, unknown> = {
    node: process.version,
    processor: cpus()[0].model,
    seedMs: Date.now() - tick,
  }
  db.close()
  review.close()
  output.dbMiB = Number((statSync(path).size / (1024 * 1024)).toFixed(1))
  review = createChallenges(dir, 'default', store, staff)
  const app = express()
  app.use(
    '/challenges',
    (req, res, next) => {
      res.locals.user = users[Number(req.get('x-test') || 0)]
      next()
    },
    (req, res, next) => review.router(req, res, next),
  )
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('No loopback listener')
  const host = 'http://127.0.0.1:' + addr.port + '/challenges'
  const ms = (v: number) => Number(v.toFixed(1))
  async function request<T>(endpoint: string, owner = 0) {
    const r = await fetch(host + endpoint, { headers: { 'x-test': String(owner) } })
    assert.equal(r.status, 200)
    return (await r.json()) as T
  }
  const stats = (url = '', owner = 0) => request<ReviewerReport>('/stats' + url, owner)
  const hub = (owner = 0) => request<ChallengeHub>('', owner)
  async function measure<T>(name: string, fn: () => Promise<T>, repetitions = 1) {
    const samples: number[] = []
    let prior = performance.now(),
      gap = 0
    const pulse = () => {
      const now = performance.now()
      gap = Math.max(gap, now - prior)
      prior = now
    }
    const timer = setInterval(pulse, 5)
    try {
      let result: T
      for (let i = 0; i < repetitions; i++) {
        const start = performance.now()
        result = await fn()
        samples.push(ms(performance.now() - start))
      }
      pulse()
      output[name] = { httpMs: samples, maxTimerGapMs: ms(gap) }
      return result!
    } finally {
      clearInterval(timer)
    }
  }
  const cold = await measure('coldStats', () => stats())
  assert.equal(cold.capacity?.questions, 20000)
  assert.equal(
    cold.reviewers.reduce((s, r) => s + r.submitted, 0),
    40000,
  )
  output.capacity = cold.capacity
  assert.deepEqual(await measure('warmStats', () => stats(), 5), cold)
  const list = await measure('warmHub', () => hub(), 5)
  assert.equal(list.missions.length, 1000)
  await measure('lastDay', () => stats('?days=1'), 5)
  const mission = await measure('oneMission', () => stats('?missionId=' + first), 5)
  assert.equal(
    mission.reviewers.reduce((s, r) => s + r.submitted, 0),
    40,
  )
  const mine = await measure('agentStats', () => stats('', 1), 5)
  assert.equal(mine.reviewers[0].submitted, 2000)
  const agentHub = await measure('agentHub', () => hub(1), 5)
  const burst = () => Promise.all(Array.from({ length: 4 }, () => stats()))
  for (const r of await measure('warmBurst4', burst)) assert.deepEqual(r, cold)
  // Restart to compare both projections against the cold summary SQL path.
  review.close()
  review = createChallenges(dir, 'default', store, staff)
  assert.deepEqual(await measure('coldHub', () => hub()), list)
  assert.deepEqual(await hub(1), agentHub)
  for (const r of await measure('coldBurst4', burst)) assert.deepEqual(r, cold)
  console.log(JSON.stringify(output, null, 2))
} finally {
  if (server) {
    server.closeAllConnections()
    server.close()
  }
  review.close()
  store.close()
  rmSync(dir, { recursive: true, force: true })
}
