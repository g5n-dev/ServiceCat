import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import express from 'express'
import type { EvidenceReport, EvidenceRow } from '../evidence.ts'
import type { RuleHistory } from '../evidenceRules.ts'
import { verdict, type ReplyCheck, type Review } from '../replyChecks.ts'
import { environment } from './httpFixture.ts'

const publish = '/evidence/rules/publish',
  run = '/evidence/reviews/run',
  list = '/evidence/reviews?run=A'
type Client = Awaited<ReturnType<typeof environment>>['admin']
const answer = (patch: Partial<ReplyCheck> = {}): ReplyCheck => ({
  type: 'answer',
  id: randomUUID(),
  name: '退款标准答案',
  whenIntent: '退款',
  value: '退款原路返回',
  answerMode: 'exact',
  ...patch,
})
const tagging = (patch: Partial<ReplyCheck> = {}): ReplyCheck => ({
  type: 'aiLabel',
  id: randomUUID(),
  name: '退款回复分类',
  whenIntent: '退款',
  value: '退款需原路返回，回答是否符合规则？',
  threshold: 80,
  labels: ['正确', '部分正确', '错误'],
  acceptedLabels: ['正确'],
  ...patch,
})
const version = (checks: unknown[]) => ({ base: null, note: '意图级质检', checks, gates: [] })
async function setup(admin: Client, checks: ReplyCheck[], rows: EvidenceRow[]) {
  const history: RuleHistory = await admin.call(publish, version(checks))
  const { report }: { report: EvidenceReport } = await admin.call('/evidence/import', { run: 'A', rows })
  return {
    version: history.versions[0].id,
    run: 'A',
    revision: report.run.revision,
    samples: report.a.map((s) => s.id),
  }
}

test('标准答案和分类规则在发布前校验意图、行数、置信门槛和标签真子集', async (t) => {
  const { admin } = await environment(t)
  const lines = Array.from({ length: 20 }, (_, i) => '标准' + i)
  const invalid = [
    answer({ whenIntent: ' ' }),
    answer({ value: '' }),
    answer({ value: lines.join('\n') + '\n多余' }),
    { ...answer(), answerMode: 'contains' },
    { ...answer(), intentSource: 'guessed' },
    answer({ labels: ['a', 'b'] }),
    tagging({ whenIntent: undefined }),
    tagging({ value: '  ' }),
    tagging({ threshold: undefined }),
    tagging({ threshold: 2.5 }),
    tagging({ threshold: -1 }),
    tagging({ threshold: 101 }),
    tagging({ labels: undefined }),
    tagging({ labels: ['正确'] }),
    tagging({ labels: ['正确', ' 正确 ', '错误'] }),
    tagging({ labels: ['正确', ' '] }),
    tagging({ labels: ['正确', '错\n误'] }),
    tagging({ labels: ['正确', '字'.repeat(25)] }),
    tagging({ labels: ['正确', ...lines.slice(0, 8)] }),
    tagging({ acceptedLabels: undefined }),
    tagging({ acceptedLabels: [] }),
    tagging({ acceptedLabels: ['未定义'] }),
    tagging({ acceptedLabels: ['正确', '正确'] }),
    tagging({ acceptedLabels: ['正确', '部分正确', '错误'] }),
    tagging({ answerMode: 'any' }),
  ]
  for (const item of invalid) await admin.call(publish, version([item]), 400)
  assert.deepEqual((await admin.call('/evidence/rules')).versions, [])
  const labels = ['字'.repeat(24), ...lines.slice(0, 7)]
  const valid = [
    answer({ value: lines.join('\n') }),
    tagging({ threshold: 100, labels, acceptedLabels: labels.slice(0, 7) }),
    tagging({ threshold: 0, labels: [' 正确 ', '错误'] }),
  ]
  const history: RuleHistory = await admin.call(publish, version(valid))
  assert.deepEqual(history.versions[0].checks?.[2].labels, ['正确', '错误'])
})

