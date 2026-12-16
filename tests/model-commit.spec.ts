import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { newWorkspace } from './commitFixture'
import { expect, test } from '@playwright/test'

test('模型写入失败保留编辑内容和原默认模型，恢复后可以通过页面重试', async ({ page }) => {
  const { file, prefix } = await newWorkspace(page)
  const db = new DatabaseSync(file)
  const keys = join(dirname(file), 'model-keys.json')
  const fail = () =>
    db.exec(`CREATE TRIGGER fail_model BEFORE INSERT ON events
    WHEN json_extract(NEW.body,'$.type') LIKE 'model.%'
    BEGIN SELECT RAISE(ABORT,'fixture_model_failure'); END`)
  const allow = () => db.exec('DROP TRIGGER IF EXISTS fail_model')
  const row = (name: string) => page.locator('.mg-row').filter({ hasText: name })
  const dialog = page.getByRole('dialog')
  const save = dialog.getByRole('button', { name: '保存模型' })
  const input = dialog.getByLabel('显示名称')
  const edit = async (name: string) => {
    await page.getByRole('button', { name: '添加模型', exact: true }).click()
    await dialog.getByLabel('服务商预设').selectOption('自定义服务')
    await input.fill(name)
    await dialog.getByLabel('服务地址').fill('http://127.0.0.1:1/v1')
    await dialog.getByLabel('API Key').fill('fixture-only')
    await dialog.getByLabel('模型 ID').fill('test-model')
  }
  try {
    await page.goto(prefix + '/studio#models')
    await edit('初始模型')
    fail()
    await save.click()
    await expect(dialog.getByRole('alert')).toContainText('fixture_model_failure')
    await expect(input).toHaveValue('初始模型')
    expect(existsSync(keys)).toBe(false)
    allow()
    await save.click()
    await expect(row('初始模型').locator('.tag')).toHaveText('默认')
    await edit('替代模型')
    await save.click()
    const activate = row('替代模型').getByRole('button', { name: '设为默认' })
    await expect(activate).toBeVisible()
    fail()
    await activate.click()
    await expect(page.getByRole('status')).toContainText('fixture_model_failure')
    allow()
    await page.reload()
    await expect(row('初始模型').locator('.tag')).toHaveText('默认')
    await expect(page.locator('.mg-row')).toHaveCount(2)
    await activate.click()
    await expect(row('替代模型').locator('.tag')).toHaveText('默认')
    await page.reload()
    await expect(row('替代模型').locator('.tag')).toHaveText('默认')
    await expect(row('初始模型').getByRole('button', { name: '设为默认' })).toBeVisible()
    expect(
      db.prepare("SELECT COUNT(*) n FROM events WHERE json_extract(body,'$.type')='model.activated'").get()
        ?.n,
    ).toBe(1)
  } finally {
    allow()
    db.close()
  }
})
