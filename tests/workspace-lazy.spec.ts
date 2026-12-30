import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

async function activeSession(page: Page) {
  const { prefix } = await newWorkspace(page)
  const created = await page.request.post(prefix + '/api/sessions', { data: { agentId: 'mia' } })
  expect(created.ok()).toBeTruthy()
  const { id }: { id: string } = await created.json()
  return { prefix, id }
}

// Exercise the production entry and real network requests. The build appends
// content hashes to chunks, so inspect the entry names only.
test('工作台按路由加载，智能体与普通追踪首屏均不加载流程画布、回放或会话 APM', async ({ page }) => {
  const { prefix, id } = await activeSession(page)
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
  await expect(launcher.locator('.ops-spin')).toBeVisible()
  await expect(page.locator('.topbar img')).toHaveCount(1)
  await build.click()
  release()
  const panel = page.getByRole('dialog', { name: '运营助手' })
  const prompt = panel.getByLabel('配置需求')
  await expect(prompt).toHaveValue(/大盘/)
  await prompt.fill('只看近 24 小时的模型成功率')
  await page.keyboard.press('Escape')
  await expect(launcher).toBeFocused()
  await expect(launcher).toHaveAttribute('aria-expanded', 'false')
  await expect(launcher.locator('.ops-spin')).toHaveCount(0)
  await expect(page.locator('.topbar img')).toHaveCount(1)
  await launcher.click()
  await expect(prompt).toHaveValue('只看近 24 小时的模型成功率')
  expect(requested.filter((path) => pack.test(path))).toHaveLength(1)
})

test('语音只加载共享的检查视图，会话编辑与对比弹窗首次打开时再下载，关闭恢复焦点', async ({ page }) => {
  const { prefix, id } = await activeSession(page)
  const scripts = new Set<string>()
  page.on('request', (request) => {
    const match = new URL(request.url()).pathname.match(/\/assets\/(\w+?)-[\w-]+\.js$/)
    if (match) scripts.add(match[1])
  })
  await page.goto(prefix + '/studio#voice')
  await expect(page.locator('.voice-stage')).toBeVisible()
  expect(scripts.has('Sessions')).toBe(false)
  await page.goto(prefix + '/studio#sessions/' + id)
  await expect(page.locator('.composer textarea')).toBeVisible()
  for (const entry of ['NewSession', 'BriefFields', 'SessionPicker']) expect(scripts.has(entry)).toBe(false)
  for (const [name, entry] of [
    ['新建会话', 'NewSession'],
    ['对比会话', 'SessionPicker'],
  ]) {
    const opener = page.locator('.inbox').getByRole('button', { name, exact: true })
    await opener.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.locator('input').first()).toBeVisible()
    expect(scripts.has(entry)).toBe(true)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(opener).toBeFocused()
  }
})

test('概览按需加载搜索结果和策略指引，慢速网络下保留输入、选择和焦点', async ({ page }) => {
  const pack = /\/assets\/WorkspaceResults-[\w-]+\.js$/
  const guide = /\/assets\/StrategyGuide-[\w-]+\.js$/
  const requested: string[] = []
  page.on('request', (r) => requested.push(new URL(r.url()).pathname))
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(pack, async (route) => {
    await wait
    await route.continue()
  })
  await page.goto('/studio#overview')
  await expect(page.locator('.ov-trend')).toBeVisible()
  expect(requested.filter((path) => pack.test(path) || guide.test(path))).toEqual([])
  const field = page.locator('.command input')
  const scope = page.locator('.command select')
  try {
    await page.keyboard.press('Control+k')
    await expect(field).toBeFocused()
    await scope.selectOption('pages')
    await field.fill('轮次')
    await expect(page.locator('.command [role=status]')).toBeVisible()
    await expect(field).toHaveValue('轮次')
  } finally {
    release()
  }
  await expect(page.locator('.command .navlink').first()).toContainText('轮次观测')
  await expect(field).toBeFocused()
  await expect(scope).toHaveValue('pages')
  await field.press('Enter')
  await expect(page).toHaveURL(/#quality\?tab=metrics$/)
  await expect(page.locator('.sg-bar [aria-current=location]')).toBeVisible()
  expect(requested.filter((path) => pack.test(path))).toHaveLength(1)
  expect(requested.filter((path) => guide.test(path))).toHaveLength(1)
})

async function holdSearchResults(page: Page) {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(/\/assets\/WorkspaceResults-[\w-]+\.js$/, async (route) => {
    await gate
    await route.continue()
  })
  return release
}

for (const action of ['首条', '末条', '改词'] as const) {
  test('搜索结果加载前按方向键 · ' + action, async ({ page }) => {
    const release = await holdSearchResults(page)
    await page.goto('/studio#capabilities')
    await expect(page.getByRole('button', { name: '注册能力' })).toBeVisible()
    const field = page.locator('.command input')
    try {
      await page.keyboard.press('Control+k')
      await field.fill('管理')
      await expect(page.locator('.command [role=status]')).toBeVisible()
      await field.press(action === '末条' ? 'ArrowUp' : 'ArrowDown')
      if (action === '改词') await field.fill('MCP')
    } finally {
      release()
    }
    const results = page.locator('.command button.navlink:enabled')
    if (action === '改词') {
      await expect(results.first()).toContainText('MCP')
      await expect(field).toBeFocused()
    } else {
      await expect(results.nth(1)).toBeVisible()
      await expect(action === '首条' ? results.first() : results.last()).toBeFocused()
    }
    await expect(page).toHaveURL(/#capabilities$/)
  })
}

for (const action of ['打开首条', '改词', '切换范围', '关闭再打开'] as const) {
  test('搜索结果加载前按回车 · ' + action, async ({ page }) => {
    const release = await holdSearchResults(page)
    await page.goto('/studio#overview')
    await expect(page.locator('.ov-trend')).toBeVisible()
    const field = page.locator('.command input')
    try {
      await page.keyboard.press('Control+k')
      await field.fill('用户管理')
      await expect(page.locator('.command [role=status]')).toBeVisible()
      await field.press('Enter')
      if (action === '改词') await field.fill('轮次')
      if (action === '切换范围') await page.locator('.command select').selectOption('pages')
      if (action === '关闭再打开') {
        await field.press('Escape')
        await expect(field).toHaveCount(0)
        await page.keyboard.press('Control+k')
        await field.fill('轮次')
      }
    } finally {
      release()
    }
    if (action === '打开首条') {
      await expect(page).toHaveURL(/#settings\?tab=accounts$/)
      await expect(field).toHaveCount(0)
      await page.goBack()
      await expect(page).toHaveURL(/#overview$/)
    } else {
      await expect(page.locator('.command .navlink').first()).toContainText(
        action === '切换范围' ? '账户与角色' : '轮次观测',
      )
      await expect(page).toHaveURL(/#overview$/)
      await expect(field).toBeVisible()
    }
  })
}

test('搜索结果脚本加载失败可退出，输入草稿和会话页面保持可用', async ({ page }) => {
  const { prefix, id } = await activeSession(page)
  await page.route(/\/assets\/WorkspaceResults-[\w-]+\.js$/, (route) => route.abort())
  await page.goto(prefix + '/studio#sessions/' + id)
  const field = page.locator('.composer textarea').first()
  await field.fill('保留当前草稿')
  await page.keyboard.press('Control+k')
  await expect(page.locator('.command [role=alert]')).toContainText('刷新页面')
  await page.keyboard.press('Escape')
  await expect(field).toHaveValue('保留当前草稿')
})
