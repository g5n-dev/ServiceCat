import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import type { SandboxEvaluation } from '../sandbox.ts'
import { library } from '../server/knowledge.ts'
import { evaluateSandbox, evaluateSandboxAsync } from '../server/sandbox.ts'
import { seed } from '../server/seed.ts'
import { environment } from './httpFixture.ts'

const sandbox = { tools: {} }
const text = '星光会员积分'
const stale = { error: '样本、智能体或意图已变化，请刷新来源后重试。' }
const run = '/evaluations/run'
const branch = '/evaluations/branch'

async function batch(t: TestContext, count = 40) {
  const env = await environment(t)
  const { state } = env.store
  const { id } = await env.guest.call('/sessions', { channel: 'voice', agentId: 'mia' }, 201)
  const session = env.store.getSession(id)!
  session.messages = [...Array<string>(40).fill('营业时间'), text].map((text, i) => ({
    id: 'm' + i,
    role: 'user',
    createdAt: i,
    text,
  }))
  state.evaluations = Array.from({ length: count }, (_, i) => ({
    id: 'sample-' + i,
    agentId: 'mia',
    text,
    expected: 'knowledge.query',
    origin: { kind: 'turn', sessionId: id, messageId: 'm40' },
  }))
  // Enqueue a competing write just before Express reads the body. It must
  // run at the next event-loop turn, not before the request was accepted.
  function during(action: () => void) {
    env.server.prependOnceListener('request', (req, res) => {
      req.once('end', () =>
        setImmediate(() => {
          assert.equal(res.writableEnded, false)
          action()
        }),
      )
    })
  }
  const input = { sessionId: id, messageId: 'm40', inputs: Array(8).fill(text), sandbox }
  return { ...env, session, state, input, during }
}

test('异步沙盒保持顺序和结果，取消覆盖开始前、切片中及最后一行，预算跨切片累计', async () => {
  const state = seed(false)
  state.evaluations = Array.from({ length: 64 }, (_, i) => ({
    id: 'e' + i,
    agentId: 'mia',
    text,
    expected: 'unknown',
  }))
  const before = structuredClone(state)
  const clean = (rows: SandboxEvaluation[]) => rows.map(({ at: _, ...row }) => row)
  const sync = evaluateSandbox(state, sandbox)
  const play = (signal: AbortSignal) => evaluateSandboxAsync(state, sandbox, undefined, signal)
  assert.deepEqual(clean(await play(new AbortController().signal)), clean(sync))
  await assert.rejects(play(AbortSignal.abort()), { name: 'AbortError' })
  const early = new AbortController()
  let seen = 0
  const read = () => {
    if (!seen++) setImmediate(() => early.abort())
    return []
  }
  await assert.rejects(evaluateSandboxAsync(state, sandbox, read, early.signal), { name: 'AbortError' })
  assert.ok(seen > 0 && seen < state.evaluations.length)
  assert.deepEqual(state, before)
  const last = new AbortController()
  state.evaluations = [state.evaluations[0]]
  await assert.rejects(
    evaluateSandboxAsync(
      state,
      sandbox,
      () => {
        last.abort()
        return []
      },
      last.signal,
    ),
    { name: 'AbortError' },
  )
  state.evaluations = Array.from({ length: 250 }, (_, i) => ({
    ...state.evaluations[0],
    id: 'e' + i,
    text: '字'.repeat(12000),
  }))
  await assert.rejects(play(new AbortController().signal), /8 MiB/)
})

test('真实 HTTP 客户端中止后不再读取剩余样本，不结束响应、不落库，重跑可用', async (t) => {
  const { admin, server, state } = await batch(t, 100)
  const controller = new AbortController()
  const observed = new Set<string>()
  for (const row of state.evaluations) {
    const value = row.expected
    Object.defineProperty(row, 'expected', {
      get() {
        observed.add(row.id)
        if (observed.size === 1) controller.abort()
        return value
      },
    })
  }
  const closed = new Promise<boolean>((resolve) =>
    server.prependOnceListener('request', (_req, res) => {
      res.once('close', () => resolve(res.writableFinished))
    }),
  )
  await assert.rejects(admin.call(run, { sandbox }, 200, 'POST', controller.signal), { name: 'AbortError' })
  assert.equal(await closed, false)
  const count = observed.size
  await tick()
  assert.ok(count > 0 && count < 100)
  assert.equal(observed.size, count)
  assert.equal((await admin.call(run, { sandbox })).length, 100)
  assert.ok(state.evaluations.every((row) => row.at === undefined))
  assert.deepEqual(state.tasks, [])
})

