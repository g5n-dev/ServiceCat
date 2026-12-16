import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import type { ConfirmedTags, LinkedRuns, TagGroup, TagReport, TagTrace } from '../evidenceOntology.ts'
import type { Ontology } from '../ontology.ts'
import type { State } from '../shared.ts'
import { createEvidenceClient } from '../sdk/evidence.mjs'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const route = '/evidence/ontology'
const samples = [
  { sampleId: 'one', ontologyTags: ['音箱', '保修'], userText: '首条合成客户原话' },
  { sampleId: 'two', ontologyTags: '音箱', userText: '第二条合成客户原话' },
]
const read = (c: Client, run = 'A'): Promise<TagReport> => c.call(route + '?' + new URLSearchParams({ run }))
function group(report: TagReport, label = '音箱') {
  const result = report.groups.find((g) => g.label === label)
  assert.ok(result)
  return result
}
function query(r: TagReport, id: string, label = '音箱') {
  const g = group(r, label)
  return new URLSearchParams({
    run: g.run,
    sampleId: id,
    label: g.label,
    runRevision: r.runRevision,
    revision: g.revision ?? 'none',
  })
}
const get = (c: Client, params: URLSearchParams, status = 200): Promise<TagTrace> =>
  c.call(route + '/trace?' + params, undefined, status)
async function trace(c: Client, id: string, label = '音箱', run = 'A') {
  return get(c, query(await read(c, run), id, label))
}
async function setup(c: Client) {
  const graph: Ontology = await c.call('/knowledge/ontology/nodes', { type: 'product', name: '音箱' })
  const node = graph.nodes.find((n) => n.type === 'product' && n.name === '音箱')!
  const { report }: { report: EvidenceReport } = await c.call('/evidence/import', { run: 'A', rows: samples })
  const [first, second] = report.a.map((s) => s.id)
  return { first, second, node }
}
async function decide(
  c: Client,
  action: 'confirm' | 'reset' | 'ignore',
  nodeId?: string,
  sampleId?: string,
  label = '音箱',
  run = 'A',
): Promise<TagGroup> {
  const r = await read(c, run)
  const g = group(r, label)
  return c.call(route, {
    run,
    runRevision: r.runRevision,
    label: g.label,
    revision: g.revision,
    action,
    sampleId,
    nodeId,
    nodeRevision: nodeId && r.nodes.find((n) => n.id === nodeId)!.revision,
  })
}
async function sdk(c: Client) {
  const { url: baseUrl } = await c.call('/evidence')
  assert.match(baseUrl, /^http:\/\/127\.0\.0\.1:\d+\/api\/evidence$/)
  const { key: token } = await c.call('/evidence/key', { action: 'rotate' })
  return createEvidenceClient({ baseUrl, token, run: 'A' })
}
const writes = (data: TagTrace) => data.origins.filter((o) => o.changed).map((o) => o.fields)
const history = (data: TagTrace) => data.history.map((h) => [h.scope, h.action, h.by, h.nodeId])

test('同一探针先后补齐两次后再接入日志，逐次说明本样本哪些字段触发复核', async (t) => {
  const { admin } = await environment(t)
  const { first, second, node } = await setup(admin)
  await decide(admin, 'confirm', node.id)
  const client = await sdk(admin)
  await client.probe({ sampleId: 'one', asrLatencyMs: 0 })
  await client.probe({ sampleId: 'one', responseMs: 375 })
  await client.sidecar([JSON.stringify({ sampleId: 'one', success: false })])
  const report: EvidenceReport = await admin.call('/evidence/report?run=A')
  assert.deepEqual(report.a[0].sources, ['json', 'probe', 'sidecar'])
  assert.deepEqual(group(await read(admin)).pendingSampleIds, [first])
  const evidence = await trace(admin, first)
  assert.equal(evidence.reason, 'changed')
  assert.deepEqual(
    evidence.origins.map((o) => [o.source, o.changed]),
    [
      ['sidecar', true],
      ['probe', true],
      ['probe', true],
      ['json', false],
    ],
  )
  assert.deepEqual(writes(evidence), [['success'], ['responseMs'], ['asrLatencyMs']])
  for (const [i, o] of evidence.origins.entries()) {
    assert.ok(o.at > 0 && Number.isInteger(o.seq))
    if (i) assert.ok(o.seq < evidence.origins[i - 1].seq)
  }
  assert.deepEqual(evidence.origins[3].tags, [0, 1])
  assert.deepEqual(history(evidence), [['default', 'confirm', 'admin', node.id]])
  assert.doesNotMatch(JSON.stringify(evidence), /合成客户原话/)
  const untouched = await trace(admin, second)
  assert.equal(untouched.reason, 'current')
  assert.equal(untouched.origins.length, 1)
  assert.deepEqual(writes(untouched), [])
  assert.equal((await client.batch([{ sampleId: 'one', success: false, responseMs: 375 }])).unchanged, 1)
  assert.deepEqual(await trace(admin, first), evidence)
})

