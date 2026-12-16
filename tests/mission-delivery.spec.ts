import { randomUUID } from 'node:crypto'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { DeliveryDraft, DeliveryState } from '../missionDelivery'
import { newWorkspace } from './commitFixture'

const route = '/api/challenges/delivery'
const tab = '/studio#quality?tab=challenges'
const webhookId = '11111111-2222-4333-8444-555555555555'
const secret = randomUUID().replaceAll('-', '')
const draft = {
  name: '盲评待办通知',
  provider: 'feishu',
  webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/' + webhookId,
  secret,
  origin: 'https://studio.example.com',
  enabled: false,
  events: ['reminder'],
  reminderMinutes: 90,
  reviewerIds: [],
  note: '请在本周内完成盲评',
} satisfies DeliveryDraft

const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
function redacted(value: unknown) {
  const text = JSON.stringify(value)
  for (const token of [webhookId, secret]) expect(text).not.toContain(token)
}

async function read(page: Page, path: string): Promise<DeliveryState> {
  const response = await page.request.get(path)
  expect(response.ok()).toBe(true)
  const state: DeliveryState = await response.json()
  redacted(state)
  return state
}

// No live provider requests. Only the tenant's read, disabled save and delete
// calls reach ServiceCat. The explicit test delivery always ends in this page.
async function isolate(page: Page, baseURL: string, path: string) {
  const attempts: unknown[] = []
  let receipt: DeliveryState | undefined
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== new URL(baseURL).origin) return route.abort()
    if (!url.pathname.toLowerCase().includes('/api/challenges/delivery')) return route.continue()
    if (url.pathname === path && req.method() === 'GET') return route.continue()
    if (req.method() !== 'POST') return route.abort()
    const body = req.postDataJSON()
    if (url.pathname === path + '/test') {
      attempts.push(body)
      if (!receipt) return route.abort()
      return route.fulfill({ json: receipt })
    }
    if (
      (url.pathname === path + '/save' && body?.rule?.enabled === false) ||
      url.pathname === path + '/delete'
    )
      return route.continue()
    return route.abort()
  })
  return {
    attempts,
    respond: (state: DeliveryState) => {
      receipt = state
    },
  }
}

test('管理员保存未启用的飞书规则，预览、签名保密、明确确认后试发并二次确认删除', async ({
  page,
  baseURL,
}) => {
  const { prefix } = await newWorkspace(page)
  const path = prefix + route
  const testDelivery = await isolate(page, baseURL!, path)
  await page.goto(prefix + tab)
  const open = button(page, '卡片通知')
  const modal = page.getByRole('dialog', { name: '卡片通知', exact: true })
  const field = (name: string) => modal.getByLabel(name, { exact: true })
  await open.click()
  await button(modal, '新增规则').click()
  const enabled = field('启用规则')
  await expect(enabled).not.toBeChecked()
  const provider = modal.getByRole('combobox', { name: '通知渠道', exact: true })
  await provider.selectOption('wecom')
  await expect(field('签名密钥')).toHaveCount(0)
  await provider.selectOption('feishu')
  await expect(field('签名密钥')).toBeVisible()
  await field('规则名称').fill(draft.name)
  await field('工作台地址').fill(draft.origin)
  await field('机器人 Webhook').fill(draft.webhook)
  await field('签名密钥').fill(secret)
  await modal.getByRole('textbox', { name: '卡片说明', exact: true }).fill(draft.note)
  const reminder = field('待办提醒')
  await reminder.uncheck()
  await reminder.check()
  await field('提醒间隔（分钟）').fill(String(draft.reminderMinutes))
  const preview = modal.locator('.md-preview')
  await expect(preview).toContainText(draft.note)
  redacted(await preview.innerText())
  await expect(enabled).not.toBeChecked()
  const saved = page.waitForResponse(
    (r) => r.url().endsWith(path + '/save') && r.request().method() === 'POST',
  )
  await button(modal, '保存规则').click()
  const response = await saved
  expect(response.ok()).toBe(true)
  const state: DeliveryState = await response.json()
  redacted(state)
  expect(state.rules).toHaveLength(1)
  const [rule] = state.rules
  expect(rule).toMatchObject({
    name: draft.name,
    provider: 'feishu',
    origin: draft.origin,
    enabled: false,
    signed: true,
    note: draft.note,
    reminderMinutes: 90,
  })
  expect(rule.events).toContain('reminder')
  expect(rule).not.toHaveProperty('webhook')
  expect(rule).not.toHaveProperty('secret')
  expect(testDelivery.attempts).toEqual([])
  const card = modal.locator('.md-rule').filter({ hasText: draft.name })
  await expect(card).toBeVisible()
  await page.reload()
  await open.click()
  await expect(card).toBeVisible()
  expect(await read(page, path)).toEqual(state)
  await button(card, '编辑').click()
  await expect(field('机器人 Webhook')).toHaveValue('')
  await expect(field('签名密钥')).toHaveValue('')
  await expect(field('提醒间隔（分钟）')).toHaveValue('90')
  await expect(reminder).toBeChecked()
  await expect(enabled).not.toBeChecked()
  redacted(
    await page.evaluate(() => [
      document.documentElement.outerHTML,
      JSON.stringify(localStorage),
      JSON.stringify(sessionStorage),
    ]),
  )

  await button(modal, '取消').click()
  await button(card, '测试发送').click()
  const confirm = button(page, '确认发送')
  await expect(confirm).toBeVisible()
  expect(testDelivery.attempts).toEqual([])
  testDelivery.respond({
    ...state,
    logs: [
      {
        id: randomUUID(),
        ruleId: rule.id,
        missionId: '',
        event: 'test',
        status: 'sent',
        attempts: 1,
        dueAt: Date.now(),
      },
    ],
  })
  const testResponse = page.waitForResponse((r) => r.url().endsWith(path + '/test'))
  await confirm.click()
  expect((await testResponse).ok()).toBe(true)
  expect(testDelivery.attempts).toEqual([{ id: rule.id, version: state.version }])
  await expect(confirm).toHaveCount(0)
  await expect(modal.getByRole('button', { name: /发送记录/ })).toHaveAttribute('aria-pressed', 'true')
  await modal.getByRole('button', { name: /分发规则/ }).click()
  expect(await read(page, path)).toEqual(state)
  await button(card, '删除').click()
  const remove = button(page, '确认删除')
  await expect(remove).toBeVisible()
  expect((await read(page, path)).rules).toHaveLength(1)
  await remove.click()
  await expect(button(modal, '新增规则')).toBeVisible()
  await expect(card).toHaveCount(0)
  expect((await read(page, path)).rules).toHaveLength(0)
  expect(testDelivery.attempts).toHaveLength(1)
})

