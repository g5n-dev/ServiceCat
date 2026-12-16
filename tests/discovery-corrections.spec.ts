import { test, expect, type Page } from '@playwright/test'
import { join } from 'node:path'
import type { BadCase } from '../badcases'
import type { DiscoveryState } from '../intentDiscovery'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const double = '查订单 SC20260518，再查物流 SC20260519'
const triple = double + '，另外营业时间'
const pair = ['logistics.query', 'order.query']
const three = ['logistics.query', 'knowledge.query', 'order.query']
const sequence = (items: string[]) => items.join(' → ')
async function shot(page: Page, name: string) {
  const dir = process.env.SERVICECAT_DISCOVERY_SHOTS
  if (dir) await page.screenshot({ path: join(dir, 'discovery-' + name + '.png'), animations: 'disabled' })
}

async function prepare(page: Page, text: string, expected: string[]) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const url = prefix + '/studio#insights?tab=discovery'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const cases: BadCase[] = []
  for (let i = 0; i < 3; i++) {
    const response = await page.request.post(api + '/sessions', { data: { agentId: 'mia', channel: 'chat' } })
    expect(response.status()).toBe(201)
    const { id } = await response.json()
    const sent = await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })
    expect(sent.ok()).toBeTruthy()
    const session = (await state()).sessions.find((s) => s.id === id)!
    const messageId = session.messages.find((m) => m.role === 'user')!.id
    const created = await page.request.post(api + '/badcases', {
      data: {
        sessionId: id,
        messageId,
        cause: 'intent',
        status: 'open',
        expected: sequence(expected),
        owner: '',
        notes: '',
        outcome: '',
      },
    })
    expect(created.status()).toBe(201)
    const item = await created.json()
    expect(item.observed).toBe(sequence(text === triple ? three : pair))
    cases.push(item)
  }
  const revise = async (item: BadCase, expected: string[]) => {
    const edited = await page.request.post(api + '/badcases/' + item.id, {
      data: { updatedAt: item.updatedAt, expected: sequence(expected) },
    })
    expect(edited.ok()).toBeTruthy()
    Object.assign(item, await edited.json())
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const scan = async (): Promise<DiscoveryState> => {
    const request = page.waitForResponse((r) => r.url().endsWith('/quality/discovery/run'))
    await button('立即扫描').click()
    const result = await request
    expect(result.ok()).toBeTruthy()
    const next = await result.json()
    expect(next.last.groups).toHaveLength(1)
    return next
  }
  await page.goto(url)
  const select = page.getByLabel('选择归类意图')
  const first = await scan()
  return { state, api, cases, revise, select, button, scan, first }
}

