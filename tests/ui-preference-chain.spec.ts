import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { PreferenceBoard } from '../preference'

// Only credentials and the empty workspace are fixtures. Populate the entire evaluation through the UI.
async function workspace(page: Page, ids: number[]) {
  const password = randomUUID(),
    slug = 'pref-ui-' + password.slice(0, 8)
  const root = '/t/' + slug
  const route = root + '/studio#evaluations?tab=evidence'
  const setup = async (path: string, data: object) => {
    const res = await page.request.post(path, { data })
    expect(res.ok(), path).toBe(true)
  }
  await setup('/api/tenants', { slug, name: '排序发布联测', password })
  await setup(root + '/api/auth/login', { name: 'admin', password })
  await page.goto(route)
  for (const run of ['一组', '二组']) {
    const rows = ids.map((n, i) => ({
      sampleId: 'ship-' + n,
      userText: '订单' + n + '什么时候发货',
      reply: (run === '一组') === (i % 2 === 0) ? '将在明天发货' : '我们会尽快安排',
    }))
    await page.locator('.page-head').getByRole('button', { name: '导入数据', exact: true }).click()
    const modal = page.getByRole('dialog', { name: '导入数据' })
    await modal.getByLabel('评测批次').fill(run)
    await modal.getByLabel('粘贴数据').fill(JSON.stringify(rows))
    await modal.getByRole('button', { name: '预览解析' }).click()
    await modal.getByRole('button', { name: '确认导入' }).click()
    await expect(modal).toHaveCount(0)
    await expect(page.getByLabel(run === '一组' ? '基准批次' : '对比批次', { exact: true })).toHaveValue(run)
  }
  await expect(page.locator('.ev-tabs')).toContainText('已配对 ' + ids.length)
  await page.locator('.er-bar').getByRole('button', { name: '评测规则' }).click()
  const dialog = page.getByRole('dialog', { name: '评测规则' })
  for (const [name, value] of [
    ['明确时间', '明天'],
    ['承诺处理', '安排'],
  ]) {
    await dialog.getByRole('button', { name: '添加检查项' }).click()
    const item = dialog.locator('.rc-check').last()
    await item.getByLabel('检查项名称').fill(name)
    await item.getByLabel('检查方式').selectOption('includes')
    await item.getByLabel('检查内容').fill(value)
  }
  await dialog.getByLabel('修改原因').fill('比较发货时限和处理承诺')
  await dialog.getByRole('button', { name: '发布新版本' }).click()
  await expect(dialog.getByRole('status')).toHaveText('新版本已发布')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  return { root, route, setup }
}

function lab(page: Page) {
  const panel = page.locator('.pl-lab')
  const button = (name: string) => panel.getByRole('button', { name, exact: true })
  const exchange = async (
    suffix: string,
    action: () => Promise<unknown>,
    status = 200,
  ): Promise<PreferenceBoard> => {
    const [res] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().endsWith('/api/evidence/preference' + suffix) && r.request().method() === 'POST',
      ),
      action(),
    ])
    expect(res.status()).toBe(status)
    return res.json()
  }
  const open = () =>
    exchange('', () => page.locator('.ev-tabs').getByRole('button', { name: '偏好对齐' }).click())
  const vote = (choice: string, status = 200) => exchange('/vote', () => button(choice).click(), status)
  const train = () => exchange('/train', () => button('训练并验证').click())
  const release = async (name: string) => {
    await button(name).click()
    const dialog = page.getByRole('dialog', { name: name === '停用建议' ? name : '发布排序建议' })
    const result = await exchange('/release', () => dialog.getByRole('button', { name: '确认变更' }).click())
    await expect(dialog).toHaveCount(0)
    return result
  }
  return { open, panel, button, vote, train, release }
}

