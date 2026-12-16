import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { EvidenceReport, EvidenceRow } from '../evidence.ts'
import type { RuleHistory } from '../evidenceRules.ts'
import { difference, type Choice, type PreferenceBoard } from '../preference.ts'
import type { ReplyCheck, Review } from '../replyChecks.ts'
import { credential, environment } from './httpFixture.ts'

const base = '/evidence/preference'
const cast = base + '/vote'
const train = base + '/train'
const release = base + '/release'
type Client = Awaited<ReturnType<typeof environment>>['admin']
type Pair = { a: string; b: string }
type Scope = { run: string; other: string; version: string; revA: string; revB: string }
const checks: ReplyCheck[] = ['准确', '简洁'].map((value) => ({
  type: 'includes',
  id: randomUUID(),
  name: value,
  value,
}))
async function publish(actor: Client, previous: string | null = null, items = checks) {
  const history: RuleHistory = await actor.call('/evidence/rules/publish', {
    base: previous,
    checks: items,
    gates: [],
    note: '偏好测试',
  })
  return history.versions[0].id
}
const row = (n: number, reply = '准确'): EvidenceRow => ({
  sampleId: 'pair' + n,
  userText: '问题' + n,
  reply,
})
async function batches(
  actor: Client,
  version: string,
  rows: EvidenceRow[],
  otherRows: EvidenceRow[] = rows.map((r) => ({ ...r, reply: '简洁' })),
  run = 'A',
  other = 'B',
) {
  await actor.call('/evidence/import', { run, rows })
  await actor.call('/evidence/import', { run: other, rows: otherRows })
  const report: EvidenceReport = await actor.call('/evidence/report?run=' + run + '&other=' + other)
  const scope = { run, other, version, revA: report.run.revision, revB: report.other!.revision }
  const pairs = report.a.map((x, i) => ({ a: x.id, b: report.b[i].id }))
  return { scope, pairs, report }
}
const view = (actor: Client, scope: Scope): Promise<PreferenceBoard> => actor.call(base, scope)
const vote = (scope: Scope, pair: Pair, choice: Choice = 'a', previous: string | null = null) => ({
  ...scope,
  ...pair,
  choice,
  previous,
  reason: '按标准判定',
})
const flip = (s: Scope) => ({ ...s, run: s.other, other: s.run, revA: s.revB, revB: s.revA })
const params = (s: Scope, b: PreferenceBoard) => ({
  ...s,
  fingerprint: b.fingerprint,
  minTrain: 3,
  minTest: 2,
  target: 100,
})
const counts = (board: PreferenceBoard) => [board.train, board.test, board.excluded]
async function annotate(actor: Client, scope: Scope, pairs: Pair[], choices: Choice[] = []) {
  for (const [i, pair] of pairs.entries()) await actor.call(cast, vote(scope, pair, choices[i]))
  return view(actor, scope)
}

test('偏好仅接受当前配对中的同题异答，过滤缺失、等价、预期意图冲突及拼接样本', async (t) => {
  const { admin } = await environment(t)
  const version = await publish(admin)
  const a = Array.from({ length: 8 }, (_, i) => row(i))
  const b = a.map((r) => ({ ...r, reply: '简洁' }))
  a[0].userText = '问 题０'
  b[1].userText = '无关原话'
  b[2].reply = '准　确'
  a[3].expectedIntent = '物流'
  b[3].expectedIntent = '退款'
  delete a[4].reply
  for (const i of [5, 6, 7]) {
    delete a[i].userText
    delete b[i].userText
  }
  a[6].reference = '核验订单'
  b[6].transcript = '核验订单'
  a[7].transcript = 'ＱＡ  Test'
  b[7].transcript = 'qa test'
  const { scope, pairs } = await batches(admin, version, a, b)
  const initial = await view(admin, scope)
  assert.equal(initial.total, 3)
  assert.deepEqual(initial.votes, [])
  for (const i of [1, 2, 3, 4, 5]) await admin.call(cast, vote(scope, pairs[i]), 409)
  await admin.call(cast, vote(scope, { a: pairs[0].a, b: pairs[6].b }), 409)
  await admin.call(cast, vote(scope, { a: pairs[7].b, b: pairs[7].a }), 409)
  await admin.call(base, { ...scope, other: scope.run }, 400)
  await admin.call(base, { ...scope, revB: randomUUID() }, 409)
  await admin.call(base, { ...scope, version: randomUUID() }, 409)
  assert.deepEqual(await view(admin, scope), initial)
  const board = await annotate(admin, scope, [pairs[0], pairs[6], pairs[7]])
  assert.equal(board.votes.length, 3)
  assert.equal(board.train + board.test, 3)
  assert.doesNotMatch(JSON.stringify(board), /问题|核验订单|准确|简洁/)
})

