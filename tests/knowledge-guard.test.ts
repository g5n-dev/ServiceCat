import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import express from 'express'
import { library } from '../server/knowledge.ts'
import type { Ontology } from '../ontology.ts'
import type { FlowNode, Message, State } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

type Client = Awaited<ReturnType<typeof environment>>['admin']
const path = '/knowledge/tenant/documents/policy'
const query = '耳机保修多久'
const warranty = { title: '内部旧版耳机保修', keywords: ['耳机保修'], content: '耳机保修期一年。' }
const due = () => ({
  sourceUpdatedAt: Date.now() - 11 * 86400000,
  reviewAfterDays: 5,
  pauseWhenDue: true,
  publish: true,
})
const pause = (admin: Client) => admin.call(path, { ...warranty, ...due() }, 200, 'PUT')
async function ask(guest: Client, text: string, id?: string) {
  const sessionId = id ?? (await guest.call('/sessions', {}, 201)).id
  await guest.call('/sessions/' + sessionId + '/messages', { text })
  const data: State = await guest.call('/state')
  const reply = data.sessions.find((s) => s.id === sessionId)!.messages.at(-1)!
  assert.equal(reply.role, 'assistant')
  return reply
}

function guarded(reply: Message) {
  assert.match(reply.text, /暂时无法确认/)
  assert.equal(reply.source, undefined)
  assert.doesNotMatch(
    JSON.stringify(reply),
    /内部旧版|一年|积分中心|pauseWhenDue|pausedCount|documentRevision|liveRevision/,
  )
}

test('只有到期暂停的资料时不再沿用智能体内置的同一条款，其他主题与其他企业照常回答', async (t) => {
  const { admin, guest, browser } = await environment(t)
  await pause(admin)
  const view = await admin.call('/knowledge/search', { query, explain: true })
  assert.equal(view.pausedCount, 1)
  assert.deepEqual(view.hits, [])
  guarded(await ask(guest, query))
  assert.match((await ask(guest, '工作时间')).text, /9:00 至 21:00/)
  await admin.call('/tenants', { slug: 'other', name: '独立门店', password: credential() }, 201)
  const other = browser(true, 'other')
  await other.call('/auth/guest', {})
  assert.equal((await ask(other, query)).text, warranty.content)
})

test('混合轮次只拦截暂停的知识子句，保留查单结果，仍能引用有效的平台版本', async (t) => {
  const { admin, guest } = await environment(t)
  await pause(admin)
  const text = '查订单SC20260518，' + query
  const first = await ask(guest, text)
  assert.match(first.text, /SC20260518.*未发货/)
  guarded(first)
  const title = '平台耳机保修'
  const content = '耳机保修期两年。'
  await admin.call(
    '/knowledge/platform/documents/policy',
    { title, content, keywords: warranty.keywords, publish: true },
    200,
    'PUT',
  )
  const next = await ask(guest, text)
  assert.match(next.text, /SC20260518.*未发货/)
  assert.ok(next.text.includes(content))
  assert.deepEqual(next.source, { title, scope: 'platform' })
  assert.doesNotMatch(next.text, /暂时无法确认|一年/)
})

async function recordPrompts(t: TestContext, admin: Client) {
  const calls: string[] = []
  const contexts: string[] = []
  const app = express().use(express.json())
  app.post('/v1/chat/completions', (req, res) => {
    const messages: { role: string; content: string }[] = req.body.messages
    const input = messages.at(-1)!.content
    calls.push(input)
    contexts.push(messages.map((m) => m.content).join('\n'))
    const repeated = messages.find((m) => m.role === 'assistant' && m.content.includes(input))
    const content = repeated?.content ?? '普通模型答复'
    res.json({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] })
  })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  await admin.call(
    '/models',
    {
      provider: 'openai',
      kind: 'chat',
      model: 'local-fixture',
      name: '本地回环',
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      apiKey: credential(),
      active: true,
      stream: false,
    },
    201,
  )
  return { calls, contexts }
}

