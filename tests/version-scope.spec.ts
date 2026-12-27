import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import { defaultReleaseConfig } from '../release'

test('版本快照可定位失败案例，返回保留说明，门禁开启时不可缩减检查范围', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const created = await page.request.post(api + '/badcases', {
    data: {
      agentId: 'mia',
      text: '找人工',
      expected: 'order.refund',
      cause: 'intent',
      status: 'open',
      owner: '',
      notes: '',
      outcome: '',
    },
  })
  expect(created.status()).toBe(201)
  const issue = await created.json()
  await page.goto(prefix + '/studio#deployment')
  const note = page.getByLabel('版本说明')
  await note.fill('复核退单')
  const includeCases = page.getByRole('checkbox', { name: /同时检查已标注/ })
  await includeCases.check()
  await page.getByRole('button', { name: '保存快照' }).click()
  await expect(page.getByRole('alert')).toContainText('未保存快照')
  await page.getByRole('button', { name: '查看失败的 Badcase' }).click()
  await expect(page).toHaveURL(new RegExp('#quality/' + issue.id + '[?]tab=cases$'))
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(note).toHaveValue('复核退单')
  await expect(includeCases).toBeChecked()
  await includeCases.uncheck()
  const enabled = await page.request.post(api + '/quality/release/config', {
    data: { ...defaultReleaseConfig, enabled: true },
  })
  expect(enabled.ok()).toBe(true)
  await expect(includeCases).toBeChecked()
  await expect(includeCases).toBeDisabled()
  await page.goto(prefix + '/studio#deployment/does-not-exist')
  await expect(page.getByText(/指定版本不存在/)).toBeVisible()
  await expect(page.getByRole('button', { name: '回滚到此版本' })).toHaveCount(0)
})

test('快照回执期间锁定说明和版本，回滚前显示打断控制并核对确认范围', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const versions = api + '/versions'
  const { interruption } = await (await page.request.get(api + '/state')).json()
  const first = await (await page.request.post(versions, { data: { note: '原始打断设置' } })).json()
  const changed = await page.request.post(api + '/interruption', {
    data: { ...interruption, adaptive: !interruption.adaptive },
  })
  expect(changed.ok()).toBe(true)
  await page.goto(prefix + '/studio#deployment/' + first.id)
  const diff = page.locator('.st-aside .st-line').filter({ hasText: '打断控制' })
  await expect(diff).toContainText('将更新')
  const note = page.getByLabel('版本说明')
  const original = page.locator('button.st-ver').filter({ hasText: '原始打断设置' })
  const rollback = page.getByRole('button', { name: '回滚到此版本' })
  async function delayed(path: string, button: string) {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    await page.route(
      '**' + path,
      async (route) => {
        const response = await route.fetch()
        await gate
        await route.fulfill({ response })
      },
      { times: 1 },
    )
    const pending = page.waitForRequest((r) => r.url().endsWith(path) && r.method() === 'POST')
    try {
      await page.getByRole('button', { name: button, exact: true }).click()
      const request = await pending
      await expect(note).toBeDisabled()
      await expect(original).toBeDisabled()
      await expect(rollback).toBeDisabled()
      return request.postDataJSON()
    } finally {
      release()
    }
  }
  await note.fill('新打断设置')
  await delayed(versions, '保存快照')
  await expect(note).toBeEnabled()
  await expect(note).toBeEmpty()
  await expect(diff).toContainText('无变更')
  await original.click()
  await expect(diff).toContainText('将更新')
  let confirmation = ''
  page.once('dialog', async (dialog) => {
    confirmation = dialog.message()
    await dialog.accept()
  })
  const data = await delayed(versions + '/' + first.id + '/rollback', '回滚到此版本')
  expect(confirmation).toContain('打断控制')
  expect(data.expectedScope).toBe('workspace')
  await expect(note).toBeEnabled()
  await expect(original).toHaveAttribute('aria-pressed', 'true')
  await expect(diff).toContainText('无变更')
  expect((await (await page.request.get(api + '/state')).json()).interruption).toEqual(interruption)
})

test('全量回滚前展示独立打断验证，保护开启时屏蔽不安全的历史快照', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const { interruption } = await (await page.request.get(api + '/state')).json()
  const post = async (path: string, data: object) => {
    const res = await page.request.post(api + path, { data })
    expect(res.ok()).toBe(true)
    return res.json()
  }
  await post('/interruption', { ...interruption, attackMs: 100 })
  const risky = await post('/versions', { note: '历史门限' })
  await post('/interruption', interruption)
  await page.goto(prefix + '/studio#deployment/' + risky.id)
  const detail = page.locator('.st-aside')
  const restore = detail.getByRole('button', { name: '回滚到此版本' })
  await expect(detail).toContainText('8 / 8 → 7 / 8')
  await expect(detail).toContainText('短句停止')
  await expect(restore).toBeEnabled()
  await post('/quality/release/config', { ...defaultReleaseConfig, protectInterruptions: true })
  await expect(detail).toContainText('打断保护已阻止回滚')
  await expect(restore).toBeDisabled()
})

test('确认保存时的正式用例版本必须一致，冲突保留说明，复核新用例后可重试', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async () => (await page.request.get(api + '/state')).json()
  const before = await state()
  const note = page.getByLabel('版本说明')
  const save = page.getByRole('button', { name: '保存快照' })
  await page.goto(prefix + '/studio#deployment')
  await note.fill('复核用例列表')
  await page.route(
    '**/api/versions',
    async (route) => {
      expect(route.request().postDataJSON().evaluationVersion).toBe(before.evaluationVersion)
      const changed = await page.request.post(api + '/evaluations', {
        data: {
          id: 'new-case',
          agentId: 'mia',
          text: '查订单 SC20260519',
          expected: 'order.query',
          previous: null,
        },
      })
      expect(changed.ok()).toBe(true)
      await route.continue()
    },
    { times: 1 },
  )
  await save.click()
  await expect(page.getByRole('alert')).toContainText('测试用例已变化')
  await expect(note).toHaveValue('复核用例列表')
  const updated = await state()
  expect(updated.versions).toEqual(before.versions)
  expect(updated.evaluationVersion).not.toEqual(before.evaluationVersion)
  await page.unroute('**/api/versions')
  const posted = page.waitForResponse(
    (r) => r.url().endsWith('/api/versions') && r.request().method() === 'POST',
  )
  await save.click()
  const result = await posted
  expect(result.request().postDataJSON().evaluationVersion).toBe(updated.evaluationVersion)
  expect(result.ok()).toBe(true)
  await expect(note).toBeEmpty()
  const after = await state()
  expect(after.versions).toHaveLength(before.versions.length + 1)
  expect(after.evaluations.at(-1)).toMatchObject({ id: 'new-case', passed: true })
})
