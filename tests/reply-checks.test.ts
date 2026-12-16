import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import express from 'express'
import type { EvidenceReport } from '../evidence.ts'
import { ruleLimits, type RuleHistory } from '../evidenceRules.ts'
import { verdict, type ReplyCheck, type Review, type ReviewCapacity } from '../replyChecks.ts'
import { credential, environment } from './httpFixture.ts'

const list = '/evidence/reviews?run=A',
  run = '/evidence/reviews/run',
  preview = '/evidence/reviews/preview',
  override = '/evidence/reviews/override'
const publish = '/evidence/rules/publish'
type Client = Awaited<ReturnType<typeof environment>>['admin']
function check(type: ReplyCheck['type'], value: string, options: Partial<ReplyCheck> = {}): ReplyCheck {
  return { id: randomUUID(), name: '条目-' + type, type, value, ...options }
}
const chart = (checks: ReplyCheck[], base: string | null = null) => ({
  base,
  gates: [],
  checks,
  note: '逐条质检',
})
async function create(admin: Client, checks: ReplyCheck[], rows: unknown[]) {
  const { versions }: RuleHistory = await admin.call(publish, chart(checks))
  const { report }: { report: EvidenceReport } = await admin.call('/evidence/import', { run: 'A', rows })
  return {
    run: 'A',
    version: versions[0].id,
    revision: report.run.revision,
    samples: report.a.map((s) => s.id),
  }
}

test('逐条规则保留原始次序、Unicode 长度、大小写与意图条件；人工复核只允许一次并保留原结论', async (t) => {
  const { admin, account, guest, browser, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const checks = [
    check('includes', '其他\nabc'),
    check('includes', 'ABC', { sensitive: true }),
    check('excludes', '违禁'),
    check('reference', ''),
    check('minLength', '4'),
    check('maxLength', '4'),
    check('includes', '💬', { whenIntent: '查询' }),
    check('excludes', 'abc', { enabled: false }),
  ]
  const input = await create(admin, checks, [
    { sampleId: 's1', reply: 'Ａbc💬', expectedReply: 'a b C💬', intent: '问候,查询' },
    { sampleId: 's2', reply: '违禁' },
    { sampleId: 's3', userText: '只有原话' },
  ])
  const [a, b, missing] = input.samples
  for (const client of [guest, await account('agent')]) {
    await client.call(list, undefined, 403)
    await client.call(run, input, 403)
    await client.call(override, {}, 403)
  }
  for (const samples of [[], [a, a], [a, missing], [a, randomUUID()]])
    await operator.call(run, { ...input, samples }, 400)
  await admin.call(run, { ...input, revision: randomUUID() }, 409)
  await admin.call(run, { ...input, version: randomUUID() }, 409)
  assert.deepEqual(await admin.call(list), [])
  const entries: Review[] = await operator.call(run, { ...input, samples: [a, b] })
  assert.equal(entries.length, 2)
  const first = entries.find((r) => r.sample === a)!
  assert.equal(first.author, 'operator')
  assert.deepEqual(
    first.findings.map((f) => f.id),
    checks.map((c) => c.id),
  )
  assert.deepEqual(
    first.findings.map((f) => f.status),
    ['pass', 'fail', 'pass', 'pass', 'pass', 'pass', 'pass', 'skip'],
  )
  assert.equal(verdict(first.findings), 'fail')
  assert.deepEqual(
    entries.find((r) => r.sample === b)!.findings.map((f) => f.status),
    ['fail', 'fail', 'fail', 'unknown', 'fail', 'pass', 'skip', 'skip'],
  )
  const manual = { id: first.id, status: 'pass', reason: '已核验允许全角书写' }
  await operator.call(override, { ...manual, reason: ' ' }, 400)
  await operator.call(override, { ...manual, author: '其他人' }, 400)
  const revised: Review[] = await admin.call(override, manual)
  const row = revised.find((r) => r.id === first.id)!
  assert.deepEqual(row.findings, first.findings)
  assert.equal(row.manual?.author, 'admin')
  assert.equal(row.manual?.status, 'pass')
  assert.equal(row.manual?.reason, manual.reason)
  await operator.call(override, { ...manual, status: 'fail' }, 409)
  await reopenWorkspace()
  assert.deepEqual(await operator.call(list), revised)
  const tenant = browser(false, 'separate'),
    login = { name: 'admin', password: credential() }
  await admin.call('/tenants', { slug: 'separate', name: '隔离工作区', password: login.password }, 201)
  await tenant.call('/auth/login', login)
  const peer = await create(tenant, checks, [{ sampleId: 's1', reply: '其他企业回复' }])
  await tenant.call(run, { ...peer, version: input.version }, 409)
  await tenant.call(run, { ...peer, samples: [a] }, 400)
  await tenant.call(override, manual, 409)
  assert.deepEqual(await tenant.call(list), [])
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 's2', expectedReply: '后补预期' }] })
  await operator.call(override, { ...manual, id: entries.find((e) => e.sample === b)!.id }, 409)
})

