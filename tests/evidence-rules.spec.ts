import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { RuleHistory } from '../evidenceRules'

async function pair(page: Page) {
  const password = randomUUID()
  const slug = 'rules-' + password.slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api/evidence'
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(path, { data })
    expect(res.ok(), path + ' ' + res.status()).toBe(true)
  }
  await post('/api/tenants', { slug, name: '评测规则验收', password })
  await post(root + '/api/auth/login', { name: 'admin', password })
  for (const [run, times] of [
    ['基线', [100, 250]],
    ['迭代', [290, 300]],
  ] as const) {
    const rows = times.map((asrLatencyMs, i) => ({
      sampleId: 'case-' + i,
      asrLatencyMs,
      success: i === 0,
      reply: '只保留在原样本里',
    }))
    await post(api + '/import', { run, rows })
  }
  const history = async (): Promise<RuleHistory> => (await page.request.get(api + '/rules')).json()
  await page.goto(root + '/studio#evaluations?tab=evidence')
  await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue('基线')
  await expect(page.getByLabel('对比批次', { exact: true })).toHaveValue('迭代')
  const bar = page.locator('.er-bar')
  const dialog = page.getByRole('dialog', { name: '评测规则', exact: true })
  const button = (name: string) => dialog.getByRole('button', { name, exact: true })
  const field = (name: string) => dialog.getByLabel(name, { exact: true })
  const publish = async (note: string) => {
    await field('修改原因').fill(note)
    await button('发布新版本').click()
    await expect(dialog.getByRole('status')).toHaveText('新版本已发布')
  }
  const record = async (note: string) => {
    await button('保存本次评测').click()
    const snapshot = page.getByRole('dialog', { name: '保存本次评测' })
    await snapshot.getByLabel('评测备注').fill(note)
    await snapshot.getByRole('button', { name: '确认保存记录' }).click()
    await expect(snapshot).toHaveCount(0)
    await expect(dialog.locator('.er-meta').first()).toContainText(note)
  }
  await bar.getByRole('button', { name: '评测规则', exact: true }).click()
  return { api, post, history, bar, dialog, button, field, publish, record }
}

