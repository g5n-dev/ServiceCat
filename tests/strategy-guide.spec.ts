import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

const steps = ['偏好训练', '调用调试', '策略配置', '验证评测', '发布上线', '指标观测', 'A/B 实验']
const step = (page: Page, name: string) =>
  page.locator('.sg-bar').getByRole('button', { name: '前往流程 · ' + name, exact: true })
const configure = (page: Page) =>
  page.locator('.sg-bar').getByRole('button', { name: '配置流程指引', exact: true })

test('策略流程指引保存可选步骤，刷新后仍可在偏好、配置、观测和A/B 实验间导航', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const studio = prefix + '/studio'
  await page.goto(studio + '#policies')
  const order = () =>
    page
      .locator('.sg-bar button[aria-label^="前往流程 · "]')
      .evaluateAll((items) =>
        items.map((item) => item.getAttribute('aria-label')?.slice('前往流程 · '.length)),
      )
  await expect.poll(order).toEqual(steps)
  await configure(page).click()
  const dialog = page.getByRole('dialog', { name: '配置流程指引', exact: true })
  await expect(dialog.getByRole('checkbox')).toHaveCount(4)
  for (const name of ['偏好训练', '调用调试', '指标观测', 'A/B 实验']) {
    await expect(dialog.getByRole('checkbox', { name })).toBeChecked()
  }
  await dialog.getByRole('checkbox', { name: '调用调试' }).uncheck()
  const response = page.waitForResponse(
    (r) => r.request().method() === 'POST' && r.url().endsWith(prefix + '/api/quality/release/guide'),
  )
  await dialog.getByRole('button', { name: '保存指引', exact: true }).click()
  expect((await response).ok()).toBeTruthy()
  await expect(dialog).toHaveCount(0)
  const read = await page.request.get(prefix + '/api/state')
  expect((await read.json()).strategyGuide.hidden.policy).toEqual(['invoke'])
  await page.reload()
  await expect.poll(order).toEqual(steps.filter((item) => item !== '调用调试'))

  await step(page, '偏好训练').click()
  await expect(page).toHaveURL(studio + '#evaluations?tab=evidence')
  await expect(page.locator('.ev-tabs').getByRole('button', { name: '偏好对齐' })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await step(page, '策略配置').click()
  await expect(page).toHaveURL(studio + '#policies')
  await step(page, '指标观测').click()
  await expect(page).toHaveURL(studio + '#quality?tab=metrics')
  await step(page, 'A/B 实验').click()
  await expect(page).toHaveURL(studio + '#quality?tab=ab')
  await expect(page.getByRole('heading', { name: 'A/B 实验', exact: true })).toBeVisible()
})

test('运营只读工作空间流程指引，运行策略隐藏的步骤在打断控制仍可使用', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const guide = await page.request.post(api + '/quality/release/guide', {
    data: { version: 0, hidden: { policy: ['invoke'] } },
  })
  expect(guide.ok()).toBeTruthy()
  const user = { name: '流程运营', password: randomUUID() }
  const created = await page.request.post(api + '/auth/users', { data: { ...user, role: 'operator' } })
  expect(created.status()).toBe(201)
  const login = await page.request.post(api + '/auth/login', { data: user })
  expect((await login.json()).user.role).toBe('operator')
  await page.goto(prefix + '/studio#policies')
  await expect(step(page, '偏好训练')).toBeVisible()
  await expect(step(page, '调用调试')).toHaveCount(0)
  await expect(configure(page)).toHaveCount(0)
  await page.goto(prefix + '/studio#voice?tab=interruptions')
  await expect(step(page, '调用调试')).toBeEnabled()
  await expect(configure(page)).toHaveCount(0)
})

test('A/B 分组按样本留存，进入门禁仍核对完整报告，流程点击不自动发布', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const state = async () => (await page.request.get(prefix + '/api/state')).json()
  const initial = await state()
  await page.goto(prefix + '/studio#policies')
  await page.locator('.st-policy-row input[type=range]').first().fill('0.91')
  await step(page, 'A/B 实验').click()
  await expect(page.locator('.pc-editor input[aria-label=最低置信度]')).toHaveValue('0.91')
  await page.getByLabel('B 组分配比例').fill('25')
  await page.getByLabel('实验名称').fill('候选门限')
  const done = page.waitForResponse((r) => r.url().endsWith('/quality/compare'))
  await page.getByRole('button', { name: '运行 A/B 实验', exact: true }).click()
  const response = await done
  expect(response.ok()).toBe(true)
  const report = await response.json()
  expect(report.ab.percent).toBe(25)
  await expect(page.locator('.abr-results')).toBeVisible()
  await page.getByLabel('筛选实验组').selectOption('B')
  await expect(page.locator('.abr-sample')).toHaveCount(
    report.rows.filter((row: { arm: string }) => row.arm === 'B').length,
  )
  await page.reload()
  await expect(page.locator('.abr-results')).toBeVisible()
  await page.getByRole('button', { name: '带入参数重评', exact: true }).click()
  await expect(page.getByLabel('B 组分配比例')).toHaveValue('25')
  await expect(page.locator('.pc-editor input[aria-label=最低置信度]')).toHaveValue('0.91')
  await page.goBack()
  await expect(page.locator('.abr-results')).toBeVisible()
  await step(page, '发布上线').click()
  await expect(page).toHaveURL(prefix + '/studio#policies/' + report.id + '?tab=release')
  await expect(page.locator('.rp-flow')).toBeVisible()
  expect((await state()).policy).toEqual(initial.policy)
})

test('系统 APM 从 SDK 证据查看真实回传字段，批次选择可带入分层评测', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#trace?tab=system')
  await expect(page.locator('h1')).toHaveText('系统 APM')
  await page.getByRole('button', { name: '接入观测数据', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '导入数据' })
  await dialog.getByLabel('评测批次').fill('trace-2026')
  await dialog.getByLabel('粘贴数据').fill(
    JSON.stringify({
      version: 1,
      rows: [
        {
          traceId: 'trace9',
          modelCallId: 'req-3',
          model: 'fixture-model',
          usage: { prompt_tokens: 20, completion_tokens: 0 },
          modelLatencyMs: 211,
          modelSuccess: false,
        },
        { traceId: 'trace8', reply: '没有模型回传' },
      ],
    }),
  )
  await dialog.getByRole('button', { name: '预览解析', exact: true }).click()
  await expect(dialog.locator('.ei-plan')).toContainText('模型调用成功率')
  await dialog.getByRole('button', { name: '确认导入', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await page.goBack()
  await page.getByLabel('外部调用批次').selectOption('trace-2026')
  const row = page.locator('.ex-call')
  await expect(row).toHaveCount(1)
  for (const text of ['fixture-model', 'req-3', '调用失败', '211 ms', '输出 Token 0'])
    await expect(row).toContainText(text)
  await page.getByRole('button', { name: '评测此批次', exact: true }).click()
  await expect(page).toHaveURL(prefix + '/studio#evaluations?tab=evidence')
  await expect(page.locator('.ev-runs')).toContainText('trace-2026')
})
