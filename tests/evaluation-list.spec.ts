import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const rows = (page: Page) => page.locator('.op-tests .op-example:not(.op-labels)')
const fits = async (page: Page) => {
  expect(
    await page
      .locator(
        '.op-page, .op-main, .op-rows, .op-evaluation-pager, .op-example, .op-tests .op-tabs, .op-tests .op-tools',
      )
      .evaluateAll((nodes) => nodes.every((el) => el.scrollWidth <= el.clientWidth + 1)),
  ).toBeTruthy()
}
async function fixture(page: Page, size: number) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const url = prefix + '/studio#evaluations'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const original = await state()
  const count = size - original.evaluations.length
  for (let i = 1; i <= count; i++) {
    const data = {
      id: 'formal-' + i,
      text: '样本第' + i + '行 你喜欢什么颜色',
      agentId: 'mia',
      expected: i % 10 ? 'unknown' : 'order.query',
    }
    expect((await page.request.post(api + '/evaluations', { data })).ok()).toBeTruthy()
  }
  return { api, url, state, original }
}

test('翻页、筛选和返回保持定位，新增与删除末页恢复焦点，筛选时仍运行全量', async ({ page }) => {
  const { api, url, state, original } = await fixture(page, 40)
  await page.goto(url)
  const search = page.getByLabel('搜索语句或意图')
  const nav = page.getByRole('navigation', { name: '测试用例分页' })
  const form = page.getByRole('dialog')
  await expect(rows(page)).toHaveCount(20)
  await expect(nav).toContainText('1–20 / 40')
  await search.fill('样本')
  await button(page, '下一页').press('Enter')
  await expect(rows(page)).toHaveCount(14)
  await expect(rows(page).first().locator('.op-stack')).toBeFocused()
  await page
    .locator('.op-tabs')
    .getByRole('button', { name: /未运行/ })
    .click()
  await expect(nav).toContainText('1–20 / 34')
  await page.goBack()
  await expect(nav).toContainText('21–34 / 34')
  await expect(search).toHaveValue('样本')
  expect(await page.evaluate(() => JSON.stringify([history.state, location.href]))).not.toContain('样本')
  await button(page, '新增用例').click()
  const text = '查订单 SC20260519 当前状态'
  await form.getByLabel('用户输入').fill(text)
  await form.getByLabel('预期意图').selectOption('order.query')
  const saving = page.waitForRequest((r) => r.url().endsWith(api + '/evaluations') && r.method() === 'POST')
  await button(page, '保存用例').click()
  expect((await saving).postDataJSON().previous).toBeNull()
  await expect(nav).toContainText('41–41 / 41')
  await expect(rows(page).locator('.op-stack')).toBeFocused()
  await expect(search).toHaveValue('')
  await button(page, '删除 ' + text).click()
  await button(page, '确认删除').click()
  await expect(nav).toContainText('21–40 / 40')
  await expect(rows(page).last().locator('.op-stack')).toBeFocused()
  await page.setViewportSize({ width: 320, height: 720 })
  await fits(page)
  await search.fill('FORMAL-34')
  await expect(rows(page)).toHaveCount(1)
  await expect(rows(page)).toContainText('样本第34行')
  const before = await state()
  const pending = page.waitForResponse((r) => r.url().endsWith(api + '/evaluations/run'))
  await button(page, '运行全部测试').click()
  const response = await pending
  expect(response.request().postDataJSON()).toEqual({ evaluationVersion: before.evaluationVersion })
  expect(await response.json()).toHaveLength(40)
  await expect(search).toHaveValue('')
  await expect(rows(page).filter({ hasText: '样本第30行' })).toContainText('未通过')
  await expect(rows(page).last().locator('code').last()).toBeVisible()
  await fits(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English' }).check()
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 720 })
  await page.locator('.op-tabs button').first().click()
  const number = page.getByLabel('Test case page', { exact: true })
  await number.fill('2')
  await number.press('Enter')
  await expect(rows(page).first().locator('.op-stack')).toBeFocused()
  await expect(rows(page).first()).toBeInViewport()
  await expect(rows(page).last()).toContainText('Passed')
  await fits(page)
  const after = await state()
  expect(after.evaluations.every((e) => !!e.at)).toBeTruthy()
  expect(after.tasks).toEqual(original.tasks)
  expect(after.orders).toEqual(original.orders)
})

