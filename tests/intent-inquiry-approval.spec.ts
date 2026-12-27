import { readFile } from 'node:fs/promises'
import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const order = 'SC20260518'
const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
async function fixture(page: Page, steps?: string[]) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const studio = prefix + '/studio#'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const post = async (path: string, data: object) => {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  const before = await state()
  if (steps) {
    const nodes = ['order.refund', ...steps, '{{result}}'].map((value, n) => ({
      id: 'n' + n,
      value,
      type: n === 0 ? 'trigger' : n === steps.length + 1 ? 'reply' : 'capability',
      label: '节点' + n,
      x: 210 * n,
      y: 80,
    }))
    const flowId = 'review-dsl'
    await post('/flows', {
      id: flowId,
      name: '退款核验',
      enabled: true,
      nodes,
      edges: nodes.slice(1).map((node, i) => ({ id: 'e' + i, source: 'n' + i, target: node.id })),
    })
    await post('/agents', { ...before.agents.find((a) => a.id === 'mia'), flowId })
  }
  await post('/policy', { ...before.policy, approval: 'all' })
  const { id } = await post('/sessions', { agentId: 'mia', channel: 'chat' })
  const send = async (text: string) => post('/sessions/' + id + '/messages', { text })
  return { studio, state, post, id, send }
}

test('仅在本会话读取进度的审批不能被端侧回执替代', async ({ page }, info) => {
  const { studio, state, send } = await fixture(page)
  await send('退款 ' + order)
  await send('第一笔退款 ' + order + ' 处理了吗？')
  const initial = await state()
  const [read, request] = initial.tasks
  expect(request.status).toBe('waiting_approval')
  expect(read).toMatchObject({ capabilityId: 'order.query', status: 'waiting_approval' })
  const intent = initial.sessions[0].intents.find((i) => i.id === read.intentId)!
  expect(intent.inquiryFor).toBe('order.refund')
  await page.goto(studio + 'executions/' + read.id)
  const detail = page.locator('.op-detail')
  await expect(detail).toContainText('仅查询本次会话中的操作记录')
  await page.screenshot({ animations: 'disabled', path: info.outputPath('pending.png') })
  const register = button(detail, '登记端侧回执')
  await expect(register).toHaveCount(0)
  await expect(detail).toContainText('不支持登记端侧回执')
  await expect(page.locator('.op-jobs[aria-pressed=true]')).toContainText('退款进度')
  await button(detail, '查看分支图').click()
  const graph = page.getByRole('dialog', { name: '审批分支图' })
  await expect(graph).toContainText('退款进度')
  await button(graph, '预览批准路径').click()
  await button(graph, '核对并批准').click()
  const confirm = page.getByRole('dialog')
  await expect(confirm).toContainText('仅查询本次会话')
  await button(confirm, '确认批准执行').click()
  const cited = button(detail, '查看引用的订单操作')
  await expect(cited).toBeVisible()
  await expect(detail).toContainText('第 1 笔申请')
  const after = await state()
  expect(after.tasks).toMatchObject([
    { id: read.id, status: 'completed', attempts: 1, result: { inquiryResult: 'linked' } },
    { id: request.id, status: 'waiting_approval', attempts: 0 },
  ])
  expect(after.tasks[0].receipt).toBeUndefined()
  expect(after.orders).toEqual(initial.orders)
  const source = initial.sessions[0].intents.find((i) => i.id === request.intentId)!
  const rows = await download(page)
  expect(rows.find((r) => r.id === read.id)!.inquirySource).toEqual({
    operation: 'order.refund',
    ordinal: 1,
    taskId: request.id,
    intentId: source.id,
    messageId: source.messageId,
  })
  expect(rows.find((r) => r.id === request.id)!.inquirySource).toBeUndefined()
  await cited.click()
  await expect(page).toHaveURL(studio + 'executions/' + request.id)
  await expect(button(detail, '登记端侧回执')).toBeVisible()
  await button(detail, '返回查询任务').click()
  await expect(page).toHaveURL(studio + 'executions/' + read.id)
  await expect(cited).toBeFocused()
  await page.goto(studio + 'sessions/' + read.sessionId)
  await expect(page.locator('.tool-call').last()).toContainText('退款进度')
})

async function download(page: Page) {
  const pending = page.waitForEvent('download')
  await button(page, '导出记录').click()
  const file = await pending
  const data = JSON.parse(await readFile(await file.path(), 'utf8'))
  await file.delete()
  return data as Array<{ id: string; inquirySource?: unknown }>
}

