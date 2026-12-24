import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultTopic, topicVariants, topicVariantLimit, topicVariantError } from '../topic.ts'
import { environment } from './httpFixture.ts'
const topic = {
  ...defaultTopic,
  enabled: true,
  roots: ['order.query'],
  boundary: '我可以查订单。',
  redirect: '继续查单。{next}',
  boundaryVariants: ['还能查一下物流。', '回到订单。{next}'],
  redirectVariants: ['请继续{topic}。'],
}
test('话术组按角色分别校验，同组不重复，保留旧客户端未提交的分组，显式空数组才清除', async (t) => {
  const { admin, store, reopenWorkspace } = await environment(t)
  const [agent] = store.state.agents
  const saved = () => store.state.agents.find((a) => a.id === agent.id)!
  const legacy = { ...topic, boundaryVariants: undefined, redirectVariants: undefined }
  assert.deepEqual(topicVariants(legacy, 'redirect'), [legacy.redirect])
  const max = Array.from({ length: topicVariantLimit - 1 }, (_, n) => '引导' + n)
  const configured = { ...topic, redirectVariants: max }
  assert.equal(topicVariantError(configured), '')
  await admin.call('/agents', { ...agent, topic: configured })
  for (const invalid of [
    { boundaryVariants: ['  '] },
    { boundaryVariants: [topic.boundary + ' '] },
    { boundaryVariants: ['Ａ   B', 'A B'] },
    { redirectVariants: ['a'.repeat(501)] },
    { redirectVariants: [...max, '超出'] },
    { redirectVariants: [12] },
    { boundaryVariants: null },
  ])
    await admin.call('/agents', { ...agent, topic: { ...configured, ...invalid } }, 400)
  assert.deepEqual(saved().topic, configured)
  const before = saved()
  await admin.call('/agents', { ...agent, topic: { ...legacy, boundary: topic.boundaryVariants[0] } }, 400)
  await admin.call('/agents', { ...agent, topic: { ...legacy, redirect: '新引导' } })
  assert.deepEqual(saved().topic, { ...configured, redirect: '新引导' })
  await admin.call('/agents', { ...agent, topic, previous: before }, 409)
  await admin.call('/agents', { ...saved(), topic: { ...legacy, redirectVariants: [] }, previous: saved() })
  await reopenWorkspace()
  assert.deepEqual(saved().topic, { ...topic, redirectVariants: [] })
})
test('还原版本校验整组候选，损坏快照不能改写当前配置', async (t) => {
  const { admin, store } = await environment(t)
  const [agent] = store.state.agents
  // The seed includes cases outside order queries. Exercise restoration of
  // a disabled draft without invalidating those independent release gates.
  const draft = { ...topic, enabled: false }
  await admin.call('/agents', { ...agent, topic: draft })
  const snap = await admin.call('/versions', { note: '两组话术' })
  const current = { ...draft, boundaryVariants: [], redirectVariants: [] }
  await admin.call('/agents', { ...agent, topic: current })
  const endpoint = '/versions/' + snap.id + '/rollback'
  const stored = store.state.versions.find((v) => v.id === snap.id)!.agents.find((a) => a.id === agent.id)!
  stored.topic!.redirectVariants = [topic.redirect]
  await admin.call(endpoint, {}, 400)
  assert.deepEqual(store.state.agents[0].topic, current)
  stored.topic!.redirectVariants = topic.redirectVariants
  await admin.call(endpoint, {})
  assert.deepEqual(store.state.agents[0].topic, draft)
})
