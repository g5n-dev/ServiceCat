import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'

test('同一 POST 草稿从真实切到沙盒再返回，模拟缺项、错误和成功均不外发，真实执行重新确认', async ({
  page,
}) => {
  const password = randomUUID(),
    token = randomUUID()
  const slug = 'mock-' + password.slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api'
  const hits: { path?: string; authorized: boolean }[] = []
  const peer = createServer((req, res) => {
    hits.push({ path: req.url, authorized: req.headers.authorization === 'Bearer ' + token })
    res
      .writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ receipt: 'local-accepted' }))
  }).listen(0, '127.0.0.1')
  await once(peer, 'listening')
  const target = 'http://127.0.0.1:' + (peer.address() as AddressInfo).port + '/orders'
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const state = async () => (await page.request.get(api + '/state')).json()
  try {
    expect(
      (await page.request.post('/api/tenants', { data: { slug, name: '沙盒试调', password } })).status(),
    ).toBe(201)
    expect(
      (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
    ).toBeTruthy()
    const before = await state()
    await page.goto(root + '/studio#capabilities')
    await button('HTTP 接入').click()
    await page.getByLabel('方法').selectOption('POST')
    await page.getByLabel('请求地址').fill(target)
    await page.getByLabel('Bearer 令牌').fill(token)
    await button('测试能力').click()
    const dialog = page.getByRole('dialog', { name: '能力试调' })
    const consent = dialog.getByLabel('确认执行真实调用')
    const useSandbox = dialog.getByLabel('使用沙盒')
    await consent.check()
    await useSandbox.check()
    await expect(consent).toHaveCount(0)
    const submit = button('运行沙盒试调')
    const run = async (status = 400) => {
      const result = page.waitForResponse((r) => r.url().endsWith(api + '/capabilities/test'))
      await submit.click()
      const response = await result
      expect(response.status()).toBe(status)
      expect(response.request().postData()).not.toContain(token)
      expect(response.request().postDataJSON().confirm).toBe(false)
      expect(hits).toHaveLength(0)
      return response.json()
    }
    const behavior = dialog.getByLabel('模拟行为')
    const error = dialog.getByRole('alert')
    await run()
    await expect(error).toContainText('沙盒未配置模拟数据')
    await behavior.selectOption('failure')
    await dialog.getByLabel('模拟错误信息').fill('订单锁定')
    await run()
    await expect(error).toContainText('订单锁定')
    await behavior.selectOption('timeout')
    await run()
    await expect(error).toContainText('沙盒模拟超时')
    await behavior.selectOption('success')
    const result = dialog.getByLabel('模拟返回 JSON')
    await result.fill('{')
    await submit.click()
    await expect(error).toContainText('合法 JSON')
    await result.fill('{"success":false}')
    await run()
    await expect(error).toContainText('接口返回业务失败')
    await result.fill('{"receipt":"mock-accepted"}')
    expect(await run(200)).toMatchObject({ sandbox: true, result: { receipt: 'mock-accepted' } })
    const panel = dialog.getByRole('status')
    await expect(panel).toContainText('沙盒模拟成功')
    await expect(panel).toContainText('mock-accepted')
    await useSandbox.uncheck()
    await expect(panel).toHaveCount(0)
    await expect(consent).not.toBeChecked()
    await expect(button('发送测试请求')).toBeDisabled()
    await consent.check()
    await button('发送测试请求').click()
    await expect(panel).toContainText('local-accepted')
    await expect(consent).not.toBeChecked()
    expect(hits).toEqual([{ path: '/orders', authorized: true }])
    await button('返回配置').click()
    expect(await state()).toEqual(before)
  } finally {
    peer.closeAllConnections()
    peer.close()
    await once(peer, 'close')
  }
})
