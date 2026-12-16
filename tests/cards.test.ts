import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  cardError,
  cardForTask,
  defaultCards,
  renderCard,
  sampleData,
  type CardDesign,
  type CardTemplate,
} from '../cards.ts'
import type { Session, State } from '../shared.ts'
import { cardSchema } from '../server/cards.ts'
import { createRuntime } from '../server/runtime.ts'
import { openStore } from '../server/store.ts'
import { environment } from './httpFixture.ts'

test('logistics card uses the actual result, omits incomplete fields and never substitutes samples or sensitive fields', () => {
  const cards = defaultCards()
  for (const t of cards) {
    assert.equal(cardError(cardSchema.parse(t.draft)), undefined)
    assert.notEqual(t.draft, t.published)
  }
  const draft = cards[0].draft
  const full = renderCard(draft, sampleData(draft.capabilityId))
  assert.equal(full.theme, 'green')
  assert.deepEqual(
    full.blocks.map((b) => b.type),
    ['header', 'copy', 'progress', 'divider', 'text'],
  )
  assert.equal(full.blocks[0].title, '顺丰速运')
  assert.equal(full.blocks[1].value, 'SF1438270965210')
  assert.equal(full.blocks[2].value, '运输中')
  assert.deepEqual(
    full.blocks[2].items?.map((i) => i.label),
    ['已揽收', '运输中', '派送中', '已签收'],
  )
  assert.equal(full.blocks[4].value, '杭州转运中心 · 预计明天送达')
  const result = {
    carrier: '测试承运',
    tracking: 'EX1234',
    status: '派送中',
    secret: 'private',
    address: 'private',
  }
  const actual = renderCard(draft, result)
  assert.deepEqual(
    actual.blocks.map((b) => b.type),
    ['header', 'copy', 'progress'],
  )
  assert.equal(actual.blocks[2].value, '派送中')
  assert.doesNotMatch(JSON.stringify(actual), /private|顺丰|杭州|SF1438/)
  assert.equal(
    cardForTask({ cards }, { result, status: 'waiting_approval', capabilityId: draft.capabilityId }),
    undefined,
  )
  assert.equal(
    cardForTask(
      { cards },
      { result: { status: '未发货' }, status: 'completed', capabilityId: draft.capabilityId },
    ),
    undefined,
  )
  const unsafe: CardDesign = {
    ...draft,
    blocks: [{ id: 'details', type: 'text', value: '{{address}} {{secret}}' }],
  }
  assert.match(cardError(unsafe)!, /不可用字段/)
  assert.deepEqual(renderCard(unsafe, result).blocks, [])
  assert.equal(
    renderCard(draft, { ...result, status: '未知' }).blocks.some((b) => b.type === 'progress'),
    false,
  )
})

