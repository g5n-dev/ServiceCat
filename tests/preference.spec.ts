import { expect, test } from '@playwright/test'
import { randomUUID } from 'node:crypto'

test('同题偏好从只读示例、双批复核到训练、验证、发布和停用建议', async ({ page }) => {
  const password = randomUUID(),
    slug = 'reward-' + password.slice(0, 8)
  const root = '/t/' + slug,
    api = root + '/api/evidence'
  async function post(url: string, data: object) {
    const res = await page.request.post(url, { data })
    expect(res.ok(), url + ': ' + res.status()).toBeTruthy()
  }
  await post('/api/tenants', { slug, password, name: '人工偏好验收' })
  await post(root + '/api/auth/login', { name: 'admin', password })
  await page.goto(root + '/studio#evaluations?tab=evidence')
  const tab = () => page.locator('.ev-tabs').getByRole('button', { name: '偏好对齐' }).click()
  await tab()
  await expect(page.getByText(/请导入两个批次/)).toBeVisible()
  await page.getByRole('button', { name: '配置质检策略' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('示例仅用于预览')
  await page.keyboard.press('Escape')
  await post(api + '/rules/publish', {
    base: null,
    note: '试行退款偏好',
    gates: [],
    checks: ['准确', '简洁'].map((value) => ({ id: randomUUID(), type: 'includes', name: value, value })),
  })
  for (const run of ['A', 'B']) {
    await post(api + '/import', {
      run,
      rows: [0, 1, 2, 11, 18, 19, 20].map((n) => ({
        sampleId: 'pair' + n,
        userText: '问题' + n,
        reply: run === 'A' ? '准确' : '简洁',
      })),
    })
  }
  await page.reload()
  await tab()
  const lab = page.locator('.pl-lab')
  const click = (name: string) => lab.getByRole('button', { name, exact: true }).click()
  const train = lab.getByRole('button', { name: '训练并验证' })
  await expect(train).toBeDisabled()
  await expect(lab.locator('.pl-answer').first()).toContainText('准确')
  await lab.getByLabel('偏好理由').fill('优先内容正确')
  for (let i = 0; i < 7; i++) {
    await click('A 更好')
    await expect(lab).toContainText('我的进度 ' + (i + 1) + ' / 7')
  }
  await lab.getByLabel('最少训练题').fill('3')
  await lab.getByLabel('最少验证题').fill('2')
  await expect(train).toBeEnabled()
  await train.click()
  await expect(lab.locator('.pl-model-row')).toContainText('验证一致率 100.0%')
  await click('发布排序建议')
  await dialog.getByRole('button', { name: '确认变更' }).click()
  await expect(lab.locator('.pl-model-row')).toContainText('使用中')
  await page.reload()
  await tab()
  await expect(lab).toContainText('排序建议 · A 更好')
  await expect(lab).toContainText('优先内容正确')
  await page.setViewportSize({ width: 320, height: 600 })
  await expect.poll(() => lab.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
  await click('停用建议')
  await dialog.getByRole('button', { name: '确认变更' }).click()
  await expect(lab.locator('.pl-model-row')).toContainText('恢复此模型')
  await expect(lab.getByText('排序建议 · A 更好')).toHaveCount(0)
})
