import { readFile } from 'node:fs/promises'
import { expect, test, type Locator, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (root: Page | Locator, name: string) => root.getByRole('button', { name, exact: true })
async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function post(path: string, data: object) {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  return { prefix, state, post }
}
async function jsonDownload(page: Page, label: string) {
  const download = page.waitForEvent('download')
  await button(page, label).press('Enter')
  const file = await download
  const rows = JSON.parse(await readFile(await file.path(), 'utf8'))
  await file.delete()
  return rows
}

test('条件退款补号后审批、会话往返、端侧核实和导出仍指向同一请求', async ({ page }) => {
  const { prefix, state, post } = await setup(page)
  const { id } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
  const first = '没发货才退款'
  for (const text of [first, 'SC20260518', '查订单 SC20260519'])
    await post('/sessions/' + id + '/messages', { text })
  const before = await state()
  const session = before.sessions.find((s) => s.id === id)!
  const inputs = session.messages.filter((m) => m.role === 'user')
  const task = before.tasks.find((t) => t.sessionId === id && t.status === 'waiting_approval')!
  expect(task.input).toMatchObject({
    orderId: 'SC20260518',
    shipping_status: 'not_shipped',
    text: 'SC20260518',
  })
  const address = prefix + '/studio#executions/' + task.id
  await page.goto(address)
  const preview = page.getByRole('region', { name: '审批路径' })
  const dialog = page.getByRole('dialog')
  for (const label of ['', '批准执行', '登记端侧回执']) {
    const view = label ? dialog : preview
    if (label) await button(preview, label).click()
    await expect(view).toContainText(first)
    await expect(view).toContainText('SC20260518')
    await expect(view).toContainText('仅限未发货')
    await expect(view).not.toContainText('SC20260519')
    if (label) await page.keyboard.press('Escape')
  }
  await button(preview, '查看原始请求').press('Enter')
  await expect(page).toHaveURL(prefix + '/studio#sessions/' + id + '?message=' + inputs[0].id)
  await page.goBack()
  await expect(page).toHaveURL(address)
  await expect(preview).toContainText(first)
  const tasks = await jsonDownload(page, '导出记录')
  expect(JSON.stringify(tasks)).not.toContain(first)
  expect(tasks.find((t: { id: string }) => t.id === task.id).requestSource).toEqual({
    messageId: inputs[1].id,
    originalMessageId: inputs[0].id,
  })
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English' }).check()
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 720 })
  const english = page.getByRole('region', { name: 'Approval paths' })
  await expect(english).toContainText('Only if not shipped')
  expect(await english.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  expect((await state()).tasks).toEqual(before.tasks)
})

for (const edit of ['用例', '流程'])
  test('另一客户端改写' + edit + '并重新评估后，旧报告不能切换筛选或错配下载', async ({ page }) => {
    const { prefix, post, state } = await setup(page)
    const row = {
      id: 'stale',
      agentId: 'mia',
      text: '查订单 SC20260519',
      expected: edit === '用例' ? 'order.cancel' : 'order.query',
    }
    await post('/evaluations', row)
    await page.goto(prefix + '/studio#evaluations')
    let release!: () => void
    const pause = new Promise<void>((r) => (release = r))
    let committed!: () => void
    const done = new Promise<void>((r) => (committed = r))
    await page.route(
      '**/api/evaluations/run',
      async (route) => {
        const response = await route.fetch()
        committed()
        await pause
        await route.fulfill({ response })
      },
      { times: 1 },
    )
    const run = button(page, '运行全部测试')
    await run.click()
    await done
    const target = page.locator('.op-example:not(.op-labels)').filter({ hasText: row.text }).first()
    try {
      const before = await state()
      if (edit === '用例') {
        await expect(target).toContainText('未通过')
        await post('/evaluations', { ...row, expected: 'order.query' })
      } else {
        await expect(target).toContainText('已通过')
        const flow = before.flows[0]
        flow.nodes.find((n) => n.id === 'call')!.value = 'order.refund'
        await post('/flows', flow)
        await post('/agents', { ...before.agents[0], flowId: flow.id })
      }
      await post('/evaluations/run', {})
      await expect(target).toContainText(edit === '用例' ? '已通过' : '订单操作与识别意图不一致')
      if (edit === '流程') expect((await state()).evaluationVersion).toBe(before.evaluationVersion)
    } finally {
      release()
    }
    await expect(run).toBeEnabled()
    await expect(page.locator('.op-tests').getByRole('alert')).toContainText('已有更新')
    await expect(page).not.toHaveURL(/tab=fail/)
    await expect(button(page, '下载完整报告')).toHaveCount(0)
    await run.click()
    await expect(run).toBeEnabled()
    await expect(page.locator('.op-tests').getByRole('alert')).toHaveCount(0)
    expect(await jsonDownload(page, '下载完整报告')).toEqual((await state()).evaluations)
  })

