import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Page } from '../shared.ts'
import {
  canVisit,
  destination,
  intentGroup,
  intentTab,
  locateMenu,
  workspaceMenu,
  type Target,
} from '../web/workspaceMenu.ts'

const operator = { admin: false, platform: false }
const tenantAdmin = { admin: true, platform: false }
const platformAdmin = { admin: true, platform: true }
const escaped = '售后/卡片 1?tab=history&view=apm#%2F+'
const data: Parameters<typeof workspaceMenu>[0] = {
  rules: ['all.one', 'order.query', 'all.two', 'constructor.add', 'audio.test', 'history.list'].map(
    (type) => ({
      id: type,
      type,
      name: type,
      priority: 1,
      enabled: true,
      keywords: [],
      capabilityId: '',
      risk: 'low',
    }),
  ),
  flows: [escaped, 'history'].map((id) => ({ id, name: '同名', enabled: true, nodes: [], edges: [] })),
  cards: [escaped, 'logistics.query', 'history'].map((id) => ({
    id,
    draft: { name: '同名', theme: 'green', blocks: [], capabilityId: '' },
    updatedAt: 1,
    version: 1,
  })),
  evaluations: [{ id: 'e', text: '查询', expected: 'order.query', agentId: 'a' }],
  sessions: [
    {
      id: 's',
      name: '测试',
      channel: 'chat',
      agentId: 'a',
      status: 'active',
      messages: [],
      intents: [],
      createdAt: 1,
      updatedAt: 1,
    },
  ],
}

const menu = workspaceMenu(data, platformAdmin)
function links(page: Page) {
  const section = menu.flatMap((group) => group.items).find((item) => item.page === page)
  assert.ok(section, page)
  return section.links
}

test('不同角色下所有叶子可访问、地址唯一，序列化再定位指向原组、原栏目和原叶子', () => {
  for (const access of [operator, tenantAdmin, platformAdmin]) {
    const groups = workspaceMenu(data, access)
    const seen = new Set<string>()
    for (const group of groups) {
      for (const section of group.items) {
        assert.equal(locateMenu(groups, section)?.section, section)
        for (const link of section.links.length ? section.links : [section]) {
          const path = destination(link)
          assert.ok(!seen.has(path), path)
          seen.add(path)
          const url = new URL(path, 'https://workspace.invalid/')
          const parts = url.pathname.slice(1).split('/')
          assert.ok(parts.length <= 2, path)
          assert.equal(url.hash, '')
          const target: Target = {
            page: parts[0] as Page,
            id: parts[1] ? decodeURIComponent(parts[1]) : undefined,
            sub: url.searchParams.get('tab') || '',
            view: url.searchParams.get('view') || undefined,
          }
          assert.ok(canVisit(access, target), path)
          const found = locateMenu(groups, target)
          assert.equal(found?.group, group, path)
          assert.equal(found?.section, section, path)
          assert.equal(found?.link, 'links' in link ? undefined : link, path)
        }
      }
    }
  }
})

test('平台标识不能代替管理员权限，管理入口与手输地址使用同一权限边界', () => {
  const adminOnly: Target[] = [
    { page: 'billing' },
    { page: 'settings' },
    ...['accounts', 'workspace', 'audit'].map((sub) => ({ page: 'settings' as const, sub })),
    { page: 'models', sub: 'connect' },
    { page: 'voice', sub: 'devices' },
    { page: 'capabilities', sub: 'connections' },
  ]
  for (const access of [operator, { admin: false, platform: true }, tenantAdmin, platformAdmin]) {
    const sections = workspaceMenu(data, access).flatMap((group) => group.items)
    const routes = sections.flatMap((item) => item.links.map(destination))
    for (const target of adminOnly) {
      assert.equal(canVisit(access, target), access.admin)
      assert.equal(routes.includes(destination(target)), access.admin, destination(target))
    }
    assert.equal(
      sections.some((item) => item.page === 'settings'),
      access.admin,
    )
    assert.equal(
      sections.some((item) => item.page === 'tenants'),
      access.admin && access.platform,
    )
    assert.equal(canVisit(access, { page: 'tenants' }), access.admin && access.platform)
    for (const path of ['models?tab=audio', 'capabilities?tab=mcp', 'deployment', 'quality?tab=policy'])
      assert.ok(routes.includes(path), path)
  }
})

test('意图前缀去重，all 业务分组区别于不限分组，原型属性与跨页同名标签可独立定位', () => {
  const intents = links('intents')
  assert.equal(intentGroup(), '')
  assert.equal(intentTab(''), 'all')
  assert.deepEqual(
    intents.map((link) => intentGroup(link.sub)),
    ['', 'all', 'order', 'constructor', 'audio', 'history'],
  )
  for (const name of ['all', 'constructor', 'audio', 'history']) {
    const sub = intentTab(name)
    const found = locateMenu(menu, { page: 'intents', sub })
    assert.equal(found?.link?.label, name)
    assert.equal(found?.link?.literal, true)
    assert.equal(intentGroup(sub), name)
  }
  assert.equal(locateMenu(menu, { page: 'intents', sub: 'order' })?.link?.label, '订单服务')
  assert.equal(locateMenu(menu, { page: 'models', sub: 'audio' })?.link?.page, 'models')
})

