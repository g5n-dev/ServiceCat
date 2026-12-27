import { test, expect, type Locator, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'
const button = (s: Page | Locator, name: string) => s.getByRole('button', { name, exact: true })
const refund = '退款 SC20260518，需要手续费吗？'
const local = '北京门店' + refund
const title = '北京门店退款手续费'
const first = title + '每笔5元。'
const second = title + '每笔7元。'
const unconfirmed = /暂时没有找到|暂时无法确认/
async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function publish(
    id: string,
    name: string,
    body: string,
    review?: { sourceUpdatedAt: number; reviewAfterDays: number; pauseWhenDue: boolean },
  ) {
    const response = await page.request.put(api + '/knowledge/tenant/documents/' + id, {
      data: {
        title: name,
        keywords: ['退款', '手续费', '退款手续费'],
        content: body,
        publish: true,
        ...review,
      },
    })
    expect(response.ok(), await response.text()).toBeTruthy()
  }
  await publish('generic', '退款手续费', '退款手续费每笔三元。')
  await publish('member', '会员退款手续费', '会员退款手续费每笔两元。')
  const guest = await page.context().newPage()
  await guest.setViewportSize({ width: 320, height: 740 })
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  async function send(value: string) {
    const answers = guest.locator('.portal-turn.assistant')
    const count = await answers.count()
    await guest.getByLabel('输入消息').fill(value)
    await button(guest, '发送').click()
    await expect(answers).toHaveCount(count + 1)
    await expect(guest.getByLabel('输入消息')).toHaveValue('')
    return answers.last()
  }
  const studio = prefix + '/studio#'
  await page.goto(studio + 'knowledge?tab=search')
  const input = page.getByLabel('模拟问题')
  const panel = page.locator('.kb-test')
  async function search(value: string) {
    await input.fill(value)
    await button(panel, '检索').click()
    await expect(panel.locator('.kb-search-summary')).toBeVisible()
  }
  return { guest, state, send, publish, studio, input, panel, search }
}
test('只有通用和会员条款时，门店咨询不得套用其他范围的价格', async ({ page }, info) => {
  const { guest, state, send, search, panel, input } = await setup(page)
  await send(local)
  await send('北京门店会员' + refund)
  await guest.screenshot({ path: info.outputPath('guest.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 320, height: 740 })
  await search(local)
  await page.screenshot({ path: info.outputPath('search.png'), animations: 'disabled' })
  const answers = guest.locator('.portal-turn.assistant')
  await expect(answers).toHaveText([unconfirmed, unconfirmed])
  await expect(guest.locator('.knowledge-source,.result-card')).toHaveCount(0)
  await expect(panel).toContainText('未找到适用于本次提问的收费条款')
  await expect(panel.locator('.kb-hit')).toHaveCount(0)
  await expect(panel).not.toContainText(/三元|两元/)
  expect(
    await page.locator('.kb-tabs').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)
  expect((await state()).tasks.map((t) => t.capabilityId)).toEqual(['knowledge.query', 'knowledge.query'])
  expect(await input.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await button(panel, '调整问题').click()
  await expect(input).toBeFocused()
  await expect(input).toHaveValue(local)
  await input.fill('会员' + refund)
  await expect(panel.locator('.kb-fee-issue')).toHaveCount(0)
  await input.press('Enter')
  await expect(panel.locator('.kb-hit')).toHaveCount(1)
  await expect(panel.locator('.kb-hit')).toContainText('会员退款手续费每笔两元。')
  await expect(panel).not.toContainText('三元')
})

test('从缺失提示补充精准条款，改版后重新检索，历史报价保留且其他范围仍无报价', async ({ page }, info) => {
  const { input, panel, search, send, guest, state } = await setup(page)
  await search(local)
  await button(panel, '补充租户知识').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByLabel('知识标题')).toHaveValue('')
  await expect(dialog.getByLabel('知识正文')).toHaveValue('')
  await expect(dialog).not.toContainText('SC20260518')
  await dialog.getByLabel('知识标题').fill(title)
  await dialog.getByLabel('关键词').fill('退款，手续费，退款手续费')
  await dialog.getByLabel('知识正文').fill(first)
  await button(dialog, '发布知识').click()
  await expect(dialog).toBeHidden()
  await expect(input).toHaveValue(local)
  await button(panel, '重新检索').click()
  const hit = panel.locator('.kb-hit')
  await expect(hit).toHaveCount(1)
  await expect(hit).toContainText(first)
  const old = await send(local)
  await expect(old).toContainText(first)
  await expect(old.locator('.knowledge-source')).toHaveText('参考 · ' + title)
  await button(hit, '编辑草稿').click()
  await expect(dialog.getByLabel('知识正文')).toHaveValue(first)
  await dialog.getByLabel('知识正文').fill(second)
  await button(dialog, '发布知识').click()
  await expect(dialog).toBeHidden()
  await expect(input).toHaveValue(local)
  await expect(panel).toContainText('请重新检索收费条款')
  await expect(panel).not.toContainText(first)
  await expect(hit).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('outdated.png'), animations: 'disabled' })
  await button(panel, '重新检索').click()
  await expect(hit).toHaveCount(1)
  await expect(hit).toContainText(second)
  await expect(panel).not.toContainText(/三元|两元|5元/)
  await page.screenshot({ path: info.outputPath('updated.png'), animations: 'disabled' })
  await expect(await send(local)).toContainText(second)
  await expect(guest.locator('.portal-turn.assistant').first()).toContainText(first)
  await guest.screenshot({ path: info.outputPath('customer-history.png'), animations: 'disabled' })
  for (const other of ['上海门店', '北京门店会员']) {
    const answer = await send(other + refund)
    await expect(answer).toContainText(unconfirmed)
    await expect(answer.locator('.knowledge-source')).toHaveCount(0)
    await expect(answer).not.toContainText(/三元|两元|5元|7元/)
  }
  const final = await state()
  expect(final.tasks).toHaveLength(4)
  expect(
    final.tasks.every((t) => t.capabilityId === 'knowledge.query' && t.status === 'completed'),
  ).toBeTruthy()
  const quotes = final.tasks
    .filter((t) => t.input.text === local)
    .map((t) => t.result as { documentEntityId: string; documentRevision: string })
  expect(quotes).toHaveLength(2)
  expect(quotes[0].documentEntityId).toEqual(quotes[1].documentEntityId)
  expect(quotes[0].documentRevision).not.toEqual(quotes[1].documentRevision)
})

test('同一门店多条有效报价冲突时不显示金额，可从英文检索返回核对', async ({ page }, info) => {
  const { publish, send, panel, guest, state } = await setup(page)
  await publish('beijing-one', title, first)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 740 })
  const question = page.getByLabel('Test question')
  await question.fill(local)
  await button(panel, 'Search').click()
  await expect(panel.locator('.kb-hit')).toContainText(first)
  await publish('beijing-two', title, second)
  await expect(button(panel, 'Search again')).toBeVisible()
  await expect(panel).not.toContainText(first)
  await button(panel, 'Search again').click()
  await expect(panel).toContainText('Published fee terms disagree')
  await expect(panel.locator('.kb-hit')).toHaveCount(0)
  await expect(panel).not.toContainText(/三元|两元|5元|7元/)
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await panel.locator('.kb-fee-issue').scrollIntoViewIfNeeded()
  await page.screenshot({ path: info.outputPath('conflict-en.png'), animations: 'disabled' })
  await button(panel, 'Review tenant articles').click()
  await expect(page.locator('.kb-index')).toContainText(title)
  await page.goBack()
  await expect(question).toHaveValue(local)
  await expect(panel).toContainText('Published fee terms disagree')
  const response = await send(local)
  await expect(response).toContainText(unconfirmed)
  await expect(response).not.toContainText(/三元|两元|5元|7元/)
  await expect(guest.locator('.knowledge-source,.result-card')).toHaveCount(0)
  expect((await state()).tasks.map((t) => t.capabilityId)).toEqual(['knowledge.query'])
})

test('检索页在条款过期后隐藏旧价格且不自动重发订单问题', async ({ page }) => {
  const { publish, search, panel, input } = await setup(page)
  await publish('expiring', title, first, {
    sourceUpdatedAt: Date.now() - 86400000 + 45000,
    reviewAfterDays: 1,
    pauseWhenDue: true,
  })
  let requests = 0
  page.on('request', (r) => {
    if (r.url().endsWith('/knowledge/search')) requests++
  })
  await page.clock.install()
  // Mount the review timer after installing the test clock.
  await page.reload()
  await search(local)
  await expect(panel.locator('.kb-hit')).toContainText(first)
  await page.clock.fastForward(65000)
  await expect(panel).toContainText('请重新检索收费条款')
  await expect(panel).not.toContainText(first)
  await expect(panel.locator('.kb-hit')).toHaveCount(0)
  await expect(input).toHaveValue(local)
  expect(requests).toBe(1)
})
