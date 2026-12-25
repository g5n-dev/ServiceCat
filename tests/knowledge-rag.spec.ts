import { test, expect } from '@playwright/test'
import type { Ontology } from '../ontology'
import { newWorkspace } from './commitFixture'

test('双召回、重排分和真实星图路径可在检索结果核对', async ({ page }) => {
  const { prefix } = await newWorkspace(page)
  const api = prefix + '/api/knowledge'
  for (const [id, title] of [
    ['a', '登录口令管理'],
    ['b', '重置密码'],
  ]) {
    const r = await page.request.put(api + '/tenant/documents/' + id, {
      data: { title, content: '核对资料 ' + id, keywords: [], publish: true },
    })
    expect(r.ok()).toBeTruthy()
  }
  const add = await page.request.post(api + '/ontology/nodes', {
    data: { name: '黑猫凭证', type: 'concept' },
  })
  const { nodes }: Ontology = await add.json()
  const link = await page.request.post(api + '/ontology/edges', {
    data: {
      from: nodes.find((n) => n.name === '黑猫凭证')!.id,
      to: nodes.find((n) => n.type === 'document' && n.ref === 'b')!.id,
      type: 'references',
    },
  })
  expect(link.ok()).toBeTruthy()
  await page.goto(prefix + '/studio#knowledge')
  await page.locator('.kb-tabs').getByRole('button', { name: '检索测试', exact: true }).click()
  const run = async (query: string) => {
    await page.getByLabel('模拟问题').fill(query)
    await page.getByRole('button', { name: '检索', exact: true }).click()
  }
  await run('登录口令忘了')
  await expect(page.locator('.kr-lane')).toHaveCount(4)
  await expect(page.locator('.kb-hit')).toHaveCount(2)
  await expect(page.locator('.kb-hit').first()).toContainText('向量召回 #1')
  await expect(page.locator('.kb-hit').last()).toContainText('词法召回 #1')
  await expect(page.locator('.kb-hit').first()).toContainText('重排分')
  await run('黑猫凭证')
  await expect(page.locator('.kr-path')).toContainText('黑猫凭证')
  await expect(page.locator('.kr-path')).toContainText('引用')
  await expect(page.locator('.kb-hit')).toContainText('核对资料 b')
  await page.setViewportSize({ width: 375, height: 780 })
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    .toBeTruthy()
})
