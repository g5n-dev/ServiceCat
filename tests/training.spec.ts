import { readFile } from 'node:fs/promises'
import { expect, test, type Page } from '@playwright/test'
import type { TrainingFormat } from '../training'
import { newWorkspace } from './commitFixture'

async function openDesk(page: Page) {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#quality?tab=training')
  const desk = page.locator('.ta-page')
  await expect(desk.getByRole('heading', { name: '训练标注', exact: true })).toBeVisible()
  return desk
}

async function downloadRows(page: Page, format: TrainingFormat, used: number, count: number) {
  const library = page.locator('.ta-library')
  await library.getByLabel('导出格式').selectOption(format)
  await library.getByRole('button', { name: '预览导出' }).click()
  const dialog = page.getByRole('dialog', { name: '预览导出' })
  await expect(dialog).toContainText(`采用标注 ${used} 跳过 ${9 - used} JSONL ${count} 行`)
  const [file] = await Promise.all([
    page.waitForEvent('download'),
    dialog.getByRole('button', { name: '下载 JSONL' }).click(),
  ])
  expect(file.suggestedFilename()).toMatch(new RegExp(`^servicecat-manual-${format}-[0-9-]+\\.jsonl$`))
  const jsonl = await readFile(await file.path(), 'utf8')
  expect(jsonl.endsWith('\n')).toBe(true)
  const lines = jsonl.slice(0, -1).split('\n')
  expect(lines).toHaveLength(count)
  expect((await dialog.locator('pre').textContent())?.trimEnd()).toBe(lines.slice(0, 3).join('\n'))
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>)
}

