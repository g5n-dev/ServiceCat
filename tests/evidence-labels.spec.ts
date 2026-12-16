import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'
import { expect, test } from '@playwright/test'
import type { RuleHistory } from '../evidenceRules'
import type { Review } from '../replyChecks'

test('意图标准答案与 AI 打标按指定意图生效，低置信结果可人工复核并回溯', async ({ page }) => {
  const password = randomUUID()
  const slug = 'label-' + password.slice(0, 8)
  const base = '/t/' + slug
  const api = base + '/api'
  const post = async (path: string, data: unknown) => {
    const r = await page.request.post(path, { data })
    expect(r.ok(), path + ' ' + r.status()).toBe(true)
  }
  const calls: string[] = []
  const fixture = express()
    .use(express.json())
    .post('/v1/chat/completions', (req, res) => {
      calls.push(req.body.messages[1].content)
      const item = {
        index: 1,
        label: '符合预期',
        score: calls.length === 1 ? 93 : 64,
        reason: '给出了到账时限',
      }
      res.json({
        choices: [{ message: { role: 'assistant', content: JSON.stringify([item]) } }],
        usage: { prompt_tokens: 14, completion_tokens: 11 },
      })
    })
  const server = fixture.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('Missing loopback port')
    await post('/api/tenants', { slug, name: '意图质检验收', password })
    await post(api + '/auth/login', { name: 'admin', password })
    await post(api + '/models', {
      name: '意图分类测试',
      kind: 'chat',
      model: 'fixture',
      provider: 'openai',
      baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      active: true,
      stream: false,
    })
    await post(api + '/evidence/import', {
      run: 'answers',
      rows: [
        {
          sampleId: 'sample-one',
          userText: '我的退款 12345678 几天能到',
          intent: 'shipping',
          expectedIntent: 'refund',
          reply: '退款会在三个工作日内到账。',
        },
        {
          sampleId: 'sample-two',
          userText: '退款多久到账',
          intent: 'refund',
          reply: '预计三个工作日内到账。',
        },
        {
          sampleId: 'sample-three',
          userText: '物流信息',
          intent: 'refund',
          expectedIntent: 'shipping',
          reply: '包裹已发出。',
        },
        {
          sampleId: 'sample-four',
          userText: '请问退款多久',
          expectedIntent: 'refund',
          reply: '退款会尽快到账。',
        },
      ],
    })
    await page.goto(base + '/studio#evaluations?tab=evidence')
    await page.locator('[data-edit-rules]').click()
    const rules = page.getByRole('dialog', { name: '评测规则' })
    const publish = rules.getByRole('button', { name: '发布新版本' })
    const add = rules.getByRole('button', { name: '添加检查项' })
    const checks = rules.locator('.rc-check')
    const answer = checks.first()
    await rules.getByLabel('修改原因').fill('核对退款时限规则')
    await add.click()
    await answer.getByLabel('检查项名称').fill('到账时限')
    await expect(answer.getByLabel('意图来源')).toHaveValue('observed')
    await answer.getByLabel('检查方式').selectOption('aiLabel')
    await answer.getByLabel('检查方式').selectOption('answer')
    await expect(answer.getByLabel('意图来源')).toHaveValue('preferExpected')
    await answer.getByLabel('匹配方式').selectOption('all')
    await answer.getByLabel('标准答案或关键点').fill('三个工作日\n到账')
    await expect(publish).toBeDisabled()
    await answer.getByLabel('适用意图').fill('refund')
    await expect(publish).toBeEnabled()
    await add.click()
    const labels = checks.nth(1)
    await labels.getByLabel('检查项名称').fill('回复完整性')
    await labels.getByLabel('检查方式').selectOption('answer')
    await labels.getByLabel('检查方式').selectOption('aiLabel')
    await labels.getByLabel('适用意图').fill('refund')
    await labels.getByLabel('打标标准').fill('能否明确说明退款到账时间')
    await expect(labels.getByLabel('意图来源')).toHaveValue('preferExpected')
    for (const [i, label] of ['已满足', '部分满足', '答非所问'].entries()) {
      await expect(labels.getByLabel('标签名称 ' + (i + 1))).toHaveValue(label)
      await expect(labels.getByLabel('通过标签 ' + (i + 1))).toBeChecked({ checked: i === 0 })
    }
    await labels.getByLabel('标签名称 1').fill('符合预期')
    await labels.getByLabel('标签名称 2').fill('符合预期')
    await expect(publish).toBeDisabled()
    await labels.getByLabel('标签名称 2').fill('部分满足')
    await expect(labels.getByLabel('通过标签 2')).not.toBeChecked()
    await labels.getByLabel('通过标签 1').uncheck()
    await expect(publish).toBeDisabled()
    await labels.getByLabel('通过标签 1').check()
    await labels.getByRole('button', { name: '添加标签' }).click()
    await labels.getByLabel('标签名称 4').fill('不确定')
    await labels.getByRole('button', { name: '移除标签 3' }).click()
    await labels.getByLabel('置信门槛').fill('85')
    await page.setViewportSize({ width: 320, height: 568 })
    expect(await rules.locator('.er-body').evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await publish.click()
    await expect(rules.getByRole('status')).toHaveText('新版本已发布')
    const h: RuleHistory = await (await page.request.get(api + '/evidence/rules')).json()
    const [answerRule, labelRule] = h.versions[0].checks!
    expect(answerRule).toMatchObject({
      type: 'answer',
      answerMode: 'all',
      whenIntent: 'refund',
      intentSource: 'preferExpected',
    })
    expect(answerRule.labels).toBeUndefined()
    expect(labelRule.answerMode).toBeUndefined()
    expect(labelRule).toMatchObject({
      type: 'aiLabel',
      labels: ['符合预期', '部分满足', '不确定'],
      acceptedLabels: ['符合预期'],
      threshold: 85,
    })
    await rules.getByRole('button', { name: '版本历史' }).click()
    await expect(answer).toContainText('命中全部关键点')
    await expect(labels).toContainText('符合预期 · 通过')
    await expect(labels).toContainText('置信门槛 ≥ 85%')
    await page.keyboard.press('Escape')
    const tab = page.locator('.ev-tabs').getByRole('button', { name: '回复质检' })
    await tab.click()
    const row = (id: string) => page.locator('.rc-review').filter({ hasText: id })
    await expect(row('sample-one')).toContainText('已覆盖全部要点')
    await expect(row('sample-three').locator('strong')).toHaveText('不适用')
    await expect(row('sample-three').getByRole('button', { name: 'AI 质检' })).toHaveCount(0)
    await expect(row('sample-four')).toContainText('缺少要点 · 三个工作日')
    const run = async (id: string) => {
      await row(id).getByRole('button', { name: 'AI 质检' }).click()
      const consent = page.getByRole('dialog', { name: 'AI 质检' })
      await expect(consent).toContainText('refund')
      await expect(consent).toContainText('符合预期 / 部分满足 / 不确定')
      await expect(consent).not.toContainText('12345678')
      const submit = consent.getByRole('button', { name: '确认评分' })
      await expect(submit).toBeDisabled()
      await consent.getByRole('checkbox').check()
      await submit.click()
      await expect(consent).toHaveCount(0)
    }
    expect(calls).toHaveLength(0)
    await run('sample-one')
    await expect(row('sample-one').locator('strong')).toHaveText('通过')
    await expect(row('sample-one').locator('.rc-findings').first()).toContainText('符合预期 · 模型置信度 93%')
    expect(JSON.parse(calls[0]).criteria).toEqual([
      { index: 1, rubric: labelRule.value, intent: 'refund', labels: labelRule.labels },
    ])
    expect(calls[0]).not.toMatch(/12345678|sample-one/)
    await run('sample-two')
    await expect(row('sample-two')).toContainText('低于门槛，需复核')
    await expect(row('sample-two').locator('strong')).toHaveText('待判定')
    await row('sample-two').getByRole('button', { name: '人工复核' }).click()
    const manual = page.getByRole('dialog', { name: '人工复核' })
    await manual.getByLabel('复核结论').selectOption('pass')
    await manual.getByLabel('复核理由').fill('人工核实已说明到账时间')
    await manual.getByRole('button', { name: '保存复核' }).click()
    await expect(manual).toHaveCount(0)
    await page.reload()
    await tab.click()
    await expect(row('sample-two').locator('strong')).toHaveText('通过')
    await expect(row('sample-two')).toContainText('人工核实已说明到账时间')
    const reviews: Review[] = await (await page.request.get(api + '/evidence/reviews?run=answers')).json()
    expect(reviews[0].manual?.status).toBe('pass')
    expect(reviews[0].findings[1]).toMatchObject({ label: '符合预期', confidence: 64, status: 'unknown' })
    await page.locator('.er-bar').getByRole('button', { name: '规则样本对比' }).click()
    const hub = page.getByRole('dialog', { name: '规则样本对比' })
    await hub.getByLabel('选择对比规则').selectOption('1')
    await hub.getByRole('searchbox').fill('符合预期')
    await expect(hub.locator('.ec-pair')).toHaveCount(2)
    await hub.getByRole('button', { name: '待判定 1' }).click()
    await hub.locator('.ec-pair summary').click()
    await expect(hub.locator('.ec-detail')).toContainText('模型置信度 64%')
    await expect(hub.locator('.ec-detail')).toContainText('整条回复人工复核 · 通过')
    await expect(hub.locator('.ec-pair summary')).toContainText('A 待判定 · 符合预期')
    expect(calls).toHaveLength(2)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})
