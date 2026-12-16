import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { CopilotProposal } from '../copilot'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const launch = (page: Page) => page.getByRole('button', { name: '运营助手', exact: true })
const gate = {
  target: 'release',
  changes: [{ key: 'minSamples', value: '45' }],
  summary: '建议将门禁最少样本数设为45条。',
} satisfies CopilotProposal

// Only the local bridge is exercised. No CLI, model or external service is invoked.
async function pair(page: Page, prefix: string, prompt: string) {
  const path = prefix + '/api/copilot/'
  // Exercise Copy without reading or replacing the system clipboard.
  await page.evaluate(() => {
    let current = ''
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          current = text
        },
        readText: async () => current,
      },
    })
  })
  await launch(page).click()
  const panel = page.getByRole('dialog', { name: '运营助手', exact: true })
  await expect(panel.getByLabel('助手模型')).toHaveValue('token')
  await expect(panel.getByRole('option', { name: '阿里云 Token Plan', exact: true })).toHaveCount(1)
  await expect(panel).not.toContainText(/Cl(au|ou)de? Code/i)
  await panel.getByLabel('配置需求', { exact: true }).fill(prompt)
  const response = page.waitForResponse(
    (r) => r.url().endsWith(path + 'pair') && r.request().method() === 'POST',
  )
  await panel.getByRole('button', { name: '生成并复制指令' }).click()
  const issued = await response
  expect(issued.ok()).toBe(true)
  const { code, id, expiresAt } = await issued.json()
  expect(code).toBeTruthy()
  expect(id).toBeTruthy()
  expect(expiresAt).toBeGreaterThan(Date.now())
  await expect(panel.locator('header small')).toHaveText('阿里云 Token Plan')
  await expect(panel.getByRole('status')).toHaveText('指令已复制，等待配对')
  const command = await page.evaluate(() => navigator.clipboard.readText())
  const [verb, encoded] = command.split(' ')
  expect(verb).toBe('/servicecat:configure')
  const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  expect(payload.base).toBe(new URL(path + 'bridge', page.url()).href)
  expect(payload.code === code).toBe(true)
  await expect(panel).not.toContainText(code)
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(code)
  const bridge = (data: unknown) =>
    page.request.post(payload.base, { headers: { Authorization: 'Bearer ' + payload.code }, data })
  const read = await bridge({ action: 'read' })
  expect(read.ok()).toBe(true)
  expect(await read.json()).toEqual({ prompt, lang: 'zh-CN', context: expect.any(String) })
  const fill = panel.getByRole('button', { name: '填入草稿', exact: true })
  const propose = async (proposal: CopilotProposal) => {
    const sent = await bridge({ action: 'propose', proposal })
    expect(sent.ok()).toBe(true)
    await expect(panel).toContainText(proposal.summary, { timeout: 9000 })
    await expect(panel.locator('header small')).toHaveText('阿里云 Token Plan')
    const counts = panel.locator('.ops-usage')
    await expect(counts).toHaveText(/^输入 Token ≈ [\d,]+ · 输出 Token ≈ [\d,]+ · 总 Token ≈ [\d,]+$/)
    const [input, output, total] = (await counts.innerText()).replaceAll(',', '').match(/\d+/g)!.map(Number)
    expect(input).toBeGreaterThan(0)
    expect(output).toBeGreaterThan(0)
    expect(total).toBe(input + output)
    await expect(panel).toContainText('仅估算配对时可见的需求与建议，不包含外部会话中的隐藏上下文')
    expect((await bridge({ action: 'read' })).status()).toBe(401)
  }
  return { panel, bridge, propose, fill }
}

