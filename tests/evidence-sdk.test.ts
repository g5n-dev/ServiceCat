import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createEvidenceClient } from '../sdk/evidence.mjs'
import { parseEvidence } from '../server/evidenceInput.ts'
import type { EvidenceProfile, EvidenceReport, EvidenceRow } from '../evidence.ts'
import { environment, credential } from './httpFixture.ts'

type Call = {
  body: {
    rows?: EvidenceRow[]
    source: string
    version: number
    run: string
    content?: string
    profile?: EvidenceProfile
    profileId?: string
  }
  bytes: number
}
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-evidence-sdk-'))
  const token = 'fixture-' + randomUUID(),
    tokenFile = join(dir, 'fixture-token')
  writeFileSync(tokenFile, token + '\n', { mode: 0o600 })
  const calls: Call[] = []
  const app = express().use(express.json({ limit: 4 * 1024 * 1024 }))
  app.post('/t/test-team/api/evidence/ingest', (req, res) => {
    if (req.get('authorization') !== 'Bearer ' + token) return res.status(401).json({ error: token })
    if (req.body.run === 'unavailable') return res.status(429).json({ error: token })
    if (req.body.run === 'malformed') return res.json({ error: 'not a receipt' })
    if (req.body.run === 'wait') return
    const call = { body: req.body, bytes: Number(req.get('content-length')) }
    calls.push(call)
    const added =
      call.body.rows?.length ??
      parseEvidence(call.body.content, call.body.profile ?? { format: 'auto' }).rows.length
    res.json({ added, updated: 0, unchanged: 0, report: { received: added } })
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
    rmSync(dir, { recursive: true, force: true })
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('loopback unavailable')
  return {
    dir,
    token,
    tokenFile,
    calls,
    baseUrl: 'http://127.0.0.1:' + addr.port + '/t/test-team/api/evidence/',
  }
}

test('SDK 探针、原始 CSV、千行分批、含中文时按序列化字节切包', async (t) => {
  const { baseUrl, token, calls } = await fixture(t)
  const client = createEvidenceClient({ baseUrl, run: '候选 A', token })
  assert.deepEqual((await client.probe({ sampleId: '1', transcript: '您好' })).report, { received: 1 })
  await client.ingest('sampleId,reply\n1,已收到')
  const progress: number[] = []
  const summary = await client.batch(
    Array.from({ length: 1002 }, (_, i) => ({ sampleId: String(i) })),
    {
      onBatch: ({ added }) => {
        progress.push(added)
      },
    },
  )
  assert.deepEqual(summary, { batches: 2, added: 1002, updated: 0, unchanged: 0 })
  assert.deepEqual(progress, [1000, 1002])
  assert.deepEqual(
    calls.map((c) => c.body.source),
    ['probe', 'sdk', 'sdk', 'sdk'],
  )
  assert.equal(calls[3].body.rows![0].sampleId, '1000')
  const big = Array.from({ length: 360 }, (_, i) => ({ sampleId: String(i), transcript: '测'.repeat(4000) }))
  const chunks = await client.batch(big)
  assert.equal(chunks.batches, 2)
  assert.equal(chunks.added, 360)
  assert.ok(calls.every((c) => c.bytes <= 4 * 1024 * 1024 && c.body.version === 1 && c.body.run === '候选 A'))
  assert.ok(!JSON.stringify(calls[0]).includes(token))
  await assert.rejects(client.ingest(Array(1001).fill({})), /1000/)
  await assert.rejects(client.ingest('字'.repeat(1_400_000)), /4 MiB/)
})

test('sidecar 支持 UTF-8 字符跨缓冲区、日志前缀、文件与标准输入，输出只含计数', async (t) => {
  const { baseUrl, dir, tokenFile, token, calls } = await fixture(t)
  const client = createEvidenceClient({ baseUrl, run: '管道', tokenFile, profileId: 'test-profile' })
  const logs = 'INFO {"sample_id":"id-1","transcript":"订单"}\r\n\r\n{"sample_id":"id-2","reply":"已受理"}'
  const bytes = Buffer.from(logs)
  const at = bytes.indexOf('订单') + 1
  const result = await client.sidecar([bytes.subarray(0, at), bytes.subarray(at)], { batchSize: 2 })
  assert.equal(result.added, 2)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].body.content?.includes('订单'))
  assert.equal(calls[0].body.profileId, 'test-profile')
  const file = join(dir, 'events.log')
  writeFileSync(file, logs)
  const command = async (readFile: boolean) => {
    const args = [
      fileURLToPath(new URL('../sdk/evidence.mjs', import.meta.url)),
      '--base-url',
      baseUrl,
      '--run',
      '脚本',
      '--token-file',
      tokenFile,
      ...(readFile ? ['--file', file] : []),
    ]
    const child = spawn(process.execPath, args, { stdio: 'pipe' })
    let out = '',
      errors = ''
    child.stdout.on('data', (v) => (out += String(v)))
    child.stderr.on('data', (v) => (errors += String(v)))
    child.stdin.end(readFile ? '' : logs)
    const [exit] = await once(child, 'close')
    assert.equal(exit, 0, errors)
    assert.equal(errors, '')
    assert.ok(!out.includes(token) && !out.includes('订单'))
    return JSON.parse(out)
  }
  assert.deepEqual(await command(true), { batches: 1, added: 2, updated: 0, unchanged: 0 })
  assert.deepEqual(await command(false), { batches: 2, added: 2, updated: 0, unchanged: 0 })
  assert.ok(calls.every((c) => c.body.source === 'sidecar'))
})

