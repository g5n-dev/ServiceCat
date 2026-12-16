import assert from 'node:assert/strict'
import { test } from 'node:test'
import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { stages, dependencies, focusPath } from '../evidenceDag.ts'
import { measures } from '../evidenceMetrics.ts'
import { parseEvidence } from '../server/evidenceInput.ts'
import { environment } from './httpFixture.ts'
test('内置指标层无遗漏，边严格遵循拓扑序，分支高亮不误连', () => {
  const names = stages.map(([key]) => key)
  const metrics = measures({ id: '', run: '', samples: [], custom: [], revision: '', at: 0 })
  assert.deepEqual(new Set(names), new Set(metrics.map((m) => m.layer)))
  for (const [a, b] of dependencies) assert.ok(names.indexOf(a) < names.indexOf(b))
  const path = focusPath('语音识别')
  assert.ok(path('声学', '语音活动') && path('执行', '生成') && path('生成', '回复质检'))
  assert.ok(!path('IVR') && !path('打断'))
  assert.ok(focusPath('打断')('端到端'))
})
test('绝对时间不隐式转为耗时，三类耗时事件只取显式的数值', () => {
  for (const stage of ['asrLatencyMs', 'responseMs', 'interruptLatencyMs'] as const) {
    const profile = { format: 'json' as const, events: { elapsed: stage } }
    const row = { traceId: 'trace', event: 'elapsed', timestamp: 1767225600123 }
    const parsed = parseEvidence(JSON.stringify([row, { ...row, value: 0 }]), profile)
    assert.equal(parsed.rows[0][stage], undefined)
    assert.equal(parsed.rows[1][stage], 0)
  }
})
test('异步分析返回前删除同名批次或撤销登录，旧请求都不能把录音写回', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const previous = process.env.SERVICECAT_VOICE_PORT
  const server = createServer((req) => req.resume()).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
    if (previous) process.env.SERVICECAT_VOICE_PORT = previous
    else delete process.env.SERVICECAT_VOICE_PORT
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw Error()
  process.env.SERVICECAT_VOICE_PORT = String(addr.port)
  const run = 'A',
    payload = { run, audio: { sampleId: 's', data: 'AQID', channels: 'mixed' } }
  const add = () => admin.call('/evidence/import', { run, rows: [{ sampleId: 's', success: true }] })
  const finish = (res: ServerResponse) => res.end(JSON.stringify({ durationMs: 3000, channels: 'mixed' }))
  const first = await add()
  for (const status of [404, 405]) {
    const missing = once(server, 'request')
    const refused = operator.call('/evidence/import', payload, 400)
    const [, unsupported] = await missing
    unsupported.writeHead(status).end()
    assert.match((await refused).error, /语音服务不支持录音分析/)
    assert.equal((await admin.call('/evidence/report?run=A')).a[0].voice, undefined)
  }
  const arrived = once(server, 'request')
  const pending = operator.call('/evidence/import', payload, 409)
  const [, res] = await arrived
  await admin.call('/evidence/remove', { run, revision: first.report.run.revision })
  await add()
  finish(res)
  await pending
  const next = once(server, 'request'),
    revoked = operator.call('/evidence/import', payload, 400)
  const [, res2] = await next
  await operator.call('/auth/logout', {})
  finish(res2)
  await revoked
  assert.equal((await admin.call('/evidence/report?run=A')).a[0].voice, undefined)
})
