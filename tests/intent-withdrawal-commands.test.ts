import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { Task } from '../shared.ts'
import { fixture, orderId as a, other as b, capabilityId } from './connectorFixture.ts'
import { inspectPlan, withdrawnApplication } from '../server/taskPlan.ts'

const expand = (s: string) => s.replaceAll('甲', a).replaceAll('乙', b)
const withdraw = '请撤回乙的退款申请'
const both = withdraw + '，请您撤回甲的退款申请'
const review = (t: Task) => ({ withdrawalChoiceId: t.withdrawalChoiceVersion })
async function setup(t: TestContext) {
  const f = await fixture(t)
  async function open(alias = false) {
    const v = await f.open()
    await v.send()
    await v.send((alias ? '办理返款 ' : '退款 ') + b)
    await v.send('取消订单 ' + a)
    const originals = v.jobs().toReversed()
    assert.deepEqual(
      originals.map((j) => j.capabilityId),
      [capabilityId, capabilityId, 'order.cancel'],
    )
    const path = '/sessions/' + v.id
    await f.guest.call(path + '/takeover', {})
    for (const text of ['甲的退款申请', alias ? '乙的办理返款申请' : '乙的退款申请', '甲的取消订单申请'])
      await v.send(expand('请撤回' + text))
    await f.admin.call(path + '/resume', {})
    const rows = async () => {
      const { tasks } = await f.admin.call('/state')
      return originals.map((o) => tasks.find((x: Task) => x.id === o.id) as Task)
    }
    const before = await rows()
    assert.ok(before.every((j) => j.withdrawalChoice?.human))
    const latest = () => v.session().messages.findLast((m) => m.role === 'user')!
    async function send(words: string) {
      await v.send(expand(words))
      return v.session().messages.at(-1)!.text
    }
    const reject = async (row: Task) => f.admin.call('/tasks/' + row.id + '/approve', review(row), 409)
    return { ...v, path, rows, before, send, latest, reject }
  }
  return { ...f, open }
}

test('口语与标点只修饰完整命令，保留对象未确定时准确告知原申请停办，过期和当前审批均拒绝', async (t) => {
  const f = await setup(t)
  for (const words of [
    '请您撤回乙的退款申请，然后保留取消订单申请',
    '麻烦您帮我撤回乙的退款申请！。另外，保留取消订单申请',
    '乙的退款申请麻烦您撤回一下，保留甲的改址申请',
    '保留取消订单申请，谢谢您了，请直接撤回乙的退款申请啊',
    '请帮忙撤回乙的退款申请，保留其他申请',
  ]) {
    const v = await f.open()
    const answer = await v.send(words)
    assert.ok(answer.includes(b), words)
    assert.match(answer, /不会执行.*尚未取消/)
    const source = v.latest()
    await f.env.reopenWorkspace()
    const rows = await v.rows()
    assert.deepEqual(
      rows.map((j) => j.withdrawalChoice?.messageId),
      v.before.map((j) => j.withdrawalChoice?.messageId),
    )
    assert.deepEqual(
      rows.map((j) => j.refundWithdrawalSource),
      [undefined, { messageId: source.id, at: source.createdAt }, undefined],
    )
    await v.reject(v.before[1])
    await v.reject(rows[1])
    assert.equal(
      inspectPlan(
        f.env.store.state,
        v.session(),
        v.session().intents.find((i) => i.id === rows[1].intentId),
        rows[1],
      ),
      withdrawnApplication,
    )
    assert.equal(v.jobs().length, 3)
    assert.ok(v.jobs().every((j) => !j.attempts && j.status === 'waiting_approval'))
  }
  assert.equal(f.traffic.length, 0)
})

test('交还后先保留或先撤回，客户原话、待办和审批版本只改变对应业务', async (t) => {
  const f = await setup(t)
  for (const words of [
    '请您撤回乙的退款申请，保留甲的取消订单申请',
    '请保留甲的取消订单申请。还有，麻烦帮我撤回乙的退款申请',
    '乙的退款申请麻烦您撤回一下，谢谢啦，保留甲的取消订单申请',
  ]) {
    const v = await f.open()
    const answer = await v.send(words)
    assert.match(answer, new RegExp(a + '.*取消订单.*已确认保留'))
    assert.match(answer, new RegExp('已撤回.*' + b))
    const [first, second, third] = await v.rows()
    assert.equal(first.withdrawalChoice?.messageId, v.before[0].withdrawalChoice?.messageId)
    assert.equal(second.status, 'cancelled')
    assert.equal(second.withdrawalRequest?.messageId, v.latest().id)
    assert.equal(third.withdrawalChoiceVersion, 'retained:' + v.latest().id)
    assert.equal(third.status, 'waiting_approval')
    await v.reject(v.before[2])
    assert.equal(v.jobs().length, 3)
  }
  assert.equal(f.traffic.length, 0)
})

test('同轮改口或暂停时先澄清，不能把前半句单独落成撤回、批准保护或保留', async (t) => {
  const f = await setup(t)
  const v = await f.open()
  for (const tail of [
    '先别操作',
    '只是说说而已',
    '我说错了',
    '但先不要执行',
    '说错了，先别操作',
    '这是个例子',
    '等我确认',
    '先等等',
    '保留甲的取消订单申请，先不要处理',
    '保留甲的取消订单申请，算了，先不要办',
  ]) {
    const answer = await v.send(withdraw + '，' + tail)
    assert.doesNotMatch(answer, /已撤回|已记录|已确认保留/, tail)
    const rows = await v.rows()
    assert.ok(
      rows.every(
        (j) =>
          j.status === 'waiting_approval' && !j.attempts && !j.refundWithdrawalSource && !j.withdrawalRequest,
      ),
      tail,
    )
    assert.deepEqual(
      rows.map((j) => j.withdrawalChoice?.messageId),
      v.before.map((j) => j.withdrawalChoice?.messageId),
    )
    assert.equal(v.jobs().length, 3)
  }
  await f.env.reopenWorkspace()
  assert.ok((await v.rows()).every((j) => j.withdrawalChoice?.human && !j.refundApplicationWithdrawn))
  assert.equal(f.traffic.length, 0)
})

