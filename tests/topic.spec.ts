import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { defaultTopic } from '../topic'

async function workspace(page: Page) {
  const password = randomUUID()
  const slug = 'topics-' + password.slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api'
  const created = await page.request.post('/api/tenants', { data: { slug, name: '主题约束验收', password } })
  expect(created.ok()).toBeTruthy()
  const post = async (path: string, data: unknown) => {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path + ' ' + response.status()).toBe(true)
    return response.json()
  }
  const state = async () => (await (await page.request.get(api + '/state')).json()) as State
  await post('/auth/login', { name: 'admin', password })
  return { root, post, state }
}

test('智能体主题约束仅办理已选子树，混合诉求、连续偏离和主动换题可在会话及轮次复核', async ({ page }) => {
  const { root, post, state } = await workspace(page)
  const child = (await state()).rules.find((r) => r.type === 'logistics.query')!
  await post('/rules', { ...child, parentId: 'order.query' })
  await page.goto(root + '/studio#agents')
  await page.getByRole('button', { name: '配置', exact: true }).click()
  const editor = page.getByRole('dialog', { name: '智能体配置' })
  const button = (name: string) => editor.getByRole('button', { name, exact: true })
  const check = (name: string) => editor.getByRole('checkbox', { name, exact: true })
  const save = button('保存智能体')
  await button('主题约束').click()
  await editor.getByRole('switch', { name: '启用主题约束' }).click()
  await expect(save).toBeDisabled()
  await check('物流查询').check()
  await expect(check('订单查询')).toBeDisabled()
  await button('移除主题 物流查询').click()
  await check('订单查询').check()
  await expect(check('物流查询')).toBeDisabled()
  const search = editor.getByLabel('搜索意图或关键词')
  await search.fill('保修')
  await check('知识咨询').check()
  await search.press('Enter')
  await expect(save).toBeEnabled()
  const limit = editor.getByLabel('引导轮次', { exact: true })
  await limit.fill('11')
  await expect(save).toBeDisabled()
  await limit.fill('2')
  const boundary = editor.getByRole('textbox', { name: '边界话术' })
  await boundary.fill('仅限')
  await button('边界话术 · 插入 {topic}').click()
  await expect(boundary).toHaveValue('仅限{topic}')
  await editor.getByRole('textbox', { name: '引导话术' }).fill('请继续{topic}')
  await editor.getByLabel('预览主题').selectOption('knowledge.query')
  await expect(editor.locator('.topic-preview')).toContainText('请继续知识咨询')
  await save.click()
  await expect(editor).not.toBeVisible()
  await expect(page.locator('.st-agent-main')).toContainText('订单查询 · 知识咨询')
  const config = (await state()).agents[0].topic
  expect(config).toEqual({
    enabled: true,
    roots: ['order.query', 'knowledge.query'],
    redirectAfter: 2,
    boundary: '仅限{topic}',
    redirect: '请继续{topic}',
  })
  const { id } = await post('/sessions', { agentId: 'mia', name: '主题验证' })
  await page.goto(root + '/studio#sessions/' + id)
  const input = page.locator('.composer textarea')
  const panel = page.locator('.inspector .topic-diagnosis')
  const send = async (text: string, action: string) => {
    await input.fill(text)
    const response = page.waitForResponse('**/api/sessions/' + id + '/messages')
    await input.press('Enter')
    expect((await response).ok()).toBeTruthy()
    await expect(input).toHaveValue('')
    await expect(panel).toHaveAttribute('data-action', action)
  }
  await send('查物流 SC20260519', 'allow')
  await expect(panel).toContainText('会话主题 · 订单查询')
  await send('查询订单 SC20260519，营业时间', 'filter')
  await expect(panel).toContainText('未办理的意图 · 知识咨询')
  await send('营业时间', 'boundary')
  await expect(panel).toContainText('连续偏离 1 轮')
  await expect(page.locator('.transcript')).toContainText('仅限订单查询')
  await send('明天会下雨吗', 'redirect')
  await expect(page.locator('.transcript')).toContainText('请继续订单查询')
  await expect(panel).toContainText('连续偏离 2 轮')
  const snapshot = await state()
  const session = snapshot.sessions.find((s) => s.id === id)!
  const last = session.intents.at(-1)!
  expect(last.topic).toMatchObject({ rootId: 'order.query', drift: 2, action: 'redirect' })
  expect(
    snapshot.tasks
      .filter((job) => job.sessionId === id)
      .map((job) => job.capabilityId)
      .sort(),
  ).toEqual(['logistics.query', 'order.query'])
  await send('换个话题，营业时间', 'allow')
  await expect(panel).toContainText('会话主题 · 知识咨询')
  await expect(panel).not.toContainText('连续偏离')
  await send('停止', 'closed')
  await send('查物流 SC20260519', 'allow')
  await expect(panel).toContainText('会话主题 · 订单查询')
  await page.goto(root + '/studio#quality/' + last.messageId + '?tab=metrics')
  const verdict = page.locator('.tm-node .topic-diagnosis')
  await expect(verdict).toContainText('会话主题 · 订单查询')
  await expect(verdict).toContainText('已引导回到主题')
  await expect(verdict).toContainText('连续偏离 2 轮')
})

