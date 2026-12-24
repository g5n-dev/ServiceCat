// A trusted Git reference, same state and same read requests. No I/O in the
// timed section, no model, tool execution or database.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { planTurn } from '../server/intent.ts'
import { seed } from '../server/seed.ts'
import { assessSpeech } from '../server/recognitionDecision.ts'
import { defaultClarification } from '../clarification.ts'
import { latency } from './bench-stats.ts'

assert(process.argv[2])
const baseline: typeof planTurn = (
  await import(pathToFileURL(resolve(process.argv[2], 'server/intent.ts')).href)
).planTurn
const state = seed(false)
const corpus = [
  '查订单 SC20260519',
  '查物流 SC20260518',
  '查订单 SC20260518，同时查物流 SC20260518',
  '请提供营业时间',
  '你好',
  '帮我查订单',
]
const contested = [
  '取消订单 SC20260519 或者申请退款',
  '查订单还是查物流 SC20260519',
  '订单 SC20260519 地址改成杭州市西湖区或者宁波市鄞州区',
]
const plan = (text: string) => planTurn(state, 'mia', text)
const prior = (text: string) => baseline(state, 'mia', text)
const signature = (run: typeof plan) =>
  corpus.map((text) => run(text).map((p) => [p.intent.type, p.intent.status, p.intent.entities, p.calls]))
assert.deepEqual(signature(plan), signature(prior))
const proposed = (run: typeof plan) =>
  contested.map((text) => run(text).flatMap((p) => p.calls.map((c) => c.id)))
const blocked = proposed(plan)
assert.ok(blocked.every((c) => !c.length))
const alternatives = ['请查订单 SC20260519', '查一下订单 SC20260519', '帮我查订单 SC20260519'].map(
  (text) => ({ text }),
)
const evidence = { confidence: 0.93, alternatives }
const assess = () => assessSpeech(corpus[0], evidence, defaultClarification, plan)
assert.equal(assess()?.decision, 'equivalent')
const scenarios = {
  prior: (i: number) => prior(corpus[i % corpus.length]),
  current: (i: number) => plan(corpus[i % corpus.length]),
  ambiguous: (i: number) => plan(contested[i % contested.length]),
  assess,
}
const names = Object.keys(scenarios) as Array<keyof typeof scenarios>
const raw: Record<string, number[]> = {}
const batch = 300
for (let round = -3; round < 15; round++) {
  for (const name of round % 2 ? names.slice().reverse() : names) {
    const run = scenarios[name]
    const start = performance.now()
    for (let i = 0; i < batch; i++) run(i)
    const us = +((1000 * (performance.now() - start)) / batch).toFixed(3)
    if (round >= 0) (raw[name] ??= []).push(us)
  }
}
const summary = Object.fromEntries(names.map((name) => [name, latency(raw[name].map((n) => n / 1000))]))
console.log(
  JSON.stringify(
    {
      node: process.version,
      corpus,
      contested,
      previousProposals: proposed(prior),
      blocked,
      batch,
      warmups: 3,
      rounds: 15,
      batchMeansUs: raw,
      summary,
    },
    null,
    2,
  ),
)
// A change of 100 microseconds per turn warrants investigation on this fixture.
assert.ok(summary.current.p50Ms - summary.prior.p50Ms < 0.1, 'intent planning cost')
assert.ok(summary.assess.p50Ms < 1, 'checking three alternate transcriptions took one millisecond')