test('手机英文端管理员可编辑，运营仅可改普通配置，坐席无配置入口和读取权限', async ({
  page,
  browser,
  baseURL,
}) => {
  const { prefix } = await newWorkspace(page)
  const path = prefix + route
  const initial = await read(page, path)
  const saved = await page.request.post(path + '/save', { data: { version: initial.version, rule: draft } })
  expect(saved.ok()).toBe(true)
  const state = await read(page, path)
  const [rule] = state.rules
  expect(rule.enabled).toBe(false)
  const isolated = await isolate(page, baseURL!, path)
  await page.goto(prefix + tab)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English' }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await button(page, 'Card notifications').click()
  const modal = page.getByRole('dialog', { name: 'Card notifications' })
  const card = modal.locator('.md-rule').filter({ hasText: draft.name })
  await expect(card).toBeVisible()
  const fits = async () =>
    expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await fits()
  await button(card, 'Edit').click()
  await expect(modal.locator('.md-preview')).toContainText(draft.note)
  await fits()
  expect(isolated.attempts).toEqual([])

  let expected = state
  for (const role of ['operator', 'agent']) {
    const auth = { name: role, password: randomUUID() }
    const user = await page.request.post(prefix + '/api/auth/users', { data: { ...auth, role } })
    expect(user.status()).toBe(201)
    const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
    try {
      const staff = await context.newPage()
      const guarded = await isolate(staff, baseURL!, path)
      const login = await staff.request.post(prefix + '/api/auth/login', { data: auth })
      expect(login.ok()).toBe(true)
      await staff.goto(prefix + tab)
      await expect(staff.getByRole('heading', { name: '评测挑战', exact: true })).toBeVisible()
      const notifications = button(staff, '卡片通知')
      if (role === 'agent') {
        await expect(notifications).toHaveCount(0)
        expect((await staff.request.get(path)).status()).toBe(403)
      } else {
        await notifications.click()
        const sheet = staff.getByRole('dialog', { name: '卡片通知' })
        await expect(sheet.locator('.md-rule')).toContainText(draft.name)
        await expect(sheet.getByRole('button', { name: /新增规则|删除|测试发送/ })).toHaveCount(0)
        redacted(await sheet.innerText())
        expect((await read(staff, path)).rules).toHaveLength(1)
        await button(sheet, '编辑').click()
        const field = (name: string) => sheet.getByLabel(name, { exact: true })
        await expect(field('机器人 Webhook')).toHaveCount(0)
        await expect(field('签名密钥')).toHaveCount(0)
        await expect(field('工作台地址')).toHaveValue(draft.origin)
        await expect(field('工作台地址')).not.toBeEditable()
        await expect(sheet.getByRole('combobox', { name: '通知渠道', exact: true })).toBeDisabled()
        await expect(field('启用规则')).not.toBeChecked()
        await field('评测完成').check()
        await field('提醒间隔（分钟）').fill('120')
        await sheet.getByRole('textbox', { name: '卡片说明', exact: true }).fill('复核后再提交')
        const save = staff.waitForResponse((r) => r.url().endsWith(path + '/save'))
        await button(sheet, '保存规则').click()
        const response = await save
        expect(response.ok()).toBe(true)
        const request = response.request().postDataJSON()
        expect(request.rule).not.toHaveProperty('webhook')
        expect(request.rule).not.toHaveProperty('secret')
        expected = await read(staff, path)
        expect(expected.version).toBeGreaterThan(state.version)
        expect(expected.rules[0]).toMatchObject({
          ...rule,
          reminderMinutes: 120,
          note: '复核后再提交',
          events: expect.arrayContaining(['reminder', 'completed']),
        })
        await expect(sheet.locator('.md-rule')).toContainText('120 min')
      }
      expect(guarded.attempts).toEqual([])
      const { signed: _, ...current } = expected.rules[0]
      for (const [action, data] of [
        ['save', { rule: draft }],
        ['save', { rule: { ...current, origin: 'https://other.example.com' } }],
        ['save', { rule: { ...current, secret: 'unauthorized' } }],

        ['delete', { id: rule.id }],
      ] as const) {
        const rejected = await staff.request.post(path + '/' + action, {
          data: { version: expected.version, ...data },
        })
        expect(rejected.status()).toBe(403)
      }
    } finally {
      await context.close()
    }
  }
  expect(await read(page, path)).toEqual(expected)
})