test('个人投票幂等防覆盖，交换两批次时翻转方向，多标注员分歧、平票与双败不能充当有效偏好', async (t) => {
  const { admin, account } = await environment(t)
  const op = await account('operator')
  const second = await account('operator', 'second')
  const {
    scope,
    pairs: [p],
  } = await batches(admin, await publish(admin), [row(0)])
  const first = vote(scope, p)
  const board: PreferenceBoard = await admin.call(cast, first)
  const original = board.votes[0]
  assert.equal(original.mine, true)
  assert.deepEqual(counts(board), [1, 0, 0])
  await admin.call(cast, first, 409)
  await admin.call(cast, { ...first, choice: 'b' }, 409)
  await op.call(cast, { ...first, previous: original.id }, 409)
  assert.deepEqual(await view(admin, scope), board)
  const swapped = flip(scope)
  const pair = { a: p.b, b: p.a }
  assert.deepEqual((await view(op, swapped)).votes, [{ ...original, ...pair, choice: 'b', mine: false }])
  const split: PreferenceBoard = await op.call(cast, vote(swapped, pair, 'a'))
  assert.deepEqual(counts(split), [0, 0, 1])
  assert.equal(split.votes.filter((v) => v.mine).length, 1)
  const decisive: PreferenceBoard = await second.call(cast, first)
  assert.deepEqual(counts(decisive), [1, 0, 0])
  assert.equal(decisive.votes.length, 3)
  assert.deepEqual(
    decisive.votes.map((v) => v.choice),
    ['a', 'b', 'a'],
  )
  const changed: PreferenceBoard = await admin.call(cast, vote(swapped, pair, 'a', original.id))
  assert.equal(changed.votes.length, 3)
  assert.equal(changed.votes[0].mine, true)
  assert.notEqual(changed.votes[0].id, original.id)
  await admin.call(cast, vote(scope, p, 'tie', original.id), 409)
  const tie: PreferenceBoard = await admin.call(cast, vote(scope, p, 'tie', changed.votes[0].id))
  assert.deepEqual(counts(tie), [0, 0, 1])
  const neither: PreferenceBoard = await admin.call(cast, vote(scope, p, 'neither', tie.votes[0].id))
  assert.deepEqual(counts(neither), [0, 0, 1])
  assert.equal((await view(admin, swapped)).votes[0].choice, 'neither')
  assert.equal(neither.votes.length, 3)
})

test('投票严格绑定租户、样本修订和质检版本，不能伪造作者或跨角色发布', async (t) => {
  const { admin, account, guest, browser } = await environment(t)
  const version = await publish(admin)
  const {
    scope,
    pairs: [pair],
  } = await batches(admin, version, [row(1)])
  const body = vote(scope, pair)
  for (const user of [guest, await account('agent')]) {
    for (const endpoint of [base, cast, train, release]) await user.call(endpoint, body, 403)
  }
  await browser().call(base, scope, 401)
  const op = await account('operator')
  await op.call(release, { ...scope, id: null, previous: null }, 403)
  for (const invalid of [
    { author: 'admin' },
    { reviewer: 'another' },
    { choice: 'all' },
    { reason: 'a\nb' },
    { reason: 'x'.repeat(181) },
    { previous: undefined },
  ]) {
    await op.call(cast, { ...body, ...invalid }, 400)
  }
  const original: PreferenceBoard = await op.call(cast, body)
  assert.equal(original.votes[0].author, 'operator')
  assert.equal((await view(admin, scope)).votes[0].mine, false)
  const v2 = await publish(admin, version)
  const fresh = { ...scope, version: v2 }
  assert.deepEqual((await view(op, fresh)).votes, [])
  await op.call(cast, vote(fresh, pair, 'b'))
  assert.deepEqual(await view(op, scope), original)
  const disabled = await publish(
    admin,
    v2,
    checks.map((c) => ({ ...c, enabled: false })),
  )
  await admin.call(base, { ...scope, version: disabled }, 400)
  const tenant = browser(false, 'peer')
  const password = credential()
  await admin.call('/tenants', { slug: 'peer', name: '独立企业', password }, 201)
  await tenant.call('/auth/login', { name: 'admin', password })
  const own = await batches(tenant, await publish(tenant), [row(1)])
  await tenant.call(base, scope, 409)
  await tenant.call(base, { ...own.scope, version }, 409)
  await tenant.call(cast, vote(own.scope, pair), 409)
  assert.deepEqual((await view(tenant, own.scope)).votes, [])
  const update = await admin.call('/evidence/import', {
    run: scope.run,
    rows: [{ sampleId: 'pair1', success: true }],
  })
  await op.call(base, scope, 409)
  await op.call(cast, body, 409)
  assert.deepEqual((await view(op, { ...scope, revA: update.report.run.revision })).votes, [])
})

