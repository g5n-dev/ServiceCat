import { randomUUID } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import type { Session, State } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test('工作台创建和消息提交收到损坏响应，重试不重复建会话、消息或审批', async ({ page, request }) => {
  const name = '工单' + randomUUID()
  const getState = async (): Promise<State> => (await request.get('/api/state')).json()
  const dropReply = async (path: string) =>
    page.route(
      '**/api/' + path,
      async (route) => {
        const upstream = await route.fetch()
        expect(upstream.ok()).toBeTruthy()
        await route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":' })
      },
      { times: 1 },
    )
  await page.goto('/studio#sessions')
  await button(page, '新建会话').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('访客名称').fill(name)
  await dropReply('sessions')
  await button(page, '开始会话').click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(dialog.getByLabel('访客名称')).toHaveValue(name)
  await button(page, '开始会话').click()
  await expect(dialog).not.toBeVisible()
  const created = (await getState()).sessions.filter((s) => s.name === name)
  expect(created).toHaveLength(1)
  const path = 'sessions/' + created[0].id
  try {
    await expect(page).toHaveURL(new RegExp('#' + path + '$'))
    const input = page.locator('.composer textarea')
    const text = '帮我取消订单 SC20260518'
    await input.fill(text)
    await dropReply(path + '/messages')
    await input.press('Enter')
    await expect(button(page, '重试发送')).toBeVisible()
    const badge = page.locator('.session-item.selected .session-draft')
    await expect(badge).toHaveText('送达未确认')
    await expect(page.locator('.send-error > span')).toHaveCSS('animation-name', 'none')
    await expect(input).toHaveValue(text)
    await button(page, '重试发送').click()
    await expect(input).toBeEmpty()
    await expect(badge).toHaveCount(0)
    await expect(page.locator('.approve')).toHaveCount(1)
    const state = await getState()
    expect(state.tasks.filter((t) => t.sessionId === created[0].id)).toHaveLength(1)
    expect(
      state.sessions.find((s) => s.id === created[0].id)?.messages.filter((m) => m.role === 'user'),
    ).toHaveLength(1)
    await button(page, '会话操作').click()
    await button(page, '结束会话').click()
    await button(page, '取消').click()
    await expect(input).toBeEditable()
    await button(page, '会话操作').click()
    await button(page, '结束会话').click()
    await button(page, '确认结束').click()
    await expect(page.locator('.inactive')).toContainText('会话已结束')
  } finally {
    const session = (await getState()).sessions.find((s) => s.id === created[0].id)
    if (session?.status !== 'ended') await request.post('/api/' + path + '/end', { data: {} })
  }
})

test('搜索历史消息准确定位，链接只带编号，回退恢复上下文，失效链接可恢复', async ({ page, request }) => {
  const s: Session = await (
    await request.post('/api/sessions', { data: { agentId: 'mia', name: '消息定位' } })
  ).json()
  const path = '/api/sessions/' + s.id
  const term = '记录' + randomUUID().slice(0, 8)
  try {
    await request.post(path + '/takeover', { data: {} })
    for (let i = 0; i < 22; i++)
      await request.post(path + '/messages', {
        data: { text: i === 2 ? '申请记录 · ' + term : '其他历史消息 ' + i },
      })
    await page.goto('/studio#voice')
    const draft = page.locator('.voice-footer form input')
    await draft.fill('待会再说')
    await page.keyboard.press('Control+k')
    const field = page.getByRole('dialog').getByRole('textbox')
    await field.fill(term)
    await expect(page.locator('.command .message-hit')).toContainText(term)
    await field.press('Enter')
    const match = page.locator('.transcript [data-match] .bubble')
    await expect(match).toContainText(term)
    await expect(match).toBeInViewport()
    await expect(page).toHaveURL(new RegExp('#sessions/' + s.id + '[?]message='))
    expect(decodeURI(page.url())).not.toContain(term)
    await button(page, '返回上一页').click()
    await expect(draft).toHaveValue('待会再说')
    await page.goForward()
    await expect(match).toBeInViewport()
    await page.reload()
    await expect(match).toBeInViewport()
    await button(page, '查看完整会话').click()
    await expect(page).toHaveURL(new RegExp('#sessions/' + s.id + '$'))
    await expect(page.locator('.bubble').last()).toBeInViewport()
    await page.goto('/studio#sessions/' + s.id + '?message=missing')
    await expect(page.getByText('未找到此消息')).toBeVisible()
    await button(page, '查看完整会话').click()
    await expect(page.locator('.bubble').last()).toBeInViewport()
  } finally {
    await request.post(path + '/end', { data: {} })
  }
})

test('窄屏失效会话入口可返回列表，筛选清空后能继续，返回不产生循环', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 726 })
  await page.goto('/studio#sessions/nonexistent')
  await expect(page.getByText('未找到此会话')).toBeVisible()
  await button(page, '返回会话列表').click()
  const search = page.getByLabel('搜索会话')
  await search.fill('无匹配' + randomUUID())
  await button(page, '清除筛选').click()
  await expect(search).toBeEmpty()
  await page.locator('.filters').getByRole('button', { name: 'AI 接待' }).click()
  await expect(page).toHaveURL(/#sessions\?tab=active$/)
  await page.locator('.session-item').first().click()
  await expect(page.locator('.conversation')).toBeVisible()
  await button(page, '会话列表').click()
  await expect(page).toHaveURL(/#sessions\?tab=active$/)
  await button(page, '返回上一页').click()
  await expect(page).toHaveURL(/#sessions$/)
  await expect(search).toBeVisible()
})

test('选中的会话不符合列表筛选时提供原地恢复入口', async ({ page }) => {
  await page.goto('/studio#sessions/SC-8216')
  const input = page.locator('.composer textarea')
  await input.fill('客户草稿')
  await page.getByLabel('搜索会话').fill('无匹配' + randomUUID())
  await expect(page.getByText('当前会话不在筛选结果中')).toBeVisible()
  await button(page, '清除筛选').click()
  await expect(page.locator('.session-item.selected')).toHaveCount(1)
  await expect(input).toHaveValue('客户草稿')
})