test('知识改版与撤回后模型上下文剔除旧引用，保留同轮订单结果和会话原文', async (t) => {
  const { admin, guest, reopenWorkspace } = await environment(t)
  const { contexts } = await recordPrompts(t, admin)
  const change = async (content: string) => {
    const [row] = (await admin.call('/knowledge')).tenant
    await admin.call(path, { ...warranty, content, publish: true, revision: row?.revision }, 200, 'PUT')
  }
  await change('保修凭证编号为 RAIN-471。')
  const { id } = await guest.call('/sessions', {}, 201)
  const mixed = await ask(guest, '查订单SC20260518，' + query, id)
  assert.match(mixed.text, /RAIN-471/)
  assert.match(mixed.text, /未发货/)
  await ask(guest, '帮我推荐一种颜色', id)
  assert.match(contexts[0], /RAIN-471/)
  await change('保修凭证编号为 PINE-496。')
  await reopenWorkspace()
  await ask(guest, '哪种颜色比较低调', id)
  assert.doesNotMatch(contexts[1], /RAIN-471/)
  assert.match(contexts[1], /未发货/)
  assert.match((await ask(guest, query, id)).text, /PINE-496/)
  await admin.call(path + '/withdraw', {})
  await ask(guest, '哪种颜色显眼', id)
  assert.doesNotMatch(contexts[2], /RAIN-471|PINE-496/)
  const data: State = await guest.call('/state')
  const history = data.sessions.find((s) => s.id === id)!.messages
  assert.equal(history.find((m) => m.id === mixed.id)?.text, mixed.text)
  assert.ok(history.some((m) => m.text.includes('PINE-496')))
})

test('删除唯一的引用边后，未改版的图谱答复也要从后续模型上下文中移除', async (t) => {
  const { admin, guest } = await environment(t)
  const { contexts } = await recordPrompts(t, admin)
  const name = '飞鸟通行卡'
  const content = '请在服务站出示凭证 BIRD-417。'
  await admin.call(path, { title: '旧票置换指南', keywords: [], content, publish: true }, 200, 'PUT')
  const root = '/knowledge/ontology'
  const graph: Ontology = await admin.call(root + '/nodes', { type: 'concept', name })
  const from = graph.nodes.find((n) => n.name === name)!.id
  const to = graph.nodes.find((n) => n.type === 'document')!.id
  const linked: Ontology = await admin.call(root + '/edges', { type: 'references', from, to })
  const edge = linked.edges.find((e) => e.from === from && e.to === to)!
  const { id } = await guest.call('/sessions', {}, 201)
  assert.equal((await ask(guest, name, id)).text, content)
  await ask(guest, '帮我推荐一种颜色', id)
  assert.match(contexts[0], /BIRD-417/)
  await admin.call(root + '/edges/' + edge.id, { revision: edge.revision }, 200, 'DELETE')
  await ask(guest, '哪种颜色比较低调', id)
  assert.doesNotMatch(contexts[1], /BIRD-417/)
})