test('only admin and operator publish, changing or deleting a design never rewrites a delivered customer card', async (t) => {
  const { admin, account, guest } = await environment(t)
  const clerk = await account('operator'),
    desk = await account('agent')
  const view: State = await clerk.call('/state')
  const source = view.cards[0]
  assert.equal(source.draft.capabilityId, 'logistics.query')
  const session = await guest.call('/sessions', {}, 201)
  const ask = async () => {
    await guest.call('/sessions/' + session.id + '/messages', { text: '查询 SC20260519 的物流' })
    const data = await guest.call('/state')
    assert.ok(!('cards' in data))
    assert.doesNotMatch(JSON.stringify(data), /capabilityId|template|内部备注|杭州市西湖区|\{\{/)
    return data.sessions[0].messages.at(-1)
  }
  assert.equal((await ask()).card.blocks[0].title, '顺丰速运')
  const draft: CardDesign = {
    ...source.draft,
    name: '内部备注',
    theme: 'orange',
    blocks: [{ id: 'internal', type: 'text', value: '快件 {{tracking}} 正在{{status}}' }],
  }
  const id = 'new.card'
  const route = '/cards/' + id
  for (const actor of [guest, desk]) {
    await actor.call('/cards', { id, draft }, 403)
    await actor.call(route + '/publish', {}, 403)
    await actor.call(route + '/unpublish', {}, 403)
    await actor.call(route, undefined, 403, 'DELETE')
  }
  const saved: CardTemplate = await clerk.call('/cards', { id, draft })
  assert.equal(saved.version, 0)
  assert.equal((await ask()).card.theme, 'green')
  const live: CardTemplate = await clerk.call(route + '/publish', { updatedAt: saved.updatedAt })
  assert.equal(live.version, 1)
  assert.equal(live.published?.theme, 'orange')
  await clerk.call('/cards', { id, draft, updatedAt: saved.updatedAt }, 400)
  assert.equal((await clerk.call('/state')).cards[0].published, undefined)
  const changed = await ask()
  assert.equal(changed.card.blocks[0].value, '快件 SF1438270965210 正在运输中')
  assert.equal(changed.card.theme, 'orange')
  assert.ok(!JSON.stringify(changed.card).includes('internal'))
  draft.theme = 'blue'
  await admin.call('/cards', { id, draft })
  assert.equal((await ask()).card.theme, 'orange')
  await admin.call(route + '/publish', {})
  assert.equal((await ask()).card.theme, 'blue')
  await clerk.call(route + '/unpublish', {})
  assert.equal((await ask()).card, undefined)
  await clerk.call(route, undefined, 200, 'DELETE')
  const after = await guest.call('/state')
  const history: Session = after.sessions[0]
  assert.deepEqual(
    history.messages.filter((m) => m.role === 'assistant').map((m) => m.card?.theme),
    ['green', 'green', 'orange', 'orange', 'blue', undefined],
  )
  assert.deepEqual((await desk.call('/state')).sessions[0].messages, history.messages)
  assert.ok(
    (await admin.call('/state')).events.some(
      (e: State['events'][number]) => e.type === 'config.cards.published' && e.data.operator === 'operator',
    ),
  )
})

test('invalid bindings cannot displace live designs and approval receipts appear only after completion', async (t) => {
  const { admin, guest } = await environment(t)
  const id = 'order.cancel'
  const draft = defaultCards().find((t) => t.id === id)!.draft
  await admin.call('/cards', { id, draft: { ...draft, blocks: [] } }, 400)
  await admin.call('/cards', { id, draft: { ...draft, blocks: [draft.blocks[0], draft.blocks[0]] } }, 400)
  await admin.call('/cards', { id, draft: { ...draft, blocks: [{ id: 'x', type: 'html' }] } }, 400)
  await admin.call('/cards', { id, draft: { ...draft, capabilityId: 'missing' } }, 400)
  draft.blocks[0].title = '{{secret}}'
  await admin.call('/cards', { id, draft })
  const refused = await admin.call('/cards/' + id + '/publish', {}, 400)
  assert.match(refused.error, /不可用字段/)
  const s = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + s.id + '/messages', { text: '取消订单 SC20260518' })
  const pending: State = await admin.call('/state')
  assert.equal(pending.tasks[0].status, 'waiting_approval')
  assert.equal(pending.sessions[0].messages.at(-1)?.card, undefined)
  await admin.call('/tasks/' + pending.tasks[0].id + '/approve', {})
  const receipt = (await guest.call('/state')).sessions[0].messages.at(-1)
  assert.equal(receipt.role, 'system')
  assert.equal(receipt.card.blocks[0].title, '取消订单')
  assert.equal(receipt.card.blocks[1].items[1].value, '已取消')
  assert.doesNotMatch(JSON.stringify(receipt), /secret|address|上海市徐汇区/)
})

test('SQLite migrates pre-card workspaces once, restores demo snapshots and respects explicit template deletion', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-cards-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let store = openStore(dir, true, 'north')
  assert.ok(store.state.events.every((e) => e.tenantId === 'north'))
  const demo = store.state.sessions[0]
  assert.equal(demo.messages.at(-1)?.card?.blocks[0].title, '顺丰速运')
  delete demo.messages.at(-1)!.card
  demo.messages.push({ id: 'newer', createdAt: Date.now(), role: 'assistant', text: '后来添加的消息' })
  Reflect.deleteProperty(store.state, 'cards')
  store.close()
  store = openStore(dir, false, 'north')
  assert.ok(store.state.cards.length)
  assert.equal(store.state.sessions[0].messages.at(-2)?.card?.blocks[0].title, '顺丰速运')
  assert.equal(store.state.sessions[0].messages.at(-1)?.card, undefined)
  store.state.cards = []
  store.close()
  store = openStore(dir, false, 'north')
  assert.deepEqual(store.state.cards, [])
  assert.ok(store.state.sessions[0].messages.at(-2)?.card)
  store.close()
})

test('ASR drafts and superseded intents cannot move final recognition back to an earlier trace', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sc-trace-'))
  const store = openStore(dir, false, 'west')
  const session: Session = {
    id: 'xx',
    name: '测试',
    agentId: 'mia',
    channel: 'voice',
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
    intents: [],
    messages: [],
  }
  store.state.sessions.push(session)
  const runtime = createRuntime({
    ...store,
    decrypt: (v) => v,
    generate: async () => {
      throw new Error('unexpected model')
    },
  })
  t.after(() => {
    runtime.close()
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await runtime.send('xx', '查物流')
  const old = store.state.events.find((e) => e.type === 'message.received')!
  const draft = runtime.partial('xx', '物流 SC20260519')!
  await runtime.send('xx', '物流 SC20260519')
  const events = store.state.events
  const current = events.findLast((e) => e.type === 'message.received')!
  const final = events.findLast((e) => e.type === 'intent.recognized')!
  assert.equal(final.intentId, draft.id)
  assert.notEqual(old.traceId, current.traceId)
  assert.equal(current.traceId, final.traceId)
  assert.equal(events.findLast((e) => e.type === 'execution.completed')?.traceId, current.traceId)
  assert.ok(events.every((e) => e.tenantId === 'west'))
})
