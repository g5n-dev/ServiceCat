import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { dashboardDefaults, dashboardFields, periods } from '../dashboard.ts'
import { credential, environment } from './httpFixture.ts'

const route = '/auth/dashboard'
const defaults = (role: string) => ({ version: 0, ...dashboardDefaults(role) })

test('个人看板按首次出现顺序去重，切换周期后重启保留，重复保存只有一行', async (t) => {
  const { admin, reopenWorkspace, dir } = await environment(t)
  const workspace = await admin.call('/state')
  assert.deepEqual(await admin.call(route), defaults('admin'))
  let version = 0
  const metrics = ['tokens', 'active', 'budget', 'tasks', 'handoff', 'releases']
  for (const range of periods) {
    const input = { version, range, metrics: [metrics[0], ...metrics] }
    const saved = await admin.call(route, input, 200, 'PUT')
    assert.deepEqual(saved, { version: ++version, range, metrics })
    assert.deepEqual(await admin.call(route), saved)
  }
  assert.deepEqual(await admin.call('/state'), workspace)
  await reopenWorkspace()
  assert.deepEqual(await admin.call(route), { version, range: periods.at(-1), metrics })
  const db = new DatabaseSync(join(dir, 'auth.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM dashboard_layouts').get()!.n, 1)
  } finally {
    db.close()
  }
})

test('未登录、坐席、访客及客户无权读取或写入，运营不能选管理员指标或指定他人布局', async (t) => {
  const { browser, account, guest, admin } = await environment(t)
  const input = defaults('operator')
  const anonymous = browser()
  await anonymous.call(route, undefined, 401)
  await anonymous.call(route, input, 401, 'PUT')
  for (const denied of [guest, await account('customer'), await account('agent')]) {
    await denied.call(route, undefined, 403)
    await denied.call(route, input, 403, 'PUT')
  }
  const operator = await account('operator')
  assert.deepEqual(await operator.call(route), input)
  for (const metrics of [
    [],
    dashboardFields('operator').slice(0, 7),
    ['unlisted'],
    ['tokens'],
    ['budget'],
    ['releases'],
    ['active', null],
  ]) {
    await operator.call(route, { ...input, metrics }, 400, 'PUT')
  }
  const { user } = await admin.call('/auth/me')
  for (const changes of [
    { version: -1 },
    { version: 1.1 },
    { version: '0' },
    { range: 'decade' },
    { role: 'admin' },
    { userId: user.id },
    { tenant: 'other' },
  ]) {
    await operator.call(route, { ...input, ...changes }, 400, 'PUT')
  }
  assert.deepEqual(await operator.call(route), input)
  assert.deepEqual(await admin.call(route), defaults('admin'))
})

test('两个浏览器提交个人看板时首次创建和后续编辑都检查版本，旧草稿不能覆盖', async (t) => {
  const { admin, browser } = await environment(t)
  const auth = { name: 'same-operator', password: credential() }
  await admin.call('/auth/users', { ...auth, role: 'operator' }, 201)
  const first = browser()
  const second = browser()
  await first.call('/auth/login', auth)
  await second.call('/auth/login', auth)
  const original = await second.call(route)
  await second.call(route, { ...original, version: 1 }, 409, 'PUT')
  const next = await first.call(route, { ...original, range: 'week', metrics: ['missed'] }, 200, 'PUT')
  await second.call(route, original, 409, 'PUT')
  assert.deepEqual(await second.call(route), next)
  const current = await second.call(route, { ...next, metrics: ['active', 'latency'] }, 200, 'PUT')
  await first.call(route, next, 409, 'PUT')
  assert.deepEqual(await first.call(route), current)
  assert.equal(current.version, 2)
})

test('同一浏览器更换同角色账户时即使版本相同也不显示或覆盖别人的布局', async (t) => {
  const { admin, browser } = await environment(t)
  const tab = browser()
  const signIn = async (name: string) => {
    const login = { name, password: credential() }
    const { id } = await admin.call('/auth/users', { ...login, role: 'operator' }, 201)
    await tab.call('/auth/login', login)
    return route + '?expectedAccountId=' + id + '&expectedRole=operator'
  }
  const before = await signIn('first')
  const draft = { ...(await tab.call(before)), metrics: ['tasks'] }
  const after = await signIn('second')
  for (const stale of [before, after.replace('operator', 'admin'), route + '?expectedRole=operator']) {
    await tab.call(stale, undefined, 412)
    await tab.call(stale, draft, 412, 'PUT')
  }
  assert.deepEqual(await tab.call(after), defaults('operator'))
  assert.deepEqual(await tab.call(after, draft, 200, 'PUT'), { ...draft, version: 1 })
})