test('区分追加样本、已有样本补标签和补其他观测；同一次写入只标记真实新增标签位置', async (t) => {
  const { admin } = await environment(t)
  const { second, node } = await setup(admin)
  await decide(admin, 'confirm', node.id)
  await decide(admin, 'ignore', undefined, undefined, '保修')
  const { report }: { report: EvidenceReport } = await admin.call('/evidence/import', {
    run: 'A',
    rows: [
      { sampleId: 'two', ontologyTags: ['音箱', '保修', '音箱', '待确认'], responseMs: 0 },
      { sampleId: 'three', ontologyTags: ['保修', '音箱'], responseMs: 200 },
    ],
  })
  const added = report.a.find((s) => s.data.sampleId === 'three')!.id
  const next = await trace(admin, added)
  assert.equal(next.reason, 'new-sample')
  assert.equal(next.origins.length, 1)
  assert.equal(next.origins[0].changed, true)
  assert.deepEqual(next.origins[0].tags, [0, 1])
  assert.equal(next.origins[0].created, true)
  const label = await trace(admin, second, '保修')
  assert.equal(label.reason, 'new-label')
  assert.deepEqual(
    label.origins.map((o) => o.tags),
    [[1, 2], [0]],
  )
  assert.deepEqual(
    label.origins.map((o) => o.changed),
    [true, false],
  )
  assert.deepEqual([...label.origins[0].fields].sort(), ['ontologyTags', 'responseMs'])
  const original = await trace(admin, second)
  assert.equal(original.reason, 'changed')
  assert.deepEqual(original.origins, label.origins)
  const unknown = await trace(admin, second, '待确认')
  assert.equal(unknown.reason, 'unreviewed')
  assert.deepEqual(unknown.history, [])
  assert.deepEqual(writes(unknown), [])
  assert.doesNotMatch(JSON.stringify(unknown), /待确认|合成客户原话/)
})

test('单条例外使用独立变更基线，批次复核不覆盖例外；恢复跟随后保留操作人、范围和撤销历史', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const { first, second, node } = await setup(admin)
  await decide(admin, 'confirm', node.id)
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'one', responseMs: 350 }] })
  const ignored = await decide(operator, 'ignore', undefined, first)
  const fresh = await trace(operator, first)
  assert.equal(fresh.reason, 'current')
  assert.deepEqual(writes(fresh), [])
  assert.equal(fresh.history[0].at, ignored.overrides![0].at)
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'one', success: false }] })
  await decide(admin, 'confirm', node.id)
  const stale = await trace(admin, first)
  assert.equal(stale.reason, 'changed')
  assert.deepEqual(writes(stale), [['success']])
  const outer = await trace(admin, second)
  assert.equal(outer.reason, 'current')
  assert.deepEqual(history(outer), [
    ['default', 'confirm', 'admin', node.id],
    ['default', 'confirm', 'admin', node.id],
  ])
  await decide(operator, 'reset', undefined, first)
  const inherited = await trace(admin, first)
  assert.equal(inherited.reason, 'current')
  assert.deepEqual(writes(inherited), [])
  assert.deepEqual(history(inherited), [
    ['sample', 'reset', 'operator', undefined],
    ['default', 'confirm', 'admin', node.id],
    ['sample', 'ignore', 'operator', undefined],
    ['default', 'confirm', 'admin', node.id],
  ])
  assert.deepEqual(await trace(admin, second), outer)
  await decide(admin, 'reset')
  const reset = await trace(admin, first)
  assert.equal(reset.reason, 'unreviewed')
  assert.deepEqual(writes(reset), [])
  assert.deepEqual(history(reset)[0], ['default', 'reset', 'admin', undefined])
  assert.deepEqual(reset.history.slice(1), inherited.history)
})

