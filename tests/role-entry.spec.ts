import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'

const access = /\/assets\/Access-[^/]+\.js$/
const customer = /\/assets\/Customer-[^/]+\.js$/

test('已登录工作台不加载客户及登录入口，访客模块下载失败可手动刷新恢复会话', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const entries: string[] = []
  page.on('request', (req) => {
    if (access.test(req.url())) entries.push('access')
    if (customer.test(req.url())) entries.push('customer')
  })
  await page.goto(prefix + '/studio#overview')
  await expect(page.getByRole('button', { name: '自定义指标' })).toBeEnabled()
  expect(entries).toEqual([])

  await page.goto(prefix + '/chat')
  const guest = page.getByRole('button', { name: '以访客身份咨询' })
  await expect(guest).toBeVisible()
  expect(entries).toEqual(['access'])
  // Chrome can retry a failed modulepreload when import() starts.
  await page.route(customer, (route) => route.abort())
  await guest.click()
  const reload = page.getByRole('alert').getByRole('button', { name: '刷新页面' })
  await expect(reload).toBeVisible()
  await page.unroute(customer)
  entries.length = 0
  await reload.click()
  await page.getByLabel('输入消息').fill('请查一下订单 SC20260519 的物流')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect(page.locator('.portal .result-card')).toBeVisible()
  await expect(guest).toHaveCount(0)
  expect(entries).toEqual(['customer'])
})
