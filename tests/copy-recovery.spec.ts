import { expect, test, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'

const manual = (page: Page) => page.getByRole('dialog', { name: '手动复制', exact: true })
async function verifySelection(page: Page, value: string) {
  const field = manual(page).getByRole('textbox')
  await expect(field).toBeFocused({ timeout: 2500 })
  await expect(field).toHaveValue(value)
  expect(
    await field.evaluate((el: HTMLTextAreaElement) => [el.readOnly, el.selectionStart, el.selectionEnd]),
  ).toEqual([true, 0, value.length])
  await page.keyboard.press('Escape')
  await expect(manual(page)).toHaveCount(0)
}

test('浏览器缺少剪贴板时可手动复制任务编号与直链，重新打开只定位原任务', async ({ page, baseURL }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/sessions'
  const session = await (await page.request.post(api, { data: { agentId: 'mia', name: '复制任务' } })).json()
  expect(
    (
      await page.request.post(api + '/' + session.id + '/messages', { data: { text: '查询订单 SC20260519' } })
    ).ok(),
  ).toBeTruthy()
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
  await page.goto(prefix + '/studio?ref=private#executions')
  const detail = page.locator('.op-detail')
  const key = detail.locator('.op-copy').first()
  const id = (await key.locator('code').innerText()).trim()
  await key.click()
  expect(errors).toEqual([])
  await verifySelection(page, id)
  await expect(key).toBeFocused()
  const url = baseURL + prefix + '/studio#executions/' + id
  await detail.getByRole('button', { name: '复制详情链接' }).click()
  await verifySelection(page, url)
  await page.goto(url)
  await expect(detail.locator('.op-copy').first()).toContainText(id)
  await detail.getByText('查看链路').click()
  await detail.getByRole('button', { name: '复制详情链接' }).click()
  const eventLink = await manual(page).getByRole('textbox').inputValue()
  expect(eventLink).toContain(prefix + '/studio#trace/' + session.id + '?event=')
  await verifySelection(page, eventLink)
  await page.goto(eventLink)
  await expect(detail).toContainText(new URLSearchParams(eventLink.split('?')[1]).get('event')!)
  expect(errors).toEqual([])
})

test('剪贴板拒绝后可复制知识示例和评测接入地址，关闭上层对话框保留原操作', async ({ page, baseURL }) => {
  const { prefix } = await newWorkspace(page)
  await page.setViewportSize({ width: 360, height: 640 })
  await page.addInitScript(() =>
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async () => {
          throw new DOMException('denied', 'NotAllowedError')
        },
      },
    }),
  )
  await page.goto(prefix + '/studio#knowledge?tab=integration')
  await page.getByRole('button', { name: '复制推送地址' }).click()
  await verifySelection(page, baseURL + prefix + '/api/knowledge/sync')
  const sample = await page.locator('pre.json').innerText()
  await page.getByRole('button', { name: '复制示例' }).click()
  await verifySelection(page, sample)
  await page.goto(prefix + '/studio#evaluations?tab=evidence')
  await page.getByRole('button', { name: '数据接入', exact: true }).click()
  const connect = page.getByRole('dialog', { name: '数据接入' })
  const block = connect.locator('.ev-code').first()
  const endpoint = await block.locator('code').innerText()
  await block.getByRole('button').click()
  await verifySelection(page, endpoint)
  await expect(connect).toBeVisible()
  await expect(block.getByRole('button')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(connect).toHaveCount(0)
})

test('上次复制权限迟到被拒绝，不干扰第二次已成功的复制', async ({ page, baseURL }) => {
  const { prefix } = await newWorkspace(page)
  await page.addInitScript(() => {
    let first = true
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text: string) => {
          if (first) {
            first = false
            await new Promise<void>((_, reject) =>
              window.addEventListener(
                'deny-copy',
                () => reject(new DOMException('denied', 'NotAllowedError')),
                { once: true },
              ),
            )
          }
          document.body.dataset.copied = text
        },
      },
    })
  })
  await page.goto(prefix + '/studio#knowledge?tab=integration')
  const copy = page.getByRole('button', { name: '复制推送地址' })
  await copy.click()
  await copy.click()
  await expect(page.locator('body')).toHaveAttribute('data-copied', baseURL + prefix + '/api/knowledge/sync')
  await page.evaluate(async () => {
    window.dispatchEvent(new Event('deny-copy'))
    await new Promise(requestAnimationFrame)
  })
  await expect(page.locator('.notice')).toContainText('已复制')
  await expect(manual(page)).toHaveCount(0)
})
