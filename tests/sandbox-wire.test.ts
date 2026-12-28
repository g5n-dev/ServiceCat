import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { evaluateSandbox } from '../server/sandbox.ts'
import { seed } from '../server/seed.ts'
import type { Evaluation } from '../routing.ts'
import type { SandboxEvaluation } from '../sandbox.ts'
import { environment } from './httpFixture.ts'

const limit = 8 * 1024 * 1024
const run = '/evaluations/run'
const rehearse = '/evaluations/rehearse'
const collect = '/evaluations/collect'

// Fill the last bytes by varying short unique sample IDs. The model itself
// stays within its real limit, with non-BMP text and JSON escapes included.
function payload() {
  const state = seed(false)
  const sample: Evaluation = { id: 'e000', text: '请描述星空的色彩', agentId: 'mia', expected: 'unknown' }
  state.evaluations = [sample]
  const count = 356
  const prefix = '🧪\n"\\'
  const observed = Buffer.byteLength(JSON.stringify(evaluateSandbox(state, { tools: {}, model: prefix })))
  const target = Math.floor((limit - 1) / count)
  const extra = target - (observed - 1)
  const model = prefix + '星'.repeat(Math.floor(extra / 3)) + 'A'.repeat(extra % 3)
  assert.ok(model.length <= 8000)
  const surplus = limit - 1 - target * count
  const rows = Array.from({ length: count }, (_, i) => ({
    ...sample,
    id: 'e' + String(i).padStart(3, '0') + (i < surplus ? 'x' : ''),
  }))
  return { rows, model }
}

test('HTTP 沙盒 UTF-8 字节边界与整批交付，空数组、刚好 8 MiB 和超 1 字节', async (t) => {
  const { admin, store } = await environment(t)
  const { state } = store
  state.evaluations = []
  assert.deepEqual(await admin.call(run, { sandbox: { tools: {} } }), [])
  const { rows, model } = payload()
  const body = { sandbox: { tools: {}, model } }
  state.evaluations = rows
  const response = await admin.request(run, body)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-length'), String(limit))
  assert.match(response.headers.get('content-type')!, /application\/json; charset=utf-8/i)
  assert.match(response.headers.get('cache-control')!, /no-store/)
  const bytes = await response.arrayBuffer()
  assert.equal(bytes.byteLength, limit)
  assert.equal(response.headers.get('content-encoding'), null)
  const compact = await admin.request(run, body, 'POST', undefined, {
    'X-ServiceCat-Report-Encoding': 'gzip',
  })
  assert.equal(compact.status, 200)
  assert.equal(compact.headers.get('content-encoding'), 'gzip')
  assert.equal(compact.headers.get('x-servicecat-report-bytes'), String(limit))
  assert.equal(compact.headers.get('x-servicecat-knowledge'), response.headers.get('x-servicecat-knowledge'))
  assert.ok(Number(compact.headers.get('content-length')) < limit / 10)
  const decoded = Buffer.from(await compact.arrayBuffer())
  assert.equal(decoded.length, limit)
  // Each run assigns its own completion timestamps.
  const comparable = (b: Buffer) => b.toString().replace(/"at":\d+/g, '"at":0')
  assert.ok(comparable(decoded) === comparable(Buffer.from(bytes)))
  const report: SandboxEvaluation[] = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  assert.equal(report.length, rows.length)
  for (const [i, row] of report.entries()) {
    assert.equal(row.id, rows[i].id)
    assert.ok(row.passed && row.steps.length === 1 && row.steps[0].result === model)
  }
  rows.at(-1)!.id += '!'
  const failed = await admin.request(run, body, 'POST', undefined, { 'X-ServiceCat-Report-Encoding': 'gzip' })
  assert.equal(failed.status, 400)
  assert.equal(failed.headers.get('content-encoding'), null)
  assert.equal(failed.headers.get('x-servicecat-report-bytes'), null)
  assert.equal(failed.headers.has('x-servicecat-knowledge'), false)
  assert.match((await failed.json()).error, /8 MiB/)
  assert.ok(rows.every((s) => s.at === undefined))
  assert.deepEqual(state.tasks, [])
})