test('重放、预览、整批冲突和失败的旧处置均不新增追踪条目或改变复核基线', async (t) => {
  const { admin } = await environment(t)
  const { first, node } = await setup(admin)
  const old = await read(admin)
  await decide(admin, 'confirm', node.id)
  const before = await trace(admin, first)
  const extra = { sampleId: 'one', responseMs: 111, ontologyTags: '预览新增' }
  const payload = { run: 'A', rows: [extra] }
  const preview = await admin.call('/evidence/preview', payload)
  assert.equal(preview.updated, 1)
  assert.deepEqual(await trace(admin, first), before)
  const mixed = { run: 'A', rows: [extra, { sampleId: 'two', userText: '与原样本冲突' }] }
  assert.ok((await admin.call('/evidence/preview', mixed)).errors.length)
  await admin.call('/evidence/import', mixed, 409)
  await admin.call(
    route,
    { run: 'A', label: '音箱', runRevision: old.runRevision, revision: null, action: 'ignore' },
    409,
  )
  assert.equal((await admin.call('/evidence/import', { run: 'A', rows: samples })).unchanged, 2)
  assert.deepEqual(await trace(admin, first), before)
  await admin.call('/evidence/import', payload)
  const updated = await trace(admin, first)
  assert.deepEqual(updated.origins.slice(1), before.origins)
  assert.equal(updated.origins[0].changed, true)
  assert.deepEqual(updated.origins[0].tags, [2])
  assert.deepEqual(updated.history, before.history)
})

test('标签、样本、批次和租户分别隔离，坐席与客户不可读取，缺参数、错配和过期版本均被拒绝', async (t) => {
  const { admin, account, guest, browser } = await environment(t)
  const { first, second, node } = await setup(admin)
  const initial = await read(admin)
  const pending = query(initial, first)
  assert.equal(pending.get('revision'), 'none')
  const empty = await get(admin, pending)
  assert.equal(empty.reason, 'unreviewed')
  assert.deepEqual(empty.history, [])
  for (const key of pending.keys()) {
    const invalid = new URLSearchParams(pending)
    invalid.delete(key)
    await get(admin, invalid, 400)
  }
  await get(browser(), pending, 401)
  for (const c of [guest, await account('agent'), await account('customer')]) await get(c, pending, 403)
  await get(admin, query(initial, second, '保修'), 400)
  const missing = new URLSearchParams(pending)
  missing.set('label', '未导入标签')
  await get(admin, missing, 400)
  await decide(admin, 'confirm', node.id, first)
  await get(admin, pending, 409)
  const current = query(await read(admin), first)
  const peer = browser(false, 'sonic')
  const login = { name: 'admin', password: credential() }
  await admin.call('/tenants', { slug: 'sonic', name: '音响门店', password: login.password }, 201)
  await peer.call('/auth/login', login)
  const theirs = await setup(peer)
  await get(peer, query(await read(peer), first), 400)
  assert.deepEqual((await trace(peer, theirs.first)).history, [])
  const { report: b }: { report: EvidenceReport } = await admin.call('/evidence/import', {
    run: 'B',
    rows: samples,
  })
  await get(admin, query(await read(admin, 'B'), first), 400)
  await decide(admin, 'ignore', undefined, undefined, '音箱', 'B')
  const other = await trace(admin, b.a[0].id, '音箱', 'B')
  assert.deepEqual(history(other), [['default', 'ignore', 'admin', undefined]])
  assert.deepEqual(history(await get(admin, current)), [['sample', 'confirm', 'admin', node.id]])
  assert.deepEqual((await trace(admin, first, '保修')).history, [])
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'two', success: true }] })
  await get(admin, current, 409)
  assert.deepEqual(await trace(admin, b.a[0].id, '音箱', 'B'), other)
})

