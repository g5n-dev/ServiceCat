import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { newWorkspace } from './commitFixture'
import type { State } from '../shared'

async function shot(page: Page, name: string) {
  const dir = process.env.SERVICECAT_KNOWLEDGE_SHOTS
  if (dir) await page.screenshot({ path: join(dir, name + '.png'), animations: 'disabled' })
}
async function fixture(page: Page) {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api'
  const key = 'sc' + randomUUID().slice(0, 8)
  const title = '星岸耳机保修'
  const tenant = api + '/knowledge/tenant/documents/' + key
  const platform = '/api/knowledge/platform/documents/' + key
  const put = async (path: string, content: string, publish = true, days = 10) => {
    const r = await page.request.put(path, {
      data: {
        title,
        keywords: [title],
        content,
        publish,
        reviewAfterDays: 30,
        sourceUpdatedAt: Date.now() - days * 86400000,
      },
    })
    expect(r.ok(), await r.text()).toBe(true)
  }
  const post = async (path: string, data: unknown) => {
    const r = await page.request.post(api + path, { data })
    expect(r.ok(), await r.text()).toBe(true)
    return r.json()
  }
  const start = () => page.goto(prefix + '/studio#knowledge')
  const open = page.getByRole('button', { name: '同题核查', exact: true })
  const modal = page.getByRole('dialog', { name: '同题知识核查' })
  const left = modal.getByRole('article', { name: '基准文档' })
  const right = modal.getByRole('article', { name: '对照文档' })
  return { api, post, put, tenant, platform, key, title, start, open, modal, left, right }
}

test('同题数值核查从跨库差异直达本租户引用轮次和旧版 Badcase，回退后仍显示同一对线上版本', async ({
  page,
}) => {
  const { api, post, put, tenant, platform, key, title, start, open, modal, left, right } =
    await fixture(page)
  const before = '星岸耳机保修一年。'
  const after = '星岸耳机保修两年。请提供购买凭证。'
  const shared = '星岸耳机保修三年。仅限直营门店。'
  try {
    await put(platform, shared)
    await put(tenant, before)
    const { id } = await post('/sessions', { channel: 'chat', agentId: 'mia' })
    const ask = () => post('/sessions/' + id + '/messages', { text: title + '多久' })
    await ask()
    await put(tenant, after, true, 70)
    await ask()
    const state: State = await (await page.request.get(api + '/state')).json()
    const users = state.sessions.find((s) => s.id === id)!.messages.filter((m) => m.role === 'user')
    await post('/badcases', {
      sessionId: id,
      messageId: users[0].id,
      cause: 'knowledge',
      status: 'open',
      expected: 'knowledge.query',
      owner: '',
      notes: '',
      outcome: '',
    })
    await put(tenant, '未通过审批的草稿保修九年。', false)
    await put(platform, '不应透露的草稿保修五年。', false)
    await start()
    await expect(open).toContainText('1')
    await open.click()
    await expect(left).toContainText('到期复核')
    await expect(left.locator('blockquote')).toHaveText(after)
    await expect(right.locator('blockquote')).toHaveText(shared)
    await expect(right.getByRole('button', { name: '编辑知识' })).toHaveCount(0)
    await expect(modal).not.toContainText('九年')
    await expect(modal).not.toContainText('五年')
    await expect(left.locator('.kc-usage')).toContainText('引用轮次 2 · 当前版 1')
    await expect(right.locator('.kc-usage')).toContainText('引用轮次 0 · 当前版 0')
    await shot(page, 'knowledge-differences')
    await modal.getByRole('searchbox').fill(key)
    await right.getByRole('button', { name: '查看原文' }).click()
    await expect(page.getByRole('dialog').locator('article')).toHaveText(shared)
    await page.keyboard.press('Escape')
    await expect(modal.getByRole('searchbox')).toHaveValue(key)
    await left.getByRole('button', { name: '引用案例' }).click()
    const panel = page.locator('.rc-panel')
    const rows = panel.locator('.rc-row')
    await expect(rows).toHaveCount(2)
    const button = (name: string) => panel.getByRole('button', { name, exact: true })
    await expect(button('当前线上版本')).toContainText('1')
    await expect(button('历史版本')).toContainText('1')
    await expect(button('Badcase')).toContainText('1')
    await shot(page, 'knowledge-citations')
    await button('Badcase').click()
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText(before)
    await page.goBack()
    await expect(modal.getByRole('searchbox')).toHaveValue(key)
    await expect(left.locator('blockquote')).toHaveText(after)
    expect(
      await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage])),
    ).not.toContain(key)
    await left.getByRole('button', { name: 'Badcase 1' }).click()
    await expect(button('Badcase')).toHaveAttribute('aria-pressed', 'true')
    await expect(rows).toHaveCount(1)
    await expect(rows).toContainText(before)
    await page.goBack()
    await expect(modal.getByRole('searchbox')).toHaveValue(key)
    await right.getByRole('button', { name: '引用案例' }).click()
    await expect(button('全部引用')).toContainText('0')
    await expect(rows).toHaveCount(0)
  } finally {
    await page.request.delete(platform)
  }
})

