import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { FlowNode, Session } from '../shared.ts'
import { environment } from './httpFixture.ts'

async function fixture(t: TestContext) {
  const env = await environment(t)
  const { admin, guest } = env
  const { id }: Session = await guest.call('/sessions', {}, 201)
  const other: Session = await guest.call('/sessions', {}, 201)
  const path = '/sessions/' + id
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  const row = db.prepare('SELECT body FROM sessions WHERE id=?')
  const read = (): Session => JSON.parse(String(row.get(id)!.body))
  const job = (id: string) => JSON.parse(String(db.prepare('SELECT body FROM jobs WHERE id=?').get(id)!.body))
  const live = () => env.store.getSession(id)!
  const flush = () => admin.call('/sessions/' + other.id + '/read', {})
  const count = (type: string) =>
    db.prepare("SELECT count(*) as n FROM events WHERE json_extract(body,'$.type')=?").get(type)?.n
  async function reject(type: string, fn: () => Promise<void>, taskId?: string) {
    db.exec(`CREATE TRIGGER reject_write BEFORE INSERT ON events
      WHEN json_extract(NEW.body,'$.type')='${type}'
      ${taskId ? "AND json_extract(NEW.body,'$.taskId')='" + taskId + "'" : ''}
      BEGIN SELECT RAISE(ABORT,'test_rejected'); END`)
    try {
      await fn()
    } finally {
      db.exec('DROP TRIGGER reject_write')
    }
  }
  async function waitFlow(lookup: boolean) {
    const nodes: FlowNode[] = [
      {
        id: 'start',
        type: 'trigger',
        x: 0,
        y: 0,
        label: '咨询',
        value: lookup ? 'knowledge.query' : 'order.query',
      },
    ]
    if (lookup)
      nodes.push({ id: 'lookup', type: 'capability', x: 200, y: 0, label: '检索', value: 'knowledge.query' })
    nodes.push(
      { id: 'hold', type: 'wait', x: 400, y: 0, label: '延时回复', value: '2500' },
      { id: 'answer', type: 'reply', x: 600, y: 0, label: '回复', value: lookup ? '{{result}}' : '请稍候' },
    )
    const edges = nodes.slice(1).map(({ id }, i) => ({ id: 'line' + i, source: nodes[i].id, target: id }))
    await admin.call('/flows', { id: 'wait-policy', name: '售后', enabled: true, nodes, edges })
    await admin.call('/agents', { ...env.store.state.agents[0], flowId: 'wait-policy' })
  }
  return { env, admin, guest, path, live, read, job, count, flush, reject, waitFlow }
}

async function until(ready: () => boolean) {
  const end = Date.now() + 1500
  while (!ready() && Date.now() < end) await delay(5)
  assert.ok(ready())
}

test('最终回复拒写不把未提交消息带给其他会话，不重放已提交的订单任务', async (t) => {
  const { guest, env, path, live, read, flush, count, reject } = await fixture(t)
  const data = { text: '查询订单 SC20260519', clientMessageId: randomUUID() }
  await reject('response.generated', async () => {
    await guest.call(path + '/messages', data, 400)
    assert.equal(read().pendingReply, undefined)
    assert.deepEqual(
      read().messages.map((m) => m.role),
      ['user', 'system'],
    )
    assert.match(read().messages[1].text, /保存失败/)
    assert.equal(read().messages[1].turnId, read().messages[0].id)
    await flush()
    assert.deepEqual(await guest.call(path + '/messages', data), { ok: true, duplicate: true })
  })
  for (const reopen of [false, true]) {
    if (reopen) await env.reopenWorkspace()
    await flush()
    assert.equal(count('response.generated'), 0)
    assert.equal(count('response.failed'), 1)
    assert.equal(count('execution.completed'), 1)
    assert.equal(env.store.state.tasks[0].attempts, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(live())), read())
  }
})

test('最终回复拒写不让已被正式发言取代的临时意图在下一轮复用', async (t) => {
  const { guest, env, path, live, read, count, reject } = await fixture(t)
  await guest.call(path + '/partial', { text: '查订单 SC20260518' })
  const before = read().intents[0]
  assert.equal(before.status, 'provisional')
  await reject('response.generated', async () => {
    await guest.call(path + '/messages', { text: '你好' }, 400)
    assert.equal(read().intents[0].status, 'cancelled')
    assert.equal(live().intents[0].status, 'cancelled')
  })
  await env.reopenWorkspace()
  assert.equal(count('intent.withdrawn'), 1)
  await guest.call(path + '/messages', { text: '查订单' })
  assert.notEqual(read().intents.at(-1)!.id, before.id)
  assert.equal(read().intents.at(-1)!.status, 'missing')
  assert.equal(env.store.state.tasks.length, 0)
})

