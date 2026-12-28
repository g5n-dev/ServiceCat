import { expect, test, type Locator, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const question = '退款 SC20260518，需要手续费吗？'
const turns = [question, '北京门店的', '那会员呢？', '那上海门店呢？']
const titles = ['退款手续费', '北京门店退款手续费', '北京门店会员退款手续费', '上海门店会员退款手续费']
const button = (p: Page | Locator, name: string) => p.getByRole('button', { name, exact: true })
async function fixture(page: Page, approval = false) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  async function post(path: string, data: object = {}) {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), await r.text()).toBeTruthy()
    return r.json()
  }
  for (const [i, title] of titles.entries()) {
    const r = await page.request.put(api + '/knowledge/tenant/documents/fee-' + i, {
      data: {
        title,
        content: title + '每笔' + (i + 1) + '元。',
        keywords: ['退款', '手续费', title],
        publish: true,
      },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  if (approval) await post('/policy', { ...(await state()).policy, approval: 'all' })
  const { id } = await post('/sessions', { channel: 'chat', agentId: 'mia' })
  for (const text of turns) await post('/sessions/' + id + '/messages', { text })
  const initial = await state()
  const session = initial.sessions.find((s) => s.id === id)!
  const users = session.messages.filter((m) => m.role === 'user')
  const reads = users.map((m) =>
    initial.tasks.find((t) => t.intentId === session.intents.find((i) => i.messageId === m.id)?.id)!,
  )
  expect(reads.map((t) => t?.input.text)).toEqual([question, ...titles.slice(1)])
  const studio = prefix + '/studio#'
  return {
    state,
    post,
    initial,
    session,
    users,
    reads,
    quality: (i: number) => studio + 'quality/' + users[i].id + '?tab=metrics',
    desk: studio + 'sessions/' + id + '?message=' + users[3].id,
  }
}

test('前文原话、任务或意图已变化时，追问不能沿用旧检索依据', async ({ page }, info) => {
  const { initial, state, quality } = await fixture(page)
  // Replay partial histories in the browser without modifying server records.
  await page.addInitScript(() => {
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init)
        this.addEventListener(
          'snapshot',
          (event) => {
            window.addEventListener('inconsistent-history', (e) => {
              const mode = (e as CustomEvent<string>).detail
              const data = JSON.parse(event.data) as State
              const session = data.sessions[0]
              const users = session.messages.filter((m) => m.role === 'user')
              const owner = session.intents.find((i) => i.messageId === users[1].id)!
              const job = data.tasks.find((t) => t.intentId === owner.id)!
              switch (mode) {
                case 'changed':
                  users[3].text = '那天津门店呢？'
                  break
                case 'root':
                  users[0].text = '取消订单 SC20260518，是否收费？'
                  break
                case 'missing':
                  session.messages = session.messages.filter((m) => m.id !== users[0].id)
                  break
                case 'scope':
                  owner.feeContext!.place = '广州门店'
                  break
                case 'legacy':
                  delete owner.feeFollowUpText
                  break
                case 'intent':
                  owner.type = 'order.cancel'
                  break
                case 'job':
                  job.agentId = 'missing-agent'
                  break
                case 'absent':
                  data.tasks = data.tasks.filter((t) => t.id !== job.id)
                  break
                case 'duplicate':
                  data.tasks.push({ ...job, sessionId: 'other-session' })
                  break
              }
              this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(data) }))
            })
          },
          { once: true },
        )
      }
    }
  })
  const snapshot = (mode: string) =>
    page.evaluate(
      (mode) => window.dispatchEvent(new CustomEvent('inconsistent-history', { detail: mode })),
      mode,
    )
  await page.goto(quality(3))
  const pane = page.locator('.td-messages')
  const citation = pane.locator('.recorded-citation')
  await citation.locator('summary').click()
  await expect(button(pane, '带入检索测试')).toBeVisible()
  await snapshot('changed')
  await expect(pane.locator('.tm-copy')).toHaveText('那天津门店呢？')
  await page.screenshot({ path: info.outputPath('mismatch.png'), animations: 'disabled' })
  await expect(citation).toHaveCount(0)
  await expect(pane.locator('.knowledge-source')).toHaveText('知识来源 · ' + titles[3])
  await expect(pane).toContainText('本轮检索依据无法核对')
  await expect(pane).toContainText('每笔4元')
  for (const mode of ['root', 'missing', 'scope', 'legacy', 'intent', 'job', 'absent', 'duplicate']) {
    await snapshot('valid')
    await expect(citation).toHaveCount(1)
    await snapshot(mode)
    await expect(citation, mode).toHaveCount(0)
    await expect(pane).toContainText('本轮检索依据无法核对')
  }
  expect((await state()).tasks).toEqual(initial.tasks)
})

test('来源读取仍待审批时可单独核对已送达轮次，撤销前文后返回保留当时答复', async ({ page }, info) => {
  const { post, state, reads, quality, desk } = await fixture(page, true)
  expect(reads.map((t) => t.status)).toEqual(Array(4).fill('waiting_approval'))
  await post('/tasks/' + reads[3].id + '/approve')
  await expect
    .poll(async () => (await state()).tasks.find((t) => t.id === reads[3].id)?.status)
    .toBe('completed')
  await page.goto(quality(3))
  const pane = page.locator('.td-messages')
  await pane.locator('.recorded-citation summary').click()
  await expect(pane.locator('dd').nth(1)).toHaveText(turns[3])
  await expect(pane.locator('dd').nth(2)).toHaveText(titles[3])
  await button(pane, '带入检索测试').click()
  await expect(page.getByLabel('模拟问题')).toHaveValue(titles[3])
  await post('/tasks/' + reads[1].id + '/cancel')
  await expect
    .poll(async () => (await state()).tasks.find((t) => t.id === reads[1].id)?.status)
    .toBe('cancelled')
  await page.goBack()
  await expect(page).toHaveURL(quality(3))
  await expect(pane).toContainText('本轮检索依据无法核对')
  await expect(pane.locator('.lookup-unverified')).toHaveCount(1)
  await expect(pane).toContainText('每笔4元')
  await expect(button(pane, '带入检索测试')).toHaveCount(0)
  await page.setViewportSize({ width: 320, height: 740 })
  await page.screenshot({ path: info.outputPath('return.png'), animations: 'disabled' })
  expect(await pane.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.goto(desk)
  const transcript = page.locator('.transcript')
  await expect(transcript).toContainText('本轮检索依据无法核对')
  await expect(transcript).toContainText('每笔4元')
  await expect(transcript.locator('.recorded-citation')).toHaveCount(0)
})
