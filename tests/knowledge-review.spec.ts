import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import type { LibraryView } from '../knowledge'

test('企业批量导入后可逐篇核对和发布，遇到同时编辑时整批保留草稿', async ({ page, request }) => {
  const batch = randomUUID().slice(0, 8)
  const documents = ['差旅报销', '调休申请'].map((topic, i) => ({
    id: 'review-' + batch + i,
    title: topic + batch,
    keywords: [topic + batch],
    content: topic + '请查阅本月指南。',
  }))
  const path = (index: number) => '/api/knowledge/tenant/documents/' + documents[index].id
  const status = async () =>
    ((await (await request.get('/api/knowledge')).json()) as LibraryView).tenant.filter((row) =>
      row.id.startsWith('review-' + batch),
    )
  const review = page.getByRole('dialog', { name: '审核知识草稿' })
  const publish = review.getByRole('button', { name: '发布到当前租户' })
  const open = async (count: number) =>
    page.getByRole('button', { name: '审核草稿（' + count + '）' }).click()
  try {
    await page.goto('/studio#knowledge')
    await page.getByLabel('搜索知识').fill(batch)
    const picker = page.waitForEvent('filechooser')
    await page.getByRole('button', { name: '导入文件' }).click()
    await (
      await picker
    ).setFiles({
      name: 'policy.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ documents })),
    })
    await open(2)
    await expect(publish).toBeDisabled()
    await review.getByLabel('全选本批').check()
    const changed = '以今年新版指南为准。'
    const { id: _id, ...article } = documents[1]
    const updated = await request.put(path(1), { data: { ...article, content: changed } })
    expect(updated.ok()).toBeTruthy()
    await publish.click()
    await expect(review.getByRole('alert')).toContainText('已变更')
    expect((await status()).some((row) => row.publishedAt)).toBe(false)
    await review.getByRole('button', { name: '取消' }).click()
    await page.setViewportSize({ width: 375, height: 750 })
    await open(2)
    await expect(review.getByText(changed)).toBeVisible()
    await review.getByLabel('选择' + documents[1].title).check()
    expect(await review.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
    await publish.click()
    await expect(review).not.toBeVisible()
    await expect
      .poll(async () => (await status()).filter((row) => row.publishedAt).map((row) => row.id))
      .toEqual([documents[1].id])
    await open(1)
    await review.getByLabel('全选本批').check()
    await publish.click()
    await expect(review).not.toBeVisible()
    await expect.poll(async () => (await status()).filter((row) => row.publishedAt).length).toBe(2)
    const result = await request.post('/api/knowledge/search', { data: { query: documents[1].title } })
    expect((await result.json())[0].passage).toEqual(changed)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.locator('.kb-grid').filter({ hasText: documents[1].title }).click()
    const dialog = page.getByRole('dialog', { name: '编辑知识' })
    await dialog.getByLabel('知识正文').fill('下个季度更新')
    await dialog.getByRole('button', { name: '保存草稿' }).click()
    await expect(dialog).not.toBeVisible()
    const row = page.locator('.kb-grid').filter({ hasText: documents[1].title })
    await expect(row).toContainText('有新草稿')
    await row.click()
    await dialog.getByText('查看当前生效内容').click()
    await expect(dialog.getByText(changed)).toBeVisible()
    await expect(dialog.getByLabel('知识正文')).toHaveValue('下个季度更新')
  } finally {
    for (const i of [0, 1]) await request.delete(path(i))
  }
})
