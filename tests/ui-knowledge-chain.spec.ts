import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { expect, test, type Page } from '@playwright/test'

function button(page: Page, name: string) {
  return page.getByRole('button', { name, exact: true })
}

async function removeDocument(page: Page, title: string) {
  const row = page.locator('button.kb-grid').filter({ hasText: title })
  await row.click()
  await button(page, '删除知识').click()
  const removed = page.waitForResponse(
    (r) => r.request().method() === 'DELETE' && r.url().includes('/documents/'),
  )
  await button(page, '确认').click()
  expect((await removed).ok()).toBeTruthy()
  await expect(row).toHaveCount(0)
  await page.reload()
  await page.getByLabel('搜索知识').fill(title)
  await expect(page.getByText('没有匹配的知识', { exact: true })).toBeVisible()
}

test('企业接入从页面拉取知识，刷新后核对草稿、删除，并验证凭证轮换和撤销', async ({ page }) => {
  const id = randomUUID()
  const title = '杭州接驳' + id.slice(0, 6)
  const content = '末班车在晚上九点从北门出发。'
  const token = randomUUID()
  const source = createServer((req, res) => {
    if (req.url !== '/kb' || req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401).end()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ documents: [{ id, title, keywords: [title], content }] }))
  }).listen(0, '127.0.0.1')
  await once(source, 'listening')
  try {
    const address = source.address()
    if (!address || typeof address === 'string') throw Error('测试知识源未启动')
    await page.goto('/studio#knowledge?tab=integration')
    await button(page, '生成凭证').click()
    const secret = page.locator('.kb-secret code')
    await expect(secret).toHaveText(/^[\w-]{43}$/)
    const previous = await secret.innerText()
    await button(page, '轮换凭证').click()
    await button(page, '确认操作').click()
    await expect(secret).not.toHaveText(previous)
    await expect(secret).toHaveText(/^[\w-]{43}$/)
    await page.reload()
    await expect(button(page, '轮换凭证')).toBeVisible()
    await expect(secret).toHaveCount(0)
    await page.locator('.kb-connect').getByRole('button', { name: '撤销', exact: true }).click()
    await button(page, '确认操作').click()
    await expect(button(page, '生成凭证')).toBeVisible()
    await page.reload()
    await expect(button(page, '生成凭证')).toBeVisible()

    await page.getByLabel('接口地址').fill('http://127.0.0.1:' + address.port + '/kb')
    await page.getByLabel('Bearer 凭证').fill(token)
    await button(page, '拉取草稿').click()
    await expect(page.locator('.kb-notice')).toContainText('已同步 1 篇草稿')
    await expect(page.getByLabel('Bearer 凭证')).toHaveValue('')
    await page.locator('.kb-tabs').getByText('租户知识').click()
    await page.reload()
    const draft = page.locator('button.kb-grid').filter({ hasText: title })
    await expect(draft).toContainText('草稿')
    await draft.click()
    await expect(page.getByLabel('知识正文')).toHaveValue(content)
    await page.reload()
    await removeDocument(page, title)
  } finally {
    source.closeAllConnections()
    await new Promise<void>((done) => source.close(() => done()))
  }
})

test('平台草稿经批量审核发布，检索命中，撤回后消失并永久删除测试草稿', async ({ page }) => {
  const title = '云桥假期' + randomUUID().slice(0, 7)
  const answer = '假期期间上午八点开放服务。'
  const platform = () => page.locator('.kb-tabs').getByText('平台知识').click()
  await page.goto('/studio#knowledge')
  await platform()
  await button(page, '新建知识').click()
  await page.getByLabel('知识标题').fill(title)
  await page.getByLabel('关键词').fill(title)
  await page.getByLabel('知识正文').fill(answer)
  await button(page, '保存草稿').click()
  const row = page.locator('button.kb-grid').filter({ hasText: title })
  await expect(row).toContainText('草稿')
  await page.getByLabel('搜索知识').fill(title)
  await button(page, '审核草稿（1）').click()
  await page.getByLabel('选择' + title).check()
  await button(page, '发布到所有租户').click()
  await expect(row).toContainText('已发布')
  await page.reload()
  await expect(row).toContainText('已发布')
  async function search() {
    await page.locator('.kb-tabs').getByText('检索测试').click()
    await page.getByLabel('模拟问题').fill(title)
    const result = page.waitForResponse((r) => r.url().endsWith('/knowledge/search'))
    await button(page, '检索').click()
    expect((await result).ok()).toBeTruthy()
  }
  await search()
  await expect(page.locator('.kb-hit').first()).toContainText(answer)
  await platform()
  await row.click()
  await button(page, '撤回发布').click()
  await button(page, '确认').click()
  await expect(row).toContainText('草稿')
  await page.reload()
  await search()
  await expect(page.locator('.kb-test')).toContainText('没有命中已发布的知识')
  await platform()
  await removeDocument(page, title)
})
