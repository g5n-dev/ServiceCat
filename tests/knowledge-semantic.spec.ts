import { test, expect } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('检索测试显示语义命中，近邻答案冲突时不突出首选', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const put = async (id: string, title: string, content: string) => {
    const r = await page.request.put(prefix + '/api/knowledge/tenant/documents/' + id, {
      data: { title, content, keywords: [], publish: true },
    })
    expect(r.ok()).toBeTruthy()
  }
  const search = async () => {
    await page.goto(prefix + '/studio#knowledge')
    await page.locator('.kb-tabs').getByRole('button', { name: '检索测试', exact: true }).click()
    await page.getByLabel('模拟问题').fill('登录口令忘了')
    await page.getByRole('button', { name: '检索', exact: true }).click()
  }
  await put('a', '重置密码', '通过短信验证。')
  await search()
  await expect(page.locator('.kb-hit')).toContainText('本地语义 · 余弦相似度')
  await expect(page.locator('.kb-hit')).toContainText('首选')
  await put('b', '密码找回', '到店出示证件。')
  await page.goto('about:blank')
  await search()
  await expect(page.locator('.kb-hit')).toHaveCount(2)
  await expect(page.locator('.kb-search-summary')).toContainText('语义候选需人工核实')
  await expect(page.locator('.kb-hit').getByText('首选')).toHaveCount(0)
})
