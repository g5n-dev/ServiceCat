import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'
import type { State } from '../shared'

test('通过界面创建共享连接器，两个函数分别授权并触发，修改一次连接器后同时换到新地址和凭据', async ({
  page,
}) => {
  const slug = 'reuse-' + randomUUID().slice(0, 8)
  const password = randomUUID(),
    prefix = '/t/' + slug,
    api = prefix + '/api',
    studio = prefix + '/studio'
  const secrets = [randomUUID(), randomUUID()]
  const hits: string[] = []
  const server = createServer((req, res) => {
    const path = req.url!.split('?')[0]
    hits.push(path)
    const version = path.startsWith('/v1/') ? 1 : 2
    if (req.headers['x-shop-token'] !== secrets[version - 1]) return res.writeHead(403).end()
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ message: '本地服务回复 ' + path }))
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const root = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const modal = page.getByRole('dialog')
  const field = (name: string) => modal.getByLabel(name)
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const tools = [
    ['inventory', '青石库存'],
    ['freight', '青石运价'],
  ]
  try {
    expect(
      (await page.request.post('/api/tenants', { data: { slug, name: '共享连接器', password } })).status(),
    ).toBe(201)
    expect(
      (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
    ).toBeTruthy()
    const configure = async (version: number) => {
      await page.goto(studio + '#capabilities')
      await button('管理连接器').click()
      if (version === 1) {
        await button('新增连接器').click()
        await field('连接器名称').fill('青石门店')
        await field('认证方式').selectOption('header')
        await field('请求头名称').fill('X-Shop-Token')
      } else {
        await expect(modal).toContainText('关联能力 2')
        await button('编辑 青石门店').click()
      }
      await field('HTTP 基地址').fill(root + '/v' + version)
      await field('请求头值').fill(secrets[version - 1])
      await button('保存连接器').click()
      await expect(modal).toHaveAccessibleName('管理连接器')
      await expect(modal).toContainText(root + '/v' + version)
      await modal.getByRole('button', { name: '关闭' }).click()
    }
    await configure(1)
    const connectionId = (await state()).connections![0].id
    for (const [id, name] of tools) {
      if (id !== 'inventory') await button('能力中心').click()
      await button('HTTP 接入').click()
      await field('能力名称').fill(name)
      await field('能力标识').fill(id)
      await modal.getByRole('combobox', { name: '连接器', exact: true }).selectOption(connectionId)
      await field('相对路径').fill('/' + id)
      await button('保存能力').click()
      await page.getByLabel('选择智能体').selectOption('mia')
      await button('能力授权').click()
      await modal.getByRole('checkbox', { name: new RegExp(name) }).check()
      await button('保存智能体').click()
      await button('绑定意图').click()
      await expect(page.getByLabel('映射能力')).toHaveValue(id)
      await page.getByLabel('意图名称').fill(name)
      await page.getByLabel('意图标识').fill('shop.' + id)
      await modal.getByLabel('关键词').fill(name)
      await button('保存意图').click()
      await expect(button('绑定意图')).toBeVisible()
    }
    const saved = (await state()).capabilities.filter((c) => c.connectionId === connectionId)
    expect(saved.map((c) => c.id)).toEqual(tools.map(([id]) => id))
    for (const version of [1, 2]) {
      if (version === 2) await configure(version)
      await page.goto(studio + '#sessions')
      await button('新建会话').click()
      await modal.getByLabel('接待智能体').selectOption('mia')
      await modal.getByLabel('访客名称').fill('共享连接验收' + version)
      await button('开始会话').click()
      await expect(page.locator('.conversation-head h2')).toHaveText('共享连接验收' + version)
      for (const [id, name] of tools) {
        await page.locator('.composer textarea').fill('请查' + name)
        await button('发送').click()
        const expected = '本地服务回复 /v' + version + '/' + id
        await expect(page.locator('.bubble').filter({ hasText: expected })).toBeVisible()
      }
      const snapshot = await state()
      expect(snapshot.capabilities.filter((c) => c.connectionId === connectionId)).toEqual(saved)
      expect(snapshot.tasks.filter((t) => t.status === 'completed')).toHaveLength(2 * version)
      for (const value of secrets) expect(JSON.stringify(snapshot)).not.toContain(value)
    }
    expect(hits).toEqual(['/v1/inventory', '/v1/freight', '/v2/inventory', '/v2/freight'])
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})
