import { expect, test, type Page, type Locator } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

const button = (p: Page | Locator, name: string) => p.getByRole('button', { name, exact: true })
const headphones = '云朵耳机保修'
const fridge = '北极冰箱保鲜'
const local = '北京门店退款手续费'
async function fixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio#'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function post(path: string, data: object = {}) {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), await r.text()).toBeTruthy()
    return r.json()
  }
  for (const [id, title, content] of [
    ['buds', headphones, headphones + '两年。'],
    ['cool', fridge, fridge + '五天。'],
    ['beijing', local, local + '每笔5元。'],
  ]) {
    const r = await page.request.put(api + '/knowledge/tenant/documents/' + id, {
      data: { title, content, keywords: [title], publish: true },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  const input = page.getByLabel('模拟问题')
  const panel = page.locator('.kb-test')
  const hit = panel.locator('.kb-hit')
  const query = button(panel, '检索')
  const search = async (value: string) => {
    await input.fill(value)
    await query.click()
  }
  const open = async () => page.goto(studio + 'knowledge?tab=search')
  async function bring() {
    await post('/policy', { ...(await state()).policy, approval: 'all' })
    const { id } = await post('/sessions', { channel: 'chat', agentId: 'mia' })
    for (const text of ['退款 SC20260518，需要手续费吗？', '北京门店的'])
      await post('/sessions/' + id + '/messages', { text })
    const start = await state()
    const [current, root] = start.tasks
    expect(current.input.text).toBe(local)
    await post('/tasks/' + current.id + '/approve')
    const user = start.sessions[0].messages.findLast((m) => m.role === 'user')!
    const origin = studio + 'quality/' + user.id + '?tab=metrics'
    await page.goto(origin)
    const pane = page.locator('.td-messages')
    await pane.locator('.recorded-citation summary').click()
    await button(pane, '带入检索测试').click()
    await expect(input).toHaveValue(local)
    return { origin, cancel: () => post('/tasks/' + root.id + '/cancel'), pane }
  }
  return { input, open, panel, hit, query, search, bring, state, studio }
}

test('同题重查失败时不能继续把上次命中标为首选，重试仅发送一次', async ({ page }, info) => {
  const { open, input, panel, hit, search, query } = await fixture(page)
  await page.setViewportSize({ width: 320, height: 740 })
  await open()
  await search(headphones)
  await expect(hit).toContainText('两年')
  let count = 0
  page.on('request', (r) => {
    if (r.url().endsWith('/knowledge/search')) count++
  })
  await page.route(
    '**/api/knowledge/search',
    (r) => r.fulfill({ status: 503, json: { error: '连接中断，请检查网络后重试' } }),
    { times: 1 },
  )
  await query.click()
  await expect(page.getByText('连接中断，请检查网络后重试', { exact: true }).first()).toBeVisible()
  await page.screenshot({ path: info.outputPath('failed.png'), animations: 'disabled' })
  await expect(hit).toHaveCount(0)
  await expect(input).toHaveValue(headphones)
  await expect(panel.locator('.kb-search-summary')).toHaveCount(0)
  await button(panel, '重试检索').click()
  await expect(hit).toContainText('两年')
  expect(count).toBe(2)
})

test('来源审批被撤回后，已带入的检索问题和报价不再可用，可回质检核对', async ({ page }, info) => {
  const { input, panel, query, hit, bring } = await fixture(page)
  const { cancel, origin, pane } = await bring()
  await query.click()
  await expect(hit).toContainText('每笔5元')
  await cancel()
  await page.setViewportSize({ width: 320, height: 740 })
  await expect(panel).toContainText('原轮次的检索依据已失效')
  await page.screenshot({ path: info.outputPath('detached.png'), animations: 'disabled' })
  await expect(hit).toHaveCount(0)
  await expect(input).toHaveValue('')
  await expect(query).toBeDisabled()
  await button(panel, '返回原轮次').click()
  await expect(page).toHaveURL(origin)
  await expect(pane).toContainText('本轮检索依据无法核对')
})

// Hold only the delivery. The isolated server has actually answered the question.
async function delayReply(page: Page) {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let notify!: () => void
  const ready = new Promise<void>((resolve) => (notify = resolve))
  let finish!: () => void
  const delivered = new Promise<void>((resolve) => (finish = resolve))
  await page.route(
    '**/api/knowledge/search',
    async (route) => {
      const response = await route.fetch()
      notify()
      await gate
      try {
        await route.fulfill({ response })
      } finally {
        finish()
      }
    },
    { times: 1 },
  )
  return {
    ready,
    async release() {
      release()
      await delivered
    },
  }
}

test('慢检索期间可直接改问、清空、取消，迟到的答复不覆盖新问题', async ({ page }) => {
  const { input, open, hit, search, panel, query } = await fixture(page)
  await open()
  const slow = await delayReply(page)
  try {
    await search(headphones)
    await slow.ready
    await expect(input).toBeEditable()
    await input.fill(fridge)
    await input.press('Enter')
    await expect(hit).toContainText('五天')
  } finally {
    await slow.release()
  }
  await expect(hit).toContainText('五天')
  await expect(hit).not.toContainText('两年')
  await expect(input).toHaveValue(fridge)
  for (const mode of ['clear', 'button', 'escape']) {
    const slow = await delayReply(page)
    try {
      await search(headphones)
      await slow.ready
      await expect(hit).toHaveCount(0)
      if (mode === 'clear') await input.clear()
      else if (mode === 'button') await button(panel, '取消检索').click()
      else await input.press('Escape')
    } finally {
      await slow.release()
    }
    if (mode === 'clear') await expect(query).toBeDisabled()
    else {
      await expect(panel).toContainText('已取消检索。')
      await expect(input).toHaveValue(headphones)
      await expect(input).toBeFocused()
    }
    await expect(hit).toHaveCount(0)
  }
  await query.click()
  await expect(hit).toContainText('两年')
})

test('原审批撤回只中止未编辑的带入检索，不会覆盖操作员另写的问题', async ({ page }) => {
  const { input, hit, query, panel, bring } = await fixture(page)
  const { cancel } = await bring()
  const slow = await delayReply(page)
  try {
    await query.click()
    await slow.ready
    await cancel()
    await expect(panel).toContainText('原轮次的检索依据已失效')
    await expect(input).toHaveValue('')
  } finally {
    await slow.release()
  }
  await expect(hit).toHaveCount(0)
  await input.fill(fridge)
  await input.press('Enter')
  await expect(hit).toContainText('五天')
  await expect(panel).not.toContainText('原轮次的检索依据已失效')
  const second = await bring()
  await input.fill(headphones)
  await second.cancel()
  await input.press('Enter')
  await expect(hit).toContainText('两年')
  await expect(input).toHaveValue(headphones)
})

test('前进恢复带入页时核对原始任务，不恢复撤销前的报价，英文窄屏可返回原轮', async ({ page }, info) => {
  const { panel, hit, query, bring } = await fixture(page)
  const { cancel, pane, origin } = await bring()
  await query.click()
  await expect(hit).toContainText('每笔5元')
  await page.goBack()
  await expect(page).toHaveURL(origin)
  await cancel()
  await expect(pane).toContainText('本轮检索依据无法核对')
  await page.goForward()
  await expect(panel).toContainText('原轮次的检索依据已失效')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 740 })
  await expect(panel).not.toContainText('5元')
  await expect(panel).toContainText('The original lookup can no longer be verified')
  await expect(page.getByLabel('Test question')).toHaveValue('')
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: info.outputPath('return-en.png'), animations: 'disabled' })
  await button(panel, 'Return to original turn').click()
  await expect(page).toHaveURL(origin)
})
