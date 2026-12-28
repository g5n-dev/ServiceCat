import { test, type TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { createApp } from '../server/app.ts'

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-library-'))
  const webhookKey = randomUUID()
  const start = async () => {
    const svc = await createApp({ detect: false, demos: false, dataDir: dir, webhookKey })
    const server = svc.app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return {
      base: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
      async stop() {
        server.closeAllConnections()
        server.close()
        await once(server, 'close')
        svc.close()
      },
    }
  }
  let instance = await start()
  t.after(async () => {
    await instance.stop()
    rmSync(dir, { recursive: true, force: true })
  })
  function client(slug = '', customer = false) {
    const root = (slug ? '/t/' + slug : '') + '/api' + (customer ? '/client' : '')
    let cookie = ''
    return async (
      path: string,
      body?: unknown,
      status = 200,
      method = body === undefined ? 'GET' : 'POST',
      token?: string,
    ) => {
      const response = await fetch(instance.base + root + path, {
        method,
        headers: {
          'content-type': 'application/json',
          cookie,
          ...(token && { authorization: 'Bearer ' + token }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      assert.equal(response.status, status, method + ' ' + root + path)
      const header = response.headers.get('set-cookie')
      if (header) cookie = header.split(';')[0]
      return response.json()
    }
  }
  const platform = client()
  await platform('/auth/login', {
    name: 'admin',
    password:
      process.env.SERVICECAT_ADMIN_PASSWORD || readFileSync(join(dir, 'admin-password'), 'utf8').trim(),
  })
  async function enterprise(slug: string) {
    const password = randomUUID()
    const entry = await platform('/tenants', { slug, name: '企业' + slug, password }, 201)
    assert.equal(entry.password, undefined)
    assert.equal(existsSync(join(dir, 'tenants', slug, 'admin-password')), false)
    const admin = client(slug)
    const login = () => admin('/auth/login', { name: 'admin', password })
    await login()
    const guest = client(slug, true)
    await guest('/auth/guest', {})
    const session = await guest('/sessions', {}, 201)
    async function ask(text: string) {
      await guest('/sessions/' + session.id + '/messages', { text })
      return (await guest('/state')).sessions[0].messages.at(-1)
    }
    return { admin, ask, login, guest }
  }
  return {
    platform,
    client,
    enterprise,
    webhookKey,
    async restart() {
      await instance.stop()
      instance = await start()
    },
  }
}
const article = { title: '会员积分', keywords: ['积分有效期'], content: '积分将在每年十二月到期。' }
const path = '/knowledge/tenant/documents/rewards'
const shared = '/knowledge/platform/documents/rewards'
const query = '请问积分有效期是多久？'

test('型号只出现在标题时可检索，访客答复必须由同型号的正文支持', async (t) => {
  const { enterprise } = await setup(t)
  const { admin, ask } = await enterprise('starlight')
  const title = '星云积分c0751'
  const question = '请问' + title + '兑换规则是什么'
  const publish = (content: string) =>
    admin(path, { title, keywords: [title], content, publish: true }, 200, 'PUT')
  const general = '积满三百星云积分，可以兑换定制礼品。'
  await publish(general)
  const [match] = await admin('/knowledge/search', { query: question })
  assert.equal(match.passage, general)
  const pending = await ask(question)
  assert.match(pending.text, /暂时无法确认/)
  assert.equal(pending.source, undefined)
  const specific = '星云积分c0751 积满三百分，可以兑换定制礼品。'
  await publish(specific)
  const approved = await ask(question)
  assert.equal(approved.text, specific)
  assert.equal(approved.source?.title, title)
})

test('平台只下发已发布快照，租户优先，跨租户隔离，草稿与撤回独立生效', async (t) => {
  const { platform, enterprise, client, restart } = await setup(t)
  const a = await enterprise('orchard')
  const b = await enterprise('citrus')
  await a.guest('/knowledge', undefined, 403)
  await a.admin('/tenants', undefined, 403)
  await b.admin(shared, article, 403, 'PUT')
  await platform(shared, { ...article, publish: true }, 200, 'PUT')
  await platform(shared, { ...article, content: '待核对的共享政策' }, 200, 'PUT')
  assert.equal((await b.admin('/knowledge')).platform[0].content, article.content)
  const account = { name: '营销', password: randomUUID() }
  await platform('/auth/users', { ...account, role: 'operator' }, 201)
  const operator = client()
  await operator('/auth/login', account)
  await operator(shared, article, 403, 'PUT')
  assert.equal((await operator('/knowledge')).platform[0].content, article.content)
  await operator(path, article, 200, 'PUT')
  const own = { ...article, content: '积分仅在会员生日当天到期。' }
  await a.admin(path, { ...own, publish: true }, 200, 'PUT')
  assert.equal((await a.admin('/preview', { agentId: 'mia', text: query })).intent.type, 'knowledge.query')
  const reply = await a.ask(query)
  assert.equal(reply.source.scope, 'tenant')
  assert.equal(reply.text, own.content)
  assert.equal((await b.ask(query)).text, article.content)
  assert.ok((await a.admin('/state')).events.every((e: { tenantId: string }) => e.tenantId === 'orchard'))
  const search = () => a.admin('/knowledge/search', { query })
  assert.deepEqual(
    (await search()).map((v: { scope: string }) => v.scope),
    ['tenant', 'platform'],
  )
  await restart()
  assert.equal((await a.ask(query)).text, own.content)
  await a.admin(path + '/withdraw', {})
  assert.equal((await a.ask(query)).source.scope, 'platform')
  await platform(shared + '/withdraw', {})
  assert.deepEqual(await search(), [])
  assert.equal((await a.ask(query)).source, undefined)
  assert.deepEqual((await b.admin('/knowledge')).platform, [])
  await a.admin(path, undefined, 200, 'DELETE')
  assert.deepEqual((await a.admin('/knowledge')).tenant, [])
})
test('企业接口推送仅写本租户草稿，支持凭证轮换、撤销和本地拉取，批量校验原子生效', async (t) => {
  const { enterprise, client } = await setup(t)
  const { admin, ask } = await enterprise('one')
  await enterprise('two')
  const push = client('one')
  const other = client('two')
  const batch = { documents: [{ ...article, id: 'rewards' }] }
  const sync = '/knowledge/sync'
  const { token } = await admin('/knowledge/token', {})
  await other(sync, batch, 401, 'POST', token)
  await push(sync, { ...batch, scope: 'platform' }, 400, 'POST', token)
  await push(sync, { documents: [...batch.documents, { id: 'bad' }] }, 400, 'POST', token)
  assert.equal((await admin('/knowledge')).tenant.length, 0)
  await push(sync, batch, 200, 'POST', token)
  assert.equal((await ask(query)).source, undefined)
  const changed = await admin('/knowledge/token', {})
  await push(sync, batch, 401, 'POST', token)
  await push(sync, batch, 200, 'POST', changed.token)
  await admin('/knowledge/token', undefined, 200, 'DELETE')
  await push(sync, batch, 401, 'POST', changed.token)
  const secret = randomUUID()
  const server = createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + secret) res.writeHead(403)
    res.end(JSON.stringify({ documents: [{ ...article, id: 'pull', title: '企业指南' }] }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api'
  await admin('/knowledge/pull', { url, token: secret })
  const view = await admin('/knowledge')
  assert.equal(view.tenant.length, 2)
  assert.ok(!JSON.stringify(view).includes(secret))
  assert.ok(!JSON.stringify(await admin('/state')).includes(secret))
})
test('租户停用撤销访客和员工登录，停用期间改名，重启恢复私有配置', async (t) => {
  const { platform, enterprise, restart } = await setup(t)
  const { admin, guest, login } = await enterprise('retail')
  await admin(path, article, 200, 'PUT')
  await platform('/tenants/retail', { enabled: false }, 200, 'PATCH')
  await admin('/state', undefined, 404)
  await platform('/tenants/retail', { name: '体验店' }, 200, 'PATCH')
  await restart()
  await platform('/tenants/retail', { enabled: true }, 200, 'PATCH')
  await admin('/state', undefined, 401)
  await guest('/state', undefined, 401)
  await login()
  assert.equal((await admin('/state')).settings.workspace, '体验店')
  assert.equal((await admin('/knowledge')).tenant[0].title, article.title)
})

test('相同业务和账户标识也不会共享模型、线路、打断参数或卡片模板', async (t) => {
  const { enterprise, platform, restart } = await setup(t)
  const a = await enterprise('alpha')
  const b = await enterprise('beta')
  const own = await a.admin('/state')
  const model = await a.admin(
    '/models',
    {
      name: '本租户专用',
      provider: 'openai',
      model: 'fixture',
      baseUrl: 'http://127.0.0.1:4321/v1',
      apiKey: randomUUID(),
      active: false,
    },
    201,
  )
  await a.admin('/interruption', { ...own.interruption, threshold: 0.067 })
  const card = own.cards.find((c: { id: string }) => c.id === 'logistics.query')
  card.draft.blocks[0].title = '甲企业物流'
  await a.admin('/cards', { id: card.id, draft: card.draft })
  await a.admin('/cards/' + card.id + '/publish', {})
  await restart()
  const current = await a.admin('/state')
  assert.equal(current.models[0].id, model.id)
  assert.equal(current.interruption.threshold, 0.067)
  const text = '查询 SC20260519 的物流'
  assert.equal((await a.ask(text)).card.blocks[0].title, '甲企业物流')
  assert.equal((await b.ask(text)).card.blocks[0].title, '顺丰速运')
  for (const client of [b.admin, platform]) {
    const peer = await client('/state')
    assert.equal(peer.models.length, 0)
    assert.notEqual(peer.interruption.threshold, 0.067)
    assert.ok(!JSON.stringify(peer).includes('甲企业物流'))
  }
})
test('默认工作区的 Webhook 可接续对话，独立租户不会继承平台配置', async (t) => {
  const { enterprise, webhookKey, client } = await setup(t)
  const channel = client()
  const input = { agentId: 'mia', text: '查询订单 SC20260519' }
  await channel('/webhook', input, 403)
  const { sessionId, reply } = await channel('/webhook', input, 200, 'POST', webhookKey)
  assert.match(reply, /SC20260519/)
  const sandbox = { tools: {} }
  for (const override of [{ sandbox }, { simulation: { delayMs: 0, fail: false, sandbox } }]) {
    await channel('/webhook', { ...input, ...override }, 400, 'POST', webhookKey)
    await channel('/webhook', { ...input, sessionId, ...override }, 400, 'POST', webhookKey)
  }
  const turn = await channel('/webhook', { sessionId, text: '这个包裹的物流' }, 200, 'POST', webhookKey)
  assert.equal(turn.intent.type, 'logistics.query')
  await enterprise('private')
  await client('private')('/webhook', input, 403, 'POST', webhookKey)
})

test('政策咨询提及订单号时仅查知识，明确办理才提交审批，缺失权限时拒绝代办', async (t) => {
  const { enterprise } = await setup(t)
  const { admin, ask } = await enterprise('info')
  const content = '请提供支付凭证和商品照片。'
  await admin(
    '/knowledge/tenant/documents/refunds',
    { title: '退款流程', keywords: ['退款需要什么材料', '如何申请退款', '退款条件'], content, publish: true },
    200,
    'PUT',
  )
  for (const question of ['SC20260518 退款需要什么材料？', '退款流程是什么？', '请问如何申请退款？']) {
    const preview = await admin('/preview', { agentId: 'mia', text: question })
    assert.equal(preview.intent.type, 'knowledge.query', question)
    const response = await ask(question)
    assert.equal(response.source?.scope, 'tenant', question)
    assert.equal(response.text, content, question)
  }
  const records = await admin('/state')
  assert.equal(records.tasks.length, 3)
  assert.ok(records.tasks.every((task: { capabilityId: string }) => task.capabilityId === 'knowledge.query'))
  await ask('请帮我申请退款 SC20260518')
  const task = (await admin('/state')).tasks[0]
  assert.equal(task.capabilityId, 'order.refund')
  assert.equal(task.status, 'waiting_approval')
  const agent = records.agents[0]
  await admin('/agents', {
    ...agent,
    capabilityIds: agent.capabilityIds.filter((v: string) => v !== 'knowledge.query'),
  })
  const blocked = await ask('SC20260518 退款需要什么材料')
  assert.equal(blocked.source, undefined)
  assert.equal((await admin('/state')).tasks.length, 4)
})

test('排除被否定的主题和仅有相同后缀的商品，命中时按来源与实际段落排序', async (t) => {
  const { platform, enterprise } = await setup(t)
  const { admin, ask } = await enterprise('subject')
  const warranty = {
    title: '耳机保修期限',
    content: '耳机保修三年。',
    keywords: ['保修', '耳机保修'],
    publish: true,
  }
  await admin('/knowledge/tenant/documents/earphone', warranty, 200, 'PUT')
  await admin(path, { ...article, keywords: ['会员积分'], publish: true }, 200, 'PUT')
  const search = (query: string) => admin('/knowledge/search', { query })
  for (const query of ['手机保修多久', '耳机颜色', '我不想问耳机保修', '今天的天气怎么样'])
    assert.deepEqual(await search(query), [], query)
  const hours = await ask('请问你们的工作时间是什么时候？')
  assert.match(hours.text, /9:00.*21:00/)
  assert.doesNotMatch(hours.text, /耳机|免运费/)
  const phone = await ask('手机保修多久')
  assert.equal(phone.source, undefined)
  assert.doesNotMatch(phone.text, /耳机|免运费|客服工作时间/)
  assert.equal((await ask('耳机保修多久')).text, warranty.content)
  assert.equal((await ask('不是问耳机保修，我想了解会员积分')).text, article.content)
  await platform(
    '/knowledge/platform/documents/phones',
    { ...warranty, title: '手机保修期限', content: '手机保修五年。', keywords: ['手机保修'], publish: true },
    200,
    'PUT',
  )
  const answer = await ask('手机保修多久')
  assert.equal(answer.source.scope, 'platform')
  assert.equal(answer.text, '手机保修五年。')
})

test('批量审核只发布所选版本，任何冲突都整批回滚，编辑与撤回也检查版本', async (t) => {
  const { platform, enterprise, restart } = await setup(t)
  const { admin, ask } = await enterprise('review')
  const docs = [
    { id: 'rewards', ...article },
    { id: 'headset', title: '耳机换新', keywords: ['耳机换新'], content: '换新请携带凭证。' },
  ]
  await admin('/knowledge/import', { documents: docs })
  const list = async () => (await admin('/knowledge')).tenant as import('../knowledge.ts').DocumentEntry[]
  const keys = async () => (await list()).map(({ id, revision }) => ({ id, revision }))
  const items = (await keys()).sort((a, b) => a.id.localeCompare(b.id))
  const old = items.find((x) => x.id === 'rewards')!
  const changed = { ...article, content: '积分两年有效。' }
  await admin(path, { ...changed, revision: old.revision }, 200, 'PUT')
  await admin(path, { ...article, revision: old.revision }, 409, 'PUT')
  await admin(path + '/withdraw', { revision: old.revision }, 409)
  await admin(path, { revision: old.revision }, 409, 'DELETE')
  const release = '/knowledge/tenant/publish'
  await admin(release, { items }, 409)
  assert.ok((await list()).every((x) => !x.publishedAt))
  assert.deepEqual(await admin('/knowledge/search', { query: '耳机换新' }), [])
  const current = await keys()
  await admin('/knowledge/platform/publish', { items: current }, 403)
  await admin(release, { items: [current[0], current[0]] }, 400)
  assert.deepEqual(await admin(release, { items: current }), { published: 2 })
  assert.equal((await ask(query)).text, changed.content)
  await admin(release, { items: current }, 409)
  await admin(path, article, 200, 'PUT')
  const row = (await list()).find((x) => x.id === 'rewards')!
  assert.equal(row.live?.content, changed.content)
  assert.equal(row.modified, true)
  await platform(shared, { ...article, publish: true }, 200, 'PUT')
  await platform(shared, { ...changed }, 200, 'PUT')
  const safe = (await admin('/knowledge')).platform[0]
  assert.equal(safe.content, article.content)
  assert.equal(safe.live, undefined)
  assert.equal(safe.revision, undefined)
  await restart()
  assert.equal((await ask(query)).text, changed.content)
})
