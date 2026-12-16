import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import type { State } from '../shared'

test('员工会话的附件通过订阅链接按需下载，刷新后仍与上传字节一致', async ({ page, request }) => {
  const marker = randomUUID()
  const visitor = '附件验收 ' + marker
  const name = 'attachment-' + marker + '.txt'
  const imageName = '凭证-' + marker + '.png'
  const pixel = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64',
  )
  const buffer = Buffer.from('附件内容 · ' + marker + '\r\n第二行包含中文和 UTF-8 字符 ✓\n')
  const link = page.getByRole('link', { name, exact: true })
  async function verifyDownload() {
    await expect(link).toBeVisible()
    await expect(link).toHaveAttribute('download', name)
    await expect(link).toHaveAttribute('href', /^\/?api\//)
    await expect(page.locator('.transcript a[download][href^="data:"]')).toHaveCount(0)
    const image = page.getByRole('img', { name: imageName, exact: true })
    await expect(image).toHaveAttribute('src', /^\/api\//)
    await expect(image).toHaveJSProperty('naturalWidth', 1)
    await expect(page.locator('.bubble').filter({ has: link })).toHaveText(name)
    const pending = page.waitForEvent('download')
    await link.click()
    const downloaded = await pending
    expect(await downloaded.failure()).toBeNull()
    expect(await readFile(await downloaded.path())).toEqual(buffer)
  }

  await page.goto('/studio#sessions')
  await page.getByRole('button', { name: '新建会话', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '新建会话' })
  await dialog.getByLabel('访客名称').fill(visitor)
  const created = page.waitForResponse(
    (r) => r.url().endsWith('/api/sessions') && r.request().method() === 'POST',
  )
  await dialog.getByRole('button', { name: '开始会话' }).click()
  const { id } = await (await created).json()
  try {
    await expect(page.locator('.conversation-head h2')).toHaveText(visitor)
    const picker = page.waitForEvent('filechooser')
    await page.getByTitle('添加附件').click()
    await (
      await picker
    ).setFiles([
      { name, mimeType: 'text/plain', buffer },
      { name: imageName, mimeType: 'image/png', buffer: pixel },
    ])
    await expect(page.locator('.composer')).toContainText(name)
    await expect(page.locator('.composer')).toContainText(imageName)
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await verifyDownload()

    // The full HTTP state retains the original data URL, unlike the live patch and snapshot.
    const state: State = await (await request.get('/api/state')).json()
    const session = state.sessions.find((s) => s.id === id)
    const attachment = session?.messages.flatMap((m) => m.attachments ?? []).find((f) => f.name === name)
    expect(attachment?.url).toBe('data:text/plain;base64,' + buffer.toString('base64'))

    await page.reload()
    await verifyDownload()
  } finally {
    await request.post('/api/sessions/' + id + '/end', { data: {} })
  }
})
