import { randomUUID } from 'node:crypto'
import { test as base, expect, type Page } from '@playwright/test'
import type { State, Task } from '../shared.ts'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const draft = (page: Page) => page.getByLabel('回复客户', { exact: true })
const order = 'SC20260518'

const test = base.extend<{ isolatedPage: () => Promise<Page> }>({
  isolatedPage: async ({ browser, baseURL }, use) => {
    const pages: Page[] = []
    try {
      await use(async () => {
        const page = await browser.newPage({ baseURL, storageState: { cookies: [], origins: [] } })
        pages.push(page)
        return page
      })
    } finally {
      await Promise.all(pages.map((p) => p.close()))
    }
  },
})

async function workspace(page: Page) {
  const password = randomUUID()
  const slug = 'race-' + password.slice(0, 8)
  const root = '/t/' + slug
  const api = root + '/api'
  async function post(path: string, data: object) {
    const response = await page.request.post(path, { data })
    expect(response.ok(), path).toBeTruthy()
  }
  await post('/api/tenants', { slug, name: '多人协作', password })
  await post(api + '/auth/login', { name: 'admin', password })
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function agent(actor: Page, name: string) {
    await post(api + '/auth/users', { name, password, role: 'agent' })
    await actor.goto(root + '/studio')
    await actor.getByLabel('账户名', { exact: true }).fill(name)
    await actor.getByLabel('密码', { exact: true }).fill(password)
    await button(actor, '登录').click()
    await expect(actor.getByText('客服工作台')).toBeVisible()
  }
  async function guest(actor: Page, text: string, human = true) {
    await actor.goto(root + '/chat')
    await button(actor, '以访客身份咨询').click()
    if (human) {
      await button(actor, '转人工').click()
      await expect(button(actor, '已转人工')).toBeVisible()
    }
    await send(actor, text)
    const session = (await state()).sessions.find((s) => s.messages.some((m) => m.text === text))
    expect(session).toBeDefined()
    return session!.id
  }
  return { root, api, state, guest, agent }
}

async function send(page: Page, text: string) {
  const input = page.getByLabel('输入消息', { exact: true })
  await input.fill(text)
  await button(page, '发送').click()
  await expect(page.locator('.portal-turn.user').last()).toContainText(text)
  await expect(input).toHaveValue('')
}

// Pause outgoing requests at the browser only. Every response and state change comes from the server.
async function queue(page: Page, path: string, label: string) {
  let arrived!: () => void, resume!: () => void
  const entered = new Promise<void>((r) => (arrived = r))
  const held = new Promise<void>((r) => (resume = r))
  await page.route(
    '**' + path,
    async (route) => {
      arrived()
      await held
      await route.continue()
    },
    { times: 1 },
  )
  await button(page, label).click()
  await entered
  return async () => {
    const result = page.waitForResponse((r) => r.url().endsWith(path) && r.request().method() === 'POST')
    resume()
    return (await result).status()
  }
}

async function approvals(page: Page, actions: ('approve' | 'cancel')[]) {
  const tenant = await workspace(page)
  const guest = await page.context().newPage()
  const sessionId = await tenant.guest(guest, '取消订单 ' + order, false)
  await expect(guest.locator('.portal-turn.assistant')).toContainText('需人工审批')
  const task = (await tenant.state()).tasks.find((t) => t.sessionId === sessionId)!
  expect(task.status).toBe('waiting_approval')
  const tabs = await Promise.all(
    actions.map(async (action, i) => {
      const tab = i === 0 ? page : await page.context().newPage()
      const label = action === 'approve' ? '批准执行' : '取消任务'
      await tab.goto(tenant.root + '/studio#executions/' + task.id)
      await button(tab, label).click()
      await expect(tab.getByRole('dialog')).toContainText(order)
      const submit = await queue(tab, tenant.api + '/tasks/' + task.id + '/' + action, '确认' + label)
      return { tab, submit }
    }),
  )
  return { state: tenant.state, guest, task, tabs }
}

function taskEvents(state: State, task: Task) {
  const events = state.events.filter((e) => e.taskId === task.id)
  return (type: string) => events.filter((e) => e.type === type)
}

async function receipt(guest: Page, text: string) {
  const messages = guest.locator('.portal-turn.system')
  await expect(messages).toHaveCount(1)
  await expect(messages).toContainText(text)
  await guest.reload()
  await expect(messages).toHaveCount(1)
  await expect(messages).toContainText(text)
}

