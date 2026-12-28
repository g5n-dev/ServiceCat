import { test, expect, type Locator, type Page } from '@playwright/test'
import type { State, Session, Task } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (p: Page | Locator, name: string) => p.getByRole('button', { name, exact: true })
const apply = '请为订单 SC20260518 申请退款'
const fee = '退款 SC20260518，需要手续费吗？'
const beijing = '北京门店的'
const member = '那会员呢？'
const shanghai = '那上海门店呢？'
const shop = '北京门店退款手续费'
const beijingMember = '北京门店会员退款手续费'
const shanghaiMember = '上海门店会员退款手续费'
const noPrice = /暂时没有找到|暂时无法确认/
async function setup(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function publish(id: string, title: string, price: number) {
    const r = await page.request.put(api + '/knowledge/tenant/documents/' + id, {
      data: {
        title,
        keywords: ['退款', '手续费', '退款手续费'],
        content: title + '每笔' + price + '元。',
        publish: true,
      },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  const guest = await page.context().newPage()
  await guest.setViewportSize({ width: 320, height: 740 })
  await guest.goto(prefix + '/chat')
  await button(guest, '以访客身份咨询').click()
  const answers = guest.locator('.portal-turn.assistant')
  async function send(text: string) {
    const before = await answers.count()
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(answers).toHaveCount(before + 1)
    await expect(guest.getByLabel('输入消息')).toHaveValue('')
    return answers.last()
  }
  return { api, guest, answers, send, state, publish, studio: prefix + '/studio#' }
}
function readAt(session: Session, tasks: Task[], n: number) {
  const turns = session.messages.filter((m) => m.role === 'user')
  const intent = session.intents.find((i) => i.messageId === turns[n].id && i.type === 'knowledge.query')!
  const read = tasks.find((t) => t.intentId === intent.id && t.sessionId === session.id)!
  expect(read).toMatchObject({ capabilityId: 'knowledge.query', status: 'completed' })
  const query = String(read.input.text)
  expect(intent.feeFollowUp).toMatchObject({ messageId: turns[n - 1].id, query })
  expect(query).not.toMatch(/SC20260518|[?？]/)
  expect(query).toContain('退款')
  expect(query).toContain('费')
  return { query, read }
}
test('逐轮补充门店和会员条件，保留原审批与回执，工作台核对原问句和实际检索问题', async ({ page }, info) => {
  const { guest, answers, send, state, publish, studio } = await setup(page)
  await publish('beijing', shop, 5)
  await publish('beijing-member', beijingMember, 3)
  await publish('shanghai-member', shanghaiMember, 4)
  await publish('shanghai', '上海门店退款手续费', 9)
  await expect(await send(apply)).toContainText('需人工审批')
  const [pending] = (await state()).tasks
  for (const text of [fee, beijing, member, shanghai]) await send(text)
  await guest.screenshot({ path: info.outputPath('guest.png'), animations: 'disabled' })
  const { sessions, tasks } = await state()
  const [session] = sessions
  const users = session.messages.filter((m) => m.role === 'user')
  await page.goto(studio + 'sessions/' + session.id + '?message=' + users[3].id)
  await expect(page.locator('.turn[data-match=true]')).toContainText(member)

  await expect(answers.nth(1)).toContainText(noPrice)
  await expect(answers.nth(2)).toContainText(shop + '每笔5元')
  await expect(answers.nth(3)).toContainText(beijingMember + '每笔3元')
  await expect(answers.nth(4)).toContainText(shanghaiMember + '每笔4元')
  expect(tasks.find((t) => t.id === pending.id)).toEqual(pending)
  expect(tasks).toHaveLength(5)
  expect(users.map((u) => u.text)).toEqual([apply, fee, beijing, member, shanghai])
  expect(tasks.filter((t) => t.capabilityId !== 'knowledge.query')).toEqual([pending])
  const shopRead = readAt(session, tasks, 2)
  const memberRead = readAt(session, tasks, 3)
  const last = readAt(session, tasks, 4)
  expect(shopRead.query).toContain('北京门店')
  expect(shopRead.query).not.toContain('会员')
  expect(memberRead.query).toContain('北京门店')
  expect(memberRead.query).toContain('会员')
  expect(last.query).toContain('上海门店')
  expect(last.query).toContain('会员')
  expect(last.query).not.toContain('北京')
  const version = (memberRead.read.result as { documentRevision: string }).documentRevision
  await expect(answers.nth(3).locator('.knowledge-source')).toHaveText('参考 · ' + beijingMember)
  await expect(guest.locator('.portal-stream')).not.toContainText(version)
  const current = page.locator('.recorded-citation').filter({ hasText: beijingMember })
  await current.locator('summary').click()
  await expect(button(current, '带入检索测试')).toBeInViewport({ ratio: 0.95 })
  await expect(current.locator('dd')).toHaveText([
    version,
    member,
    memberRead.query,
    beijingMember + '每笔3元。',
  ])
  await page.screenshot({ path: info.outputPath('workbench.png'), animations: 'disabled' })
  await button(page.locator('.turn[data-match=true]'), '查看轮次').click()
  const qa = page.locator('.td-messages')
  await expect(qa).toContainText(member)
  const details = qa.locator('.recorded-citation')
  await details.locator('summary').focus()
  await page.keyboard.press('Enter')
  await expect(details.locator('dd')).toHaveText([
    version,
    member,
    memberRead.query,
    beijingMember + '每笔3元。',
  ])
  await publish('beijing-member', beijingMember, 6)
  const qaUrl = page.url()
  let queries = 0
  page.on('request', (r) => {
    if (r.url().endsWith('/knowledge/search')) queries++
  })
  await button(details, '带入检索测试').click()
  const question = page.getByLabel('模拟问题')
  await expect(question).toHaveValue(memberRead.query)
  expect(queries).toBe(0)
  expect(
    await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])),
  ).not.toContain(memberRead.query)
  await question.press('Enter')
  await expect(page.locator('.kb-hit')).toHaveCount(1)
  await expect(page.locator('.kb-hit')).toContainText(beijingMember + '每笔6元')
  expect(queries).toBe(1)
  await page.goBack()
  await expect(page).toHaveURL(qaUrl)
  await expect(button(details, '带入检索测试')).toBeFocused()
  await expect(details).toContainText('每笔3元')
  await expect(details).not.toContainText('每笔6元')
  await page.screenshot({ path: info.outputPath('returned.png'), animations: 'disabled' })
  await button(page, '定位原话').click()
  await expect(page.locator('.turn[data-match=true]')).toContainText(member)
  await page.goto(studio + 'executions/' + pending.id)
  await button(page, '批准执行').click()
  await expect(page.getByRole('dialog')).toContainText(apply)
  await expect(page.getByRole('dialog')).not.toContainText(member)
  await expect(button(page, '确认批准执行')).toBeEnabled()
  expect((await state()).tasks).toEqual(tasks)
})

