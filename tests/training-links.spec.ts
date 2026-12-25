import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import express from 'express'
import { expect, test } from '@playwright/test'
import { newWorkspace } from './commitFixture'

test('从原话连续标注，回看来源后恢复编辑，整段会话可评最终得分', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const sessions = prefix + '/api/sessions'
  const customer = '连续标注测试'
  const created = await page.request.post(sessions, { data: { name: customer, agentId: 'mia' } })
  expect(created.ok()).toBeTruthy()
  const { id } = await created.json()
  const questions = ['查询昨天的订单', '查询物流', '谢谢']
  for (const text of questions) {
    expect((await page.request.post(sessions + '/' + id + '/messages', { data: { text } })).ok()).toBeTruthy()
  }
  await page.goto(prefix + '/studio#quality?tab=metrics')
  await page.getByLabel('搜索轮次').fill(customer)
  await page.locator('.tm-item').filter({ hasText: questions[0] }).click()
  await page.getByRole('dialog').getByRole('button', { name: '训练标注' }).click()
  const desk = page.locator('.ta-page')
  const prompt = desk.locator('#ta-prompt')
  const answer = desk.getByLabel('标准答案', { exact: true })
  const click = (name: string) => desk.getByRole('button', { name, exact: true }).click()
  await expect(prompt).toHaveValue(questions[0])
  await expect(prompt).not.toBeEditable()
  await expect(answer).toHaveValue('')
  await click('采用原回复')
  await expect(answer).not.toHaveValue('')
  await click('保存并下一轮')
  await expect(prompt).toHaveValue(questions[1])
  await expect(answer).toBeFocused()
  await answer.fill('正在查询，请稍候。')
  await desk.locator('.tm-related').filter({ hasText: customer }).click()
  await expect(page.locator('.tm-copy')).toHaveText(questions[1])
  await page.goBack()
  await expect(answer).toHaveValue('正在查询，请稍候。')
  await answer.press('Control+Enter')
  await expect(prompt).toHaveValue(questions[2])
  await expect(answer).toBeFocused()
  await desk
    .locator('.ta-modes')
    .getByRole('button', { name: /Trajectory/ })
    .click()
  await click('选择会话轮次')
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('searchbox').fill(questions[0])
  await dialog.locator('.ta-turn').click()
  await expect(desk.locator('.tf-read').first()).toHaveText(questions[0])
  await expect(desk.locator('.tf-step textarea')).toHaveCount(0)
  await desk.getByLabel('最终得分', { exact: true }).fill('85')
  // A final backchannel without an answer must not become a complete turn.
  await click('保存标注')
  await expect(desk.getByRole('alert')).toHaveText('请至少提供两轮完整对话')
  await desk.getByLabel('结束轮次').selectOption({ index: 1 })
  await expect(desk.getByLabel('最终得分', { exact: true })).toHaveValue('')
  await desk.getByLabel('最终得分', { exact: true }).fill('90')
  await click('保存标注')
  await click('记录与导出 · 3')
  await expect(desk.getByLabel('数据来源')).toHaveValue('live')
  await desk.getByLabel('标注类型').selectOption('trajectory')
  await click('全选')
  await click('预览导出')
  const data = JSON.parse((await dialog.locator('pre').textContent())!)
  expect(data.score).toBe(90)
  expect(
    data.messages
      .filter((m: { role: string }) => m.role === 'user')
      .map((m: { content: string }) => m.content),
  ).toEqual(questions.slice(0, 2))
})

test('从偏好实验带入同题不同回答，人工确认后才会新增标注', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/evidence'
  const rules = await page.request.post(api + '/rules/publish', {
    data: {
      base: null,
      note: '偏好标注准备',
      gates: [],
      checks: [{ id: randomUUID(), type: 'includes', name: '时效', value: '工作日' }],
    },
  })
  expect(rules.ok()).toBeTruthy()
  const prompt = '退款多久到账？'
  for (const [run, reply] of [
    ['A', '一般需要三个工作日。'],
    ['B', '很快。'],
  ]) {
    const result = await page.request.post(api + '/import', {
      data: { run, rows: [{ sampleId: 'example-1', userText: prompt, reply }] },
    })
    expect(result.ok()).toBeTruthy()
  }
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await page.locator('.ev-tabs').getByRole('button', { name: '偏好对齐' }).click()
  await page.getByRole('button', { name: /带入训练标注/ }).click()
  const desk = page.locator('.ta-page')
  await expect(desk.locator('#ta-prompt')).toHaveValue(prompt)
  await expect(desk.getByLabel('回答 A')).toHaveValue('一般需要三个工作日。')
  await expect(desk.getByLabel('回答 B')).toHaveValue('很快。')
  await expect(desk.getByText('记录与导出 · 0')).toBeVisible()
  expect(page.url()).not.toContain(encodeURIComponent(prompt))
  await desk.getByRole('button', { name: '保存标注' }).click()
  await expect(desk.getByRole('alert')).toContainText('请选择偏好判断')
  await desk.getByRole('button', { name: 'A 更好' }).click()
  await desk.getByRole('button', { name: '保存标注' }).click()
  await expect(desk.getByText('记录与导出 · 1')).toBeVisible()
})

