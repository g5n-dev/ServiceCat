import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'
import { newWorkspace } from './commitFixture'

const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true })
async function workspace(page: Page) {
  const { prefix } = await newWorkspace(page)
  const second = await page.context().newPage()
  const state = async (): Promise<State> => (await page.request.get(prefix + '/api/state')).json()
  const saveConflict = async (path: string, label: string) => {
    const result = page.waitForResponse(
      (r) => r.url().endsWith(prefix + '/api/' + path) && r.request().method() === 'POST',
    )
    await button(page, label).click()
    expect((await result).status()).toBe(409)
    await expect(page.getByRole('alert')).toContainText('已更新')
  }
  return { studio: prefix + '/studio#', second, state, saveConflict }
}

test('另一页改为全部审批后，旧超时草稿不能覆盖审批，重置再改可正常发布', async ({ page }) => {
  const { studio, second, state, saveConflict } = await workspace(page)
  for (const p of [page, second]) await p.goto(studio + 'policies')
  const timeout = page.getByLabel('执行超时')
  await timeout.fill('3517')
  await second.getByLabel('审批方式').selectOption('all')
  await button(second, '发布策略').click()
  await expect.poll(async () => (await state()).policy.approval).toBe('all')
  await saveConflict('policy', '发布策略')
  expect((await state()).policy.approval).toBe('all')
  await expect(timeout).toHaveValue('3517')
  await button(page, '重置').click()
  await expect(page.getByLabel('审批方式')).toHaveValue('all')
  await timeout.fill('3517')
  await button(page, '发布策略').click()
  await expect.poll(async () => (await state()).policy).toMatchObject({ approval: 'all', timeoutMs: 3517 })
})

for (const prompt of [true, false])
  test(
    '智能体旧简介草稿不能覆盖' + (prompt ? '已发布的提示词' : '另一页撤销的能力授权'),
    async ({ page }) => {
      const { studio, second, state, saveConflict } = await workspace(page)
      await page.goto(studio + 'agents')
      await button(page, '配置').click()
      await page.getByLabel('简介').fill('只改简介')
      const changed = async () => {
        const agent = (await state()).agents[0]
        return prompt ? agent.prompt === '已发布的新提示词' : !agent.capabilityIds.includes('order.refund')
      }
      if (prompt) {
        await second.goto(studio + 'quality/mia?tab=scripts')
        await second.getByRole('textbox', { name: '系统提示词' }).fill('已发布的新提示词')
        await button(second, '发布').click()
        await second.getByLabel('版本说明').fill('正式发布')
        await button(second, '确认发布').click()
      } else {
        // Exercise the retained draft as well as the open modal.
        await button(page, '去配置').click()
        await expect(page).toHaveURL(/#models$/)
        await second.goto(studio + 'agents')
        await button(second, '配置').click()
        await second.getByRole('button', { name: /能力授权/ }).click()
        await second.getByRole('checkbox', { name: /申请退款/ }).uncheck()
        await button(second, '保存智能体').click()
      }
      await expect.poll(changed).toBeTruthy()
      if (!prompt) await page.goBack()
      await saveConflict('agents', '保存智能体')
      await expect(page.getByLabel('简介')).toHaveValue('只改简介')
      expect(await changed()).toBeTruthy()
      await button(page, '取消').click()
      await button(page, '配置').click()
      await page.getByLabel('简介').fill('重新核对后保存')
      await button(page, '保存智能体').click()
      await expect(page.getByRole('dialog')).toHaveCount(0)
      expect((await state()).agents[0].description).toBe('重新核对后保存')
      expect(await changed()).toBeTruthy()
    },
  )

test('筛选会话但地址没有会话编号，侧栏 APM 仍定位正在阅读的客户', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const create = async (name: string) => {
    const result = await page.request.post(prefix + '/api/sessions', {
      data: { agentId: 'mia', channel: 'chat', name },
    })
    expect(result.status()).toBe(201)
    return (await result.json()).id as string
  }
  const target = await create('核对客户甲')
  await create('核对客户乙')
  await page.goto(prefix + '/studio#sessions')
  await page.getByLabel('搜索会话', { exact: true }).fill('核对客户甲')
  await expect(page.locator('.session-item.selected')).toContainText('核对客户甲')
  await expect(page).toHaveURL(/#sessions$/)
  await button(page, '链路追踪子菜单').click()
  await button(page, 'APM 视图').click()
  await expect(page.locator('.apm select[aria-label="选择会话"]')).toHaveValue(target)
  expect(new URL(page.url()).hash).toBe('#trace/' + target + '?view=apm')
})
