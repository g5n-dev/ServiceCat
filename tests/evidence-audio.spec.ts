import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture.ts'
import { stereoRecording } from './stereoRecording.ts'
import type { EvidenceReport } from '../evidence.ts'

test('双轨录音导入拒绝坏文件，重新选取声道并测量，刷新和重复上传不增加样本', async ({ page }) => {
  test.skip(process.env.SERVICECAT_TEST_VOICE !== '1', '需要本机 Rust 录音测量服务')
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  const modal = page.getByRole('dialog', { name: '导入数据' })
  const choose = (buffer: Buffer) =>
    modal.locator('input[type=file]').setInputFiles({ name: 'stereo.wav', mimeType: 'audio/wav', buffer })
  const submit = async (status: number) => {
    const pending = page.waitForResponse(
      (r) => r.url().endsWith('/evidence/import') && r.request().method() === 'POST',
    )
    await modal.getByRole('button', { name: '确认导入' }).click()
    const response = await pending
    expect(response.status()).toBe(status)
    return response.json()
  }
  const overlap = page.locator('button.ev-line').filter({ hasText: '双轨重叠时长' })
  for (const repeat of [false, true]) {
    await page.locator('.page-head').getByRole('button', { name: '导入数据' }).click()
    await modal.getByRole('button', { name: '录音文件' }).click()
    await modal.getByLabel('评测批次').fill('音轨联测')
    if (!repeat) {
      await choose(Buffer.from('not a recording'))
      await submit(400)
      await expect(modal.getByRole('alert')).toContainText('请检查录音格式')
    }
    await choose(stereoRecording())
    await expect(modal.locator('audio')).toHaveJSProperty('duration', 2)
    await expect(modal.locator('.ei-recording input').first()).toHaveValue('stereo')
    await modal.getByLabel('音轨').selectOption('user-left')
    const imported = await submit(200)
    expect(imported).toMatchObject({ added: repeat ? 0 : 1, updated: 0, unchanged: repeat ? 1 : 0 })
    await expect(modal).toBeHidden()
    await expect(overlap).toContainText(/100\s*ms/)
    await page.reload()
    await expect(overlap).toContainText(/100\s*ms/)
    const report: EvidenceReport = await (
      await page.request.get(prefix + '/api/evidence/report?run=' + encodeURIComponent('音轨联测'))
    ).json()
    expect(report.a).toMatchObject([
      { voice: { durationMs: 2000, channels: 'user-left', gapsMs: [200, -100], overlapMs: 100 } },
    ])
    expect(report.metrics.find((m) => m.key === 'intent')?.a.n).toBe(0)
  }
  await overlap.click()
  const detail = page.getByRole('dialog', { name: '双轨重叠时长' })
  await expect(detail).toContainText('按音频能量测量')
  await expect(detail).toContainText('stereo')
})