test('三个标签同时确认批准同一订单，仅执行一次，其他标签禁用过期确认', async ({ page }) => {
  const { state, guest, task, tabs } = await approvals(page, ['approve', 'approve', 'approve'])
  const statuses = await Promise.all(tabs.map((t) => t.submit()))
  expect([...statuses].sort()).toEqual([200, 400, 400])
  await Promise.all(
    tabs.map(async ({ tab }, i) => {
      if (statuses[i] === 200) await expect(tab.getByRole('dialog')).toBeHidden()
      else {
        await expect(button(tab, '确认批准执行')).toBeDisabled()
        await expect(tab.getByRole('dialog')).toContainText('已完成')
      }
      await expect(tab.locator('.op-detail')).toContainText('已完成')
    }),
  )
  await receipt(guest, '订单 ' + order + ' 已取消。')
  const final = await state()
  expect(final.tasks).toMatchObject([{ id: task.id, status: 'completed', attempts: 1 }])
  expect(final.orders?.find((o) => o.id === order)?.status).toBe('已取消')
  const events = taskEvents(final, task)
  for (const type of ['task.control', 'execution.approved', 'execution.dispatched', 'execution.completed'])
    expect(events(type), type).toHaveLength(1)
})

test('批准与取消均已确认，先送达的取消阻止迟到的批准，订单和回执一致', async ({ page }) => {
  const {
    state,
    guest,
    task,
    tabs: [approve, cancel],
  } = await approvals(page, ['approve', 'cancel'])
  expect(await cancel.submit()).toBe(200)
  expect(await approve.submit()).toBe(400)
  await expect(button(approve.tab, '确认批准执行')).toBeDisabled()
  await expect(approve.tab.getByRole('dialog')).toContainText('已取消')
  await expect(cancel.tab.locator('.op-detail')).toContainText('已取消')
  await receipt(guest, '订单 ' + order + ' 的取消申请已撤销，未执行取消操作。')
  const final = await state()
  expect(final.tasks).toMatchObject([{ id: task.id, status: 'cancelled', attempts: 0 }])
  expect(final.orders?.find((o) => o.id === order)?.status).toBe('未发货')
  const events = taskEvents(final, task)
  expect(events('task.control')).toMatchObject([{ data: { action: 'cancel' } }])
  expect(events('execution.cancelled')).toHaveLength(1)
  for (const type of ['execution.approved', 'execution.dispatched', 'execution.completed'])
    expect(events(type), type).toHaveLength(0)
})

async function agents(page: Page, isolatedPage: () => Promise<Page>) {
  const tenant = await workspace(page)
  const [first, second, guest] = await Promise.all([isolatedPage(), isolatedPage(), isolatedPage()])
  const id = await tenant.guest(guest, '甲客户的咨询')
  await Promise.all([tenant.agent(first, '早班客服'), tenant.agent(second, '晚班客服')])
  for (const actor of [first, second]) await expect(actor.locator('.sc-ticket-title')).toContainText(id)
  return { tenant, first, second, guest, id }
}

test('长会话翻页期间访客追问不挤走正在看的消息，坐席发送后恢复跟随', async ({ page, isolatedPage }) => {
  const tenant = await workspace(page)
  const guest = await isolatedPage()
  const id = await tenant.guest(guest, '起始咨询')
  const history = Array.from({ length: 90 }, (_, i) => '历史问题 ' + (i + 1))
  for (const text of history) {
    const response = await guest.request.post(tenant.api + '/client/sessions/' + id + '/messages', {
      data: { text },
    })
    expect(await response.json()).toEqual({ ok: true })
  }
  const desk = await isolatedPage()
  await tenant.agent(desk, '接待客服')
  const log = desk.locator('.sc-history')
  const messages = log.locator('.sc-bubble')
  await expect(messages).toHaveText(history.slice(-80))
  await draft(desk).fill('历史已核对')
  await log.evaluate((el) => {
    el.scrollTop = 0
  })
  const anchor = log.getByText(history[10], { exact: true })
  await expect(anchor).toBeInViewport()
  const top = () => anchor.evaluate((el) => el.getBoundingClientRect().top)
  const before = await top()
  await send(guest, '追问时正在读历史')
  await expect(messages.last()).toHaveText('追问时正在读历史')
  await expect(anchor).toBeInViewport()
  expect(Math.abs((await top()) - before)).toBeLessThan(2)
  await button(desk, '查看更早的消息').click()
  await expect(messages.first()).toHaveText('起始咨询')
  await expect.poll(async () => Math.abs((await top()) - before)).toBeLessThan(2)
  await expect(draft(desk)).toHaveValue('历史已核对')
  await button(desk, '发送').click()
  await expect(guest.locator('.portal-turn.operator').last()).toContainText('历史已核对')
  await expect(messages.last()).toBeInViewport()
  await send(guest, '继续咨询')
  await expect(messages.last()).toHaveText('继续咨询')
  await expect(messages.last()).toBeInViewport()
  const saved = (await tenant.state()).sessions.find((s) => s.id === id)!
  expect(saved.messages.filter((m) => m.role !== 'system').map((m) => m.text)).toEqual([
    '起始咨询',
    ...history,
    '追问时正在读历史',
    '历史已核对',
    '继续咨询',
  ])
})

