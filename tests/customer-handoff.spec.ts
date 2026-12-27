import { test, expect, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { Session, State } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

test('访客发给人工的消息尚未到达时恢复 AI，保留原稿和附件，重新转人工后只送达一次', async ({
  page,
  context,
}) => {
  const { prefix } = await newWorkspace(page)
  const client = await context.newPage()
  await client.goto(prefix + '/chat')
  await button(client, '以访客身份咨询').click()
  const created = client.waitForResponse('**/api/client/sessions')
  await button(client, '转人工').click()
  const { id }: Session = await (await created).json()
  await expect(button(client, '已转人工')).toBeVisible()
  await page.goto(prefix + '/studio#sessions/' + id)
  await expect(button(page, '恢复 AI')).toBeVisible()
  const field = client.getByLabel('输入消息')
  const text = '取消订单 SC20260518'
  await field.fill(text)
  await client.locator('input[type=file]').setInputFiles({
    name: '说明.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('请人工先确认'),
  })

  // Delay only the browser request. The app controls the handoff, persistence and SSE.
  const messages = '**/api/client/sessions/' + id + '/messages'
  let release!: () => void
  const delayed = new Promise<void>((resolve) => {
    release = resolve
  })
  await client.route(
    messages,
    async (route) => {
      await delayed
      await route.continue()
    },
    { times: 1 },
  )
  const pending = client.waitForRequest(messages)
  const delivered = client.waitForResponse(messages)
  try {
    await button(client, '发送').click()
    await pending
    await button(page, '恢复 AI').click()
    await expect(button(client, '转人工')).toBeVisible()
  } finally {
    release()
  }
  const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
  const result = await delivered
  const first = await state()
  expect({
    status: result.status(),
    tasks: first.tasks.length,
    messages: first.sessions[0].messages.length,
  }).toEqual({ status: 409, tasks: 0, messages: 0 })
  await expect(field).toHaveValue(text)
  await expect(client.locator('.af-drafts')).toContainText('说明.txt')
  await expect(client.getByRole('alert')).toContainText('已切回智能客服，草稿已保留')
  await field.press('Enter')
  await expect(client.getByRole('dialog', { name: '确认发送对象' })).toContainText('保留草稿和附件')
  await button(client, '取消').click()
  await expect(field).toHaveValue(text)
  await expect(client.locator('.af-drafts')).toContainText('说明.txt')
  expect((await state()).sessions[0].messages).toHaveLength(0)
  await button(client, '发送').click()
  await button(client, '重新转人工').click()
  await expect(button(client, '已转人工')).toBeVisible()
  await expect(client.getByRole('dialog')).toHaveCount(0)
  await expect(field).toHaveValue(text)
  await expect(client.locator('.af-drafts')).toContainText('说明.txt')
  expect((await state()).sessions[0].messages).toHaveLength(0)
  await button(client, '发送').click()
  await expect(field).toHaveValue('')
  await expect(page.locator('.transcript')).toContainText(text)
  await page.locator('.composer textarea').fill('已交给人工核对')
  await button(page, '发送').click()
  await expect(client.locator('.portal-turn.operator')).toContainText('已交给人工核对')
  await button(client, '结束咨询').click()
  await expect(field).toHaveAttribute('placeholder', /已结束/)
  await client.reload()
  await expect(client.locator('.portal-turn.user p')).toHaveText([text])
  await expect(client.locator('.portal-turn.operator')).toContainText('已交给人工核对')
  const saved = await state()
  expect(saved.sessions).toHaveLength(1)
  expect(saved.sessions[0].messages[0].attachments?.[0].name).toBe('说明.txt')
  expect(saved.tasks).toHaveLength(0)
})

test('人工接待期间编辑的草稿在恢复 AI 后必须确认接收方，发送过程中切换回人工也不能误投', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.setViewportSize({ width: 375, height: 800 })
  await page.goto(prefix + '/chat')
  await button(page, '以访客身份咨询').click()
  const created = page.waitForResponse('**/api/client/sessions')
  await button(page, '转人工').click()
  const { id }: Session = await (await created).json()
  await expect(button(page, '已转人工')).toBeVisible()
  const field = page.getByLabel('输入消息')
  const text = '帮我查一下昨天的订单'
  await field.fill(text)
  const base = prefix + '/api/sessions/' + id
  expect((await page.request.post(base + '/resume', { data: {} })).ok()).toBeTruthy()
  await expect(page.getByRole('alert')).toContainText('草稿已保留')
  await button(page, '发送').click()
  await expect(button(page, '发给智能客服')).toBeVisible()
  const messages = '**/api/client/sessions/' + id + '/messages'
  await page.route(
    messages,
    async (route) => {
      expect((await page.request.post(base + '/takeover', { data: {} })).ok()).toBeTruthy()
      await route.continue()
    },
    { times: 1 },
  )
  const refused = page.waitForResponse(messages)
  await button(page, '发给智能客服').click()
  expect((await refused).status()).toBe(409)
  await expect(button(page, '已转人工')).toBeVisible()
  await expect(field).toHaveValue(text)
  await expect(page.locator('.portal-turn.user')).toHaveCount(0)
  expect((await page.request.post(base + '/resume', { data: {} })).ok()).toBeTruthy()
  await expect(page.getByRole('alert')).toContainText('草稿已保留')
  await button(page, '发送').click()
  await button(page, '发给智能客服').click()
  await expect(field).toHaveValue('')
  await expect(page.locator('.portal-turn.user p')).toHaveText([text])
  await expect(page.locator('.portal-turn.assistant')).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('转人工前填好的草稿和附件也保留收件方，改回 AI 或结束再新建时不会自动提交', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.goto(prefix + '/chat')
  await button(page, '以访客身份咨询').click()
  const field = page.getByLabel('输入消息')
  await field.fill('请人工核对，暂不撤单')
  await page.locator('input[type=file]').setInputFiles({
    name: '说明.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('请人工先确认'),
  })
  const created = page.waitForResponse('**/api/client/sessions')
  await button(page, '转人工').click()
  const { id }: Session = await (await created).json()
  await expect(button(page, '已转人工')).toBeVisible()
  const base = prefix + '/api/sessions/' + id
  expect((await page.request.post(base + '/resume', { data: {} })).ok()).toBeTruthy()
  await expect(button(page, '转人工')).toBeVisible()
  await field.press('Enter')
  await expect(button(page, '发给智能客服')).toBeVisible()
  expect((await page.request.post(base + '/takeover', { data: {} })).ok()).toBeTruthy()
  await expect(button(page, '已转人工')).toBeVisible()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect((await page.request.post(base + '/end', { data: {} })).ok()).toBeTruthy()
  await expect(field).toHaveAttribute('placeholder', /已结束/)
  await expect(page.getByRole('alert')).toContainText('本次咨询已结束，草稿已保留')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await button(page, '发送').click()
  await expect(page.getByRole('dialog')).toContainText('继续将开启新咨询')
  await expect(button(page, '发给智能客服')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(field).toHaveValue('请人工核对，暂不撤单')
  await expect(page.locator('.af-drafts')).toContainText('说明.txt')
  const state: State = await (await page.request.get(prefix + '/api/state')).json()
  expect(state.sessions).toHaveLength(1)
  expect(state.sessions[0].messages).toHaveLength(0)
  await button(page, '发送').click()
  await button(page, '重新转人工').click()
  await expect(button(page, '已转人工')).toBeVisible()
  await expect(field).toHaveValue('请人工核对，暂不撤单')
  await expect(page.locator('.af-drafts')).toContainText('说明.txt')
  const reopened: State = await (await page.request.get(prefix + '/api/state')).json()
  expect(reopened.sessions.map((s) => s.status).sort()).toEqual(['ended', 'human'])
  expect(reopened.sessions.flatMap((s) => s.messages)).toHaveLength(0)
})

test('320 像素英文窄屏能直接重新转人工，按钮可触达且不截断', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(prefix + '/chat')
  await button(page, '以访客身份咨询').click()
  const created = page.waitForResponse('**/api/client/sessions')
  await button(page, '转人工').click()
  const { id }: Session = await (await created).json()
  await expect(button(page, '已转人工')).toBeVisible()
  await page.getByLabel('输入消息').fill('Only for a human agent')
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await page.keyboard.press('Escape')
  expect(
    (await page.request.post(prefix + '/api/sessions/' + id + '/resume', { data: {} })).ok(),
  ).toBeTruthy()
  await expect(page.getByRole('alert')).toContainText('AI is back')
  await button(page, 'Send').click()
  await expect(page.getByRole('dialog', { name: 'Confirm recipient' })).toContainText(
    'keeps your draft unsent',
  )
  const buttons = page.locator('.portal-recipient-actions button, .portal-tools button, .portal form button')
  // Measure the final touch targets, not the scaled opening frame.
  await page.getByRole('dialog', { name: 'Confirm recipient' }).evaluate(async (dialog) => {
    await document.fonts.ready
    await Promise.all(dialog.getAnimations().map((animation) => animation.finished))
  })
  expect(
    await buttons.evaluateAll((items) =>
      items
        .filter((item) => {
          const { x, right, height } = item.getBoundingClientRect()
          return (
            x < 0 ||
            right > innerWidth ||
            height < 44 ||
            item.scrollWidth > item.clientWidth + 1 ||
            item.scrollHeight > item.clientHeight + 1
          )
        })
        .map((item) => item.textContent),
    ),
  ).toEqual([])
  await button(page, 'Ask a person').click()
  await expect(button(page, 'Transferred to a person')).toBeVisible()
  await expect(page.getByLabel('Type a message')).toHaveValue('Only for a human agent')
  await expect(page.locator('.portal-turn.user')).toHaveCount(0)
})
