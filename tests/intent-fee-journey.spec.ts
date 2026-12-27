import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const fee = '退款 SC20260518，需要手续费吗？'
const policy = '退款手续费'
const cancel = '取消订单 SC20260518，是否收费？'
const apply = '请正式为订单 SC20260518 申请退款'
async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const publish = async (content: string) => {
    const r = await page.request.put(api + '/knowledge/tenant/documents/refund-fee', {
      data: {
        title: policy,
        category: '售后',
        keywords: ['退款', '手续费', '退款需要手续费'],
        content,
        publish: true,
      },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  const guest = await page.context().newPage()
  await guest.setViewportSize({ width: 320, height: 740 })
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const replies = guest.locator('.portal-turn.assistant')
  async function send(text: string) {
    const before = await replies.count()
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
    await expect(replies).toHaveCount(before + 1)
    await expect(guest.getByLabel('输入消息')).toHaveValue('')
    return replies.last()
  }
  return { api, guest, state, publish, send, studio: prefix + '/studio#' }
}
test('撤单收费咨询无资料时如实说明，不创建写入审批', async ({ page }, info) => {
  const { guest, state, send } = await setup(page)
  const answer = await send(cancel)
  await guest.screenshot({ path: info.outputPath('fee-no-source.png') })
  await expect(answer).toContainText(/暂时没有|未找到|无法确认/)
  await expect(answer).not.toContainText(/需人工审批|已取消|不收费|免费/)
  await expect(answer.locator('.knowledge-source,.result-card')).toHaveCount(0)
  const { tasks, sessions } = await state()
  expect(tasks.map((t) => t.capabilityId)).toEqual(['knowledge.query'])
  expect(sessions[0].intents.map((i) => i.type)).toEqual(['knowledge.query'])
})
test('同题咨询引用两个版本，随后明确申请才触发退款审批', async ({ page }, info) => {
  const { guest, state, publish, send, studio } = await setup(page)
  const oldText = '退款手续费按每笔三元计收。'
  const newText = '退款手续费按每笔两元计收。'
  for (const text of [oldText, newText]) {
    await publish(text)
    const answer = await send(fee)
    await guest.screenshot({ animations: 'disabled', path: info.outputPath('fee-source.png') })
    await expect(answer).toContainText(text)
    await expect(answer.locator('.knowledge-source')).toHaveText('参考 · ' + policy)
  }
  const consultations = await state()
  expect(consultations.tasks.map((t) => [t.capabilityId, t.status])).toEqual([
    ['knowledge.query', 'completed'],
    ['knowledge.query', 'completed'],
  ])
  const [current, prior] = consultations.tasks.map(
    (t) => (t.result as { documentRevision: string }).documentRevision,
  )
  expect(current).not.toEqual(prior)
  await expect(guest.locator('.portal-stream')).not.toContainText(prior)
  await expect(guest.locator('.portal-stream')).not.toContainText(current)
  await expect(await send(apply)).toContainText('需人工审批')
  const { tasks, sessions } = await state()
  expect(tasks).toHaveLength(3)
  const [write] = tasks
  expect(write).toMatchObject({
    capabilityId: 'order.refund',
    status: 'waiting_approval',
    input: { text: apply, orderId: 'SC20260518' },
  })
  const [session] = sessions
  const questions = session.messages.filter((m) => m.role === 'user')
  expect(session.intents.find((i) => i.id === write.intentId)?.messageId).toBe(questions[2].id)
  const url = studio + 'sessions/' + session.id + '?message=' + questions[0].id
  await page.goto(url)
  const sources = page.locator('.recorded-citation')
  await expect(sources).toHaveCount(2)
  const first = sources.first()
  await first.locator('summary').focus()
  await page.keyboard.press('Enter')
  await expect(first.locator('dd').first()).toHaveText(prior)
  await expect(first.locator('dd').last()).toHaveText(oldText)
  await expect(sources.last().locator('summary')).toContainText(current.slice(0, 8))
  await page.screenshot({ animations: 'disabled', path: info.outputPath('citation.png') })
  await button(page.locator('.turn[data-match=true]'), '查看轮次').click()
  const qa = page.locator('.td-messages')
  await expect(qa).toContainText(fee)
  await qa.locator('.recorded-citation summary').click()
  await expect(qa).toContainText(prior)
  await expect(qa).not.toContainText(newText)
  await button(page, '定位原话').click()
  await expect(page).toHaveURL(url)
  await expect(page.locator('.turn[data-match=true]')).toContainText(fee)
  await page.goto(studio + 'executions/' + write.id)
  await button(page, '批准执行').click()
  const confirm = page.getByRole('dialog')
  await expect(confirm).toContainText(apply)
  await expect(confirm).not.toContainText(fee)
  await button(confirm, '确认批准执行').click()
  await expect(guest.locator('.portal-stream')).toContainText('已退款')
  const final = await state()
  expect(final.tasks).toHaveLength(3)
  expect(final.tasks.find((t) => t.id === write.id)?.status).toBe('completed')
  await guest.screenshot({ animations: 'disabled', path: info.outputPath('approved.png') })
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto(studio + 'quality/' + questions[1].id + '?tab=metrics')
  const source = qa.locator('.recorded-citation')
  await source.locator('summary').click()
  await expect(source).toContainText('Cited version')
  await expect(source).toContainText(current)
  await expect(source).toContainText(newText)
  await expect(source).not.toContainText(prior)
  expect(await source.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ animations: 'disabled', path: info.outputPath('quality-en.png') })
})

test('已展开的引用在回执与答复不一致或同轮来源不唯一时退回公开标题', async ({ page }) => {
  const { state, send, publish, studio } = await setup(page)
  await publish('退款手续费按每笔三元计收。')
  await send(fee)
  await send(fee)
  const before = await state()
  const [session] = before.sessions
  // Model an incomplete historical journal in the browser only. Storage and
  // the actual guest response must remain untouched.
  await page.addInitScript(() => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener(
          'snapshot',
          (event) => {
            const next = JSON.parse(event.data) as State
            const [second, first] = next.tasks
            first.result = { ...(first.result as object), message: '无关操作的未公开内容' }
            next.tasks.push({ ...second, id: 'ambiguous-lookup' })
            window.addEventListener(
              'incomplete-citation',
              () => this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(next) })),
              { once: true },
            )
          },
          { once: true },
        )
      }
    }
  })
  await page.goto(studio + 'sessions/' + session.id)
  const details = page.locator('.recorded-citation')
  await expect(details).toHaveCount(2)
  await details.first().locator('summary').click()
  await expect(details.first().locator('dl')).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('incomplete-citation')))
  await expect(details).toHaveCount(0)
  await expect(page.locator('.knowledge-source')).toHaveText(['租户知识 · ' + policy, '租户知识 · ' + policy])
  await expect(page.locator('.msg-content').first()).toBeVisible()
  await expect(page.locator('body')).not.toContainText('无关操作的未公开内容')
  expect((await state()).tasks).toEqual(before.tasks)
})

