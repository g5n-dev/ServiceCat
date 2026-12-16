import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import express from 'express'
import type { EvidenceReport } from '../evidence.ts'
import { credential, environment } from './httpFixture.ts'

const reportPath = '/evidence/report?run=A&other=B'

async function fixture(t: TestContext) {
  const env = await environment(t)
  const operator = await env.account('operator')
  const key = credential()
  const requests: { model: string; messages: { role: string; content: string }[] }[] = []
  const responses: string[] = []
  const app = express().use(express.json())
  app.post('/v1/chat/completions', (req, res) => {
    if (req.get('authorization') !== 'Bearer ' + key) return res.sendStatus(401)
    requests.push(req.body)
    const content = responses.shift()
    if (!content) return res.sendStatus(500)
    res.json({
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 7 },
    })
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
  await env.admin.call(
    '/models',
    {
      name: '测试评测助手',
      provider: 'openai',
      model: 'fixture-evidence',
      baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
      apiKey: key,
      stream: false,
      active: true,
    },
    201,
  )
  function payload() {
    assert.equal(requests.length, 1)
    const { model, messages } = requests[0]
    assert.equal(model, 'fixture-evidence')
    assert.deepEqual(
      messages.map((m) => m.role),
      ['system', 'user'],
    )
    assert.ok(!JSON.stringify(requests).includes(key))
    return JSON.parse(messages[1].content)
  }
  return { ...env, operator, requests, responses, payload }
}

function revisions(report: EvidenceReport) {
  assert.ok(report.other)
  return {
    run: report.run.run,
    other: report.other.run,
    revA: report.run.revision,
    revB: report.other.revision,
  }
}

test('AI 字段映射需同意，只发送列名和类型，拒绝不存在、重复、越长与无效字段建议', async (t) => {
  const { admin, operator, requests, responses, payload } = await fixture(t)
  const input = {
    run: '不应发送的批次名称',
    rows: [
      { sampleId: 'private-id', spoken: '不应发送的原始口述', predicted: 'private-intent', elapsed: 53109 },
    ],
  }
  await operator.call('/evidence/assist', input, 400)
  assert.equal(requests.length, 0)
  const valid = [
    { column: 'spoken', field: 'transcript', reason: '口述' },
    { column: 'predicted', field: 'intent', reason: '模型推断' },
  ]
  responses.push(
    JSON.stringify([
      null,
      { ...valid[0], column: '不存在' },
      { ...valid[0], field: 'apiKey' },
      { ...valid[0], reason: '字'.repeat(181) },
      valid[0],
      { ...valid[0], field: 'reply' },
      { ...valid[0], column: 'predicted' },
      { ...valid[1], extra: '不能透传' },
    ]),
  )
  const result = await operator.call('/evidence/assist', { ...input, confirm: true })
  assert.deepEqual(result, { model: '测试评测助手', suggestions: valid })
  const types = payload()
  assert.deepEqual(Object.keys(types).sort(), Object.keys(input.rows[0]).sort())
  assert.notEqual(types.elapsed, types.spoken)
  assert.doesNotMatch(JSON.stringify(requests), /不应发送|private-id|private-intent|53109/)
  assert.deepEqual((await admin.call('/evidence')).runs, [])
  responses.push('{"unexpected":"private-model-output"}')
  const error = await admin.call('/evidence/assist', { ...input, confirm: true }, 400)
  assert.doesNotMatch(JSON.stringify(error), /private-model-output/)
})

test('AI 比对只发送已选脱敏片段；越界、重复和畸形建议过滤，人工确认后才可计分，重启后仍可撤销', async (t) => {
  const { admin, operator, reopenWorkspace, requests, responses, payload } = await fixture(t)
  const paired = { sampleId: 'auto-pair', userText: '不应外发的已有匹配' }
  await operator.call('/evidence/import', {
    run: 'A',
    rows: [
      paired,
      {
        sampleId: 'secret-a',
        reference: '查订单 12345678901 foo+invoice@example.org',
        transcript: '隐藏识别结果',
        reply: '隐藏回复',
        intent: 'order-11111',
        responseMs: 400,
      },
      { sampleId: 'secret-a2', intent: '退货' },
      { sampleId: 'secret-a3', transcript: '不应外发的未选片段' },
      { sampleId: 'secret-a4', responseMs: 10 },
    ],
  })
  await admin.call('/evidence/import', {
    run: 'B',
    rows: [
      paired,
      { sampleId: 'secret-b', userText: '退货 Bearer secret-token sk-secretkey' },
      { sampleId: 'secret-b2', transcript: '查订单' + '字'.repeat(120) + '不应外发的结尾', responseMs: 350 },
    ],
  })
  const initial: EvidenceReport = await operator.call(reportPath)
  const [matchedA, a1, a2, , empty] = initial.a
  const [matchedB, b1, b2] = initial.b
  const pair = revisions(initial)
  const scan = { ...pair, confirm: true, idsA: [a1.id, a2.id], idsB: [b1.id, b2.id] }
  await operator.call('/evidence/scan', { ...scan, confirm: false }, 400)
  for (const idsA of [[matchedA.id], [a1.id, a1.id], [empty.id], [b1.id], []]) {
    await operator.call('/evidence/scan', { ...scan, idsA }, 400)
  }
  assert.equal(requests.length, 0)
  const reason = '同一订单查询'
  const valid = { a: 0, b: 1, reason }
  const items = [
    {},
    null,
    { ...valid, a: '0' },
    { ...valid, a: -1 },
    { ...valid, a: 1.5 },
    { ...valid, b: 3 },
    { ...valid, reason: '错'.repeat(181) },
    valid,
    { ...valid, a: 1 },
    { ...valid, b: 0 },
    { a: 1, b: 0, reason: '同一退货' },
  ]
  responses.push('```json\n' + JSON.stringify(items) + '\n```')
  const result = await operator.call('/evidence/scan', scan)
  assert.deepEqual(payload(), {
    a: [
      { index: 0, text: '查订单 *** ***', intent: 'order-***' },
      { index: 1, text: '', intent: '退货' },
    ],
    b: [
      { index: 0, text: '退货 *** ***', intent: '' },
      { index: 1, text: '查订单' + '字'.repeat(87), intent: '' },
    ],
  })
  assert.doesNotMatch(JSON.stringify(requests), /不应外发|隐藏|secret-|sk-secretkey|example\.org|12345678901/)
  const link = { a: a1.id, b: b2.id }
  assert.deepEqual(result.suggestions, [
    { ...link, reason: 'AI 建议', ai: reason, similarity: 0 },
    { a: a2.id, b: b1.id, reason: 'AI 建议', ai: '同一退货', similarity: 0 },
  ])
  const latency = (r: EvidenceReport) => r.metrics.find((m) => m.key === 'responseMs')!
  const before: EvidenceReport = await admin.call(reportPath)
  assert.deepEqual(before.matches, initial.matches)
  assert.equal(before.matches.length, 1)
  assert.equal(latency(before).pairedA.n, 0)
  await admin.call('/evidence/link', { ...pair, a: matchedA.id, b: matchedB.id, remove: true }, 400)
  const confirmed: EvidenceReport = await operator.call('/evidence/link', { ...pair, ...link })
  assert.equal(confirmed.matches.length, 2)
  assert.ok(confirmed.matches.some((m) => m.a === link.a && m.b === link.b && m.reason === '人工确认'))
  assert.equal(latency(confirmed).pairedA.value, 400)
  assert.equal(latency(confirmed).pairedB.value, 350)
  await operator.call('/evidence/scan', { ...scan, ...revisions(confirmed) }, 400)
  assert.equal(requests.length, 1)
  await reopenWorkspace()
  const restored: EvidenceReport = await admin.call('/evidence/report?run=B&other=A')
  assert.equal(latency(restored).pairedA.value, 350)
  const undone: EvidenceReport = await admin.call('/evidence/link', {
    ...revisions(restored),
    a: link.b,
    b: link.a,
    remove: true,
  })
  assert.equal(latency(undone).pairedA.n, 0)
  assert.deepEqual((await operator.call(reportPath)).matches, initial.matches)
})

test('旧批次版本不能发起扫描、确认或删除；客户和坐席不可访问，运营可确认，仅管理员可删除', async (t) => {
  const { admin, operator, account, guest, requests, reopenWorkspace } = await fixture(t)
  const rows = (run: string) => ({ run, rows: [{ sampleId: 'id-' + run, transcript: '共同问题' }] })
  for (const run of ['A', 'B']) await admin.call('/evidence/import', rows(run))
  const before: EvidenceReport = await admin.call(reportPath)
  const link = { a: before.a[0].id, b: before.b[0].id }
  const stale = revisions(before)
  for (const client of [guest, await account('agent')]) {
    await client.call(reportPath, undefined, 403)
    await client.call('/evidence/scan', { ...stale, confirm: true }, 403)
    await client.call('/evidence/link', { ...stale, ...link }, 403)
    await client.call('/evidence/remove', { run: 'A', revision: stale.revA }, 403)
  }
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'id-A', success: true }] })
  await operator.call('/evidence/scan', { ...stale, confirm: true }, 400)
  await operator.call('/evidence/link', { ...stale, ...link }, 400)
  await admin.call('/evidence/remove', { run: 'A', revision: stale.revA }, 400)
  assert.equal(requests.length, 0)
  const fresh: EvidenceReport = await operator.call(reportPath)
  assert.notEqual(fresh.run.revision, stale.revA)
  assert.deepEqual(fresh.matches, [])
  const linked: EvidenceReport = await operator.call('/evidence/link', { ...revisions(fresh), ...link })
  const removal = { run: 'A', revision: linked.run.revision }
  await operator.call('/evidence/remove', removal, 403)
  assert.equal((await admin.call(reportPath)).matches.length, 1)
  await admin.call('/evidence/remove', removal)
  await reopenWorkspace()
  await admin.call(reportPath, undefined, 400)
  await admin.call('/evidence/import', rows('A'))
  const replaced: EvidenceReport = await operator.call(reportPath)
  assert.notEqual(replaced.run.id, fresh.run.id)
  assert.deepEqual(replaced.matches, [])
  await admin.call('/evidence/link', { ...revisions(replaced), ...link }, 400)
  await admin.call('/evidence/remove', removal, 400)
})
