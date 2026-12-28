import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const first = '想查订单 SC20260519 现在什么状态'
async function importRows(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const link = prefix + '/studio#evaluations?tab=evidence'
  await page.goto(link)
  await button(page, '导入数据').first().click()
  const modal = page.getByRole('dialog', { name: '导入数据' })
  await modal.getByLabel('评测批次').fill('来电抽检')
  await modal
    .getByLabel('粘贴数据')
    .fill(
      [
        'sampleId,userText,expectedIntent,intent',
        'call-1,' + first + ',订单查询,unknown',
        'call-2,快递在什么地方,logistics.query,logistics.query',
        'call-3,咨询开票,,order.query',
      ].join('\n'),
    )
  await button(page, '预览解析').click()
  await button(page, '确认导入').click()
  await expect(modal).toHaveCount(0)
  await button(page, '转回归用例').click()
  const dialog = page.getByRole('dialog', { name: '回归验证' })
  await expect(dialog).toBeVisible()
  return {
    prefix,
    api,
    link,
    dialog,
    state: async (): Promise<State> => (await page.request.get(api + '/state')).json(),
  }
}

test('CSV 原话批量转回归，脱敏后试跑、跳意图返回、仅收录确认项、运行正式回归并重载', async ({ page }) => {
  const { dialog, state } = await importRows(page)
  const initial = await state()
  const text = dialog.getByLabel('回归原话')
  const sample = '查订单 SC20260519 状态'
  await expect(text).toHaveValue(first)
  await expect(dialog.getByLabel('预期意图')).toHaveValue('order.query')
  await dialog.getByLabel('仅看异常').check()
  await expect(dialog.locator('.rg-item')).toHaveCount(1)
  await dialog.getByLabel('仅看异常').uncheck()
  await button(page, '选中前 3 条').click()
  await expect(button(page, '沙盒试跑')).toBeDisabled()
  await button(page, '补全原话与预期意图').click()
  await expect(dialog.getByLabel('预期意图')).toHaveValue('')
  await dialog.getByLabel('选择样本 call-3').uncheck()
  await dialog.getByRole('button', { name: /call-1/ }).click()
  await text.fill(sample)
  await button(page, '沙盒试跑').click()
  await expect(dialog.locator('.rg-result')).toContainText('试跑通过')
  await expect(dialog.locator('.rg-bottom')).toContainText('沙盒通过 2 / 2')
  await button(page, '编辑意图规则').click()
  await expect(page.getByRole('dialog', { name: '编辑意图' }).getByLabel('意图标识')).toHaveValue(
    'order.query',
  )
  await page.keyboard.press('Escape')
  await expect(text).toHaveValue(sample)
  await expect(button(page, '确认加入回归')).toBeDisabled()
  await button(page, '沙盒试跑').click()
  await expect(button(page, '确认加入回归')).toBeEnabled()
  const before = await state()
  expect(before.evaluations).toEqual(initial.evaluations)
  expect(before.tasks).toEqual(initial.tasks)
  expect(before.sessions).toEqual(initial.sessions)
  await button(page, '确认加入回归').click()
  await expect(dialog).toContainText('已加入 2')
  await button(page, '查看本次用例').click()
  await expect(page.locator('.op-stack').filter({ hasText: sample })).toBeVisible()
  await expect(page.locator('.op-example:not(.op-labels)')).toHaveCount(2)
  await expect(button(page, '运行全部测试')).toHaveCount(0)
  await button(page, '只运行本批').click()
  await expect(page.locator('.op-example').filter({ hasText: sample })).toContainText('已通过')
  await expect(page.locator('.op-example:not(.op-labels)')).toHaveCount(2)
  const scoped = (await state()).evaluations
  expect(scoped.filter((e) => initial.evaluations.some((old) => old.id === e.id))).toEqual(
    initial.evaluations,
  )
  expect(scoped.filter((e) => e.origin?.kind === 'evidence' && e.at)).toHaveLength(2)
  await button(page, '查看全部用例').click()
  await expect(button(page, '只运行本批')).toHaveCount(0)
  await button(page, '运行全部测试').click()
  await expect.poll(async () => (await state()).evaluations.every((e) => e.at)).toBe(true)
  await expect(page.locator('.op-example').filter({ hasText: sample })).toContainText('已通过')
  await page.reload()
  await expect(page.locator('.op-example').filter({ hasText: sample })).toContainText('已通过')
  const saved = await state()
  expect(saved.evaluations).toHaveLength(initial.evaluations.length + 2)
  expect(JSON.stringify(saved.evaluations)).not.toContain(first)
  expect(saved.evaluations.find((r) => r.text === sample)?.origin?.kind).toBe('evidence')
  expect(await page.evaluate(() => JSON.stringify([history.state, location.href]))).not.toContain(
    'SC20260519',
  )
})

