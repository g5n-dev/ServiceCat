import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('工作台导入标出沙盒，两个方向的批次混用均被阻止，改名可独立导入并回看', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const create = async (sandbox: boolean) => {
    const session = await page.request.post(api + '/sessions', {
      data: {
        agentId: 'mia',
        name: '售后咨询',
        simulation: sandbox ? { delayMs: 0, fail: false, sandbox: { tools: {} } } : undefined,
      },
    })
    expect(session.status()).toBe(201)
    const { id } = await session.json()
    expect(
      (
        await page.request.post(api + '/sessions/' + id + '/messages', {
          data: { text: '查订单 SC20260518' },
        })
      ).ok(),
    ).toBeTruthy()
    return id as string
  }
  const live = await create(false),
    mock = await create(true)
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  const dialog = page.getByRole('dialog', { name: '工作台会话' })
  const open = async (id: string) => {
    await page.getByRole('button', { name: '工作台会话', exact: true }).click()
    const picker = dialog.getByLabel('选择会话')
    await expect(picker.locator('option').filter({ hasText: mock })).toContainText('沙盒')
    await expect(picker.locator('option').filter({ hasText: live })).not.toContainText('沙盒')
    await picker.selectOption(id)
  }
  const submit = async (run: string, status: number) => {
    await dialog.getByLabel('评测批次').fill(run)
    const result = page.waitForResponse(
      (r) => r.url().endsWith(api + '/evidence/sessions') && r.request().method() === 'POST',
    )
    await dialog.getByRole('button', { name: '确认导入' }).click()
    expect((await result).status()).toBe(status)
    if (status === 409) await expect(dialog.getByRole('alert')).toContainText('沙盒会话须使用独立批次')
    else {
      await expect(dialog).toBeHidden()
      await expect(
        page.getByLabel(run === '演练记录' ? '对比批次' : '基准批次', { exact: true }),
      ).toHaveValue(run)
    }
  }
  await open(live)
  await submit('正式记录', 200)
  await open(mock)
  await submit('正式记录', 409)
  await submit('演练记录', 200)
  await expect(page.locator('.ev-run-caption').last()).toContainText('沙盒')
  await page.reload()
  await page.getByLabel('基准批次', { exact: true }).selectOption('演练记录')
  await expect(page.locator('.ev-run-caption').first()).toContainText('沙盒')
  await expect(page.locator('.ev-run-caption').first()).toContainText('1 条样本')
  await page.getByRole('button', { name: /样本关联/ }).click()
  await page.getByRole('button', { name: '查看数据' }).first().click()
  await expect(page.locator('.ev-record small').first()).toContainText('沙盒')
  await page.keyboard.press('Escape')
  await open(live)
  await submit('演练记录', 409)
})