test('正式评测尊重客户端协商，按原始字节计量，压缩不改变持久化结果', async (t) => {
  const { admin, store } = await environment(t)
  const request = (value: string) =>
    admin.request(run, {}, 'POST', undefined, {
      'accept-encoding': value,
      'x-servicecat-report-encoding': 'gzip',
    })
  const short = await request('gzip')
  assert.equal(short.headers.get('content-encoding'), null)
  assert.equal((await short.arrayBuffer()).byteLength, Number(short.headers.get('x-servicecat-report-bytes')))
  const input = payload().rows.map((row) => ({ ...row, text: '查订单 SC20260518，' + '文字'.repeat(15) }))
  store.state.evaluations = input
  for (const [accept, expected] of [
    ['gzip;q=0, identity', null],
    ['gzip', 'gzip'],
  ] as const) {
    const reply = await request(accept)
    assert.equal(reply.status, 200)
    assert.equal(reply.headers.get('content-encoding'), expected)
    const data = Buffer.from(await reply.arrayBuffer())
    assert.equal(Number(reply.headers.get('x-servicecat-report-bytes')), data.length)
    assert.equal(data.toString(), JSON.stringify(store.state.evaluations))
    assert.ok(store.state.evaluations.every((row) => row.actual === 'order.query'))
  }
})

test('最后一行编码后撤销登录，发送任何报告字节前复核，错误不含回放头', async (t) => {
  const { admin, store, dir } = await environment(t)
  const { rows, model } = payload()
  store.state.evaluations = rows.slice(0, 40)
  const peer = new DatabaseSync(join(dir, 'auth.sqlite'))
  let revoked = false
  try {
    const last = store.state.evaluations.at(-1)!
    const { expected } = last
    Object.defineProperty(last, 'expected', {
      get() {
        Object.defineProperty(last, 'expected', { value: expected })
        setImmediate(() => {
          peer.exec('DELETE FROM logins')
          revoked = true
        })
        return expected
      },
    })
    const response = await admin.request(run, { sandbox: { tools: {}, model } })
    assert.ok(revoked)
    assert.equal(response.status, 403)
    assert.equal(response.headers.has('x-servicecat-knowledge'), false)
    assert.deepEqual(await response.json(), { error: '没有此操作的权限' })
  } finally {
    peer.close()
  }
})

test('试跑记录绑定待补单号前文与人工预期，乱序或过期不得收录，追加消息仍可幂等收录', async (t) => {
  const { guest, admin, store } = await environment(t)
  const { id } = await guest.call('/sessions', { channel: 'voice', agentId: 'mia' }, 201)
  const send = (text: string) => guest.call('/sessions/' + id + '/messages', { text })
  await send('取消订单')
  await send('SC20260518')
  const s = store.getSession(id)!
  const [prefix, anchor] = s.messages.filter((m) => m.role === 'user')
  const data = {
    agentId: 'mia',
    source: { kind: 'turn', sessionId: id },
    rows: [{ id: anchor.id, text: anchor.text, expected: 'order.cancel' }],
  }
  const preview = await admin.request(rehearse, { ...data, sandbox: { tools: {}, model: '模拟回复' } })
  assert.equal(preview.status, 200)
  assert.equal((await preview.json())[0].actual, 'order.cancel')
  const version = {
    rehearsalVersion: preview.headers.get('x-servicecat-rehearsal'),
    replayVersion: preview.headers.get('x-servicecat-knowledge'),
    expectedVersion: store.state.workspaceHistory?.[0]?.seq ?? 0,
  }
  assert.match(version.rehearsalVersion!, /^[a-f0-9]{64}$/)
  const request = { ...data, ...version }
  const before = structuredClone(store.state.evaluations)
  await admin.call(collect, { ...data, rehearsalVersion: version.rehearsalVersion }, 400)
  const rejected = async (body: unknown = request) => {
    await admin.call(collect, body, 409)
    assert.deepEqual(store.state.evaluations, before)
  }
  await rejected({ ...request, rows: [{ ...data.rows[0], expected: 'order.refund' }] })
  await rejected({ ...request, rows: [{ ...data.rows[0], text: '查订单 SC20260519' }] })
  prefix.text = '申请退款'
  await rejected()
  prefix.text = '取消订单'
  const saved = prefix.caseInfo
  prefix.caseInfo = { ...saved, interrupted: true }
  await rejected()
  prefix.caseInfo = saved
  await send('营业时间')
  const outcomes = await Promise.all(Array.from({ length: 3 }, () => admin.call(collect, request)))
  assert.deepEqual(outcomes.map((r) => r.added).sort(), [0, 0, 1])
  assert.equal(store.state.evaluations.length, before.length + 1)
  const row = store.state.evaluations.at(-1)!
  assert.deepEqual(Object.keys(row).sort(), ['agentId', 'expected', 'id', 'origin', 'text'])
  assert.equal(store.state.events.filter((e) => e.type === 'config.evaluations.collected').length, 1)
})