test('标准答案按实测或预期意图执行完全匹配、全部与任一要点，未授权不请求分类', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const checks = [
    answer({ intentSource: 'observed' }),
    answer({ intentSource: 'expected' }),
    answer({ intentSource: 'preferExpected', answerMode: 'all', value: '原路\n退款' }),
    answer({ intentSource: 'expected', answerMode: 'all', value: '原路\n成功' }),
    answer({ intentSource: 'expected', answerMode: 'any', value: '成功\n返回' }),
    answer({ intentSource: 'expected', answerMode: 'exact', value: '原路' }),
    tagging({ intentSource: 'expected' }),
  ]
  const input = await setup(admin, checks, [
    { sampleId: 'r1', reply: '退款原路返回', intent: '发票', expectedIntent: '发票,退款' },
    { sampleId: 'r2', reply: '退款原路返回', intent: '退款' },
    { sampleId: 'r3', reply: '退款原路返回' },
    { sampleId: 'r4', reply: '退款原路返回', intent: '退款', expectedIntent: '发票' },
  ])
  const reviews: Review[] = await operator.call(run, input)
  const get = (index: number) => reviews.find((r) => r.sample === input.samples[index])!
  assert.deepEqual(
    get(0).findings.map((f) => f.status),
    ['skip', 'pass', 'pass', 'fail', 'pass', 'fail', 'unknown'],
  )
  assert.deepEqual(
    get(1).findings.map((f) => f.status),
    ['pass', 'unknown', 'pass', 'unknown', 'unknown', 'unknown', 'unknown'],
  )
  assert.ok(get(2).findings.every((f) => f.status === 'unknown'))
  assert.equal(get(3).findings[2].status, 'skip')
  assert.ok(reviews.every((r) => r.model === undefined))
})

type ModelRequest = {
  messages: { content: string }[]
  format: {
    maxItems: number
    items: { properties: { index: { enum: number[] }; label?: { enum: string[] } }; required: string[] }
  }
}

async function fixture(t: TestContext, checks: ReplyCheck[]) {
  const env = await environment(t)
  const requests: ModelRequest[] = []
  const replies: unknown[][] = []
  const app = express().use(express.json())
  app.post('/api/chat', (req, res) => {
    requests.push(req.body)
    const content = replies.shift()
    if (!content) return res.sendStatus(500)
    res.json({ message: { role: 'assistant', content: JSON.stringify(content) }, done: true })
  })
  const mock = app.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  t.after(async () => {
    mock.closeAllConnections()
    mock.close()
    await once(mock, 'close')
  })
  const addr = mock.address()
  assert.ok(addr && typeof addr !== 'string')
  const model = await env.admin.call(
    '/models',
    {
      provider: 'ollama',
      name: '本地评审',
      model: 'local-rubric',
      baseUrl: 'http://127.0.0.1:' + addr.port,
      active: true,
      stream: false,
    },
    201,
  )
  const batch = await setup(env.admin, checks, [
    {
      sampleId: 'no-export',
      userText: '退款申请 12345678',
      reply: '退款原路返回',
      intent: '账单',
      expectedIntent: '退款',
    },
    { sampleId: 'second', reply: '不得外发第二条', intent: '售前', expectedIntent: '售前' },
  ])
  const input = { ...batch, samples: [batch.samples[0]], modelId: model.id, confirm: true }
  return { ...env, requests, replies, batch, input }
}