test('手动标注八类样本，修订后逐一核验十种 JSONL 导出及跳过规则', async ({ page }) => {
  const desk = await openDesk(page)
  const field = (name: string) => desk.getByLabel(name, { exact: true })
  const click = (name: string) => desk.getByRole('button', { name, exact: true }).click()
  const choose = (method: string) => desk.locator('.ta-modes').getByRole('button', { name: method }).click()
  const prompt = '查一下订单进度'
  const reason = '内部审核备注，仅原始标注可见'
  const answer = '已发货。\n可在“我的订单”里查看。'
  const save = async () => {
    await click('保存标注')
    await expect(desk.locator('form h2')).toContainText('v1')
  }

  await field('客户原话 · Prompt').fill(prompt)
  await field('标准答案').fill('已发货。')
  await field('标注理由（选填）').fill(reason)
  await save()
  await page.reload()
  await click('记录与导出 · 1')
  await desk.locator('.ta-summary').filter({ hasText: prompt }).click()
  const details = page.getByRole('dialog', { name: '标注详情' })
  await expect(details).toContainText(reason)
  await details.getByRole('button', { name: '修订标注' }).click()
  await field('标准答案').fill(answer)
  await field('标准答案').press('Control+Enter')
  await expect(desk.locator('form h2')).toContainText('v2')

  await choose('Pointwise')
  await field('待评回复').fill('明天到。')
  await click('保存标注')
  await expect(desk.getByRole('alert')).toContainText('请为每一项选择有效分数')
  const score = desk.getByRole('slider', { name: '拖动调整 质量评分' })
  const hint = page.getByRole('tooltip')
  await score.hover()
  await expect(hint).toHaveText('未评分')
  await expect(field('质量评分')).toHaveValue('')
  await score.press('End')
  await expect(hint).toHaveText('100 / 100')
  await score.press('Home')
  await expect(hint).toHaveText('0 / 100')
  await expect(field('质量评分')).toHaveValue('0')
  await field('质量评分').fill('85')
  await expect(score).toHaveAttribute('aria-valuetext', '85 / 100')
  await save()

  await choose('Pairwise')
  await field('回答 A').fill('请等待')
  await field('回答 B').fill('包裹已出库')
  await click('B 更好')
  await save()
  await click('新建标注')
  await field('客户原话 · Prompt').fill('能退货吗')
  await field('回答 A').fill('可以。')
  await field('回答 B').fill('支持。')
  await click('同样好')
  await expect(desk.getByRole('status')).toContainText('跳过 RM 和 DPO')
  await save()

  await choose('Listwise')
  await field('客户原话 · Prompt').fill(prompt)
  await click('添加回答')
  await click('添加回答')
  for (const id of 'ABCD') await field('回答 ' + id).fill('候选' + id)
  await click('上移回答 C')
  await expect(desk.locator('.tf-order')).toHaveText('A > C > B > D')
  await expect(desk.locator('summary')).toContainText('6 个偏好对')
  await save()

  await choose('Multi-dimensional')
  await field('待评回复').fill(answer)
  for (const score of ['共情 4 分', '人设 5 分', '逻辑 3 分']) await click(score)
  await click('添加维度')
  await field('维度名称 4').fill('共 情')
  await expect(field('维度名称 4')).toHaveAttribute('aria-invalid', 'true')
  await field('维度名称 4').fill('准确度')
  await click('准确度 5 分')
  await save()

  await choose('Trajectory')
  await field('步骤 2').fill('请提供单号。')
  await field('步骤 3').fill('SC123')
  await field('步骤 4 角色').selectOption('operator')
  await field('步骤 4').fill(answer)
  await field('最终得分').fill('90')
  await save()

  await choose('PPO-RLHF')
  await field('采样策略').fill('policy-v1')
  await field('采样 ID').fill('run-1')
  await field('生成回复').fill('无法查询')
  await field('奖励值').fill('-1.5')
  await save()

  await choose('GRPO')
  await field('采样策略').fill('policy-v2')
  await field('采样 ID').fill('run-2')
  await field('回答 A').fill('请等待')
  await field('回答 B').fill('已发货')
  await field('奖励值 B').fill('2')
  await click('保存标注')
  await expect(desk.getByRole('alert')).toContainText('零分也需要明确填写')
  await field('奖励值 A').fill('0')
  await desk.locator('summary').click()
  await expect(desk.locator('details pre')).toContainText('relative_rewards')
  await save()

  await click('记录与导出 · 9')
  await click('全选')
  const rows = (format: TrainingFormat, used = 1, count = 1) => downloadRows(page, format, used, count)
  expect(await rows('sft')).toEqual([{ prompt, response: answer }])
  expect(await rows('pointwise')).toEqual([{ prompt, response: '明天到。', score: 85 }])
  expect(await rows('listwise')).toEqual([{ prompt, responses: ['候选A', '候选C', '候选B', '候选D'] }])
  for (const format of ['rm', 'dpo'] as const) {
    expect(await rows(format, 2, 7)).toEqual(
      expect.arrayContaining([
        { prompt, chosen: '包裹已出库', rejected: '请等待' },
        ...['AC', 'AB', 'AD', 'CB', 'CD', 'BD'].map(([a, b]) => ({
          prompt,
          chosen: '候选' + a,
          rejected: '候选' + b,
        })),
      ]),
    )
  }
  expect(await rows('dimensions')).toEqual([
    { prompt, response: answer, dimensions: { 共情: 4, 人设: 5, 逻辑: 3, 准确度: 5 } },
  ])
  expect(await rows('trajectory')).toEqual([
    {
      messages: [
        { role: 'user', content: prompt },
        { role: 'assistant', content: '请提供单号。' },
        { role: 'user', content: 'SC123' },
        { role: 'operator', content: answer },
      ],
      score: 90,
    },
  ])
  expect(await rows('ppo')).toEqual([
    { prompt, response: '无法查询', reward: -1.5, policy: 'policy-v1', rollout_id: 'run-1' },
  ])
  expect(await rows('grpo')).toEqual([
    {
      prompt,
      responses: ['请等待', '已发货'],
      rewards: [0, 2],
      relative_rewards: [-1, 1],
      policy: 'policy-v2',
      rollout_id: 'run-2',
    },
  ])
  const raw = await rows('raw', 9, 9)
  expect(raw.find((r) => r.kind === 'sft')).toMatchObject({
    prompt,
    note: reason,
    scope: 'manual',
    revision: 2,
    reviewer: expect.any(String),
    label: { kind: 'sft', response: answer },
  })
  expect(raw.find((r) => r.prompt === '能退货吗')).toMatchObject({
    label: { kind: 'pairwise', choice: 'tie' },
  })
})