test('窄屏配对可取消，配对码不可复用，管理员确认后只填入上线门禁草稿', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
  const original = await state()
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto(prefix + '/studio#agents')
  const first = await pair(page, prefix, '解释上线门禁')
  await expect(first.panel.getByRole('status')).toHaveText('需求已读取，等待建议')
  await expect(first.panel.getByRole('button', { name: '复制指令' })).toHaveCount(0)
  expect(await first.panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  const cancel = page.waitForResponse('**/api/copilot/cancel')
  await first.panel.getByRole('button', { name: '取消配对' }).click()
  expect((await cancel).ok()).toBe(true)
  expect((await first.bridge({ action: 'read' })).status()).toBe(401)
  await first.panel.getByRole('button', { name: '收起助手' }).click()
  await expect(first.panel).toHaveCount(0)
  const { fill, propose, panel } = await pair(page, prefix, '将上线门禁最少样本数设为45，要求独立审批')
  await propose({ ...gate, changes: [...gate.changes, { key: 'requireApproval', value: 'true' }] })
  expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await expect(panel).toContainText('已符合')
  await expect(panel).toContainText('上线门禁当前关闭')
  await expect(page).toHaveURL(prefix + '/studio#agents')
  await fill.click()
  const editor = page.getByRole('dialog', { name: '配置门禁' })
  await expect(editor.getByLabel('最少样本数')).toHaveValue('45')
  await expect(editor.getByRole('checkbox', { name: '启用上线门禁' })).not.toBeChecked()
  await editor.getByRole('button', { name: '取消' }).click()
  await expect(editor).toHaveCount(0)
  await page.reload()
  await page.getByRole('button', { name: '配置门禁', exact: true }).click()
  await expect(editor.getByLabel('最少样本数')).toHaveValue('1')
  expect((await state()).release).toEqual(original.release)
})

test('模型接入引导到运营助手，不传递套餐密钥，剪贴板写入失败可手动复制', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const fixture = 'sk-sp-local-fixture.' + randomUUID()
  const leaks: string[] = []
  page.on('request', (request) => {
    if (
      [request.url(), request.postData(), JSON.stringify(request.headers())].some((x) => x?.includes(fixture))
    )
      leaks.push(request.method())
  })
  await page.goto(prefix + '/studio#models')
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
  await page.getByRole('button', { name: '添加模型', exact: true }).click()
  const editor = page.getByRole('dialog', { name: '添加模型' })
  await editor.getByLabel('API Key').fill(fixture)
  await expect(editor.getByRole('button', { name: '测试连接' })).toBeDisabled()
  await editor.getByRole('button', { name: '放弃编辑并打开运营助手' }).click()
  await expect(editor).toHaveCount(0)
  const panel = page.getByRole('dialog', { name: '运营助手' })
  await expect(panel.getByLabel('助手模型')).toHaveValue('token')
  await expect(panel.getByLabel('配置需求')).toHaveValue('')
  await panel.getByLabel('配置需求').fill('上线前评测 10 条')
  await panel.getByRole('button', { name: '生成并复制指令' }).click()
  const manual = panel.getByLabel('手动复制指令')
  await expect(manual).toBeVisible()
  expect((await manual.inputValue()).startsWith('/servicecat:configure ')).toBe(true)
  await expect(panel.getByRole('status')).toHaveText('等待配对')
  await panel.getByRole('button', { name: '取消配对' }).click()
  await expect(manual).toHaveCount(0)
  expect(leaks).toEqual([])
  expect(
    await page.evaluate((key) => JSON.stringify([localStorage, sessionStorage]).includes(key), fixture),
  ).toBe(false)
})