test('混合轮次区分原退款审批与新查单，回放和后退保留两笔单号', async ({ page }) => {
  const { prefix, post, state } = await setup(page)
  const { id } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
  for (const text of ['没发货才退款', 'SC20260518', '查订单 SC20260519，退款 SC20260518'])
    await post('/sessions/' + id + '/messages', { text })
  const before = await state()
  const turn = before.sessions
    .find((s) => s.id === id)!
    .messages.filter((m) => m.role === 'user')
    .at(-1)!
  const jobs = before.tasks.filter((t) => t.sessionId === id)
  expect(jobs).toHaveLength(2)
  const task = jobs.find((t) => t.capabilityId === 'order.refund')!
  await page.setViewportSize({ width: 320, height: 720 })
  const address = prefix + '/studio#quality/' + turn.id + '?tab=metrics'
  await page.goto(address)
  const review = page.locator('.td-shell')
  const resumed = review.getByRole('region', { name: '跨轮衔接' })
  const query = review.locator('.tm-node')
  await expect(resumed.locator('.tm-meta')).toContainText('SC20260518')
  await expect(resumed.locator('.tm-meta')).toContainText('仅限未发货')
  await expect(resumed.getByRole('button', { name: /查看原始请求 · 轮次 1/ })).toContainText('没发货才退款')
  await expect(query).not.toContainText('仅限未发货')
  await expect(query).toContainText('SC20260519')
  await expect(query).not.toContainText('SC20260518')
  await resumed.locator('.tm-job').click()
  await expect(page).toHaveURL(prefix + '/studio#executions/' + task.id)
  await expect(page.locator('.ad-preview')).toContainText('没发货才退款')
  await expect(page.locator('.ad-preview')).toContainText('SC20260518')
  await page.goBack()
  await expect(page).toHaveURL(address)
  await button(review, '分支回放').click()
  const branch = page.getByRole('dialog', { name: '分支回放' })
  await button(branch, '沙盒回放').click()
  const outcome = branch.getByRole('article', { name: '原话重演' })
  await expect(outcome.locator('code')).toHaveText(['order.refund SC20260518', 'order.query SC20260519'])
  await expect(outcome).toContainText('续接原轮 2')
  await expect(outcome.locator('.fork-actions').filter({ hasText: 'order.refund' })).toContainText(
    '仅限未发货',
  )
  await expect(
    outcome.locator('.fork-actions').filter({ hasText: 'order.query SC20260519' }),
  ).not.toContainText('仅限未发货')
  await expect(outcome.getByText(/模拟步骤/)).toHaveCount(1)
  await expect(outcome.getByText(/模拟步骤/)).toContainText('order.query')
  expect(await branch.evaluate((e) => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await resumed.getByRole('button', { name: /查看原始请求 · 轮次 1/ }).click()
  await expect(review.locator('.tm-copy')).toHaveText('没发货才退款')
  expect((await state()).tasks).toEqual(before.tasks)
})

test('分支回放同订单同意图同审批状态，只改发货条件时也能看出差异', async ({ page }) => {
  const { prefix, post, state } = await setup(page)
  const { id } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
  await post('/sessions/' + id + '/messages', { text: '没发货才退款 SC20260518' })
  const before = await state()
  const turn = before.sessions.find((s) => s.id === id)!.messages.find((m) => m.role === 'user')!
  await page.goto(prefix + '/studio#quality/' + turn.id + '?tab=metrics')
  await expect(page.locator('.tm-node')).toContainText('仅限未发货')
  await button(page, '分支回放').click()
  const branch = page.getByRole('dialog', { name: '分支回放' })
  await branch.getByLabel('本轮改写').fill('退款 SC20260518')
  await button(branch, '沙盒回放').click()
  await expect(branch.getByRole('article', { name: '原话重演' })).toContainText('仅限未发货')
  await expect(branch.getByRole('article', { name: '改写后' })).not.toContainText('仅限未发货')
  await expect(branch).toContainText('用户限定条件有变化')
  expect((await state()).tasks).toEqual(before.tasks)
})

test('访客补号后审批未满足条件，复述沿用失败回执，明确新条件后才退款一次', async ({ page }) => {
  const { prefix, state } = await setup(page)
  const guest = await page.context().newPage()
  const order = 'SC20260519'
  await page.goto(prefix + '/studio#executions?tab=approval')
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  async function ask(text: string) {
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
    return guest.locator('.portal-turn.assistant').last()
  }
  const pending = page.locator('button.op-jobs').filter({ hasText: '待审批' })
  async function approve(condition: string) {
    await expect(pending).toHaveCount(1)
    await pending.click()
    const detail = page.locator('.op-detail')
    await expect(detail).toContainText(condition)
    await button(detail, '批准执行').click()
    const modal = page.getByRole('dialog')
    await expect(modal).toContainText(condition)
    await expect(modal).toContainText(order)
    await button(modal, '确认批准执行').click()
    await expect(modal).toBeHidden()
  }
  await expect(await ask('未发货才退款')).toContainText('订单号')
  await expect(await ask(order)).toContainText('未发货')
  await approve('仅限未发货')
  await expect(guest.locator('.portal-turn.system').last()).toContainText('不满足发货条件')
  const first = await state()
  expect(first.tasks).toMatchObject([
    { status: 'failed', attempts: 1, input: { shipping_status: 'not_shipped', orderId: order } },
  ])
  await guest.reload()
  await expect(await ask('退款刚才那笔')).toContainText('未执行条件操作')
  const repeat = await state()
  expect(repeat.tasks).toEqual(first.tasks)
  expect(repeat.orders?.map((o) => o.status)).toEqual(['未发货', '已发货'])
  await expect(await ask('如果已发货才退款 ' + order)).toContainText('仅在订单已发货')
  await page.goto(prefix + '/studio#executions?tab=approval')
  await approve('仅限已发货')
  const receipt = guest.locator('.portal-turn.system').filter({ hasText: order + ' 已退款' })
  await expect(receipt).toHaveCount(1)
  await guest.reload()
  await expect(receipt).toHaveCount(1)
  const final = await state()
  expect(final.tasks).toHaveLength(2)
  expect(final.tasks[0]).toMatchObject({
    status: 'completed',
    attempts: 1,
    input: { shipping_status: 'shipped', orderId: order },
  })
  expect(final.orders?.map((o) => o.status)).toEqual(['未发货', '已退款'])
})