test('分层评测规则按配对 P95 判定，快照可对比，恢复旧规则产生新版本', async ({ page }) => {
  const { history, bar, dialog, button, field, publish, record } = await pair(page)
  await expect(button('发布新版本')).toBeDisabled()
  await button('添加门槛').click()
  await field('指标 1').selectOption('asrLatencyMs')
  await field('判定范围 1').selectOption('delta')
  await field('统计量 1').selectOption('p95')
  await field('门槛值 1').fill('80')
  await field('最少样本 1').fill('3')
  const first = dialog.locator('.er-gate').first()
  await expect(first).toContainText('样本不足')
  await expect(first).toContainText('50 ms · n=2')
  await field('最少样本 1').fill('2')
  await button('添加门槛').click()
  await field('指标 2').selectOption('success')
  await field('判定范围 2').selectOption('b')
  await field('门槛值 2').fill('50')
  await field('修改原因').fill('校验重复')
  await button('添加门槛').click()
  await field('指标 3').selectOption('success')
  await field('判定范围 3').selectOption('b')
  await expect(button('发布新版本')).toBeDisabled()
  await button('移除门槛 3').click()
  await publish('设置延迟上限和业务成功率')
  await expect(bar).toContainText('V1')
  await record('第一轮')
  const firstVersion = (await history()).versions[0]
  await button('编辑规则').click()
  await field('门槛值 1').fill('40')
  const diff = dialog.locator('.er-result.changed')
  await expect(diff).toHaveCount(1)
  await expect(diff.locator('.er-badge')).toHaveText(['达标', '未达标'])
  await publish('收紧配对耗时约束')
  await record('第二轮')
  await expect(diff.locator('.er-badge')).toHaveText(['达标', '未达标'])
  const saved = await history()
  expect(saved.records.map((r) => r.verdict.status)).toEqual(['fail', 'pass'])
  expect(saved.records[0].verdict.results[0]).toMatchObject({ n: 2, value: 50, status: 'fail' })
  expect(saved.records[0].matchDigest).toBeTruthy()
  expect(JSON.stringify(saved)).not.toContain('只保留在原样本里')
  await page.reload()
  await page.setViewportSize({ width: 320, height: 568 })
  await bar.getByRole('button', { name: '评测记录' }).click()
  await expect(dialog.locator('.er-meta').first()).toContainText('第二轮')
  await field('选择记录').selectOption(saved.records[1].id)
  await expect(field('对照记录')).toHaveValue(saved.records[0].id)
  await expect(diff.locator('.er-badge')).toHaveText(['未达标', '达标'])
  await button('版本历史').click()
  await field('选择版本').selectOption(firstVersion.id)
  await expect(dialog.locator('.er-meta')).toContainText('设置延迟上限和业务成功率')
  await button('恢复为草稿').click()
  await expect(field('门槛值 1')).toHaveValue('80')
  expect((await history()).versions).toHaveLength(2)
  await publish('恢复首版')
  expect(await dialog.locator('.er-body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  const after = await history()
  expect(after.versions[0]).toMatchObject({ seq: 3, parent: firstVersion.id, gates: firstVersion.gates })
  expect(after.records).toEqual(saved.records)
})

test('发布冲突可保留草稿并核对新版本，批次更新会阻止旧结果入库', async ({ page }) => {
  const { api, post, history, dialog, button, field, publish } = await pair(page)
  await button('添加门槛').click()
  await field('指标 1').selectOption('success')
  await field('门槛值 1').fill('75')
  await publish('初始约束')
  const v1 = (await history()).versions[0]
  await field('门槛值 1').fill('60')
  await field('修改原因').fill('保留此草稿')
  await post(api + '/rules/publish', {
    base: v1.id,
    note: '另一位运营发布',
    gates: v1.gates.map((g) => ({ ...g, target: 50 })),
  })
  await button('发布新版本').click()
  await expect(dialog.getByRole('alert')).toContainText('规则已有更新')
  await button('更新发布版并保留草稿').click()
  await expect(dialog.locator('.er-verdicts')).toContainText('V2')
  await expect(field('门槛值 1')).toHaveValue('60')
  await expect(field('修改原因')).toHaveValue('保留此草稿')
  await button('发布新版本').click()
  await expect(dialog.getByRole('status')).toHaveText('新版本已发布')
  expect((await history()).versions[0]).toMatchObject({ seq: 3, parent: v1.id, note: '保留此草稿' })
  await button('保存本次评测').click()
  const snapshot = page.getByRole('dialog', { name: '保存本次评测' })
  await post(api + '/import', { run: '基线', rows: [{ sampleId: 'new-item', success: true }] })
  await snapshot.getByRole('button', { name: '确认保存记录' }).click()
  await expect(snapshot.getByRole('alert')).toContainText('评测数据或关联已更新')
  expect((await history()).records).toHaveLength(0)
})

test('仅发布回复检查时保留规则和版本，但不误报批次门槛结果', async ({ page }) => {
  const { history, bar, dialog, button, field, publish } = await pair(page)
  await button('添加检查项').click()
  await field('修改原因').fill('先检查格式')
  await expect(button('发布新版本')).toBeDisabled()
  await field('检查项名称').fill('回复约束')
  await expect(button('发布新版本')).toBeDisabled()
  await field('检查方式').selectOption('ai')
  await field('检查内容').fill('清楚说明办理条件')
  await dialog.getByLabel('通过分数').fill('101')
  await expect(button('发布新版本')).toBeDisabled()
  await field('检查方式').selectOption('minLength')
  await field('字数要求').fill('0')
  await expect(button('发布新版本')).toBeDisabled()
  await field('字数要求').fill('6')
  await publish('只校验回复长度')
  await expect(bar).toContainText('未设置指标门槛')
  await expect(bar.getByRole('button', { name: '保存本次评测' })).toHaveCount(0)
  await button('添加门槛').click()
  await field('指标 1').selectOption('success')
  await field('字数要求').fill('3')
  await publish('加入批次门槛')
  const initial = (await history()).versions[1]
  await button('版本历史').click()
  await field('选择版本').selectOption(initial.id)
  await expect(dialog.locator('.rc-editor')).toContainText('回复约束')
  await button('恢复为草稿').click()
  await expect(field('字数要求')).toHaveValue('6')
  await expect(dialog.locator('.er-gate')).toHaveCount(0)
  await publish('恢复独立回复校验')
  expect((await history()).versions[0]).toMatchObject({
    seq: 3,
    parent: initial.id,
    gates: [],
    checks: initial.checks,
  })
})