test('补单失败时撤销本轮对前一轮意图的替换事件，原意图仍能正常补单', async (t) => {
  const { guest, admin, env, path, read, reject, count, flush } = await fixture(t)
  await guest.call(path + '/messages', { text: '查订单' })
  const original = read().intents[0]
  assert.equal(original.status, 'missing')
  const policy = env.store.state.policy
  await admin.call('/policy', { ...policy, minConfidence: 1 })
  await reject('response.generated', async () => {
    await guest.call(path + '/messages', { text: 'SC20260519' }, 400)
    await flush()
    assert.deepEqual(read().intents, [original])
    assert.equal(count('intent.superseded'), 0)
  })
  await env.reopenWorkspace()
  assert.equal(count('intent.superseded'), 0)
  await admin.call('/policy', policy)
  await guest.call(path + '/messages', { text: 'SC20260519' })
  assert.equal(count('intent.superseded'), 1)
  assert.equal(read().intents.at(-1)!.resumesId, original.id)
  assert.equal(read().intents.at(-1)!.status, 'completed')
})

test('内建动作派发被拒后只保留失败，其他会话可提交且重开不自动执行', async (t) => {
  const { guest, env, path, job, read, flush, count, reject } = await fixture(t)
  await reject('execution.dispatched', async () => {
    await guest.call(path + '/messages', { text: '查询订单 SC20260519' })
    await flush()
  })
  for (const reopen of [false, true]) {
    if (reopen) await env.reopenWorkspace()
    const [task] = env.store.state.tasks
    assert.equal(task.status, 'failed')
    assert.equal(task.attempts, 1)
    assert.equal(job(task.id).status, 'failed')
    assert.equal(read().intents[0].status, 'failed')
    assert.match(read().messages.at(-1)!.text, /失败/)
    assert.equal(count('execution.dispatched'), 0)
    assert.equal(count('execution.completed'), 0)
    assert.equal(count('execution.failed'), 1)
  }
})

test('只拒绝子任务撤销时父任务、子任务、意图和用户回执一起回滚，可原样重试', async (t) => {
  const { guest, admin, env, path, live, job, read, count, reject } = await fixture(t)
  const { policy, rules } = env.store.state
  await admin.call('/policy', { ...policy, approval: 'all' })
  await admin.call('/rules/priority/apply', {
    base: rules,
    rules: rules.map(({ id, priority }) => ({
      id,
      priority,
      parentId: id === 'order.cancel' ? 'order.query' : undefined,
    })),
  })
  await guest.call(path + '/messages', { text: '帮我查询昨天的订单，没发货就取消' })
  const parent = env.store.state.tasks.find((j) => j.capabilityId === 'order.query')!
  const child = env.store.state.tasks.find((j) => j.capabilityId === 'order.cancel')!
  assert.equal(child.dependsOn, parent.id)
  const before = read()
  const cancel = '/tasks/' + parent.id + '/cancel'
  await reject(
    'execution.cancelled',
    async () => {
      await admin.call(cancel, {}, 400)
      assert.equal(parent.status, 'waiting_approval')
      assert.equal(child.status, 'queued')
      assert.equal(job(parent.id).status, parent.status)
      assert.equal(job(child.id).status, child.status)
      assert.deepEqual(read(), before)
      assert.deepEqual(JSON.parse(JSON.stringify(live())), before)
      assert.equal(count('task.control'), 0)
    },
    child.id,
  )
  await admin.call(cancel, {})
  assert.equal(job(parent.id).status, 'cancelled')
  assert.equal(job(child.id).status, 'cancelled')
  assert.equal(count('execution.cancelled'), 2)
  assert.equal(count('task.control'), 1)
  assert.equal(read().messages.length, before.messages.length + 1)
})

