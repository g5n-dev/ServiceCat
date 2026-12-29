import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

const menu = (page: Page) => page.locator('aside.sidebar')
const item = (page: Page, name: string) => menu(page).getByRole('button', { name, exact: true })
async function expand(page: Page, name: string) {
  const arrow = item(page, name + '子菜单')
  await expect(arrow).toBeVisible()
  if ((await arrow.getAttribute('aria-expanded')) !== 'true') await arrow.click()
  await expect(arrow).toHaveAttribute('aria-expanded', 'true')
}
async function active(page: Page, parent: string, name: string) {
  await expect(menu(page).locator('.navlink.selected')).toHaveAttribute('aria-label', parent)
  await expect(menu(page).locator('[aria-current=page]')).toHaveText(name)
  await expect(menu(page).locator('[aria-current=page]')).toBeInViewport()
  await expect(page.locator('.crumb-child')).toHaveText(name)
}

test('分组折叠和预览不丢草稿，原有跨页链接、搜索和返回使用共同的归属', async ({ page }) => {
  await page.goto('/studio#voice')
  const draft = page.locator('.voice-footer form input')
  await draft.fill('稍后继续')
  await expect(menu(page).locator('.menu-heading')).toHaveText([
    '工作台',
    '数据管理',
    '运营配置',
    '智能体与策略',
    '开发与接入',
    '评测与观测',
  ])
  const title = item(page, '工作台')
  await title.click()
  await expect(title).toHaveAttribute('aria-current', 'location')
  await expect(item(page, '语音交互')).toHaveCount(0)
  await title.click()
  await item(page, '语音交互子菜单').click()
  await item(page, '语音交互').click()
  await active(page, '语音交互', '实时语音')
  await expand(page, '策略管理')
  await expect(draft).toHaveValue('稍后继续')
  await expect(page).toHaveURL(/#voice$/)
  await item(page, '策略对比评测').click()
  await expect(page).toHaveURL(/#quality\?tab=policy$/)
  await active(page, '策略管理', '策略对比评测')
  await expect(page.locator('.crumb')).toHaveText('智能体与策略')
  await item(page, '快照与回滚').click()
  await expect(page).toHaveURL(/#deployment$/)
  await active(page, '策略管理', '快照与回滚')
  await page.locator('.nav-back').click()
  await active(page, '策略管理', '策略对比评测')
  await page.goBack()
  await expect(draft).toHaveValue('稍后继续')
  await expand(page, '链路追踪')
  await item(page, '轮次观测').click()
  await active(page, '链路追踪', '轮次观测')
  await expand(page, '运营概览')
  await item(page, '用量与成本').click()
  await active(page, '运营概览', '用量与成本')
  await page.keyboard.press('Control+k')
  await page.locator('.command input').fill('语音配置')
  await expect(page.locator('.command button')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/#models\?tab=audio$/)
  await active(page, '模型接入', '语音配置')
})

test('业务操作可用旧名称搜索，原审批链接与中英文导航一致', async ({ page }) => {
  await page.goto('/studio#executions?tab=approval')
  await active(page, '业务操作', '待审批')
  await expect(page.locator('.op-page .page-head')).toContainText('复核端侧回执')
  await page.keyboard.press('Control+k')
  const search = page.locator('.command input')
  await search.fill('任务执行')
  await expect(page.locator('.command .navlink span')).toHaveText(['业务操作'])
  await search.press('Enter')
  await expect(page).toHaveURL(/#executions$/)
  await active(page, '业务操作', '全部操作')
  await expect(page.locator('.op-page h1')).toHaveText('业务操作')
  await page.goBack()
  await active(page, '业务操作', '待审批')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await active(page, 'Business actions', 'Pending approval')
  await expect(page).toHaveTitle('Business actions · ServiceCat')
  await expect(page.locator('.op-page h1')).toHaveText('Business actions')
  await expect(page).toHaveURL(/#executions\?tab=approval$/)
})

test('窄侧栏可直接选择子页，浮层支持键盘、焦点回退、外部关闭与窗口底部定位', async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 562 })
  await page.goto('/studio#sessions')
  await page.locator('.collapse').click()
  const trigger = item(page, '系统设置')
  const flyout = menu(page).locator('.menu-flyout')
  await trigger.click()
  await expect(item(page, '设置总览')).toBeFocused()
  await expect(flyout).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('End')
  await expect(item(page, '操作审计')).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(item(page, '设置总览')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(flyout).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await trigger.press('ArrowRight')
  await expect(item(page, '账户与角色')).toBeVisible()
  await page.locator('.topbar strong').first().click({ timeout: 3000 })
  await expect(flyout).toHaveCount(0)
  await trigger.click()
  await item(page, '工作空间配置').click()
  await expect(flyout).toHaveCount(0)
  await expect(page.getByRole('main').locator('h1')).toHaveText('工作空间配置')
  await trigger.click()
  await expect(item(page, '工作空间配置')).toBeFocused()
  await expect(menu(page).locator('[aria-current=page]')).toHaveCount(1)
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Control+b')
  await active(page, '系统设置', '工作空间配置')
  await page.setViewportSize({ width: 320, height: 568 })
  await page.locator('.burger').click()
  await expect(item(page, '系统设置')).toBeFocused()
  await active(page, '系统设置', '工作空间配置')
  await item(page, '操作审计').click()
  await expect(page.locator('.burger')).toBeFocused()
  await expect(page.getByRole('main').locator('h1')).toHaveText('操作审计')
})

test('租户和运营的子菜单、快捷搜索及直接链接使用相同权限', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  await page.goto(prefix + '/studio#settings?tab=accounts')
  await active(page, '系统设置', '账户与角色')
  await expect(item(page, '租户管理')).toHaveCount(0)
  const user = { name: '菜单运营', password: randomUUID() }
  expect(
    (await page.request.post(api + '/auth/users', { data: { role: 'operator', ...user } })).ok(),
  ).toBeTruthy()
  await page.goto('about:blank')
  expect((await page.request.post(api + '/auth/login', { data: user })).ok()).toBeTruthy()
  await page.goto(prefix + '/studio#models')
  await active(page, '模型接入', '全部模型')
  for (const name of ['租户管理', '系统设置', '快速接入', '运营概览子菜单'])
    await expect(item(page, name)).toHaveCount(0)
  await expand(page, '能力中心')
  await expect(menu(page).getByText('管理连接器')).toHaveCount(0)
  await page.keyboard.press('Control+k')
  for (const name of ['操作审计', '管理连接器', '用量与成本', '快速接入']) {
    await page.locator('.command input').fill(name)
    await expect(page.locator('.command button')).toHaveCount(0)
  }
  await page.keyboard.press('Escape')
  await item(page, '业务操作').click()
  await expect(page.locator('.op-page .page-head')).toContainText('跟踪处理进度和结果')
  await expect(page.locator('.op-page .page-head')).not.toContainText('复核端侧回执')
  for (const route of [
    'settings?tab=audit',
    'models?tab=connect',
    'billing',
    'tenants',
    'capabilities?tab=connections',
  ]) {
    await page.goto(prefix + '/studio#' + route)
    await expect(page.locator('main')).toContainText('此页面仅向管理员开放')
    await expect(menu(page).locator('[aria-current=page]')).toHaveCount(0)
  }
})

test('意图超出八项仍能直达当前项，合法的 all 名称不混入全部意图', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const keys = ['all', 'constructor', ...Array.from({ length: 9 }, (_, i) => 'custom' + i)]
  for (const key of keys) {
    const name = '自定义测试' + key
    const result = await page.request.post(prefix + '/api/rules', {
      data: {
        id: randomUUID(),
        type: key + '.custom',
        name,
        enabled: true,
        priority: 10,
        keywords: [name],
        risk: 'low',
        capabilityId: 'knowledge.query',
      },
    })
    expect(result.ok()).toBeTruthy()
  }
  const start = prefix + '/studio#intents'
  await page.goto(start + '?tab=%7Eall')
  await active(page, '意图管理', 'all')
  const contents = page.locator('main')
  await expect(contents).toContainText('自定义测试all')
  await expect(contents).not.toContainText('自定义测试constructor')
  const list = menu(page).locator('#menu-intents')
  await expect(list.locator('button:not(.menu-more)')).toHaveCount(8)
  await list.locator('.menu-more').click()
  const last = list.locator('button:not(.menu-more)').last()
  const name = await last.innerText()
  await last.click()
  await active(page, '意图管理', name)
  await expect(list.locator('.menu-more')).toHaveAttribute('aria-expanded', 'false')
  await list.locator('.menu-more').click()
  await item(page, '全部意图').click()
  await expect(contents).toContainText('自定义测试constructor')
  await expect(contents).toContainText('自定义测试all')
})

test('电话和形象会话高亮正确，APM 绑定所选会话，其他会话新事件不切换对象', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/sessions'
  async function create(channel: string) {
    const response = await page.request.post(api, {
      data: { agentId: 'mia', channel, name: '测试' + channel },
    })
    expect(response.ok()).toBeTruthy()
    return (await response.json()).id as string
  }
  const phone = await create('phone'),
    avatar = await create('avatar')
  await page.goto(prefix + '/studio#voice/' + avatar)
  await active(page, '语音交互', '虚拟形象体验')
  await page.goto(prefix + '/studio#voice/' + phone)
  await active(page, '语音交互', '电话仿真')
  await expand(page, '链路追踪')
  await item(page, 'APM 视图').click()
  await active(page, '链路追踪', 'APM 视图')
  await expect(page).toHaveURL(new RegExp('#trace/' + phone + '\\?view=apm$'))
  const select = page.locator('.apm select[aria-label="选择会话"]')
  await expect(select).toHaveValue(phone)
  const chat = await create('chat')
  await expect(select.locator('option[value="' + chat + '"]')).toHaveCount(1)
  await expect(select).toHaveValue(phone)
  await page.reload()
  await expect(select).toHaveValue(phone)
})
test('从通话记录打开文本任务异常，清除旧筛选且能返回原列表', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/sessions'
  const created = await page.request.post(api, {
    data: { agentId: 'mia', channel: 'chat', name: '异常测试', simulation: { delayMs: 0, fail: true } },
  })
  expect(created.ok()).toBeTruthy()
  const { id } = await created.json()
  const reply = await page.request.post(api + '/' + id + '/messages', { data: { text: '昨天的订单' } })
  expect(reply.ok()).toBeTruthy()
  await page.goto(prefix + '/studio#trace?tab=voice')
  await active(page, '链路追踪', '通话记录')
  await page.getByRole('button', { name: '通知', exact: true }).click()
  await page
    .getByRole('dialog')
    .getByRole('button', { name: /execution\.failed/ })
    .first()
    .click({ timeout: 5000 })
  await active(page, '链路追踪', '全部链路')
  await expect(page.locator('.op-event[aria-pressed=true]')).toContainText('execution.failed')
  await page.locator('.nav-back').click()
  await active(page, '链路追踪', '通话记录')
})

