import { expect, test, type Page } from '@playwright/test'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test('页面链接可复制，工作台返回保持访问顺序，直达二级页只回模块首页', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (value: string) => {
          document.body.dataset.copied = value
        },
      },
    })
  })
  await page.goto('/studio#voice?tab=interruptions')
  const back = button(page, '返回上一页')
  await expect(back).toBeEnabled()
  await button(page, '复制页面链接').click()
  await expect(page.locator('body')).toHaveAttribute('data-copied', page.url())
  await back.click()
  await expect(page).toHaveURL(/#voice$/)
  await expect(back).toBeDisabled()
  await button(page, '企业知识').click()
  const search = page.getByPlaceholder('搜索标题、正文或关键词')
  await search.fill('草稿测试A')
  await button(page, '模型接入').click()
  await button(page, '语音识别').first().click()
  await expect(page).toHaveURL(/#models\?tab=asr$/)
  await back.click()
  await expect(page).toHaveURL(/#models$/)
  await page.goBack()
  await expect(search).toHaveValue('草稿测试A')
  await page.goForward()
  await expect(page).toHaveURL(/#models$/)
  await page.reload()
  await back.click()
  await expect(page).toHaveURL(/#knowledge$/)
  await expect(search).toBeEmpty()
})

test('命令搜索子菜单，切页返回保留打断设置、滚动位置和语音草稿', async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 620 })
  await page.goto('/studio#voice')
  const input = page.getByPlaceholder('也可以输入文字与智能体对话')
  await input.fill('只放内存的草稿')
  await button(page, '关闭自动朗读').click()
  await page.keyboard.press('Control+k')
  const q = page.getByPlaceholder('搜索页面、客户、消息或智能体')
  await q.fill('打断控制')
  await q.press('Enter')
  await expect(page).toHaveURL(/#voice\?tab=interruptions$/)
  const threshold = page.getByRole('slider', { name: '起话阈值' })
  await threshold.fill('0.093')
  await expect(button(page, '保存设置')).toBeEnabled()
  const panel = page.locator('.page.ip')
  await panel.evaluate((el) => (el.scrollTop = 170))
  await expect.poll(() => panel.evaluate((el) => el.scrollTop)).toBe(170)
  await button(page, '策略管理').click()
  await expect(page).toHaveURL(/#policies$/)
  await button(page, '返回上一页').click()
  await expect(threshold).toHaveValue('0.093')
  await expect.poll(() => panel.evaluate((el) => el.scrollTop)).toBe(170)
  await page.goBack()
  await expect(input).toHaveValue('只放内存的草稿')
  await expect(button(page, '开启自动朗读')).toBeVisible()
  expect(
    await page.evaluate(() => JSON.stringify([history.state, localStorage, sessionStorage])),
  ).not.toContain('只放内存的草稿')
})

test('会话切出再返回，保留本次语音对话且不开麦、不重放', async ({ page, request }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined })
    navigator.mediaDevices.getUserMedia = async () => {
      document.body.dataset.mic = 'requested'
      throw new Error('Unexpected microphone request')
    }
  })
  await page.goto('/studio#voice')
  await button(page, '关闭自动朗读').click()
  const input = page.getByPlaceholder('也可以输入文字与智能体对话')
  await input.fill('查昨天的订单')
  const created = page.waitForResponse(
    (r) => r.url().endsWith('/api/sessions') && r.request().method() === 'POST',
  )
  await input.press('Enter')
  const { id } = await (await created).json()
  try {
    await expect(page.locator('.caption.user').last()).toContainText('查昨天的订单')
    for (const width of [320, 390, 1440]) {
      await page.setViewportSize({ width, height: 800 })
      await button(page, '复制页面链接').click({ timeout: 2500 })
      const manual = page.getByRole('dialog').getByRole('textbox')
      await expect(manual).toHaveValue(page.url() + '/' + id)
      await expect(manual).toBeInViewport()
      await page.keyboard.press('Escape')
      expect(
        await page.locator('.topbar').evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1)
    }
    await button(page, '查看会话').click()
    await expect(page).toHaveURL(new RegExp('#sessions/' + id + '$'))
    await button(page, '返回上一页').click()
    await expect(page.locator('.caption.user').last()).toContainText('查昨天的订单')
    await expect(button(page, '打开麦克风')).toBeVisible()
    await expect(page.locator('body')).not.toHaveAttribute('data-mic', 'requested')
    await expect(button(page, '开启自动朗读')).toBeVisible()
  } finally {
    await request.post('/api/sessions/' + id + '/end', { data: {} })
  }
})

test('首次事件流握手返回 503 后自动恢复，窄屏可以切页并返回', async ({ page }) => {
  let attempts = 0
  await page.route('**/api/events', (route) =>
    ++attempts === 1 ? route.fulfill({ status: 503, body: '' }) : route.continue(),
  )
  await page.setViewportSize({ width: 320, height: 680 })
  await page.goto('/studio#voice')
  await expect(button(page, '开始对话')).toBeVisible({ timeout: 10000 })
  expect(attempts).toBeGreaterThanOrEqual(2)
  await button(page, '打开导航').click()
  await button(page, '策略管理').click()
  await expect(page).toHaveURL(/#policies$/)
  await button(page, '返回上一页').click()
  await expect(page).toHaveURL(/#voice$/)
  expect(await page.locator('.topbar').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(
    1,
  )
})

test('返回卡片设计与流程编排恢复未保存内容、选择和撤销记录', async ({ page }) => {
  await page.goto('/studio#cards/logistics.query')
  await page.locator('.cd-preview .rc-title').click()
  const title = page.getByLabel('标题', { exact: true })
  await title.fill('此标题没有发布')
  await button(page, '流程编排').click()
  await button(page, '流程设置').click()
  const name = page.getByLabel('流程名称')
  const original = await name.inputValue()
  await name.fill('此流程没有保存')
  await button(page, '语音交互').click()
  await expect(page).toHaveURL(/#voice$/)
  await button(page, '返回上一页').click()
  await expect(name).toHaveValue('此流程没有保存')
  await button(page, '撤销').click()
  await button(page, '流程设置').click()
  await expect(name).toHaveValue(original)
  await page.goBack()
  await expect(title).toHaveValue('此标题没有发布')
  await button(page, '撤销').click()
  await expect(page.locator('.cd-preview .rc-title')).toContainText('顺丰速运')
})

test('切换界面语言时保留草稿，英文导航和搜索可用，返回后可继续输入', async ({ page }) => {
  await page.goto('/studio#voice')
  const draft = page.locator('.voice-footer form input')
  await draft.fill('语音识别')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English' }).check()
  await page.keyboard.press('Escape')
  await expect(page).toHaveTitle('Voice · ServiceCat')
  await expect(button(page, 'Start call')).toBeVisible()
  await expect(draft).toHaveValue('语音识别')
  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog').getByRole('textbox')
  await search.fill('interruptions')
  await search.press('Enter')
  await expect(page.getByRole('heading', { name: 'Interruptions', exact: true })).toBeVisible()
  await expect(page.getByRole('slider', { name: 'Speech threshold' })).toBeVisible()
  await button(page, 'Go back').click()
  await expect(draft).toHaveValue('语音识别')
  await button(page, 'Appearance & language').click()
  await page.getByRole('radio', { name: '简体中文' }).check()
  await page.keyboard.press('Escape')
  await expect(button(page, '开始对话')).toBeVisible()
  await expect(draft).toHaveValue('语音识别')
})
