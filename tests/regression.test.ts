import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { environment } from './httpFixture.ts'
import { candidates } from '../web/regressionSamples.ts'
import { sqlConnection } from '../server/sqlConnection.ts'
import { seed } from '../server/seed.ts'

test('导入转回归只按标注映射预期，忽略歧义别名、回复和空录音，排序保留假值与多意图', () => {
  const rules = seed(false).rules
  const inputs = candidates(
    [
      { id: 'a', sources: [], data: { reference: '用户问句', reply: '坐席回复', intent: 'order.query' } },
      {
        id: 'b',
        sources: [],
        data: {
          userText: '原话',
          transcript: '错误识别',
          taskSuccess: false,
          expectedIntent: '订单查询、物流查询',
        },
      },
      { id: 'c', sources: [], data: { reply: '只有答案' } },
      {
        id: 'd',
        sources: [],
        data: { transcript: '嗯', expectedIntent: '重复', expectedInterrupt: true, interrupted: false },
      },
    ],
    [...rules, { ...rules[0], name: '重复' }, { ...rules[1], name: '重复' }],
  )
  assert.deepEqual(
    inputs.map(({ id, text, expected }) => [id, text, expected]),
    [
      ['b', '原话', 'order.query → logistics.query'],
      ['d', '嗯', ''],
      ['a', '用户问句', ''],
    ],
  )
})

test('回归预演必须有沙盒，阻止越权与伪造来源，收录幂等且冲突和拒写整批回滚', async (t) => {
  const env = await environment(t)
  const staff = await env.account('operator')
  const agent = await env.account('agent')
  const run = '批次一'
  await env.admin.call('/evidence/import', {
    run,
    rows: [
      { sampleId: '1', userText: '订单原话' },
      { sampleId: '2', reference: '物流' },
    ],
  })
  const { run: batch, a } = await staff.call('/evidence/report?run=' + encodeURIComponent(run))
  const source = { kind: 'evidence', run, revision: batch.revision }
  const input = {
    agentId: 'mia',
    source,
    rows: [
      { id: a[0].id, text: '查订单 SC20260519', expected: 'order.query' },
      { id: a[1].id, text: '查物流 SC20260519', expected: 'logistics.query' },
    ],
  }
  const preview = '/evaluations/rehearse',
    save = '/evaluations/collect'
  const before = structuredClone(env.store.state.evaluations)
  await staff.call(preview, input, 400)
  await staff.call(save, { ...input, sandbox: { tools: {} } }, 400)
  for (const blocked of [env.guest, agent]) {
    await blocked.call(preview, { ...input, sandbox: { tools: {} } }, 403)
    await blocked.call(save, input, 403)
  }
  await staff.call(save, { ...input, rows: [{ ...input.rows[0], id: 'not-in-batch' }] }, 409)
  await staff.call(save, { ...input, rows: Array(31).fill(input.rows[0]) }, 400)
  await staff.call(
    save,
    { ...input, rows: [input.rows[0], { ...input.rows[1], text: input.rows[0].text }] },
    409,
  )
  const rows = await staff.call(preview, { ...input, sandbox: { tools: {} } })
  assert.ok(rows.length === 2 && rows.every((r: { passed: boolean }) => r.passed))
  assert.deepEqual(env.store.state.evaluations, before)
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  try {
    db.exec(
      "CREATE TRIGGER fail_batch BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='config.evaluations.collected' BEGIN SELECT RAISE(ABORT,'reject_batch'); END",
    )
    await staff.call(save, input, 400)
    assert.deepEqual(env.store.state.evaluations, before)
    assert.equal(env.store.state.events.filter((e) => e.type === 'config.evaluations.collected').length, 0)
    db.exec('DROP TRIGGER fail_batch')
  } finally {
    db.close()
  }
  const saved = await staff.call(save, input)
  assert.equal(saved.added, 2)
  assert.deepEqual(await staff.call(save, input), { ...saved, added: 0, skipped: 2 })
  assert.equal(env.store.state.events.filter((e) => e.type === 'config.evaluations.collected').length, 1)
  await env.reopenWorkspace()
  const cases = env.store.state.evaluations.slice(before.length)
  assert.deepEqual(
    cases.map((item) => item.id),
    saved.ids,
  )
  assert.ok(cases.every((e) => !e.at && !e.actual && e.origin?.kind === 'evidence'))
})

test('单批回归拒绝失效选择和混合沙盒，只更新选中项，发布仍校验全部用例', async (t) => {
  const env = await environment(t)
  const run = '/evaluations/run'
  const first = env.store.state.evaluations[0].id
  const before = structuredClone(env.store.state.evaluations)
  for (const ids of [
    [first, 'missing'],
    [first, first],
  ])
    await env.admin.call(run, { ids }, 409)
  await env.admin.call(run, { ids: [] }, 400)
  await env.admin.call(run, { ids: [first], sandbox: { tools: {} } }, 400)
  assert.deepEqual(env.store.state.evaluations, before)
  const result = await env.admin.call(run, { ids: [first] })
  assert.deepEqual(result, env.store.state.evaluations.slice(0, 1))
  assert.ok(result[0].at)
  assert.deepEqual(env.store.state.evaluations.slice(1), before.slice(1))
  await env.admin.call('/evaluations', {
    id: 'failure',
    text: '查询订单 SC20260519',
    agentId: 'mia',
    expected: 'logistics.query',
  })
  await env.admin.call(run, { ids: [first] })
  await env.admin.call('/versions', { note: '禁止部分通过发布' }, 400)
  assert.equal(env.store.state.evaluations.find((e) => e.id === 'failure')?.passed, false)
})

test('数据库连接限制驱动、目标和 TLS 参数，错误不包含密码', () => {
  for (const url of [
    'sqlite://user:secret@localhost/db',
    'postgres://user:secret@remote.invalid/db',
    'mysql://user:secret@localhost/db?multipleStatements=true',
    'postgres://user:secret@127.0.0.1/db%2Fextra',
  ]) {
    assert.throws(
      () => sqlConnection(url),
      (e) => e instanceof Error && !e.message.includes('secret'),
    )
  }
  const { options } = sqlConnection('mysql://user:p%40ss@remote.invalid/test?sslmode=verify-full')
  assert.equal(options.password, 'p@ss')
  assert.deepEqual(options.ssl, { rejectUnauthorized: true, verifyIdentity: true })
})