test('拒绝接管保留临时意图和当前回复；再次接管将取消状态与中断记录一起提交', async (t) => {
  const { guest, admin, path, live, read, count, reject, waitFlow } = await fixture(t)
  await waitFlow(false)
  await guest.call(path + '/partial', { text: '查订单 SC20260518' })
  await reject('session.takeover', async () => {
    await admin.call(path + '/takeover', {}, 400)
    assert.equal(read().intents[0].status, 'provisional')
    assert.equal(live().intents[0].status, 'provisional')
    assert.equal(count('runtime.interrupted'), 0)
  })
  const pending = guest.call(path + '/messages', { text: '查订单 SC20260518' })
  await until(() => !!live().pendingReply)
  await reject('session.takeover', async () => {
    await admin.call(path + '/takeover', {}, 400)
    assert.equal(live().status, 'active')
    assert.ok(live().pendingReply)
    assert.equal(live().messages[0].caseInfo?.interrupted, undefined)
    assert.equal(count('runtime.interrupted'), 0)
  })
  await admin.call(path + '/takeover', {})
  await pending
  assert.equal(read().status, 'human')
  assert.equal(read().intents[0].status, 'cancelled')
  assert.equal(live().intents[0].status, 'cancelled')
  assert.equal(read().messages[0].caseInfo?.interrupted, true)
  assert.equal(count('runtime.interrupted'), 1)
  assert.equal(count('session.takeover'), 1)
})

test('检索完成但未答复时撤回知识，重启补发重新校验发布版本且保留原审计结果', async (t) => {
  const { guest, admin, env, path, live, waitFlow } = await fixture(t)
  const doc = '/knowledge/tenant/documents/policy'
  const content = '耳机保修期七年。'
  await waitFlow(true)
  await admin.call(doc, { title: '耳机保修', keywords: ['耳机保修'], content, publish: true }, 200, 'PUT')
  const pending = guest.call(path + '/messages', { text: '耳机保修多久' })
  await until(() => env.store.state.tasks[0]?.status === 'completed')
  assert.equal(live().messages.length, 1)
  const original = JSON.parse(JSON.stringify(env.store.state.tasks[0].result))
  assert.equal(original.message, content)
  await admin.call(doc + '/withdraw', {})
  await env.reopenWorkspace()
  await pending
  const customer = (await guest.call('/state')).sessions.find((s: Session) => s.id === live().id)
  assert.equal(customer.messages.length, 2)
  assert.match(customer.messages[1].text, /暂时无法确认/)
  assert.doesNotMatch(customer.messages[1].text, /七年/)
  assert.deepEqual(env.store.state.tasks[0].result, original)
})

async function localModel(
  t: TestContext,
  admin: Awaited<ReturnType<typeof environment>>['admin'],
  stream: boolean,
  handler: RequestListener,
) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  t.after(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
      server.closeAllConnections()
    })
  })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await admin.call(
    '/models',
    {
      name: '本机测试',
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      model: 'fixture',
      stream,
      active: true,
    },
    201,
  )
}

test('插话拒写后同一模型流继续输出，已生成前缀和后缀只保存一次', async (t) => {
  const { guest, admin, env, path, live, read, count, reject } = await fixture(t)
  let calls = 0
  let finish: (() => void) | undefined
  const delta = (content: string) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n'
  await localModel(t, admin, true, (req, res) => {
    req.resume()
    calls++
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    // “已” can begin an unverified claim. The greeting is visible while
    // the reply guard holds the incomplete clause in this same delta.
    res.write(delta('您好，已经说到'))
    finish = () => res.end(delta('这里。') + 'data: [DONE]\n\n')
  })
  const pending = guest.call(path + '/messages', { text: '你好' })
  try {
    await until(() => live().messages.at(-1)?.text === '您好，')
    const draft = live().messages.at(-1)!
    await reject('message.received', async () => {
      await guest.call(path + '/messages', { text: '查物流 SC20260519' }, 400)
      assert.equal(live().messages.at(-1), draft)
      assert.equal(draft.text, '您好，')
      assert.equal(draft.streaming, true)
      assert.equal(draft.interrupted, undefined)
      assert.equal(live().pendingReply?.turnId, draft.turnId)
    })
  } finally {
    finish?.()
    await pending
  }
  await env.reopenWorkspace()
  assert.equal(calls, 1)
  assert.equal(count('runtime.interrupted'), 0)
  assert.equal(count('model.completed'), 1)
  assert.equal(count('execution.created'), 0)
  assert.deepEqual(
    read().messages.map((m) => m.text),
    ['你好', '您好，已经说到这里。'],
  )
})

