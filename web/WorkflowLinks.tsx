import { Activity, ClipboardCheck, Library, TestTubes } from 'lucide-react'
import { ButtonGroup } from './ButtonGroup'
import { usePreferences } from './Preferences'
import { useT } from './i18n'
import type { MenuLink, MenuGroup, Target } from './workspaceMenu'

const routes = [
  {
    page: 'quality',
    sub: 'training',
    label: '训练标注',
    short: '标注',
    alias: 'annotate',
    en: 'Label',
    icon: ClipboardCheck,
  },
  {
    page: 'evaluations',
    sub: '',
    label: '测试评估',
    short: '评测',
    alias: 'evaluate',
    en: 'Eval',
    icon: TestTubes,
  },
  {
    page: 'knowledge',
    sub: 'ontology',
    label: '知识星图',
    short: '星图',
    alias: 'ontology',
    en: 'Graph',
    icon: Library,
  },
  {
    page: 'quality',
    sub: 'metrics',
    label: '轮次观测',
    short: '轮次',
    alias: 'turns',
    en: 'Turns',
    icon: Activity,
  },
] as const

type Jump = (typeof routes)[number]

// Derive shortcuts from the authorized menu. Never add a second route registry
// that can bypass a hidden section or link.
export function workflowLinks(groups: MenuGroup[]) {
  return routes.filter(({ page, sub }) =>
    groups.some((g) =>
      g.items.some((section) =>
        sub ? section.links.some((link) => link.page === page && link.sub === sub) : section.page === page,
      ),
    ),
  )
}

export type Shortcuts = { links: Jump[]; navigate: (link: MenuLink) => void }
export function WorkflowLinks({ links, navigate, current }: Shortcuts & { current?: Target }) {
  const tr = useT()
  const { language } = usePreferences()
  return (
    <ButtonGroup className="workflow-jumps" aria-label={tr('快捷访问')}>
      {links.map((link) => {
        const { icon: Icon, label, short, alias } = link
        const active =
          current?.page === link.page &&
          (link.sub ? current.sub === link.sub : !current.sub || current.sub === 'all')
        return (
          <button
            key={alias}
            type="button"
            title={tr(label)}
            aria-label={tr('快速前往') + tr(label)}
            aria-current={active ? 'page' : undefined}
            onClick={() => navigate(link)}
          >
            <Icon size={15} aria-hidden="true" />
            {current ? (language === 'en' ? link.en : short) : tr(label)}
          </button>
        )
      })}
    </ButtonGroup>
  )
}

export const scopes = [
  ['all', '全部', '搜索页面、客户、消息或智能体'],
  ['pages', '页面', '搜索页面或菜单'],
  ['conversations', '会话', '搜索客户、消息或附件'],
  ['tasks', '业务操作', '搜索任务、订单号、能力或客户'],
  ['agents', '智能体', '搜索智能体'],
] as const
export type Scope = (typeof scopes)[number][0]