test('同名卡片与流程按各自 ID 定位，保留路径分隔符和已编码片段，默认卡片与设计器一致', () => {
  for (const page of ['cards', 'flow'] as const) {
    assert.equal(destination({ page, id: escaped }), page + '/' + encodeURIComponent(escaped))
    for (const id of [escaped, 'history']) {
      const link = locateMenu(menu, { page, id })?.link
      assert.equal(link?.id, id)
      assert.equal(link?.literal, true)
    }
  }
  assert.equal(locateMenu(menu, { page: 'cards' })?.link?.id, 'logistics.query')
  assert.equal(locateMenu(menu, { page: 'flow' })?.link?.id, escaped)
})

test('历史详情仍定位所属菜单，APM 不预绑会话，打开后带会话和通话标签仍选中 APM', () => {
  const routes: [Target, Page, string][] = [
    [{ page: 'quality', id: 'report', sub: 'policy' }, 'policies', 'quality?tab=policy'],
    [{ page: 'quality', id: 'message', sub: 'metrics' }, 'trace', 'quality?tab=metrics'],
    [{ page: 'executions', id: 'job', sub: 'cancelled' }, 'executions', 'executions?tab=cancelled'],
    [{ page: 'deployment' }, 'policies', 'deployment'],
    [{ page: 'billing' }, 'overview', 'billing'],
    [{ page: 'trace', id: 's', view: 'apm', sub: 'voice' }, 'trace', 'trace?view=apm'],
  ]
  for (const [target, parent, path] of routes) {
    const current = locateMenu(menu, target)
    assert.equal(current?.section.page, parent, path)
    assert.ok(current?.link, path)
    assert.equal(destination(current.link), path)
  }
  const empty = workspaceMenu({ ...data, sessions: [], evaluations: [] }, platformAdmin)
  const paths = empty.flatMap((group) => group.items.flatMap((section) => section.links.map(destination)))
  assert.ok(!paths.includes('trace?view=apm'))
  assert.ok(!paths.includes('evaluations?tab=sandbox'))
  assert.equal(locateMenu(menu, { page: 'evaluations', sub: 'sandbox' })?.link?.dialog, true)
  assert.equal(locateMenu(menu, { page: 'capabilities', sub: 'connections' })?.link?.dialog, true)
})

test('运营内容、策略、开发和质检在各角色下有独立归属，老链接仍定位到正确栏目', () => {
  for (const access of [operator, tenantAdmin, platformAdmin]) {
    const groups = workspaceMenu(data, access)
    for (const [name, pages] of [
      ['运营配置', ['knowledge', 'quality', 'cards']],
      ['智能体与策略', ['agents', 'planners', 'intents', 'policies']],
      ['开发与接入', ['flow', 'models', 'capabilities']],
      ['评测与观测', ['simulator', 'evaluations', 'reviews', 'trace']],
    ] as const) {
      assert.deepEqual(
        groups.find((g) => g.label === name)?.items.map((item) => item.page),
        pages,
      )
    }
    const cases: [Target, string, string][] = [
      [{ page: 'quality', id: 'mia', sub: 'scripts' }, '运营配置', 'quality'],
      [{ page: 'cards', id: escaped }, '运营配置', 'cards'],
      [{ page: 'knowledge', sub: 'integration' }, '开发与接入', 'capabilities'],
      [{ page: 'quality', sub: 'metrics' }, '评测与观测', 'trace'],
      [{ page: 'quality', sub: 'policy' }, '智能体与策略', 'policies'],
      [{ page: 'voice', sub: 'interruptions' }, '智能体与策略', 'policies'],
    ]
    for (const sub of ['cases', 'automation', 'challenges', 'annotations', 'training'])
      cases.push([{ page: 'quality', sub, id: 'historical' }, '评测与观测', 'reviews'])
    for (const sub of ['config', 'trial', 'runs']) {
      const route = { page: 'planners', sub, id: 'saved-planner' } as const
      assert.equal(locateMenu(groups, route)?.link?.sub, sub)
      cases.push([route, '智能体与策略', 'planners'])
    }
    for (const [route, group, page] of cases) {
      const found = locateMenu(groups, route)
      assert.equal(found?.group.label, group, destination(route))
      assert.equal(found?.section.page, page, destination(route))
    }
    assert.equal(destination({ page: 'reviews' }), 'quality?tab=cases')
  }
})