test('原先已回答的资料暂停后，未知意图不把同会话旧回答交给模型重复生成，不创建新任务', async (t) => {
  const { admin, guest } = await environment(t)
  const { calls, contexts } = await recordPrompts(t, admin)
  const text = '星海徽章'
  const article = {
    title: '内部旧版星海徽章',
    keywords: [text],
    content: '星海徽章可在积分中心领取。',
    ...due(),
  }
  await admin.call(path, { ...article, pauseWhenDue: false }, 200, 'PUT')
  const { id } = await guest.call('/sessions', {}, 201)
  const original = await ask(guest, text, id)
  assert.equal(original.text, article.content)
  assert.equal(original.source?.scope, 'tenant')
  const [row] = (await admin.call('/knowledge')).tenant
  await admin.call(path, { ...article, revision: row.revision }, 200, 'PUT')
  const paused = await admin.call('/knowledge/search', { query: text, explain: true })
  assert.equal(paused.pausedCount, 1)
  assert.deepEqual(paused.hits, [])
  const preview = await admin.call('/preview', { agentId: 'mia', text })
  assert.equal(preview.intent.type, 'unknown')
  guarded(await ask(guest, text, id))
  assert.deepEqual(calls, [])
  const current: State = await admin.call('/state')
  assert.equal(current.sessions.find((s) => s.id === id)!.intents.at(-1)?.type, 'unknown')
  assert.equal(current.tasks.length, 1)
  await admin.call('/knowledge/tenant/documents/notes', { ...warranty, ...due() }, 200, 'PUT')
  assert.equal((await ask(guest, '推荐一种颜色', id)).text, '普通模型答复')
  assert.deepEqual(calls, ['推荐一种颜色'])
  assert.doesNotMatch(contexts[0], /积分中心|耳机保修期一年/)
  assert.match(contexts[0], /在线客服工作时间/)
  const after: State = await admin.call('/state')
  assert.ok(after.sessions.find((s) => s.id === id)!.messages.some((m) => m.text === article.content))
  assert.ok(after.agents[0].knowledge.includes(warranty.content))
  const notes = (await admin.call('/knowledge')).tenant.find((row: { id: string }) => row.id === 'notes')
  await admin.call('/knowledge/tenant/documents/notes/verify', { revision: notes.revision })
  assert.equal((await ask(guest, '推荐一种颜色', id)).text, '普通模型答复')
  assert.match(contexts[1], /耳机保修期一年/)
  assert.doesNotMatch(contexts[1], /积分中心/)
})

for (const withTask of [true, false]) {
  test((withTask ? '知识任务的固定回复模板' : '无能力节点的知识流程回复') + '不能绕过到期暂停', async (t) => {
    const { admin, guest } = await environment(t)
    const state: State = await admin.call('/state')
    const nodes: FlowNode[] = [
      { id: 'trigger', type: 'trigger', x: 0, y: 0, label: '咨询', value: 'knowledge.query' },
    ]
    if (withTask)
      nodes.push({ id: 'read', type: 'capability', x: 200, y: 0, label: '检索', value: 'knowledge.query' })
    const fixed = warranty.content
    nodes.push({ id: 'end', type: 'reply', x: 400, y: 0, label: '固定话术', value: fixed })
    const edges = nodes.slice(1).map(({ id }, i) => ({ id: 'line' + i, source: nodes[i].id, target: id }))
    await admin.call('/flows', { id: 'fixed', name: '售后', enabled: true, nodes, edges })
    await admin.call('/agents', { ...state.agents[0], flowId: 'fixed' })
    assert.equal((await ask(guest, query)).text, fixed)
    await pause(admin)
    guarded(await ask(guest, query))
    const title = '平台当前保修政策'
    const content = '耳机保修期两年。'
    await admin.call(
      '/knowledge/platform/documents/current',
      { title, content, keywords: warranty.keywords, publish: true },
      200,
      'PUT',
    )
    const next = await ask(guest, query)
    if (withTask) {
      assert.equal(next.text, content)
      assert.deepEqual(next.source, { title, scope: 'platform' })
    } else guarded(next)
  })
}

