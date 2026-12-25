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

test('中文首屏不下载英文词条，慢加载取消和重复切换不覆盖草稿或焦点', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const pack = /\/assets\/english-[\w-]+\.js$/
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  let loads = 0
  await page.route(pack, async (route) => {
    loads++
    await pending
    await route.continue()
  })
  await page.goto(prefix + '/studio#quality?tab=training')
  const prompt = page.locator('#ta-prompt')
  await prompt.fill('请帮我查一下进度')
  const prefs = page.locator('.pref-trigger').first()
  await prefs.click()
  expect(loads).toBe(0)
  const select = (name: string) => page.getByRole('radio', { name, exact: true }).check()
  await select('English')
  await expect.poll(() => loads).toBe(1)
  await expect(page.getByText('Loading English…')).toBeVisible()
  await select('简体中文')
  const received = page.waitForResponse(pack)
  release()
  await received
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await select('English')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.getByRole('dialog')).toHaveAccessibleName('Appearance & language')
  await page.keyboard.press('Escape')
  await expect(prefs).toBeFocused()
  await expect(prompt).toHaveValue('请帮我查一下进度')
  expect(loads).toBe(1)
})
test('英文词条下载失败仍可使用中文并保留标注内容', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.route(/\/assets\/english-[\w-]+\.js$/, (route) => route.abort())
  await page.goto(prefix + '/studio#quality?tab=training')
  const prompt = page.locator('#ta-prompt')
  await prompt.fill('未保存的内容')
  await page.locator('.pref-trigger').first().click()
  await page.getByRole('radio', { name: 'English' }).check()
  await expect(page.getByRole('alert')).toContainText('English could not load')
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await page.getByRole('radio', { name: '简体中文' }).check()
  await page.keyboard.press('Escape')
  await expect(prompt).toHaveValue('未保存的内容')
})

test('运营助手按需加载，延迟加载期间保留大盘请求并复用已打开的草稿', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const requested: string[] = []
  page.on('request', (r) => requested.push(new URL(r.url()).pathname))
  const pack = /\/assets\/OpsAssistant-[\w-]+\.js$/
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(pack, async (route) => {
    await wait
    await route.continue()
  })
  await page.goto(prefix + '/studio#overview')
  const launcher = page.getByRole('button', { name: '运营助手', exact: true })
  const build = page.getByRole('button', { name: '助手搭建' })
  await expect(build).toBeVisible()
  expect(
    requested.filter((path) => /\/assets\/(OpsAssistant|Access|Customer)-[\w-]+\.js$/.test(path)),
  ).toEqual([])
  await launcher.click()
  await expect(launcher).toHaveAttribute('aria-busy', 'true')
  await build.click()
  release()
  const panel = page.getByRole('dialog', { name: '运营助手' })
  const prompt = panel.getByLabel('配置需求')
  await expect(prompt).toHaveValue(/大盘/)
  await prompt.fill('只看近 24 小时的模型成功率')
  await page.keyboard.press('Escape')
  await expect(launcher).toBeFocused()
  await launcher.click()
  await expect(prompt).toHaveValue('只看近 24 小时的模型成功率')
  expect(requested.filter((path) => pack.test(path))).toHaveLength(1)
})
