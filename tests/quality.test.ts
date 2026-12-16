import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { environment } from './httpFixture.ts'
import type { State } from '../shared.ts'
import type { PromptProfile, Comparison } from '../quality.ts'

test('承接话术隔离草稿与发布，拒绝旧版本和无效变量，回滚、重启保留真实回复', async (t) => {
  const { admin, guest, account, reopenWorkspace } = await environment(t)
  const op = await account('operator')
  const agent = await account('agent')
  const path = '/quality/prompts/mia'
  await guest.call(path, undefined, 403)
  await agent.call(path, undefined, 403)
  const before: PromptProfile = await op.call(path)
  const next = {
    ...before.live,
    revision: before.revision,
    prompt: '请一次只问一个问题',
    phrases: {
      ...before.live.phrases,
      greeting: '{customer}，我是{agent}。',
      approval: '已收到 {service}。{reason}',
      handoff: '将由同事继续接待。',
    },
    note: '一版',
  }
  const { id } = await guest.call('/sessions', {}, 201)
  const ask = async (text: string) => {
    await guest.call('/sessions/' + id + '/messages', { text })
    return (await guest.call('/state')).sessions[0].messages.at(-1).text
  }
  await op.call(path + '/draft', { ...next, phrases: { ...next.phrases, greeting: '{secret}' } }, 400)
  await op.call(path + '/draft', { ...next, phrases: { ...next.phrases, approval: '已执行' } }, 400)
  const draft: PromptProfile = await op.call(path + '/draft', next)
  assert.equal(draft.live.prompt, before.live.prompt)
  assert.equal(await ask('你好'), before.live.phrases.greeting)
  await op.call(path + '/publish', next, 409)
  const preview = await op.call(path + '/preview', { ...next, scene: 'greeting', model: false })
  assert.equal(preview.candidate.reply, '顾客，我是小喵客服。')
  assert.ok(preview.candidate.system.includes(next.prompt))
  const after: PromptProfile = await op.call(path + '/publish', { ...next, revision: draft.revision })
  assert.equal(after.history[0].prompt, before.live.prompt)
  assert.equal(after.draft, undefined)
  assert.equal(await ask('你好'), '匿名访客，我是小喵客服。')
  const state: State = await admin.call('/state')
  assert.equal(state.promptProfiles, undefined)
  await op.call('/agents', { ...state.agents[0], description: '重命名描述' })
  await reopenWorkspace()
  assert.equal((await op.call(path)).live.prompt, next.prompt)
  assert.match(await ask('请取消昨天的订单'), /已收到.*人工审批.*尚未执行/)
  assert.equal(await ask('请转人工客服'), next.phrases.handoff)
  await op.call('/versions/' + state.versions[0].id + '/rollback', {})
  assert.deepEqual((await op.call(path)).live, before.live)
  assert.ok(!JSON.stringify(await guest.call('/state')).includes(next.prompt))
})

test('策略对比不执行任务，阻断回退、陈旧报告和重复应用，通过时自动备份', async (t) => {
  const { admin, account, guest } = await environment(t)
  const op = await account('operator')
  const state: State = await admin.call('/state')
  const compare = (data: object): Promise<Comparison> =>
    op.call('/quality/compare', { policy: { ...state.policy, ...data } })
  const path = '/quality/apply'
  const bad = await compare({ minConfidence: 1 })
  assert.ok(bad.regressed > 0)
  assert.ok(bad.next.blocked > bad.live.blocked)
  await op.call(path, { id: bad.id }, 409)
  const stale = await compare({ approval: 'all' })
  await op.call('/evaluations', {
    agentId: 'mia',
    id: randomUUID(),
    text: '请转人工',
    expected: 'human.transfer',
  })
  await op.call(path, { id: stale.id }, 409)
  const good = await compare({ approval: 'all' })
  assert.equal(good.total, state.evaluations.length + 1)
  assert.equal(good.next.passed, good.total)
  assert.ok(good.next.approval > good.live.approval)
  await guest.call(path, { id: good.id }, 403)
  await op.call(path, { id: good.id })
  await op.call(path, { id: good.id }, 409)
  const updated: State = await admin.call('/state')
  assert.equal(updated.policy.approval, 'all')
  assert.equal(updated.versions[0].policy.approval, 'write')
  assert.equal(updated.sessions.length, 0)
  assert.equal(updated.tasks.length, 0)
  assert.deepEqual(updated.orders, state.orders)
})