test('移动端沙盒故障重试，修改使试跑结果失效，原批次变化后拒绝写入', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 790 })
  const { dialog, state, api } = await importRows(page)
  const before = await state()
  await page.route('**/evaluations/rehearse', (route) => route.abort(), { times: 1 })
  await button(page, '沙盒试跑').click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await button(page, '沙盒试跑').click()
  await expect(button(page, '确认加入回归')).toBeEnabled()
  await dialog.getByLabel('回归原话').fill('我的包裹到哪里了')
  await expect(button(page, '确认加入回归')).toBeDisabled()
  await button(page, '沙盒试跑').click()
  await expect(dialog.locator('.rg-result')).toContainText('试跑未通过')
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  const batch = (await (await page.request.get(api + '/evidence')).json()).runs[0]
  expect(
    (
      await page.request.post(api + '/evidence/remove', {
        data: { run: batch.run, revision: batch.revision },
      })
    ).ok(),
  ).toBeTruthy()
  await button(page, '确认加入回归').click()
  await expect(dialog.getByRole('alert')).toContainText('已变化')
  expect((await state()).evaluations).toEqual(before.evaluations)
})

test('轮次复盘预填原话，未知预期需人选定，重复加入不增加权重，Esc 仅关闭最上层', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const { id } = await (
    await page.request.post(api + '/sessions', {
      data: { name: '回访质检', agentId: 'mia', channel: 'phone' },
    })
  ).json()
  const original = '帮我看看我的运费是多少'
  expect(
    (await page.request.post(api + '/sessions/' + id + '/messages', { data: { text: original } })).ok(),
  ).toBeTruthy()
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const input = (await state()).sessions[0].messages.find((m) => m.role === 'user')!
  await page.goto(prefix + '/studio#quality/' + input.id + '?tab=metrics')
  await button(page, '转回归用例').click()
  const modal = page.getByRole('dialog', { name: '回归验证' })
  await expect(modal.getByLabel('回归原话')).toHaveValue(original)
  await expect(button(page, '沙盒试跑')).toBeDisabled()
  await modal.getByLabel('预期意图').selectOption('knowledge.query')
  for (const i of [1, 0]) {
    await button(page, '沙盒试跑').click()
    await button(page, '确认加入回归').click()
    await expect(modal).toContainText('已加入 ' + i)
    await page.keyboard.press('Escape')
    await expect(modal).toHaveCount(0)
    await expect(page.locator('.td-title h2')).toContainText('轮次')
    if (i) await button(page, '转回归用例').click()
  }
  const matches = (await state()).evaluations.filter((e) => e.text === original)
  expect(matches).toHaveLength(1)
  expect(matches[0].origin).toEqual({ kind: 'turn', sessionId: id, messageId: input.id })
})

test('漏识别时从样本修改并保存关键词，返回原处验证修复，复测本批不改动其他结果', async ({ page }) => {
  const { dialog, state } = await importRows(page)
  const initial = await state()
  const text = dialog.getByLabel('回归原话')
  const message = '想问一下我的预购单进度'
  await text.fill(message)
  await dialog.getByLabel('选择样本 call-2').check()
  await button(page, '沙盒试跑').click()
  await button(page, '只选试跑未通过 1').click()
  await expect(dialog.getByLabel('选择样本 call-2')).not.toBeChecked()
  await expect(button(page, '确认加入回归')).toBeDisabled()
  await button(page, '沙盒试跑').click()
  await expect(dialog.locator('.rg-result')).toContainText('试跑未通过')
  await button(page, '编辑意图规则').click()
  const keywords = page.getByRole('dialog', { name: '编辑意图' }).getByLabel('关键词')
  await keywords.fill((await keywords.inputValue()) + '，预购单进度')
  await button(page, '保存意图').click()
  await expect(text).toHaveValue(message)
  await expect(button(page, '确认加入回归')).toBeDisabled()
  await button(page, '沙盒试跑').click()
  await expect(dialog.locator('.rg-result')).toContainText('试跑通过')
  await expect(dialog.locator('.rg-result')).toContainText('上次试跑 unknown')
  await expect(dialog).toContainText('可比 1 · 转为通过 1 · 新增失败 0')
  await button(page, '确认加入回归').click()
  await button(page, '查看本次用例').click()
  await button(page, '只运行本批').click()
  await expect(page.locator('.op-example').filter({ hasText: message })).toContainText('已通过')
  const final = await state()
  expect(final.evaluations.slice(0, initial.evaluations.length)).toEqual(initial.evaluations)
  expect(final.evaluations.at(-1)).toMatchObject({ text: message, actual: 'order.query', passed: true })
  expect(final.tasks).toEqual(initial.tasks)
})

