import { expect, test } from '@playwright/test'

// 模型预设目录：分层（云端 / 本机）、用途切换、自定义入口与协议锁定。
// 只做界面与草稿断言，不调用任何外部服务商。

test('模型预设按云端与本机分层展示，可切换用途并打开对应草稿', async ({ page }) => {
  await page.goto('/studio#models')

  const browser = page.locator('.mg-presets')
  await expect(browser.getByRole('group', { name: '云端服务' })).toBeVisible()
  await expect(browser.getByRole('group', { name: '本机部署' })).toBeVisible()

  // 对话模型：云端四项、本机两项，外加自定义入口。
  for (const name of ['阿里云百炼', 'OpenAI', 'Anthropic', 'DeepSeek', 'Ollama', 'Qwen3.8 Distill']) {
    await expect(browser.getByRole('button', { name, exact: true })).toBeVisible()
  }
  await expect(browser.getByRole('button', { name: '自定义服务', exact: true })).toBeVisible()

  // 切换到语音合成：本机展示本机 Rust 语音，云端展示 OpenAI 语音合成。
  await browser.getByRole('group', { name: '模型用途' }).getByRole('button', { name: '语音合成' }).click()
  await expect(browser.getByRole('button', { name: '本机 Rust 语音', exact: true })).toBeVisible()
  await expect(browser.getByRole('button', { name: 'OpenAI 语音合成', exact: true })).toBeVisible()

  // 切换到语音识别：云端为百炼语音识别。
  await browser.getByRole('group', { name: '模型用途' }).getByRole('button', { name: '语音识别' }).click()
  await expect(browser.getByRole('button', { name: '百炼语音识别', exact: true })).toBeVisible()
})

test('添加模型默认打开百炼对话草稿，协议随预设锁定，自定义服务可改协议', async ({ page }) => {
  await page.goto('/studio#models')

  await page.getByRole('button', { name: '添加模型', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByLabel('模型 ID')).toHaveValue('qwen-plus')

  const presetSelect = dialog.getByLabel('服务商预设')
  await expect(presetSelect.locator('option', { hasText: '阿里云百炼' })).toHaveCount(1)
  await expect(presetSelect.locator('option', { hasText: '自定义服务' })).toHaveCount(1)

  // 百炼预设不是自定义对话服务，协议选择保持锁定。
  const protocol = dialog.getByLabel('协议')
  await expect(protocol).toBeDisabled()

  await presetSelect.selectOption('自定义服务')
  await expect(protocol).toBeEnabled()
  await expect(protocol.locator('option')).toHaveCount(3)

  // 图片输入默认关闭，且仅对话模型显示该开关；说明文案不构成留存/训练承诺。
  await dialog.locator('summary', { hasText: '调用参数' }).click()
  const vision = dialog.getByLabel('允许图片输入')
  await expect(vision).not.toBeChecked()
  await expect(dialog.locator('.mg-vision-note')).toBeVisible()

  await dialog.getByRole('group', { name: '模型用途' }).getByRole('button', { name: '语音识别' }).click()
  await expect(dialog.getByLabel('允许图片输入')).toHaveCount(0)
})
