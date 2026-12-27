import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { library } from '../server/knowledge.ts'
import { environment } from './httpFixture.ts'
import type { Evaluation, State } from '../shared.ts'

const run = '/evaluations/run'
const text = 'SC20260518'
const data = { id: 'guard', agentId: 'mia', expected: 'order.cancel', text }
const changed = { error: '测试用例已变化，请重新打开后核对。' }

test('旧窗口不能覆盖预期、复活已删用例或改删同 ID 的另一来源，重跑不改变定义版本', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const peer = await env.account('operator')
  const { id } = await guest.call('/sessions', {}, 201)
  for (const text of ['取消订单', data.text]) await guest.call('/sessions/' + id + '/messages', { text })
  const source = env.store.getSession(id)!.messages.findLast((m) => m.role === 'user')!
  const saved = await admin.call('/evaluations/collect', {
    agentId: 'mia',
    source: { kind: 'turn', sessionId: id },
    rows: [{ id: source.id, text, expected: data.expected }],
  })
  const caseId = saved.ids[0]
  const path = '/evaluations/' + caseId
  const snapshot = async (): Promise<State> => admin.call('/state')
  const initial = await snapshot()
  const previous = initial.evaluations.find((row) => row.id === caseId)!
  assert.equal(previous.origin?.kind, 'turn')
  assert.match(initial.evaluationVersion!, /^[a-f0-9]{64}$/)
  assert.equal((await guest.call('/state')).evaluationVersion, undefined)
  const preview = { evaluationId: caseId, previous, text, agentId: 'mia' }
  assert.equal((await admin.call('/preview', preview)).contextCount, 1)
  await peer.call(run, { ids: [caseId], evaluationVersion: initial.evaluationVersion })
  assert.equal((await snapshot()).evaluationVersion, initial.evaluationVersion)
  const old = { ...previous, previous }
  await peer.call('/evaluations', { ...old, expected: 'order.query' })
  const edited = await snapshot()
  assert.notEqual(edited.evaluationVersion, initial.evaluationVersion)
  assert.equal(edited.evaluations.at(-1)?.at, undefined)
  const stale = async () => {
    assert.deepEqual(await admin.call('/preview', preview, 409), changed)
    assert.deepEqual(await admin.call('/evaluations', old, 409), changed)
    assert.deepEqual(await admin.call(path, { previous }, 409, 'DELETE'), changed)
  }
  await stale()
  await peer.call(path, { previous: edited.evaluations.at(-1) }, 200, 'DELETE')
  await stale()
  await admin.call('/evaluations', { ...data, id: caseId, previous: null })
  await stale()
  await admin.call('/evaluations', { ...data, id: caseId, previous: null }, 409)
  const final = await snapshot()
  assert.notEqual(final.evaluationVersion, initial.evaluationVersion)
  assert.equal(final.evaluations.at(-1)?.origin, undefined)
  await env.reopenWorkspace()
  assert.equal((await snapshot()).evaluationVersion, final.evaluationVersion)
})

test('删除失败项后旧套件不能跑全量、批次、快照或回滚，冲突不产生额外写入', async (t) => {
  const {
    admin,
    store: { state },
  } = await environment(t)
  await admin.call('/evaluations', { ...data, text: '   ' }, 400)
  await admin.call('/evaluations', data)
  const { evaluationVersion } = await admin.call('/state')
  await admin.call('/versions', { note: '仍有失败', evaluationVersion }, 400)
  assert.equal(state.evaluations.at(-1)?.passed, false)
  await admin.call('/evaluations/' + data.id, { previous: data }, 200, 'DELETE')
  const before = structuredClone(state)
  const rollback = '/versions/' + state.versions[0].id + '/rollback'
  for (const [path, body] of [
    [run, {}],
    [run, { ids: [state.evaluations[0].id] }],
    ['/versions', { note: '过期' }],
    [rollback, {}],
  ] as const)
    assert.deepEqual(await admin.call(path, { ...body, evaluationVersion }, 409), changed)
  assert.deepEqual(state, before)
  const current = await admin.call('/state')
  await admin.call('/versions', { note: '已重新核对', evaluationVersion: current.evaluationVersion })
  assert.equal(state.versions.length, before.versions.length + 1)
})

async function workload(t: TestContext) {
  const env = await environment(t)
  const { state } = env.store
  const { id } = await env.guest.call('/sessions', {}, 201)
  const session = env.store.getSession(id)!
  session.messages = [...Array<string>(38).fill('营业时间'), '取消订单', '查物流 SC20260519', text].map(
    (text, i) => ({
      text,
      id: 'm' + i,
      role: 'user',
      createdAt: i,
    }),
  )
  const origin = { kind: 'turn' as const, messageId: 'm40', sessionId: id }
  state.evaluations = Array.from({ length: 100 }, (_, i) => ({ ...data, id: 'e' + i, origin }))
  const paths = [
    [run, {}],
    [run, { ids: state.evaluations.slice(0, 30).map((e) => e.id) }],
    ['/versions', { note: '多轮检查' }],
    ['/versions/' + state.versions[0].id + '/rollback', {}],
  ] as const
  // Trigger only after planning the first row. A single uninterrupted
  // computation will finish and commit before this callback can run.
  function during(action: () => void) {
    const first = state.evaluations[0]
    const { expected } = first
    let fired = false
    Object.defineProperty(first, 'expected', {
      configurable: true,
      enumerable: true,
      get() {
        Object.defineProperty(first, 'expected', { value: expected, writable: true })
        setImmediate(() => {
          action()
          fired = true
        })
        return expected
      },
    })
    return () => assert.ok(fired)
  }
  return { ...env, session, state, paths, during }
}