test('SDK 拒绝非本机明文地址、缺失凭据、错误响应和超时，错误不传回原始正文', async (t) => {
  const { baseUrl, token } = await fixture(t)
  const make = (run: string) =>
    createEvidenceClient({ baseUrl, run, token, timeoutMs: run === 'wait' ? 70 : 3000 })
  assert.throws(
    () => createEvidenceClient({ baseUrl: 'http://example.invalid/api/evidence', run: 'test', token }),
    /HTTPS/,
  )
  assert.throws(() => createEvidenceClient({ baseUrl, run: 'test', token: '' }), /令牌/)
  await assert.rejects(make('unavailable').probe({ sampleId: 'test' }), {
    status: 429,
    message: '接入服务返回 HTTP 429',
  })
  await assert.rejects(make('malformed').probe({ sampleId: 'test' }), /响应格式/)
  await assert.rejects(make('wait').probe({ sampleId: 'test' }), /超时/)
  await assert.rejects(make('wait').probe({ sampleId: 'test' }, { signal: AbortSignal.abort() }), /取消/)
})

test('真实接入链路 · 探针、批量标注和日志按跨系统标识补齐，重试、重启、权限及租户隔离', async (t) => {
  const { admin, account, browser, guest, reopenWorkspace } = await environment(t)
  const operator = await account('operator'),
    agent = await account('agent')
  const { url: baseUrl } = await admin.call('/evidence')
  const { key: token } = await admin.call('/evidence/key', { action: 'rotate' })
  const api = createEvidenceClient({ baseUrl, run: 'A', token })
  const probe = { sampleId: 'aligned', traceId: 'trace-a', userEndMs: 100 }
  const receipt = await api.probe(probe)
  assert.deepEqual(receipt, { report: { run: 'A' }, added: 1, updated: 0, unchanged: 0 })
  assert.equal((await api.probe(probe)).unchanged, 1)
  const label = {
    sampleId: 'aligned',
    sessionId: 's1',
    turnId: 't1',
    reference: '查询订单',
    expectedIntent: 'order.query',
  }
  assert.deepEqual(await api.batch([label]), { added: 0, updated: 1, unchanged: 0, batches: 1 })
  const profile = await admin.call('/evidence/profiles', {
    name: '设备阶段',
    profile: { format: 'jsonl', mapping: { traceId: 'link' }, events: { 'speaker.on': 'playStartMs' } },
  })
  const service = createEvidenceClient({ baseUrl, run: 'A', token, profileId: profile.id })
  const logs = [
    'INFO {"link":"trace-a","event":"asr.final","timestamp":160,"value":"查询订单"}',
    'INFO {"link":"trace-a","event":"intent.matched","timestamp":210,"value":["order.query"]}',
    'INFO {"link":"trace-a","event":"speaker.on","timestamp":410}',
  ].join('\n')
  const upload = () => service.sidecar([logs], { batchSize: 3 })
  assert.deepEqual(await upload(), { batches: 1, added: 0, updated: 3, unchanged: 0 })
  const report = (): Promise<EvidenceReport> => admin.call('/evidence/report?run=A')
  const merged = await report()
  assert.equal(merged.run.count, 1)
  assert.deepEqual(merged.a[0].sources, ['probe', 'sdk', 'sidecar'])
  assert.deepEqual(merged.a[0].data, {
    ...probe,
    ...label,
    asrFinalMs: 160,
    transcript: '查询订单',
    intentMs: 210,
    intent: 'order.query',
    playStartMs: 410,
  })
  assert.equal(merged.metrics.find((m) => m.key === 'asrLatencyMs')?.a.value, 60)
  assert.equal(merged.metrics.find((m) => m.key === 'playStartMs')?.a.value, 310)
  assert.deepEqual(await upload(), { batches: 1, added: 0, updated: 0, unchanged: 3 })
  assert.equal((await api.batch([label])).unchanged, 1)
  await assert.rejects(
    api.ingest([
      { sampleId: 'second', success: true },
      { sampleId: 'aligned', reference: '冲突' },
    ]),
    { status: 400 },
  )
  assert.deepEqual(await report(), merged)
  await reopenWorkspace()
  assert.deepEqual(await report(), merged)
  assert.equal((await api.probe(probe)).unchanged, 1)
  await operator.call('/evidence/key', { action: 'rotate' }, 403)
  await guest.call('/evidence/report?run=A', undefined, 403)
  await agent.call('/evidence/report?run=A', undefined, 403)
  assert.equal((await operator.call('/evidence/report?run=A')).run.count, 1)
  assert.ok(!JSON.stringify(await admin.call('/evidence')).includes(token))
  const raw = await fetch(baseUrl + '/report?run=A', { headers: { authorization: 'Bearer ' + token } })
  assert.equal(raw.status, 401)
  const tenant = browser(false, 'sdk-test'),
    password = credential()
  await admin.call('/tenants', { slug: 'sdk-test', name: '独立批次', password }, 201)
  await tenant.call('/auth/login', { name: 'admin', password })
  const other = (await tenant.call('/evidence')).url
  const otherKey = (await tenant.call('/evidence/key', { action: 'rotate' })).key
  const cross = createEvidenceClient({ baseUrl: other, run: 'A', token })
  await assert.rejects(cross.probe(probe), { status: 401 })
  const local = createEvidenceClient({ baseUrl: other, run: 'A', token: otherKey })
  assert.equal((await local.probe({ ...probe, userEndMs: 0 })).added, 1)
  assert.equal((await tenant.call('/evidence/report?run=A')).a[0].data.userEndMs, 0)
  assert.deepEqual(await report(), merged)
  const replacement = await admin.call('/evidence/key', { action: 'rotate' })
  await assert.rejects(api.probe(probe), { status: 401 })
  const rotated = createEvidenceClient({ baseUrl, run: 'A', token: replacement.key })
  assert.equal((await rotated.probe(probe)).unchanged, 1)
  await admin.call('/evidence/key', { action: 'disable' })
  await assert.rejects(rotated.probe(probe), { status: 401 })
  assert.equal((await local.probe({ ...probe, userEndMs: 0 })).unchanged, 1)
})
