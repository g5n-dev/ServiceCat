import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { defaultTopic, topicPresets } from '../topic'
import { newWorkspace } from './commitFixture'

async function workspace(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const post = async (path: string, data: object) => {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path + ' ' + response.status()).toBeTruthy()
    return response.json()
  }
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const agent = (await state()).agents[0]
  const editor = page.getByRole('dialog', { name: '智能体配置' })
  const button = (name: string) => editor.getByRole('button', { name, exact: true })
  const open = async () => {
    await page.goto(prefix + '/studio#agents/' + agent.id)
    await button('主题约束').click()
  }
  function group(name: string) {
    const action = (label: string) => button(name + ' · ' + label)
    const option = (i: number) => action('第 ' + i + ' 条')
    const field = editor.getByRole('textbox', { name, exact: true })
    const selected = async (i: number, text: string) => {
      await expect(option(i)).toHaveAttribute('aria-pressed', 'true')
      await expect(field).toHaveValue(text)
    }
    return { action, option, field, selected }
  }
  const save = async () => {
    await button('保存智能体').click()
    await expect(editor).toHaveCount(0)
    return (await state()).agents.find((a) => a.id === agent.id)?.topic
  }
  const start = async () => {
    const { id } = await post('/sessions', { agentId: agent.id })
    const send = (text: string) => post('/sessions/' + id + '/messages', { text })
    const session = async () => (await state()).sessions.find((s) => s.id === id)!
    return { send, session }
  }
  return {
    prefix,
    agent,
    post,
    state,
    editor,
    button,
    open,
    save,
    start,
    boundary: group('边界话术'),
    redirect: group('引导话术'),
  }
}

test('边界与引导分别排序、预览及轮换，轮次保留实际话术编号', async ({ page }) => {
  const { prefix, editor, open, save, state, start, boundary, redirect, button } = await workspace(page)
  await open()
  await editor.getByRole('switch', { name: '启用主题约束' }).click()
  await editor.getByRole('checkbox', { name: '订单查询' }).check()
  await editor.getByLabel('引导轮次', { exact: true }).fill('4')
  const b1 = '这里负责{topic}。{next}'
  const b2 = topicPresets[0].boundary
  const b3 = '可以继续咨询{topic}。{next}'
  const r1 = '请回到{topic}。{next}'
  const r2 = topicPresets[1].redirect
  await boundary.field.fill(b1)
  await redirect.field.fill(r1)
  await boundary.action('加入简短引导').click()
  await boundary.selected(2, b2)
  await boundary.action('新增').click()
  await expect(boundary.option(3)).toHaveAttribute('aria-pressed', 'true')
  await boundary.field.fill('  ')
  await expect(button('保存智能体')).toBeDisabled()
  await boundary.field.fill('  ' + b2 + ' ')
  await expect(button('保存智能体')).toBeDisabled()
  await expect(editor.getByRole('alert')).toContainText('同组话术不能重复')
  await boundary.field.fill(b3)
  await redirect.action('加入安抚引导').click()
  await redirect.selected(2, r2)
  await boundary.selected(3, b3)
  await boundary.option(1).click()
  await boundary.action('下移').click()
  await boundary.selected(2, b1)
  await redirect.action('上移').click()
  await redirect.selected(1, r2)
  await editor.getByRole('combobox', { name: '模拟待补信息' }).selectOption('orderId')
  const preview = editor.locator('.topic-preview')
  await expect(preview).toContainText('这里负责订单查询。请提供订单号。')
  await expect(preview).toContainText('别着急，我会陪您继续处理订单查询。请提供订单号。')
  await redirect.option(2).click()
  await expect(preview).toContainText('请回到订单查询。请提供订单号。')
  await expect(preview).not.toContainText('别着急')
  await expect(preview).toContainText('这里负责订单查询。请提供订单号。')
  expect(await save()).toEqual({
    enabled: true,
    roots: ['order.query'],
    redirectAfter: 4,
    boundary: b2,
    boundaryVariants: [b1, b3],
    redirect: r2,
    redirectVariants: [r1],
  })
  await page.reload()
  await open()
  await boundary.option(2).click()
  await boundary.selected(2, b1)
  await redirect.option(2).click()
  await redirect.selected(2, r1)
  await button('取消').click()

  const { send, session } = await start()
  await send('查订单')
  for (const question of ['天气如何', '讲个故事', '现在几点', '今天星期几', '明天会下雨吗', '推荐一部电影'])
    await send(question)
  const snapshot = await session()
  const offTopic = snapshot.intents.filter((i) => i.topic?.drift)
  expect(offTopic).toHaveLength(6)
  const answers = [
    '我可以帮您处理订单查询。请提供订单号。',
    '这里负责订单查询。请提供订单号。',
    '可以继续咨询订单查询。请提供订单号。',
    '别着急，我会陪您继续处理订单查询。请提供订单号。如果需要其他帮助，可以说“换个话题”或转人工。',
    '请回到订单查询。请提供订单号。',
  ]
  for (const [i, intent] of offTopic.entries()) {
    const index = i < 3 ? i + 1 : 1 + ((i - 3) % 2)
    expect(intent.topic).toMatchObject({
      drift: i + 1,
      action: i < 3 ? 'boundary' : 'redirect',
      variant: { index, total: i < 3 ? 3 : 2 },
    })
    expect(snapshot.messages.find((m) => m.turnId === intent.messageId && m.role === 'assistant')?.text).toBe(
      answers[i === 5 ? 3 : i],
    )
  }
  expect((await state()).tasks.filter((t) => t.sessionId === snapshot.id)).toHaveLength(0)
  // Returning to the topic resets drift. Each group keeps its own rotation.
  await send('SC20260519')
  await send('讲个故事')
  await send('查订单 SC20260519')
  await send('天气如何')
  expect((await session()).intents.at(-1)?.topic).toMatchObject({
    drift: 1,
    action: 'boundary',
    variant: { index: 2, total: 3 },
  })
  for (const [intent, label] of [
    [offTopic[1], '边界话术 · 2/3'],
    [offTopic[3], '引导话术 · 1/2'],
  ] as const) {
    await page.goto(prefix + '/studio#quality/' + intent.messageId + '?tab=metrics')
    await expect(page.locator('.tm-node')).toContainText(label)
  }
})

