import { randomUUID } from 'node:crypto'
import { test, expect } from '@playwright/test'
import type { State } from '../shared.ts'
import { newWorkspace } from './commitFixture.ts'

test('工作台限制模型路数，保存优先窗口，运营只读，管理员可恢复单路', async ({ page, browser, baseURL }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const create = async (name: string, kind = 'chat'): Promise<string> => {
    const saved = await page.request.post(api + '/models', {
      data: { name, kind, model: name, provider: 'openai', baseUrl: 'http://127.0.0.1:4321/v1' },
    })
    expect(saved.status()).toBe(201)
    return (await saved.json()).id
  }
  const large = await create('large')
  const small = await create('small')
  const backup = await create('backup')
  await create('other')
  await create('speaker', 'tts')
  const agent = async () => ((await (await page.request.get(api + '/state')).json()) as State).agents[0]
  const link = prefix + '/studio#agents/' + (await agent()).id
  await page.goto(link)
  const dialog = page.getByRole('dialog')
  const toggle = dialog.getByRole('switch', { name: '并行调用对话模型' })
  const save = dialog.getByRole('button', { name: '保存智能体' })
  await toggle.click()
  await expect(dialog).toContainText('相同上下文')
  await expect(dialog).toContainText('包括受控端到端转交的有效终稿')
  await expect(dialog).toContainText('实时模型直接回复的轮次不参与')
  await expect(save).toBeDisabled()
  await dialog.getByRole('combobox', { name: '对话模型' }).selectOption(large)
  const option = (name: string) => dialog.getByRole('checkbox', { name: new RegExp(name) })
  await expect(option('large')).toHaveCount(0)
  await expect(option('speaker')).toHaveCount(0)
  await expect(save).toBeDisabled()
  await option('small').check()
  await option('backup').check()
  await expect(option('other')).toBeDisabled()
  const window = dialog.getByRole('spinbutton', { name: '主模型优先窗口' })
  await window.fill('2001')
  await expect(save).toBeDisabled()
  await window.fill('120')
  await save.click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByText('并行 × 3', { exact: false })).toBeVisible()
  await expect
    .poll(agent)
    .toMatchObject({ modelId: large, modelRoute: { alternatives: [small, backup], preferMs: 120 } })
  const credentials = { name: 'operator', password: randomUUID() }
  expect(
    (await page.request.post(api + '/auth/users', { data: { ...credentials, role: 'operator' } })).status(),
  ).toBe(201)
  const operator = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } })
  try {
    expect((await operator.request.post(api + '/auth/login', { data: credentials })).ok()).toBeTruthy()
    const staff = await operator.newPage()
    await staff.goto(link)
    const form = staff.getByRole('dialog')
    await expect(form.getByRole('switch', { name: '并行调用对话模型' })).toBeDisabled()
    await expect(form.getByRole('combobox', { name: '对话模型' })).toBeDisabled()
    await expect(form.getByRole('spinbutton', { name: '主模型优先窗口' })).toBeDisabled()
    await expect(form.getByRole('checkbox', { name: /small/ })).toBeDisabled()
    expect(await form.evaluate((e) => e.scrollWidth <= e.clientWidth + 1)).toBeTruthy()
  } finally {
    await operator.close()
  }
  await page.goto(link)
  await expect(toggle).toBeChecked()
  await expect(window).toHaveValue('120')
  await toggle.click()
  await save.click()
  await expect(dialog).toHaveCount(0)
  expect((await agent()).modelRoute).toBeUndefined()
})