test('英文手机上停用主题约束，保留上次有效配置并能继续编辑', async ({ page }) => {
  const { root, post, state } = await workspace(page)
  const agent = (await state()).agents[0]
  const topic = { ...defaultTopic, enabled: true, roots: ['order.query'], redirectAfter: 3 }
  await post('/agents', { ...agent, topic })
  await page.goto(root + '/studio#agents')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English' }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  const edit = async () => {
    await page.getByRole('button', { name: 'Configure', exact: true }).click()
    await page.getByRole('button', { name: 'Topic limits', exact: true }).click()
  }
  await edit()
  const dialog = page.getByRole('dialog', { name: 'Agent settings' })
  const toggle = dialog.getByRole('switch', { name: 'Limit conversation topics' })
  const limit = dialog.getByLabel('Redirect threshold')
  await expect(toggle).toBeChecked()
  await expect(limit).toHaveValue('3')
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await toggle.click()
  await dialog.getByRole('button', { name: 'Save agent' }).click()
  await expect(dialog).toHaveCount(0)
  expect((await state()).agents[0].topic).toEqual({ ...topic, enabled: false })
  await page.reload()
  await edit()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(dialog.getByRole('checkbox', { name: '订单查询' })).toBeChecked()
  await expect(limit).toHaveValue('3')
})

test('引导模板可编辑，模拟待补信息与真实连续偏离、回归后的回复一致', async ({ page }) => {
  const { root, post, state } = await workspace(page)
  await page.goto(root + '/studio#agents')
  await page.getByRole('button', { name: '配置', exact: true }).click()
  const editor = page.getByRole('dialog', { name: '智能体配置' })
  const button = (name: string) => editor.getByRole('button', { name, exact: true })
  await button('主题约束').click()
  await editor.getByRole('switch', { name: '启用主题约束' }).click()
  await editor.getByRole('checkbox', { name: '订单查询' }).check()
  await button('安抚引导').click()
  await expect(button('安抚引导')).toHaveAttribute('aria-pressed', 'true')
  const pending = editor.getByRole('combobox', { name: '模拟待补信息' })
  await pending.selectOption('address')
  const preview = editor.locator('.topic-preview')
  await expect(preview).toContainText('请提供新的收货地址。')
  await pending.selectOption('choice')
  await expect(preview).toContainText('请明确您想先办理哪一项业务。')
  await pending.selectOption('orderId')
  await editor.getByRole('textbox', { name: '引导话术' }).fill('继续{topic}。')
  await button('引导话术 · 插入 {next}').click()
  const expected = '继续订单查询。请提供订单号。'
  await expect(preview).toContainText(expected)
  await button('保存智能体').click()
  await expect(editor).toHaveCount(0)
  const { id } = await post('/sessions', { agentId: 'mia' })
  const send = (text: string) => post('/sessions/' + id + '/messages', { text })
  const session = async () => (await state()).sessions.find((s) => s.id === id)!
  await send('查订单')
  await send('天气如何')
  await send('讲个故事')
  expect((await session()).messages.at(-1)?.text).toBe(expected)
  await send('SC20260519')
  expect((await session()).intents.at(-1)?.topic?.drift).toBe(0)
  await send('讲个故事')
  expect((await session()).messages.at(-1)?.text).toBe(
    '我理解您的顾虑。我们先一起处理订单查询。请告诉我您想办理什么业务。',
  )
})