test('自定义数值、合成本机声学结果和工作台绑定可分别追溯，仅传字段名，不复制原始内容', async (t) => {
  const { admin, guest } = await environment(t)
  const { first, node } = await setup(admin)
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + sessionId + '/messages', { text: samples[0].userText })
  const state: State = await admin.call('/state')
  const turnId = state.sessions.find((s) => s.id === sessionId)!.messages.find((m) => m.role === 'user')!.id
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'one', sessionId, turnId }] })
  await decide(admin, 'confirm', node.id)
  const previous = process.env.SERVICECAT_VOICE_PORT
  const mock = createServer((req, res) => {
    req.resume()
    res.end(
      JSON.stringify({
        durationMs: 3012,
        channels: 'mixed',
        rmsDbfs: -31,
        peakDbfs: -12,
        silencePct: 2,
        clippingPct: 0,
        segments: 1,
      }),
    )
  }).listen(0, '127.0.0.1')
  await once(mock, 'listening')
  t.after(() => {
    mock.closeAllConnections()
    mock.close()
    if (previous === undefined) delete process.env.SERVICECAT_VOICE_PORT
    else process.env.SERVICECAT_VOICE_PORT = previous
  })
  const addr = mock.address()
  assert.ok(addr && typeof addr !== 'string')
  process.env.SERVICECAT_VOICE_PORT = String(addr.port)
  const audio = { run: 'A', audio: { sampleId: 'one', data: 'AQID', channels: 'mixed' } }
  await admin.call('/evidence/import', audio)
  assert.equal((await admin.call('/evidence/import', audio)).unchanged, 1)
  await admin.call('/evidence/import', {
    run: 'A',
    content: 'sampleId,noise\none,-97.25',
    profile: {
      format: 'csv',
      custom: [{ key: 'snr', column: 'noise', layer: '音频', unit: 'dB', direction: 'higher' }],
    },
  })
  await admin.call('/evidence/sessions', { run: 'A', sessionId })
  const lineage = await trace(admin, first)
  assert.equal(lineage.reason, 'changed')
  const changes = lineage.origins.filter((o) => o.changed)
  assert.deepEqual(
    changes.map((o) => o.source),
    ['studio', 'csv', 'audio'],
  )
  assert.ok(changes[0].fields.includes('local'))
  assert.deepEqual(changes[1].fields, ['custom.snr'])
  assert.deepEqual(changes[2].fields, ['voice'])
  const payload = JSON.stringify(lineage)
  assert.doesNotMatch(payload, /合成客户原话|-97\.25|AQID|fileHash/)
  assert.ok(!payload.includes(sessionId) && !payload.includes(turnId))
})

test('实体变更和删除与样本变更分开解释，重启保留历史，移除后同名重建不继承旧结论', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const { first, second, node } = await setup(admin)
  await decide(admin, 'ignore')
  await decide(admin, 'confirm', node.id, first)
  const path = '/knowledge/ontology/nodes/' + node.id
  const graph: Ontology = await admin.call(
    path,
    { name: '新版音箱', type: node.type, revision: node.revision },
    200,
    'PUT',
  )
  const renamed = graph.nodes.find((n) => n.id === node.id)!
  const changed = await trace(admin, first)
  assert.equal(changed.reason, 'entity')
  assert.deepEqual(writes(changed), [])
  assert.equal((await trace(admin, second)).reason, 'current')
  await admin.call(path, { revision: renamed.revision }, 200, 'DELETE')
  await reopenWorkspace()
  assert.deepEqual(await trace(admin, first), changed)
  const old = await read(admin)
  await admin.call('/evidence/remove', { run: 'A', revision: old.runRevision })
  const { report }: { report: EvidenceReport } = await admin.call('/evidence/import', {
    run: 'A',
    rows: samples,
  })
  const next = report.a[0].id
  assert.notEqual(next, first)
  await get(admin, query(await read(admin), first), 400)
  const fresh = await trace(admin, next)
  assert.equal(fresh.reason, 'unreviewed')
  assert.deepEqual(fresh.history, [])
  assert.equal(fresh.origins.length, 1)
  assert.equal(fresh.origins[0].created, true)
  assert.deepEqual(writes(fresh), [])
})

test('最多返回最近二十项相关操作，其他样本的处置不能加入本样本的历史', async (t) => {
  const { admin, account } = await environment(t)
  const { first, second, node } = await setup(admin)
  const operator = await account('operator')
  const expected: unknown[][] = []
  for (let i = 0; i < 22; i++) {
    const action = i % 3 === 0 ? 'confirm' : 'ignore'
    const target = action === 'confirm' ? node.id : undefined
    const single = i % 2 === 1
    await decide(single ? operator : admin, action, target, single ? first : undefined)
    expected.unshift([single ? 'sample' : 'default', action, single ? 'operator' : 'admin', target])
  }
  await decide(admin, 'ignore', undefined, second)
  const mine = await trace(admin, first)
  assert.deepEqual(history(mine), expected.slice(0, 20))
  assert.ok(mine.history.every((h, i) => h.at > 0 && (!i || h.at <= mine.history[i - 1].at)))
  const sibling = await trace(admin, second)
  assert.deepEqual(history(sibling), [
    ['sample', 'ignore', 'admin', undefined],
    ...expected.filter(([scope]) => scope === 'default'),
  ])
})

