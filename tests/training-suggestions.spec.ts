import { randomUUID } from 'node:crypto'
import { expect, test, type Page, type Route } from '@playwright/test'
import { newWorkspace } from './commitFixture'

const prompt = '订单还没收到，能帮我看一下吗？'
const answer = '方便提供订单号吗？我帮您查询物流。'
const review = '回复先索取订单号，未作未经核实的到货承诺。'

async function openDesk(page: Page, kind: 'chat' | 'tts' = 'chat') {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const created = await page.request.post(api + '/models', {
    data: {
      name: '候选测试模型',
      kind,
      active: true,
      provider: 'openai',
      model: 'local-fixture',
      baseUrl: 'http://127.0.0.1:1/v1',
    },
  })
  expect(created.status()).toBe(201)
  const { id: modelId } = await created.json()
  const routes: Route[] = []
  const writes: unknown[] = []
  // Hold only the model request. Workspace state and annotation saves use the real server.
  await page.route('**' + api + '/training/suggestions', (route) => {
    routes.push(route)
  })
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith(api + '/training')) writes.push(req.postDataJSON())
  })
  await page.goto(prefix + '/studio#quality?tab=training')
  const desk = page.locator('.ta-page')
  const panel = desk.locator('.ta-suggest')
  const button = (name: string) => desk.getByRole('button', { name, exact: true })
  const original = desk.locator('#ta-prompt')
  const response = desk.getByLabel('标准答案', { exact: true })
  const note = desk.getByRole('textbox', { name: '标注理由（选填）', exact: true })
  const candidates = panel.locator('.ta-candidate')
  const generate = async (
    expected: { prompt?: string } & ({ mode: 'answer' } | { mode: 'review'; responses: string[] }),
  ) => {
    const count = routes.length
    await button(expected.mode === 'answer' ? '生成答复' : '生成理由').click()
    await expect.poll(() => routes.length).toBe(count + 1)
    const route = routes[count]
    expect(route.request().method()).toBe('POST')
    expect(route.request().postDataJSON()).toEqual({ modelId, prompt, ...expected })
    return route
  }
  await button('AI 候选').click()
  await expect(panel).toBeVisible()
  return { panel, button, original, response, note, candidates, generate, routes, writes, modelId }
}

function reply(route: Route, ...suggestions: string[]) {
  return route.fulfill({
    json: { policy: 'openai/local-fixture@123456abcdef', rolloutId: randomUUID(), suggestions },
  })
}

test('只有语音模型时提示需启用对话模型，仍可手工标注', async ({ page }) => {
  const { panel, button, original, response, routes, writes } = await openDesk(page, 'tts')
  await expect(panel).toContainText(/对话模型/)
  await original.fill(prompt)
  await response.fill(answer)
  await button('收起 AI 候选').click()
  await expect(panel).toBeHidden()
  await button('保存标注').click()
  await expect(page.locator('.ta-status')).toHaveAttribute('data-state', 'saved')
  expect(writes).toHaveLength(1)
  expect(routes).toHaveLength(0)
})

test('按需生成，替换前确认，可撤销，手工编辑后不可撤销覆盖，只有显式保存才写入', async ({ page }) => {
  const { panel, button, original, response, note, candidates, generate, routes, writes, modelId } =
    await openDesk(page)
  await expect(panel.getByLabel('候选模型')).toHaveValue(modelId)
  await expect(button('生成答复')).toBeDisabled()
  await original.fill(prompt)
  await expect(button('生成理由')).toBeDisabled()
  const draft = '请告诉我订单号。'
  const privateNote = '内部草稿，不应发送至模型'
  await response.fill(draft)
  await note.fill(privateNote)
  expect(routes).toHaveLength(0)
  await reply(await generate({ mode: 'answer' }), '请稍等。', answer)
  await expect(candidates).toHaveCount(2)
  const chosen = candidates.filter({ hasText: answer })
  await chosen.getByRole('button', { name: '采用', exact: true }).click()
  await expect(response).toHaveValue(draft)
  await chosen.getByRole('button', { name: '确认替换' }).click()
  await expect(response).toHaveValue(answer)
  await button('撤销采用').click()
  await expect(response).toHaveValue(draft)
  await expect(note).toHaveValue(privateNote)

  await reply(await generate({ mode: 'review', responses: [draft] }), review)
  await expect(candidates).toHaveCount(1)
  await button('采用').click()
  await expect(note).toHaveValue(privateNote)
  await button('确认替换').click()
  await expect(note).toHaveValue(review)
  await expect(response).toHaveValue(draft)
  const edited = review + ' 需继续核实。'
  await note.fill(edited)
  await expect(button('撤销采用')).toBeHidden()
  await button('收起 AI 候选').click()
  await expect(note).toHaveValue(edited)
  await expect(page.locator('.ta-status')).toHaveAttribute('data-state', 'dirty')
  expect(writes).toHaveLength(0)
  expect(routes).toHaveLength(2)
  await button('保存标注').click()
  await expect(page.locator('.ta-status')).toHaveAttribute('data-state', 'saved')
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({
    input: { prompt, label: { kind: 'sft', response: draft }, note: edited },
  })
})