for (const fallback of [false, true]) {
  test(
    (fallback ? '内置说明' : '知识任务') + '完成后、延时答复发出前暂停，保留执行快照但不再向客户发送旧政策',
    async (t) => {
      const article = fallback
        ? { title: '配送特惠', keywords: [], content: '订单满 99 元免运费。' }
        : warranty
      const { admin, guest } = await environment(t)
      const state: State = await admin.call('/state')
      const nodes: FlowNode[] = [
        { id: 'start', type: 'trigger', x: 0, y: 0, label: '咨询', value: 'knowledge.query' },
        { id: 'lookup', type: 'capability', x: 200, y: 0, label: '知识', value: 'knowledge.query' },
        { id: 'hold', type: 'wait', x: 400, y: 0, label: '延时回复', value: '1200' },
        { id: 'answer', type: 'reply', x: 600, y: 0, label: '回复', value: '{{result}}' },
      ]
      const edges = nodes.slice(1).map(({ id }, i) => ({ id: 'line' + i, source: nodes[i].id, target: id }))
      await admin.call('/flows', { id: 'wait-policy', name: '售后', enabled: true, nodes, edges })
      await admin.call('/agents', { ...state.agents[0], flowId: 'wait-policy' })
      await admin.call(path, { ...article, ...due(), pauseWhenDue: false }, 200, 'PUT')
      const [row] = (await admin.call('/knowledge')).tenant
      const { id } = await guest.call('/sessions', {}, 201)
      const answering = ask(guest, fallback ? '运费' : query, id)
      const end = Date.now() + 1000
      let task
      do {
        await new Promise((resolve) => setTimeout(resolve, 10))
        const snapshot: State = await admin.call('/state')
        task = snapshot.tasks.find((job) => job.sessionId === id && job.status === 'completed')
      } while (!task && Date.now() < end)
      assert.ok(task)
      assert.equal((task.result as { message: string }).message, article.content)
      await admin.call(path, { ...article, ...due(), revision: row.revision }, 200, 'PUT')
      const reply = await answering
      guarded(reply)
      assert.doesNotMatch(reply.text, /99/)
      const updated: State = await admin.call('/state')
      assert.deepEqual(updated.tasks.find((item) => item.id === task.id)?.result, task.result)
    },
  )
}

test('内置常用别名先查租户和平台的显式标题或关键词，暂停与复核对运营和访客一致', async (t) => {
  const { admin, guest, dir, reopenWorkspace } = await environment(t)
  const examples = [
    {
      id: 'hours',
      title: '工作时间',
      content: '在线客服工作时间为每天 9:00 至 21:00。',
      queries: ['营业时间', '请问营业时间是几点'],
    },
    {
      id: 'postage',
      title: '免运费',
      content: '订单满 99 元免运费。',
      queries: ['包邮', '满多少包邮', '多少金额可以包邮'],
    },
  ]
  const writer = library(dir, 'tenant')
  try {
    for (const { id, title, content, queries } of examples) {
      assert.equal((await ask(guest, queries[0])).text, content)
      writer.save(
        [
          {
            id,
            title,
            keywords: [title],
            content,
            sourceUpdatedAt: Date.now() - 11 * 86400000,
            reviewAfterDays: 5,
            pauseWhenDue: true,
          },
        ],
        true,
      )
      for (const input of queries) {
        guarded(await ask(guest, input))
        const view = await admin.call('/knowledge/search', { query: input, explain: true })
        assert.deepEqual(view.hits, [])
        assert.equal(view.pausedCount, 1)
        assert.equal(view.paused[0].id, id)
      }
    }
  } finally {
    writer.close()
  }
  await reopenWorkspace()
  const current = {
    title: '标准配送',
    keywords: ['免运费'],
    content: '新标准为满 129 元免运费。',
    publish: true,
  }
  await admin.call('/knowledge/platform/documents/postage', current, 200, 'PUT')
  const result = await ask(guest, '包邮')
  assert.equal(result.text, current.content)
  assert.equal(result.source?.scope, 'platform')
  const review = await admin.call('/knowledge/search', { query: '包邮', explain: true })
  assert.equal(review.pausedCount, 1)
  assert.deepEqual(await admin.call('/knowledge/search', { query: '包邮' }), review.hits)
  const hours = (await admin.call('/knowledge')).tenant.find((r: { id: string }) => r.id === 'hours')
  await admin.call('/knowledge/tenant/documents/hours/verify', { revision: hours.revision })
  assert.equal((await ask(guest, '营业时间')).source?.scope, 'tenant')
  assert.equal((await ask(guest, '营业时间')).text, examples[0].content)
})