test('收录时核对证据行序和最终登录，审核失效不能写入也不能返回已去重成功', async (t) => {
  const { admin, dir, store } = await environment(t)
  const batch = 'stamp'
  await admin.call('/evidence/import', {
    run: batch,
    rows: [
      { sampleId: 'a', userText: '查订单 SC20260518' },
      { sampleId: 'b', userText: '查订单 SC20260519' },
    ],
  })
  const { run: origin, a } = await admin.call('/evidence/report?run=' + batch)
  const data = {
    agentId: 'mia',
    source: { kind: 'evidence', run: batch, revision: origin.revision },
    rows: a.map(({ id }: { id: string }, i: number) => ({
      id,
      text: '查订单 SC2026051' + (8 + i),
      expected: 'order.query',
    })),
  }
  const result = await admin.request(rehearse, { ...data, sandbox: { tools: {} } })
  assert.equal(result.status, 200)
  assert.equal((await result.json()).length, 2)
  const reviewed = {
    ...data,
    expectedVersion: store.state.workspaceHistory?.[0]?.seq ?? 0,
    replayVersion: result.headers.get('x-servicecat-knowledge'),
    rehearsalVersion: result.headers.get('x-servicecat-rehearsal'),
  }
  await admin.call(collect, { ...reviewed, rows: data.rows.toReversed() }, 409)
  assert.equal((await admin.call(collect, reviewed)).added, 2)
  const prior = structuredClone(store.state.evaluations)
  const peer = new DatabaseSync(join(dir, 'auth.sqlite'))
  try {
    const first = store.state.evaluations[0]
    const { agentId } = first
    Object.defineProperty(first, 'agentId', {
      get() {
        Object.defineProperty(first, 'agentId', { value: agentId })
        peer.exec('DELETE FROM logins')
        return agentId
      },
    })
    await admin.call(collect, reviewed, 403)
    assert.deepEqual(store.state.evaluations, prior)
  } finally {
    peer.close()
  }
})

test('初始登录锁与收录写锁返回可重试冲突，解锁后一次入库', async (t) => {
  const { admin, dir, store, guest } = await environment(t)
  const { id } = await guest.call('/sessions', { channel: 'chat', agentId: 'mia' }, 201)
  const text = '独立收录样本'
  await guest.call('/sessions/' + id + '/messages', { text })
  const { id: turn } = store.getSession(id)!.messages.find((m) => m.role === 'user')!
  const data = {
    agentId: 'mia',
    source: { kind: 'turn', sessionId: id },
    rows: [{ id: turn, text, expected: 'unknown' }],
  }
  const sample = await admin.request(rehearse, { ...data, sandbox: { tools: {} } })
  assert.equal(sample.status, 200)
  await sample.arrayBuffer()
  const reviewed = {
    ...data,
    expectedVersion: store.state.workspaceHistory?.[0]?.seq ?? 0,
    replayVersion: sample.headers.get('x-servicecat-knowledge'),
    rehearsalVersion: sample.headers.get('x-servicecat-rehearsal'),
  }
  const before = structuredClone(store.state.evaluations)
  for (const file of ['auth.sqlite', 'studio.sqlite']) {
    const peer = new DatabaseSync(join(dir, file))
    try {
      peer.exec('BEGIN EXCLUSIVE')
      const error = { error: '数据正在更新，请稍后重试。' }
      if (file === 'auth.sqlite')
        assert.deepEqual(await admin.call(run, { sandbox: { tools: {} } }, 409), error)
      assert.deepEqual(await admin.call(collect, reviewed, 409), error)
      assert.deepEqual(store.state.evaluations, before)
    } finally {
      peer.close()
    }
  }
  assert.equal((await admin.call(collect, reviewed)).added, 1)
  assert.equal(store.state.events.filter((e) => e.type === 'config.evaluations.collected').length, 1)
})

test('压缩队列在慢消费时等待，跨 UTF-8 边界逐字节还原，断连可中止等待', async () => {
  const { reportEncoder } = await import('../server/reportEncoding.ts')
  const { gunzipSync } = await import('node:zlib')
  const body = Buffer.from('🛰️ 中文\n"\\'.repeat(80000))
  for (const abort of [false, true]) {
    const controller = new AbortController()
    const encoder = reportEncoder(true, controller.signal)
    try {
      let waits = 0
      for (let i = 0; i < body.length; i += 21997) {
        const pause = encoder.write(body.subarray(i, i + 21997))
        if (!pause) continue
        waits++
        if (abort) {
          controller.abort()
          await assert.rejects(pause, { name: 'AbortError' })
          await assert.rejects(encoder.finish(), { name: 'AbortError' })
          break
        }
        await pause
      }
      assert.ok(waits > 0)
      if (abort) continue
      const report = await encoder.finish()
      assert.equal(report.decodedBytes, body.length)
      assert.ok(gunzipSync(report.body).equals(body))
    } finally {
      encoder.close()
    }
  }
})
