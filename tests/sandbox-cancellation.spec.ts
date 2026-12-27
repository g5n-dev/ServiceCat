import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

// Fetch from the real workspace, then delay consumption of the completed
// response. This tests both transport cancellation and a response that can
// still resolve after abort because the transport has finished reading it.
async function hold(page: Page, endpoint: string) {
  const token = randomUUID()
  await page.evaluate(
    ({ endpoint, token }) => {
      const fetch = window.fetch
      window.fetch = async (input, options) => {
        if (!String(input).endsWith('/evaluations/' + endpoint)) return fetch(input, options)
        window.fetch = fetch
        options?.signal?.addEventListener(
          'abort',
          () => {
            document.body.dataset.aborted = token
          },
          { once: true },
        )
        const response = await fetch(input, options)
        const data = await response.text()
        document.body.dataset.held = token
        await new Promise<void>((resolve) => window.addEventListener(token, () => resolve(), { once: true }))
        return new Response(data, { status: response.status, headers: response.headers })
      }
    },
    { endpoint, token },
  )
  const body = page.locator('body')
  return {
    ready: () => expect(body).toHaveAttribute('data-held', token),
    aborted: () => expect(body).toHaveAttribute('data-aborted', token),
    release: () =>
      page.evaluate(async (token) => {
        window.dispatchEvent(new Event(token))
        await new Promise(requestAnimationFrame)
      }, token),
  }
}

async function fixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const turn = async (text: string) => {
    const { id } = await (
      await page.request.post(api + '/sessions', { data: { agentId: 'mia', channel: 'chat' } })
    ).json()
    expect(
      (await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })).ok(),
    ).toBeTruthy()
    const message = (await state()).sessions
      .find((s) => s.id === id)!
      .messages.find((m) => m.role === 'user')!
    return prefix + '/studio#quality/' + message.id + '?tab=metrics'
  }
  return { prefix, api, state, turn }
}

test('分支停止后立即改写，旧回放不覆盖新结果，切换会话时中止', async ({ page }) => {
  const { state, turn } = await fixture(page)
  const first = await turn('查订单 SC20260518')
  const second = await turn('查物流 SC20260519')
  const original = await state()
  await page.goto(first)
  await button(page, '分支回放').click()
  const input = page.getByLabel('本轮改写')
  const run = button(page, '沙盒回放')
  await input.fill('取消订单 SC20260518')
  const old = await hold(page, 'branch')
  await run.click()
  await old.ready()
  await button(page, '停止').press('Enter')
  await old.aborted()
  await expect(page.getByRole('dialog', { name: '分支回放' })).toContainText('已停止')
  await expect(input).toHaveValue('取消订单 SC20260518')
  await input.fill('查订单 SC20260519')
  await run.click()
  const outcome = page.getByRole('article', { name: '改写后' })
  await expect(outcome).toContainText('order.query SC20260519')
  await old.release()
  await expect(outcome).toContainText('order.query SC20260519')
  const pending = await hold(page, 'branch')
  await run.click()
  await pending.ready()
  await page.goto(second)
  await pending.aborted()
  await button(page, '分支回放').click()
  await pending.release()
  await expect(input).toHaveValue('查物流 SC20260519')
  await expect(page.locator('.fork-results')).toHaveCount(0)
  const saved = await state()
  expect(saved.tasks).toEqual(original.tasks)
  expect(saved.sessions).toEqual(original.sessions)
  expect(saved.orders).toEqual(original.orders)
})

test('批量沙盒遇用例变化即失效，保留模拟输入，Esc 关闭后不接收结果', async ({ page }) => {
  const { prefix, api, state } = await fixture(page)
  await page.goto(prefix + '/studio#evaluations')
  await button(page, '沙盒评估').click()
  const modal = page.getByRole('dialog', { name: '沙盒评估' })
  const run = button(page, '运行沙盒评估')
  const draft = modal.getByLabel('模拟模型回复')
  await draft.fill('保留模拟输入')
  const old = await hold(page, 'run')
  await run.click()
  await old.ready()
  const text = '新增用例 查询订单 SC20260518'
  expect(
    (
      await page.request.post(api + '/evaluations', {
        data: { agentId: 'mia', expected: 'order.query', text, id: 'new-order' },
      })
    ).ok(),
  ).toBeTruthy()
  await old.aborted()
  await expect(modal).toContainText('请重新运行')
  await expect(draft).toHaveValue('保留模拟输入')
  const before = await state()
  await run.click()
  await expect(modal).toContainText(text)
  await old.release()
  await expect(modal).toContainText(text)
  await button(page, '返回配置').click()
  const pending = await hold(page, 'run')
  await run.click()
  await pending.ready()
  await page.keyboard.press('Escape')
  await pending.aborted()
  await expect(modal).toHaveCount(0)
  await button(page, '沙盒评估').click()
  await pending.release()
  await expect(modal.getByRole('article')).toHaveCount(0)
  expect((await state()).evaluations).toEqual(before.evaluations)
})