test('已完成模型的终态回执写失败时计费一次，不残留流式草稿也不重复调用模型', async (t) => {
  const { guest, admin, env, path, read, count, reject, flush } = await fixture(t)
  let calls = 0
  await localModel(t, admin, false, (req, res) => {
    req.resume()
    calls++
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        choices: [{ message: { content: '未提交的模型输出' } }],
        usage: { prompt_tokens: 12, completion_tokens: 8 },
      }),
    )
  })
  const data = { text: '你好', clientMessageId: randomUUID() }
  await reject('response.generated', async () => {
    await guest.call(path + '/messages', data, 400)
    await flush()
  })
  await env.reopenWorkspace()
  assert.deepEqual(await guest.call(path + '/messages', data), { ok: true, duplicate: true })
  assert.equal(calls, 1)
  assert.equal(count('response.failed'), 1)
  assert.equal(count('model.completed'), 1)
  assert.equal(read().pendingReply, undefined)
  assert.deepEqual(
    read().messages.map((m) => m.role),
    ['user', 'system'],
  )
  assert.doesNotMatch(JSON.stringify(read().messages), /未提交的模型输出/)
  assert.equal(env.store.state.modelUsage?.[0].input, 12)
  assert.equal(env.store.state.modelUsage?.[0].output, 8)
})

test('混合回复中已写入的工具前缀不会在重启后重复发送', async (t) => {
  const { guest, env, path, live } = await fixture(t)
  await guest.call(path + '/messages', { text: '查询订单 SC20260519' })
  const session = live()
  const [input, draft] = session.messages
  session.pendingReply = { turnId: input.id, startedAt: Date.now(), text: '等待中' }
  draft.streaming = true
  draft.text += '\n生成尚未完成'
  env.store.save(true)
  await env.reopenWorkspace()
  const output = live().messages.slice(1)
  assert.equal(output.length, 1)
  assert.match(output[0].text, /SC20260519.*已发货/)
  assert.doesNotMatch(output[0].text, /生成尚未完成/)
})

test('打断仅封存回复，原轮、订单参数与待补意图在重启后仍可承接，迟到的请求不误伤下一轮', async (t) => {
  const { env, guest, path, live, read, waitFlow, count, reject } = await fixture(t)
  await waitFlow(false)
  const firstKey = randomUUID()
  const first = guest.call(path + '/messages', { text: '查订单 SC20260519', clientMessageId: firstKey })
  await until(() => !!live().pendingReply && live().intents[0]?.status === 'matched')
  const turnId = live().pendingReply!.turnId
  const intentId = live().intents[0].id
  await reject('runtime.interrupted', async () => {
    await guest.call(path + '/interrupt', { turnId }, 400)
    assert.equal(live().pendingReply?.turnId, turnId)
    assert.equal(live().intents[0].status, 'matched')
    assert.equal(live().messages[0].caseInfo?.interrupted, undefined)
  })
  await guest.call(path + '/interrupt', { turnId })
  await first
  assert.equal(read().intents[0].status, 'interrupted')
  assert.equal(read().intents[0].id, intentId)
  assert.equal(read().intents[0].messageId, turnId)
  assert.equal(read().messages[0].caseInfo?.interrupted, true)
  assert.equal(read().pendingReply, undefined)
  assert.equal(count('execution.created'), 0)
  await env.reopenWorkspace()
  await guest.call(path + '/messages', { text: '查物流' })
  assert.equal(live().intents.at(-1)?.entities.orderId, 'SC20260519')
  const secondKey = randomUUID()
  const second = guest.call(path + '/messages', { text: '查订单 SC20260518', clientMessageId: secondKey })
  await until(() => !!live().pendingReply && live().intents.at(-1)?.status === 'matched')
  const secondId = live().pendingReply!.turnId
  try {
    for (const target of [{ turnId }, { clientMessageId: firstKey }, { turnId: null }]) {
      await guest.call(path + '/interrupt', target)
      await guest.call(path + '/partial', { ...target, text: '更早的识别结果' })
      assert.equal(read().pendingReply?.turnId, secondId)
      assert.equal(live().intents.at(-1)?.messageId, secondId)
    }
    assert.equal(count('runtime.interrupted'), 1)
  } finally {
    await guest.call(path + '/interrupt', { clientMessageId: secondKey })
    await second
  }
  assert.equal(read().intents.at(-1)?.status, 'interrupted')
  assert.equal(count('runtime.interrupted'), 2)
})

