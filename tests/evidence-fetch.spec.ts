import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('管理员手动采集授权 GET 生成评测方案，拒绝覆盖草稿，确认才入库，运营不展示采集入口', async ({
  page,
}) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const secret = randomUUID()
  const received: { method?: string; url?: string; authenticated: boolean }[] = []
  const catalog = createServer((req, res) => {
    received.push({
      method: req.method,
      url: req.url,
      authenticated: req.headers.authorization === 'Bearer ' + secret,
    })
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        rows: [
          {
            sampleId: 'read-1',
            transcript: '订单',
            reference: '订单',
            authorization: 'hidden-value',
            asrLatencyMs: 117,
          },
        ],
      }),
    )
  }).listen(0, '127.0.0.1')
  await once(catalog, 'listening')
  try {
    const logs = {
      id: 'logs.read',
      name: '平台日志',
      description: '日志导出',
      kind: 'http',
      url: 'http://127.0.0.1:' + (catalog.address() as AddressInfo).port + '/logs?batch={{batch}}',
      method: 'GET',
      enabled: true,
      risk: 'low',
      timeoutMs: 5000,
      secret,
    }
    for (const data of [logs, { ...logs, id: 'logs.store', method: 'POST', name: '写入日志' }])
      expect((await page.request.post(api + '/capabilities', { data })).ok()).toBe(true)
    const state = async () => (await (await page.request.get(api + '/evidence')).json()).runs
    const open = async () => {
      await page.goto(prefix + '/studio#evaluations?tab=evidence')
      await page.locator('.page-head').getByRole('button', { name: '导入数据', exact: true }).click()
    }
    const modal = page.getByRole('dialog', { name: '导入数据' })
    const fetch = modal.locator('.ei-fetch')
    await open()
    await modal.getByLabel('评测批次').fill('service-qa')
    const paste = modal.getByLabel('粘贴数据')
    await paste.fill('操作中原文')
    await fetch.locator('summary').click()
    const select = fetch.getByLabel('只读接口')
    await expect(select).not.toContainText('写入日志')
    await select.selectOption('logs.read')
    const field = fetch.getByLabel('接口参数 · batch')
    await field.fill('A')
    const get = fetch.getByRole('button', { name: '读取并扫描' })
    await expect(get).toBeDisabled()
    await expect(paste).toHaveValue('操作中原文')
    await paste.fill('')
    await field.fill('https://example.invalid')
    await expect(get).toBeDisabled()
    await field.fill('A')
    await expect(get).toBeEnabled()
    expect(received).toHaveLength(0)
    const response = page.waitForResponse((r) => r.url().endsWith('/api/evidence/fetch'))
    await get.click()
    const result = await response
    expect(result.ok()).toBeTruthy()
    expect(result.request().postDataJSON()).toEqual({ capabilityId: 'logs.read', params: { batch: 'A' } })
    expect(await result.text()).not.toContain(secret)
    await modal.locator('.ei-plan summary').click()
    await expect(modal.locator('.ei-plan')).toContainText('ASR 耗时')
    await expect(paste).not.toHaveValue(/hidden-value/)
    await expect(get).toBeDisabled()
    expect(received).toEqual([{ method: 'GET', url: '/logs?batch=A', authenticated: true }])
    expect(await state()).toEqual([])
    await modal.getByRole('button', { name: '确认导入' }).click()
    await expect(modal).toHaveCount(0)
    await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue('service-qa')
    await expect(page.locator('.ev-table')).toContainText('ASR 耗时')
    expect(await state()).toHaveLength(1)
    expect(received).toHaveLength(1)

    const user = { name: '日志运营', password: randomUUID() }
    expect((await page.request.post(api + '/auth/users', { data: { ...user, role: 'operator' } })).ok()).toBe(
      true,
    )
    await page.goto('about:blank')
    expect((await page.request.post(api + '/auth/login', { data: user })).ok()).toBe(true)
    await open()
    await expect(modal).toBeVisible()
    await expect(fetch).toHaveCount(0)
  } finally {
    catalog.closeAllConnections()
    catalog.close()
  }
})
