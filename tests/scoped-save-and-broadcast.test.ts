import assert from 'node:assert/strict'
import { test } from 'node:test'
import { environment } from './httpFixture.ts'
import type { Changes } from '../server/store.ts'
import type { Token } from '../workspaceContracts.ts'

test('scoped session and reply commits without pending events do not trigger full workspace resets', async (t) => {
  const { admin, store } = await environment(t)
  const first = await admin.call('/sessions', { agentId: 'mia' }, 201)
  const second = await admin.call('/sessions', { agentId: 'mia' }, 201)
  // Wait out the initial 32ms notification batch before attaching a probe listener.
  await new Promise((resolve) => setTimeout(resolve, 60))

  const batches: Array<{ patch: Changes; tokens: Token[] }> = []
  const listener = (patch: Changes, tokens: Token[]) => batches.push({ patch, tokens })
  store.listeners.add(listener)
  t.after(() => store.listeners.delete(listener))

  const target = store.getSession(first.id)!
  store.commitSession(target, () => {
    target.unread = 2
  })
  store.saveReply(target, 'turn-1', () => {})
  await new Promise((resolve) => setTimeout(resolve, 60))

  assert.equal(batches.length, 1)
  assert.equal(batches[0].patch.reset, false)
  assert.equal(batches[0].patch.config, false)
  assert.deepEqual(
    batches[0].patch.sessions.map((s) => s.id),
    [first.id],
  )
  assert.ok(!batches[0].patch.sessions.some((s) => s.id === second.id))
})

test('concurrent staff SSE streams share serialized patch and token frames while isolating customers', async (t) => {
  const { admin, guest, store } = await environment(t)
  const created = await guest.call('/sessions', {}, 201)
  const staffA = await admin.events()
  const staffB = await admin.events()
  const customer = await guest.events()
  try {
    await Promise.all([staffA.read(), staffB.read(), customer.read()])
    const session = store.getSession(created.id)!
    session.messages.push({
      id: 'm-stream',
      role: 'assistant',
      text: '',
      createdAt: Date.now(),
      streaming: true,
    })
    store.emit('model.started', session.id, { modelId: 'local', model: 'mock' })
    store.save()

    const [patchA, patchB, patchCustomer] = await Promise.all([staffA.read(), staffB.read(), customer.read()])
    assert.equal(patchA.type, 'patch')
    assert.deepEqual(patchA, patchB)
    assert.equal(patchCustomer.type, 'patch')
    assert.equal(patchCustomer.data.events, undefined)

    store.stream(session.id, 'm-stream', '正在为您查询物流')
    const [tokA, tokB, tokCustomer] = await Promise.all([staffA.read(), staffB.read(), customer.read()])
    assert.equal(tokA.type, 'tokens')
    assert.deepEqual(tokA, tokB)
    assert.deepEqual(tokCustomer.data, [
      { sessionId: session.id, messageId: 'm-stream', text: '正在为您查询物流' },
    ])
  } finally {
    await Promise.all([staffA.cancel(), staffB.cancel(), customer.cancel()])
  }
})