test('通知、候选策略和质检建议分别进入目标编辑器，不自动保存或试发', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const get = async (path: string) => (await page.request.get(api + path)).json()
  const policy = (await get('/state')).policy
  const automation = await get('/quality/automation')
  const delivery = await get('/challenges/delivery')
  async function apply(target: CopilotProposal['target'], changes: Record<string, string>, summary: string) {
    await page.goto(prefix + '/studio#agents')
    const { propose, fill } = await pair(page, prefix, summary)
    await propose({
      target,
      changes: Object.entries(changes).map(([key, value]) => ({ key, value })),
      summary: '配置建议：' + summary,
    })
    await fill.click()
  }
  await apply(
    'delivery',
    { provider: 'wecom', reminder: 'true', reminderMinutes: '150' },
    '使用企微提醒，间隔150分钟',
  )
  const card = page.getByRole('dialog', { name: '卡片通知' })
  await expect(card.getByLabel('通知渠道')).toHaveValue('wecom')
  await expect(card.getByLabel('待办提醒')).toBeChecked()
  await expect(card.getByLabel('提醒间隔（分钟）')).toHaveValue('150')
  await expect(card.getByLabel('机器人 Webhook', { exact: true })).toHaveValue('')
  await expect(card.getByLabel('启用规则')).not.toBeChecked()
  await card.getByRole('button', { name: '取消' }).click()
  await page.keyboard.press('Escape')
  await expect(card).toHaveCount(0)
  expect(await get('/challenges/delivery')).toEqual(delivery)
  await apply('policy', { minConfidence: '0.89' }, '候选策略置信度调为89%')
  await expect(page).toHaveURL(prefix + '/studio#quality?tab=policy')
  await expect(page.getByLabel('最低置信度', { exact: true })).toHaveValue('0.89')
  expect((await get('/state')).policy).toEqual(policy)
  await apply('quality', { sampleRate: '45' }, '抽检比例设为45%')
  await expect(page).toHaveURL(prefix + '/studio#quality?tab=automation')
  await expect(page.getByLabel('抽检比例', { exact: true })).toHaveValue('45')
  expect(await get('/quality/automation')).toEqual(automation)
})

test('运营可接收建议但不能填入管理员门禁，坐席和客户看不到运营助手', async ({ page, browser, baseURL }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  for (const role of ['operator', 'agent', 'customer']) {
    const user = { name: '助手测试' + role, password: randomUUID() }
    expect((await page.request.post(api + '/auth/users', { data: { role, ...user } })).ok()).toBe(true)
    const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
    try {
      const actor = await context.newPage()
      const customer = role === 'customer'
      const path = api + (customer ? '/client' : '')
      expect((await actor.request.post(path + '/auth/login', { data: user })).ok()).toBe(true)
      await actor.goto(prefix + (customer ? '/chat' : '/studio'))
      if (role === 'operator') {
        const { propose, panel, fill } = await pair(actor, prefix, '最少上线样本调到45')
        await propose(gate)
        await expect(panel).toContainText('仅管理员可配置上线门禁')
        await expect(fill.and(actor.locator(':enabled'))).toHaveCount(0)
        await panel.getByRole('button', { name: '收起助手' }).click()
        await expect(panel).toHaveCount(0)
      } else {
        await expect(actor.locator(customer ? '.portal' : '.sc-desk')).toBeVisible()
        await expect(launch(actor)).toHaveCount(0)
        const denied = await actor.request.post(path + '/copilot/pair', {
          data: { prompt: '配置质检', lang: 'zh-CN', context: '' },
        })
        expect(denied.status()).toBe(403)
      }
    } finally {
      await context.close()
    }
  }
})

