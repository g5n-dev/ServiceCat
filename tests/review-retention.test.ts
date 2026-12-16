import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { test } from 'node:test'
import type { EvidenceReport } from '../evidence.ts'
import type { RuleHistory } from '../evidenceRules.ts'
import type { PreferenceBoard } from '../preference.ts'
import type { Review, ReviewCapacity } from '../replyChecks.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const preview = '/evidence/reviews/preview'
const run = '/evidence/reviews/run'
const vote = '/evidence/preference/vote'

async function publish(c: Client, base: string | null = null) {
  const history: RuleHistory = await c.call('/evidence/rules/publish', {
    base,
    note: '内部规则备注',
    gates: [],
    checks: [{ id: randomUUID(), name: '确认收到', type: 'includes', value: '已收到' }],
  })
  return history.versions[0].id
}

async function batch(c: Client, version: string, run: string, count = 1) {
  const { report }: { report: EvidenceReport } = await c.call('/evidence/import', {
    run,
    rows: Array.from({ length: count }, (_, i) => ({
      sampleId: '业务编号' + i,
      userText: '客户原话' + i,
      reply: run === 'A' ? '已收到' : run + '客服原文' + i,
    })),
  })
  return { run, version, revision: report.run.revision, samples: report.a.map((s) => s.id) }
}
type Batch = Awaited<ReturnType<typeof batch>>
const plan = (c: Client, b: Batch): Promise<ReviewCapacity> => c.call(preview, b)
const list = (c: Client, b: Batch): Promise<Review[]> => c.call('/evidence/reviews?run=' + b.run)
const first = (b: Batch, n = 1) => ({ ...b, samples: b.samples.slice(0, n) })
async function fill(c: Client, version: string, count: number) {
  const b = await batch(c, version, 'buffer', 100)
  for (let n = count; n > 0; n -= 100) await c.call(run, first(b, n))
  return b
}

test('预览按租户统计，运营只读汇总，不返回话术和人员信息，确认不能跨账号复用', async (t) => {
  const { admin, account, browser, guest } = await environment(t)
  const operator = await account('operator', '容量检查员')
  const version = await publish(admin)
  const a = await batch(admin, version, 'A')
  const [original]: Review[] = await operator.call(run, a)
  const saved: Review[] = await admin.call('/evidence/reviews/override', {
    id: original.id,
    status: 'pass',
    reason: '人工私有说明',
  })
  const incoming = await fill(admin, version, 499)
  await browser().call(preview, a, 401)
  for (const denied of [guest, await account('agent'), await account('customer')])
    await denied.call(preview, a, 403)
  const input = first(incoming)
  const { revision, ...impact } = await plan(operator, input)
  assert.match(revision, /^[0-9a-f]{64}$/)
  assert.deepEqual(impact, {
    limit: 500,
    used: 500,
    incoming: 1,
    evict: 1,
    manual: 1,
    ai: 0,
    documents: 0,
    voted: 0,
    votes: 0,
    groups: [{ run: 'A', version: 1, count: 1, manual: 1, ai: 0, documents: 0, voted: 0 }],
  })
  assert.deepEqual(await plan(operator, input), { ...impact, revision })
  await operator.call(preview, { ...input, retentionRevision: revision }, 400)
  await operator.call(preview, { ...input, samples: [...input.samples, ...input.samples] }, 400)
  await operator.call(preview, { ...input, version: randomUUID() }, 409)
  await operator.call(preview, { ...input, revision: randomUUID() }, 409)
  await admin.call(run, { ...input, retentionRevision: revision }, 409)
  assert.deepEqual(await list(admin, a), saved)

  const peer = browser(false, 'retention-peer')
  const auth = { name: 'admin', password: credential() }
  await admin.call('/tenants', { slug: 'retention-peer', name: '另一租户', password: auth.password }, 201)
  await peer.call('/auth/login', auth)
  const own = await batch(peer, await publish(peer), 'A')
  const empty = await plan(peer, own)
  assert.equal(empty.used, 0)
  assert.deepEqual(empty.groups, [])
  await peer.call(preview, a, 409)
  await peer.call(run, { ...own, retentionRevision: revision }, 409)
  assert.deepEqual(await list(peer, own), [])
  assert.deepEqual(await plan(operator, input), { ...impact, revision })
})