test('标注是实际序列的前缀时提示多识别，错序重扫不沿用同名意图或旧选择，人工归类不改规则', async ({
  page,
}) => {
  const { state, api, cases, revise, select, button, scan, first } = await prepare(
    page,
    triple,
    three.slice(0, 2),
  )
  const group = first.last!.groups[0]
  expect(group.corrections).toEqual({ extra: 3 })
  expect(group.ruleId).toBeUndefined()
  const rule = (await state()).rules.find((r) => r.type === three[0])!
  const renamed = await page.request.post(api + '/rules', { data: { ...rule, name: group.title } })
  expect(renamed.ok()).toBeTruthy()
  const before = (await state()).rules
  await expect(select.locator('option').filter({ hasText: group.title })).toHaveCount(1)
  await expect(page.locator('.di-corrections')).toContainText('多识别 3')
  await expect(page.locator('.di-correction').first()).toContainText(sequence(three))
  await expect(select).toHaveValue('')
  await select.selectOption(rule.id)
  await expect(button('补充表达')).toHaveCount(0)
  await expect(button('新建意图')).toHaveCount(0)
  for (const item of cases) await revise(item, [...three].reverse())
  await expect(page.locator('.di-review')).toContainText('重新扫描')
  const second = await scan()
  expect(second.last!.groups[0].evidence).not.toBe(group.evidence)
  await expect(page.locator('.di-corrections')).toContainText('顺序不符 3')
  await expect(select).toHaveValue('')
  await expect(button('确认归类')).toBeDisabled()
  await shot(page, 'order')
  await button('核对优先级').click()
  await expect(page.getByRole('dialog', { name: '优先级管理' })).toBeVisible()
  await expect(page.getByLabel('测试语句')).toHaveValue(triple)
  await expect(page.getByLabel('选择智能体')).toHaveValue('mia')
  expect(
    await page.evaluate(() =>
      JSON.stringify([decodeURIComponent(location.href), history.state, localStorage, sessionStorage]),
    ),
  ).not.toContain(triple)
  await button('预览排序').click()
  await expect(page.locator('.ip-results li strong')).toHaveText(
    three.map((type) => before.find((r) => r.type === type)!.name),
  )
  await shot(page, 'priority')
  await page.keyboard.press('Escape')
  await expect(select).toHaveValue('')
  await page.locator('.di-turn').first().click()
  await expect(page).toHaveURL(/#quality\/[^?]+\?tab=metrics$/)
  await page.goBack()
  await page.setViewportSize({ width: 320, height: 620 })
  await expect(page.locator('.di-correction').first()).toContainText(sequence([...three].reverse()))
  await page.locator('.di-correction').first().scrollIntoViewIfNeeded()
  await shot(page, 'order-mobile')
  expect(
    await page.locator('.page.discovery').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)
  await select.selectOption(rule.id)
  await button('确认归类').click()
  await expect(page.locator('.di-item')).toHaveCount(0)
  expect((await state()).rules).toEqual(before)
  await button('案例与规则').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('顺序不符 3')
  await button('回放对比').click()
  await expect(dialog).toContainText('命中目标 3')
  await expect(dialog.locator('article').first()).toContainText('顺序不符')
})

test('明确漏掉中间一项才建议该意图，保存携带扫描版本，并发更正标注后保留草稿且不写规则', async ({ page }) => {
  const { state, api, cases, revise, select, button, first } = await prepare(page, double, three)
  const group = first.last!.groups[0]
  const before = (await state()).rules
  const target = before.find((r) => r.type === 'knowledge.query')!
  await expect(page.locator('.di-corrections')).toContainText('漏识别 3')
  await expect(select).toHaveValue(target.id)
  await button('补充表达').click()
  const draft = page.getByRole('dialog')
  await expect(draft.getByLabel('意图名称')).toHaveValue(target.name)
  const response = page.waitForResponse((r) => r.url().endsWith(api + '/rules'))
  await page.route(
    '**' + api + '/rules',
    async (route) => {
      await revise(cases[0], [...pair].reverse())
      await route.continue()
    },
    { times: 1 },
  )
  await button('保存意图').click()
  const rejected = await response
  expect(rejected.request().postDataJSON().discovery).toEqual({ id: group.id, revision: first.revision })
  expect(rejected.status()).toBe(409)
  await expect(draft.getByRole('alert')).toContainText('分组依据已变化，请重新扫描后核对')
  await expect(draft.getByLabel('意图名称')).toHaveValue(target.name)
  await button('取消').click()
  await expect(page.locator('.di-review')).toContainText('重新扫描')
  expect((await state()).rules).toEqual(before)
})

test('旧报告只供查看，重扫后可新建停用草稿；英文窄屏仅显示当前标注与真实差异', async ({ page }) => {
  const { api, first, scan, state, button, select } = await prepare(page, double, three)
  const legacy = structuredClone(first)
  delete legacy.last!.groups[0].evidence
  delete legacy.last!.groups[0].corrections
  // Reload and post-scan refreshes can race. Serve the same fixture for all
  // discovery reads until the old report is on screen, then use the real API.
  const reads = '**' + api + '/quality/discovery'
  await page.route(reads, (route) => route.fulfill({ json: legacy }))
  await page.reload()
  await expect(page.locator('.di-review')).toContainText('旧版报告缺少分组依据')
  await expect(select).toHaveCount(0)
  await expect(button('补充表达')).toHaveCount(0)
  await expect(button('新建意图')).toHaveCount(0)
  await expect(button('忽略此组')).toBeDisabled()
  await expect(page.locator('.di-turn')).toHaveCount(3)
  await page.unroute(reads)
  const fresh = await scan()
  await button('新建意图').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('意图标识').fill('check.returned')
  await dialog.getByLabel('意图名称').fill('核实保修说明')
  const request = page.waitForRequest((req) => req.url().endsWith(api + '/rules'))
  await button('保存意图').click()
  expect((await request).postDataJSON().discovery).toEqual({
    id: fresh.last!.groups[0].id,
    revision: fresh.revision,
  })
  await expect(dialog).toHaveCount(0)
  const updated = await state()
  const added = updated.rules.find((item) => item.type === 'check.returned')!
  expect(added.enabled).toBe(false)
  await expect(select).toHaveValue(added.id)
  expect(updated.intentDiscovery?.reviews).toHaveLength(0)
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await expect(page.locator('.di-corrections')).toContainText('Missed intent 3')
  await expect(page.locator('.di-correction').first()).toContainText('Current annotation')
  await page.locator('.di-correction').first().scrollIntoViewIfNeeded()
  await shot(page, 'missing-en')
  expect(
    await page.locator('.page.discovery').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)
})