test('别名不覆盖原词停用决定，会员限定和其他产品不能自动扩大适用范围', async (t) => {
  const { admin, guest } = await environment(t)
  const put = (id: string, title: string, content: string, options = {}) =>
    admin.call(
      '/knowledge/tenant/documents/' + id,
      { title, keywords: [title], content, publish: true, ...options },
      200,
      'PUT',
    )
  await put('vip', '会员免运费', '仅铂金会员可用。')
  await put('store', '门店工作时间', '门店早十点开门。')
  for (const query of ['包邮', '营业时间', '北区营业时间', '不想问包邮']) {
    assert.deepEqual(await admin.call('/knowledge/search', { query }), [], query)
  }
  await put('normal', '免运费', '标准运费满 129 元减免。')
  assert.deepEqual(await admin.call('/knowledge/search', { query: 'X100 包邮' }), [])
  assert.doesNotMatch((await ask(guest, 'X100 包邮')).text, /129|99/)
  await put('exact', '包邮', '本期满 199 元包邮。', due())
  guarded(await ask(guest, '包邮'))
  assert.deepEqual(await admin.call('/knowledge/search', { query: '包邮' }), [])
  const direct = await admin.call('/knowledge/search', { query: '包邮', explain: true })
  assert.deepEqual(direct.hits, [])
  assert.equal(direct.paused[0].id, 'exact')
})

test('短问法只匹配内置说明时，不能从正文或提示词再发被暂停的条款', async (t) => {
  const { admin, guest } = await environment(t)
  const { contexts } = await recordPrompts(t, admin)
  await admin.call(
    path,
    { title: '配送特惠', keywords: [], content: '订单满９９元免运费！', ...due() },
    200,
    'PUT',
  )
  assert.equal((await admin.call('/knowledge/search', { query: '运费', explain: true })).pausedCount, 0)
  guarded(await ask(guest, '运费'))
  const data: State = await admin.call('/state')
  assert.doesNotMatch(JSON.stringify(data.tasks[0].result), /99|９９/)
  assert.match((await ask(guest, '工作时间')).text, /9:00 至 21:00/)
  await ask(guest, '推荐一种颜色')
  assert.equal(contexts.length, 1)
  assert.doesNotMatch(contexts[0], /满 99 元|满９９元/)
  assert.match(contexts[0], /在线客服工作时间/)
})

test('保修期等价改写不能作为固定话术覆盖有效条款，保留不同型号、条件和时长', async (t) => {
  const { admin, guest } = await environment(t)
  await pause(admin)
  const current = {
    title: '新保修条款',
    keywords: warranty.keywords,
    content: '耳机保修期两年。',
    publish: true,
  }
  await admin.call('/knowledge/platform/documents/current', current, 200, 'PUT')
  const nodes: FlowNode[] = [
    { id: 'start', type: 'trigger', x: 0, y: 0, label: '咨询', value: 'knowledge.query' },
    { id: 'read', type: 'capability', x: 200, y: 0, label: '查询', value: 'knowledge.query' },
    { id: 'reply', type: 'reply', x: 400, y: 0, label: '回复', value: '您好，耳机质保期为１２个月！' },
  ]
  const edges = nodes.slice(1).map(({ id }, i) => ({ id: 'line' + i, source: nodes[i].id, target: id }))
  const flow = { id: 'copy', name: '咨询', enabled: true, nodes, edges }
  const state: State = await admin.call('/state')
  await admin.call('/flows', flow)
  await admin.call('/agents', { ...state.agents[0], flowId: flow.id })
  const reply = await ask(guest, query)
  assert.equal(reply.text, current.content)
  assert.equal(reply.source?.scope, 'platform')
  for (const safe of [
    '耳机 X1 质保一年。',
    '耳机不保修一年。',
    '耳机质保期为两年。',
    '会员耳机质保期为一年。',
  ]) {
    nodes[2].value = safe
    await admin.call('/flows', flow)
    assert.equal((await ask(guest, query)).text, safe)
  }
})
