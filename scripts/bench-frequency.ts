// A repeatable small-workspace fixture, independent of models, SQLite and HTTP.
import assert from 'node:assert/strict'
import type { Session } from '../shared.ts'
import { frequencyQuery, frequencyReport } from '../server/frequency.ts'
import { prepareQuestions, type Corpus } from '../server/frequencyFacts.ts'

const now = Date.now()
const messages = 10
const sessions: Session[] = Array.from({ length: 2000 }, (_, i) => ({
  id: 's' + i,
  channel: 'chat',
  status: 'ended',
  createdAt: now - messages,
  updatedAt: now,
  name: 'Sample',
  agentId: 'mia',
  intents: [],
  messages: Array.from({ length: messages }, (_, n) => ({
    role: 'user',
    id: 'm' + i + '-' + n,
    createdAt: now - n,
    text: n % 2 ? '您好，请帮我查一下订单 SC' + (200000 + i * messages + n) : '这个订单的发票抬头怎么修改',
  })),
}))
const state: Corpus = { sessions, tasks: [], agents: [], capabilities: [], rules: [] }
const request = frequencyQuery.parse({ dimension: 'question' })
async function sample() {
  const start = performance.now()
  await prepareQuestions(sessions, request, now, () => false)
  const report = frequencyReport(state, request, now)
  const durationMs = performance.now() - start
  assert.equal(report.groups, 2)
  assert.equal(report.totals.turns, sessions.length * messages)
  for (const group of report.rows) {
    assert.equal(group.sessions, sessions.length)
    assert.equal(group.turns, report.totals.turns / 2)
  }
  return +durationMs.toFixed(3)
}

const firstMs = await sample()
const values: number[] = []
for (let i = 0; i < 21; i++) values.push(await sample())
const sorted = values.toSorted((a, b) => a - b)
console.log(
  JSON.stringify(
    {
      node: process.version,
      sessions: sessions.length,
      turns: messages * sessions.length,
      questions: 2,
      firstMs,
      repeatP50Ms: sorted[10],
      repeatP95Ms: sorted[19],
      repeatMs: values,
    },
    null,
    2,
  ),
)