test('同题多档文档切换、保存修订、重新发布后旧差异消失，文档编辑只处理选中版本', async ({ page }) => {
  const { put, tenant, platform, key, start, open, modal, left, right } = await fixture(page)
  try {
    await put(platform, '耳机保修一年。')
    await put(tenant, '耳机保修两年。')
    await put(tenant + '-alt', '耳机保修三年。')
    await start()
    await expect(open).toContainText('1')
    await open.click()
    await left.getByRole('combobox').selectOption({ label: '租户知识 · ' + key + ' · 两年' })
    await right.getByRole('combobox').selectOption({ label: '租户知识 · ' + key + '-alt · 三年' })
    await expect(left.locator('mark')).toHaveText('两年')
    await expect(right.locator('mark')).toHaveText('三年')
    await right.getByRole('button', { name: '编辑知识' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByLabel('知识正文')).toHaveValue('耳机保修三年。')
    await dialog.getByLabel('知识正文').fill('耳机保修24个月。')
    const sent = page.waitForResponse(
      (r) => r.url().endsWith(tenant + '-alt') && r.request().method() === 'PUT',
    )
    await dialog.getByRole('button', { name: '发布知识' }).click()
    expect((await sent).ok()).toBeTruthy()
    await expect(modal).toBeVisible()
    await expect(modal).toContainText('所选版本已变化')
    await modal.locator('.kc-list button').first().click()
    await expect(right.locator('mark')).toHaveText('一年')
    await put(platform, '耳机保修二年。')
    await page.reload()
    await expect(open).toContainText('0')
    await open.click()
    await expect(modal).toContainText('未发现可对照')
  } finally {
    await page.request.delete(platform)
  }
})

test('英文窄屏下的核查入口、来源、数值和长编号均可读且无横向溢出', async ({ page }) => {
  const { put, tenant, platform, start } = await fixture(page)
  try {
    await put(platform, '设备保修１年。')
    await put(tenant + 'a'.repeat(72), '设备保修二年。')
    await start()
    await page.getByRole('button', { name: '外观与语言' }).click()
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 320, height: 568 })
    await page.getByRole('button', { name: 'Compare policies', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Compare figures across articles' })
    await expect(dialog.getByRole('button', { name: 'Citations' })).toHaveCount(2)
    for (const el of [page.locator('.kb-index'), dialog])
      expect(await el.evaluate((n) => n.scrollWidth - n.clientWidth)).toBeLessThanOrEqual(1)
    await shot(page, 'knowledge-differences-mobile')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  } finally {
    await page.request.delete(platform)
  }
})

test('可按对照侧的质保别名检索，区分非会员和型号，暂停版仍可复核但隐藏未发布原文', async ({ page }) => {
  const { tenant, platform, start, open, modal, left, right } = await fixture(page)
  const product = '流云 X5 耳机'
  const base = product + '保修期'
  const alt = product + '质保期限'
  const save = async (path: string, title: string, content: string, paused = false, publish = true) => {
    const r = await page.request.put(path, {
      data: {
        title,
        content,
        keywords: [product],
        publish,
        ...(paused && {
          reviewAfterDays: 5,
          sourceUpdatedAt: Date.now() - 12 * 86400000,
          pauseWhenDue: true,
        }),
      },
    })
    expect(r.ok(), await r.text()).toBeTruthy()
  }
  try {
    await save(tenant, base, '会员保修一年。', true)
    await save(tenant + '-other', base, '非会员保修三年。')
    await save(tenant + '-other-model', '流云 X50 耳机质保期', '会员质保四年。')
    await save(platform, alt, '会员质保两年。')
    await save(platform, '未发布草稿', '会员质保九年。', false, false)
    await start()
    await expect(open).toContainText('1')
    await open.click()
    await modal.getByRole('searchbox').fill('质保期限')
    await expect(right.locator('.kc-title')).toHaveText(alt)
    await expect(left.locator('.kc-title')).toHaveText(base)
    await expect(left).toContainText('已暂停召回')
    await expect(right).toContainText('周期内')
    await expect(left.locator('blockquote')).toHaveText('会员保修一年。')
    await expect(right.locator('blockquote')).toHaveText('会员质保两年。')
    await expect(left.getByRole('combobox').locator('option')).toHaveCount(2)
    await expect(right.getByRole('combobox')).toHaveCount(0)
    await expect(modal).not.toContainText('九年')
    await expect(right.getByRole('button', { name: '编辑知识' })).toHaveCount(0)
    await shot(page, 'knowledge-aliases')
    await modal.getByRole('searchbox').fill('-other')
    await expect(modal.getByRole('article')).toHaveCount(0)
    await modal.getByRole('searchbox').fill('保修期')
    await expect(right.locator('.kc-title')).toHaveText(alt)
  } finally {
    await page.request.delete(platform)
  }
})