test('分类仅允许单条确认，置信度低于门槛保留标签和依据，达到门槛后按通过集判定', async (t) => {
  const check = tagging({ intentSource: 'preferExpected', acceptedLabels: ['正确', '部分正确'] })
  const { admin, account, requests, replies, batch, input, reopenWorkspace } = await fixture(t, [check])
  const operator = await account('operator')
  const [local]: Review[] = await operator.call(run, { ...input, confirm: false })
  assert.equal(local.findings[0].status, 'unknown')
  await operator.call(run, { ...input, samples: batch.samples }, 400)
  await operator.call(run, { ...input, samples: [batch.samples[1]] }, 400)
  await operator.call(run, { ...input, modelId: randomUUID() }, 400)
  assert.equal(requests.length, 0)
  for (const [label, score, status] of [
    ['正确', 79, 'unknown'],
    ['错误', 0, 'unknown'],
    ['部分正确', 80, 'pass'],
    ['错误', 100, 'fail'],
  ] as const) {
    replies.push([{ index: 0, label, score, reason: '已核对标准' }])
    const [review]: Review[] = await operator.call(run, input)
    assert.deepEqual(review.findings, [
      { id: check.id, label, confidence: score, status, reason: '已核对标准' },
    ])
    assert.equal(verdict(review.findings), status)
    assert.equal(review.model, '本地评审')
  }
  const { format, messages } = requests[0]
  assert.equal(format.maxItems, 1)
  assert.deepEqual(format.items.properties.label?.enum, check.labels)
  assert.ok(format.items.required.includes('label'))
  const payload = JSON.parse(messages[1].content)
  assert.deepEqual(payload.criteria, [
    { index: 0, intent: '退款', rubric: check.value, labels: check.labels },
  ])
  assert.doesNotMatch(JSON.stringify(requests), /no-export|12345678|不得外发第二条|acceptedLabels|threshold/)
  const before: Review[] = await admin.call(list)
  await admin.call('/evidence/reviews/override', { id: before[0].id, status: 'pass', reason: '已重新审核' })
  await reopenWorkspace()
  const [saved]: Review[] = await admin.call(list)
  assert.deepEqual(saved.findings, before[0].findings)
  assert.equal(saved.manual?.status, 'pass')
})

test('混合评分与分类仅处理各条标准的合法下标、标签、整数和依据，防止跨项冒用', async (t) => {
  const checks: ReplyCheck[] = [
    answer({ intentSource: 'expected' }),
    tagging({ intentSource: 'expected' }),
    { id: randomUUID(), type: 'ai', name: '相关性', value: '回答相关性', threshold: 80 },
    tagging({
      intentSource: 'expected',
      labels: ['有礼貌', '无礼貌'],
      acceptedLabels: ['有礼貌'],
      value: '态度',
    }),
    tagging({ intentSource: 'observed', labels: ['不外发', '其他'], acceptedLabels: ['其他'] }),
  ]
  const { admin, requests, replies, input } = await fixture(t, checks)
  const ok = { index: 1, label: '正确', score: 89, reason: '标准一致' }
  const invalid = [
    { ...ok, label: '有礼貌' },
    { ...ok, label: '不存在' },
    { ...ok, label: undefined },
    { ...ok, label: '' },
    { ...ok, score: 101 },
    { ...ok, score: -1 },
    { ...ok, score: 65.2 },
    { ...ok, score: '89' },
    { ...ok, status: 'pass' },
    { ...ok, confidence: 100 },
    { ...ok, index: 0 },
    { ...ok, index: 4 },
    { ...ok, index: 2 },
    { ...ok, reason: ' ' },
    { ...ok, reason: '字'.repeat(81) },
  ]
  replies.push(invalid)
  await admin.call(run, input, 400)
  assert.deepEqual(await admin.call(list), [])
  const wire = requests[0]
  assert.deepEqual(wire.format.items.properties.index.enum, [1, 2, 3])
  assert.deepEqual(wire.format.items.properties.label?.enum, [
    '正确',
    '部分正确',
    '错误',
    '有礼貌',
    '无礼貌',
    '',
  ])
  assert.doesNotMatch(JSON.stringify(wire), /不外发/)
  const grade = { index: 2, score: 80, label: '', reason: '信息相关' }
  replies.push([...invalid, grade, ok, { ...ok, label: '错误' }, { ...ok, index: 3 }])
  const [review]: Review[] = await admin.call(run, input)
  assert.deepEqual(
    review.findings.map((f) => f.status),
    ['pass', 'pass', 'pass', 'unknown', 'skip'],
  )
  assert.deepEqual(review.findings[2], { id: checks[2].id, status: 'pass', score: 80, reason: '信息相关' })
  assert.equal(review.findings[1].label, '正确')
  assert.equal(review.findings[3].label, undefined)
  assert.equal(verdict(review.findings), 'unknown')
})
