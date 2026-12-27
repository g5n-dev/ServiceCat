import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { Comparison } from '../quality'
import type { ReleaseCheck, ReleaseConfig, ReleaseRequest } from '../release'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

async function workspace(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio'
  const release = api + '/quality/release/'
  const state = async (): Promise<State> => {
    const result = await page.request.get(api + '/state')
    expect(result.ok()).toBeTruthy()
    return result.json()
  }
  const post = async (path: string, data: unknown) => {
    const result = await page.request.post(api + path, { data })
    expect(result.ok(), path + ' ' + result.status()).toBe(true)
    return result.json()
  }
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const response = (path: string) =>
    page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === 'POST')
  const perform = async (action: string, label: string) => {
    const pending = response(release + action)
    await button(label).click()
    const result = await pending
    expect(result.ok(), action + ' ' + result.status()).toBe(true)
    return result.json()
  }
  const configure = async (minSamples: number, requireApproval = false): Promise<ReleaseConfig> => {
    await button('配置门禁').click()
    const form = page.getByRole('dialog')
    await form.getByRole('checkbox', { name: '启用上线门禁' }).check()
    await form.getByRole('checkbox', { name: '需要其他管理员审批' }).setChecked(requireApproval)
    await form.getByLabel('最少样本数').fill(String(minSamples))
    const saved = await perform('config', '保存门禁')
    await expect(form).toHaveCount(0)
    expect(saved).toMatchObject({ enabled: true, requireApproval, minSamples })
    expect((await state()).release?.config).toEqual(saved)
    return saved
  }
  const initial = await state()
  const evaluation = {
    id: randomUUID(),
    agentId: 'mia',
    expected: 'logistics.query',
    text: '请查快递 SC20260519',
  }
  await post('/evaluations', evaluation)
  const candidate = { ...initial.policy, approval: 'all' }
  const report: Comparison = await post('/quality/compare', { name: '审批覆盖专项', policy: candidate })
  expect(report.total).toBe(initial.evaluations.length + 1)
  expect(report.rows).toContainEqual(expect.objectContaining({ id: evaluation.id }))
  expect(report.next.passed).toBe(report.total)
  expect(report.regressed).toBe(0)
  const url = studio + '#policies/' + report.id + '?tab=release'
  return {
    api,
    studio,
    release,
    state,
    post,
    button,
    response,
    perform,
    configure,
    initial,
    candidate,
    report,
    evaluation,
    url,
  }
}

test('另一窗口修改同一用例时上线门禁立即失效，旧检查回执不能恢复通过', async ({ page }) => {
  const { studio, release, state, configure, button, evaluation, initial } = await workspace(page)
  const check = release + 'check'
  const fresh = page.locator('.rp-checks [data-gate="fresh"]')
  const submit = button('提交上线申请')
  let probes = 0
  page.on('request', (request) => {
    if (request.url().endsWith(check)) probes++
  })
  await page.goto(studio + '#policies?tab=release')
  await configure(1)
  await page.getByLabel('上线说明').fill('核对同一批样本')
  await expect(fresh).toContainText('通过')
  await expect(submit).toBeEnabled()
  const start = probes
  const editor = await page.context().newPage()
  let releaseCheck!: () => void
  const paused = new Promise<void>((resolve) => (releaseCheck = resolve))
  try {
    await editor.goto(studio + '#evaluations')
    await editor.getByRole('button', { name: '运行全部测试' }).click()
    await expect(editor.locator('.op-example').filter({ hasText: evaluation.text })).toContainText('已通过')
    async function edit(text: string, next: string) {
      await editor.getByRole('button', { name: '编辑 ' + text, exact: true }).click()
      const dialog = editor.getByRole('dialog', { name: '编辑测试用例' })
      await dialog.getByLabel('用户输入').fill(next)
      await dialog.getByRole('button', { name: '保存用例' }).click()
      await expect(dialog).toHaveCount(0)
    }
    const changed = '改查快递 SC20260518'
    await edit(evaluation.text, changed)
    await expect(fresh).toContainText('未达标')
    await expect(submit).toBeDisabled()
    await expect(page.locator('.rp-checks [data-gate="regression"]')).toContainText('通过')
    // Running the same cases only changes scores and timestamps.
    expect(probes).toBe(start + 1)

    let held = false
    await page.route(
      '**' + check,
      async (route) => {
        const response = await route.fetch()
        const { checks }: { checks: ReleaseCheck[] } = await response.json()
        held = checks.every((c) => c.passed)
        await paused
        await route.fulfill({ response })
      },
      { times: 1 },
    )
    await edit(changed, evaluation.text)
    await expect.poll(() => held).toBe(true)
    await expect(fresh).toHaveCount(0)
    await expect(submit).toBeDisabled()
    await edit(evaluation.text, '查订单 SC20260519')
    await expect(page.locator('.rp-checks [data-gate="regression"]')).toContainText('未达标')
    releaseCheck()
    await page.unrouteAll({ behavior: 'wait' })
    await expect(fresh).toContainText('未达标')
    await expect(submit).toBeDisabled()
    await expect(page.getByLabel('上线说明')).toHaveValue('核对同一批样本')
    expect(probes).toBe(start + 3)
    const latest = await state()
    expect(latest.policy).toEqual(initial.policy)
    expect(latest.release?.requests).toEqual([])
    expect(latest.evaluations).toHaveLength(initial.evaluations.length + 1)
  } finally {
    releaseCheck()
    await editor.close()
  }
})

