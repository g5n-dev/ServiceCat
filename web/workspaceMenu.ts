import { names, scenes, sceneTab } from './phraseScenes.ts'
import type { Page, State } from '../shared.ts'

// Reviews and prompt editing share the historical /quality route. Keep the
// sidebar identity separate so saved links and visit-local drafts stay valid.
export type MenuPage = Page | 'reviews'
export type Target = { page: MenuPage; sub?: string; id?: string; view?: string }
export type MenuLink = Target & { label: string; literal?: boolean; dialog?: boolean; keywords?: string }
export type Section = { page: MenuPage; links: MenuLink[]; keywords?: string }
export type MenuGroup = { label: string; items: Section[] }
type Access = { admin: boolean; platform: boolean }
type Data = Pick<State, 'cards' | 'rules' | 'flows' | 'sessions' | 'evaluations'>

export function canVisit({ admin, platform }: Access, { page, sub }: Target) {
  if (page === 'tenants') return admin && platform
  if (
    page === 'billing' ||
    page === 'settings' ||
    (page === 'models' && sub === 'connect') ||
    (page === 'voice' && sub === 'devices') ||
    (page === 'capabilities' && sub === 'connections')
  )
    return admin
  return true
}

// A legal business prefix 'all' must not collide with the unfiltered tab.
// Tilde is outside the domain's type alphabet.
export function intentTab(group: string) {
  return group === 'all' ? '~all' : group || 'all'
}
export function intentGroup(tab?: string) {
  return tab === '~all' ? 'all' : tab && tab !== 'all' ? tab : ''
}
const intentLabels = new Map([
  ['order', '订单服务'],
  ['human', '人工服务'],
  ['knowledge', '知识咨询'],
  ['logistics', '物流服务'],
])
const tabs = (page: Page, entries: Record<string, string>): MenuLink[] =>
  Object.entries(entries).map(([sub, label]) => ({ page, sub, label }))

