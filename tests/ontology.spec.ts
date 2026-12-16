import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { Ontology } from '../ontology'

test('租户知识星图从分类查看原文，搜索定位、维护实体和有向关系，窄屏刷新后可继续操作', async ({
  page,
  request,
}) => {
  const slug = 'stars-' + randomUUID().slice(0, 8)
  const password = randomUUID()
  const root = '/t/' + slug
  const endpoint = '/api/knowledge/ontology'
  const original: Ontology = await (await request.get(endpoint)).json()
  expect((await request.post('/api/tenants', { data: { slug, name: '星图测试', password } })).status()).toBe(
    201,
  )
  await page.goto(root + '/studio#knowledge')
  await page.getByLabel('账户名', { exact: true }).fill('admin')
  await page.getByLabel('密码', { exact: true }).fill(password)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  const title = '耳机改寄指南'
  const content = '未发货订单可在订单详情页申请修改收货地址。'
  const category = '发货与配送'
  const product = '纯音耳机'
  const dialog = page.getByRole('dialog')
  const save = async (label = '保存') => {
    await dialog.getByRole('button', { name: label, exact: true }).click()
    await expect(dialog).toHaveCount(0)
  }
  const kb = page.locator('main.kb')
  await kb.getByRole('button', { name: '新建知识' }).click()
  await dialog.getByLabel('知识标题').fill(title)
  await dialog.getByLabel('知识分类').fill(category)
  await dialog.getByLabel('关键词').fill('订单，改地址')
  await dialog.getByLabel('知识正文').fill(content)
  await save('发布知识')
  await expect(kb.locator('button.kb-grid').filter({ hasText: title })).toContainText('已发布')
  await kb.locator('.kb-tabs').getByText('知识星图').click()
  await expect(page).toHaveURL(new RegExp(root + '/studio#knowledge\\?tab=ontology$'))
  const stars = page.locator('.ks')
  const graph = stars.getByRole('group', { name: '知识本体关系图' })
  const side = stars.locator('aside')
  const heading = side.getByRole('heading', { level: 2 })
  const search = stars.getByLabel('搜索实体')
  const locate = async (name: string) => {
    await search.fill(name)
    await side.locator('.ks-item').filter({ hasText: name }).click()
    await expect(heading).toHaveText(name)
  }
  const read = async () => {
    await side.getByRole('button', { name: '查看原文' }).click()
    await expect(dialog).toContainText(content)
    await dialog.getByLabel('关闭').click()
  }
  await expect(heading).toHaveText(category)
  await graph.getByRole('button', { name: '知识文档 · ' + title }).click()
  await expect(heading).toHaveText(title)
  await expect(side).toContainText('属于 · 知识分类')
  await read()
  await stars.getByTitle('上个实体').click()
  await expect(heading).toHaveText(category)
  await stars.getByTitle('放大').click()
  await expect(stars.getByTitle('还原比例')).toHaveText('120%')
  await stars.getByTitle('还原比例').click()
  await stars.getByLabel('实体类型').selectOption('intent')
  await locate('订单查询')
  await expect(side).toContainText('调用 · 能力')
  await stars.getByRole('button', { name: '新建实体' }).click()
  await dialog.getByLabel('实体名称').fill('纯音产品')
  await dialog.getByLabel('实体类型').selectOption('product')
  await save()
  await expect(heading).toHaveText('纯音产品')
  await side.getByTitle('编辑实体').click()
  await dialog.getByLabel('实体名称').fill(product)
  await save()
  await expect(heading).toHaveText(product)
  await side.getByRole('button', { name: '建立关系' }).click()
  await dialog.getByLabel('关系类型').selectOption('references')
  await dialog.getByLabel('终点实体').selectOption({ label: title + ' · 知识文档 · 租户知识' })
  await dialog.getByLabel('说明').fill('适用改寄指引')
  await save()
  const relation = side.locator('.ks-row').filter({ hasText: title })
  await expect(relation).toContainText('引用 · 知识文档')
  await expect(relation).toContainText('适用改寄指引')
  await relation.getByTitle('编辑关系').click()
  await dialog.getByLabel('关系类型').selectOption('appliesTo')
  await dialog.getByLabel('说明').fill('耳机专属售后路径')
  await save()
  await expect(relation).toContainText('适用于 · 知识文档')
  const persisted: Ontology = await (await page.request.get(root + endpoint)).json()
  const from = persisted.nodes.find((n) => n.name === product)?.id
  const to = persisted.nodes.find((n) => n.type === 'document' && n.name === title)?.id
  expect(persisted.edges.filter((e) => e.source === 'manual')).toMatchObject([
    { type: 'appliesTo', from, to },
  ])
  await page.setViewportSize({ width: 320, height: 568 })
  await page.reload()
  await locate(product)
  await expect(relation).toContainText('耳机专属售后路径')
  await expect(graph).toBeVisible()
  expect(await stars.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await relation.locator('.ks-item').click()
  await expect(heading).toHaveText(title)
  await read()
  await side.getByTitle('删除关系').click()
  await expect(dialog).toContainText(product + ' → ' + title)
  await save('确认删除')
  await expect(side.getByTitle('删除关系')).toHaveCount(0)
  await locate(product)
  await expect(side).toContainText('尚未关联其他实体')
  await side.getByTitle('删除实体').click()
  await save('确认删除')
  await page.reload()
  await search.fill(product)
  await expect(side).toContainText('搜索结果 · 0')
  await locate(title)
  await read()
  expect(await (await request.get(endpoint)).json()).toEqual(original)
})