test('追问未命中时可核对检索问题，无虚构引用或额外任务，英文窄屏保留上下文', async ({ page }, info) => {
  const { guest, send, state, studio, publish } = await setup(page)
  await publish('beijing', shop, 5)
  await send(fee)
  await send(beijing)
  const miss = await send(member)
  await expect(miss).toContainText(noPrice)
  await expect(miss.locator('.knowledge-source')).toHaveCount(0)
  await expect(miss).not.toContainText(/5元|需人工审批/)
  const { tasks, sessions } = await state()
  const [session] = sessions
  const { query } = readAt(session, tasks, 2)
  expect(query).toContain('北京门店')
  expect(query).toContain('会员')
  expect(tasks.map((t) => t.capabilityId)).toEqual(['knowledge.query', 'knowledge.query', 'knowledge.query'])
  const users = session.messages.filter((m) => m.role === 'user')
  await page.goto(studio + 'sessions/' + session.id + '?message=' + users[2].id)
  const detail = page.locator('.lookup-context')
  await detail.locator('summary').click()
  await expect(detail.locator('dd')).toHaveText([member, query])
  await expect(detail).not.toContainText(/文档版本|5元/)
  await button(page, '外观与语言').click()
  await page.getByRole('radio', { name: 'English', exact: true }).check()
  await button(page, 'Done').click()
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto(studio + 'quality/' + users[2].id + '?tab=metrics')
  const qa = page.locator('.td-messages')
  await expect(qa.locator('.knowledge-source')).toHaveCount(0)
  await qa.getByText('Show retrieval question', { exact: true }).click()
  await expect(qa).toContainText('Question used for retrieval')
  await expect(qa.locator('dd')).toHaveText([member, query])
  expect(await qa.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: info.outputPath('miss-en.png'), animations: 'disabled' })
  await button(qa, 'Open in retrieval test').click()
  await expect(page.getByLabel('Test question')).toHaveValue(query)
  await page.goBack()
  await expect(button(qa, 'Open in retrieval test')).toBeFocused()
  await expect(guest.locator('.portal-turn.user').last()).toContainText(member)
  expect((await state()).tasks).toEqual(tasks)
})