// A section owns its leaves, even when an existing deep link uses another
// route. Labels for user-defined items are data, never translation keys.
export function workspaceMenu(data: Data, access: Access) {
  function section(page: MenuPage, links: MenuLink[] = [], keywords?: string): Section {
    return { page, keywords, links: links.filter((link) => canVisit(access, link)) }
  }
  const topics = [...new Set(data.rules.map((rule) => rule.type.split('.')[0]))].filter(Boolean)
  const cards = data.cards ?? []
  const first = cards.find((card) => card.id === 'logistics.query')
  const groups: MenuGroup[] = [
    {
      label: '工作台',
      items: [
        section(
          'overview',
          access.admin
            ? [
                { page: 'overview', label: '服务概览' },
                { page: 'billing', label: '用量与成本' },
              ]
            : [],
        ),
        section('voice', [
          ...tabs('voice', { voice: '实时语音', phone: '电话仿真' }),
          { page: 'voice', sub: 'devices', label: '语音终端', keywords: 'SIM 终端 SIM devices Linux 网关' },
          { page: 'voice', sub: 'avatar', label: '虚拟形象体验' },
        ]),
        section(
          'executions',
          [
            { page: 'executions', sub: 'all', label: '全部操作', keywords: '全部任务 all tasks' },
            ...tabs('executions', { approval: '待审批', live: '进行中' }),
            { page: 'executions', sub: 'issues', label: '异常', keywords: '异常任务' },
            ...tabs('executions', { done: '已完成', cancelled: '已取消' }),
          ],
          '任务执行 执行任务 业务办理 tasks task execution',
        ),
      ],
    },
    {
      label: '数据管理',
      items: [
        section('sessions', [
          {
            page: 'sessions',
            sub: 'all',
            label: '全部会话',
            keywords: '实时对话 历史会话 会话记录 data management',
          },
          ...tabs('sessions', {
            active: 'AI 接待',
            human: '人工接待',
            ended: '已结束',
            compare: '会话对比',
          }),
        ]),
        section(
          'insights',
          tabs('insights', { all: '意图概览', frequency: '问题与调用排行', discovery: '高频意图' }),
        ),
      ],
    },
    {
      label: '运营配置',
      items: [
        section(
          'knowledge',
          tabs('knowledge', {
            tenant: '租户知识',
            platform: '平台知识',
            ontology: '知识星图',
            search: '检索测试',
          }),
        ),
        section(
          'quality',
          [
            { page: 'quality', sub: 'scripts', label: '系统提示词' },
            ...scenes.map((scene) => ({
              page: 'quality' as const,
              sub: sceneTab(scene),
              label: scene === 'waiting' ? '垫词 · 等待承接话术' : names[scene] + '话术',
              keywords:
                scene === 'waiting'
                  ? '垫词 等待承接话术 承接话术 filler hold message waiting reply'
                  : undefined,
            })),
          ],
          '对话调优 scripts prompts 提示词管理 dialogue tuning',
        ),
        section(
          'cards',
          (first ? [first, ...cards.filter((c) => c !== first)] : cards).map((c) => ({
            page: 'cards',
            id: c.id,
            label: c.draft.name,
            literal: true,
          })),
          '卡片模板 消息卡片 低代码 card templates low-code',
        ),
      ],
    },
    {
      label: '智能体与策略',
      items: [
        section('agents', [
          ...tabs('agents', { all: '全部智能体', enabled: '已启用', disabled: '已停用' }),
          {
            page: 'agents',
            sub: 'orchestration',
            label: '语音编排',
            keywords: '双路 多模型 反射层 规划层 接话 配置 voice orchestration',
          },
        ]),
        section(
          'planners',
          tabs('planners', { config: '配置编排', trial: '独立试跑', runs: '执行链路' }),
          '规划智能体 任务拆解 规划层 MCTS 树搜索 工具派发 重规划 planner planning agent',
        ),
        section('intents', [
          ...tabs('intents', { all: '全部意图' }),
          ...topics.map((sub) => ({
            page: 'intents' as const,
            sub: intentTab(sub),
            label: intentLabels.get(sub) ?? sub,
            literal: !intentLabels.has(sub),
          })),
        ]),
        section('policies', [
          { page: 'policies', label: '策略配置' },
          {
            page: 'voice',
            sub: 'interruptions',
            label: '打断策略',
            keywords: '打断控制 联合打断 声学打断 语义打断 acoustic semantic barge-in',
          },
          { page: 'policies', sub: 'avatar', label: '虚拟形象设置' },
          { page: 'quality', sub: 'policy', label: '策略对比评测' },
          { page: 'quality', sub: 'ab', label: 'A/B 实验', keywords: 'AB实验 AB 实验 策略实验 分组试验' },
          { page: 'policies', sub: 'release', label: '策略上线' },
          { page: 'deployment', label: '快照与回滚', keywords: '版本发布 快照备份 rollback snapshots' },
          {
            page: 'deployment',
            sub: 'history',
            label: '发布版本管理',
            keywords: '版本管理 上线记录 发布历史 工作区版本 releases versions',
          },
        ]),
      ],
    },
    {
      label: '开发与接入',
      items: [
        section(
          'flow',
          data.flows.map((f) => ({ page: 'flow', id: f.id, label: f.name, literal: true })),
          '开发流程 工作流 智能体开发 workflow',
        ),
        section(
          'models',
          tabs('models', {
            all: '全部模型',
            chat: '对话模型',
            audio: '语音配置',
            asr: '语音识别',
            tts: '语音合成',
            connect: '快速接入',
          }),
        ),
        section('capabilities', [
          ...tabs('capabilities', {
            all: '全部能力',
            builtin: '内置工具',
            http: 'HTTP 接口',
            sql: 'SQL 查询',
            mcp: 'MCP 工具',
            a2a: 'A2A 智能体',
          }),
          {
            page: 'knowledge',
            sub: 'integration',
            label: '企业知识接入',
            keywords: '企业接入 knowledge integration',
          },
          { page: 'capabilities', sub: 'connections', label: '管理连接器', dialog: true },
        ]),
      ],
    },
    {
      label: '评测与观测',
      items: [
        section('simulator', tabs('simulator', { phone: '电话仿真', avatar: '虚拟形象', voice: '语音仿真' })),
        section('evaluations', [
          ...tabs('evaluations', {
            all: '全部用例',
            fail: '未通过',
            pass: '已通过',
            idle: '未运行',
            evidence: '分层评测',
            race: '多模型竞跑',
            leaderboard: 'τ² 榜单矩阵',
          }),
          ...(data.evaluations.length
            ? [{ page: 'evaluations' as const, sub: 'sandbox', label: '沙盒评估', dialog: true }]
            : []),
        ]),
        section('reviews', [
          ...tabs('quality', {
            cases: 'Badcase 管理',
            automation: '质检自动化',
            challenges: '评测挑战',
            annotations: '标注统计',
          }),
          {
            page: 'quality',
            sub: 'training',
            label: '训练标注',
            keywords:
              'SFT DPO PPO RLHF GRPO Reward Model Pointwise Pairwise Listwise Multi-dimensional Trajectory 奖励模型 偏好对 多维评分 多轮轨迹 标注数据 JSONL',
          },
        ]),
        section('trace', [
          ...tabs('trace', { all: '全部链路', voice: '通话记录' }),
          {
            page: 'trace',
            view: 'path',
            label: '运行链路图',
            keywords: '语音编排 双路 话轮 可视化 执行路径 voice path',
          },
          {
            page: 'trace',
            sub: 'system',
            label: '系统 APM',
            keywords: '系统级监控 模型调用 model telemetry model calls OpenTelemetry',
          },
          ...(data.sessions.length ? [{ page: 'trace' as const, view: 'apm', label: 'APM 视图' }] : []),
          {
            page: 'quality',
            sub: 'metrics',
            label: '轮次观测',
            keywords: '指标观测 效果观测 metrics Tvoice 首帧 预取',
          },
        ]),
      ],
    },
    {
      label: '工作空间',
      items: [
        section('tenants'),
        section('settings', [
          { page: 'settings', label: '设置总览' },
          {
            page: 'settings',
            sub: 'accounts',
            label: '账户与角色',
            keywords: '用户管理 员工管理 账号管理 企业目录接入 SCIM LDAP user management staff accounts',
          },
          ...tabs('settings', { workspace: '工作空间配置', audit: '操作审计' }),
        ]),
      ],
    },
  ]
  for (const group of groups) group.items = group.items.filter((item) => canVisit(access, item))
  return groups
}

export function locateMenu(groups: MenuGroup[], route: Target) {
  // Match explicit destinations before falling back to the route's home.
  // Detail parameters belong to that tab, not to a new menu entry.
  let fallback: { group: MenuGroup; section: Section; link?: MenuLink } | undefined
  for (const group of groups)
    for (const section of group.items) {
      if (section.page === route.page) fallback = { group, section, link: section.links[0] }
      for (const link of section.links) {
        if (link.page !== route.page) continue
        if (route.page === 'deployment' && route.sub === 'snapshots' && !link.sub)
          return { group, section, link }
        if (
          link.view
            ? link.view === route.view
            : !route.view && (link.id ? link.id === route.id : (link.sub || '') === (route.sub || ''))
        )
          return { group, section, link }
      }
    }
  return fallback
}

export function destination(link: Target): string {
  if (link.page === 'reviews') return 'quality?tab=cases'
  const params = new URLSearchParams()
  if (link.sub) params.set('tab', link.sub)
  if (link.view) params.set('view', link.view)
  return (
    link.page +
    (link.id ? '/' + encodeURIComponent(link.id) : '') +
    (params.size ? '?' + params.toString() : '')
  )
}
