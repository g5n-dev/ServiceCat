// Render documentation from an isolated local workspace with synthetic data.
import { chromium } from '@playwright/test'
import express from 'express'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { createApp } from '../server/app.ts'

const dir = mkdtempSync(join(tmpdir(), 'sc-docs-'))
delete process.env.SERVICECAT_ADMIN_PASSWORD
const service = await createApp({ dataDir: dir, detect: false })
service.app.use(express.static('dist'))
service.app.get('/{*path}', (_req, res) => res.sendFile('index.html', { root: 'dist' }))
const server = service.app.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
const browser = await chromium.launch({
  args: ['--no-proxy-server'],
  channel: process.env.PW_CHANNEL || 'chrome',
})
try {
  const output = 'docs/screenshots'
  mkdirSync(output, { recursive: true })
  const page = await browser.newPage({
    baseURL: url,
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
  })
  const request = page.request
  async function post(path: string, data: object, method = 'POST') {
    const r = await request.fetch('/api/' + path, { method, data })
    if (!r.ok()) throw Error(path + ' failed')
    return r.json()
  }
  await post('auth/login', {
    name: 'admin',
    password: readFileSync(join(dir, 'admin-password'), 'utf8').trim(),
  })
  const snap = async (name: string) => {
    await page.evaluate(() => document.fonts.ready)
    await page.mouse.move(0, 0)
    await page.screenshot({ animations: 'disabled', path: output + '/' + name + '.png' })
  }
  await page.goto('/studio#quality?tab=challenges')
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click({ timeout: 9000 })
  await click('卡片通知')
  await click('新增规则')
  await page.getByLabel('规则名称').fill('售后质检群')
  await page.getByLabel('工作台地址').fill('https://studio.example.com')
  await page.getByLabel('待办提醒', { exact: true }).check()
  await page.getByLabel('出现分歧').check()
  await page.getByLabel('卡片说明').fill('请在今天 18 时前完成评测。遇到拿不准的题目，可提交运营复核。')
  await snap('delivery-rules')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  const current = await (await request.get('/api/state')).json()
  const settings = {
    version: 0,
    enabled: true,
    requireApproval: true,
    minSamples: 1,
    minImproved: 0,
    maxAgeHours: 24,
    maxOpenCases: 10,
  }
  await post('quality/release/config', settings)
  const report = await post('quality/compare', {
    name: '售后审批范围调整',
    policy: { ...current.policy, approval: 'all' },
  })
  await page.goto('/studio#policies/' + report.id + '?tab=release')
  await page.locator('.rp-checks').waitFor({ timeout: 8000 })
  await page.getByLabel('上线说明').fill('将只读查询纳入人工审批范围，观察履约时效。若出现积压，恢复原策略。')
  await snap('release-process')
  await click('运营助手')
  const assistant = page.getByRole('dialog', { name: '运营助手' })
  await assistant.getByLabel('配置需求').fill('上线门禁最少样本改为45')
  await snap('assistant')
  if (process.env.SERVICECAT_TEST_OLLAMA === '1') {
    await post('models', {
      name: '本机 Qwen',
      model: 'qwen2.5:0.5b',
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434',
      active: true,
      temperature: 0,
      stream: true,
    })
    await assistant.getByLabel('助手模型').selectOption('workspace')
    await assistant.getByRole('option', { name: /qwen2/ }).waitFor({ state: 'attached' })
    await click('生成配置建议')
    await assistant.getByRole('button', { name: '填入草稿' }).waitFor({ timeout: 52000 })
    await snap('assistant-proposal')
    await page.setViewportSize({ width: 350, height: 660 })
    await snap('assistant-mobile')
    await page.setViewportSize({ width: 1440, height: 900 })
  }
  await click('收起助手')
  await click('配置门禁')
  await page.getByLabel('最少样本数').waitFor()
  await snap('release-config')
  await page.keyboard.press('Escape')
  if (await page.getByRole('button', { name: '提交上线申请' }).isEnabled()) {
    await click('提交上线申请')
    await page.locator('.rp-timeline').waitFor({ timeout: 9000 })
    await page.locator('.notice').waitFor({ state: 'hidden' })
    await snap('release-review')
  }
  await page.getByRole('button', { name: '外观与语言', exact: true }).click()
  await page.getByRole('radio', { name: 'English' }).check()
  await page.getByRole('radio', { name: 'Dark', exact: true }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 700 })
  await snap('release-mobile')
} finally {
  await browser.close()
  server.closeAllConnections()
  server.close()
  service.close()
  rmSync(dir, { recursive: true, force: true })
}