test('短追问需审批时，检索依据只在本轮实际回执上出现', async ({ page }, info) => {
  const { api, guest, state, studio, send } = await setup(page)
  async function post(path: string, data: object = {}) {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  await post('/policy', { ...(await state()).policy, approval: 'all' })
  await expect(await send(fee)).toContainText('需人工审批')
  const [one] = (await state()).tasks
  await post('/tasks/' + one.id + '/approve')
  await expect(guest.locator('.portal-turn.system').last()).toContainText(noPrice)
  await expect(await send(beijing)).toContainText('需人工审批')
  const before = await state()
  const [session] = before.sessions
  const [two] = before.tasks
  expect(two).toMatchObject({
    capabilityId: 'knowledge.query',
    status: 'waiting_approval',
    input: { text: shop },
  })
  await page.setViewportSize({ width: 320, height: 740 })
  await page.goto(studio + 'sessions/' + session.id)
  const contexts = page.locator('.lookup-context')
  await expect(page.locator('.transcript')).toContainText(beijing)
  await expect(contexts).toHaveCount(0)
  await post('/tasks/' + two.id + '/approve')
  await expect(guest.locator('.portal-turn.system')).toHaveCount(2)
  await expect(contexts).toHaveCount(1)
  await contexts.locator('summary').click()
  await expect(contexts.locator('dd')).toHaveText([beijing, shop])
  await contexts.scrollIntoViewIfNeeded()
  expect(await contexts.evaluate((el) => el.clientWidth)).toBeGreaterThan(200)
  expect(
    await button(contexts, '带入检索测试').evaluate((el) => el.scrollHeight - el.clientHeight),
  ).toBeLessThanOrEqual(1)
  await page.screenshot({ path: info.outputPath('approved-miss.png'), animations: 'disabled' })
  expect(
    await page.locator('.transcript').evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1)
  await page.goto(
    studio + 'quality/' + session.intents.find((i) => i.id === two.intentId)!.messageId + '?tab=metrics',
  )
  await expect(page.locator('.td-messages .lookup-context')).toHaveCount(1)
})

test('跨轮承接标识或检索任务不一致时，撤回核对入口且不串用另一轮报价', async ({ page }) => {
  const { send, state, publish, studio } = await setup(page)
  await publish('beijing', shop, 5)
  await publish('beijing-member', beijingMember, 3)
  for (const text of [fee, beijing, member]) await send(text)
  const before = await state()
  const [session] = before.sessions
  const a = readAt(session, before.tasks, 1)
  const b = readAt(session, before.tasks, 2)
  // Replay a partial journal only inside this tab. Neither the persisted
  // replies nor the server's knowledge records are edited.
  await page.addInitScript(
    ({ a, b }) => {
      const Source = window.EventSource
      window.EventSource = class extends Source {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init)
          this.addEventListener(
            'snapshot',
            (e) => {
              const s = JSON.parse(e.data) as State
              const first = s.sessions[0].intents.find((i) => i.id === a)!
              first.feeFollowUp!.messageId = 'missing-user-message'
              s.tasks.find((t) => t.id === b)!.input.text = '错误门店的检索词'
              window.addEventListener(
                'detached-lookup',
                () => this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(s) })),
                { once: true },
              )
            },
            { once: true },
          )
        }
      }
    },
    { a: a.read.intentId, b: b.read.id },
  )
  await page.goto(studio + 'sessions/' + session.id)
  const citations = page.locator('.recorded-citation')
  await expect(citations).toHaveCount(2)
  await citations.first().locator('summary').click()
  await expect(button(page, '带入检索测试')).toBeVisible()
  await page.evaluate(() => window.dispatchEvent(new Event('detached-lookup')))
  await expect(citations).toHaveCount(0)
  await expect(page.locator('.knowledge-source')).toHaveText([
    '租户知识 · ' + shop,
    '租户知识 · ' + beijingMember,
  ])
  await expect(page.locator('.transcript')).not.toContainText('错误门店的检索词')
  await expect(button(page, '带入检索测试')).toHaveCount(0)
  expect((await state()).tasks).toEqual(before.tasks)
})

