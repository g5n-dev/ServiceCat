import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { State } from '../shared.ts'
import { credential, environment } from './httpFixture.ts'

const change = (previous: string, value: string, id = 'mia') => ({ id, avatarChange: { previous, value } })
type Client = Awaited<ReturnType<typeof environment>>['admin']
const read = (client: Client): Promise<State> => client.call('/state')

test('智能体配色沿用写权限和操作审计，租户隔离，重启后可恢复跟随个人设置', async (t) => {
  const { admin, browser, guest, account, reopenWorkspace } = await environment(t)
  const password = credential()
  await admin.call('/tenants', { name: '外观测试', slug: 'colors', password }, 201)
  const other = browser(false, 'colors')
  await other.call('/auth/login', { name: 'admin', password })
  const operator = await account('operator')
  const patch = change('', 'servicecat:blue')
  await browser().call('/agents', patch, 401)
  for (const client of [guest, await account('agent'), await account('customer')])
    await client.call('/agents', patch, 403)
  assert.deepEqual(await operator.call('/agents', patch), { ok: true, id: 'mia' })
  assert.equal((await read(other)).agents[0].avatar, undefined)
  await reopenWorkspace()
  const saved = await read(admin)
  assert.equal(saved.agents[0].avatar, 'servicecat:blue')
  assert.deepEqual(
    saved.events.filter((e) => e.type === 'config.agents.saved').map((e) => e.data),
    [{ key: 'mia', operator: 'operator' }],
  )
  await admin.call('/agents', change('servicecat:blue', ''))
  await reopenWorkspace()
  assert.equal((await read(operator)).agents[0].avatar, undefined)
})

test('两个操作者先后保存时拒绝过期配色，局部更新和旧的完整表单不会互相覆盖', async (t) => {
  const { admin, account } = await environment(t)
  const operator = await account('operator')
  const original = (await read(operator)).agents[0]
  await admin.call('/agents', {
    ...original,
    prompt: '按最新的售后规范答复。',
    capabilityIds: ['order.query'],
  })
  const before = await read(admin)
  await operator.call('/agents', change('', 'servicecat:emerald'))
  const conflict = await admin.call('/agents', change('', 'servicecat:violet'), 409)
  assert.match(conflict.error, /已更新/)
  const saved = await read(admin)
  assert.deepEqual(saved.agents, [{ ...before.agents[0], avatar: 'servicecat:emerald' }])
  assert.deepEqual(saved.promptProfiles, before.promptProfiles)
  assert.equal(saved.events.length, before.events.length + 1)

  // An old form can omit the field, carry a different color, or still include the one just cleared.
  await admin.call('/agents', { ...before.agents[0], description: '更新业务信息' })
  const first = (await read(operator)).agents[0]
  assert.equal(first.avatar, 'servicecat:emerald')
  await operator.call('/agents', change('servicecat:emerald', 'servicecat:violet'))
  await admin.call('/agents', { ...first, name: '新名称' })
  assert.deepEqual((await read(operator)).agents[0], {
    ...first,
    name: '新名称',
    avatar: 'servicecat:violet',
  })
  await operator.call('/agents', change('servicecat:violet', ''))
  await admin.call('/agents', { ...first, name: '最终名称' })
  assert.equal((await read(operator)).agents[0].avatar, undefined)
})

test('拒绝混写、任意地址和无效值，不创建不存在的智能体，也不替换历史头像', async (t) => {
  const { admin } = await environment(t)
  const agent = (await read(admin)).agents[0]
  const legacy = { ...agent, id: 'legacy', avatar: 'https://example.invalid/old-avatar.png' }
  await admin.call('/agents', legacy)
  legacy.avatar = 'https://example.invalid/changed.png'
  await admin.call('/agents', legacy)
  const before = await read(admin)
  assert.equal(before.agents.find((a) => a.id === legacy.id)?.avatar, legacy.avatar)
  const valid = change('', 'servicecat:amber')
  for (const body of [
    { ...agent, ...valid, prompt: '不能同时修改' },
    { ...valid, avatarChange: { ...valid.avatarChange, extra: true } },
    { id: agent.id, avatarChange: { value: '' } },
    { id: agent.id, avatarChange: { previous: '' } },
    { ...agent, avatarChange: null },
    change('', 'servicecat:blue '),
    change('', 'servicecat:red'),
    change('', legacy.avatar),
    change(legacy.avatar, '', legacy.id),
  ])
    await admin.call('/agents', body, 400)
  await admin.call('/agents', change('', 'servicecat:amber', 'missing'), 404)
  await admin.call('/agents', change('', 'servicecat:amber', legacy.id), 409)
  const denied = await read(admin)
  assert.deepEqual(denied.agents, before.agents)
  assert.deepEqual(denied.events, before.events)
  await admin.call('/agents', { ...agent, id: legacy.id, name: '历史角色' })
  await admin.call('/agents', valid)
  assert.deepEqual((await read(admin)).agents, [
    { ...agent, avatar: 'servicecat:amber' },
    { ...legacy, name: '历史角色' },
  ])
})

test('配色更新与审计同事务，拒写后内存和重启均保留旧值，允许按原值重试', async (t) => {
  const { admin, dir, reopenWorkspace } = await environment(t)
  const patch = change('', 'servicecat:blue')
  const db = new DatabaseSync(join(dir, 'studio.sqlite'))
  try {
    db.exec(
      `CREATE TRIGGER reject_avatar BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='config.agents.saved' BEGIN SELECT RAISE(ABORT,'avatar_rejected'); END`,
    )
    assert.deepEqual(await admin.call('/agents', patch, 400), { error: 'avatar_rejected' })
  } finally {
    db.exec('DROP TRIGGER IF EXISTS reject_avatar')
    db.close()
  }
  assert.equal((await read(admin)).agents[0].avatar, undefined)
  await reopenWorkspace()
  assert.equal((await read(admin)).agents[0].avatar, undefined)
  await admin.call('/agents', patch)
  assert.equal((await read(admin)).agents[0].avatar, 'servicecat:blue')
})