test('窄屏下中英双语八类表单可达，保护草稿、核对不兼容的导出并删除当前记录', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 660 })
  const desk = await openDesk(page)
  const modes = desk.locator('.ta-modes')
  const checkLayout = async (name: string) => {
    const overflow = await desk.evaluate((el) => el.scrollWidth - el.clientWidth)
    expect(overflow, name).toBeLessThanOrEqual(1)
  }
  for (const lang of ['zh-CN', 'en']) {
    if (lang === 'en') {
      await page.getByRole('button', { name: '外观与语言' }).click()
      await page.getByRole('radio', { name: '深色', exact: true }).check()
      await page.getByRole('radio', { name: 'English' }).check()
      await page.keyboard.press('Escape')
      await expect(desk.getByRole('heading', { name: 'Training labels' })).toBeVisible()
    }
    for (const method of [
      'Pointwise',
      'Pairwise',
      'Listwise',
      'Multi-dimensional',
      'Trajectory',
      'PPO-RLHF',
      'GRPO',
      'SFT',
    ]) {
      const mode = modes.getByRole('button', { name: method })
      await mode.click()
      await expect(mode).toHaveAttribute('aria-pressed', 'true')
      await checkLayout(lang + ' ' + method)
      if (lang === 'en') expect(await desk.innerText(), method).not.toMatch(/\p{Script=Han}/u)
    }
  }
  const answer = desk.getByLabel('Reference answer', { exact: true })
  await desk.getByLabel(/Prompt/).fill('Track my order')
  await answer.fill('Open your orders.')
  await modes.getByRole('button', { name: 'Pairwise' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toHaveAccessibleName('Discard the unsaved label?')
  await dialog.getByRole('button', { name: 'Keep editing' }).click()
  await expect(answer).toHaveValue('Open your orders.')
  await desk.getByRole('button', { name: 'Save label' }).click()
  await desk.getByRole('button', { name: 'Records & export · 1' }).click()
  await checkLayout('Library')
  await desk.getByRole('button', { name: 'Select all' }).click()
  await desk.getByLabel('Export format').selectOption('dpo')
  await desk.getByRole('button', { name: 'Preview export' }).click()
  await expect(dialog).toContainText('JSONL 0')
  await expect(dialog.getByRole('button', { name: 'Download JSONL' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  const remove = desk.getByRole('button', { name: 'Delete label Track my order' })
  await remove.click()
  await expect(dialog).toContainText('Track my order')
  await page.keyboard.press('Escape')
  await remove.click()
  await dialog.getByRole('button', { name: /Delete|Confirm deletion/ }).click()
  await expect(desk).toContainText('No labels match the current source and filters.')
  await desk.getByRole('button', { name: 'Back to editor' }).click()
  await expect(answer).toHaveValue('')
  await expect(desk.getByRole('button', { name: 'Save label' })).toBeEnabled()
})

test('删除正在修订的记录时保留未保存正文，重新提交后从首版开始', async ({ page }) => {
  const desk = await openDesk(page)
  const answer = desk.getByLabel('标准答案', { exact: true })
  const click = (name: string) => desk.getByRole('button', { name, exact: true }).click()
  await desk.getByLabel('客户原话 · Prompt').fill('如何开票')
  await answer.fill('请先联系客服')
  await click('保存标注')
  await expect(desk.locator('form h2')).toContainText('v1')
  await answer.fill('请在订单详情里申请电子发票')
  await click('记录与导出 · 1')
  await click('删除标注 如何开票')
  await page.getByRole('dialog').getByRole('button', { name: '确认删除' }).click()
  await expect(desk).toContainText('当前来源和条件下还没有标注')
  await click('返回标注')
  await expect(answer).toHaveValue('请在订单详情里申请电子发票')
  await click('保存标注')
  await expect(desk.locator('form h2')).toContainText('v1')
  await click('记录与导出 · 1')
  await desk.locator('.ta-summary').click()
  const detail = page.getByRole('dialog', { name: '标注详情' })
  await expect(detail).toContainText('请在订单详情里申请电子发票')
  await expect(detail).not.toContainText('请先联系客服')
})
