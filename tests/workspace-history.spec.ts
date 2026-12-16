import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

async function workspace(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const post = async (path: string, data: object) => {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path + ' · ' + response.status()).toBeTruthy()
    return response.json()
  }
  const initial = await state()
  const snapshot = await post('/versions', { note: '调整打断控制前留档' })
  await post('/interruption', {
    ...initial.interruption,
    adaptive: !initial.interruption.adaptive,
    previous: initial.interruption,
  })
  return { studio, state, post, snapshot, initial }
}

test('工作区版本可对比已验证快照与 A/B 上线，查看实验和操作前备份再返回保留筛选', async ({ page }) => {
  const { studio, state, post, snapshot, initial } = await workspace(page)
  const report = await post('/quality/compare', {
    name: '审批覆盖验证',
    policy: { ...initial.policy, approval: 'all' },
    abPercent: 50,
  })
  await post('/quality/apply', { id: report.id })
  const { workspaceHistory, versions } = await state()
  const [live, changed, saved] = workspaceHistory!
  expect(live).toMatchObject({
    kind: 'experiment',
    reportId: report.id,
    ab: true,
    backupId: versions[0].id,
    changed: ['policy'],
  })
  expect(changed.changed).toEqual(['interruption'])
  expect(saved).toMatchObject({ kind: 'checkpoint', snapshotId: snapshot.id })
  const history = studio + '#deployment?tab=history'
  await page.goto(history)
  await expect(page.getByRole('heading', { name: '发布版本管理' })).toBeVisible()
  await expect(page.locator('.wh-current')).toContainText('#' + live.seq)
  await expect(page.locator('.wh-entry')).toHaveCount(workspaceHistory!.length)
  const info = page.locator('.wh-info')
  await expect(info).toContainText('R' + live.policyRevision)
  await expect(info).toContainText('admin')
  await expect(page.locator('.wh')).not.toContainText(live.manifest.policy)
  const base = page.getByLabel('基准版本')
  const target = page.getByLabel('对比版本')
  const diff = page.locator('.wh-comparison .tag')
  await expect(base).toHaveValue(String(changed.seq))
  await expect(target).toHaveValue(String(live.seq))
  await expect(diff).toHaveText(['运行策略'])
  await base.selectOption(String(saved.seq))
  await expect(diff).toHaveText(['运行策略', '打断控制'])
  const search = page.getByRole('searchbox', { name: '搜索版本' })
  await search.fill('审批覆盖')
  await page.getByLabel('变更模块', { exact: true }).selectOption('policy')
  await expect(page.locator('.wh-entry')).toHaveCount(1)
  await info.getByRole('button', { name: '查看实验' }).click()
  await expect(page).toHaveURL(studio + '#quality/' + report.id + '?tab=ab')
  await expect(page.locator('.ab-summary').first()).toContainText('审批覆盖验证')
  await page.goBack()
  await expect(page).toHaveURL(history)
  await expect(search).toHaveValue('审批覆盖')
  await expect(base).toHaveValue(String(saved.seq))
  await expect(diff).toHaveText(['运行策略', '打断控制'])
  await info.getByRole('button', { name: '查看操作前备份' }).click()
  await expect(page).toHaveURL(studio + '#deployment/' + live.backupId + '?tab=snapshots')
  await expect(page.locator('.st-ver[aria-pressed=true]')).toContainText(versions[0].note)
  await page.goBack()
  await page.locator('.wh').getByRole('button', { name: '清除筛选' }).click()
  await page.getByRole('button', { name: '查看版本 #' + saved.seq, exact: true }).click()
  await expect(info).toContainText(snapshot.note)
  await info.getByRole('button', { name: '查看快照' }).click()
  await expect(page).toHaveURL(studio + '#deployment/' + snapshot.id + '?tab=snapshots')
  await expect(page.locator('.st-ver[aria-pressed=true]')).toContainText(snapshot.note)
})

test('工作区回滚记录直达目标与操作前备份，英文窄屏可交换对比并识别相同配置', async ({ page }) => {
  const { studio, state, post, snapshot } = await workspace(page)
  await post('/versions/' + snapshot.id + '/rollback', { expectedScope: 'workspace' })
  const [rollback, change, saved] = (await state()).workspaceHistory!
  expect(rollback.kind).toBe('rollback')
  expect(rollback.snapshotId).toBe(snapshot.id)
  expect(rollback.backupId).toBeTruthy()
  expect(rollback.backupId).not.toBe(snapshot.id)
  await page.goto(studio + '#deployment/' + change.seq + '?tab=history')
  await expect(page.getByLabel('对比版本')).toHaveValue(String(change.seq))
  await page.getByLabel('变更类型').selectOption('rollback')
  await page.getByRole('button', { name: '查看版本 #' + rollback.seq, exact: true }).click()
  await expect(page.locator('.wh-comparison')).toContainText('打断控制')
  for (const [label, key] of [
    ['查看回滚目标', snapshot.id],
    ['查看操作前备份', rollback.backupId],
  ] as const) {
    await page.locator('.wh-info').getByRole('button', { name: label }).click()
    await expect(page).toHaveURL(studio + '#deployment/' + key + '?tab=snapshots')
    await page.goBack()
    await expect(page.getByLabel('对比版本')).toHaveValue(String(rollback.seq))
  }
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await expect(page.locator('.wh h1')).toHaveText('Release history')
  await page.getByLabel('Base version').selectOption(String(saved.seq))
  await expect(page.locator('.wh-comparison')).toContainText('No module changes')
  await page.getByRole('button', { name: 'Swap versions' }).click()
  await expect(page.getByLabel('Base version')).toHaveValue(String(rollback.seq))
  await expect(page.getByLabel('Target version')).toHaveValue(String(saved.seq))
  await expect(page.locator('.wh-info')).toContainText(snapshot.note)
  await expect
    .poll(() => page.locator('.wh').evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeLessThanOrEqual(1)
})
