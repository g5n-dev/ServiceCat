import assert from 'node:assert/strict'
import { test } from 'node:test'
import { credential, environment } from './httpFixture.ts'
import type { EventRecord, State } from '../shared.ts'

const bytes = Buffer.from('订单资料 · 仅当前会话可读\r\n')
const txt = {
  name: '订单资料.txt',
  mime: 'text/plain',
  url: 'data:text/plain;base64,' + bytes.toString('base64'),
}
const png = {
  name: '凭证.png',
  mime: 'image/png',
  url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDv9zgAAAABJRU5ErkJggg==',
}

test('live attachment links follow staff and customer logins without replacing stored model inputs', async (t) => {
  const { admin, guest, browser, account } = await environment(t)
  const staff = [admin, await account('operator'), await account('agent')]
  const other = browser(true)
  await other.call('/auth/guest', {})
  const { id } = await guest.call('/sessions', {}, 201)
  const stream = await guest.events()
  const initial = await stream.read()
  assert.equal(initial.type, 'snapshot')
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 SC20260519', attachments: [txt, png] })
  const patch = await stream.read()
  await stream.cancel()
  assert.equal(patch.type, 'patch')
  assert.ok(!JSON.stringify(patch).includes('base64,'))
  const message = patch.data.sessions[0].messages[0]
  const path = '/sessions/' + id + '/messages/' + message.id + '/attachments/'
  const link = '/api/client' + path
  assert.deepEqual(message.attachments, [
    { ...txt, url: link + '0' },
    { ...png, url: link + '1' },
  ])
  const image = await guest.download(link + '1')
  assert.equal(image.headers.get('content-type'), 'image/png')
  assert.equal(image.headers.get('content-disposition'), null)
  assert.ok(Buffer.from(await image.arrayBuffer()).equals(Buffer.from(png.url.split(',')[1], 'base64')))
  for (const client of [...staff, guest]) {
    const live = await client.events()
    const { data } = await live.read()
    await live.cancel()
    assert.ok(!JSON.stringify(data).includes('base64,'))
    const url = data.sessions[0].messages[0].attachments[0].url
    assert.equal(url, (client === guest ? link : '/api' + path) + '0')
    const file = await client.download(url)
    assert.equal(file.status, 200)
    assert.match(file.headers.get('content-type')!, /^text\/plain/)
    assert.match(file.headers.get('content-disposition')!, /^attachment/)
    assert.equal(file.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(file.headers.get('cache-control'), 'no-store')
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes)
  }
  const state: State = await admin.call('/state')
  assert.deepEqual(state.sessions[0].messages[0].attachments, [txt, png])
  assert.equal((await browser(true).download(link + '0')).status, 401)
  assert.equal((await other.download(link + '0')).status, 403)
  assert.equal((await guest.download(link + '2')).status, 404)
  assert.equal((await guest.download(link.replace(message.id, 'missing') + '0')).status, 404)
  await guest.call('/auth/logout', {})
  assert.equal((await guest.download(link + '0')).status, 401)
})