import { buildTurns, percentile, turnStatus } from '../turns.ts'
test('新一轮发言与前轮审批回执分开，历史查询及人工回复保持原轮次', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const s = await guest.call('/sessions', {}, 201)
  const path = '/sessions/' + s.id
  await guest.call(path + '/messages', { text: '帮我取消订单 SC20260518' })
  const job = (await admin.call('/state')).tasks[0]
  await guest.call(path + '/messages', { text: '查询订单 SC20260519' })
  await reopenWorkspace()
  await admin.call('/tasks/' + job.id + '/approve', {})
  await guest.call(path + '/messages', { text: '嗯嗯' })
  await guest.call(path + '/takeover', {})
  await guest.call(path + '/messages', { text: '请查收补充材料' })
  await admin.call(path + '/messages', { text: '已经收到' })
  const turns = buildTurns(await admin.call('/state')).sort((a, b) => a.ordinal - b.ordinal)
  assert.equal(turns.length, 4)
  const [a, b, nod, manual] = turns
  assert.equal(new Set(turns.map((t) => t.traceId)).size, 4)
  assert.equal(a.jobs[0].status, 'completed')
  assert.ok(a.events.some((e) => e.type === 'execution.approved'))
  assert.ok(a.events.some((e) => e.type === 'execution.completed'))
  assert.ok(a.responses.some((m) => m.text.includes('已取消')))
  assert.equal(
    b.events.some((e) => e.taskId === job.id),
    false,
  )
  assert.equal(b.responses.length, 1)
  assert.equal(turnStatus(nod), '短回应')
  assert.equal(manual.responses[0].text, '已经收到')
  assert.equal(manual.events.filter((e) => e.type === 'message.operator').length, 1)
  assert.ok(percentile(turns, 0.95)! >= 0)
  assert.equal(percentile([nod], 0.95), undefined)
})

test('新语音的预识别和最终查询同轮，之前的回复与后续的用户操作互不混淆', async (t) => {
  const { admin, store } = await environment(t)
  const s = await admin.call('/sessions', { agentId: 'mia', channel: 'voice' }, 201)
  const path = '/sessions/' + s.id
  await admin.call(path + '/messages', { text: '你好' })
  const speechId = randomUUID()
  store.emit('audio.speech.started', s.id, { speechId })
  store.emit('asr.preview', s.id, { speechId })
  store.save()
  await admin.call(path + '/partial', { text: '查物流' })
  store.emit('asr.completed', s.id, { speechId, latencyMs: 157 })
  store.save()
  await admin.call(path + '/messages', { text: '查物流 SC20260519', clientMessageId: speechId })
  const [current, old] = buildTurns(await admin.call('/state'))
  assert.equal(current.traceId, speechId)
  for (const type of [
    'audio.speech.started',
    'asr.preview',
    'asr.completed',
    'asr.partial.received',
    'intent.hypothesis.updated',
    'message.received',
    'intent.recognized',
    'response.generated',
  ])
    assert.ok(
      current.events.some((e) => e.type === type),
      type,
    )
  assert.ok(!old.events.some((e) => e.type.startsWith('asr.')))
})