test('空余一条时可直接写入，同计数的并发确认只接受一次，旧确认不能改选样本或重放', async (t) => {
  const { admin, account } = await environment(t)
  const op = await account('operator')
  const b = await fill(admin, await publish(admin), 499)
  const input = first(b)
  const room = await plan(admin, input)
  assert.equal(room.evict, 0)
  assert.equal(room.used, 499)
  assert.equal((await admin.call(run, input)).length, 500)
  await admin.call(run, input, 409)
  await admin.call(run, { ...input, retentionRevision: room.revision }, 409)
  const old = await list(admin, b)
  const two = first(b, 2)
  const { revision, ...impact } = await plan(admin, two)
  const other = await plan(op, two)
  const confirmed = { ...two, retentionRevision: revision }
  await admin.call(run, { ...confirmed, samples: two.samples.slice().reverse() }, 409)
  await admin.call(run, { ...confirmed, samples: b.samples.slice(2, 4) }, 409)
  await admin.call(run, { ...confirmed, retentionRevision: '0'.repeat(64) }, 409)
  await admin.call(run, { ...confirmed, retentionRevision: 'not-valid' }, 400)
  assert.deepEqual(await list(admin, b), old)
  const attempts = await Promise.allSettled([
    admin.call(run, confirmed),
    op.call(run, { ...two, retentionRevision: other.revision }),
  ])
  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1)
  const rejected = attempts.find((r) => r.status === 'rejected')
  assert.equal(rejected?.reason.actual, 409)
  const updated = await list(admin, b)
  assert.equal(updated.length, 500)
  assert.deepEqual(updated.slice(2), old.slice(0, -2))
  const { revision: fresh, ...after } = await plan(admin, two)
  assert.deepEqual(after, impact)
  assert.notEqual(fresh, revision)
  await admin.call(run, confirmed, 409)
  assert.deepEqual(await list(admin, b), updated)
})

test('偏好依据只计两侧最新的常规质检，同一票只计一次，换票或另一批修订会使确认失效', async (t) => {
  const { admin, account } = await environment(t)
  const op = await account('operator')
  const version = await publish(admin)
  const a = await batch(admin, version, 'A')
  const b = await batch(admin, version, 'B')
  const c = await batch(admin, version, 'C')
  const d = await batch(admin, version, 'D')
  const current = await publish(admin, version)
  // The first A is superseded by the second. A for V2 cannot match the V1 vote.
  for (const input of [a, a, b, { ...a, version: current }, c, c, d]) await admin.call(run, input)
  const target = await fill(admin, current, 493)
  const pair = {
    run: 'A',
    other: 'B',
    version,
    revA: a.revision,
    revB: b.revision,
    a: a.samples[0],
    b: b.samples[0],
    choice: 'a',
    previous: null,
    reason: '内部投票意见',
  }
  const board: PreferenceBoard = await admin.call(vote, pair)
  await admin.call(vote, {
    ...pair,
    run: c.run,
    other: d.run,
    revA: c.revision,
    revB: d.revision,
    a: c.samples[0],
    b: d.samples[0],
  })
  const counts = async (n: number) => {
    const p = await plan(admin, first(target, n))
    return [p.voted, p.votes]
  }
  assert.deepEqual(await counts(1), [0, 0])
  assert.deepEqual(await counts(2), [1, 1])
  assert.deepEqual(await counts(3), [2, 1])
  assert.deepEqual(await counts(5), [2, 1])
  assert.deepEqual(await counts(6), [3, 2])
  assert.deepEqual(await counts(7), [4, 2])
  const input = first(target, 4)
  const before = await plan(admin, input)
  assert.deepEqual(
    before.groups.map((g) => [g.run, g.version, g.count, g.voted]),
    [
      ['A', 1, 2, 1],
      ['B', 1, 1, 1],
      ['A', 2, 1, 0],
    ],
  )
  assert.doesNotMatch(JSON.stringify(before), /内部投票意见|内部规则备注|客户原话|客服原文|业务编号/)
  await admin.call(vote, { ...pair, choice: 'b', previous: board.votes[0].id })
  const replaced = await plan(admin, input)
  assert.equal(replaced.votes, 1)
  assert.notEqual(replaced.revision, before.revision)
  await admin.call(run, { ...input, retentionRevision: before.revision }, 409)
  await op.call(vote, pair)
  assert.deepEqual(await counts(4), [2, 2])
  const two = await plan(admin, input)
  await admin.call('/evidence/import', {
    run: 'B',
    rows: [{ sampleId: '业务编号0', expectedReply: '补齐证据' }],
  })
  assert.deepEqual(await counts(2), [0, 0])
  assert.deepEqual(await counts(4), [0, 0])
  assert.deepEqual(await counts(7), [2, 1])
  await admin.call(run, { ...input, retentionRevision: two.revision }, 409)
  assert.equal((await list(admin, a)).length, 3)
})