test('数据管理收拢会话，策略中的打断和虚拟形象设置可直达并保留返回路径', async ({ page }) => {
  await page.goto('/studio#sessions')
  await active(page, '实时会话', '全部会话')
  await expect(page.locator('.crumb')).toHaveText('数据管理')
  await item(page, '会话对比').click()
  await active(page, '实时会话', '会话对比')
  await expand(page, '策略管理')
  await item(page, '打断策略').click()
  await active(page, '策略管理', '打断策略')
  await expect(page.getByRole('button', { name: '打开策略管理首页', exact: true })).toHaveCount(1)
  await expect(page.getByRole('slider', { name: '起话阈值' })).toBeVisible()
  await item(page, '虚拟形象设置').click()
  await active(page, '策略管理', '虚拟形象设置')
  await page.locator('.nav-back').click()
  await active(page, '策略管理', '打断策略')
  await page.locator('.nav-back').click()
  await active(page, '实时会话', '会话对比')
  await expand(page, '语音交互')
  await expect(menu(page).locator('#menu-voice button')).toHaveText([
    '实时语音',
    '电话仿真',
    '语音终端',
    '虚拟形象体验',
  ])
  await page.keyboard.press('Control+k')
  await page.locator('.command input').fill('SIM 终端')
  const devices = page.waitForResponse('**/api/sim')
  await page.keyboard.press('Enter')
  expect((await devices).ok()).toBeTruthy()
  await expect(page).toHaveURL(/#voice\?tab=devices$/)
  await active(page, '语音交互', '语音终端')
  await expect(page.locator('.sd-page h1')).toHaveText('语音终端')
})

test('虚拟形象按智能体保存并同步两端，预览不触发收音、建会或播报请求，过期草稿不可覆盖', async ({
  page,
  context,
}) => {
  const { prefix } = await newWorkspace(page)
  const path = prefix + '/studio#policies?tab=avatar'
  let captures = 0
  const writes: string[] = []
  await context.exposeFunction('recordMic', () => {
    captures++
  })
  await context.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      await (window as any).recordMic()
      throw new Error('预览不应访问麦克风')
    }
  })
  const second = await context.newPage()
  context.on('request', (request) => {
    const url = new URL(request.url())
    if (request.method() === 'POST' && url.pathname.startsWith(prefix + '/api/'))
      writes.push(url.pathname.slice(prefix.length))
  })
  await page.goto(path)
  await second.goto(path)
  const action = (p: Page, name: string) => p.getByRole('main').getByRole('button', { name, exact: true })
  const choice = (p: Page, name: string) => p.getByRole('radio', { name, exact: true })
  const agent = page.locator('.avatar-options select')
  await expect(agent).toHaveValue('mia')
  await choice(second, '紫罗兰').check()
  await choice(page, '海蓝').check()
  await expect(agent).toBeDisabled()
  await action(page, '播报效果').click()
  await expect(action(page, '播报效果')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.avatar-preview img')).toHaveAttribute('src', /#blue$/)
  await expect(page.locator('.brand img')).not.toHaveAttribute('src', /#blue$/)
  await expect(action(page, '体验虚拟形象')).toBeDisabled()
  expect(writes).toEqual([])
  expect(captures).toBe(0)
  await action(page, '保存形象').click()
  await expect(action(page, '体验虚拟形象')).toBeEnabled()
  await expect(second.getByRole('alert')).toContainText('其他成员已更改形象')
  await expect(action(second, '保存形象')).toBeDisabled()
  await action(second, '撤销形象修改').click()
  await expect(choice(second, '海蓝')).toBeChecked()
  await second.close()
  await page.reload()
  await expect(choice(page, '海蓝')).toBeChecked()
  await action(page, '体验虚拟形象').click()
  await expect(page).toHaveURL(/#voice\/mia\?tab=avatar$/)
  await active(page, '语音交互', '虚拟形象体验')
  await expect(page.locator('.v-person .avatar img')).toHaveAttribute('src', /#blue$/)
  await expect(page.locator('.v-switch .active')).toHaveText('虚拟形象')
  expect(writes).toEqual(['/api/agents'])
  expect(captures).toBe(0)
  await page.locator('.nav-back').click()
  await choice(page, '跟随个人偏好').check()
  await action(page, '保存形象').click()
  await expect(action(page, '体验虚拟形象')).toBeEnabled()
  await page.reload()
  await expect(choice(page, '跟随个人偏好')).toBeChecked()
})

test('运营直接编辑卡片、话术，质检和开发单独导航，搜索与旧链接可往返', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#cards/logistics.query')
  const group = (name: string) =>
    menu(page).getByRole('group', { name, exact: true }).locator('.navlink span')
  await expect(group('运营配置')).toHaveText(['企业知识', '提示词与话术', '卡片设计'])
  await expect(group('开发与接入')).toHaveText(['流程编排', '模型接入', '能力中心'])
  await expect(page.locator('.crumb')).toHaveText('运营配置')
  await expect(menu(page).locator('.navlink.selected')).toHaveAttribute('aria-label', '卡片设计')
  await item(page, '提示词与话术').click()
  await expect(page.locator('main .ps-page')).toBeVisible()
  await item(page, '质检与标注').click()
  await active(page, '质检与标注', 'Badcase 管理')
  await expect(page.locator('main .bc-page')).toBeVisible()
  await item(page, '标注统计').click()
  await active(page, '质检与标注', '标注统计')
  await expect(page.locator('.crumb')).toHaveText('评测与观测')
  await page.locator('.crumb-parent').click()
  await expect(page).toHaveURL(/#quality\?tab=cases$/)
  await page.goBack()
  await active(page, '质检与标注', '标注统计')
  await page.keyboard.press('Control+k')
  const search = page.locator('.command input')
  await search.fill('开发与接入')
  await expect(page.locator('.command .navlink span')).toHaveText(['流程编排', '模型接入', '能力中心'])
  await search.fill('企业接入')
  await search.press('Enter')
  await active(page, '能力中心', '企业知识接入')
  await expect(page.locator('.crumb')).toHaveText('开发与接入')
  await page.keyboard.press('Control+k')
  await search.fill('低代码')
  await search.press('Enter')
  await expect(page).toHaveURL(/#cards$/)
  await expect(page.locator('.crumb')).toHaveText('运营配置')
  await page.goto(prefix + '/studio#quality/mia?tab=scripts')
  await expect(page.locator('.crumb')).toHaveText('运营配置')
  await active(page, '提示词与话术', '系统提示词')
  await expect(page.locator('main .ps-page')).toBeVisible()
})

test('垫词别名直达同一场景，运营菜单和编辑器切换后按智能体共享草稿，回退不复活旧内容', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const studio = prefix + '/studio'
  const parent = '提示词与话术'
  const waiting = '垫词 · 等待承接话术'
  const phrase = page.getByRole('textbox', { name: '编辑话术' })
  const system = page.getByRole('textbox', { name: '系统提示词' })
  const scene = (name: string) => page.locator('.ps-scenes').getByRole('button', { name, exact: true })
  await page.goto(studio + '#quality?tab=cases')
  await active(page, '质检与标注', 'Badcase 管理')
  for (const term of ['垫词', '等待承接话术', '承接话术']) {
    await page.keyboard.press('Control+k')
    const search = page.locator('.command input')
    await search.fill(term)
    await expect(page.locator('.command .navlink span')).toHaveText([waiting])
    await search.press('Enter')
    await expect(page).toHaveURL(/#quality\?tab=phrase\.waiting$/)
    await active(page, parent, waiting)
    await expect(scene('等待承接')).toHaveAttribute('aria-pressed', 'true')
    await expect(phrase).toBeInViewport()
    await page.goBack()
    await active(page, '质检与标注', 'Badcase 管理')
  }
  const id = 'script-' + randomUUID()
  const agent = {
    id,
    name: '运营话术联测',
    description: '',
    knowledge: '',
    prompt: '请使用简短回复。',
    enabled: true,
    modelId: '',
    capabilityIds: ['human.transfer', 'order.query'],
  }
  expect((await page.request.post(prefix + '/api/agents', { data: agent })).ok()).toBeTruthy()
  const path = studio + '#quality/' + id + '?tab='
  await page.goto(path + 'scripts')
  await active(page, parent, '系统提示词')
  await system.fill('只存本页的系统草稿')
  await item(page, waiting).click()
  await expect(page).toHaveURL(path + 'phrase.waiting')
  await expect(page.locator('.ps-bar select')).toHaveValue(id)
  await expect(system).toHaveValue('只存本页的系统草稿')
  await phrase.fill('垫词草稿内容')
  await scene('补充信息').click()
  await active(page, parent, '补充信息话术')
  await phrase.fill('补充草稿{reason}')
  await page.goBack()
  await expect(phrase).toHaveValue('垫词草稿内容')
  await phrase.fill('更新后的垫词草稿')
  await page.goForward()
  await expect(phrase).toHaveValue('补充草稿{reason}')
  await item(page, '系统提示词').click()
  await expect(page).toHaveURL(path + 'scripts')
  await expect(system).toHaveValue('只存本页的系统草稿')
  await scene('等待承接').click()
  await expect(phrase).toHaveValue('更新后的垫词草稿')
  await expect(page.locator('.ps-bar select')).toHaveValue(id)
  expect(
    await page.evaluate(() => JSON.stringify([location.href, history.state, sessionStorage, localStorage])),
  ).not.toContain('更新后的垫词草稿')
  await page.getByRole('button', { name: '保存草稿', exact: true }).click()
  await expect(page.locator('.ps-status')).toContainText('已存草稿')
  await page.goBack()
  await expect(page.locator('.ps-status')).toContainText('已存草稿')
  await expect(page.locator('.ps-page')).not.toContainText('已保存的版本发生变化')
  await item(page, '补充信息话术').click()
  await expect(phrase).toHaveValue('补充草稿{reason}')
})