function accept(r: TagReport, sampleId: string) {
  const { run, label, revision } = group(r)
  return { run, runRevision: r.runRevision, label, revision, sampleId, action: 'accept' }
}
async function verifyLinks(c: Client, nodeId: string, sampleIds: string[]) {
  const view: ConfirmedTags = await c.call(route + '?run=A&view=confirmed')
  const links: LinkedRuns = await c.call(route + '/links?nodeId=' + nodeId)
  assert.deepEqual(view.nodes.find((n) => n.id === nodeId)?.sampleIds.sort() ?? [], [...sampleIds].sort())
  assert.deepEqual(
    links.runs,
    sampleIds.length
      ? [{ run: 'A', count: sampleIds.length, labels: ['音箱'], revision: view.runRevision }]
      : [],
  )
}

test('单条沿用默认确认只恢复所选样本，保留其他待审项，重启后按各自的复核时间追踪变化', async (t) => {
  const { admin, account, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const { first, second, node } = await setup(admin)
  const saved = await decide(admin, 'confirm', node.id)
  await admin.call('/evidence/import', {
    run: 'A',
    rows: [
      { sampleId: 'one', responseMs: 450 },
      { sampleId: 'two', success: false },
    ],
  })
  const before = await read(operator)
  assert.deepEqual(group(before).pendingSampleIds, [first, second])
  const sibling = await trace(admin, second)
  assert.deepEqual(writes(sibling), [['success']])
  await verifyLinks(admin, node.id, [])
  const accepted: TagGroup = await operator.call(route, accept(before, first))
  assert.notEqual(accepted.revision, group(before).revision)
  assert.equal(accepted.status, 'confirmed')
  assert.equal(accepted.nodeId, node.id)
  assert.equal(accepted.by, saved.by)
  assert.equal(accepted.overrides, undefined)
  assert.deepEqual(accepted.pendingSampleIds, [second])
  await operator.call(route, accept(before, second), 409)
  await get(admin, query(before, first), 409)
  await verifyLinks(operator, node.id, [first])
  const reviewed = await trace(operator, first)
  assert.equal(reviewed.reason, 'current')
  assert.deepEqual(writes(reviewed), [])
  assert.deepEqual(history(reviewed), [
    ['sample', 'accept', 'operator', node.id],
    ['default', 'confirm', 'admin', node.id],
  ])
  assert.deepEqual(await trace(admin, second), sibling)
  await reopenWorkspace()
  assert.deepEqual(group(await read(admin)), accepted)
  assert.deepEqual(await trace(operator, first), reviewed)
  await verifyLinks(admin, node.id, [first])
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'one', asrLatencyMs: 0 }] })
  const changed = await trace(admin, first)
  assert.equal(changed.reason, 'changed')
  assert.deepEqual(writes(changed), [['asrLatencyMs']])
  await verifyLinks(admin, node.id, [])
  await admin.call(route, accept(await read(admin), second))
  assert.deepEqual(await trace(admin, first), changed)
  await verifyLinks(admin, node.id, [second])
  const both: TagGroup = await operator.call(route, accept(await read(operator), first))
  assert.equal(both.pendingSampleIds, undefined)
  assert.equal(both.overrides, undefined)
  assert.deepEqual(writes(await trace(admin, first)), [])
  await verifyLinks(admin, node.id, [first, second])
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'one', taskSuccess: true }] })
  assert.deepEqual(writes(await trace(admin, first)), [['taskSuccess']])
  await decide(admin, 'ignore')
  assert.deepEqual(writes(await trace(admin, first)), [])
  await verifyLinks(admin, node.id, [])
})