test('只读批次绑定输入配置、原始前文与账号，未来消息不污染历史，登录失效无报告', async (t) => {
  const { dir, admin, state, session, during, input } = await batch(t)
  during(() => session.messages.push({ id: 'future', text: '新问题', role: 'user', createdAt: 42 }))
  const rows: SandboxEvaluation[] = await admin.call(run, { sandbox })
  assert.equal(rows.length, 40)
  assert.ok(rows.every((r) => r.contextCount === 40))
  during(() => {
    session.messages[1].text = '取消订单'
  })
  assert.deepEqual(await admin.call(run, { sandbox }, 409), stale)
  during(() => {
    session.messages[0].caseInfo = { interrupted: true }
  })
  assert.deepEqual(await admin.call(branch, input, 409), stale)
  during(() => {
    state.rules = [...state.rules]
  })
  assert.deepEqual(await admin.call(run, { sandbox }, 409), stale)
  during(() => {
    state.policy = { ...state.policy, minConfidence: 0.96 }
  })
  assert.deepEqual(await admin.call(branch, input, 409), stale)
  const db = new DatabaseSync(join(dir, 'auth.sqlite'))
  try {
    during(() => db.exec('DELETE FROM logins'))
    assert.deepEqual(await admin.call(run, { sandbox }, 403), { error: '没有此操作的权限' })
  } finally {
    db.close()
  }
  assert.deepEqual(state.tasks, [])
  assert.ok(state.evaluations.every((row) => row.at === undefined))
})

test('平台和租户的跨连接发布、撤回与独占锁均禁止交付混版，草稿变化不影响已发布结果', async (t) => {
  const { dir, admin, guest, state, during, input } = await batch(t)
  const doc = { id: 'points', title: text, keywords: ['积分有效期'], content: '会员积分有效期为七天。' }
  const stamp = '/knowledge/index-version'
  await guest.call(stamp, undefined, 403)
  const version = async () => (await admin.call(stamp)).indexVersion
  const original = await version()
  assert.equal(original, (await admin.call('/knowledge')).indexVersion)
  for (const scope of ['platform', 'tenant'] as const) {
    const peer = library(dir, scope)
    try {
      during(() => peer.save([doc], true))
      assert.deepEqual(await admin.call(run, { sandbox }, 409), stale)
      const current = await version()
      assert.notEqual(current, original)
      during(() => peer.save([{ ...doc, content: '未发布修订' }], false))
      const rows: SandboxEvaluation[] = await admin.call(run, { sandbox })
      assert.ok(rows.length === 40 && rows.every((r) => r.actual === 'knowledge.query'))
      assert.equal(await version(), current)
      during(() => peer.remove(doc.id, true))
      assert.deepEqual(await admin.call(branch, input, 409), stale)
      peer.db.exec('BEGIN EXCLUSIVE')
      assert.deepEqual(await admin.call(stamp, undefined, 409), stale)
      assert.deepEqual(await admin.call(run, { sandbox }, 409), stale)
      peer.db.exec('ROLLBACK')
      during(() => peer.db.exec('BEGIN EXCLUSIVE'))
      assert.deepEqual(await admin.call(branch, input, 409), stale)
      peer.db.exec('ROLLBACK')
      assert.equal((await admin.call(branch, input)).contextCount, 40)
      const after: SandboxEvaluation[] = await admin.call(run, { sandbox })
      assert.ok(after.every((row) => row.actual === 'unknown'))
    } finally {
      peer.close()
    }
  }
  assert.deepEqual(state.tasks, [])
})