// These are fixed examples from the stable SHA-256 question split. Keeping
// them explicit catches accidentally grouping by row id, run or answer.
const questions = [0, 1, 2, 11, 18, 19, 20]
test('同题只保留一份偏好，互相矛盾或缺少有效检查差异的样本不能计入训练或留出', async (t) => {
  const { admin } = await environment(t)
  const version = await publish(admin)
  const left = questions.map((n) => row(n))
  left.push(
    { ...row(101), userText: '问 题 ０' },
    { ...row(102, '简洁'), userText: '问　题１１' },
    { ...row(103), userText: '问题１８' },
    row(104, '另一条回答'),
  )
  const right = left.map((x) => ({
    ...x,
    reply: x.sampleId === 'pair102' ? '准确' : x.sampleId === 'pair104' ? '没有差异' : '简洁',
  }))
  const { scope, pairs } = await batches(admin, version, left, right)
  const initial = await annotate(admin, scope, pairs.slice(0, 7))
  assert.deepEqual(counts(initial), [3, 4, 0])
  const stale = params(scope, initial)
  const final = await annotate(admin, scope, pairs.slice(7), ['a', 'b', 'b', 'a'])
  assert.deepEqual(counts(final), [3, 3, 5])
  assert.equal(final.votes.length, 11)
  await admin.call(train, stale, 409)
  const args = params(scope, final)
  for (const invalid of [
    { minTrain: 2 },
    { minTest: 1 },
    { target: 49 },
    { target: 101 },
    { target: 90.5 },
    { minTrain: 4 },
    { minTest: 4 },
    { weights: [1, 1] },
  ])
    await admin.call(train, { ...args, ...invalid }, 400)
  assert.deepEqual(await view(admin, scope), final)
  const board: PreferenceBoard = await admin.call(train, args)
  const model = board.models[0]
  assert.equal(model.train, 3)
  assert.equal(model.test, 3)
  assert.equal(model.accuracy, 100)
  assert.equal(model.baseline, 0)
  assert.deepEqual(
    model.weights.map((x) => x > 0),
    [true, false],
  )
  const reverse = await view(admin, flip(scope))
  assert.deepEqual(counts(reverse), [3, 3, 5])
  const again: PreferenceBoard = await admin.call(train, params(flip(scope), reverse))
  assert.deepEqual(again.models[0].weights, model.weights)
  assert.equal(again.models[0].accuracy, 100)
})

test('未评分、不适用、停用或单边缺失的检查均不贡献正负偏好', async (t) => {
  const { admin } = await environment(t)
  const criteria: ReplyCheck[] = [
    ...checks,
    { ...checks[0], id: randomUUID(), whenIntent: '售后' },
    { ...checks[0], id: randomUUID(), enabled: false },
    { ...checks[1], id: randomUUID(), type: 'reference', value: '' },
    { ...checks[1], id: randomUUID(), type: 'ai', threshold: 80 },
  ]
  const version = await publish(admin, null, criteria)
  const { report } = await batches(
    admin,
    version,
    [{ ...row(0), intent: '售后', expectedReply: '准确' }],
    [{ ...row(0, '简洁'), intent: '售前' }],
  )
  const [x, y] = [report.a[0], report.b[0]]
  assert.deepEqual(difference(criteria, x, y, new Map()), [1, -1, 0, 0, 0, 0])
  const reviews = new Map<string, Review>()
  for (const [sample, run, status] of [
    [x, 'A', 'pass'],
    [y, 'B', 'fail'],
  ] as const) {
    reviews.set(sample.id, {
      sample: sample.id,
      version,
      run,
      author: '标注员',
      revision: randomUUID(),
      id: randomUUID(),
      at: Date.now(),
      findings: criteria.map((c) => ({ id: c.id, status, reason: '评分' })),
    })
    const values = difference(criteria, x, y, reviews)
    assert.equal(values[3], 0)
    assert.equal(values[5], reviews.size === 1 ? 0 : 1)
  }
})