test('窄屏删除候选后正确选中相邻话术，恢复单条配置后不再记录候选序号', async ({ page }) => {
  const { agent, post, editor, open, save, start, boundary, redirect } = await workspace(page)
  const config = {
    ...defaultTopic,
    enabled: true,
    roots: ['order.query'],
    boundary: '边界甲',
    redirect: '引导甲',
  }
  await post('/agents', {
    ...agent,
    topic: { ...config, boundaryVariants: ['边界乙', '边界丙'], redirectVariants: ['引导乙'] },
  })
  await page.setViewportSize({ width: 320, height: 568 })
  await open()
  await boundary.option(2).click()
  await boundary.action('删除').click()
  await boundary.selected(2, '边界丙')
  await redirect.option(1).click()
  await redirect.action('删除').click()
  await expect(redirect.field).toHaveValue('引导乙')
  await boundary.action('删除').click()
  await expect(boundary.field).toHaveValue('边界甲')
  await expect(boundary.option(2)).toHaveCount(0)
  await expect(boundary.action('删除')).toBeDisabled()
  await expect(redirect.action('删除')).toBeDisabled()
  expect(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  expect(await save()).toEqual({ ...config, redirect: '引导乙', boundaryVariants: [], redirectVariants: [] })
  const { send, session } = await start()
  await send('查订单')
  await send('讲个故事')
  await send('天气如何')
  const snapshot = await session()
  expect(
    snapshot.messages
      .filter((m) => m.role === 'assistant')
      .slice(-2)
      .map((m) => m.text),
  ).toEqual(['边界甲', '引导乙'])
  for (const intent of snapshot.intents.slice(-2)) expect(intent.topic).not.toHaveProperty('variant')
})

test('每组最多八条，边界达到上限不影响引导', async ({ page }) => {
  const { agent, post, open, save, editor, boundary, redirect } = await workspace(page)
  const config = {
    ...defaultTopic,
    enabled: true,
    roots: ['order.query'],
    boundaryVariants: Array.from({ length: 6 }, (_, i) => '边界候选' + (i + 2)),
  }
  await post('/agents', { ...agent, topic: config })
  await page.setViewportSize({ width: 320, height: 568 })
  await open()
  await boundary.action('新增').click()
  await boundary.field.fill('第八条')
  await boundary.selected(8, '第八条')
  for (const action of ['新增', '加入简短引导', '加入安抚引导'])
    await expect(boundary.action(action)).toBeDisabled()
  await redirect.action('新增').click()
  await redirect.field.fill('独立引导')
  await redirect.selected(2, '独立引导')
  expect(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  expect(await save()).toEqual({
    ...config,
    boundaryVariants: [...config.boundaryVariants, '第八条'],
    redirectVariants: ['独立引导'],
  })
})