test('询价中“嗯”保留门店限定，“谢谢”结束承接，追溯只跳过非结束控制轮', async ({ page }, info) => {
  const { guest, send, publish, state, studio } = await setup(page)
  await publish('beijing', shop, 5)
  await publish('beijing-member', beijingMember, 3)
  await publish('shanghai-member', shanghaiMember, 4)
  async function acknowledge(text: string) {
    await guest.getByLabel('输入消息').fill(text)
    await button(guest, '发送').click()
    await expect(guest.locator('.portal-turn.user').last()).toContainText(text)
    await expect(guest.getByLabel('输入消息')).toHaveValue('')
  }
  await send(fee)
  await send(beijing)
  await acknowledge('嗯')
  await expect(await send(member)).toContainText(beijingMember + '每笔3元')
  await acknowledge('谢谢')
  const ended = await send(shanghai)
  await expect(ended).not.toContainText(/每笔|手续费|需人工审批/)
  const { sessions, tasks } = await state()
  const [session] = sessions
  const users = session.messages.filter((m) => m.role === 'user')
  expect(users[2].caseInfo?.backchannel).toBe(true)
  expect(users[4].caseInfo?.backchannel).toBe(true)
  expect(session.intents.find((i) => i.messageId === users[3].id)?.feeFollowUp).toEqual({
    messageId: users[1].id,
    query: beijingMember,
  })
  expect(session.intents.find((i) => i.messageId === users[5].id)?.feeFollowUp).toBeUndefined()
  await page.goto(studio + 'sessions/' + session.id + '?message=' + users[3].id)
  const citation = page.locator('.recorded-citation').filter({ hasText: beijingMember })
  await expect(citation).toHaveCount(1)
  await citation.locator('summary').click()
  await expect(citation.locator('dd').nth(1)).toHaveText(member)
  await expect(citation.locator('dd').nth(2)).toHaveText(beijingMember)
  await expect(button(citation, '带入检索测试')).toBeInViewport({ ratio: 0.95 })
  await page.screenshot({ path: info.outputPath('acknowledgement.png'), animations: 'disabled' })
  await page.goto(studio + 'quality/' + users[3].id + '?tab=metrics')
  const qa = page.locator('.td-messages')
  await qa.locator('.recorded-citation summary').click()
  await expect(qa.locator('dd').nth(2)).toHaveText(beijingMember)
  await page.goto(studio + 'quality/' + users[5].id + '?tab=metrics')
  await expect(qa).toContainText(shanghai)
  await expect(qa.locator('.recorded-citation')).toHaveCount(0)
  expect((await state()).tasks).toEqual(tasks)
})

test('断链回放中保留旧引用标题，但检索入口不能跨人工、恢复接待或结束轮', async ({ page }) => {
  const { send, state, publish, studio } = await setup(page)
  await publish('beijing', shop, 5)
  await send(fee)
  await send(beijing)
  const before = await state()
  const [session] = before.sessions
  // Simulate a journal with an extra boundary between the input and its
  // follow-up. Only the browser sees this inconsistent snapshot.
  await page.addInitScript(() => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener(
          'snapshot',
          (event) => {
            const original = event.data
            window.addEventListener('gap', (e) => {
              const mode = (e as CustomEvent<string>).detail
              const data = JSON.parse(original) as State
              const messages = data.sessions[0].messages
              const index = messages.findIndex((m) => m.role === 'user' && m.text === '北京门店的')
              const current = messages[index]
              if (mode === 'aiResumed') current.caseInfo = { ...current.caseInfo, aiResumed: true }
              else
                messages.splice(index, 0, {
                  id: 'gap',
                  turnId: 'gap',
                  role: 'user',
                  text: mode === 'thanks' ? '谢谢' : '嗯',
                  caseInfo: { backchannel: true, ...(mode === 'humanOnly' && { humanOnly: true }) },
                  createdAt: current.createdAt,
                })
              this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(data) }))
            })
          },
          { once: true },
        )
      }
    }
  })
  await page.goto(studio + 'sessions/' + session.id)
  const citation = page.locator('.recorded-citation')
  const gap = (mode: string) =>
    page.evaluate((mode) => window.dispatchEvent(new CustomEvent('gap', { detail: mode })), mode)
  await expect(citation).toHaveCount(1)
  for (const mode of ['aiResumed', 'humanOnly', 'thanks']) {
    await gap(mode)
    await expect(citation).toHaveCount(0)
    await expect(page.locator('.knowledge-source')).toHaveText('租户知识 · ' + shop)
    await gap('ack')
    await expect(citation).toHaveCount(1)
  }
  expect((await state()).tasks).toEqual(before.tasks)
})
