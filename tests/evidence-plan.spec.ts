import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('从 SDK 文件扫描可用指标和缺失标签，编辑后重新扫描，确认才生成实际批次', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const run = 'sample-stage'
  const state = async () => (await (await page.request.get(prefix + '/api/evidence')).json()).runs
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await page.locator('.page-head').getByRole('button', { name: '导入数据', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '导入数据' })
  await dialog.getByLabel('评测批次').fill(run)
  const scan = dialog.getByRole('button', { name: '预览解析', exact: true })
  const confirm = dialog.getByRole('button', { name: '确认导入', exact: true })
  const original = { sampleId: 's1', intent: 'order.query', transcript: '查单', reference: '查单' }
  const packet = (row: object) => JSON.stringify({ version: 1, run: 'external', rows: [row] })
  const file = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: '选择文件', exact: true }).click()
  await (
    await file
  ).setFiles({ name: 'samples.json', mimeType: 'application/json', buffer: Buffer.from(packet(original)) })
  await scan.click()
  const plan = dialog.locator('.ei-plan')
  await plan.locator('summary').click()
  await expect(plan).toContainText('语音识别')
  await expect(plan).toContainText('预期意图')
  await expect(plan).not.toContainText('首意图准确率')
  await expect(plan).toContainText('字错误率 CER')
  expect(await state()).toEqual([])
  await dialog.getByLabel('粘贴数据').fill(packet({ ...original, expectedIntent: 'order.query' }))
  await expect(plan).toHaveCount(0)
  await expect(confirm).toBeDisabled()
  await scan.click()
  await plan.locator('summary').click()
  await expect(plan).toContainText('首意图准确率')
  await expect(plan).not.toContainText('待补字段')
  await confirm.click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue(run)
  await expect(page.locator('.ev-table')).toContainText('首意图准确率')
  expect((await state()).map((r: { run: string }) => r.run)).toEqual([run])
})
