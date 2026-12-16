import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'

test.use({ viewport: { width: 360, height: 720 } })

async function workspace(page: Page, hash: string) {
  const password = randomUUID()
  const slug = 'forms-' + randomUUID().slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api'
  const create = await page.request.post('/api/tenants', { data: { slug, name: '表单验收', password } })
  expect(create.status()).toBe(201)
  expect(
    (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
  ).toBeTruthy()
  await page.goto(root + '/studio#' + hash)
  return {
    api,
    state: async (): Promise<State> => (await page.request.get(api + '/state')).json(),
    button: (name: string) => page.getByRole('button', { name, exact: true }),
    dialog: page.getByRole('dialog'),
  }
}

test('键盘清空预算与单价不可提交，只有明确填入零才取消限额', async ({ page }) => {
  const { api, state, button, dialog } = await workspace(page, 'billing')
  const initial = { budget: 120, inputPrice: 1.25, outputPrice: 2.5 }
  expect((await page.request.post(api + '/settings', { data: initial })).ok()).toBeTruthy()
  await page.reload()
  await button('设置单价与预算').click()
  const save = button('保存设置')
  const writes: unknown[] = []
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith(api + '/settings')) writes.push(req.postDataJSON())
  })
  for (const [label, value] of [
    ['输入单价', '1.25'],
    ['输出单价', '2.5'],
    ['工作空间预算', '120'],
  ]) {
    const field = dialog.getByLabel(label)
    await expect(field).toHaveValue(value)
    await field.selectText()
    await field.press('Backspace')
    await field.press('Enter')
    await expect(field).toHaveValue('')
    await expect(save).toBeDisabled()
    await field.fill(value)
  }
  expect((await state()).settings).toMatchObject(initial)
  expect(writes).toHaveLength(0)
  await dialog.getByLabel('工作空间预算').fill('0')
  await save.click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toHaveLength(1)
  expect((await state()).settings).toMatchObject({ ...initial, budget: 0 })
})

test('知识保存回执延迟时禁止修改、关闭和重复提交，重开后内容一致', async ({ page }) => {
  const { button, dialog } = await workspace(page, 'knowledge')
  const title = '园区接驳'
  const body = '末班车在晚上九点从北门出发。'
  await button('新建知识').click()
  await dialog.getByLabel('知识标题').fill(title)
  await dialog.getByLabel('知识正文').fill(body)
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  let accepted!: (status: number) => void
  const status = new Promise<number>((resolve) => {
    accepted = resolve
  })
  await page.route(
    '**/knowledge/tenant/documents/*',
    async (route) => {
      const response = await route.fetch()
      accepted(response.status())
      await held
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  try {
    await button('保存草稿').click()
    expect(await status).toBeLessThan(300)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    for (const label of ['知识标题', '知识分类', '关键词', '知识正文']) {
      await expect(dialog.getByLabel(label)).toBeDisabled()
    }
    await expect(button('保存草稿')).toBeDisabled()
    await expect(button('发布知识')).toBeDisabled()
  } finally {
    release()
  }
  await expect(dialog).toHaveCount(0)
  await page.reload()
  await page.locator('button.kb-grid').filter({ hasText: title }).click()
  await expect(dialog.getByLabel('知识正文')).toBeEditable()
  await expect(dialog.getByLabel('知识正文')).toHaveValue(body)
})

test('更换模型服务后清空草稿密钥，获取新地址的列表与保存都不携带原密钥', async ({ page }) => {
  const secret = 'fixture-' + randomUUID()
  const hits: { path: string; authenticated: boolean }[] = []
  const server = createServer((req, res) => {
    hits.push({ path: req.url!, authenticated: !!req.headers.authorization })
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ data: [{ id: 'new-model' }] }))
  }).listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const endpoint = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
    const { button, dialog, state, api } = await workspace(page, 'models')
    await button('添加模型').click()
    await dialog.getByLabel('服务商预设').selectOption('自定义服务')
    const url = dialog.getByLabel('服务地址')
    const key = dialog.getByLabel('API Key')
    await url.fill(new URL(page.url()).origin + '/v1')
    await key.fill(secret)
    await url.fill(endpoint)
    await expect(key).toHaveValue('')
    await expect(dialog).toContainText('已清空本次输入的密钥')
    const sent: boolean[] = []
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes(api + '/models'))
        sent.push(!!req.postData()?.includes(secret))
    })
    await button('获取列表').click()
    await dialog.getByLabel('选择已发现模型').selectOption('new-model')
    await button('保存模型').click()
    await expect(dialog).toHaveCount(0)
    expect(hits).toEqual([{ path: '/v1/models', authenticated: false }])
    expect(sent).toEqual([false, false])
    const app = await state()
    expect(app.models.find((item) => item.model === 'new-model')).toMatchObject({
      baseUrl: endpoint,
      hasKey: false,
    })
    expect(JSON.stringify(app)).not.toContain(secret)
    expect(
      await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, history.state])),
    ).not.toContain(secret)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

test('模型保存后仅清除遮挡结果的筛选，取消编辑、符合搜索时保留原条件', async ({ page }) => {
  const { button, dialog, state } = await workspace(page, 'models')
  const filter = page.getByLabel('搜索模型')
  const name = '本地接驳服务'
  const row = page.locator('.mg-row').filter({ hasText: name })
  await filter.fill('不会匹配的筛选条件')
  await button('添加模型').click()
  await dialog.getByRole('button', { name: '取消' }).click()
  await expect(filter).toHaveValue('不会匹配的筛选条件')
  await button('添加模型').click()
  await dialog.getByLabel('服务商预设').selectOption('自定义服务')
  await dialog.getByLabel('服务地址').fill(new URL(page.url()).origin + '/v1')
  await dialog.getByLabel('显示名称').fill(name)
  await dialog.getByLabel('模型 ID').fill('shuttle')
  await button('保存模型').click()
  await expect(dialog).toHaveCount(0)
  await expect(filter).toHaveValue('')
  await expect(row).toBeVisible()
  await filter.fill('接驳')
  await row.getByRole('button', { name: '编辑 ' + name }).click()
  await dialog.getByLabel('显示名称').fill(name + '二号')
  await button('保存模型').click()
  await expect(row).toContainText(name + '二号')
  await expect(filter).toHaveValue('接驳')
  expect((await state()).models.find((m) => m.model === 'shuttle')?.name).toBe(name + '二号')
})
