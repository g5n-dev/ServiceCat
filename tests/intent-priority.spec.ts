import { randomUUID } from 'node:crypto'
import { test, expect, type APIRequestContext, type Page } from '@playwright/test'
import type { IntentRule, State } from '../shared'

async function addRules(request: APIRequestContext) {
  const tag = randomUUID().slice(0, 8)
  const rules: IntentRule[] = ['青棠', '夏夜峰岚', '松原云杉林'].map((word, i) => ({
    id: randomUUID(),
    type: 'sequence.' + tag + '.' + i,
    name: word + '-' + tag,
    enabled: true,
    priority: 20 + i * 10,
    keywords: [word + tag],
    risk: 'low',
    capabilityId: 'knowledge.query',
  }))
  for (const rule of rules) expect((await request.post('/api/rules', { data: rule })).ok()).toBeTruthy()
  async function read() {
    const state = (await (await request.get('/api/state')).json()) as State
    return rules.map((rule) => state.rules.find((r) => r.id === rule.id)!)
  }
  async function remove() {
    for (const rule of [...rules].reverse()) await request.delete('/api/rules/' + rule.id)
  }
  return { rules, tag, read, remove }
}
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const item = (page: Page, rule: IntentRule) =>
  page.locator('.st-rule').filter({ has: page.getByText(rule.name, { exact: true }) })
const group = (page: Page, rule: IntentRule) => page.getByRole('group', { name: rule.name, exact: true })

test('编辑父意图并批量设置三级优先级，预览不改线上配置，保存后刷新可复核', async ({ page, request }) => {
  const {
    rules: [a, b, c],
    tag,
    read,
    remove,
  } = await addRules(request)
  const dialog = page.getByRole('dialog')
  try {
    await page.goto('/studio#intents')
    await item(page, b).click()
    const select = dialog.getByRole('combobox', { name: '父意图', exact: true })
    await expect(select.locator('option[value="' + b.id + '"]')).toHaveCount(0)
    await select.selectOption(a.id)
    await button(page, '保存意图').click()
    await expect(item(page, b)).toContainText('父意图 · ' + a.name)
    await button(page, '优先级管理').click()
    await dialog.getByPlaceholder('搜索意图或关键词').fill(tag)
    const root = group(page, a).getByRole('spinbutton')
    const save = button(page, '保存全部')
    await root.fill('1001')
    await expect(dialog.getByRole('alert')).toContainText('请输入 0 至 1000 的整数')
    await expect(save).toBeDisabled()
    await dialog.getByPlaceholder('搜索意图或关键词').fill(b.name)
    await expect(root).toHaveCount(0)
    await button(page, '定位输入框').click()
    await expect(root).toBeFocused()
    await root.fill('')
    await expect(save).toBeDisabled()
    await root.fill('0')
    await group(page, c).getByRole('spinbutton').fill('1000')
    await group(page, c).getByRole('combobox').selectOption(b.id)
    for (const invalid of [a, b, c])
      await expect(group(page, a).locator('option[value="' + invalid.id + '"]')).toHaveCount(0)
    const preview = async (text: string) => {
      await dialog.getByLabel('测试语句').fill(text)
      await button(page, '预览排序').click()
    }
    await preview([c, b, a].map((r) => r.keywords[0]).join('，'))
    const results = dialog.locator('.ip-results li')
    await expect(results.locator('strong')).toHaveText([a.name, b.name, c.name])
    await expect(results.locator('.ip-rank')).toHaveText(['1', '2', '3'])
    await expect(results.nth(2)).toContainText('父意图 · ' + b.name)
    await preview(c.keywords[0])
    await expect(results).toHaveCount(1)
    await expect(results).toContainText('本轮独立办理')
    const online = await read()
    expect(online[0].priority).toBe(a.priority)
    expect(online[2].parentId).toBeUndefined()
    await save.click()
    await expect(dialog).toHaveCount(0)
    expect(await read()).toEqual([
      { ...a, priority: 0 },
      { ...b, parentId: a.id },
      { ...c, parentId: b.id, priority: 1000 },
    ])
    await page.reload()
    await expect(item(page, c)).toContainText('父意图 · ' + b.name)
    await item(page, a).click()
    await expect(select.locator('option[value="' + c.id + '"]')).toHaveCount(0)
    await dialog.getByRole('button', { name: '取消' }).click()
    await item(page, c).click()
    await select.selectOption('')
    await button(page, '保存意图').click()
    await expect(item(page, c)).not.toContainText('父意图')
    expect((await read())[2].parentId).toBeUndefined()
  } finally {
    await remove()
  }
})

test('运营手机英文端同级预览按优先级和命中长度排序，可整体提交且不溢出', async ({
  browser,
  baseURL,
  request,
}) => {
  const {
    rules: [a, b, c],
    tag,
    remove,
    read,
  } = await addRules(request)
  const name = '优先级运营' + tag,
    password = randomUUID()
  const res = await request.post('/api/auth/users', { data: { name, password, role: 'operator' } })
  expect(res.ok()).toBeTruthy()
  const account = await res.json()
  const context = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
    viewport: { width: 375, height: 780 },
  })
  const page = await context.newPage()
  const dialog = page.getByRole('dialog')
  try {
    await page.goto('/studio#intents')
    await page.getByLabel('账户名', { exact: true }).fill(name)
    await page.getByLabel('密码', { exact: true }).fill(password)
    await button(page, '登录').click()
    await expect(button(page, '优先级管理')).toBeVisible()
    await button(page, '外观与语言').click()
    await page.getByText('English', { exact: true }).click()
    await page.keyboard.press('Escape')
    await button(page, 'Priority manager').click()
    await expect(dialog).toContainText('Parent intent')
    await dialog.locator('.st-search input').fill(tag)
    await group(page, a).getByRole('spinbutton').fill('900')
    await group(page, b).getByRole('spinbutton').fill('900')
    await dialog.getByLabel('Test message').fill([a, c, b].map((r) => r.keywords[0]).join('，'))
    await button(page, 'Preview order').click()
    await expect(dialog.locator('.ip-results strong')).toHaveText([b.name, a.name, c.name])
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await button(page, 'Save all').click()
    await expect(dialog).toHaveCount(0)
    expect((await read()).map((r) => r.priority)).toEqual([900, 900, c.priority])
  } finally {
    await context.close()
    await request.put('/api/auth/users/' + account.id, { data: { enabled: false } })
    await remove()
  }
})

test('异地更新时保留未保存的优先级，须确认放弃后才能重新载入', async ({ page, request }) => {
  const {
    rules: [a, b],
    read,
    remove,
  } = await addRules(request)
  try {
    await page.goto('/studio#intents')
    await button(page, '优先级管理').click()
    const input = group(page, a).getByRole('spinbutton')
    await input.fill('180')
    expect((await request.post('/api/rules', { data: { ...b, priority: 501 } })).ok()).toBeTruthy()
    await expect(page.getByRole('dialog').getByRole('alert')).toContainText('规则已在其他位置修改')
    await expect(input).toHaveValue('180')
    await expect(button(page, '保存全部')).toBeDisabled()
    await button(page, '重新载入').click()
    await button(page, '继续编辑').click()
    await expect(input).toHaveValue('180')
    await button(page, '重新载入').click()
    await button(page, '放弃修改').click()
    await expect(input).toHaveValue(String(a.priority))
    await expect(group(page, b).getByRole('spinbutton')).toHaveValue('501')
    expect((await read())[1].priority).toBe(501)
  } finally {
    await remove()
  }
})