test('回归试跑中可关闭，重开不沿用未完成的判定，正式收录期间仍锁定', async ({ page }) => {
  const { turn, state } = await fixture(page)
  await page.goto(await turn('查订单 SC20260518'))
  const before = await state()
  await button(page, '转回归用例').click()
  const modal = page.getByRole('dialog', { name: '回归验证' })
  await modal.getByLabel('预期意图').selectOption('order.query')
  const run = button(page, '沙盒试跑')
  const save = button(page, '确认加入回归')
  const old = await hold(page, 'rehearse')
  await run.click()
  await old.ready()
  await modal.getByRole('button', { name: '关闭' }).click()
  await old.aborted()
  await button(page, '转回归用例').click()
  await old.release()
  await expect(save).toBeDisabled()
  await run.click()
  await expect(save).toBeEnabled()
  expect((await state()).evaluations).toEqual(before.evaluations)
  const writing = await hold(page, 'collect')
  await save.click()
  await writing.ready()
  await page.keyboard.press('Escape')
  await expect(modal).toBeVisible()
  await expect(button(page, '停止')).toHaveCount(0)
  await writing.release()
  await expect(modal).toContainText('已加入')
  expect((await state()).tasks).toEqual(before.tasks)
})

test('英文批量评估可停止、超时重试并正确提示来源冲突', async ({ page }) => {
  await page.clock.install()
  const { prefix, state } = await fixture(page)
  const before = await state()
  await page.goto(prefix + '/studio#evaluations')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English' }).check()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await page.keyboard.press('Escape')
  await button(page, 'Sandbox evaluation').click()
  const modal = page.getByRole('dialog', { name: 'Sandbox evaluation' })
  const run = button(page, 'Run sandbox evaluation')
  await page.setViewportSize({ width: 320, height: 720 })
  const first = await hold(page, 'run')
  await run.click()
  await first.ready()
  await expect(modal).toContainText('Evaluating')
  expect(await modal.evaluate((d) => d.scrollWidth - d.clientWidth)).toBeLessThanOrEqual(1)
  await button(page, 'Stop').click()
  await first.aborted()
  await expect(modal).toContainText('Stopped')
  const pending = await hold(page, 'run')
  await run.click()
  await pending.ready()
  await first.release()
  await page.clock.fastForward(30001)
  await pending.aborted()
  await expect(modal.getByRole('alert')).toContainText('Connection timed out')
  await page.route(
    '**/evaluations/run',
    (route) =>
      route.fulfill({
        status: 409,
        json: { error: '样本、智能体或意图已变化，请刷新来源后重试。' },
      }),
    { times: 1 },
  )
  await run.click()
  await expect(modal.getByRole('alert')).toContainText('A sample, agent or intent has changed')
  await pending.release()
  await expect(modal.getByRole('alert')).toContainText('Refresh the source')
  await run.click()
  await expect(modal).toContainText('Sandbox results')
  expect((await state()).evaluations).toEqual(before.evaluations)
})

const documentBody = {
  title: '回放核对说明',
  keywords: ['回放核对说明'],
  content: '仅用于临时工作区。',
  sourceUpdatedAt: Date.now() - 8 * 86400000,
  reviewAfterDays: 7,
  publish: true,
}

test('被删除能力的错误 JSON 可以显式移除，无需清空其他模拟输入', async ({ page, baseURL }) => {
  const { api, prefix } = await fixture(page)
  const id = 'sandbox.removed'
  expect(
    (
      await page.request.post(api + '/capabilities', {
        data: {
          id,
          name: '原模拟工具',
          kind: 'http',
          risk: 'low',
          enabled: true,
          description: '',
          method: 'POST',
          timeoutMs: 3000,
          url: baseURL + '/mock-only',
        },
      })
    ).ok(),
  ).toBeTruthy()
  await page.goto(prefix + '/studio#evaluations?tab=sandbox')
  const modal = page.getByRole('dialog', { name: '沙盒评估' })
  await modal.getByLabel('模拟能力').selectOption(id)
  await modal.getByLabel('模拟行为').selectOption('success')
  await modal.getByLabel('模拟返回 JSON').fill('{')
  await modal.getByLabel('模拟模型回复').fill('另一项回复')
  await button(page, '运行沙盒评估').click()
  await expect(modal.getByRole('alert')).toContainText('JSON')
  expect((await page.request.delete(api + '/capabilities/' + id)).ok()).toBeTruthy()
  await button(page, '移除模拟配置 ' + id).click()
  await expect(modal.getByRole('alert')).toHaveCount(0)
  await expect(modal.getByLabel('模拟模型回复')).toHaveValue('另一项回复')
  const sent = page.waitForResponse('**/evaluations/run')
  await button(page, '运行沙盒评估').click()
  expect((await sent).request().postDataJSON().sandbox).toEqual({ tools: {}, model: '另一项回复' })
  await expect(modal).toContainText('沙盒结果')
})