test('计数后另一连接清理旧批次，当前预览仍用原快照，空出名额后拒绝原确认', async (t) => {
  const { admin, dir } = await environment(t)
  const version = await publish(admin)
  const a = await batch(admin, version, 'A')
  const [oldest]: Review[] = await admin.call(run, a)
  const input = first(await fill(admin, version, 499))
  const original = await plan(admin, input)
  assert.equal(original.evict, 1)
  const peer = new DatabaseSync(join(dir, 'evidence.sqlite'))
  t.after(() => peer.close())
  const get = StatementSync.prototype.get
  let removed = false
  t.mock.method(StatementSync.prototype, 'get', function (this: StatementSync, ...args: unknown[]) {
    const row = Reflect.apply(get, this, args)
    // Interleave the cleanup after counting, before listing displaced reviews.
    if (!removed && /count\(\*\).*from evidence_reviews/i.test(this.sourceSQL)) {
      peer.exec('BEGIN IMMEDIATE')
      peer.prepare('DELETE FROM evidence_reviews WHERE id=?').run(oldest.id)
      peer.prepare('DELETE FROM evidence WHERE name=?').run(a.run)
      peer.exec('COMMIT')
      removed = true
    }
    return row
  })
  assert.deepEqual(await plan(admin, input), original)
  assert.ok(removed)
  const after = await plan(admin, input)
  assert.equal(after.used, 499)
  assert.equal(after.evict, 0)
  assert.deepEqual(after.groups, [])
  await admin.call(run, { ...input, retentionRevision: original.revision }, 409)
  assert.equal((await list(admin, input)).length, 499)
  assert.equal((await admin.call(run, input)).length, 500)
})

test('另一连接在写事务开始前复核最早记录，批量提交整批拒绝并保留人工结论', async (t) => {
  const { admin, dir } = await environment(t)
  const b = await fill(admin, await publish(admin), 500)
  const oldest = (await list(admin, b)).at(-1)!
  const input = first(b, 25)
  const pending = await plan(admin, input)
  const peer = new DatabaseSync(join(dir, 'evidence.sqlite'))
  t.after(() => peer.close())
  const exec = DatabaseSync.prototype.exec
  let amended = false
  t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (!amended && sql === 'BEGIN IMMEDIATE' && this.location()?.endsWith('/evidence.sqlite')) {
      const manual = { status: 'fail', author: '另一位运营', reason: '新证据', at: Date.now() }
      const result = peer
        .prepare('UPDATE evidence_reviews SET doc=? WHERE id=?')
        .run(JSON.stringify({ ...oldest, manual }), oldest.id)
      assert.equal(result.changes, 1)
      amended = true
    }
    return exec.call(this, sql)
  })
  await admin.call(run, { ...input, retentionRevision: pending.revision }, 409)
  assert.ok(amended)
  const retained = (await list(admin, b)).at(-1)!
  assert.equal(retained.id, oldest.id)
  assert.equal(retained.manual?.status, 'fail')
  const fresh = await plan(admin, input)
  assert.equal(fresh.manual, 1)
  assert.notEqual(fresh.revision, pending.revision)
  const saved: Review[] = await admin.call(run, { ...input, retentionRevision: fresh.revision })
  assert.equal(saved.length, 500)
  assert.ok(!saved.some((r) => r.id === oldest.id))
})
