import { randomUUID } from 'node:crypto'
import type { State } from '../shared'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { defaultClarification } from '../clarification'
import { newWorkspace } from './commitFixture'

test('智能体独立配置消歧，跨原因校验和还原，保存后按原文追问', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async () => (await (await page.request.get(api + '/state')).json()).agents[0]
  const before = await state()
  await page.goto(prefix + '/studio#agents')
  await page.getByRole('button', { name: '配置', exact: true }).click()
  const editor = page.getByRole('dialog', { name: '智能体配置' })
  const button = (name: string) => editor.getByRole('button', { name, exact: true })
  await button('消歧话术').click()
  const score = editor.getByLabel('最低 ASR 置信度')
  const merge = editor.getByRole('switch', { name: '合并等价的只读查询' })
  const reason = editor.getByLabel('消歧原因')
  const script = editor.getByRole('textbox', { name: '追问内容' })
  const save = button('保存智能体')
  await expect(score).toHaveValue(String(defaultClarification.minConfidence))
  await expect(merge).toBeChecked()
  await expect(reason.locator('option')).toHaveCount(6)
  await expect(script).toHaveValue(defaultClarification.low)
  for (const v of ['', '-0.1', '1.1']) {
    await score.fill(v)
    await expect(save).toBeDisabled()
  }
  for (const v of ['0', '1', '0.85']) {
    await score.fill(v)
    await expect(save).toBeEnabled()
  }
  const message = '抱歉，刚才没听清。请您再说一次要办理的业务和订单号。'
  await script.fill('  ' + message + '  ')
  await expect(editor.locator('.clarification-preview')).toContainText(message)
  if (process.env.SERVICECAT_CLARIFICATION_SHOTS) {
    await page.mouse.move(10, 10)
    await score.blur()
    await script.blur()
    await page.screenshot({
      path: join(process.env.SERVICECAT_CLARIFICATION_SHOTS, 'clarification.png'),
      animations: 'disabled',
    })
  }
  await merge.click()
  await reason.selectOption('competing')
  await script.fill(' '.repeat(8))
  await expect(save).toBeDisabled()
  await script.fill('请'.repeat(241))
  await expect(save).toBeDisabled()
  await button('主题约束').click()
  await expect(save).toBeDisabled()
  await editor.getByRole('alert').getByRole('button', { name: '消歧话术' }).click()
  await expect(reason).toHaveValue('competing')
  await button('还原此条默认话术').click()
  await expect(script).toHaveValue(defaultClarification.competing)
  await reason.selectOption('choice')
  const choice = '请确认 {topic} 对应哪项业务。'
  await script.fill(choice)
  await expect(editor.locator('.clarification-preview p')).toHaveText(choice)
  await save.click()
  await expect(editor).toHaveCount(0)
  const after = await state()
  expect(after.clarification).toEqual({
    ...defaultClarification,
    minConfidence: 0.85,
    mergeReads: false,
    low: message,
    choice,
  })
  expect(after.topic).toEqual(before.topic)
  const session = await page.request.post(api + '/sessions', {
    data: { agentId: after.id, name: '订单查询' },
  })
  const { id } = await session.json()
  const response = await page.request.post(api + '/sessions/' + id + '/messages', {
    data: { role: 'user', text: '查询订单 SC20260519', recognition: { confidence: 0.8 } },
  })
  expect(response.ok()).toBeTruthy()
  const { sessions } = await (await page.request.get(api + '/state')).json()
  expect(sessions[0].messages.at(-1).text).toBe(message)
})

test('英文窄屏编辑消歧时不溢出，长文本原样显示', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/studio#agents')
  await page.getByRole('button', { name: '外观与语言' }).click()
  await page.getByRole('radio', { name: 'English' }).check()
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 320, height: 568 })
  await page.getByRole('button', { name: 'Configure', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Agent settings' })
  await editor.getByRole('button', { name: 'Clarifications' }).click()
  await editor.getByLabel('Reason for clarification').selectOption('slots')
  await editor.getByLabel('Follow-up message').fill('A'.repeat(240))
  await expect(editor.getByRole('button', { name: 'Save agent' })).toBeEnabled()
  await expect(editor.getByLabel('Minimum ASR confidence')).toBeVisible()
  expect(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await editor.getByRole('button', { name: 'Reset this message' }).click()
  await expect(editor.getByLabel('Follow-up message')).toHaveValue(defaultClarification.slots)
})

test('运营可以更新其他字段，不能移除或复制管理员的消歧设置', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const agents = async () => ((await (await page.request.get(api + '/state')).json()) as State).agents
  const first = (await agents())[0]
  const clarification = { ...defaultClarification, minConfidence: 0.91 }
  expect((await page.request.post(api + '/agents', { data: { ...first, clarification } })).ok()).toBeTruthy()
  const credentials = { name: 'operator', password: randomUUID() }
  expect(
    (await page.request.post(api + '/auth/users', { data: { ...credentials, role: 'operator' } })).status(),
  ).toBe(201)
  expect((await page.request.post(api + '/auth/login', { data: credentials })).ok()).toBeTruthy()
  await page.goto(prefix + '/studio#agents/' + first.id)
  const editor = page.getByRole('dialog')
  await expect(editor).toBeVisible()
  await expect(editor.getByRole('button', { name: '消歧话术' })).toHaveCount(0)
  await expect(editor.getByRole('button', { name: '删除' })).toHaveCount(0)
  await editor.getByLabel('简介').fill('保留现有配置')
  const save = editor.getByRole('button', { name: '保存智能体' })
  await save.click()
  await expect(editor).toHaveCount(0)
  expect((await agents())[0]).toMatchObject({ description: '保留现有配置', clarification })
  await page.getByRole('button', { name: '复制智能体' }).click()
  await save.click()
  await expect(editor).toHaveCount(0)
  const list = await agents()
  expect(list).toHaveLength(2)
  expect(list.find((a) => a.id !== first.id)?.clarification).toBeUndefined()
})
