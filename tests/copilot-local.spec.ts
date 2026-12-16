import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('本机模型在当前上线页生成门禁建议，仅人工确认后保存', async ({ page }) => {
  test.skip(process.env.SERVICECAT_TEST_OLLAMA !== '1', '需要本机 Ollama 服务')
  test.setTimeout(75000)
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const created = await page.request.post(api + '/models', {
    data: {
      name: '本机验证',
      model: process.env.SERVICECAT_TEST_MODEL || 'qwen2.5:0.5b',
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      active: true,
      temperature: 0,
      stream: true,
    },
  })
  expect(created.status()).toBe(201)
  await page.goto(prefix + '/studio#policies?tab=release')
  const gate = async () => (await (await page.request.get(api + '/state')).json()).release?.config
  const before = await gate()
  await page.getByRole('button', { name: '运营助手' }).click()
  const panel = page.getByRole('dialog', { name: '运营助手' })
  await panel.getByLabel('助手模型').selectOption('workspace')
  await panel.getByLabel('配置需求').fill('上线门禁最少样本改为45')
  const response = page.waitForResponse('**/api/copilot/suggest', { timeout: 52000 })
  await panel.getByRole('button', { name: '生成配置建议' }).click()
  const reply = await response
  expect(reply.ok()).toBe(true)
  expect((await reply.json()).proposal).toMatchObject({
    target: 'release',
    changes: [{ key: 'minSamples', value: '45' }],
  })
  await panel.getByRole('button', { name: '填入草稿' }).click()
  const editor = page.getByRole('dialog', { name: '配置门禁' })
  await expect(editor.getByLabel('最少样本数')).toHaveValue('45')
  expect(await gate()).toEqual(before)
  await editor.getByRole('button', { name: '保存门禁' }).click()
  await expect(editor).toHaveCount(0)
  await page.reload()
  expect(await gate()).toMatchObject({ enabled: false, version: 1, minSamples: 45 })
  await page.getByRole('button', { name: '配置门禁' }).click()
  await expect(editor.getByLabel('最少样本数')).toHaveValue('45')
})
