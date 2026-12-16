import { randomUUID } from 'node:crypto'
import { expect, test, type Page } from '@playwright/test'
import type { State } from '../shared'

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })
const save = (page: Page) => button(page, '保存流程')
const badge = (page: Page) => page.locator('.st-flow > header .tag')
const title = (page: Page) => page.getByLabel('流程名称')
const enabled = (page: Page) => page.getByRole('switch', { name: '启用流程' })

async function createFlow(page: Page, name: string) {
  await page.goto('/studio#flow')
  await button(page, '新建流程').click()
  await title(page).fill(name)
  await enabled(page).click()
  await page.locator('.st-palette').getByRole('button', { name: '回复用户' }).click()
  await page.getByLabel('回复模板').fill('原回复')
  await button(page, '流程设置').click()
  return page.getByLabel('当前流程').inputValue()
}

// Hold only the receipt. The database commit and SSE updates are real.
async function holdReceipt(page: Page) {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let written!: (status: number) => void
  const committed = new Promise<number>((resolve) => {
    written = resolve
  })
  await page.route(
    '**/api/flows',
    async (route) => {
      const response = await route.fetch()
      written(response.status())
      await gate
      await route.fulfill({ response })
    },
    { times: 1 },
  )
  const receipt = page.waitForResponse('**/api/flows')
  await save(page).click()
  expect(await committed).toBe(200)
  return async () => {
    release()
    expect((await receipt).ok()).toBe(true)
  }
}

test('新流程保存期间的修改会保留到回退和再次保存，刷新后展示新版', async ({ page, request }) => {
  const name = '首次保存' + randomUUID().slice(0, 8)
  const changed = name + '继续编辑'
  const id = await createFlow(page, name)
  const stored = async () =>
    ((await (await request.get('/api/state')).json()) as State).flows.find((f) => f.id === id)!
  try {
    const finish = await holdReceipt(page)
    try {
      await title(page).fill(changed)
      await enabled(page).click()
    } finally {
      await finish()
    }
    await expect(page).toHaveURL('/studio#flow/' + id)
    await expect(title(page)).toHaveValue(changed)
    await expect(enabled(page)).not.toBeChecked()
    await expect(badge(page)).toHaveText('未保存')
    await expect(save(page)).toBeEnabled()
    expect(await stored()).toMatchObject({ name, enabled: true })
    await button(page, '语音交互').click()
    await expect(page).toHaveURL(/#voice$/)
    await page.goBack()
    await expect(title(page)).toHaveValue(changed)
    await expect(enabled(page)).not.toBeChecked()
    const warnings: string[] = []
    page.on('dialog', async (dialog) => {
      warnings.push(dialog.message())
      await dialog.accept()
    })
    const saved = page.waitForResponse('**/api/flows')
    await save(page).click()
    expect((await saved).ok()).toBe(true)
    expect(warnings).toEqual([])
    await expect(badge(page)).toHaveText('已停用')
    await expect(save(page)).toBeDisabled()
    expect(await stored()).toMatchObject({ name: changed, enabled: false })
    await page.reload()
    await expect(badge(page)).toHaveText('已停用')
    await button(page, '流程设置').click()
    await expect(title(page)).toHaveValue(changed)
  } finally {
    await request.delete('/api/flows/' + id)
  }
})

test('保存响应迟到不会把已切换的新流程改回旧流程', async ({ page, request }) => {
  const name = '保存中' + randomUUID().slice(0, 8)
  const id = await createFlow(page, name)
  try {
    const finish = await holdReceipt(page)
    let nextId: string
    try {
      await button(page, '新建流程').click()
      await button(page, '放弃修改').click()
      nextId = await page.getByLabel('当前流程').inputValue()
      expect(nextId).not.toBe(id)
      await title(page).fill('另一份未提交的编辑')
    } finally {
      await finish()
    }
    await expect(save(page)).toBeEnabled()
    await expect(page).toHaveURL(/#flow$/)
    await expect(page.getByLabel('当前流程')).toHaveValue(nextId)
    await expect(title(page)).toHaveValue('另一份未提交的编辑')
    await expect(page.locator('.react-flow__node')).toHaveCount(1)
  } finally {
    await request.delete('/api/flows/' + id)
  }
})

test('已有流程保存时离开并返回，迟到的回执更新基线但不会丢失后续可撤销的编辑', async ({ page, request }) => {
  const name = '返回流程' + randomUUID().slice(0, 8)
  const id = await createFlow(page, name)
  try {
    await save(page).click()
    await expect(page).toHaveURL('/studio#flow/' + id)
    await expect(badge(page)).toHaveText('已启用')
    await title(page).fill(name + '第二版')
    const finish = await holdReceipt(page)
    try {
      await button(page, '语音交互').click()
      await expect(page).toHaveURL(/#voice$/)
      await page.goBack()
      await expect(title(page)).toHaveValue(name + '第二版')
      await title(page).fill(name + '第三版')
    } finally {
      await finish()
    }
    await expect(page.getByRole('status')).toContainText('流程已保存')
    await expect(title(page)).toHaveValue(name + '第三版')
    await expect(badge(page)).toHaveText('未保存')
    await button(page, '撤销').click()
    await expect(badge(page)).toHaveText('已启用')
    await expect(save(page)).toBeDisabled()
    await button(page, '重做').click()
    await button(page, '流程设置').click()
    await expect(title(page)).toHaveValue(name + '第三版')
    await expect(badge(page)).toHaveText('未保存')
  } finally {
    await request.delete('/api/flows/' + id)
  }
})