test('运营纠正留出题后重训，管理员发布并恢复排序，未投票者主动揭示建议', async ({
  page,
  browser,
  baseURL,
}) => {
  // Stable question split: three training prompts and two holdouts.
  const ids = [1, 2, 3, 11, 13]
  const { root, route, setup } = await workspace(page, ids)
  const name = '运营甲',
    password = randomUUID()
  await setup(root + '/api/auth/users', { name, password, role: 'operator' })
  const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
  try {
    const op = await context.newPage()
    await op.goto(route)
    await op.getByLabel('账户名', { exact: true }).fill(name)
    await op.getByLabel('密码', { exact: true }).fill(password)
    await op.getByRole('button', { name: '登录', exact: true }).click()
    const reviewer = lab(op)
    expect((await reviewer.open()).votes).toEqual([])
    const { panel, button } = reviewer
    for (const [i, choice] of ['A 更好', 'B 更好', 'A 更好', 'B 更好', 'B 更好'].entries()) {
      await expect(panel.locator('.pl-question h3')).toHaveText('订单' + ids[i] + '什么时候发货')
      await reviewer.vote(choice)
      await expect(panel).toContainText('我的进度 ' + (i + 1) + ' / 5')
    }
    await panel.getByLabel('最少训练题').fill('3')
    await panel.getByLabel('最少验证题').fill('2')
    await panel.getByLabel('最低一致率').fill('100')
    const failed = await reviewer.train()
    expect(failed.models[0]).toMatchObject({ train: 3, test: 2, accuracy: 50, eligible: false, baseline: 0 })
    await expect(panel.locator('.pl-model-row')).toContainText('未达标')
    await panel.getByLabel('偏好理由').fill('答复明确了发货日期')
    const corrected = await reviewer.vote('A 更好')
    expect(corrected.votes).toHaveLength(5)
    expect(corrected.votes[0]).toMatchObject({ choice: 'a', reason: '答复明确了发货日期' })
    const pass = await reviewer.train()
    expect(pass.models[0]).toMatchObject({ accuracy: 100, eligible: true, active: false, author: name })
    await expect(panel.locator('.pl-model-row').first()).toContainText('可发布')
    await expect(button('发布排序建议')).toHaveCount(0)
    const admin = lab(page)
    expect((await admin.open()).models.map((m) => m.id)).toEqual(pass.models.map((m) => m.id))
    await expect(admin.panel).toContainText('我的进度 0 / 5')
    const live = await admin.release('发布排序建议')
    expect(live.models[0]).toMatchObject({ id: pass.models[0].id, active: true, activatedBy: 'admin' })
    await expect(admin.panel.getByText('排序建议 · A 更好')).toHaveCount(0)
    await admin.button('查看排序建议').click()
    await expect(admin.panel).toContainText('排序建议 · A 更好')
    await admin.panel.getByTitle('下一题').click()
    await expect(admin.panel.getByText('排序建议 · B 更好')).toHaveCount(0)
    await admin.button('查看排序建议').click()
    await expect(admin.panel).toContainText('排序建议 · B 更好')
    expect((await admin.release('停用建议')).choices).toEqual({})
    expect((await admin.release('恢复此模型')).models[0].active).toBe(true)
    await op.reload()
    await reviewer.open()
    await expect(panel).toContainText('排序建议 · A 更好')
    await expect(panel.locator('.pl-model-row').first()).toContainText('使用中')
    await expect(button('停用建议')).toHaveCount(0)
  } finally {
    await context.close()
  }
})

test('同一评审的两个窗口发生冲突后重新加载，交换批次及改判均仅保留一票', async ({ page }) => {
  const { route } = await workspace(page, [1])
  const other = await page.context().newPage()
  try {
    await other.goto(route)
    const a = lab(page),
      b = lab(other)
    await a.open()
    await b.open()
    await a.panel.getByLabel('偏好理由').fill('提供预计时间')
    const first = await a.vote('A 更好')
    await b.vote('B 更好', 409)
    await expect(b.panel.getByRole('alert')).toContainText('偏好或样本已更新')
    await b.button('重新加载').click()
    await expect(b.button('A 更好')).toHaveAttribute('aria-pressed', 'true')
    await expect(b.panel).toContainText('提供预计时间')
    await other.getByTitle('交换基准与对比').click()
    await expect(other.getByLabel('基准批次', { exact: true })).toHaveValue('二组')
    const reversed = await b.open()
    expect(reversed.votes).toEqual([
      { ...first.votes[0], a: first.votes[0].b, b: first.votes[0].a, choice: 'b' },
    ])
    await expect(b.button('B 更好')).toHaveAttribute('aria-pressed', 'true')
    await expect(b.button('B 更好')).toContainText('明天发货')
    await b.panel.getByLabel('偏好理由').fill('两条都需核实')
    for (const [label, choice] of [
      ['同样好', 'tie'],
      ['都不合格', 'neither'],
    ]) {
      const board = await b.vote(label)
      expect(board).toMatchObject({ train: 0, test: 0, excluded: 1 })
      expect(board.votes).toHaveLength(1)
      expect(board.votes[0]).toMatchObject({ choice, reason: '两条都需核实' })
      await expect(b.button(label)).toHaveAttribute('aria-pressed', 'true')
    }
    await page.reload()
    const saved = await a.open()
    expect(saved.votes).toHaveLength(1)
    expect(saved.votes[0].choice).toBe('neither')
    await a.panel.locator('.pl-metrics summary').click()
    await expect(a.panel.locator('.pl-metrics p')).toContainText('都不合格 1')
    await expect(a.panel.locator('.pl-metrics p')).toContainText('同样好 0')
  } finally {
    await other.close()
  }
})