test('新增样本沿用默认忽略后不产生例外，后续改绑、撤销默认时随整组变化', async (t) => {
  const { admin } = await environment(t)
  const { first, second, node } = await setup(admin)
  await decide(admin, 'ignore')
  const { report }: { report: EvidenceReport } = await admin.call('/evidence/import', {
    run: 'A',
    rows: [{ sampleId: 'third', ontologyTags: '音箱', success: true }],
  })
  const added = report.a.find((s) => s.data.sampleId === 'third')!.id
  assert.equal((await trace(admin, added)).reason, 'new-sample')
  const ignored: TagGroup = await admin.call(route, accept(await read(admin), added))
  assert.equal(ignored.status, 'ignored')
  assert.equal(ignored.pendingSampleIds, undefined)
  assert.equal(ignored.overrides, undefined)
  const reviewed = await trace(admin, added)
  assert.equal(reviewed.reason, 'current')
  assert.deepEqual(writes(reviewed), [])
  assert.deepEqual(history(reviewed)[0], ['sample', 'accept', 'admin', undefined])
  assert.ok(!Object.hasOwn(reviewed.history[0], 'nodeId'))
  await verifyLinks(admin, node.id, [])
  await decide(admin, 'confirm', node.id)
  await verifyLinks(admin, node.id, [first, second, added])
  await decide(admin, 'reset')
  const reset = await trace(admin, added)
  assert.equal(reset.reason, 'unreviewed')
  assert.deepEqual(history(reset).slice(0, 3), [
    ['default', 'reset', 'admin', undefined],
    ['default', 'confirm', 'admin', node.id],
    ['sample', 'accept', 'admin', undefined],
  ])
  await verifyLinks(admin, node.id, [])
})

test('沿用默认拒绝缺参数、指定实体、过期版本、未授权和重复复核，不增加历史', async (t) => {
  const { admin, account, guest } = await environment(t)
  const { first, node } = await setup(admin)
  await admin.call(route, accept(await read(admin), first), 409)
  await decide(admin, 'confirm', node.id)
  const initial = await read(admin)
  await admin.call(route, accept(initial, first), 409)
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'one', success: false }] })
  const current = await read(admin)
  const body = accept(current, first)
  const pending = await trace(admin, first)
  await admin.call(route, accept(initial, first), 409)
  for (const field of ['run', 'label', 'sampleId', 'revision', 'runRevision']) {
    await admin.call(route, { ...body, [field]: undefined }, 400)
  }
  const nodeRevision = current.nodes.find((n) => n.id === node.id)!.revision
  for (const extra of [{ nodeId: node.id }, { nodeRevision }, { nodeId: node.id, nodeRevision }])
    await admin.call(route, { ...body, ...extra }, 400)
  for (const user of [guest, await account('agent'), await account('customer')])
    await user.call(route, body, 403)
  assert.deepEqual(await trace(admin, first), pending)
  await admin.call(route, body)
  const after = await trace(admin, first)
  await admin.call(route, accept(await read(admin), first), 409)
  assert.deepEqual(await trace(admin, first), after)
})

test('存有例外、失效例外、实体已变更或无默认时不能绕过复核；撤销例外后可沿用有效默认', async (t) => {
  const { admin } = await environment(t)
  const { first, second, node } = await setup(admin)
  await decide(admin, 'confirm', node.id)
  await admin.call('/evidence/import', { run: 'A', rows: [{ sampleId: 'one', responseMs: 210 }] })
  await decide(admin, 'ignore', undefined, first)
  const refused = async (id: string) => {
    const current = await read(admin)
    const before = await trace(admin, id)
    await admin.call(route, accept(current, id), 409)
    assert.deepEqual(group(await read(admin)), group(current))
    assert.deepEqual(await trace(admin, id), before)
  }
  await refused(first)
  await admin.call('/evidence/import', {
    run: 'A',
    rows: [
      { sampleId: 'one', success: true },
      { sampleId: 'two', success: false },
    ],
  })
  assert.equal((await trace(admin, first)).reason, 'changed')
  await refused(first)
  await decide(admin, 'reset', undefined, first)
  await admin.call(route, accept(await read(admin), first))
  await verifyLinks(admin, node.id, [first])
  await admin.call(
    '/knowledge/ontology/nodes/' + node.id,
    { type: node.type, name: '更新音箱', revision: node.revision },
    200,
    'PUT',
  )
  assert.equal((await trace(admin, second)).reason, 'entity')
  await refused(second)
  await decide(admin, 'reset')
  await refused(second)
})