test('两名坐席同时发相同文案，客户和两端各见两条，审计能区分发送人且指向同一轮', async ({
  page,
  isolatedPage,
}) => {
  const { tenant, first, second, guest, id } = await agents(page, isolatedPage)
  const text = '您好，已收到您的咨询'
  const submissions = await Promise.all(
    [first, second].map(async (actor) => {
      await draft(actor).fill(text)
      return queue(actor, tenant.api + '/sessions/' + id + '/messages', '发送')
    }),
  )
  expect(await Promise.all(submissions.map((submit) => submit()))).toEqual([200, 200])
  const replies = guest.locator('.portal-turn.operator')
  await expect(replies).toHaveCount(2)
  for (const actor of [first, second]) {
    await expect(draft(actor)).toHaveValue('')
    await expect(actor.locator('.sc-history .outgoing-line .sc-bubble')).toHaveText([text, text])
  }
  await guest.reload()
  await expect(replies).toContainText([text, text])
  await expect(replies).toHaveCount(2)
  const final = await tenant.state()
  const messages = final.sessions.find((s) => s.id === id)!.messages
  const question = messages.find((m) => m.role === 'user')!
  const answers = messages.filter((m) => m.role === 'operator')
  expect(answers).toHaveLength(2)
  expect(new Set(answers.map((m) => m.id)).size).toBe(2)
  const events = final.events.filter((e) => e.type === 'message.operator' && e.sessionId === id)
  expect(events.map((e) => e.data.sender).sort()).toEqual(['早班客服', '晚班客服'].sort())
  for (const answer of answers) {
    expect(answer.turnId).toBe(question.id)
    expect(events.filter((e) => e.data.messageId === answer.id)).toMatchObject([
      { data: { turnId: question.id } },
    ])
  }
})

test('两客连发期间同事恢复 AI，在途人工回复被拒，错误和草稿按客户隔离，重新接管后可重发', async ({
  page,
  isolatedPage,
}) => {
  const { tenant, first, second, guest, id } = await agents(page, isolatedPage)
  const other = await isolatedPage()
  const otherId = await tenant.guest(other, '乙客户的咨询')
  const replyA = '仅回复甲',
    replyB = '仅回复乙'
  const title = first.locator('.sc-ticket-title')
  await expect(title).toContainText(id)
  await draft(first).fill(replyA)
  const deliver = await queue(first, tenant.api + '/sessions/' + id + '/messages', '发送')
  await first.locator('.sc-contact').filter({ hasText: '乙客户的咨询' }).click()
  await expect(title).toContainText(otherId)
  await draft(first).fill(replyB)
  for (const n of [1, 2, 3]) {
    await Promise.all([send(guest, '甲追问' + n), send(other, '乙追问' + n)])
  }
  await expect(second.locator('.sc-history')).toContainText('甲追问3')
  await button(second, '恢复 AI').click()
  await expect(button(second, '人工接管')).toBeVisible()
  expect(await deliver()).toBe(409)
  await expect(title).toContainText(otherId)
  await expect(first.locator('.sc-history')).toContainText('乙追问3')
  await expect(first.getByRole('alert')).toHaveCount(0)
  await expect(draft(first)).toHaveValue(replyB)
  await button(first, '发送').click()
  await expect(other.locator('.portal-turn.operator')).toContainText(replyB)
  await first.locator('.sc-contact').filter({ hasText: '甲追问3' }).click()
  await expect(title).toContainText(id)
  await expect(first.getByRole('alert')).toContainText('会话状态已变化')
  await expect(guest.locator('.portal-turn.operator')).toHaveCount(0)
  await button(first, '人工接管').click()
  await expect(draft(first)).toHaveValue(replyA)
  await button(first, '发送').click()
  await expect(guest.locator('.portal-turn.operator')).toContainText(replyA)
  const final = await tenant.state()
  for (const [sessionId, who, reply] of [
    [id, '甲', replyA],
    [otherId, '乙', replyB],
  ]) {
    const messages = final.sessions.find((s) => s.id === sessionId)!.messages
    const questions = messages.filter((m) => m.role === 'user')
    expect(questions.map((m) => m.text)).toEqual([
      who + '客户的咨询',
      who + '追问1',
      who + '追问2',
      who + '追问3',
    ])
    expect(messages.filter((m) => m.role === 'operator')).toMatchObject([
      { text: reply, turnId: questions.at(-1)!.id },
    ])
  }
})
