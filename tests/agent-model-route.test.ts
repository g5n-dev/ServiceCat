import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { environment } from './httpFixture.ts'

async function workspace(t: TestContext) {
  const env = await environment(t)
  const { admin } = env
  const create = async (name: string, kind = 'chat'): Promise<string> =>
    (
      await admin.call(
        '/models',
        { name, kind, model: name, provider: 'openai', baseUrl: 'http://127.0.0.1:4321/v1' },
        201,
      )
    ).id
  const primary = await create('large')
  const fast = await create('small')
  const backup = await create('backup')
  const agent = { ...env.store.state.agents[0], modelId: primary }
  const modelRoute = { alternatives: [fast], preferMs: 120 }
  return { env, admin, create, agent, modelRoute, fast, backup }
}

test('多路要求显式指定主模型和一至两个不同的对话候选，拒绝非法窗口与非对话模型', async (t) => {
  const { env, admin, create, agent, modelRoute, fast, backup } = await workspace(t)
  const tts = await create('speaker', 'tts')
  for (const modelId of ['', 'missing', tts])
    await admin.call('/agents', { ...agent, modelId, modelRoute }, 400)
  for (const alternatives of [
    [],
    [agent.modelId],
    [fast, fast],
    [fast, backup, await create('fourth')],
    ['missing'],
    [tts],
  ])
    await admin.call('/agents', { ...agent, modelRoute: { ...modelRoute, alternatives } }, 400)
  for (const preferMs of [-1, 2001, 0.5, '20', null, undefined])
    await admin.call('/agents', { ...agent, modelRoute: { ...modelRoute, preferMs } }, 400)
  await admin.call(
    '/agents',
    { ...agent, modelRoute: { ...modelRoute, url: 'https://invalid.example' } },
    400,
  )
  assert.equal(env.store.state.agents[0].modelRoute, undefined)
  for (const preferMs of [0, 2000]) {
    const route = { alternatives: [fast, backup], preferMs }
    await admin.call('/agents', { ...agent, modelRoute: route })
    assert.deepEqual(env.store.state.agents[0].modelRoute, route)
  }
})

test('多路授权覆盖主模型、备选、等待窗口、启停、复制、删除和回滚，旧表单保留配置', async (t) => {
  const { env, admin, agent, modelRoute, backup } = await workspace(t)
  const operator = await env.account('operator')
  const other = { ...agent, id: 'routed', modelRoute }
  await operator.call('/agents', other, 403)
  await admin.call('/agents', other)
  for (const patch of [
    { id: 'copy' },
    { modelId: backup, modelRoute: undefined },
    { enabled: false },
    { modelRoute: null },
    { modelRoute: { ...modelRoute, preferMs: 0 } },
    { modelRoute: { ...modelRoute, alternatives: [backup] } },
  ])
    await operator.call('/agents', { ...other, ...patch }, 403)
  await operator.call('/agents/routed', undefined, 403, 'DELETE')
  await admin.call('/agents', { ...other, modelId: backup, modelRoute: undefined }, 409)
  await admin.call('/agents', { ...other, enabled: false, modelRoute: undefined }, 409)
  await admin.call('/agents', { ...other, enabled: false })
  await operator.call('/agents', other, 403)
  await admin.call('/agents', other)
  await operator.call('/agents', { ...other, modelRoute: undefined, description: '旧表单修改' })
  const saved = () => env.store.state.agents.find((a) => a.id === other.id)!
  assert.equal(saved().description, '旧表单修改')
  assert.deepEqual(saved().modelRoute, modelRoute)
  const snapshot = await admin.call('/versions', { note: '保留授权' })
  const previous = saved()
  await admin.call('/agents', { ...previous, modelRoute: null, previous })
  assert.ok(!('modelRoute' in saved()))
  await admin.call('/agents', { ...other, previous }, 409)
  await operator.call('/versions/' + snapshot.id + '/rollback', {}, 403)
  assert.ok(!saved().modelRoute)
  await admin.call('/versions/' + snapshot.id + '/rollback', {})
  await env.reopenWorkspace()
  assert.deepEqual(saved().modelRoute, modelRoute)
})

test('候选引用受删除保护，版本恢复拒绝已删除的模型和损坏的路由', async (t) => {
  const { env, admin, agent, modelRoute, fast } = await workspace(t)
  await admin.call('/agents', { ...agent, modelRoute })
  const snapshot = await admin.call('/versions', { note: '多模型' })
  for (const id of [agent.modelId, fast]) await admin.call('/models/' + id, undefined, 409, 'DELETE')
  await admin.call('/agents', { ...agent, modelRoute: null })
  const restored = env.store.state.versions.find((v) => v.id === snapshot.id)!.agents[0]
  const restore = () => admin.call('/versions/' + snapshot.id + '/rollback', {}, 400)
  restored.modelRoute = { ...modelRoute, preferMs: -1 }
  await restore()
  restored.modelRoute = { ...modelRoute, alternatives: [agent.modelId] }
  await restore()
  restored.modelRoute = modelRoute
  await admin.call('/models/' + fast, undefined, 200, 'DELETE')
  await restore()
  assert.equal(env.store.state.agents[0].modelRoute, undefined)
})
