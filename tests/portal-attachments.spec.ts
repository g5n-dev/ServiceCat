import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test, expect, type Page } from '@playwright/test'

const text = {
  name: '问题说明.txt',
  mimeType: 'text/plain',
  buffer: Buffer.from('反馈 #1234\r\n请查看附件。'),
}
const picture = {
  name: '凭证.png',
  mimeType: 'image/png',
  buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  ),
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const upload = async (page: Page, files: (typeof text)[]) => {
  const choosing = page.waitForEvent('filechooser')
  await button(page, '添加附件').click()
  await (await choosing).setFiles(files)
}
const download = async (page: Page, file: typeof text, role: 'agent' | 'customer') => {
  const link = page.getByRole('link', { name: file.name, exact: true }).last()
  await expect(link).toHaveAttribute(
    'href',
    role === 'customer' ? /^\/api\/client\/sessions\// : /^\/api\/sessions\//,
  )
  const received = page.waitForEvent('download')
  await link.click()
  expect(await readFile(await (await received).path())).toEqual(file.buffer)
}
const failOnce = async (page: Page) =>
  page.route(
    '**/sessions/*/messages',
    (route) => route.fulfill({ status: 503, json: { error: '附件发送暂时失败' } }),
    { times: 1 },
  )

test('访客与接管坐席可双向发送图片和文本，失败后保留草稿，支持预览、移除、受保护下载', async ({
  browser,
  baseURL,
  request,
}) => {
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  const name = '附件坐席' + Date.now(),
    password = randomUUID()
  const response = await request.post('/api/auth/users', { data: { name, password, role: 'agent' } })
  expect(response.ok()).toBeTruthy()
  const agent = await response.json()
  const guest = await context.newPage(),
    desk = await context.newPage()
  let id = ''
  try {
    await guest.setViewportSize({ width: 375, height: 800 })
    await guest.goto('/chat')
    await button(guest, '以访客身份咨询').click()
    await upload(guest, [{ ...text, name: '超限.txt', buffer: Buffer.alloc(2 * 1024 * 1024 + 1) }])
    await expect(guest.getByRole('status')).toContainText('2 MB')
    await expect(guest.getByRole('status')).toHaveAttribute('data-tone', 'warning')
    await upload(guest, [text, picture, { ...text, name: '待移除.txt' }])
    await button(guest, '移除 待移除.txt').click()
    await expect(guest.locator('.af-drafts .af-file')).toHaveCount(2)
    await button(guest, '预览 ' + text.name).click()
    await expect(guest.getByRole('dialog')).toContainText('反馈 #1234')
    await button(guest, '关闭').click()
    await button(guest, '预览 ' + picture.name).click()
    await expect(guest.getByRole('dialog').locator('img')).toHaveJSProperty('naturalWidth', 1)
    await button(guest, '关闭').click()
    await guest.getByLabel('输入消息').fill('请看凭证')
    await failOnce(guest)
    await button(guest, '发送').click()
    await expect(guest.getByRole('status')).toContainText('附件发送暂时失败')
    await expect(guest.getByRole('status')).toHaveAttribute('data-tone', 'error')
    await expect(guest.getByLabel('输入消息')).toHaveValue('请看凭证')
    await expect(guest.locator('.af-drafts .af-file')).toHaveCount(2)
    await button(guest, '发送').click()
    await expect(guest.locator('.portal-turn.user .af-file')).toHaveCount(2)
    await expect(guest.locator('.af-drafts')).toHaveCount(0)
    id = (await (await guest.request.get('/api/client/state')).json()).sessions[0].id
    await desk.goto('/studio')
    await desk.getByLabel('账户名', { exact: true }).fill(name)
    await desk.getByLabel('密码', { exact: true }).fill(password)
    await button(desk, '登录').click()
    await desk.getByLabel('搜索会话').fill(id)
    await desk.locator('.sc-contact').click()
    await expect(button(desk, '添加附件')).toHaveCount(0)
    await button(desk, '预览 ' + text.name).click()
    await expect(desk.getByRole('dialog')).toContainText('反馈 #1234')
    await button(desk, '关闭').click()
    await download(desk, text, 'agent')
    await download(desk, picture, 'agent')
    await button(desk, '人工接管').click()
    await upload(desk, [text, picture])
    await failOnce(desk)
    await button(desk, '发送').click()
    await expect(desk.getByRole('alert')).toContainText('附件发送暂时失败')
    await expect(desk.locator('.af-drafts .af-file')).toHaveCount(2)
    await button(desk, '发送').click()
    await expect(guest.locator('.portal-turn.operator .af-file')).toHaveCount(2)
    await guest.reload()
    await expect(guest.locator('.portal-turn.operator img[alt="凭证.png"]')).toHaveJSProperty(
      'naturalWidth',
      1,
    )
    await download(guest, text, 'customer')
    await download(guest, picture, 'customer')
    for (const page of [desk, guest]) {
      await page.setViewportSize({ width: 375, height: 800 })
      await expect(page.locator('.af-sent a[href^="data:"],.af-sent img[src^="data:"]')).toHaveCount(0)
      expect(
        await page
          .locator('.af-sent,.portal-stream,.sc-history,.sc-ticket,.portal footer,.sc-reply')
          .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth + 1)),
      ).toBeTruthy()
    }
  } finally {
    if (id) await guest.request.post('/api/client/sessions/' + id + '/end', { data: {} })
    await context.close()
    await request.put('/api/auth/users/' + agent.id, { data: { enabled: false } })
  }
})

test('切换语音不会自动提交文字附件，返回文字保留草稿，新咨询不继承附件', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException('模拟无麦克风', 'NotFoundError')
    }
  })
  await page.goto('/chat')
  await button(page, '以访客身份咨询').click()
  await upload(page, [text])
  await page.getByLabel('输入消息').fill('文字草稿')
  await button(page, '语音咨询').click()
  await expect(page.locator('.voice-call .danger')).toContainText('麦克风')
  await expect(button(page, '添加附件')).toHaveCount(0)
  const session = (await (await page.request.get('/api/client/state')).json()).sessions[0]
  try {
    expect(session.messages).toHaveLength(0)
    await button(page, '返回文字').click()
    await expect(page.locator('.af-drafts')).toContainText(text.name)
    await expect(page.getByLabel('输入消息')).toHaveValue('文字草稿')
    await button(page, '新咨询').click()
    await expect(page.locator('.af-drafts')).toHaveCount(0)
    await expect(page.getByLabel('输入消息')).toHaveValue('')
  } finally {
    await page.request.post('/api/client/sessions/' + session.id + '/end', { data: {} })
  }
})
