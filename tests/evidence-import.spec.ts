import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { expect, test } from '@playwright/test'
import express from 'express'
import type { EvidenceIndex, EvidenceReport } from '../evidence'

test('跨系统评测导入支持手动映射、受控 AI 建议、自定义指标、复用方案与冲突阻止', async ({ page }) => {
  const password = randomUUID()
  const slug = 'evidence-' + password.slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api'
  const route = root + '/studio#evaluations?tab=evidence'
  const batch = '验收批次'
  const name = '语音导入映射'
  const first = 'fact_001'
  const model = express()
  const calls: { role: string; content: string }[][] = []
  model.use(express.json())
  model.post('/v1/chat/completions', (req, res) => {
    calls.push(req.body.messages)
    res.json({
      choices: [
        {
          message: {
            role: 'assistant',
            content: JSON.stringify([
              { column: 'foreign_key', field: 'traceId', reason: '与已有手动映射冲突' },
              { column: 'heard_words', field: 'transcript', reason: '疑似识别文本' },
            ]),
          },
        },
      ],
      usage: { prompt_tokens: 20, completion_tokens: 12 },
    })
  })
  const server = model.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const state = async (): Promise<EvidenceIndex> => (await page.request.get(api + '/evidence')).json()
  const report = async (): Promise<EvidenceReport> =>
    (await page.request.get(api + '/evidence/report?run=' + encodeURIComponent(batch))).json()
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const open = () => page.locator('.page-head').getByRole('button', { name: '导入数据', exact: true }).click()
  const modal = page.getByRole('dialog', { name: '导入数据' })
  const save = modal.getByRole('button', { name: '确认导入' })
  const header = 'foreign_key,heard_words,delay_sec,weight'
  const content = header + '\n' + first + ',只存在于数据行的语句,0.42,91'
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('loopback server did not start')
    expect(
      (await page.request.post('/api/tenants', { data: { slug, name: '评测导入验收', password } })).status(),
    ).toBe(201)
    expect(
      (await page.request.post(api + '/auth/login', { data: { name: 'admin', password } })).ok(),
    ).toBeTruthy()
    expect(
      (
        await page.request.post(api + '/models', {
          data: {
            name: '字段推荐',
            model: 'local-fixture',
            stream: false,
            active: true,
            kind: 'chat',
            provider: 'openai',
            baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
          },
        })
      ).ok(),
    ).toBeTruthy()
    await page.goto(route)
    await open()
    await modal.getByLabel('评测批次').fill(batch)
    await modal.getByLabel('粘贴数据').fill(content)
    await modal.getByText('高级设置', { exact: true }).click()
    await modal.getByLabel('来源时间单位').selectOption('s')
    await button('预览解析').click()
    await expect(modal.locator('.ei-problems')).toBeVisible()
    await expect(save).toBeDisabled()
    await modal.getByLabel('映射 foreign_key').selectOption('sampleId')
    await modal.getByLabel('映射 delay_sec').selectOption('asrLatencyMs')
    await modal.getByRole('button', { name: 'AI 小助手', exact: true }).click()
    const assistant = page.getByRole('dialog', { name: 'AI 小助手' })
    await expect(assistant).toContainText('heard_words')
    await expect(assistant.locator('.ei-columns small')).toHaveText(['string', 'string', 'string', 'string'])
    await expect(assistant).not.toContainText(first)
    await expect(button('请求建议')).toBeDisabled()
    expect(calls).toHaveLength(0)
    await assistant.getByLabel('允许发送列名和类型').check()
    await button('请求建议').click()
    await expect(assistant.getByRole('checkbox', { name: /foreign_key/ })).toBeDisabled()
    await assistant.getByRole('checkbox', { name: /heard_words/ }).check()
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0].find((x) => x.role === 'user')!.content)).toEqual({
      foreign_key: 'string',
      heard_words: 'string',
      delay_sec: 'string',
      weight: 'string',
    })
    expect(JSON.stringify(calls)).not.toContain('只存在于数据行的语句')
    await button('应用所选建议').click()
    await expect(modal.getByLabel('映射 foreign_key')).toHaveValue('sampleId')
    await expect(modal.getByLabel('映射 heard_words')).toHaveValue('transcript')
    await button('自定义指标').click()
    await button('添加指标').click()
    await modal.getByLabel('源列').selectOption('weight')
    await modal.getByLabel('指标标识').fill('quality_score')
    await modal.getByLabel('指标层级').fill('声学')
    await modal.getByLabel('指标单位').fill('分')
    await modal.getByLabel('优化方向').selectOption('higher')
    await expect(save).toBeEnabled()
    await button('关联预览').click()
    await expect(modal.locator('table')).toContainText('420')
    await expect(modal.locator('table')).toContainText('91')
    await button('保存方案').click()
    await page.getByLabel('方案名称').fill(name)
    await button('确认保存').click()
    const select = modal.getByLabel('选择方案')
    await expect(select.locator('option:checked')).toHaveText(name)
    const preview = await state()
    expect(preview.runs).toHaveLength(0)
    expect(preview.profiles).toHaveLength(1)
    expect(JSON.stringify(preview.profiles)).not.toContain(first)
    await save.click()
    await expect(modal).toHaveCount(0)
    await expect(page.getByLabel('基准批次', { exact: true })).toHaveValue(batch)
    const result = await report()
    expect(result.a).toHaveLength(1)
    expect(result.a[0].data).toMatchObject({
      sampleId: first,
      transcript: '只存在于数据行的语句',
      asrLatencyMs: 420,
      custom: { quality_score: 91 },
    })
    await page.reload()
    await page.setViewportSize({ width: 320, height: 568 })
    await open()
    await modal.getByLabel('评测批次').fill(batch)
    await select.selectOption({ label: name })
    const picker = page.waitForEvent('filechooser')
    await button('选择文件').click()
    await (
      await picker
    ).setFiles({
      name: 'conflict.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(content.replace('0.42', '0.55')),
    })
    await button('预览解析').click()
    await expect(modal.locator('.ei-problems')).toContainText('冲突')
    await expect(save).toBeDisabled()
    expect(await modal.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    expect(await modal.locator('.ei-body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    // A missing source column must not erase the saved profile or the user's draft.
    await modal.getByLabel('粘贴数据').fill(content.replace('weight', 'score'))
    await button('预览解析').click()
    await button('仅读取列名').click()
    await expect(modal.getByLabel('映射 foreign_key')).toHaveValue('sampleId')
    await expect(save).toBeDisabled()
    await button('自定义指标').click()
    await expect(modal.getByLabel('指标标识')).toHaveValue('quality_score')
    await modal.getByLabel('源列').selectOption('score')
    await expect(save).toBeEnabled()
    await expect(modal.locator('.ei-stats')).toContainText('无变化')
    await button('删除方案').click()
    const removed = page.waitForResponse(
      (r) => r.request().method() === 'DELETE' && r.url().includes('/evidence/profiles/'),
    )
    await button('确认删除').click()
    expect((await removed).ok()).toBeTruthy()
    await expect(select).toHaveValue('')
    await expect(select.getByRole('option', { name, exact: true })).toHaveCount(0)
    await page.reload()
    await open()
    await expect(select.locator('option:checked')).toHaveText('自动解析')
    await expect(select.getByRole('option', { name, exact: true })).toHaveCount(0)
    await expect.poll(async () => (await state()).profiles.length).toBe(0)
    expect((await report()).a[0].data.asrLatencyMs).toBe(420)
    expect(calls).toHaveLength(1)
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})
