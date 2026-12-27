import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { Task } from '../shared.ts'
import { fixture, orderId as a, other as b } from './connectorFixture.ts'

const expand = (s: string) => s.replaceAll('甲', a).replaceAll('乙', b)
const pair = '请撤回乙的退款申请，保留甲的取消订单申请'
async function setup(t: TestContext) {
  const f = await fixture(t)
  const db = new DatabaseSync(join(f.env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  async function open(manual = true) {
    const v = await f.open()
    const path = '/sessions/' + v.id
    await v.send()
    await v.send('退款 ' + b)
    await v.send('取消订单 ' + a)
    if (manual) {
      await f.guest.call(path + '/takeover', {})
      for (const text of ['甲的退款申请', '乙的退款申请', '甲的取消订单申请'])
        await v.send(expand('请撤回' + text))
      await f.admin.call(path + '/resume', {})
    }
    const originals = v.jobs().toReversed()
    async function rows() {
      const { tasks } = await f.admin.call('/state')
      return originals.map((o) => tasks.find((j: Task) => j.id === o.id) as Task)
    }
    const before = await rows()
    assert.ok(before.every((j) => !!j.withdrawalChoice?.human === manual))
    const clientMessageId = randomUUID()
    const post = (text: string, code = 200) =>
      f.guest.call(path + '/messages', { text: expand(text), clientMessageId }, code)
    const matches = () => v.session().messages.filter((m) => m.clientMessageId === clientMessageId)
    return { ...v, rows, before, post, matches }
  }
  async function fail(
    type: 'response.generated' | 'execution.cancelled' | 'message.received',
    fn: () => Promise<unknown>,
  ) {
    db.exec(
      `CREATE TRIGGER fail_input BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='${type}' BEGIN SELECT RAISE(ABORT,'fail_input'); END`,
    )
    try {
      await fn()
    } finally {
      db.exec('DROP TRIGGER fail_input')
    }
  }
  return { ...f, db, open, fail }
}

for (const manual of [true, false])
  test('收到明确撤回时原话和所有未尝试的目标已在同一事务内 · ' + (manual ? '交还' : '普通'), async (t) => {
    const f = await setup(t)
    for (const [text, targets] of [
      ['请撤回乙的退款申请，撤回甲的退款申请', [0, 1]],
      ['请撤回乙的退款申请，请撤回甲的取消订单申请', [1, 2]],
      ['请撤回甲的取消订单申请', [2]],
      ['请撤回甲的退款申请和取消订单申请，保留乙的退款申请', [0, 2]],
      [pair, [1]],
    ] as [string, number[]][]) {
      const v = await f.open(manual)
      // The event is inserted after the job rows in the same SQLite transaction.
      f.db.exec(`CREATE TRIGGER require_stops BEFORE INSERT ON events
   WHEN json_extract(NEW.body,'$.type')='message.received'
   AND (SELECT count(*) FROM jobs WHERE id IN (${targets.map((i) => "'" + v.before[i].id + "'").join(',')})
   AND json_extract(body,'$.status')='cancelled'
   AND json_extract(body,'$.withdrawalRequest.messageId')=json_extract(NEW.body,'$.data.messageId'))!=${targets.length}
   BEGIN SELECT RAISE(ABORT,'missing_stops'); END`)
      try {
        await v.post(text)
      } finally {
        f.db.exec('DROP TRIGGER require_stops')
      }
      await f.env.reopenWorkspace()
      assert.deepEqual(await v.post(text), { ok: true, duplicate: true })
      assert.equal(v.matches().length, 1)
      const rows = await v.rows()
      assert.equal(v.jobs().length, 3)
      for (const [i, j] of rows.entries()) {
        assert.equal(j.status, targets.includes(i) ? 'cancelled' : 'waiting_approval', text)
        assert.equal(j.attempts, 0)
        if (targets.includes(i)) {
          assert.equal(j.withdrawalRequest?.messageId, v.matches()[0].id)
          const r = await f.admin.request('/tasks/' + j.id + '/approve', {
            withdrawalChoiceId: v.before[i].withdrawalChoiceVersion,
          })
          assert.ok([400, 409].includes(r.status))
        }
      }
    }
    assert.equal(f.traffic.length, 0)
  })

for (const event of ['execution.cancelled', 'message.received'] as const)
  test('拒写 ' + event + ' 后不吞同一消息编号的重试，不提前解除另一笔异议', async (t) => {
    const f = await setup(t),
      v = await f.open()
    const count = v.session().messages.length
    const current = v.jobs()
    await f.fail(event, () => v.post(pair, 400))
    for (const [i, j] of v.jobs().entries()) assert.equal(j, current[i])
    for (const restart of [false, true]) {
      if (restart) await f.env.reopenWorkspace()
      assert.equal(v.matches().length, 0)
      assert.equal(v.session().messages.length, count)
      assert.equal(v.session().awaitingAiTurn, true)
      assert.equal(v.session().pendingReply, undefined)
      assert.deepEqual(await v.rows(), v.before)
      assert.ok(!f.env.store.state.events.some((e) => e.type === 'execution.cancelled'))
    }
    assert.equal((await v.post(pair)).duplicate, undefined)
    assert.deepEqual(await v.post(pair), { ok: true, duplicate: true })
    const rows = await v.rows()
    assert.equal(rows[1].status, 'cancelled')
    assert.equal(rows[2].withdrawalChoiceVersion, 'retained:' + v.matches()[0].id)
    assert.equal(f.traffic.length, 0)
  })

test('最终答复拒写后保留和撤回共同生效，原请求去重，客户能查到结果', async (t) => {
  const f = await setup(t),
    v = await f.open()
  await f.fail('response.generated', () => v.post(pair, 400))
  await f.env.reopenWorkspace()
  const rows = await v.rows()
  const input = v.matches()[0]
  assert.equal(rows[1].status, 'cancelled')
  assert.equal(rows[1].withdrawalRequest?.messageId, input.id)
  assert.equal(rows[2].withdrawalChoiceVersion, 'retained:' + input.id)
  assert.equal(rows[0].withdrawalChoice?.messageId, v.before[0].withdrawalChoice?.messageId)
  const fallback = v.session().messages.filter((m) => m.turnId === input.id && m.role === 'system')
  assert.equal(fallback.length, 1)
  assert.match(fallback[0].text, new RegExp(b + '.*退款.*已撤回'))
  assert.match(fallback[0].text, new RegExp(a + '.*取消订单.*保留'))
  assert.deepEqual(await v.post(pair), { ok: true, duplicate: true })
  await f.admin.call(
    '/tasks/' + rows[2].id + '/approve',
    { withdrawalChoiceId: v.before[2].withdrawalChoiceVersion },
    409,
  )
  assert.ok(v.jobs().every((j) => !j.attempts))
  assert.equal(f.traffic.length, 0)
})

test('同句反悔、否定、冲突和询问不能提前关闭撤单申请', async (t) => {
  const f = await setup(t)
  for (const manual of [false, true])
    for (const text of [
      '请撤回甲的取消订单申请，我说错了',
      '请撤回甲的取消订单申请，保留甲的取消订单申请',
      '甲的取消订单申请撤回了吗？',
      '先别撤回甲的取消订单申请',
    ]) {
      const v = await f.open(manual)
      await v.post(text)
      assert.equal(v.jobs().length, 3, text)
      assert.ok(
        (await v.rows()).every((j) => !j.attempts && !j.withdrawalRequest && j.status === 'waiting_approval'),
        text,
      )
    }
  assert.equal(f.traffic.length, 0)
})

test('一条动词管两项时逐段绑定原始单号，不能把数字碎片拼成撤回或保留授权', async (t) => {
  const f = await setup(t)
  for (const text of [
    '请撤回SC2026 0518的退款申请和取消订单申请',
    '请撤回ＳＣ２０２６　０５１８的退款申请和取消订单申请',
    '请撤回甲的退款和取消订单申请，保留SC2026 0519的退款申请',
    '请撤回甲的退款和取消订单申请，保留ＳＣ２０２６ ０５１９的退款申请',
  ]) {
    const v = await f.open()
    await v.post(text)
    const rows = await v.rows()
    assert.ok(
      rows.every(
        (j) =>
          j.status === 'waiting_approval' &&
          !j.withdrawalRequest &&
          !j.refundWithdrawalSource &&
          j.withdrawalChoice?.human,
      ),
      text,
    )
    assert.match(v.session().messages.at(-1)!.text, /完整订单号/)
    assert.equal(v.jobs().length, 3)
  }
  for (const text of [
    '请撤回S C 20260518的退款和取消订单申请，保留乙的退款申请',
    '请撤回ＳＣ２０２６０５１８的退款和取消订单申请，保留S C 20260519的退款申请',
  ]) {
    const v = await f.open()
    await v.post(text)
    const rows = await v.rows()
    assert.deepEqual(
      rows.map((j) => j.status),
      ['cancelled', 'waiting_approval', 'cancelled'],
    )
    assert.equal(rows[1].withdrawalChoiceVersion, 'retained:' + v.matches()[0].id)
  }
  assert.equal(f.traffic.length, 0)
})

test('保留对象未明时答复拒写仍能说明乙退款停办，不能把阻止派发说成已取消或在无关轮次重复', async (t) => {
  const f = await setup(t)
  const text = '请撤回乙的退款申请，保留取消订单申请'
  for (const handoff of [true, false]) {
    const v = await f.open(handoff)
    await f.fail('response.generated', () => v.post(text, 400))
    await f.env.reopenWorkspace()
    const [first, second, third] = await v.rows()
    assert.equal(second.status, handoff ? 'waiting_approval' : 'cancelled')
    const origin = handoff ? second.refundWithdrawalSource : second.withdrawalRequest
    assert.equal(origin?.messageId, v.matches()[0].id)
    assert.equal(first.refundWithdrawalSource, undefined)
    assert.equal(third.refundWithdrawalSource, undefined)
    const fallback = v.session().messages.at(-1)!
    assert.equal(fallback.role, 'system')
    if (handoff) {
      assert.match(fallback.text, new RegExp(b + '.*退款.*不会执行.*尚未取消'))
      assert.doesNotMatch(fallback.text, /已撤回|已确认保留/)
    } else {
      assert.match(fallback.text, new RegExp(b + '.*退款.*已撤回'))
      assert.doesNotMatch(fallback.text, /尚未取消|已确认保留/)
    }
    assert.ok(!fallback.text.includes(a))
    assert.deepEqual(await v.post(text), { ok: true, duplicate: true })
    await f.admin.call(
      '/tasks/' + second.id + '/approve',
      { withdrawalChoiceId: second.withdrawalChoiceVersion },
      handoff ? 409 : 400,
    )
    await f.fail('response.generated', () =>
      f.guest.call('/sessions/' + v.id + '/messages', { text: '营业时间是什么时候？' }, 400),
    )
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /退款|已撤回|已确认保留/)
    const now = await v.rows()
    assert.deepEqual(
      now.map((j) => j.status),
      [first.status, second.status, third.status],
    )
    assert.ok(now.every((j) => !j.attempts))
    assert.ok(
      v.jobs().every((j) => now.some((row) => row.id === j.id) || j.capabilityId === 'knowledge.query'),
    )
  }
  assert.equal(f.traffic.length, 0)
})

test('暂时不撤回不能代替确认保留，保留另一项仍须客户明确决定', async (t) => {
  const f = await setup(t)
  for (const [words, index, dual] of [
    ['先别撤回甲的取消订单申请', 2, false],
    ['先不要撤回乙的退款申请', 1, false],
    ['乙的退款申请先别撤回', 1, false],
    ['先别撤回甲的取消订单申请，撤回乙的退款申请', 2, true],
    ['撤回甲的取消订单申请，先别撤回乙的退款申请', 1, true],
  ] as const) {
    const v = await f.open()
    await v.post(words)
    await f.env.reopenWorkspace()
    const now = await v.rows()
    const job = now[index]
    assert.equal(job.withdrawalChoice?.messageId, v.before[index].withdrawalChoice?.messageId, words)
    assert.equal(job.status, 'waiting_approval')
    assert.equal(job.refundWithdrawalSource, undefined)
    assert.equal(v.matches()[0].caseInfo?.retainedWithdrawal, undefined)
    assert.doesNotMatch(v.session().messages.at(-1)!.text, /已确认保留/)
    await f.admin.call('/tasks/' + job.id + '/approve', {}, 409)
    assert.equal(now.filter((j) => j.status === 'cancelled').length, dual ? 1 : 0)
    await v.send(expand('请保留' + (index === 2 ? '甲的取消订单申请' : '乙的退款申请')))
    const latest = v.session().messages.findLast((m) => m.role === 'user')!
    assert.equal((await v.rows())[index].withdrawalChoiceVersion, 'retained:' + latest.id)
    assert.match(
      v.session().messages.at(-1)!.text,
      new RegExp((index === 2 ? a + '.*取消订单' : b + '.*退款') + '.*已确认保留'),
    )
  }
  assert.equal(f.traffic.length, 0)
})