test('知识发布、核验、下架立即清除分支、试跑、批量结果，不能用旧判定收录', async ({ page }) => {
  const { turn, api, prefix } = await fixture(page)
  const path = api + '/knowledge/tenant/documents/verify-replay'
  const changed = '知识库已更新，请重新运行。'
  await page.goto(await turn('查订单 SC20260518'))
  await button(page, '分支回放').click()
  await button(page, '沙盒回放').click()
  await expect(page.locator('.fork-results')).toBeVisible()
  expect((await page.request.put(path, { data: documentBody })).ok()).toBeTruthy()
  await expect(page.locator('.fork-review')).toContainText(changed)
  await expect(page.locator('.fork-results')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await button(page, '转回归用例').click()
  const review = page.getByRole('dialog', { name: '回归验证' })
  await review.getByLabel('预期意图').selectOption('order.query')
  await button(page, '沙盒试跑').click()
  await expect(button(page, '确认加入回归')).toBeEnabled()
  const { revision } = (await (await page.request.get(api + '/knowledge')).json()).tenant[0]
  expect((await page.request.post(path + '/verify', { data: { revision } })).ok()).toBeTruthy()
  await expect(review).toContainText(changed)
  await expect(button(page, '确认加入回归')).toBeDisabled()
  await page.goto(prefix + '/studio#evaluations?tab=sandbox')
  await button(page, '运行沙盒评估').click()
  await expect(page.locator('.sandbox-evaluation article').first()).toBeVisible()
  expect((await page.request.post(path + '/withdraw', { data: {} })).ok()).toBeTruthy()
  await expect(page.locator('.sandbox-evaluation')).toContainText(changed)
  await expect(page.locator('.sandbox-evaluation article')).toHaveCount(0)
})

test('租户窗口重新获焦后核对平台知识版本，运行前不额外读取正文', async ({ page }) => {
  const { prefix } = await fixture(page)
  const path = '/api/knowledge/platform/documents/peer-' + randomUUID()
  const reads: string[] = []
  page.on('request', (r) => {
    if (r.url().includes('/api/knowledge')) reads.push(r.url())
  })
  await page.goto(prefix + '/studio#evaluations?tab=sandbox')
  const response = page.waitForResponse('**/evaluations/run')
  await button(page, '运行沙盒评估').click()
  const version = (await response).headers()['x-servicecat-knowledge']
  expect(version).toBeTruthy()
  await expect(page.locator('.sandbox-evaluation article').first()).toBeVisible()
  expect(reads).toEqual([])
  const checked = page.waitForResponse('**/knowledge/index-version')
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  expect((await (await checked).json()).replayVersion).toBe(version)
  await expect(page.locator('.sandbox-evaluation article').first()).toBeVisible()
  reads.length = 0
  expect((await page.request.put(path, { data: documentBody })).ok()).toBeTruthy()
  try {
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(page.locator('.sandbox-evaluation')).toContainText('知识库已更新')
    expect(reads).toHaveLength(1)
    expect(reads[0]).toMatch(/\/knowledge\/index-version$/)
  } finally {
    expect((await page.request.delete(path)).ok()).toBeTruthy()
  }
})

test('纯附件轮次只显示标记，分支与批量复测前文计数一致', async ({ page }) => {
  const { state, api, prefix } = await fixture(page)
  const { id } = await (
    await page.request.post(api + '/sessions', { data: { agentId: 'mia', channel: 'chat' } })
  ).json()
  const file = { name: '仅在原会话.txt', mime: 'text/plain', url: 'data:text/plain;base64,YWJj' }
  for (const data of [{ text: '查订单 SC20260518' }, { text: '', attachments: [file] }, { text: '继续' }])
    expect((await page.request.post(api + '/sessions/' + id + '/messages', { data })).ok()).toBeTruthy()
  const anchor = (await state()).sessions[0].messages.findLast((m) => m.role === 'user')!
  await page.goto(prefix + '/studio#quality/' + anchor.id + '?tab=metrics')
  await button(page, '分支回放').click()
  const modal = page.getByRole('dialog', { name: '分支回放' })
  await modal.getByText('带入前文 · 2').click()
  await expect(modal.getByRole('listitem')).toHaveText(['查订单 SC20260518', '[附件]'])
  await expect(modal).not.toContainText(file.name)
  const response = page.waitForResponse('**/evaluations/branch')
  await button(page, '沙盒回放').click()
  expect((await (await response).json()).contextCount).toBe(2)
  expect(
    (
      await page.request.post(api + '/evaluations/collect', {
        data: {
          agentId: 'mia',
          source: { kind: 'turn', sessionId: id },
          rows: [{ id: anchor.id, text: anchor.text, expected: 'unknown' }],
        },
      })
    ).ok(),
  ).toBeTruthy()
  await page.goto(prefix + '/studio#evaluations?tab=sandbox')
  await button(page, '运行沙盒评估').click()
  await expect(page.locator('.sandbox-evaluation article').filter({ hasText: '继续' })).toContainText(
    '带入前文 2 轮',
  )
  // A legacy historical sample can outlive its source. Inject that one row
  // here without deleting the source conversation from the live fixture.
  const contextError = '原始轮次已失效或尚未完成，无法复测'
  await button(page, '返回配置').click()
  await page.route(
    '**/evaluations/run',
    async (route) => {
      const response = await route.fetch()
      const rows = await response.json()
      const sample = rows.find((r: { text: string }) => r.text === anchor.text)
      Object.assign(sample, { contextError, passed: false })
      const body = JSON.stringify(rows)
      const headers = response.headers()
      delete headers['content-encoding']
      headers['content-length'] = headers['x-servicecat-report-bytes'] = String(Buffer.byteLength(body))
      await route.fulfill({ status: response.status(), headers, body })
    },
    { times: 1 },
  )
  await button(page, '运行沙盒评估').click()
  const invalid = page.locator('.sandbox-evaluation article').filter({ hasText: '继续' })
  await expect(invalid).toContainText(contextError)
  await expect(invalid).not.toContainText('仅检查意图路由')
})

test('租户保持焦点时平台发布使已试跑的收录失效，重跑可收录且只写一次', async ({ page }) => {
  const { turn, state } = await fixture(page)
  const path = '/api/knowledge/platform/documents/before-collect-' + randomUUID()
  await page.goto(await turn('查订单 SC20260518'))
  const before = await state()
  await button(page, '转回归用例').click()
  const review = page.getByRole('dialog', { name: '回归验证' })
  await review.getByLabel('预期意图').selectOption('order.query')
  const save = button(page, '确认加入回归')
  const play = button(page, '沙盒试跑')
  for (const [header, message] of [
    ['x-servicecat-knowledge', '无法核验试跑使用的知识版本'],
    ['x-servicecat-rehearsal', '无法核验试跑来源'],
  ]) {
    await page.route(
      '**/evaluations/rehearse',
      async (route) => {
        const response = await route.fetch()
        const headers = response.headers()
        delete headers[header]
        await route.fulfill({ status: response.status(), headers, body: await response.body() })
      },
      { times: 1 },
    )
    await play.click()
    await expect(review).toContainText(message)
    await expect(save).toBeDisabled()
  }
  const rehearsed = page.waitForResponse('**/evaluations/rehearse')
  await play.click()
  const headers = (await rehearsed).headers()
  const version = headers['x-servicecat-knowledge']
  const stamp = headers['x-servicecat-rehearsal']
  expect(version).toBeTruthy()
  expect(stamp).toMatch(/^[a-f0-9]{64}$/)
  await expect(save).toBeEnabled()
  expect((await page.request.put(path, { data: documentBody })).ok()).toBeTruthy()
  try {
    const writing = page.waitForResponse('**/evaluations/collect')
    await save.click()
    const conflict = await writing
    expect(conflict.request().postDataJSON().replayVersion).toBe(version)
    expect(conflict.request().postDataJSON().rehearsalVersion).toBe(stamp)
    expect(conflict.request().postDataJSON().expectedVersion).toBe(before.workspaceHistory?.[0]?.seq ?? 0)
    expect(conflict.status()).toBe(409)
    await expect(review).toContainText('知识库已更新，请重新运行。')
    await expect(save).toBeDisabled()
    expect((await state()).evaluations).toEqual(before.evaluations)
    await play.click()
    await expect(save).toBeEnabled()
    await save.click()
    await expect(review).toContainText('已加入')
    expect((await state()).evaluations.length).toBe(before.evaluations.length + 1)
  } finally {
    expect((await page.request.delete(path)).ok()).toBeTruthy()
  }
})