test('同租户不同用户、同账户不同角色以及其他租户的布局分别保存', async (t) => {
  const { admin, browser, account } = await environment(t)
  const local = await admin.call(route, { version: 0, range: 'month', metrics: ['tokens'] }, 200, 'PUT')
  const login = { name: 'analyst', password: credential() }
  const employee = await admin.call('/auth/users', { ...login, role: 'operator' }, 201)
  const user = browser()
  await user.call('/auth/login', login)
  const operator = await user.call(route, { version: 0, range: 'week', metrics: ['tasks'] }, 200, 'PUT')
  const peer = await account('operator', 'second-analyst')
  assert.deepEqual(await peer.call(route), defaults('operator'))
  for (const role of ['admin', 'operator']) {
    await admin.call('/auth/users/' + employee.id, { role }, 200, 'PUT')
    await user.call(route, undefined, 401)
    await user.call('/auth/login', login)
    if (role === 'admin') {
      assert.deepEqual(await user.call(route), defaults('admin'))
      await user.call(route, { version: 0, range: 'day', metrics: ['budget'] }, 200, 'PUT')
    } else assert.deepEqual(await user.call(route), operator)
  }
  const password = credential()
  await admin.call('/tenants', { slug: 'north', name: '北区', password }, 201)
  const tenant = browser(false, 'north')
  await tenant.call('/auth/login', { name: 'admin', password })
  assert.deepEqual(await tenant.call(route), defaults('admin'))
  const other = await tenant.call(route, { version: 0, range: 'day', metrics: ['success'] }, 200, 'PUT')
  assert.deepEqual(await admin.call(route), local)
  assert.deepEqual(await tenant.call(route), other)
})

test('升级后移除或收紧可用指标时返回本角色默认布局，保留版本以便修复', async (t) => {
  const { account, dir } = await environment(t)
  const operator = await account('operator')
  const layout = await operator.call(route, { version: 0, range: 'week', metrics: ['active'] }, 200, 'PUT')
  const db = new DatabaseSync(join(dir, 'auth.sqlite'))
  try {
    for (const key of ['removedMetric', 'tokens']) {
      db.prepare("UPDATE dashboard_layouts SET metrics=? WHERE role='operator'").run(JSON.stringify([key]))
      assert.deepEqual(await operator.call(route), { ...defaults('operator'), version: layout.version })
    }
  } finally {
    db.close()
  }
  const fixed = await operator.call(route, layout, 200, 'PUT')
  assert.deepEqual(fixed, { ...layout, version: 2 })
  assert.deepEqual(await operator.call(route), fixed)
})

test('存量指标 JSON 损坏时只回退显示，保留版本并允许本人修复', async (t) => {
  const { admin, account, dir, reopenWorkspace } = await environment(t)
  const operator = await account('operator')
  const peer = await admin.call(route, { version: 0, range: 'month', metrics: ['tokens'] }, 200, 'PUT')
  const layout = await operator.call(route, { version: 0, range: 'week', metrics: ['tasks'] }, 200, 'PUT')
  const db = new DatabaseSync(join(dir, 'auth.sqlite'))
  try {
    // Simulate a damaged record. Ordinary writes are protected by a JSON CHECK.
    db.exec('PRAGMA ignore_check_constraints=ON')
    db.prepare("UPDATE dashboard_layouts SET metrics=? WHERE role='operator'").run('["tasks"')
    await reopenWorkspace()
    const fallback = { ...defaults('operator'), version: layout.version }
    assert.deepEqual(await operator.call(route), fallback)
    await operator.call(route, defaults('operator'), 409, 'PUT')
    assert.equal(
      db.prepare("SELECT metrics FROM dashboard_layouts WHERE role='operator'").get()!.metrics,
      '["tasks"',
    )
    const fixed = await operator.call(route, layout, 200, 'PUT')
    assert.deepEqual(fixed, { ...layout, version: 2 })
    assert.deepEqual(await operator.call(route), fixed)
    assert.deepEqual(await admin.call(route), peer)
  } finally {
    db.close()
  }
})