test('全量、指定批次、快照和回滚在途撤回知识时整批拒写，允许在原轮后新增消息', async (t) => {
  const { dir, admin, state, paths, during, session } = await workload(t)
  const peer = library(dir, 'platform')
  try {
    const document = {
      id: 'rare',
      title: '星光会员积分',
      keywords: ['星光会员积分'],
      content: '有效期为七天。',
    }
    for (const [path, body] of paths) {
      peer.save([document], true)
      const before = structuredClone(state)
      const fired = during(() => {
        peer.remove(document.id, true)
      })
      const response = await admin.request(path, body)
      assert.equal(response.status, 409, path)
      assert.equal(response.headers.has('x-servicecat-knowledge'), false)
      fired()
      assert.deepEqual(state, before)
    }
  } finally {
    peer.close()
  }
  const appended = during(() =>
    session.messages.push({ id: 'new', text: '补充信息', role: 'user', createdAt: 100 }),
  )
  const rows: Evaluation[] = await admin.call(run, {})
  appended()
  assert.equal(rows.length, 100)
  assert.ok(rows.every((row) => row.actual === data.expected && row.passed))
  assert.deepEqual(state.tasks, [])
})

test('在途编辑、原文修改、门禁变化与授权撤销均不能提交旧判定', async (t) => {
  const { dir, admin, state, session, paths, during, account } = await workload(t)
  const old = state.evaluations
  const index = state.events.length
  const preserved = state.versions
  const edited = { ...old[0], expected: 'unknown' }
  during(() => {
    state.evaluations = [edited, ...old.slice(1)]
  })
  await admin.call(run, {}, 409)
  assert.equal(state.evaluations[0], edited)
  state.evaluations = old
  const m = session.messages[0]
  const original = m.text
  during(() => {
    m.text = '查订单 SC20260518'
  })
  await admin.call(run, {}, 409)
  m.text = original
  for (const [path, body] of paths.slice(2)) {
    const prior = state.release
    during(() => {
      state.release = structuredClone(prior) ?? ({ config: { enabled: true } } as State['release'])
    })
    await admin.call(path, body, 409)
    state.release = prior
  }
  const peer = new DatabaseSync(join(dir, 'auth.sqlite'))
  try {
    for (const [i, [path, body]] of paths.entries()) {
      const op = await account('operator', 'formal' + i)
      during(() =>
        peer
          .prepare('DELETE FROM logins WHERE account_id=(SELECT id FROM accounts WHERE name=?)')
          .run('formal' + i),
      )
      await op.call(path, body, 403)
    }
  } finally {
    peer.close()
  }
  assert.equal(state.versions, preserved)
  assert.ok(state.evaluations.every((e) => !e.at))
  assert.equal(
    state.events
      .slice(index)
      .filter((e) => e.type.startsWith('config.evaluations') || e.type.startsWith('config.version')).length,
    0,
  )
})

test('正式评测断开后停止计算，重试只提交一次，已保存结果和审计可重启恢复', async (t) => {
  const env = await workload(t)
  const { admin, server, state } = env
  const controller = new AbortController()
  let count = 0
  for (const row of state.evaluations) {
    const { expected } = row
    Object.defineProperty(row, 'expected', {
      configurable: true,
      enumerable: true,
      get() {
        Object.defineProperty(row, 'expected', { value: expected, writable: true })
        if (++count === 1) controller.abort()
        return expected
      },
    })
  }
  const closed = new Promise<boolean>((resolve) =>
    server.prependOnceListener('request', (_, res) => res.once('close', () => resolve(res.writableFinished))),
  )
  await assert.rejects(admin.call(run, {}, 200, 'POST', controller.signal), { name: 'AbortError' })
  assert.equal(await closed, false)
  await tick()
  assert.ok(count > 0 && count < 100)
  assert.ok(state.evaluations.every((row) => row.at === undefined))
  const events = () => state.events.filter((e) => e.type === 'config.evaluations.run')
  assert.equal(events().length, 0)
  const rows = await admin.call(run, {})
  assert.equal(events().length, 1)
  assert.equal(events()[0].data.operator, 'admin')
  await env.reopenWorkspace()
  assert.deepEqual(env.store.state.evaluations, rows)
  assert.deepEqual(env.store.state.tasks, [])
  assert.equal(env.store.state.events.filter((e) => e.type === 'config.evaluations.run').length, 1)
})
