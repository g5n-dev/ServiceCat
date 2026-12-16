import { DatabaseSync } from 'node:sqlite'
import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('平台更名部分成功后重载页面能发现待同步，并以同名重试直至工作空间落库', async ({ page }) => {
  const { prefix, file } = await newWorkspace(page)
  const slug = prefix.slice(3)
  const db = new DatabaseSync(file)
  const name = '华南门店'
  const row = page.locator('[data-slug="' + slug + '"]')
  const dialog = page.getByRole('dialog')
  const rename = row.getByRole('button', { name: '重命名' })
  const save = dialog.getByRole('button', { name: '保存名称' })
  async function read() {
    return db.prepare("SELECT json_extract(body, '$.settings.workspace') AS name FROM workspace").get()?.name
  }
  try {
    await page.goto('/studio#tenants')
    await page.getByLabel('搜索租户').fill(slug)
    await rename.click()
    await dialog.getByLabel('租户名称').fill(name)
    db.exec(
      "CREATE TRIGGER fail_rename BEFORE INSERT ON events WHEN json_extract(NEW.body,'$.type')='config.tenant.renamed' BEGIN SELECT RAISE(ABORT,'reject'); END",
    )
    try {
      const response = page.waitForResponse(
        (r) => r.request().method() === 'PATCH' && r.url().endsWith('/tenants/' + slug),
      )
      await save.click()
      expect((await response).status()).toBe(202)
      await expect(row).toContainText('工作空间名称待同步')
      expect(await read()).toBe('写入回滚验收')
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_rename')
    }
    await page.reload()
    await page.getByLabel('搜索租户').fill(slug)
    await expect(row).toContainText('工作空间名称待同步')
    await rename.click()
    await expect(dialog.getByLabel('租户名称')).toHaveValue(name)
    await save.click()
    await expect(dialog).toBeHidden()
    await expect(row).not.toContainText('工作空间名称待同步')
    expect(await read()).toBe(name)
    await page.goto(prefix + '/studio')
    await expect(page.locator('.workspace')).toContainText(name)
  } finally {
    db.close()
  }
})