test('证据预演在交付前重新确认批次修订，冲突无收录也无正式结果', async (t) => {
  const { dir, admin, state, during } = await batch(t)
  const sampleRun = 'replay'
  await admin.call('/evidence/import', {
    run: sampleRun,
    rows: Array.from({ length: 30 }, (_, i) => ({ sampleId: String(i), userText: text })),
  })
  const { run: source, a } = await admin.call('/evidence/report?run=' + sampleRun)
  const input = {
    agentId: 'mia',
    source: { kind: 'evidence', run: sampleRun, revision: source.revision },
    sandbox,
    rows: a.map(({ id }: { id: string }) => ({ id, text, expected: 'unknown' })),
  }
  const before = structuredClone(state.evaluations)
  assert.equal((await admin.call('/evaluations/rehearse', input)).length, 30)
  const peer = new DatabaseSync(join(dir, 'evidence.sqlite'))
  try {
    during(() =>
      peer
        .prepare("UPDATE evidence SET doc=json_set(doc,'$.revision',?) WHERE name=?")
        .run(randomUUID(), sampleRun),
    )
    assert.deepEqual(await admin.call('/evaluations/rehearse', input, 409), stale)
  } finally {
    peer.close()
  }
  assert.deepEqual(state.evaluations, before)
})

test('实际知识到期及回拨令在途回放失效，重读版本无需返回知识文本', async (t) => {
  const { dir, admin, input, during } = await batch(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const peer = library(dir, 'platform')
  try {
    peer.save(
      [
        {
          id: 'points',
          title: text,
          keywords: [text],
          content: '仅供核验的旧资料。',
          pauseWhenDue: true,
          reviewAfterDays: 1,
          sourceUpdatedAt: now - 86400000 + 500,
        },
      ],
      true,
    )
    const stamp = () => admin.call('/knowledge/index-version')
    const before = await stamp()
    assert.deepEqual(Object.keys(before).sort(), ['indexVersion', 'replayVersion'])
    assert.match(before.replayVersion, /^[a-f0-9]{64}$/)
    during(() => {
      now += 500
    })
    assert.deepEqual(await admin.call(branch, input, 409), stale)
    const after = await stamp()
    assert.equal(before.indexVersion, after.indexVersion)
    assert.notEqual(before.replayVersion, after.replayVersion)
    const report = await admin.call(branch, input)
    assert.ok(!JSON.stringify(report).includes('仅供核验的旧资料'))
    during(() => {
      now -= 500
    })
    assert.deepEqual(await admin.call(run, { sandbox }, 409), stale)
    assert.deepEqual(await stamp(), before)
  } finally {
    peer.close()
  }
})

test('重新聚焦之前跨库撤回，旧预演不得写入，重跑收录不携带知识版本或模拟结果', async (t) => {
  const { dir, admin, session, state } = await batch(t)
  const data = {
    agentId: 'mia',
    source: { kind: 'turn', sessionId: session.id },
    rows: [{ id: 'm40', text: '查订单 SC20260518', expected: 'order.query' }],
  }
  const version = async () => (await admin.call('/knowledge/index-version')).replayVersion
  const old = await version()
  const peer = library(dir, 'platform')
  const before = structuredClone(state.evaluations)
  const save = '/evaluations/collect'
  try {
    peer.save([{ id: 'extra', title: text, keywords: [text], content: '公开资料' }], true)
    peer.remove('extra', true)
    await admin.call(save, { ...data, replayVersion: 'broken' }, 400)
    assert.deepEqual(await admin.call(save, { ...data, replayVersion: old }, 409), {
      error: '知识库已更新，请重新运行。',
    })
    assert.deepEqual(state.evaluations, before)
    const current = await version()
    const expectedVersion = state.workspaceHistory?.[0]?.seq ?? 0
    await admin.call('/policy', { ...state.policy, minConfidence: 0.99 })
    assert.notEqual(state.workspaceHistory?.[0]?.seq, expectedVersion)
    assert.deepEqual(await admin.call(save, { ...data, replayVersion: current, expectedVersion }, 409), stale)
    peer.db.exec('BEGIN EXCLUSIVE')
    await admin.call(save, { ...data, replayVersion: current }, 409)
    peer.db.exec('ROLLBACK')
    assert.deepEqual(state.evaluations, before)
    assert.equal(
      (
        await admin.call(save, {
          ...data,
          replayVersion: current,
          expectedVersion: state.workspaceHistory?.[0]?.seq,
        })
      ).added,
      1,
    )
    const row = state.evaluations.at(-1)!
    assert.equal(row.text, data.rows[0].text)
    assert.equal('replayVersion' in row, false)
    assert.equal('steps' in row, false)
  } finally {
    peer.close()
  }
})
