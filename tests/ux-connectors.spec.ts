import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'

async function workspace(page: Page) {
  const password = randomUUID()
  const slug = 'ux-connect-' + randomUUID().slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api'
  const url = root + '/studio#capabilities'
  const create = await page.request.post('/api/tenants', { data: { slug, name: '接入交互验证', password } })
  expect(create.status()).toBe(201)
  expect(
    (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
  ).toBeTruthy()
  await page.goto(url)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await expect(button('HTTP 接入')).toBeVisible()
  return {
    url,
    button,
    state: async (): Promise<State> => (await page.request.get(api + '/state')).json(),
    editor: page.getByRole('dialog', { name: /^(注册|配置)能力$/ }),
    guide: page.locator('.connector-next'),
  }
}

test('重复访问能力中心或打开已失效的能力链接，新能力保存后仍可授权与绑定意图', async ({ page }) => {
  const { url, button, editor, guide, state } = await workspace(page)
  const origin = new URL(page.url()).origin
  for (const [index, target] of [url, url + '/removed'].entries()) {
    await page.goto(target)
    const name = '仓库查询' + index
    const id = 'stock.' + index
    await button('HTTP 接入').click()
    await editor.getByLabel('能力名称').fill(name)
    await editor.getByLabel('能力标识').fill(id)
    await editor.getByLabel('请求地址').fill(origin + '/stock')
    await button('保存能力').click()
    await expect(page.locator('button.st-cap').filter({ hasText: id })).toBeVisible()
    await expect(guide).toContainText(name)
    await expect(guide.getByLabel('选择智能体')).toHaveValue('mia')
    await expect(button('能力授权')).toBeVisible()
    await button('绑定意图').click()
    await expect(page.getByLabel('映射能力')).toHaveValue(id)
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    await expect(guide).toContainText(name)
    await button('收起接入指引').click()
    await expect(guide).toHaveCount(0)
    expect((await state()).capabilities.find((c) => c.id === id)).toMatchObject({ name })
  }
})

test('窄屏注册中新增、纠错和启停连接器不丢能力草稿，独立令牌不随绑定转移', async ({ page }) => {
  const hits: { path: string; auth?: string }[] = []
  const server = createServer((req, res) => {
    hits.push({ path: req.url!, auth: req.headers.authorization })
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"message":"本机库存 82"}')
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    await page.setViewportSize({ width: 360, height: 740 })
    const { button, editor, state, guide } = await workspace(page)
    const form = page.getByRole('dialog', { name: /^(新增|编辑)连接器$/ })
    const binding = editor.getByLabel('连接器', { exact: true })
    const name = editor.getByLabel('能力名称')
    const address = editor.getByLabel('请求地址')
    const token = editor.getByLabel('Bearer 令牌')
    const row = page.locator('button.st-cap').filter({ hasText: 'branch.stock' })
    const key = randomUUID()
    await button('HTTP 接入').click()
    await name.fill('网点查货')
    await editor.getByLabel('能力标识').fill('branch.stock')
    await editor.getByLabel('业务描述').fill('保留这段未保存的描述')
    await address.fill(origin + '/private')
    await token.fill(key)
    await expect(binding).toHaveValue('')
    await expect(editor).toContainText('独立配置只用于当前能力')
    await button('新增连接器').click()
    await form.getByRole('button', { name: '取消' }).click()
    await expect(name).toHaveValue('网点查货')
    await expect(token).toHaveValue(key)
    await button('新增连接器').click()
    await expect(form.getByLabel('连接协议')).toHaveValue('http')
    await expect(form.getByLabel('连接协议')).toBeDisabled()
    await form.getByLabel('连接器名称').fill('共享网点')
    await form.getByLabel('HTTP 基地址').fill(origin + '/v1?bad=1')
    await button('保存连接器').click()
    await expect(form.getByRole('alert')).toContainText('查询参数')
    await expect(form.getByLabel('连接器名称')).toHaveValue('共享网点')
    await form.getByLabel('HTTP 基地址').fill(origin + '/v1')
    await button('保存连接器').click()
    await expect(form).toHaveCount(0)
    const saved = await state()
    expect(saved.connections).toHaveLength(1)
    expect(saved.capabilities.some((c) => c.id === 'branch.stock')).toBe(false)
    const id = saved.connections![0].id
    await expect(binding).toHaveValue(id)
    await expect(name).toHaveValue('网点查货')
    await expect(editor.getByLabel('业务描述')).toHaveValue('保留这段未保存的描述')
    await expect(token).toHaveCount(0)
    const path = editor.getByLabel('相对路径')
    await path.fill('/lookup')
    await binding.selectOption('')
    await expect(address).toHaveValue(origin + '/private')
    await expect(token).toBeEmpty()
    await binding.selectOption(id)
    await expect(path).toHaveValue('/lookup')
    expect(await editor.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await button('保存能力').click()
    await expect(guide).toContainText('网点查货')
    await row.click()
    async function toggle() {
      await button('编辑连接器').click()
      await expect(form).toContainText('网点查货')
      await form.getByRole('switch', { name: '启用连接器' }).click()
      await button('保存连接器').click()
      await expect(form).toHaveCount(0)
    }
    await toggle()
    await expect(button('测试能力')).toBeDisabled()
    await expect(button('保存能力')).toBeDisabled()
    await editor.getByRole('button', { name: '取消' }).click()
    await expect(row).toContainText('连接器已停用')
    await expect(row).not.toContainText('已启用')
    await row.click()
    await editor.getByLabel('业务描述').fill('恢复后仍保留的草稿')
    await toggle()
    await expect(button('测试能力')).toBeEnabled()
    await expect(editor.getByLabel('业务描述')).toHaveValue('恢复后仍保留的草稿')
    expect(hits).toEqual([])
    await button('测试能力').click()
    await button('发送测试请求').click()
    await expect(page.locator('.connector-result')).toContainText('本机库存 82')
    await button('返回配置').click()
    await button('保存能力').click()
    await expect(editor).toHaveCount(0)
    await expect(row).toContainText('已启用')
    expect(hits).toEqual([{ path: '/v1/lookup', auth: undefined }])
    const final = await state()
    expect(final.capabilities.find((c) => c.id === 'branch.stock')).toMatchObject({
      connectionId: id,
      description: '恢复后仍保留的草稿',
    })
    expect(JSON.stringify(final)).not.toContain(key)
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})