test('进程重启清理僵死的生成状态，给原轮一次中断反馈，不自动重放', async (t) => {
  const env = await environment(t)
  const { admin, guest } = env
  const s = await guest.call('/sessions', {}, 201)
  const thread = env.store.getSession(s.id)!
  const turnId = randomUUID()
  thread.pendingReply = { text: '等待中', startedAt: Date.now() - 8000, turnId }
  thread.messages.push(
    { id: turnId, turnId, text: '问题', role: 'user', createdAt: Date.now() },
    {
      id: randomUUID(),
      turnId,
      text: '只收到一半',
      role: 'assistant',
      streaming: true,
      createdAt: Date.now(),
    },
  )
  env.store.emit('message.received', thread.id, { messageId: turnId })
  env.store.save()
  for (let i = 0; i < 2; i++) {
    await env.reopenWorkspace()
    const data: State = await admin.call('/state')
    assert.equal(data.sessions[0].pendingReply, undefined)
    assert.equal(
      data.sessions[0].messages.some((m) => m.streaming),
      false,
    )
    assert.equal(data.sessions[0].messages.filter((m) => m.text.includes('重启中断')).length, 1)
    assert.equal(data.events.filter((e) => e.type === 'runtime.recovered').length, 1)
    assert.equal(turnStatus(buildTurns(data)[0]), '已打断')
    assert.equal(data.tasks.length, 0)
  }
})

test('回滚使用当前正式用例重新对照两版，允许恢复，拒绝引入新失败且不留下额外备份', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const read = async (): Promise<State> => admin.call('/state')
  const saved = await admin.call('/versions', { note: '可恢复版本' })
  const before = await read()
  await admin.call('/policy', { ...before.policy, minConfidence: 1 })
  const run = await admin.call('/evaluations/run', {})
  assert.ok(run.some((e: { passed: boolean }) => !e.passed))
  await admin.call('/versions', { note: '不合格版本' }, 400)
  await admin.call('/versions/' + saved.id + '/rollback', {})
  const restored = await read()
  assert.deepEqual(restored.policy, before.policy)
  assert.equal(restored.versions[0].policy.minConfidence, 1)
  // An unrelated, newly added failure does not mask other regressions.
  await admin.call('/evaluations', {
    id: randomUUID(),
    agentId: 'mia',
    text: '转人工',
    expected: 'order.query',
  })
  const live = await read()
  const rejected = await admin.call('/versions/' + restored.versions[0].id + '/rollback', {}, 400)
  assert.match(JSON.stringify(rejected), /回滚会导致已通过的正式用例失败/)
  await reopenWorkspace()
  const unchanged = await read()
  assert.deepEqual(unchanged.versions, live.versions)
  assert.deepEqual(unchanged.policy, live.policy)
  assert.deepEqual(unchanged.evaluations, live.evaluations)
  await admin.call('/versions/' + saved.id + '/rollback', {})
})

test('快照按需核对已标注 Badcase，回滚只拦截新增失败，不重复评测已转正式的样本', async (t) => {
  const { admin, reopenWorkspace } = await environment(t)
  const read = async (): Promise<State> => admin.call('/state')
  const original = await read()
  const saved = await admin.call('/versions', { note: '修复前' })
  const create = (text: string) =>
    admin.call(
      '/badcases',
      {
        text,
        agentId: 'mia',
        expected: 'order.refund',
        cause: 'intent',
        status: 'open',
        owner: '',
        notes: '',
        outcome: '',
      },
      201,
    )
  const issue = await create('请求原路返款')
  const strict = { note: '严格回归', checkBadCases: true }
  const failed = await admin.call('/versions', strict, 409)
  assert.equal(failed.badCaseId, issue.id)
  assert.equal((await read()).versions.length, original.versions.length + 1)
  const rule = original.rules.find((r) => r.type === 'order.refund')!
  await admin.call('/rules', { ...rule, keywords: [...rule.keywords, '原路返款'] })
  const fixed = await admin.call('/versions', strict)
  await create('转人工')
  const before = await read()
  const blocked = await admin.call('/versions/' + saved.id + '/rollback', {}, 409)
  assert.equal(blocked.badCaseId, issue.id)
  await reopenWorkspace()
  const after = await read()
  assert.deepEqual(after.versions, before.versions)
  assert.deepEqual(after.rules, before.rules)
  assert.deepEqual(after.badCases, before.badCases)
  assert.deepEqual(after.evaluations, before.evaluations)
  await admin.call('/versions/' + fixed.id + '/rollback', {})
  await admin.call('/badcases/' + issue.id + '/promote', { updatedAt: issue.updatedAt })
  await admin.call('/versions/' + saved.id + '/rollback', {}, 400)
})
