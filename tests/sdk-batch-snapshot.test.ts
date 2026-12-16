import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import { createEvidenceClient } from '../sdk/evidence.mjs'
import { environment } from './httpFixture.ts'

test('批量上传快照保留迭代器复用的对象，分批大小和异步迭代不改变入库内容', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const { url: baseUrl } = await admin.call('/evidence')
  const { key: token } = await admin.call('/evidence/key', { action: 'rotate' })
  const api = createEvidenceClient({ baseUrl, run: 'snapshot', token })
  const ids = ['abc', 'def', 'ghi']
  let encoded = 0
  function* reused() {
    const row = {
      sampleId: '',
      reply: '',
      toJSON() {
        encoded++
        return { sampleId: this.sampleId, reply: this.reply }
      },
    }
    for (const id of ids) {
      row.sampleId = id
      row.reply = '回复「' + id + '」\n含 "引号" 和反斜杠 \\'
      yield row
    }
    row.sampleId = 'done'
  }
  async function* stream() {
    yield* reused()
  }
  assert.deepEqual(await api.batch(reused(), { batchSize: 3 }), {
    batches: 1,
    added: 3,
    updated: 0,
    unchanged: 0,
  })
  assert.equal(encoded, 3)
  assert.deepEqual(await api.batch(stream(), { batchSize: 2 }), {
    batches: 2,
    added: 0,
    updated: 0,
    unchanged: 3,
  })
  assert.equal(encoded, 6)
  await reopenWorkspace()
  const report: EvidenceReport = await admin.call('/evidence/report?run=snapshot')
  assert.equal(report.run.count, 3)
  for (const id of ids) {
    assert.equal(
      report.a.find((item) => item.data.sampleId === id)?.data.reply,
      '回复「' + id + '」\n含 "引号" 和反斜杠 \\',
    )
  }
})