test('规则改坏后标出新增失败，移动端修改输入不沿用上一次判定', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 })
  const { dialog } = await importRows(page)
  // Isolate keyword routing. An explicit order number also activates the built-in fallback.
  await dialog.getByLabel('回归原话').fill('我想查订单')
  await button(page, '沙盒试跑').click()
  await expect(dialog.locator('.rg-result')).toContainText('试跑通过')
  await button(page, '编辑意图规则').click()
  await page.getByRole('dialog', { name: '编辑意图' }).getByLabel('关键词').fill('预购单进度')
  await button(page, '保存意图').click()
  await button(page, '沙盒试跑').click()
  await expect(dialog.locator('.rg-result')).toContainText('上次试跑 order.query')
  await expect(dialog.locator('.rg-item[data-active=true]')).toContainText('新增失败')
  await expect(dialog).toContainText('可比 1 · 转为通过 0 · 新增失败 1')
  expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await dialog.getByLabel('回归原话').fill('问问预购单进度')
  await button(page, '沙盒试跑').click()
  await expect(dialog.locator('.rg-result')).toContainText('试跑通过')
  await expect(dialog).not.toContainText('上次试跑')
  await expect(dialog).not.toContainText('转为通过')
})

test('补槽复测沿用历史语境，改写后独立试跑，恢复原话再保存与正式复测均不触发新审批', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const { id } = await (
    await page.request.post(api + '/sessions', {
      data: { name: '补槽复测', agentId: 'mia', channel: 'chat' },
    })
  ).json()
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  for (const text of ['取消订单', '查物流 SC20260519', 'SC20260518']) {
    const response = await page.request.post(api + '/sessions/' + id + '/messages', { data: { text } })
    expect(response.ok()).toBeTruthy()
  }
  const live = await state()
  const anchor = live.sessions.find((s) => s.id === id)!.messages.findLast((m) => m.role === 'user')!
  expect(live.tasks[0]).toMatchObject({ status: 'waiting_approval', capabilityId: 'order.cancel' })
  await page.goto(prefix + '/studio#quality/' + anchor.id + '?tab=metrics')
  await button(page, '转回归用例').click()
  const modal = page.getByRole('dialog', { name: '回归验证' })
  const result = modal.locator('.rg-result')
  await modal.getByLabel('预期意图').selectOption('order.cancel')
  await button(page, '沙盒试跑').click()
  await expect(result).toContainText('带入前文 2 轮')
  await expect(result).toContainText('试跑通过')
  await modal.getByLabel('回归原话').fill('SC20260519')
  await expect(button(page, '确认加入回归')).toBeDisabled()
  await button(page, '沙盒试跑').click()
  await expect(result).toContainText('独立单轮验证')
  await expect(result).toContainText('order.query')
  await modal.getByLabel('回归原话').fill(anchor.text)
  await button(page, '沙盒试跑').click()
  await expect(result).toContainText('试跑通过')
  await button(page, '确认加入回归').click()
  await button(page, '查看本次用例').click()
  await button(page, '只运行本批').click()
  await expect(
    page.locator('.op-example').filter({ hasText: anchor.text }).filter({ hasText: 'order.cancel' }).first(),
  ).toContainText('已通过')
  await button(page, '编辑 ' + anchor.text).click()
  const form = page.getByRole('dialog', { name: '编辑测试用例' })
  await button(page, '试跑').click()
  await expect(form.locator('.op-trial')).toContainText('带入前文 2 轮')
  await expect(form.locator('.op-trial')).toContainText('试跑通过')
  await form.getByLabel('用户输入').fill('SC20260519')
  await button(page, '试跑').click()
  await expect(form.locator('.op-trial')).toContainText('独立单轮验证')
  await expect(form.locator('.op-trial')).toContainText('order.query')
  await page.reload()
  const saved = await state()
  expect(
    saved.evaluations.find((e) => e.origin?.kind === 'turn' && e.origin.messageId === anchor.id),
  ).toMatchObject({ actual: 'order.cancel', passed: true, origin: { sessionId: id } })
  expect(saved.tasks).toEqual(live.tasks)
})