test('主动取消与修改原话均中止请求，过时结果不能覆盖新候选或草稿', async ({ page }) => {
  const { button, original, response, candidates, generate, routes, writes } = await openDesk(page)
  await original.fill(prompt)
  await response.fill(answer)
  const changed = '我的订单什么时候能到？'
  const first = await generate({ mode: 'answer' })
  const canceled = page.waitForEvent('requestfailed', (req) => req === first.request())
  await button('取消生成').click()
  await canceled
  await expect(button('生成答复')).toBeEnabled()
  const second = await generate({ mode: 'review', responses: [answer] })
  const stale = page.waitForEvent('requestfailed', (req) => req === second.request())
  await original.fill(changed)
  await stale
  await expect(original).toBeFocused()
  await expect(candidates).toHaveCount(0)
  const latest = await generate({ mode: 'answer', prompt: changed })
  await reply(latest, '新候选')
  await expect(candidates).toHaveCount(1)
  await expect(candidates).toContainText('新候选')
  await expect(response).toHaveValue(answer)
  expect(routes).toHaveLength(3)
  expect(writes).toHaveLength(0)
})

test('窄屏预算失败保留草稿，手动重试后长文本和 HTML 按纯文本展示，可直接采用', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 })
  const { panel, button, original, response, note, candidates, generate, routes, writes } =
    await openDesk(page)
  await original.fill(prompt)
  await note.fill('保留理由')
  const failed = await generate({ mode: 'answer' })
  const error = '已达到工作空间设置的模型预算'
  await failed.fulfill({ status: 409, json: { error } })
  await expect(panel).toContainText(error)
  await expect(note).toHaveValue('保留理由')
  await expect(response).toHaveValue('')
  await expect(button('生成答复')).toBeEnabled()
  expect(routes).toHaveLength(1)
  const literal = '<img src=x onerror="document.body.dataset.executed=1">' + 'ABC'.repeat(160)
  await reply(await generate({ mode: 'answer' }), literal)
  await expect(candidates).toContainText(literal)
  await expect(candidates.locator('img,script')).toHaveCount(0)
  await expect(page.locator('body')).not.toHaveAttribute('data-executed', '1')
  expect(
    await panel.evaluate((el) =>
      Math.max(el.scrollWidth - el.clientWidth, document.documentElement.scrollWidth - innerWidth),
    ),
  ).toBeLessThanOrEqual(1)
  await button('采用').click()
  await expect(response).toHaveValue(literal)
  await expect(note).toHaveValue('保留理由')
  expect(routes).toHaveLength(2)
  expect(writes).toHaveLength(0)
})

test('两两偏好替换指定回答后清空旧偏好，撤销时恢复判断及常用理由', async ({ page }) => {
  const { original, button, note, panel, generate, routes, writes } = await openDesk(page)
  await page
    .locator('.ta-modes')
    .getByRole('button', { name: /Pairwise/ })
    .click()
  await original.fill(prompt)
  const a = page.getByRole('textbox', { name: '回答 A', exact: true })
  const b = page.getByRole('textbox', { name: '回答 B', exact: true })
  await a.fill('请稍等。')
  await b.fill('可以提供订单号吗？')
  await button('B 更好').click()
  await button('需要澄清').click()
  await button('AI 候选').click()
  await reply(await generate({ mode: 'answer' }), answer)
  await panel.getByLabel('填入位置').selectOption('1')
  await button('采用').click()
  await expect(panel).toContainText('重新打分或判断偏好')
  await button('确认替换').click()
  await expect(a).toHaveValue('请稍等。')
  await expect(b).toHaveValue(answer)
  await expect(page.locator('.tf-pair [aria-pressed=true]')).toHaveCount(0)
  await button('撤销采用').click()
  await expect(b).toHaveValue('可以提供订单号吗？')
  await expect(button('B 更好')).toHaveAttribute('aria-pressed', 'true')
  await expect(note).toHaveValue('需要澄清')
  expect(routes).toHaveLength(1)
  expect(writes).toHaveLength(0)
})
