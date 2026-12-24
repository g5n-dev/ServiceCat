import { expect, test, type Page } from '@playwright/test'
import type { Session } from '../conversation'
import { branchFixture } from './branchFixture'

// Exercise the real event stream and dialog, projecting only the session
// list to model a hidden ancestor, large sibling set or archived evidence.
async function openTree(page: Page, model: 'orphan' | 'wide' | 'evidence') {
  const { prefix, a, b, c } = await branchFixture(page)
  await page.addInitScript(
    ({ a, b, c, model }) => {
      window.EventSource = class extends window.EventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options)
          this.addEventListener('snapshot', (event) => {
            const data = JSON.parse(event.data) as { sessions: Session[] }
            const get = (id: string) => data.sessions.find((s) => s.id === id)!
            const parent = get(a)
            const branch = get(b)
            if (model === 'orphan') data.sessions = [branch, get(c)]
            if (model === 'wide') {
              const siblings = Array.from({ length: 140 }, (_, i) => ({
                ...branch,
                id: 'node-' + i,
                name: '兄弟分支 ' + i,
                messages: [],
                intents: [],
              }))
              data.sessions = [parent, ...siblings.slice(0, 70), branch, ...siblings.slice(70), get(c)]
            }
            if (model === 'evidence') {
              for (const s of [parent, branch]) {
                const input = s.messages.filter((m) => m.role === 'user')[1]
                const reply = s.messages.find((m) => m.role === 'assistant' && m.turnId === input.id)!
                const intent = s.intents.find((i) => i.messageId === input.id)!
                const name = s === parent ? '原文件' : '新文件'
                input.text = ''
                input.attachments = [{ name, mime: 'text/plain', url: 'data:text/plain;base64,QQ==' }]
                reply.text = '查看详情'
                reply.source = { scope: 'tenant', title: s === parent ? '原规则' : '新规则' }
                reply.card = {
                  theme: 'blue',
                  blocks: [{ id: 'x', type: 'text', value: s === parent ? '旧卡片' : '新卡片' }],
                }
                intent.type = 'order.query'
                intent.status = s === parent ? 'completed' : 'missing'
              }
            }
            Object.defineProperty(event, 'data', { value: JSON.stringify(data) })
          })
        }
      }
    },
    { a, b, c, model },
  )
  await page.goto(prefix + '/studio#sessions/' + b)
  await page.getByRole('button', { name: '会话操作' }).click()
  await page.getByRole('button', { name: '分支对比' }).click()
  const dialog = page.getByRole('dialog', { name: '分支对比' })
  await expect(dialog).toBeVisible()
  return dialog
}

test('上级不可见时不自动改选下一层分叉，仍可主动查看后代', async ({ page }) => {
  const dialog = await openTree(page, 'orphan')
  await expect(dialog.getByRole('status')).toContainText('上级会话或分叉点不可用')
  await expect(dialog.locator('blockquote')).toHaveCount(0)
  await dialog.locator('.branch-child button').click()
  await expect(dialog.locator('blockquote')).toHaveText('营业时间')
})

test('从分支树中部向下和向上独立展开，选中的分叉点保持不变', async ({ page }) => {
  const dialog = await openTree(page, 'wide')
  const nodes = dialog.locator('.branch-child button')
  await expect(nodes).toHaveCount(40)
  const top = await nodes.first().textContent()
  const bottom = await nodes.last().textContent()
  await dialog.getByRole('button', { name: '加载更多' }).click()
  await expect(nodes).toHaveCount(80)
  expect(await nodes.first().textContent()).toBe(top)
  expect(await nodes.last().textContent()).not.toBe(bottom)
  const last = await nodes.last().textContent()
  await dialog.getByRole('button', { name: '上方分支' }).click()
  expect(await nodes.last().textContent()).toBe(last)
  await expect(dialog.locator('.branch-root')).toBeVisible()
  await expect(dialog.locator('blockquote')).toHaveText('你好')
})

test('分支差异使用完整对比口径，保留附件、知识来源、卡片和意图状态', async ({ page }) => {
  const dialog = await openTree(page, 'evidence')
  const pairs = dialog.locator('.branch-pair')
  for (const n of [0, 1, 2]) await expect(pairs.nth(n)).toHaveAttribute('data-different', 'true')
  for (const name of ['原文件', '新文件']) await expect(pairs.first()).toContainText(name)
  for (const value of ['原规则', '新规则', '旧卡片', '新卡片'])
    await expect(pairs.nth(1)).toContainText(value)
  await expect(pairs.nth(2)).toContainText('已完成')
  await expect(pairs.nth(2)).toContainText('待补充')
  await expect(dialog).not.toContainText('base64')
  await dialog.getByRole('slider').press('End')
  await expect(dialog.locator('.branch-diff')).toContainText('父会话结尾')
  await dialog.getByRole('slider').press('Home')
  await expect(pairs.first()).toContainText('原文件')
})