test('确认上线时另一窗口保存意图规则，旧确认失效且不能沿用原报告', async ({ page }) => {
  const { studio, state, configure, button, perform, initial } = await workspace(page)
  await page.goto(studio + '#policies?tab=release')
  await configure(1)
  await page.getByLabel('上线说明').fill('发布前再检查规则')
  await perform('submit', '提交上线申请')
  const confirm = button('确认上线')
  await confirm.click()
  const modal = page.getByRole('dialog', { name: '确认上线' })
  await expect(modal).toBeVisible()
  const editor = await page.context().newPage()
  try {
    const rule = initial.rules.find((r) => r.type === 'logistics.query')!
    await editor.goto(studio + '#intents/' + rule.id)
    const form = editor.getByRole('dialog', { name: '编辑意图' })
    const words = form.getByLabel('关键词')
    await words.fill((await words.inputValue()) + '，送达日期')
    await form.getByRole('button', { name: '保存意图' }).click()
    await expect(form).toHaveCount(0)
    await expect(modal).toHaveCount(0)
    await expect(page.locator('.rp-checks [data-gate="fresh"]')).toContainText('未达标')
    await expect(confirm).toBeDisabled()
    const latest = await state()
    expect(latest.policy).toEqual(initial.policy)
    expect(latest.release?.requests[0].status).toBe('approved')
  } finally {
    await editor.close()
  }
})