test('收录 25 条后筛选仅运行完整本批，切换到全量时定位批次行，其他窗口删除后不静默缩小范围', async ({
  page,
}) => {
  const { api, url, state } = await fixture(page, 21)
  const initial = await state()
  await page.goto(url + '?tab=evidence')
  await button(page, '导入数据').first().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('评测批次').fill('分页验收')
  const samples = Array.from({ length: 25 }, (_, i) => '查订单 SC20260519 第' + (i + 1) + '项')
  await dialog
    .getByLabel('粘贴数据')
    .fill(
      [
        'sampleId,userText,expectedIntent,intent',
        ...samples.map((text, i) => 'call-' + i + ',' + text + ',order.query,unknown'),
      ].join('\n'),
    )
  await button(page, '预览解析').click()
  await button(page, '确认导入').click()
  await button(page, '转回归用例').click()
  await button(page, '选中前 25 条').click()
  await button(page, '沙盒试跑').click()
  await button(page, '确认加入回归').click()
  await button(page, '查看本次用例').click()
  const nav = page.getByRole('navigation', { name: '测试用例分页' })
  await expect(nav).toContainText('1–20 / 25')
  const entered = await state()
  const batch = entered.evaluations.slice(21)
  await page.getByLabel('搜索语句或意图').fill('第25项')
  await expect(rows(page)).toHaveCount(1)
  const running = page.waitForResponse((r) => r.url().endsWith(api + '/evaluations/run'))
  await button(page, '只运行本批').click()
  const result = await running
  expect(result.request().postDataJSON()).toEqual({
    ids: batch.map((e) => e.id),
    evaluationVersion: entered.evaluationVersion,
  })
  expect(await result.json()).toHaveLength(25)
  await expect(nav).toContainText('1–20 / 25')
  await button(page, '下一页').click()
  await expect(rows(page)).toHaveCount(5)
  const anchor = await rows(page).first().locator('strong').innerText()
  await button(page, '查看全部用例').click()
  await expect(nav).toContainText('41–46 / 46')
  await expect(rows(page).filter({ hasText: anchor }).locator('.op-stack')).toBeFocused()
  await page.goBack()
  await expect(button(page, '只运行本批')).toBeVisible()
  await expect(nav).toContainText('21–25 / 25')
  expect((await state()).evaluations.slice(0, 21)).toEqual(initial.evaluations)
  expect((await page.request.delete(api + '/evaluations/' + batch[1].id)).ok()).toBeTruthy()
  await expect(button(page, '只运行本批')).toBeDisabled()
  await expect(page.locator('.op-tests')).toContainText('本批用例已变化')
})

test('双窗口编辑、试跑和删除冲突保留原快照，已删除条目不会被旧编辑器重新创建', async ({ page }) => {
  const { url, state } = await fixture(page, 7)
  const peer = await page.context().newPage()
  await Promise.all([page.goto(url), peer.goto(url)])
  const original = (await state()).evaluations.at(-1)!
  const changed = '查物流 SC20260518'
  const form = page.getByRole('dialog', { name: '编辑测试用例' })
  const conflict = '测试用例已变化，请重新打开后核对。'
  await button(page, '编辑 ' + original.text).click()
  await form.getByLabel('用户输入').fill('另一份改写')
  await button(peer, '编辑 ' + original.text).click()
  await peer.getByRole('dialog').getByLabel('用户输入').fill(changed)
  await button(peer, '保存用例').click()
  await expect(rows(page).filter({ hasText: changed })).toHaveCount(1)
  await button(page, '试跑').click()
  await expect(form.getByRole('alert')).toHaveText(conflict)
  await button(page, '保存用例').click()
  await expect(form.getByRole('alert')).toHaveText(conflict)
  await expect(form.getByLabel('用户输入')).toHaveValue('另一份改写')
  await page.keyboard.press('Escape')
  await button(page, '删除 ' + changed).click()
  await button(peer, '编辑 ' + changed).click()
  await peer.getByRole('dialog').getByLabel('用户输入').fill(original.text)
  await button(peer, '保存用例').click()
  await expect(peer.getByRole('dialog')).toHaveCount(0)
  await button(page, '确认删除').click()
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText(conflict)
  await page.keyboard.press('Escape')
  await button(page, '编辑 ' + original.text).click()
  await button(peer, '删除 ' + original.text).click()
  await button(peer, '确认删除').click()
  await expect(peer.getByRole('dialog')).toHaveCount(0)
  await expect(form).toBeVisible()
  await button(page, '保存用例').click()
  await expect(form.getByRole('alert')).toHaveText(conflict)
  expect((await state()).evaluations.some((e) => e.id === original.id)).toBeFalsy()
  await peer.close()
})

test('同一意图命中错误高风险能力，正式结果和试跑均展示阻止原因并支持检索', async ({ page }) => {
  const { api, url, state, original } = await fixture(page, 6)
  const flow = original.flows[0]
  flow.nodes.find((n) => n.id === 'call')!.value = 'order.refund'
  expect((await page.request.post(api + '/flows', { data: flow })).ok()).toBeTruthy()
  expect(
    (await page.request.post(api + '/agents', { data: { ...original.agents[0], flowId: flow.id } })).ok(),
  ).toBeTruthy()
  const text = '查订单 SC20260519'
  expect(
    (
      await page.request.post(api + '/evaluations', {
        data: { id: 'blocked', agentId: 'mia', text, expected: 'order.query' },
      })
    ).ok(),
  ).toBeTruthy()
  await page.goto(url)
  await button(page, '运行全部测试').click()
  const reason = '订单操作与识别意图不一致'
  const row = rows(page).filter({ hasText: text })
  await expect(row).toContainText(reason)
  await page.getByLabel('搜索语句或意图').fill(reason)
  await expect(row).toContainText('未通过')
  await button(page, '编辑 ' + text).click()
  await button(page, '试跑').click()
  await expect(page.getByRole('dialog')).toContainText(reason)
  const saved = await state()
  expect(saved.tasks).toEqual(original.tasks)
  expect(saved.orders).toEqual(original.orders)
})