test('tenant attachment links resolve in the issuing workspace only and expire on disable', async (t) => {
  const { admin, browser } = await environment(t)
  for (const slug of ['jade', 'pine']) {
    await admin.call('/tenants', { slug, name: slug, password: credential() }, 201)
  }
  const owner = browser(true, 'jade')
  const other = browser(true, 'pine')
  await owner.call('/auth/guest', {})
  await other.call('/auth/guest', {})
  const { id } = await owner.call('/sessions', {}, 201)
  await owner.call('/sessions/' + id + '/messages', { text: '查订单 SC20260519', attachments: [txt] })
  const live = await owner.events()
  const { data } = await live.read()
  await live.cancel()
  const url = data.sessions[0].messages[0].attachments[0].url
  assert.match(url, /^\/t\/jade\/api\/client\/sessions\//)
  assert.deepEqual(Buffer.from(await (await owner.download(url)).arrayBuffer()), bytes)
  assert.equal((await other.download(url)).status, 401)
  assert.equal((await other.download(url.replace('/jade/', '/pine/'))).status, 403)
  assert.equal((await admin.download(url)).status, 401)
  await admin.call('/tenants/jade', { enabled: false }, 200, 'PATCH')
  assert.equal((await owner.download(url)).status, 404)
})

test('configuration patches keep conversation history local and only expose changed public voice settings to customers', async (t) => {
  const { admin, guest, account } = await environment(t)
  const operator = await account('operator')
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '查订单 SC20260519' })
  const staff = await operator.events()
  const customer = await guest.events()
  try {
    const { data: before } = await staff.read()
    const { data: publicView } = await customer.read()
    assert.equal(before.sessions.length, 1)
    assert.ok(before.tasks.length && before.events.length)
    assert.equal(publicView.voice.mode, 'semantic')
    await admin.call('/settings', { budget: 888, workspace: '新工作空间' })
    const settings = await staff.read()
    assert.equal(settings.type, 'patch')
    assert.equal(settings.data.settings.workspace, '新工作空间')
    assert.equal(settings.data.settings.budget, 0)
    assert.deepEqual(settings.data.sessions, [])
    assert.deepEqual(settings.data.tasks, [])
    assert.equal(settings.data.events.length, 1)
    await admin.call('/interruption', { ...before.interruption, threshold: 0.05 })
    const threshold = await staff.read()
    assert.equal(threshold.type, 'patch')
    assert.equal(threshold.data.interruption.threshold, 0.05)
    assert.deepEqual(threshold.data.sessions, [])
    assert.deepEqual(threshold.data.tasks, [])
    assert.equal(threshold.data.events.length, 1)
    assert.equal(threshold.data.models, undefined)
    assert.equal(threshold.data.orders, undefined)
    assert.equal(threshold.data.policy, undefined)
    await admin.call('/policy', { ...before.policy, allowInterrupt: false })
    const policy = await staff.read()
    assert.equal(policy.data.policy.allowInterrupt, false)
    const visible = await customer.read()
    assert.equal(visible.type, 'patch')
    assert.deepEqual(visible.data, { sessions: [], voice: { ...publicView.voice, mode: 'off' } })
  } finally {
    await staff.cancel()
    await customer.cancel()
  }
})

test('a shared notification batch preserves mixed edits and falls back to a snapshot after retention cleanup', async (t) => {
  const { admin, store } = await environment(t)
  const { id } = await admin.call('/sessions', { agentId: 'mia' }, 201)
  const live = await admin.events()
  try {
    const { data } = await live.read()
    assert.equal(data.events.length, 1)
    const session = store.getSession(id)!
    session.name = '已更新'
    store.emit('session.updated', id)
    store.save()
    store.state.interruption = { ...store.state.interruption, threshold: 0.045 }
    store.emit('config.interruption.saved')
    store.save()
    const both = await live.read()
    assert.equal(both.type, 'patch')
    assert.equal(both.data.sessions[0].name, session.name)
    assert.equal(both.data.interruption.threshold, 0.045)
    assert.deepEqual(
      both.data.events.map((e: EventRecord) => e.type),
      ['session.updated', 'config.interruption.saved'],
    )
    store.state.events[0].time = 0
    store.trim()
    const reset = await live.read()
    assert.equal(reset.type, 'snapshot')
    assert.deepEqual(reset.data.events, both.data.events)
    assert.equal(reset.data.sessions[0].name, session.name)
  } finally {
    await live.cancel()
  }
})

test('publishing a version retains prior conversations and an approved order still refreshes staff', async (t) => {
  const { admin, guest } = await environment(t)
  const { id } = await guest.call('/sessions', {}, 201)
  await guest.call('/sessions/' + id + '/messages', { text: '取消昨天的订单' })
  const live = await admin.events()
  try {
    const { data } = await live.read()
    const task = data.tasks[0]
    assert.equal(task.status, 'waiting_approval')
    const released = await admin.call('/versions', { note: '验证工作台增量更新' })
    const version = await live.read()
    assert.equal(version.type, 'patch')
    assert.equal(version.data.versions[0].id, released.id)
    assert.deepEqual(version.data.sessions, [])
    assert.deepEqual(version.data.tasks, [])
    assert.ok(version.data.evaluations.every((row: State['evaluations'][number]) => row.passed))
    await admin.call('/tasks/' + task.id + '/approve', {})
    let update = await live.read()
    while (!update.data.orders) update = await live.read()
    assert.equal(update.type, 'patch')
    assert.equal(update.data.orders[0].status, '已取消')
    assert.equal(update.data.tasks[0].status, 'completed')
  } finally {
    await live.cancel()
  }
})