test('暂停接待与恢复接待不撤销原意图，访客仅见暂停标记', async (t) => {
  const { guest, admin, path, live, read, waitFlow } = await fixture(t)
  await waitFlow(false)
  const first = guest.call(path + '/messages', { text: '查订单 SC20260519' })
  await until(() => !!live().pendingReply && live().intents[0]?.status === 'matched')
  const intent = live().intents[0].id
  await admin.call(path + '/pause', {})
  await first
  assert.equal(read().status, 'paused')
  assert.equal(read().intents[0].status, 'interrupted')
  await admin.call(path + '/resume', {})
  await guest.call(path + '/messages', { text: '停一下' })
  const customer: Session[] = (await guest.call('/state')).sessions
  const stop = customer.find((s) => s.id === live().id)!.messages.at(-1)!
  assert.equal(stop.playbackPause, true)
  assert.equal(stop.caseInfo, undefined)
  await guest.call(path + '/messages', { text: '查物流' })
  assert.equal(read().intents[0].id, intent)
  assert.equal(read().intents.at(-1)?.entities.orderId, 'SC20260519')
})

test('新插话或临时稿被拒写时，原轮仍能回答，重试只产生一个打断事件', async (t) => {
  const { guest, path, live, read, count, reject, waitFlow } = await fixture(t)
  await waitFlow(false)
  const pending = guest.call(path + '/messages', { text: '查订单 SC20260518' })
  await until(() => live().intents[0]?.status === 'matched')
  const before = read()
  const replacement = { text: '查物流 SC20260519', clientMessageId: randomUUID() }
  try {
    for (const [event, route] of [
      ['intent.hypothesis.updated', 'partial'],
      ['message.received', 'messages'],
    ]) {
      await reject(event, async () => {
        await guest.call(
          path + '/' + route,
          { text: replacement.text, turnId: before.pendingReply!.turnId },
          400,
        )
        assert.deepEqual(read(), before)
        assert.deepEqual(JSON.parse(JSON.stringify(live())), before)
        assert.equal(count('runtime.interrupted'), 0)
      })
    }
    await guest.call(path + '/messages', replacement)
    await pending
    assert.equal(count('runtime.interrupted'), 1)
    assert.equal(read().messages[0].caseInfo?.interrupted, true)
    assert.equal(read().intents[0].status, 'interrupted')
    assert.equal(read().messages[1].clientMessageId, replacement.clientMessageId)
    assert.equal(count('message.received'), 2)
    assert.equal(count('response.generated'), 1)
    assert.equal(count('execution.created'), 0) // This wait-only flow has no capability node.
  } finally {
    if (live().pendingReply) await guest.call(path + '/interrupt', {})
    await pending
  }
})

test('跨轮澄清只需补单号，工作区重开后仍关联原审批，旧回执重试不重复建立任务', async (t) => {
  const { guest, path, env, live, read, count } = await fixture(t)
  const ask = (text: string) => guest.call(path + '/messages', { text })
  await ask('取消订单 SC20260518')
  const original = read().intents[0]
  await ask('取消订单 SC20260519')
  await ask('继续取消订单')
  assert.match(read().messages.at(-1)!.text, /请指定/)
  await env.reopenWorkspace()
  const receipt = { text: 'SC20260518', clientMessageId: randomUUID() }
  await guest.call(path + '/messages', receipt)
  await env.reopenWorkspace()
  assert.deepEqual(await guest.call(path + '/messages', receipt), { ok: true, duplicate: true })
  await ask('继续')
  const context = live().messages.at(-2)?.caseInfo
  assert.equal(context?.continuedFrom, original.messageId)
  assert.deepEqual(context?.continuedIntentIds, [original.id])
  assert.equal(count('execution.created'), 2)
  assert.ok(env.store.state.tasks.every((t) => t.status === 'waiting_approval' && !t.attempts))
  const client = await guest.call('/state')
  assert.doesNotMatch(JSON.stringify(client.sessions), /continuedFrom|continuedIntentIds|continuationChoice/)
})