test('取消配对后迟到的建议不可填入草稿，原始需求可用于下一次配对', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#agents')
  const prompt = '上线门禁最少45条'
  const { panel, bridge, fill } = await pair(page, prefix, prompt)
  await expect(panel.getByRole('status')).toHaveText('需求已读取，等待建议')
  // Capture a real ready response before cancellation. Deliver it while the
  // cancellation receipt is still in flight, after server-side revocation.
  let releaseStatus!: () => void
  const holdStatus = new Promise<void>((resolve) => (releaseStatus = resolve))
  let captured!: () => void
  const ready = new Promise<void>((resolve) => (captured = resolve))
  let delivered!: () => void
  const flushed = new Promise<void>((resolve) => (delivered = resolve))
  await page.route('**/api/copilot/status', async (route) => {
    const response = await route.fetch()
    if ((await response.json()).status === 'ready') {
      captured()
      await holdStatus
      await route.fulfill({ response })
      delivered()
    } else await route.fulfill({ response })
  })
  expect((await bridge({ action: 'propose', proposal: gate })).ok()).toBe(true)
  await ready
  await page.route(
    '**/api/copilot/cancel',
    async (route) => {
      const response = await route.fetch()
      releaseStatus()
      await flushed
      await page.evaluate(
        () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
      )
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  const done = page.waitForResponse('**/api/copilot/cancel')
  await panel.getByRole('button', { name: '取消配对' }).click()
  expect((await done).status()).toBe(200)
  await expect(panel.getByLabel('配置需求')).toHaveValue(prompt)
  await expect(fill).toHaveCount(0)
  await expect(panel.locator('.ops-usage')).toHaveCount(0)
  await expect(panel).not.toContainText(gate.summary)
  await expect(page).toHaveURL(prefix + '/studio#agents')
})

test('生成回执中断后手动重试保留需求，新指令替换旧授权，异处重新配对后可恢复编辑', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const path = prefix + '/api/copilot/'
  await page.goto(prefix + '/studio#agents')
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
  const prompt = '需要解释门禁规则'
  await launch(page).click()
  const panel = page.getByRole('dialog', { name: '运营助手' })
  const editor = panel.getByLabel('配置需求')
  await editor.fill(prompt)
  let lost = ''
  await page.route(
    '**/api/copilot/pair',
    async (route) => {
      const response = await route.fetch()
      lost = (await response.json()).code
      await route.abort('connectionreset')
    },
    { times: 1 },
  )
  await editor.press('Control+Enter')
  await expect(panel.getByRole('alert')).toContainText('连接中断')
  await expect(editor).toHaveValue(prompt)
  await expect(panel.getByLabel('手动复制指令')).toHaveCount(0)
  const read = (code: string) =>
    page.request.post(path + 'bridge', {
      headers: { Authorization: 'Bearer ' + code },
      data: { action: 'read' },
    })
  expect((await read(lost)).status()).toBe(200)
  await panel.getByRole('button', { name: '生成并复制指令' }).click()
  const manual = panel.getByLabel('手动复制指令')
  await expect(manual).toBeVisible()
  const { code } = JSON.parse(Buffer.from((await manual.inputValue()).split(' ')[1], 'base64url').toString())
  expect((await read(lost)).status()).toBe(401)
  expect(await (await read(code)).json()).toMatchObject({ prompt })
  await expect(manual).toHaveCount(0)
  const next = await page.request.post(path + 'pair', {
    data: { prompt: '第二个页面的需求', lang: 'zh-CN', context: 'agents' },
  })
  expect(next.ok()).toBeTruthy()
  await expect(panel.getByRole('alert')).toContainText('配对已失效')
  await expect(editor).toHaveValue(prompt)
  await expect(panel.getByRole('button', { name: '生成并复制指令' })).toBeEnabled()
  expect((await read(code)).status()).toBe(401)
  expect(await (await read((await next.json()).code)).json()).toMatchObject({ prompt: '第二个页面的需求' })
})

test('轮询暂时中断后收到只读指引，修改需求再填入建议，前进后退互不覆盖同页未保存草稿', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const automation = prefix + '/api/quality/automation'
  const original = await (await page.request.get(automation)).json()
  await page.goto(prefix + '/studio#quality?tab=automation')
  const sample = page.getByLabel('抽检比例', { exact: true })
  const hours = page.getByLabel('回溯时长', { exact: true })
  await sample.fill('77')
  await hours.fill('44')
  let pairCount = 0
  page.on('request', (r) => {
    if (r.url().endsWith('/api/copilot/pair')) pairCount++
  })
  await page.route(
    '**/api/copilot/status',
    (route) => route.fulfill({ status: 503, json: { error: '临时维护' } }),
    { times: 1 },
  )
  const prompt = '质检抽样应如何配置'
  const first = await pair(page, prefix, prompt)
  await expect(first.panel.getByRole('alert')).toContainText('连接中断，正在重试')
  await expect(first.panel.getByRole('status')).toHaveText('需求已读取，等待建议')
  await expect(first.panel.getByRole('alert')).toHaveCount(0)
  expect(pairCount).toBe(1)
  await first.propose({ target: 'guide', changes: [], summary: '请先指定需要抽检的比例。' })
  await expect(first.fill).toHaveCount(0)
  await first.panel.getByRole('button', { name: '修改需求' }).click()
  await expect(first.panel.getByLabel('配置需求')).toHaveValue(prompt)
  await first.panel.getByRole('button', { name: '收起助手' }).click()
  const second = await pair(page, prefix, '将抽检比例设为45%')
  await second.propose({
    target: 'quality',
    changes: [{ key: 'sampleRate', value: '45' }],
    summary: '抽检比例将改为45%。',
  })
  await second.fill.click()
  await expect(sample).toHaveValue('45')
  await expect(hours).toHaveValue(String(original.config.lookbackHours))
  await page.goBack()
  await expect(sample).toHaveValue('77')
  await expect(hours).toHaveValue('44')
  await page.goForward()
  await expect(sample).toHaveValue('45')
  expect(pairCount).toBe(2)
  expect(await (await page.request.get(automation)).json()).toEqual(original)
})

