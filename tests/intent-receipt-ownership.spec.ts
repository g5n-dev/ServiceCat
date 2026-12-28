import { test, expect, type Page, type Locator } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (scope: Page | Locator, name: string) => scope.getByRole('button', { name, exact: true })
const citation = '查看引用的订单操作'
const order = 'SC20260518'

async function fixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  const studio = prefix + '/studio#'
  const api = prefix + '/api'
  const state = async (): Promise<State> => (await page.request.get(api + '/state')).json()
  const post = async (path: string, data: object) => {
    const response = await page.request.post(api + path, { data })
    expect(response.ok(), path).toBeTruthy()
    return response.json()
  }
  const { id } = await post('/sessions', { channel: 'chat', agentId: 'mia' })
  for (const text of [
    '退款 ' + order,
    '撤回退款 ' + order,
    '退款 ' + order,
    '第二笔退款 ' + order + ' 处理了吗？',
  ])
    await post('/sessions/' + id + '/messages', { text })
  const before = await state()
  const [task, old] = before.tasks
  const inquiry = before.sessions[0].intents.at(-1)!
  expect(inquiry).toMatchObject({ inquiryIntentId: task.intentId, inquiryOrdinal: 2, inquiryTaskId: task.id })
  expect(old.status).toBe('cancelled')
  expect(task.status).toBe('waiting_approval')
  const quality = studio + 'quality/' + inquiry.messageId + '?tab=metrics'
  const operation = studio + 'executions/' + task.id
  return { before, state, studio, task, quality, operation }
}

test('另一窗口撤销退款授权后，原确认框不能再批准，保留取消和原回复', async ({ page }, info) => {
  const { before, state, studio, quality, operation } = await fixture(page)
  const admin = await page.context().newPage()
  await admin.goto(studio + 'agents')
  const grant = async (enabled: boolean) => {
    await button(admin, '配置').click()
    await admin.getByRole('button', { name: /能力授权/ }).click()
    await admin.getByRole('checkbox', { name: /申请退款/ }).setChecked(enabled)
    await button(admin, '保存智能体').click()
    await expect(admin.getByRole('dialog')).toHaveCount(0)
    await expect
      .poll(async () =>
        (await state()).agents.find((a) => a.id === 'mia')?.capabilityIds.includes('order.refund'),
      )
      .toBe(enabled)
  }
  await page.goto(quality)
  await button(page, citation).click()
  await expect(page).toHaveURL(operation)
  await button(page, '批准执行').click()
  const dialog = page.getByRole('dialog')
  const confirm = button(dialog, '确认批准执行')
  await expect(confirm).toBeEnabled()
  await grant(false)
  await expect(confirm).toBeDisabled()
  await page.setViewportSize({ width: 320, height: 740 })
  await page.screenshot({ animations: 'disabled', path: info.outputPath('revoked.png') })
  await expect(dialog).toContainText('授权已变更')
  await button(dialog, '返回').click()
  await expect(button(page, '批准执行')).toBeDisabled()
  await expect(button(page, '取消任务')).toBeEnabled()
  await button(page, '查看分支图').click()
  const graph = page.getByRole('dialog', { name: '审批分支图' })
  await expect(graph).toContainText('授权已变更')
  await page.keyboard.press('Escape')
  await button(page, '返回查询轮次').click()
  await expect(page).toHaveURL(quality)
  await expect(page.locator('.td-messages')).toContainText('需人工审批')
  await expect(button(page, citation)).toHaveCount(0)
  await grant(true)
  await expect(button(page, citation)).toBeVisible()
  await button(page, citation).click()
  await expect(button(page, '批准执行')).toBeEnabled()
  expect((await state()).tasks).toEqual(before.tasks)
})

// Browser-only snapshots represent an older or repaired journal. The local
// server is not asked to mutate a historic receipt or reassign an ID.
for (const mode of ['missing', 'identity', 'ordinal', 'reassigned', 'agent'] as const) {
  test('已打开的查询不借用同单另一笔任务 · ' + mode, async ({ page }, info) => {
    const { before, state, quality, operation, task } = await fixture(page)
    await page.addInitScript((mode) => {
      const Original = window.EventSource
      window.EventSource = class extends Original {
        constructor(url: string | URL, init?: EventSourceInit) {
          super(url, init)
          this.addEventListener(
            'snapshot',
            (e) => {
              const next = JSON.parse(e.data) as State
              const [recent, old] = next.tasks
              const inquiry = next.sessions[0].intents.at(-1)!
              switch (mode) {
                case 'agent':
                  delete recent.agentId
                  break
                case 'missing':
                  next.tasks.shift()
                  break
                case 'identity':
                  inquiry.inquiryTaskId = old.id
                  break
                case 'ordinal':
                  inquiry.inquiryIntentId = old.intentId
                  inquiry.inquiryTaskId = old.id
                  break
                case 'reassigned':
                  recent.intentId = old.intentId
                  recent.input.text = '另一笔申请的订单操作'
                  break
              }
              window.addEventListener(
                'stale-history',
                () => this.dispatchEvent(new MessageEvent('snapshot', { data: JSON.stringify(next) })),
                { once: true },
              )
            },
            { once: true },
          )
        }
      }
    }, mode)
    await page.goto(quality)
    const row = page.locator('.tm-node [data-inquiry]')
    await expect(row).toContainText('第 2 笔申请')
    await button(page, citation).click()
    await expect(page).toHaveURL(operation)
    await expect(page.locator('.inquiry-return')).toContainText('第 4 轮查询引用了第 3 轮操作')
    await button(page, '批准执行').click()
    await expect(button(page, '确认批准执行')).toBeEnabled()
    await page.evaluate(() => window.dispatchEvent(new Event('stale-history')))
    await expect(button(page, '确认批准执行')).toHaveCount(0)
    const detail = page.locator('.op-detail')
    await expect(detail).toContainText('原操作关联已变化')
    await expect(detail).not.toContainText('另一笔申请的订单操作')
    await expect(detail.locator('.op-actions,.ad-mini,.op-id')).toHaveCount(0)
    if (mode === 'reassigned') {
      await page.setViewportSize({ width: 320, height: 740 })
      await detail.scrollIntoViewIfNeeded()
      await page.screenshot({ animations: 'disabled', path: info.outputPath('missing.png') })
    }
    await button(detail, '返回查询轮次').press('Enter')
    await expect(page).toHaveURL(quality)
    await expect(row).toContainText('无法定位原记录')
    await expect(row).not.toContainText(task.id)
    await expect(button(page, citation)).toHaveCount(0)
    await expect(page.locator('.td-messages')).toContainText('需人工审批')
    if (mode === 'reassigned' || mode === 'agent') {
      await page.goto(operation)
      await expect(button(page, '批准执行')).toBeDisabled()
      await expect(detail).toContainText('原请求关联无效')
      await expect(button(page, '返回查询轮次')).toHaveCount(0)
    }
    expect((await state()).tasks).toEqual(before.tasks)
  })
}