test('条件退款的前置查单必须实查，后置查单保留原有端侧功能', async ({ page }, info) => {
  const { studio, state, send, post } = await fixture(page, ['order.query', 'order.refund', 'order.query'])
  await send('如果没发货才退款 ' + order)
  const initial = await state()
  const [trailing, refund, required] = initial.tasks
  expect(required).toMatchObject({ capabilityId: 'order.query', status: 'waiting_approval' })
  expect(refund).toMatchObject({ capabilityId: 'order.refund', dependsOn: required.id })
  expect(trailing).toMatchObject({ capabilityId: 'order.query', dependsOn: refund.id })
  const detail = page.locator('.op-detail')
  const manual = button(detail, '登记端侧回执')
  await page.goto(studio + 'executions/' + required.id)
  await expect(detail).toContainText('仅限未发货')
  await expect(detail).not.toContainText('退款进度')
  await expect(manual).toHaveCount(0)
  await button(detail, '批准执行').click()
  await button(page, '确认批准执行').click()
  await expect.poll(async () => (await state()).tasks[1].status).toBe('waiting_approval')
  await page.goto(studio + 'executions/' + refund.id)
  await expect(manual).toBeVisible()
  await post('/tasks/' + refund.id + '/approve', {})
  await expect.poll(async () => (await state()).tasks[0].status).toBe('waiting_approval')
  await page.goto(studio + 'executions/' + trailing.id)
  await expect(manual).toBeVisible()
  await page.screenshot({ animations: 'disabled', path: info.outputPath('trailing.png') })
  expect((await download(page)).every((r) => !r.inquirySource)).toBe(true)
  expect((await state()).tasks).toMatchObject([
    { id: trailing.id, attempts: 0 },
    { id: refund.id, status: 'completed', attempts: 1 },
    { id: required.id, status: 'completed', attempts: 1 },
  ])
})

// Old snapshots may contain a client receipt for an internal read.
// Model the browser input only. Never modify persisted history.
for (const accepted of [false, true]) {
  test(
    accepted ? '历史已接纳的端侧回执不伪装成读到了进度' : '历史待审的端侧回执只能标记异常',
    async ({ page }, info) => {
      const { studio, state, send } = await fixture(page)
      await send('退款 ' + order)
      await send('退款 ' + order + ' 处理了吗？')
      const before = await state()
      const [read] = before.tasks
      await page.addInitScript(
        ({ id, accepted }) => {
          const Original = window.EventSource
          window.EventSource = class extends Original {
            constructor(url: string | URL, init?: EventSourceInit) {
              super(url, init)
              this.addEventListener('snapshot', (event) => {
                const snapshot = JSON.parse(event.data) as State
                const item = snapshot.tasks.find((t) => t.id === id)!
                item.receipt = {
                  receiptId: 'legacy-receipt',
                  source: 'admin',
                  executedAt: item.createdAt,
                  reportedAt: item.createdAt,
                }
                if (accepted) {
                  item.status = 'completed'
                  item.receipt.review = 'accepted'
                  snapshot.sessions[0].intents.find((i) => i.id === item.intentId)!.status = 'completed'
                }
                Object.defineProperty(event, 'data', { value: JSON.stringify(snapshot) })
              })
            }
          }
        },
        { id: read.id, accepted },
      )
      await page.goto(studio + 'executions/' + read.id)
      const detail = page.locator('.op-detail')
      await expect(detail).toContainText('legacy-receipt')
      await expect(button(detail, '查看引用的订单操作')).toHaveCount(0)
      expect((await download(page)).every((r) => !r.inquirySource)).toBe(true)
      if (accepted) {
        await expect(detail).toContainText('未保留有效的查询结果，请重新查询')
        await page.goto(studio + 'sessions/' + read.sessionId)
        await expect(page.locator('.intent')).toContainText('查询结果缺失')
      } else {
        await button(page, '外观与语言').click()
        await page.getByRole('radio', { name: 'English', exact: true }).check()
        await button(page, 'Done').click()
        await page.setViewportSize({ width: 320, height: 740 })
        await expect(button(detail, 'Confirm endpoint result')).toBeDisabled()
        await expect(button(detail, 'Flag an issue')).toBeEnabled()
        await expect(detail).toContainText('The system must perform this lookup.')
        await detail.evaluate((el) => el.scrollIntoView({ block: 'start', behavior: 'instant' }))
        expect(await detail.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
        await page.screenshot({ animations: 'disabled', path: info.outputPath('en-legacy.png') })
      }
      expect((await state()).tasks).toEqual(before.tasks)
    },
  )
}

test('历史端侧回执不能代替退款前置查单，写操作保留取消', async ({ page }) => {
  const { state, send, studio } = await fixture(page, ['order.query', 'order.refund'])
  await send('如果没发货才退款 ' + order)
  const before = await state()
  const [refund, read] = before.tasks
  await page.addInitScript(
    ({ read, refund }) => {
      const Original = window.EventSource
      window.EventSource = class extends Original {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init)
          this.addEventListener('snapshot', (event) => {
            const snapshot = JSON.parse(event.data) as State
            const query = snapshot.tasks.find((t) => t.id === read)!
            query.receipt = {
              receiptId: 'legacy',
              executedAt: query.createdAt,
              reportedAt: query.createdAt,
              source: 'admin',
              review: 'accepted',
            }
            query.status = 'completed'
            snapshot.tasks.find((t) => t.id === refund)!.status = 'waiting_approval'
            Object.defineProperty(event, 'data', { value: JSON.stringify(snapshot) })
          })
        }
      }
    },
    { read: read.id, refund: refund.id },
  )
  await page.goto(studio + 'executions/' + refund.id)
  const detail = page.locator('.op-detail')
  await expect(detail).toContainText('前置查单缺少系统读取记录')
  await expect(button(detail, '批准执行')).toBeDisabled()
  await expect(button(detail, '登记端侧回执')).toHaveCount(0)
  await expect(button(detail, '取消任务')).toBeEnabled()
  expect((await state()).tasks).toEqual(before.tasks)
})