test('本地模型按确认次数实际生成，锁定原文和采样，评分后导出组内奖励', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const calls: unknown[] = []
  const upstream = express()
    .use(express.json())
    .post('/v1/chat/completions', (req, res) => {
      calls.push(req.body.messages)
      res.json({
        choices: [
          { message: { role: 'assistant', content: '真实链路候选' + calls.length }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      })
    })
    .listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  try {
    const addr = upstream.address()
    if (!addr || typeof addr === 'string') throw Error('local server')
    const result = await page.request.post(prefix + '/api/models', {
      data: {
        kind: 'chat',
        provider: 'openai',
        model: 'fixture',
        name: '本机测试',
        active: true,
        baseUrl: 'http://127.0.0.1:' + addr.port + '/v1',
        apiKey: randomUUID(),
        stream: false,
      },
    })
    expect(result.status()).toBe(201)
    const prompt = '怎么查物流？'
    await page.goto(prefix + '/studio#quality?tab=training')
    const desk = page.locator('.ta-page')
    await desk.locator('.ta-modes').getByRole('button', { name: /GRPO/ }).click()
    await desk.locator('#ta-prompt').fill(prompt)
    await desk.getByRole('button', { name: '模型采样' }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByLabel('采样数量').selectOption('2')
    expect(calls).toEqual([])
    await dialog.getByRole('button', { name: /确认采样 · 2/ }).click()
    await expect(dialog).toHaveCount(0)
    const messages = [{ role: 'user', content: prompt }]
    expect(calls).toEqual([messages, messages])
    await expect(desk.locator('#ta-prompt')).not.toBeEditable()
    await expect(desk.getByLabel('采样 ID')).not.toBeEditable()
    for (const [id, n] of [
      ['A', '1'],
      ['B', '2'],
    ]) {
      await expect(desk.getByLabel('回答 ' + id)).not.toBeEditable()
      await expect(desk.getByLabel('回答 ' + id)).toHaveValue('真实链路候选' + n)
      await desk.getByLabel('奖励值 ' + id).fill(n)
    }
    await desk.getByRole('button', { name: '保存标注' }).click()
    await desk.getByRole('button', { name: '记录与导出 · 1' }).click()
    await desk.getByRole('button', { name: '全选' }).click()
    await desk.getByRole('button', { name: '预览导出' }).click()
    expect(JSON.parse((await dialog.locator('pre').textContent())!)).toMatchObject({
      prompt,
      policy: expect.stringMatching(/^openai\/fixture@/),
      responses: ['真实链路候选1', '真实链路候选2'],
      rewards: [1, 2],
      relative_rewards: [-1, 1],
    })
  } finally {
    upstream.closeAllConnections()
    upstream.close()
  }
})

test('逐轮定位上下文问题，改写并导出轨迹，不把未评轮次算作通过', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#quality?tab=training')
  const desk = page.locator('.ta-page')
  const click = (name: string) => desk.getByRole('button', { name, exact: true }).click()
  const field = (name: string) => desk.getByLabel(name, { exact: true })
  await desk
    .locator('.ta-modes')
    .getByRole('button', { name: /Trajectory/ })
    .click()
  await desk.locator('#ta-prompt').fill('能改收货地址吗？')
  await field('步骤 2').fill('可以，请问包裹是否已发货？')
  await field('步骤 3').fill('已经发货了。')
  await field('步骤 4').fill('请在订单页直接修改。')
  await click('添加一轮')
  await field('步骤 5').fill('页面没有修改按钮。')
  await field('步骤 6').fill('我帮您联系承运商确认。')
  await click('通过')
  await click('下一轮')
  await click('需改进')
  await field('关键轮').check()
  await click('下一轮')
  await field('最终得分').fill('65')
  await click('保存标注')
  await expect(desk.getByRole('alert')).toContainText('请为需改进的轮次选择问题类别')
  await desk.getByRole('combobox', { name: '问题类别' }).selectOption('context')
  const correction = '已发货的包裹需要先向承运商确认能否改址，我帮您查询。'
  await desk.getByRole('textbox', { name: '建议回复' }).fill('请在订单页直接修改。')
  await click('保存标注')
  await expect(desk.getByRole('alert')).toContainText('建议回复需要与原回复不同')
  await desk.getByRole('textbox', { name: '建议回复' }).fill(correction)
  await field('单轮备注').fill('内部复核专用')
  await click('部分解决')
  await click('保存标注')
  await click('记录与导出 · 1')
  await desk.locator('.ta-summary').click()
  const modal = page.getByRole('dialog')
  await expect(modal).toContainText('已复核轮次 2 / 3')
  await expect(modal).toContainText('首个问题轮次 · 2')
  await expect(modal).toContainText('本轮未评')
  await modal.getByRole('button', { name: '只看问题轮和关键轮' }).click()
  await expect(modal.locator('.ta-review')).toHaveCount(1)
  await expect(modal).toContainText(correction)
  await expect(modal).toContainText('内部复核专用')
  await page.keyboard.press('Escape')
  await click('全选')
  await click('预览导出')
  const json = (await modal.locator('pre').textContent())!
  expect(json).not.toContain('内部复核专用')
  expect(JSON.parse(json)).toMatchObject({
    score: 65,
    outcome: 'partial',
    turn_reviews: [
      { turn: 1, verdict: 'pass' },
      { turn: 2, verdict: 'issue', key: true, issue: 'context', correction },
    ],
  })
  await page.keyboard.press('Escape')
  await click('返回标注')
  await field('步骤 4').fill('我帮您查询承运商。')
  await expect(field('最终得分')).toHaveValue('')
  await expect(desk.getByRole('button', { name: '部分解决' })).toHaveAttribute('aria-pressed', 'false')
  await expect(desk.locator('.tr-list button').first()).toContainText('通过')
  await expect(desk.locator('.tr-list button').nth(1)).toContainText('未复核')
})