async function withModel(t: TestContext) {
  const { admin } = await environment(t)
  const key = credential(),
    requests: { messages: { content: string }[] }[] = []
  const responses: (() => Promise<unknown[]>)[] = []
  const app = express().use(express.json())
  app.post('/v1/chat/completions', async (req, res) => {
    if (req.get('authorization') !== 'Bearer ' + key) return res.sendStatus(401)
    requests.push(req.body)
    const respond = responses.shift()
    if (!respond) return res.sendStatus(500)
    const content = JSON.stringify(await respond())
    res.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const model = await admin.call(
    '/models',
    {
      name: '本机质检',
      model: 'test-only',
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      active: true,
      stream: false,
      apiKey: key,
    },
    201,
  )
  const checks = [
    check('includes', '退款'),
    check('ai', '不应外发', { threshold: 90, whenIntent: '售前' }),
    check('ai', '回答相关性', { threshold: 75, whenIntent: '售后' }),
    check('ai', '禁用项', { threshold: 80, enabled: false }),
    check('ai', '友好程度', { threshold: 60, whenIntent: '售后' }),
  ]
  const rows = [
    {
      sampleId: 'secret-id',
      userText: '订单 12345678 退款',
      reference: '隐藏转录',
      intent: '售后',
      expectedReply: '请联系 client@example.org',
      reply: '收到退款申请 Bearer secret-token sk-secretvalue',
    },
    { sampleId: 'second', reply: '第二条回复' },
  ]
  const batch = await create(admin, checks, rows)
  const input = { ...batch, samples: [batch.samples[0]], confirm: true, modelId: model.id }
  return { admin, requests, responses, checks, batch, input, rows }
}

test('AI 仅按单条显式授权发送脱敏问题、参考、回复和适用标准，按原始下标核验有效整数评分', async (t) => {
  const { admin, requests, responses, checks, batch, input } = await withModel(t)
  const ruleOnly: Review[] = await admin.call(run, batch)
  const rule = ruleOnly.find((r) => r.sample === input.samples[0])!
  assert.equal(verdict(rule.findings), 'unknown')
  assert.equal(rule.model, undefined)
  assert.deepEqual(
    rule.findings.map((f) => f.status),
    ['pass', 'skip', 'unknown', 'skip', 'unknown'],
  )
  await admin.call(run, { ...input, confirm: false })
  await admin.call(run, { ...input, modelId: randomUUID() }, 400)
  await admin.call(run, { ...input, samples: batch.samples }, 400)
  await admin.call(run, { ...input, samples: [batch.samples[1]] }, 400)
  assert.equal(requests.length, 0)
  const before = await admin.call(list)
  const valid = { index: 2, score: 75, reason: '切题' }
  const invalid = [
    null,
    {},
    { ...valid, index: 0 },
    { ...valid, index: 1 },
    { ...valid, index: 3 },
    { ...valid, index: 10 },
    { ...valid, index: '2' },
    { ...valid, score: 101 },
    { ...valid, score: 1.5 },
    { ...valid, score: -1 },
    { ...valid, score: '75' },
    { ...valid, reason: ' ' },
    { ...valid, reason: '多'.repeat(81) },
    { ...valid, status: 'pass' },
  ]
  responses.push(async () => invalid)
  assert.match((await admin.call(run, input, 400)).error, /有效的 AI 评分/)
  assert.deepEqual(await admin.call(list), before)
  assert.deepEqual(JSON.parse(requests[0].messages[1].content), {
    question: '订单 *** 退款',
    reference: '请联系 ***',
    reply: '收到退款申请 *** ***',
    criteria: [
      { index: 2, rubric: '回答相关性' },
      { index: 4, rubric: '友好程度' },
    ],
  })
  assert.doesNotMatch(
    JSON.stringify(requests),
    /secret-|example\.org|12345678|隐藏转录|第二条回复|禁用项|不应外发/,
  )
  responses.push(async () => [valid, ...invalid])
  const [partial]: Review[] = await admin.call(run, input)
  assert.equal(partial.model, '本机质检')
  assert.deepEqual(partial.findings[2], { id: checks[2].id, status: 'pass', score: 75, reason: '切题' })
  assert.equal(verdict(partial.findings), 'unknown')
  responses.push(async () => [{ index: 4, score: 0, reason: '生硬' }, valid])
  const [complete]: Review[] = await admin.call(run, input)
  assert.equal(complete.findings[4].score, 0)
  assert.equal(complete.findings[4].status, 'fail')
  assert.equal(verdict(complete.findings), 'fail')
  assert.doesNotMatch(JSON.stringify(complete), /secret-|12345678|申请|client@example/)
})

async function duringScore(
  { admin, responses, input }: Awaited<ReturnType<typeof withModel>>,
  status: number,
  change: () => Promise<void>,
  retentionRevision?: string,
) {
  let receive!: () => void, release!: () => void
  const arrived = new Promise<void>((resolve) => {
    receive = resolve
  })
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  responses.push(async () => {
    receive()
    await wait
    return [{ index: 2, score: 88, reason: '相关' }]
  })
  const pending = admin.call(run, { ...input, retentionRevision }, status)
  try {
    await Promise.race([arrived, pending.then(() => assert.fail('模型未收到请求'))])
    await change()
  } finally {
    release()
  }
  await pending
}

test('模型还未返回时允许删除和重建同名批次，旧评分不会写到新批次', { timeout: 10000 }, async (t) => {
  const fixture = await withModel(t)
  const { admin, input, rows } = fixture
  const previous: Review[] = await admin.call(run, { ...input, confirm: false })
  await duringScore(fixture, 409, async () => {
    await admin.call('/evidence/remove', { run: 'A', revision: input.revision })
    await admin.call('/evidence/import', { run: 'A', rows })
  })
  await admin.call(override, { id: previous[0].id, status: 'pass', reason: '旧记录' }, 409)
  assert.deepEqual(await admin.call(list), [])
})

test('模型请求期间切换线路或规则版本已被淘汰时不保存旧评分', { timeout: 10000 }, async (t) => {
  const fixture = await withModel(t)
  const { admin, input, checks } = fixture
  const id = '/models/' + input.modelId
  await duringScore(fixture, 400, async () => {
    await admin.call(id + '/deactivate', {})
  })
  assert.deepEqual(await admin.call(list), [])
  await admin.call(id + '/activate', {})
  await duringScore(fixture, 409, async () => {
    let base = input.version
    for (let i = 0; i < ruleLimits.versions; i++) {
      const { versions }: RuleHistory = await admin.call(publish, chart(checks, base))
      base = versions[0].id
    }
  })
  assert.deepEqual(await admin.call(list), [])
})

test('AI 预览只核对范围，淘汰未确认不发请求，评分期间发生人工复核则保留原记录', async (t) => {
  const fixture = await withModel(t)
  const { admin, input, batch, requests, responses } = fixture
  const empty: ReviewCapacity = await admin.call(preview, input)
  assert.equal(empty.used, 0)
  assert.equal(empty.evict, 0)
  await admin.call(preview, { ...input, samples: batch.samples }, 400)
  await admin.call(preview, { ...input, samples: [batch.samples[1]] }, 400)
  assert.deepEqual(await admin.call(list), [])
  assert.equal(requests.length, 0)

  const score = async () => [{ index: 2, score: 75, reason: '模型内部依据' }]
  responses.push(score)
  const [first]: Review[] = await admin.call(run, input)
  const { report }: { report: EvidenceReport } = await admin.call('/evidence/import', {
    run: 'B',
    rows: Array.from({ length: 100 }, (_, i) => ({ sampleId: String(i), reply: '收到' })),
  })
  const filler = { run: 'B', revision: report.run.revision, version: input.version }
  const ids = report.a.map((s) => s.id)
  for (let i = 0; i < 5; i++) await admin.call(run, { ...filler, samples: i === 4 ? ids.slice(1) : ids })

  const pending: ReviewCapacity = await admin.call(preview, input)
  assert.equal(pending.ai, 1)
  assert.equal(pending.manual, 0)
  assert.doesNotMatch(JSON.stringify(pending), /模型内部依据|本机质检|退款|secret-/)
  const local: ReviewCapacity = await admin.call(preview, { ...input, confirm: false })
  await admin.call(run, input, 409)
  await admin.call(run, { ...input, retentionRevision: local.revision }, 409)
  assert.equal(requests.length, 1)
  const manual = { id: first.id, reason: '人工内部依据', status: 'fail' }
  await duringScore(
    fixture,
    409,
    async () => {
      await admin.call(override, manual)
    },
    pending.revision,
  )
  assert.equal(requests.length, 2)
  const retained: Review[] = await admin.call(list)
  assert.equal(retained.length, 1)
  assert.equal(retained[0].manual?.reason, manual.reason)

  const fresh: ReviewCapacity = await admin.call(preview, input)
  assert.equal(fresh.manual, 1)
  assert.equal(fresh.ai, 1)
  assert.notEqual(fresh.revision, pending.revision)
  assert.doesNotMatch(JSON.stringify(fresh), /人工内部依据|模型内部依据/)
  responses.push(score)
  const next: Review[] = await admin.call(run, { ...input, retentionRevision: fresh.revision })
  assert.equal(requests.length, 3)
  assert.equal(next.length, 1)
  assert.notEqual(next[0].id, first.id)
  assert.equal(next[0].model, first.model)
})

test('100 条批量质检原子提交，每租户保留最近 500 条，规则版本淘汰同步清理记录', async (t) => {
  const { admin } = await environment(t)
  const checks = [check('includes', '收到')]
  const batch = await create(
    admin,
    checks,
    Array.from({ length: 101 }, (_, i) => ({ sampleId: String(i), reply: '收到' })),
  )
  await admin.call(run, batch, 400)
  const input = { ...batch, samples: batch.samples.slice(0, 100) }
  const initial: Review[] = await admin.call(run, { ...batch, samples: [batch.samples[100]] })
  let records = initial
  for (let i = 0; i < 4; i++) records = await admin.call(run, input)
  const capacity: ReviewCapacity = await admin.call(preview, input)
  assert.equal(capacity.used, 401)
  assert.equal(capacity.incoming, 100)
  assert.equal(capacity.evict, 1)
  await admin.call(run, input, 409)
  assert.deepEqual(await admin.call(list), records)
  records = await admin.call(run, { ...input, retentionRevision: capacity.revision })
  assert.equal(records.length, 500)
  assert.ok(!records.some((r) => r.id === initial[0].id))
  assert.equal(new Set(records.map((r) => r.id)).size, 500)
  let base = batch.version
  for (let i = 0; i < ruleLimits.versions; i++) {
    const { versions }: RuleHistory = await admin.call(publish, chart(checks, base))
    base = versions[0].id
  }
  assert.deepEqual(await admin.call(list), [])
  await admin.call(run, input, 409)
})