test('取消失败后收起再打开不接收旧建议，取消回执丢失可再次确认撤销', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#agents')
  const prompt = '门禁样本改为45条'
  const { panel, bridge, fill } = await pair(page, prefix, prompt)
  await expect(panel.getByRole('status')).toHaveText('需求已读取，等待建议')
  const cancel = panel.getByRole('button', { name: '取消配对' })
  let attempts = 0
  await page.route('**/api/copilot/cancel', async (route) => {
    attempts++
    if (attempts === 1) return route.fulfill({ status: 503, json: { error: '临时维护' } })
    if (attempts === 2) {
      const response = await route.fetch()
      expect(response.status()).toBe(200)
      return route.abort('connectionreset')
    }
    return route.continue()
  })
  await cancel.click()
  await expect(panel.getByRole('status')).toHaveText('取消尚未确认')
  await expect(panel.getByRole('alert')).toContainText('请重试取消')
  expect((await bridge({ action: 'propose', proposal: gate })).ok()).toBe(true)
  let stalePolls = 0
  page.on('request', (req) => {
    if (req.url().endsWith('/api/copilot/status')) stalePolls++
  })
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await launch(page).click()
  await expect(panel.getByRole('status')).toHaveText('取消尚未确认')
  const lost = page.waitForEvent('requestfailed', (request) => request.url().endsWith('/api/copilot/cancel'))
  await cancel.click()
  await lost
  await expect(cancel).toBeEnabled()
  await expect(panel.getByRole('status')).toHaveText('取消尚未确认')
  await expect(fill).toHaveCount(0)
  const gone = page.waitForResponse('**/api/copilot/cancel')
  await cancel.click()
  expect((await gone).status()).toBe(404)
  await expect(panel.getByLabel('配置需求')).toHaveValue(prompt)
  await expect(panel.getByRole('alert')).toHaveCount(0)
  await expect(panel).not.toContainText(gate.summary)
  expect(stalePolls).toBe(0)
  expect(attempts).toBe(3)
})

test('前次剪贴板授权迟到，不隐藏当前配对的手动复制指令', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#agents')
  await page.evaluate(() => {
    let writes = 0
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        async writeText() {
          if (++writes === 1)
            await new Promise<void>((done) =>
              window.addEventListener('first-copy-denied', () => done(), { once: true }),
            )
          throw new DOMException('Clipboard permission denied', 'NotAllowedError')
        },
      },
    })
  })
  await launch(page).click()
  const panel = page.getByRole('dialog', { name: '运营助手' })
  const editor = panel.getByLabel('配置需求')
  const issue = panel.getByRole('button', { name: '生成并复制指令' })
  await editor.fill('先调整门禁')
  await issue.click()
  await panel.getByRole('button', { name: '取消配对' }).click()
  await editor.fill('改为调整抽样率')
  await issue.click()
  const manual = panel.getByLabel('手动复制指令')
  await expect(manual).toBeVisible()
  const encoded = (await manual.inputValue()).split(' ')[1]
  await page.evaluate(() => {
    window.dispatchEvent(new Event('first-copy-denied'))
    return new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  })
  await expect(manual).toBeVisible()
  expect((await manual.inputValue()).split(' ')[1] === encoded).toBe(true)
  const { code } = JSON.parse(Buffer.from(encoded, 'base64url').toString())
  const read = await page.request.post(prefix + '/api/copilot/bridge', {
    headers: { Authorization: 'Bearer ' + code },
    data: { action: 'read' },
  })
  expect(await read.json()).toMatchObject({ prompt: '改为调整抽样率' })
})
