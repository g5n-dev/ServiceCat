// node --import tsx scripts/bench-customer-evidence.ts
// Hand-authored regression cases with fixed retrieved passages. This measures
// verification alone, not retrieval, generation or effectiveness on user traffic.
import assert from 'node:assert/strict'
import type { Match, EvidenceCheck } from '../knowledge.ts'
import { checkEvidence } from '../server/knowledgeEvidence.ts'

type Task = {
  id: string
  answer: string
  hits: Match[]
  expected: EvidenceCheck['verdict']
}

function task(id: string, expected: Task['expected'], answer: string, ...passages: string[]): Task {
  return {
    id,
    answer,
    expected,
    hits: passages.map((passage, index) => ({
      id: String(index),
      title: '服务细则',
      scope: 'tenant',
      passage,
      score: 10 - index,
    })),
  }
}

const model = '音箱K40保修一年。'
const refund = '退款一般需要5个工作日。'
const returns = '未拆封的会员订单支持七天退货。'
const document = '申请电子发票时须填写抬头。'
const date = '优惠券有效期至2026年9月30日。'
const fee = '上门安装费为49.5元。'
const tasks = [
  task('numeric', 'supported', model, model),
  task('free-text', 'supported', document, document),
  task('qualified', 'supported', returns, returns),
  task('negative', 'supported', '定制品不支持退货。', '定制品不支持退货。'),
  task('multi-source', 'supported', refund + document, document, refund),
  task('within-passage', 'supported', fee, document + fee + refund),
  task('same-title', 'supported', model, '音箱K400保修两年。', model),
  task('different-product', 'insufficient', model, '音箱K400保修一年。'),
  task('missing-subject', 'insufficient', '保修一年。', model),
  task('missing-qualifier', 'insufficient', '会员订单支持七天退货。', returns),
  task('missing-exception', 'insufficient', '全国包邮。', '全国包邮。偏远地区除外。'),
  task('changed-unit', 'conflict', '退款一般需要5天。', refund),
  task('stronger-commitment', 'insufficient', '退款保证在5个工作日内完成。', refund),
  task('equivalent-paraphrase', 'insufficient', '音箱K40质保12个月。', model),
  task('partial-answer', 'insufficient', model + refund, refund),
  task('question', 'insufficient', '会员支持退货。', '会员支持退货？'),
  task('no-hit', 'insufficient', fee),
  task('contrary-amount', 'conflict', fee, fee, '上门安装费为39.5元。'),
  task('contrary-date', 'conflict', date, '优惠券有效期至2026年10月30日。', date),
  task('contrary-duration', 'conflict', refund, '退款一般需要3个工作日。'),
  task('contrary-polarity', 'conflict', '会员支持退款。', '会员不支持退款。'),
  task('contrary-free-text', 'conflict', '门店提供安装服务。', '门店不提供安装服务。'),
  task('action', 'review', '我已帮您取消订单。', '我已帮您取消订单。'),
  task('foreign-action', 'review', 'Your order was shipped.', 'Your order was shipped.'),
  task('sensitive', 'review', '请联系user@example.org。', '请联系user@example.org。'),
]
const expanded = task(
  'eight-hits',
  'supported',
  model + fee + refund,
  ...Array.from(
    { length: 8 },
    (_, i) =>
      Array.from({ length: 12 }, (_, j) => '配件B' + (100 + i * 12 + j) + '可在门店申请保养。').join('') +
      ([model, fee, refund][i] ?? ''),
  ),
)
tasks.push(expanded)
const rows = tasks.map(({ id, expected, answer, hits }) => {
  const result = checkEvidence(answer, hits)
  for (const claim of result.claims) {
    if (claim.status === 'supported') assert.ok(claim.evidence.some((e) => e.relation === 'supports'))
    if (claim.status === 'conflict') assert.ok(claim.evidence.some((e) => e.relation === 'contradicts'))
    for (const e of claim.evidence) assert.ok(hits[e.hit].passage.includes(e.quote))
  }
  return { id, expected, actual: result.verdict }
})
const positive = rows.filter((row) => row.expected === 'supported')
const errors = rows.filter((row) => row.expected !== row.actual)
function timing(batch: Task[]) {
  const warmups = 10,
    rounds = 100
  const times: number[] = []
  for (let run = -warmups; run < rounds; run++) {
    for (let i = 0; i < batch.length; i++) {
      const { answer, hits } = batch[(run + warmups + i) % batch.length]
      const start = performance.now()
      checkEvidence(answer, hits)
      const microseconds = (performance.now() - start) * 1000
      if (run >= 0) times.push(microseconds)
    }
  }
  times.sort((a, b) => a - b)
  const percentile = (p: number) => Number(times[Math.ceil(p * times.length) - 1].toFixed(2))
  return { warmups, rounds, calls: times.length, medianUs: percentile(0.5), p95Us: percentile(0.95) }
}

console.log(
  JSON.stringify(
    {
      node: process.version,
      scope: 'checkEvidence, fixed synthetic regression cases, no retrieval or model calls',
      tasks: rows.length,
      expectedSupported: positive.length,
      expectedBlocked: rows.length - positive.length,
      falseAccept: errors.filter((r) => r.actual === 'supported').length,
      falseReject: errors.filter((r) => r.expected === 'supported').length,
      exactVerdicts: rows.length - errors.length,
      errors,
      allCases: timing(tasks),
      eightHits99Sentences: timing([expanded]),
    },
    null,
    2,
  ),
)
if (errors.length) process.exitCode = 1