test('明确的两笔撤回分别反馈，重复同一笔仅提交一次，每次关闭都有该轮来源', async (t) => {
  const f = await setup(t)
  for (const [words, indices] of [
    [both, [0, 1]],
    [withdraw + '，请撤回甲的取消订单申请', [1, 2]],
    [withdraw + '，撤回乙的退款申请', [1]],
  ] as const) {
    const v = await f.open()
    const answer = await v.send(words)
    const source = v.latest()
    await f.env.reopenWorkspace()
    const rows = await v.rows()
    assert.equal(answer.match(/已撤回尚未执行/g)?.length, indices.length)
    for (const [i, j] of rows.entries()) {
      const closed = indices.some((x) => i === x)
      assert.equal(j.status, closed ? 'cancelled' : 'waiting_approval')
      assert.equal(j.withdrawalRequest?.messageId, closed ? source.id : undefined)
      if (closed)
        assert.match(
          answer,
          new RegExp('已撤回.*' + j.input.orderId + '.*' + (i === 2 ? '取消订单' : '退款')),
        )
      else assert.equal(j.withdrawalChoice?.messageId, v.before[i].withdrawalChoice?.messageId)
      assert.equal(
        f.env.store.state.events.filter((e) => e.taskId === j.id && e.type === 'execution.cancelled').length,
        closed ? 1 : 0,
      )
    }
  }
  assert.equal(f.traffic.length, 0)
})

test('第二条撤回事件落盘失败时两笔一起回滚，重启后仍可整批重试', async (t) => {
  const f = await setup(t),
    v = await f.open()
  const db = new DatabaseSync(join(f.env.dir, 'studio.sqlite'))
  try {
    db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON events
    WHEN json_extract(NEW.body,'$.type')='execution.cancelled'
    AND EXISTS (SELECT 1 FROM events WHERE json_extract(body,'$.type')='execution.cancelled')
    BEGIN SELECT RAISE(ABORT,'second cancel'); END`)
    const res = await f.guest.request(v.path + '/messages', { text: expand(both) })
    assert.equal(res.ok, false)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_second')
    db.close()
  }
  for (const restart of [false, true]) {
    if (restart) await f.env.reopenWorkspace()
    const rows = await v.rows()
    assert.ok(
      rows.every((j) => j.status === 'waiting_approval' && !j.withdrawalRequest && j.withdrawalChoice?.human),
    )
    assert.equal(
      f.env.store.state.events.some((e) => e.type === 'execution.cancelled'),
      false,
    )
  }
  const answer = await v.send(both)
  assert.equal(answer.match(/已撤回/g)?.length, 2)
  assert.deepEqual(
    (await v.rows()).map((j) => j.status),
    ['cancelled', 'cancelled', 'waiting_approval'],
  )
  assert.equal(f.traffic.length, 0)
})

test('带全角单号和口述前缀的别名撤回必须绑定原规则，另一业务不受影响', async (t) => {
  const f = await setup(t)
  for (const id of ['ＳＣ２０２６０５１９', 'S C 20260519']) {
    for (const alias of [false, true]) {
      const v = await f.open(alias)
      const answer = await v.send('请您撤回' + id + '的办理返款申请，保留取消订单申请')
      const row = (await v.rows())[1]
      assert.equal(row.refundWithdrawalSource?.messageId, alias ? v.latest().id : undefined)
      if (alias) {
        assert.match(answer, /不会执行.*尚未取消/)
        await v.reject(row)
      } else assert.doesNotMatch(answer, /已记录|已撤回/)
      const final = await v.send('保留甲的取消订单申请，麻烦您帮我撤回' + id + '的办理返款申请')
      if (alias) assert.match(final, /已撤回.*办理返款/)
      else assert.doesNotMatch(final, /已撤回|已确认保留/)
      const rows = await v.rows()
      assert.equal(rows[1].status, alias ? 'cancelled' : 'waiting_approval')
      assert.equal(!!rows[2].withdrawalChoice, !alias)
    }
  }
  assert.equal(f.traffic.length, 0)
})

test('同轮查询独立绑定另一单，退款审批与物流状态分开回答', async (t) => {
  const f = await setup(t)
  for (const words of [
    '甲的退款申请怎么样了？',
    '甲的退款有没有到账？',
    '甲的退款申请还在审批吗？',
    '查甲的物流',
    '查甲的订单',
    '甲的订单到哪了？',
  ]) {
    const v = await f.open()
    const answer = await v.send(withdraw + '。' + words)
    assert.match(answer, new RegExp('已撤回.*' + b), words)
    assert.match(answer, new RegExp(a + (words.includes('退款') ? '.*退款.*审批' : '.*未发货')), words)
    assert.equal((await v.rows())[1].status, 'cancelled')
    assert.equal(v.jobs().filter((j) => j.capabilityId === capabilityId).length, 2)
    assert.equal(f.traffic.length, 0)
  }
})