test('知识读取需审批时，仅在实际送达的回执上核对版本', async ({ page }) => {
  const { api, state, send, publish, studio, guest } = await setup(page)
  const text = '退款手续费按每笔三元计收。'
  await publish(text)
  const policy = await page.request.post(api + '/policy', {
    data: { ...(await state()).policy, approval: 'all' },
  })
  expect(policy.ok(), await policy.text()).toBeTruthy()
  const answer = await send(fee)
  await expect(answer).toContainText('需人工审批')
  await expect(answer.locator('.knowledge-source')).toHaveCount(0)
  const initial = await state()
  expect(initial.tasks.map((t) => [t.capabilityId, t.status])).toEqual([
    ['knowledge.query', 'waiting_approval'],
  ])
  const session = initial.sessions[0]
  await page.goto(studio + 'sessions/' + session.id)
  await expect(page.locator('.knowledge-source')).toHaveCount(0)
  const approved = await page.request.post(api + '/tasks/' + initial.tasks[0].id + '/approve', { data: {} })
  expect(approved.ok(), await approved.text()).toBeTruthy()
  await expect(guest.locator('.portal-stream')).toContainText(text)
  await expect(guest.locator('.knowledge-source')).toHaveCount(1)
  const source = page.locator('.recorded-citation')
  await expect(source).toHaveCount(1)
  await source.locator('summary').click()
  await expect(source.locator('dd').last()).toHaveText(text)
  await page.goto(studio + 'quality/' + session.intents[0].messageId + '?tab=metrics')
  await expect(page.locator('.td-messages .recorded-citation')).toHaveCount(1)
})
