import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'

// Exercise the production entry and real network requests. The build appends
// content hashes to chunks, so inspect the entry names only.
test('工作台按路由加载，智能体与普通追踪首屏均不加载流程画布、回放或会话 APM', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const created = await page.request.post(prefix + '/api/sessions', { data: { agentId: 'mia' } })
  const { id } = await created.json()
  const sent = await page.request.post(prefix + '/api/sessions/' + id + '/messages', {
    data: { text: '查订单 SC20260519' },
  })
  expect(sent.ok()).toBeTruthy()
  const scripts = new Set<string>()
  page.on('request', (request) => {
    const file = new URL(request.url()).pathname.split('/').at(-1)
    const entry = file?.match(/^([A-Za-z]+)-[A-Za-z0-9_-]+\.js$/)?.[1]
    if (entry) scripts.add(entry)
  })
  async function enter(path: string, name: string) {
    await page.goto(prefix + '/studio#' + path)
    await expect(page.locator('main[data-page="' + path + '"] > :is(.page,.st-flow)').first()).toBeVisible()
    expect(scripts.has(name)).toBe(true)
  }
  const absent = (...names: string[]) => expect(names.filter((name) => scripts.has(name))).toEqual([])
  await enter('agents', 'Agents')
  absent('Customer', 'Intents', 'Executions', 'Capabilities', 'Trace', 'FlowStudio', 'Policies', 'Deployment')
  await enter('trace', 'Trace')
  absent('Customer', 'Replay', 'SessionApm', 'FlowStudio', 'Executions', 'Evaluations')
  await page.getByRole('button', { name: '会话回放', exact: true }).click()
  await expect(page.getByLabel('回放进度')).toBeVisible()
  expect(scripts.has('Replay')).toBe(true)
  absent('SessionApm', 'FlowStudio')
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '会话 APM', exact: true }).click()
  await expect(page.locator('.apm-node').first()).toBeVisible()
  expect(scripts.has('SessionApm')).toBe(true)
  absent('FlowStudio', 'Executions', 'Evaluations')
  await enter('flow', 'FlowStudio')
  await expect(page.getByRole('button', { name: '新建流程', exact: true })).toBeVisible()
})

test('普通标注不下载听评器、AI 面板或环境录音，点开听评后才加载播放控件', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const paths: string[] = []
  page.on('request', (r) => paths.push(new URL(r.url()).pathname))
  await page.goto(prefix + '/studio#quality?tab=training')
  const button = page.getByRole('button', { name: '添加 TTS 拟人度听评' })
  await expect(button).toBeVisible()
  expect(
    paths.filter((p) =>
      /TrainingLibrary-|TaskReview-|TtsListening-|TrainingSuggestions-|\/ambience\//.test(p),
    ),
  ).toEqual([])
  await button.click()
  await expect(page.locator('.tts-review')).toBeVisible()
  expect(paths.some((p) => /TtsListening-.*\.js/.test(p))).toBeTruthy()
  expect(paths.some((p) => /\/ambience\//.test(p))).toBeFalsy()
})