test('最低准确率、等权基线和当前线上效果各自独立约束发布', async (t) => {
  const { admin } = await environment(t)
  const version = await publish(admin, null, [
    ...checks,
    { ...checks[0], id: randomUUID(), name: '清晰', value: '清晰' },
  ])
  const rows = questions.map((n) => row(n))
  const { scope, pairs } = await batches(admin, version, rows)
  const reviewed = await annotate(admin, scope, pairs, ['a', 'a', 'a', 'a', 'a', 'a', 'b'])
  const strict: PreferenceBoard = await admin.call(train, { ...params(scope, reviewed), target: 76 })
  const candidate = strict.models[0]
  assert.equal(candidate.accuracy, 75)
  assert.equal(candidate.eligible, false)
  await admin.call(release, { ...scope, id: candidate.id, previous: null }, 400)
  const passed: PreferenceBoard = await admin.call(train, { ...params(scope, strict), target: 75 })
  assert.equal(passed.models[0].eligible, true)
  const selected = { ...scope, id: passed.models[0].id, previous: null }
  const live: PreferenceBoard = await admin.call(release, selected)
  assert.notEqual(live.fingerprint, passed.fingerprint)
  await admin.call(train, params(scope, passed), 409)
  // The live model values accuracy and the challenger values concision.
  // A wins all four holdouts on accuracy, two on concision and two on the
  // equal-weight baseline. Only the live-model safeguard should block it.
  const challenger = await batches(
    admin,
    version,
    rows.map((x, i) => ({ ...x, reply: i < 3 ? '简洁' : i < 5 ? '准确且简洁' : '准确' })),
    rows.map((x, i) => ({ ...x, reply: i < 3 ? '准确' : '清晰' })),
    'C',
    'D',
  )
  const board = await annotate(admin, challenger.scope, challenger.pairs)
  assert.deepEqual(
    challenger.pairs.map((p) => board.choices[p.a]),
    ['b', 'b', 'b', 'a', 'a', 'a', 'a'],
  )
  const lower: PreferenceBoard = await admin.call(train, { ...params(challenger.scope, board), target: 50 })
  assert.equal(lower.models[0].accuracy, 50)
  assert.equal(lower.models[0].baseline, 50)
  assert.equal(lower.models[0].eligible, false)
  assert.equal(lower.models.find((m) => m.active)?.id, selected.id)
  await admin.call(release, { ...scope, id: null, previous: selected.id })
  const baseline = await batches(
    admin,
    version,
    rows.map((x, i) => (i < 5 ? x : { ...x, reply: '未命中' })),
    rows.map((x, i) => ({ ...x, reply: i >= 3 && i < 5 ? '未命中' : '简洁' })),
    'E',
    'F',
  )
  const graded = await annotate(admin, baseline.scope, baseline.pairs, ['a', 'a', 'a', 'a', 'a', 'b', 'b'])
  const blocked: PreferenceBoard = await admin.call(train, { ...params(baseline.scope, graded), target: 50 })
  assert.equal(blocked.models[0].accuracy, 50)
  assert.equal(blocked.models[0].baseline, 100)
  assert.equal(blocked.models[0].eligible, false)
})

