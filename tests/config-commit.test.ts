import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { environment } from './httpFixture.ts'

async function workspace(t: TestContext) {
  const env = await environment(t)
  const db = new DatabaseSync(join(env.dir, 'studio.sqlite'))
  t.after(() => db.close())
  const reject = async (type: string, path: string, input: object) => {
    db.exec(
      `CREATE TRIGGER fail_audit BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='config.${type}' BEGIN SELECT RAISE(ABORT,'test_rejected'); END`,
    )
    try {
      assert.deepEqual(await env.admin.call(path, input, 400), { error: 'test_rejected' })
    } finally {
      db.exec('DROP TRIGGER fail_audit')
    }
  }
  return { env, db, reject }
}

test('拒绝修改留存天数时历史记录完整，重试成功才清理旧记录', async (t) => {
  const { env, db, reject } = await workspace(t)
  const old = Date.now() - 3 * 86400000
  env.store.emit('test.old')
  const first = env.store.state.events.at(-1)!
  first.time = old
  env.store.save()
  const prior = env.store.state.settings.retentionDays
  assert.ok(prior > 3)
  const history = () => db.prepare('SELECT count(*) n FROM events WHERE id=?').get(first.id)?.n
  const settings = { retentionDays: 1 }
  await reject('settings.saved', '/settings', settings)
  assert.equal(history(), 1)
  assert.equal(env.store.state.settings.retentionDays, prior)
  assert.deepEqual(env.store.state.events, [first])
  await env.admin.call('/settings', settings)
  assert.equal(history(), 0)
  assert.deepEqual(
    env.store.state.events.map((e) => e.type),
    ['config.settings.saved'],
  )
  await env.reopenWorkspace()
  assert.equal(env.store.state.settings.retentionDays, 1)
  assert.deepEqual(
    env.store.state.events.map((e) => e.type),
    ['config.settings.saved'],
  )
})

test('智能体编辑与版本快照拒写后，提示词、历史版本、正式评测和审计保持原值', async (t) => {
  const { env, reject } = await workspace(t)
  const state = env.store.state
  const agent = state.agents[0]
  const previous = structuredClone(state)
  const change = { ...agent, prompt: '新的回复规范' }
  await reject('agents.saved', '/agents', change)
  assert.deepEqual(state.agents, previous.agents)
  assert.deepEqual(state.promptProfiles, previous.promptProfiles)
  await reject('version.created', '/versions', { note: '应当回滚' })
  assert.deepEqual(state.versions, previous.versions)
  assert.deepEqual(state.evaluations, previous.evaluations)
  assert.deepEqual(state.events, previous.events)
  await env.admin.call('/agents', change)
  assert.equal(state.agents[0].prompt, change.prompt)
  assert.equal(state.promptProfiles?.[0].history[0].prompt, previous.agents[0].prompt)
  await env.reopenWorkspace()
  assert.equal(env.store.state.agents[0].prompt, change.prompt)
  assert.deepEqual(
    env.store.state.events.map((e) => e.type),
    ['config.agents.saved'],
  )
})

test('对外入口更换与停用提交失败时原绑定持续生效，重启后可重试', async (t) => {
  const { env, reject } = await workspace(t)
  const path = '/entry-settings'
  const rotate = { action: 'rotate', agentId: 'mia' }
  const { baseUrl, key } = await env.admin.call(path, rotate)
  const binding = () => readFileSync(join(env.dir, 'entry.json'), 'utf8')
  const original = binding()
  const ask = () =>
    fetch(baseUrl + '/messages', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: JSON.stringify({ text: '查订单 SC20260519' }),
    })
  for (const action of ['rotate', 'disable']) {
    await reject('entry.' + action, path, action === 'rotate' ? rotate : { action })
    assert.equal(binding(), original)
    assert.ok(!readdirSync(env.dir).some((f) => f.startsWith('entry.json.')))
    assert.equal((await ask()).status, 200)
  }
  await env.reopenWorkspace()
  assert.equal((await ask()).status, 200)
  assert.equal(env.store.state.events.filter((e) => e.type.startsWith('config.entry.')).length, 1)
  await env.admin.call(path, { action: 'disable' })
  assert.equal((await ask()).status, 401)
})

test('单个语音连接刷新失败不回滚已持久化配置，也不阻止其他连接接收通知', async (t) => {
  const { env } = await workspace(t)
  const state = env.store.state
  const next = { ...state.interruption, attackMs: state.interruption.attackMs === 80 ? 100 : 80 }
  const observed: number[] = []
  env.store.speechListeners.add(() => {
    throw new Error('fixture-disconnected')
  })
  env.store.speechListeners.add(() => observed.push(state.interruption.attackMs))
  await env.admin.call('/interruption', next)
  assert.deepEqual(observed, [next.attackMs])
  assert.equal(state.interruption.attackMs, next.attackMs)
  await env.reopenWorkspace()
  assert.equal(env.store.state.interruption.attackMs, next.attackMs)
  assert.equal(env.store.state.events.filter((e) => e.type === 'config.interruption.saved').length, 1)
})
