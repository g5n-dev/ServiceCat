import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  trainingSteps,
  type TrainingInput,
  type TrainingLabel,
  type TrainingRecord,
  type TrainingRef,
  type TrajectoryLabel,
} from '../training.ts'
import { credential, environment } from './httpFixture.ts'

const base = '/training'
const prompt = '物流到哪里了？'
const sft: TrainingLabel = { kind: 'sft', response: '请提供订单编号。' }
const note = '仅供标注员复核的备注'
const row = (label: TrainingLabel = sft, text = prompt): TrainingInput => ({ prompt: text, label, note })
const ref = ({ id, revision }: TrainingRef) => ({ id, revision })
const save = (input: TrainingInput, previous?: TrainingRef) => ({
  input,
  previous: previous ? ref(previous) : null,
})
const batch = (format: string, ...records: TrainingRef[]) => ({ format, records: records.map(ref) })

test('训练标注按角色和租户隔离，状态不泄漏标注，重启保留修订', async (t) => {
  const { admin, account, guest, browser, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const agent = await account('agent')
  const password = credential()
  await admin.call('/tenants', { slug: 'garden', name: '花园', password }, 201)
  const tenant = browser(false, 'garden')
  await tenant.call('/auth/login', { name: 'admin', password })
  const input = save(row())
  const first: TrainingRecord = await operator.call(base, input)
  const path = base + '/' + first.id
  assert.equal(first.reviewer, (await operator.call('/auth/me')).user.id)
  assert.equal(first.author, 'operator')
  assert.equal(first.scope, 'manual')
  assert.equal(first.revision, 1)
  assert.deepEqual(await admin.call(path), first)
  const board = await admin.call(base)
  assert.equal(board.rows.length, 1)
  assert.equal(board.rows[0].preview, prompt)
  assert.equal(board.rows[0].kind, 'sft')
  assert.equal(board.rows[0].label, undefined)
  assert.equal(board.rows[0].note, undefined)
  assert.equal(board.rows[0].identity, undefined)
  await browser().call(base, undefined, 401)
  for (const client of [agent, guest]) {
    await client.call(base, undefined, 403)
    await client.call(path, undefined, 403)
    await client.call(base, input, 403)
    await client.call(base + '/remove', ref(first), 403)
    await client.call(base + '/export', batch('sft', first), 403)
  }
  for (const client of [admin, operator, guest, agent])
    assert.ok(!JSON.stringify(await client.call('/state')).includes(note))
  await operator.call(base + '/export', batch('sft', first), 403)
  await operator.call(base + '/EXPORT', batch('sft', first), 403)
  await admin.call(base, save(row(), first), 403)
  const other: TrainingRecord = await admin.call(base, input)
  assert.notEqual(other.id, first.id)
  await operator.call(base + '/remove', ref(other), 403)
  assert.deepEqual((await tenant.call(base)).rows, [])
  await tenant.call(path, undefined, 404)
  await tenant.call(base, save(row(), first), 404)
  await tenant.call(base + '/remove', ref(first), 404)
  await tenant.call(base + '/export', batch('sft', first), 404)
  const isolated: TrainingRecord = await tenant.call(base, input)
  assert.notEqual(isolated.id, first.id)
  const revised = await operator.call(base, save({ ...row(), note: '已修订' }, first))
  await reopenWorkspace()
  assert.deepEqual(await operator.call(path), revised)
  assert.deepEqual(
    (await tenant.call(base)).rows.map((r: TrainingRef) => r.id),
    [isolated.id],
  )
  await admin.call(base + '/remove', ref(revised))
  await operator.call(path, undefined, 404)
  assert.deepEqual(await tenant.call(base + '/' + isolated.id), isolated)
})

test('训练标注以作者、原话、类型和采样批次去重，过期修订和过期导出不影响新版本', async (t) => {
  const { admin } = await environment(t)
  const packet = save(row())
  const [first, second] = await Promise.all([admin.call(base, packet), admin.call(base, packet)])
  assert.deepEqual(first, second)
  await admin.call(base, save({ ...row(), note: '另一个意见' }), 409)
  const edit = save({ ...row(), note: '订正' }, first)
  const latest = await admin.call(base, edit)
  assert.equal(latest.id, first.id)
  assert.equal(latest.revision, 2)
  assert.deepEqual(await admin.call(base, edit), latest)
  await admin.call(base, save(edit.input, { id: latest.id, revision: latest.revision + 1 }), 409)
  await admin.call(base, save({ ...row(), note: '过期意见' }, first), 409)
  await admin.call(base + '/remove', ref(first), 409)
  const other = await admin.call(base, save(row(sft, '第二题')))
  await admin.call(base, save(row(sft, '第二题'), latest), 409)
  await admin.call(base, save(row({ kind: 'pointwise', response: '好的', score: 85 }), latest), 409)
  await admin.call(base + '/export', batch('sft', other, first), 409)
  assert.deepEqual(await admin.call(base + '/' + latest.id), latest)
  assert.equal((await admin.call(base)).rows.length, 2)
  const run = (rolloutId: string, reward: number): TrainingLabel => ({
    kind: 'ppo',
    policy: 'policy-v1',
    rolloutId,
    response: '好的',
    reward,
  })
  const sampled = await admin.call(base, save(row(run('first', 1))))
  assert.deepEqual(await admin.call(base, save(row(run('first', 1)))), sampled)
  await admin.call(base, save(row(run('first', 0))), 409)
  const next = await admin.call(base, save(row(run('second', 0))))
  assert.equal((await admin.call(base)).rows.length, 4)
  const exported = await admin.call(base + '/export', batch('ppo', sampled, next))
  assert.equal(exported.used, 2)
  assert.equal(exported.count, 2)
  assert.deepEqual(
    exported.jsonl
      .trim()
      .split('\n')
      .map((s: string) => JSON.parse(s).reward),
    [1, 0],
  )
  assert.deepEqual(await admin.call(base + '/remove', ref(latest)), { ok: true })
  await admin.call(base + '/export', batch('sft', latest), 404)
})

test('使用真实轮次核对原话、轨迹、流式状态和来源，拒绝跨来源或跨租户拼接', async (t) => {
  const { guest, admin, store, browser } = await environment(t)
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  const ask = (text: string) => guest.call('/sessions/' + sessionId + '/messages', { text })
  await ask('今天营业吗')
  await ask('帮我查订单 SC20260518')
  const session = store.getSession(sessionId)!
  const [first, answer] = session.messages
  const source = { sessionId, messageId: first.id }
  const steps = trainingSteps(session, first.id)
  assert.ok(steps.length >= 4)
  const input = { ...row({ kind: 'trajectory', steps, score: 94 }, first.text), source }
  const password = credential()
  await admin.call('/tenants', { slug: 'shop', name: '店铺', password }, 201)
  const tenant = browser(false, 'shop')
  await tenant.call('/auth/login', { name: 'admin', password })
  await tenant.call(base, save(input), 409)
  await admin.call(base, save({ ...row(), source }), 409)
  await admin.call(base, save({ ...row(sft, answer.text), source: { sessionId, messageId: answer.id } }), 409)
  await admin.call(base, save({ ...input, source: { sessionId, messageId: randomUUID() } }), 409)
  answer.streaming = true
  await admin.call(base, save(input), 409)
  const fromTurn = { ...row(sft, first.text), source }
  await admin.call(base, save(fromTurn), 409)
  const turnId = answer.turnId
  delete answer.turnId
  await admin.call(base, save(fromTurn), 409)
  answer.turnId = turnId
  delete answer.streaming
  session.pendingReply = { turnId: first.id, startedAt: Date.now(), text: '稍候' }
  await admin.call(base, save(fromTurn), 409)
  session.pendingReply.turnId = session.messages.findLast((m) => m.role === 'user')!.id
  await admin.call(base, save(input), 409)
  delete session.pendingReply
  const forged = structuredClone(steps)
  forged[1].text = '伪造回复'
  await admin.call(base, save({ ...input, label: { kind: 'trajectory', steps: forged, score: 100 } }), 409)
  const saved = await admin.call(base, save(input))
  assert.equal(saved.scope, 'live')
  assert.deepEqual(saved.source, source)
  assert.deepEqual(saved, await admin.call(base, save(input)))
  const manual = await admin.call(base, save(row(input.label, first.text)))
  await admin.call(base, save(input, manual), 409)
  await admin.call(base + '/export', batch('trajectory', saved, manual), 409)
  const result = await admin.call(base + '/export', batch('trajectory', saved))
  assert.equal(result.count, 1)
  assert.deepEqual(JSON.parse(result.jsonl), {
    messages: steps.map((m) => ({ role: m.role, content: m.text })),
    score: 94,
  })
  session.simulation = { delayMs: 0, fail: false, sandbox: { tools: {} } }
  await admin.call(base + '/export', batch('trajectory', saved), 409)
  await admin.call(base, save(input), 409)
  const fromSandbox = await admin.call(base, save({ ...row(sft, first.text), source }))
  assert.equal(fromSandbox.scope, 'sandbox')
  session.simulation = { delayMs: 100, fail: true }
  assert.deepEqual(await admin.call(base, save(fromTurn)), fromSandbox)
  await admin.call(base + '/export', batch('trajectory', saved), 409)
  delete session.simulation
  session.demo = true
  await admin.call(base + '/export', batch('trajectory', saved), 409)
  delete session.demo
  await ask('还有发票吗')
  await admin.call(base + '/export', batch('trajectory', saved), 409)
  await admin.call(base, save(input, saved), 409)
})

test('偏好导出仅包含可用答案，拒绝重复引用、无版本引用、过多条目和伪造元数据', async (t) => {
  const { admin } = await environment(t)
  const pair = { kind: 'pairwise', a: '甲', b: '乙', choice: 'b' } as const
  const one = await admin.call(base, save(row(pair)))
  const tie = await admin.call(base, save(row({ ...pair, choice: 'tie' }, '另一个问题')))
  const ranked = await admin.call(base, save(row({ kind: 'listwise', responses: ['先', '中', '后'] })))
  for (const format of ['rm', 'dpo']) {
    const preview = await admin.call(base + '/export', batch(format, one, tie, ranked))
    assert.deepEqual([preview.used, preview.skipped, preview.count], [2, 1, 4])
    const pairs = preview.jsonl
      .trim()
      .split('\n')
      .map((s: string) => JSON.parse(s))
    assert.deepEqual(pairs, [
      { prompt, chosen: '乙', rejected: '甲' },
      { prompt, chosen: '先', rejected: '中' },
      { prompt, chosen: '先', rejected: '后' },
      { prompt, chosen: '中', rejected: '后' },
    ])
  }
  for (const body of [
    batch('sft', one, one),
    batch('secret', one),
    batch('raw'),
    { format: 'raw', records: [{ id: one.id }] },
    batch('raw', ...Array.from({ length: 101 }, () => ({ id: randomUUID(), revision: 1 }))),
  ])
    await admin.call(base + '/export', body, 400)
  for (const change of [{ id: one.id }, { author: 'admin' }, { scope: 'live' }, { reviewer: one.reviewer }])
    await admin.call(base, { input: { ...row(), ...change }, previous: null }, 400)
  await admin.call(base, save(row({ ...pair, b: '甲' })), 400)
  await admin.call(base, save(row({ kind: 'pointwise', response: '好', score: 101 })), 400)
  const oversized = (n: number) =>
    save(row({ kind: 'listwise', responses: Array.from({ length: n }, (_, i) => i + '示'.repeat(11500)) }))
  await admin.call(base, oversized(2), 413)
  await admin.call(base, oversized(5), 413)
  assert.equal((await admin.call(base)).rows.length, 3)
})

test('长原话的排序偏好按展开后的 JSONL 大小限制，仍可分批导出', async (t) => {
  const { admin } = await environment(t)
  const ranked: TrainingLabel = { kind: 'listwise', responses: Array.from('甲乙丙丁戊己庚辛') }
  const selected: TrainingRef[] = []
  for (let i = 0; i < 18; i++)
    selected.push(await admin.call(base, save(row(ranked, '长'.repeat(11900) + i))))
  for (const format of ['rm', 'dpo']) {
    const error = await admin.call(base + '/export', batch(format, ...selected), 413)
    assert.match(error.error, /分批/)
    assert.equal(error.jsonl, undefined)
    const part = await admin.call(base + '/export', batch(format, selected[0]))
    assert.equal(part.count, 28)
  }
  const original = await admin.call(base + '/export', batch('listwise', ...selected))
  assert.equal(original.count, 18)
})

test('单租户训练条数有限，达到容量时仍可重试、修订、删除和复用空位', async (t) => {
  const { admin, dir } = await environment(t)
  const first = await admin.call(base, save(row()))
  const { limit } = await admin.call(base)
  assert.equal(limit, 2000)
  const db = new DatabaseSync(join(dir, 'training.sqlite'))
  try {
    db.prepare(
      `WITH RECURSIVE fixture(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM fixture WHERE i<?)
      INSERT INTO labels(id,reviewer,author,identity,revision,updatedAt,scope,body)
      SELECT 'fixture-'||i,'test','test','fixture-'||i,1,1,'manual',? FROM fixture`,
    ).run(limit - 1, JSON.stringify(row()))
  } finally {
    db.close()
  }
  await admin.call(base, save(row(sft, '超额')), 409)
  assert.deepEqual(await admin.call(base, save(row())), first)
  const latest = await admin.call(base, save({ ...row(), note: '修订' }, first))
  await admin.call(base + '/remove', ref(latest))
  await admin.call(base, save(row(sft, '有空位')))
  assert.equal((await admin.call(base)).rows.length, limit)
})

test('有界轨迹用原始轮次复核范围，后续生成不影响已确认片段', async (t) => {
  const { admin, guest, store } = await environment(t)
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  for (const text of ['查询订单', '查物流', '谢谢'])
    await guest.call('/sessions/' + sessionId + '/messages', { text })
  const session = store.getSession(sessionId)!
  const [first, second, last] = session.messages.filter((m) => m.role === 'user')
  const source = { sessionId, messageId: first.id }
  const steps = trainingSteps(session, first.id, second.id)
  assert.equal(steps.filter((s) => s.role === 'user').length, 2)
  const segment = (endMessageId: string): TrainingInput => ({
    ...row({ kind: 'trajectory', score: 88, steps, endMessageId }, first.text),
    source,
  })
  session.pendingReply = { turnId: last.id, startedAt: Date.now(), text: '稍候' }
  for (const end of [first.id, randomUUID(), last.id]) await admin.call(base, save(segment(end)), 409)
  const saved = await admin.call(base, save(segment(second.id)))
  assert.equal(saved.label.endMessageId, second.id)
  const result = await admin.call(base + '/export', batch('trajectory', saved))
  assert.ok(!result.jsonl.includes(second.id))
  assert.ok(!result.jsonl.includes(last.text))
  session.pendingReply.turnId = second.id
  await admin.call(base + '/export', batch('trajectory', saved), 409)
  delete session.pendingReply
  session.messages[1].text = '回复已变更'
  await admin.call(base + '/export', batch('trajectory', saved), 409)
})

test('同题可评价不同候选，改变打分、票向或排序须修订原样本', async (t) => {
  const { admin } = await environment(t)
  for (const kind of ['pointwise', 'dimensions'] as const) {
    const sample = (response: string, n: number) =>
      save(
        row(
          kind === 'pointwise'
            ? { kind, response, score: n }
            : {
                kind,
                response,
                dimensions: [
                  { name: '共情', score: n },
                  { name: '逻辑', score: 3 },
                ],
              },
        ),
      )
    await admin.call(base, sample('A', 5))
    await admin.call(base, sample('B', 3))
    await admin.call(base, sample('Ａ', 4), 409)
  }
  const pair = (a: string, b: string) => save(row({ kind: 'pairwise', a, b, choice: 'a' }))
  await admin.call(base, pair('A', 'B'))
  await admin.call(base, pair('A', 'C'))
  await admin.call(base, pair('B', 'A'), 409)
  const rank = (responses: string[]) => save(row({ kind: 'listwise', responses }))
  await admin.call(base, rank(['A', 'B', 'C']))
  await admin.call(base, rank(['A', 'B', 'D']))
  await admin.call(base, rank(['C', 'B', 'A']), 409)
  assert.equal((await admin.call(base)).rows.length, 8)
})

test('逐轮复核从所选片段第 1 轮起编号，导出按轮次排序且不覆盖实录或泄漏备注', async (t) => {
  const { admin, guest, account, store, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const { id: sessionId } = await guest.call('/sessions', {}, 201)
  for (const text of ['开门时间', '查询订单', '查物流', '怎么开发票', '营业地址'])
    await guest.call('/sessions/' + sessionId + '/messages', { text })
  const session = store.getSession(sessionId)!
  const [, start, , end] = session.messages.filter((m) => m.role === 'user')
  const steps = trainingSteps(session, start.id, end.id)
  assert.equal(steps.filter((s) => s.role === 'user').length, 3)
  const correction = '请打开订单详情页，点「查看物流」核对承运商和进度。'
  const privateNote = '只供复核的单轮备注'
  const mark = { turn: 2, verdict: 'issue', issue: 'context', key: true, correction } as const
  const label: TrajectoryLabel = {
    kind: 'trajectory',
    score: 72,
    steps,
    endMessageId: end.id,
    outcome: 'partial',
    marks: [
      { turn: 3, verdict: 'unsure', note: privateNote },
      { ...mark, note: privateNote },
      { turn: 1, verdict: 'pass' },
    ],
  }
  const input = { ...row(label, start.text), source: { sessionId, messageId: start.id } }
  const saved = await operator.call(base, save(input))
  await operator.call(
    base,
    save({ ...input, label: { ...label, marks: [{ ...mark, turn: 4 }] } }, saved),
    400,
  )
  await reopenWorkspace()
  assert.deepEqual(await operator.call(base + '/' + saved.id), saved)
  const result = await admin.call(base + '/export', batch('trajectory', saved))
  assert.equal(result.count, 1)
  assert.deepEqual(JSON.parse(result.jsonl), {
    messages: steps.map(({ role, text }) => ({ role, content: text })),
    score: 72,
    outcome: 'partial',
    turn_reviews: [{ turn: 1, verdict: 'pass' }, mark, { turn: 3, verdict: 'unsure' }],
  })
  const raw = JSON.parse((await admin.call(base + '/export', batch('raw', saved))).jsonl)
  assert.equal(raw.note, note)
  assert.equal(raw.label.marks.find((m: { turn: number }) => m.turn === 2).note, privateNote)
  assert.equal(raw.label.endMessageId, end.id)
  assert.ok(!JSON.stringify(await guest.call('/state')).includes(privateNote))
  for (const format of ['sft', 'dpo']) {
    const skipped = await admin.call(base + '/export', batch(format, saved))
    assert.deepEqual(skipped, { jsonl: '', used: 0, skipped: 1, count: 0 })
  }
  const changed = { ...input, label: { ...label, outcome: 'resolved' as const, marks: [mark] } }
  const revised = await operator.call(base, save(changed, saved))
  assert.equal(revised.revision, saved.revision + 1)
  await admin.call(base + '/export', batch('trajectory', saved), 409)
  const updated = JSON.parse((await admin.call(base + '/export', batch('trajectory', revised))).jsonl)
  assert.deepEqual(updated.turn_reviews, [mark])
  assert.equal(updated.outcome, 'resolved')
})

test('轨迹逐轮复核拒绝无效轮次、错误分类与重复原回复，未填的复核字段不写入训练数据', async (t) => {
  const { admin } = await environment(t)
  const label: TrajectoryLabel = {
    kind: 'trajectory',
    score: 0,
    steps: [
      { role: 'user', text: prompt },
      { role: 'system', text: '正在查询' },
      { role: 'assistant', text: '请提供订单编号。' },
      { role: 'user', text: '哪里能看到编号？' },
      { role: 'operator', text: '订单详情页。' },
    ],
  }
  const issue = { turn: 2, verdict: 'issue', issue: 'resolution' } as const
  const pass = { turn: 1, verdict: 'pass' } as const
  const reject = (changes: Record<string, unknown>) =>
    admin.call(base, { input: { ...row(label), label: { ...label, ...changes } }, previous: null }, 400)
  for (const invalid of [
    { ...issue, turn: 0, correction: '请在订单详情页查看编号。' },
    { ...issue, turn: 1.5 },
    { ...issue, turn: 3 },
    { ...issue, verdict: 'ok' },
    { turn: 2, verdict: 'issue' },
    { ...issue, issue: 'invalid' },
    { ...pass, issue: 'intent' },
    { ...pass, verdict: 'unsure', correction: '建议回复' },
    { ...issue, correction: '订单详情页。' },
    { ...issue, correction: '答'.repeat(12001) },
    { ...pass, note: '注'.repeat(501) },
    { ...pass, key: 'yes' },
    { ...pass, reviewer: 'forged' },
  ])
    await reject({ marks: [invalid] })
  await reject({ marks: [pass, { ...issue, turn: 1 }] })
  await reject({ outcome: 'other' })
  assert.deepEqual((await admin.call(base)).rows, [])
  const mark = { ...issue, correction: '答'.repeat(12000), note: '注'.repeat(500) }
  const saved = await admin.call(base, save(row({ ...label, marks: [mark] })))
  assert.deepEqual(saved.label.marks, [mark])
  const marksOnly = JSON.parse((await admin.call(base + '/export', batch('trajectory', saved))).jsonl)
  assert.equal(marksOnly.outcome, undefined)
  assert.deepEqual(marksOnly.turn_reviews, [{ ...issue, correction: mark.correction }])
  const outcomeOnly = await admin.call(base, save(row({ ...label, outcome: 'unknown' }), saved))
  const result = JSON.parse((await admin.call(base + '/export', batch('trajectory', outcomeOnly))).jsonl)
  assert.equal(result.outcome, 'unknown')
  assert.equal(result.turn_reviews, undefined)
  const plain = await admin.call(base, save(row(label), outcomeOnly))
  const original = JSON.parse((await admin.call(base + '/export', batch('trajectory', plain))).jsonl)
  assert.deepEqual(original, {
    messages: label.steps.map(({ role, text }) => ({ role, content: text })),
    score: 0,
  })
})