test('管理员发布、切回和停用，跨批次预测能换向和打平，重启后保留模型、投票与修订保护', async (t) => {
  const { admin, account, reopenWorkspace } = await environment(t)
  const op = await account('operator')
  const version = await publish(op)
  const { scope, pairs } = await batches(
    admin,
    version,
    questions.map((n) => row(n)),
  )
  const ready = await annotate(op, scope, pairs)
  const args = params(scope, ready)
  const trained: PreferenceBoard = await op.call(train, args)
  await op.call(train, args, 409)
  const first = trained.models[0]
  assert.equal(first.active, false)
  assert.equal(first.eligible, true)
  assert.equal(first.author, 'operator')
  assert.deepEqual(trained.choices, {})
  const enable = { ...scope, id: first.id, previous: null }
  await op.call(release, enable, 403)
  const live: PreferenceBoard = await admin.call(release, enable)
  assert.equal(live.models[0].activatedBy, 'admin')
  assert.equal(live.models[0].active, true)
  await admin.call(release, enable, 409)
  const cross = await batches(
    op,
    version,
    [row(40), row(41, '简洁'), row(42, '其他')],
    [row(40, '简洁'), row(41), row(42, '另一条')],
    'C',
    'D',
  )
  const suggestions = await view(op, cross.scope)
  assert.deepEqual(suggestions.votes, [])
  assert.deepEqual(suggestions.choices, {
    [cross.pairs[0].a]: 'a',
    [cross.pairs[1].a]: 'b',
    [cross.pairs[2].a]: 'tie',
  })
  assert.deepEqual((await view(admin, flip(cross.scope))).choices, {
    [cross.pairs[0].b]: 'b',
    [cross.pairs[1].b]: 'a',
    [cross.pairs[2].b]: 'tie',
  })
  const retrained: PreferenceBoard = await op.call(train, params(scope, live))
  const second = retrained.models[0]
  assert.notEqual(second.id, first.id)
  const active: PreferenceBoard = await admin.call(release, { ...scope, id: second.id, previous: first.id })
  assert.deepEqual(
    active.models.filter((x) => x.active).map((x) => x.id),
    [second.id],
  )
  await admin.call(release, { ...scope, id: null, previous: first.id }, 409)
  await admin.call(release, { ...scope, id: randomUUID(), previous: second.id }, 400)
  assert.deepEqual(await view(admin, scope), active)
  const back: PreferenceBoard = await admin.call(release, { ...scope, id: first.id, previous: second.id })
  await op.call(train, params(scope, active), 409)
  const current = await view(op, cross.scope)
  assert.deepEqual(
    back.models.filter((x) => x.active).map((x) => x.id),
    [first.id],
  )
  assert.deepEqual(current.choices, suggestions.choices)
  const v2 = await publish(admin, version)
  const newer = { ...scope, version: v2 }
  assert.deepEqual((await view(op, newer)).models, [])
  assert.deepEqual((await view(op, newer)).choices, {})
  await admin.call(release, { ...newer, id: first.id, previous: null }, 400)
  await reopenWorkspace()
  assert.deepEqual(await view(admin, scope), back)
  assert.deepEqual(await view(op, cross.scope), current)
  const off: PreferenceBoard = await admin.call(release, { ...scope, id: null, previous: first.id })
  assert.deepEqual(off.choices, {})
  assert.ok(off.models.every((m) => !m.active))
  assert.deepEqual((await view(op, cross.scope)).choices, {})
  assert.deepEqual(off.votes, back.votes)
})

test('人工配对必须显式确认，反向撤销后原票同步失效，重新关联或同名重建不得继承', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const version = await publish(admin)
  const b = { ...row(1, '简洁'), sampleId: 'manual-id' }
  const {
    scope,
    pairs: [pair],
  } = await batches(admin, version, [row(1)], [b])
  const original = vote(scope, pair)
  await admin.call(cast, original, 409)
  await admin.call('/evidence/link', { ...scope, ...pair })
  const voted: PreferenceBoard = await admin.call(cast, original)
  const previous = voted.votes[0].id
  const releaseLink = { ...flip(scope), a: pair.b, b: pair.a, remove: true }
  await admin.call('/evidence/link', releaseLink)
  const gone = await view(admin, scope)
  assert.equal(gone.total, 0)
  assert.deepEqual(gone.votes, [])
  await admin.call('/evidence/link', { ...scope, ...pair })
  assert.equal((await view(admin, scope)).total, 1)
  await admin.call(cast, { ...original, previous }, 409)
  const second: PreferenceBoard = await admin.call(cast, original)
  await admin.call('/evidence/link', { ...scope, ...pair, remove: true })
  await admin.call('/evidence/link', { ...scope, ...pair })
  await admin.call(cast, { ...original, previous: second.votes[0].id }, 409)
  await admin.call(cast, original)
  await admin.call('/evidence/remove', { run: scope.other, revision: scope.revB })
  await reopenWorkspace()
  const reimport = await batches(admin, version, [row(1)], [b])
  await admin.call(cast, original, 409)
  await admin.call('/evidence/link', { ...reimport.scope, ...reimport.pairs[0] })
  const fresh = await view(admin, reimport.scope)
  assert.equal(fresh.total, 1)
  assert.deepEqual(fresh.votes, [])
})
