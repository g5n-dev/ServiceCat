import assert from 'node:assert/strict'
import { test } from 'node:test'
import { environment } from './httpFixture.ts'
import type { EvidenceReport } from '../evidence.ts'
import { createEvidenceClient } from '../sdk/evidence.mjs'

test('沙盒批次只能合并沙盒会话，常规会话、手工导入和 SDK 取数均不能混入，重启后仍隔离', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const create = async (sandbox: boolean) => {
    const { id } = await admin.call(
      '/sessions',
      {
        agentId: 'mia',
        simulation: sandbox ? { delayMs: 0, fail: false, sandbox: { tools: {} } } : undefined,
      },
      201,
    )
    await admin.call('/sessions/' + id + '/messages', { text: '查订单 SC20260518' })
    return id as string
  }
  const live = await create(false),
    first = await create(true),
    second = await create(true)
  const take = (run: string, sessionId: string, status = 200) =>
    admin.call('/evidence/sessions', { run, sessionId }, status)
  const read = (run: string): Promise<EvidenceReport> => admin.call('/evidence/report?run=' + run)
  await take('prod', live)
  await take('lab', first)
  await take('lab', second)
  assert.equal((await take('lab', first)).unchanged, 1)
  const prod = await read('prod'),
    lab = await read('lab')
  assert.deepEqual(prod.run.sources, ['studio'])
  assert.deepEqual(lab.run.sources, ['sandbox'])
  assert.equal(lab.a.length, 2)
  assert.ok(lab.a.every((s) => s.data.taskSuccess === true && s.sources[0] === 'sandbox'))
  await reopenWorkspace()
  await take('lab', live, 409)
  await take('prod', first, 409)
  const rows = [{ sampleId: 'other', reply: '第三方回复' }]
  const manual = { run: 'lab', rows }
  const preview = await admin.call('/evidence/preview', manual)
  assert.match(preview.errors[0], /沙盒会话须使用独立批次/)
  assert.equal(preview.added, 0)
  await admin.call('/evidence/import', manual, 409)
  const { url: baseUrl } = await admin.call('/evidence')
  const { key: token } = await admin.call('/evidence/key', { action: 'rotate' })
  // The write-only ingestion endpoint hides specific run conflict details.
  await assert.rejects(createEvidenceClient({ baseUrl, token, run: 'lab' }).ingest(rows), { status: 400 })
  assert.deepEqual((await read('prod')).run, prod.run)
  assert.deepEqual((await read('lab')).run, lab.run)
  assert.deepEqual((await read('lab')).a, lab.a)
  await admin.call('/evidence/import', { run: 'prod', rows })
  assert.equal((await read('prod')).a.length, 2)
})