test('上线门禁按真实样本拦截，修改门槛后提交、确认、复验并恢复对应备份', async ({ page }) => {
  const {
    api,
    studio,
    release,
    state,
    button,
    response,
    perform,
    configure,
    initial,
    candidate,
    report,
    url,
  } = await workspace(page)
  const samples = page.locator('.rp-checks [data-gate="samples"]')
  const submit = button('提交上线申请')
  const note = '将低风险调用纳入审批'
  await page.goto(studio + '#policies?tab=release')
  const locked = await configure(report.total + 1)
  await page.goto(studio + '#policies')
  await expect(button('对比评测')).toBeVisible()
  await expect(button('发布策略')).toHaveCount(0)

  const checking = response(release + 'check')
  await page.goto(url)
  const checked = await checking
  expect(checked.ok()).toBeTruthy()
  const { checks }: { checks: ReleaseCheck[] } = await checked.json()
  expect(checks.find((c) => c.key === 'samples')).toMatchObject({
    passed: false,
    actual: report.total,
    limit: report.total + 1,
  })
  await expect(samples).toContainText('最少样本数')
  await expect(samples).toContainText('未达标')
  await page.getByLabel('上线说明').fill(note)
  await expect(submit).toBeDisabled()
  const blocked = await state()
  expect(blocked.policy).toEqual(initial.policy)
  expect(blocked.release?.requests).toEqual([])
  expect(blocked.versions).toEqual(initial.versions)

  await page.setViewportSize({ width: 320, height: 640 })
  const changed = await configure(report.total)
  expect(changed.version).toBe(locked.version + 1)
  await expect(samples).toContainText('通过')
  expect(await page.locator('.rp-checks').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await page.getByLabel('上线说明').fill(note)
  await expect(submit).toBeEnabled()
  const request: ReleaseRequest = await perform('submit', '提交上线申请')
  expect(request).toMatchObject({
    status: 'approved',
    reportId: report.id,
    configVersion: changed.version,
    note,
    baseline: initial.policy,
    candidate,
  })
  expect(request.checks.every((c) => c.passed)).toBe(true)
  await button('确认上线').click()
  await expect(button('立即上线')).toBeVisible()
  expect((await state()).policy).toEqual(initial.policy)
  const published: ReleaseRequest = await perform('publish', '立即上线')
  expect(published).toMatchObject({
    status: 'published',
    id: request.id,
    publishedBy: 'admin',
    backupId: expect.any(String),
  })
  const current = await state()
  expect(current.policy).toEqual(candidate)
  const backup = current.versions.find((v) => v.id === published.backupId)
  expect(backup?.policy).toEqual(initial.policy)
  expect(current.versions).toHaveLength(initial.versions.length + 1)
  await page.reload()
  const verified: ReleaseRequest = await perform('verify', '上线复验')
  expect(verified).toMatchObject({
    id: request.id,
    status: 'verified',
    verifiedBy: 'admin',
    verifiedPassed: report.total,
    verifiedTotal: report.total,
    backupId: backup!.id,
  })
  await expect(page.getByText('复验通过', { exact: true }).first()).toBeVisible()
  await page.reload()
  await expect(page.getByText('复验通过', { exact: true }).first()).toBeVisible()
  expect((await state()).release?.requests).toEqual([verified])
  await page.setViewportSize({ width: 1366, height: 720 })
  await button('查看回滚备份').click()
  await expect(page).toHaveURL(/#deployment/)
  await expect(page.locator('.st-aside')).toContainText(backup!.note)
  await expect(page.locator('.st-aside')).toContainText('将更新')
  const rollback = response(api + '/versions/' + backup!.id + '/rollback')
  page.once('dialog', (dialog) => dialog.accept())
  await button('回滚到此版本').click()
  expect((await rollback).ok()).toBeTruthy()
  const restored = await state()
  expect(restored.policy).toEqual(initial.policy)
  expect(restored.versions[0].policy).toEqual(candidate)
  expect(restored.release?.config).toEqual(changed)
  expect(restored.release?.requests).toHaveLength(1)
  expect(restored.release?.requests[0]).toMatchObject({
    id: request.id,
    status: 'rolledBack',
    verifiedAt: verified.verifiedAt,
    rolledBackBy: 'admin',
    rolledBackAt: expect.any(Number),
  })
  expect(restored.tasks).toEqual(initial.tasks)
  expect(restored.sessions).toEqual(initial.sessions)
})

for (const action of ['approve', 'reject'] as const) {
  const approving = action === 'approve'
  test(
    '提交管理员不能自审，另一位管理员' +
      (approving ? '批准后允许上线' : '驳回后禁止上线') +
      '，刷新保留审批记录',
    async ({ page, baseURL, browser }) => {
      const { api, studio, release, state, post, button, perform, configure, initial, report, url } =
        await workspace(page)
      const reviewer = { name: '策略复核员', password: randomUUID() }
      await post('/auth/users', { role: 'admin', ...reviewer })
      await page.goto(studio + '#policies?tab=release')
      await configure(1, true)
      await page.goto(url)
      await page.getByLabel('上线说明').fill('第二位管理员独立核验')
      const pending: ReleaseRequest = await perform('submit', '提交上线申请')
      expect(pending).toMatchObject({ reportId: report.id, status: 'pending', createdBy: 'admin' })
      await expect(page.getByText('提交人不能审批自己的上线申请', { exact: false })).toBeVisible()
      for (const label of ['批准上线', '驳回申请', '确认上线']) await expect(button(label)).toHaveCount(0)
      const self = await page.request.post(release + action, { data: { id: pending.id, note: '本人审批' } })
      expect(self.status()).toBe(403)
      const context = await browser.newContext({ baseURL, storageState: { cookies: [], origins: [] } })
      try {
        const approver = await context.newPage()
        const login = await approver.request.post(api + '/auth/login', { data: reviewer })
        expect(login.ok()).toBe(true)
        await approver.goto(url)
        const approve = approver.getByRole('button', { name: '批准上线', exact: true })
        const reject = approver.getByRole('button', { name: '驳回申请', exact: true })
        await expect(approve).toBeDisabled()
        await expect(reject).toBeDisabled()
        const note = approving ? '抽样结果已核验，批准变更' : '请先补充异常样本'
        await approver.getByLabel('审批意见').fill(note)
        const reply = approver.waitForResponse(
          (r) => r.url().endsWith(release + action) && r.request().method() === 'POST',
        )
        await (approving ? approve : reject).click()
        const result = await reply
        expect(result.ok()).toBe(true)
        const reviewed: ReleaseRequest = await result.json()
        expect(reviewed).toMatchObject({
          id: pending.id,
          status: approving ? 'approved' : 'rejected',
          reviewNote: note,
          reviewedBy: reviewer.name,
          reviewedAt: expect.any(Number),
        })
        await expect(approve).toHaveCount(0)
        await expect(reject).toHaveCount(0)
        // The first administrator's open page should learn about the decision
        // without submitting a second request or refreshing the browser.
        await expect(page.getByText(note, { exact: false }).first()).toBeVisible()
        await page.reload()
        await expect(page.getByText(note, { exact: false }).first()).toBeVisible()
        if (approving) await expect(button('确认上线')).toBeEnabled()
        else await expect(button('确认上线')).toHaveCount(0)
        const after = await state()
        expect(after.release?.requests).toEqual([reviewed])
        expect(after.policy).toEqual(initial.policy)
        expect(after.versions).toEqual(initial.versions)
      } finally {
        await context.close()
      }
    },
  )
}

test('撤销待上线申请后旧页面不能发布，重新申请使用新编号，原策略和版本不变', async ({ page }) => {
  const { studio, release, state, button, perform, configure, initial, url } = await workspace(page)
  await page.goto(studio + '#policies?tab=release')
  await configure(1, false)
  await page.goto(url)
  await page.getByLabel('上线说明').fill('取消演练')
  const first: ReleaseRequest = await perform('submit', '提交上线申请')
  expect(first.status).toBe('approved')
  await expect(button('确认上线')).toBeEnabled()
  const cancelled: ReleaseRequest = await perform('cancel', '撤销申请')
  expect(cancelled).toMatchObject({ id: first.id, status: 'cancelled' })
  await expect(button('重新申请')).toBeVisible()
  await page.reload()
  await expect(button('重新申请')).toBeVisible()
  await expect(button('确认上线')).toHaveCount(0)
  const late = await page.request.post(release + 'publish', { data: { id: first.id } })
  expect(late.status()).toBe(409)
  await button('重新申请').click()
  await page.getByLabel('上线说明').fill('重新提交演练')
  const next: ReleaseRequest = await perform('submit', '提交上线申请')
  expect(next.id).not.toBe(first.id)
  await expect(button('确认上线')).toBeEnabled()
  const current = await state()
  expect(current.policy).toEqual(initial.policy)
  expect(current.versions).toEqual(initial.versions)
  expect(current.release?.requests).toMatchObject([
    { id: next.id, status: 'approved' },
    { id: first.id, status: 'cancelled' },
  ])
})

test('流程引导保留候选参数，策略配置经评测回到门禁，查看实验后可返回', async ({ page }) => {
  const { studio, button, configure, initial, state, url } = await workspace(page)
  await page.goto(studio + '#policies?tab=release')
  await configure(1, false)
  await page.goto(url)
  await page.locator('.rp-flow button').nth(0).click()
  await expect(page.getByLabel('审批方式')).toHaveValue('all')
  await expect(button('发布策略')).toHaveCount(0)
  await button('对比评测').click()
  await page.getByLabel('实验名称').fill('引导路径验证')
  await button('运行对比').click()
  await expect(button('应用候选策略')).toHaveCount(0)
  await button('检查上线门禁').click()
  await expect(page.locator('.rp-checks [data-gate="changed"]')).toContainText('通过')
  const releaseUrl = page.url()
  await page.locator('.rp-flow button').nth(1).click()
  await expect(page.getByRole('heading', { name: '引导路径验证' })).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(releaseUrl)
  await expect(page.locator('.rp-checks [data-gate="fresh"]')).toContainText('通过')
  expect((await state()).policy).toEqual(initial.policy)
})
