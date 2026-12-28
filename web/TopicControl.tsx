import { ButtonGroup } from './ButtonGroup'
import { useMemo, useState } from 'react'
import { CornerDownRight, Target, X } from 'lucide-react'
import type { Intent, IntentRule } from '../shared'
import {
  defaultTopic,
  topicPresets,
  topicReply,
  topicVariantError,
  topicVariantKey,
  topicVariantLimit,
  topicVariants,
  type TopicConfig,
  type TopicNext,
  type TopicAction,
} from '../topic'
import { TopicReplies, replyPatch } from './TopicReplies'
import { SearchField, Toggle } from './StudioControls'
import { useT } from './i18n'
import './topic.css'

function hierarchy(rules: IntentRule[]) {
  const byId = new Map(rules.map((r) => [r.id, r]))
  const parents = new Map<string, string[]>()
  const counts = new Map<string, number>()
  for (const rule of rules) {
    const path: string[] = []
    let parent = rule.parentId
    while (parent && !path.includes(parent)) {
      if (rule.enabled) counts.set(parent, (counts.get(parent) || 0) + 1)
      path.unshift(parent)
      parent = byId.get(parent)?.parentId
    }
    parents.set(rule.id, path)
  }
  return { byId, parents, counts }
}

export function topicError(topic: TopicConfig | undefined, rules: IntentRule[]) {
  if (!topic?.enabled) return ''
  if (!topic.roots.length) return '请至少选择一个主题意图'
  const { byId, parents } = hierarchy(rules)
  const selected = new Set(topic.roots)
  if (selected.size !== topic.roots.length) return '主题意图不能重复'
  if (selected.size > 100) return '最多选择 100 个主题意图'
  for (const id of selected) {
    if (!byId.get(id)?.enabled) return '请移除已停用或已删除的主题意图'
    if (parents.get(id)?.some((p) => selected.has(p))) return '主题意图不能同时选择父级和子级'
  }
  const n = topic.redirectAfter
  if (!Number.isInteger(n) || n < 1 || n > 10) return '引导轮次须为 1 至 10 的整数'
  return topicVariantError(topic)
}

// An empty field in a disabled draft must never prevent turning the limit off.
export function savedTopic(topic: TopicConfig | undefined): TopicConfig | undefined {
  if (!topic || topic.enabled) return topic
  const clean = (kind: TopicAction) => {
    const seen = new Set<string>()
    const valid = topicVariants(topic, kind)
      .map((line) => line.trim())
      .filter((line) => {
        const key = topicVariantKey(line)
        if (!line || line.length > 500 || seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, topicVariantLimit)
    return replyPatch(topic, kind, valid.length ? valid : [defaultTopic[kind]])
  }
  return {
    ...topic,
    redirectAfter:
      Number.isInteger(topic.redirectAfter) && topic.redirectAfter >= 1 && topic.redirectAfter <= 10
        ? topic.redirectAfter
        : defaultTopic.redirectAfter,
    ...clean('boundary'),
    ...clean('redirect'),
  }
}

export function TopicControl({
  topic = defaultTopic,
  rules,
  lockEnabled,
  update,
}: {
  topic?: TopicConfig
  rules: IntentRule[]
  lockEnabled?: boolean
  update: (next: TopicConfig) => void
}) {
  const tr = useT()
  const [query, search] = useState('')
  const [next, setNext] = useState<TopicNext>('general')
  const [example, choose] = useState('')
  const [cursor, move] = useState({ boundary: 0, redirect: 0 })
  const variants = { boundary: topicVariants(topic, 'boundary'), redirect: topicVariants(topic, 'redirect') }
  const current = (kind: TopicAction) => Math.min(cursor[kind], variants[kind].length - 1)
  const line = (kind: TopicAction) => variants[kind][current(kind)]
  const { byId, parents, counts } = useMemo(() => hierarchy(rules), [rules])
  const { roots, redirectAfter } = topic
  const selected = new Set(roots)
  const ancestors = new Set(roots.flatMap((id) => parents.get(id) || []))
  const q = query.trim().toLowerCase()
  const matches = rules.filter((r) => [r.name, r.type, ...r.keywords].join(' ').toLowerCase().includes(q))
  const change = (values: Partial<TopicConfig>) => update({ ...topic, ...values })
  const remove = (id: string) => change({ roots: roots.filter((root) => root !== id) })
  const name = (id: string) => byId.get(id)?.name || id
  const active = selected.has(example) ? example : roots[0]
  const preview = (kind: TopicAction) => (
    <div key={kind + current(kind)}>
      <strong>
        {tr(kind === 'boundary' ? '边界话术' : '引导话术')} · {current(kind) + 1}/{variants[kind].length}
      </strong>
      <p>{topicReply(line(kind), name(active), next) || tr('话术不能为空')}</p>
    </div>
  )
  return (
    <div className="topic-control">
      <div className="topic-help">
        <Toggle checked={topic.enabled} disabled={lockEnabled} onChange={(enabled) => change({ enabled })}>
          {tr('启用主题约束')}
        </Toggle>
        <p className="st-muted">
          {tr(
            '首次命中时，按意图优先级锁定一个主题。混合诉求只办理主题内的部分，无关内容不调用工具、模型或知识库。',
          )}
        </p>
        <p className="st-muted">{tr('客户可说“换个话题”或“停止”解除锁定，也可要求转人工。')}</p>
      </div>
      {topic.enabled && (
        <>
          <div
            className="topic-group"
            onKeyDown={(event) => {
              if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault()
            }}
          >
            <div className="topic-line">
              <b>
                {tr('允许的主题')} · {roots.length}/100
              </b>
              <SearchField value={query} onChange={search} placeholder={tr('搜索意图或关键词')} />
            </div>
            <p className="st-muted">{tr('每个主题包含所选意图和它的全部子意图。勾选顺序不影响优先级。')}</p>
            {!!roots.length && (
              <ButtonGroup className="topic-chips">
                {roots.map((id) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => remove(id)}
                    aria-label={tr('移除主题') + ' ' + name(id)}
                  >
                    {name(id)}
                    <X size={13} />
                  </button>
                ))}
              </ButtonGroup>
            )}
            <ButtonGroup className="topic-choices" aria-label={tr('允许的主题')}>
              {matches.map((rule) => {
                const path = parents.get(rule.id) || []
                const inherited = path.find((parent) => selected.has(parent))
                const checked = selected.has(rule.id)
                const reason = !rule.enabled
                  ? tr('已停用')
                  : inherited
                    ? tr('已包含在') + ' ' + name(inherited)
                    : ancestors.has(rule.id)
                      ? tr('子意图已选')
                      : !checked && roots.length >= 100
                        ? tr('已达上限')
                        : ''
                const count = counts.get(rule.id) || 0
                return (
                  <label key={rule.id} data-selected={checked}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!checked && !!reason}
                      aria-label={rule.name}
                      onChange={() => (checked ? remove(rule.id) : change({ roots: [...roots, rule.id] }))}
                    />
                    <span>
                      {path.length > 0 && <CornerDownRight size={13} />}
                      {rule.name}
                      <code>{rule.type}</code>
                    </span>
                    {reason ? (
                      <small>{reason}</small>
                    ) : (
                      count > 0 && (
                        <small>
                          {tr('包含子意图')} · {count}
                        </small>
                      )
                    )}
                  </label>
                )
              })}
              {!matches.length && <p className="st-muted">{tr('没有符合条件的意图')}</p>}
            </ButtonGroup>
          </div>
          <div className="topic-group">
            <div className="topic-line">
              <b>{tr('偏离主题时')}</b>
              <label className="topic-count">
                {tr('从第')}{' '}
                <input
                  type="number"
                  required
                  aria-label={tr('引导轮次')}
                  min={1}
                  max={10}
                  step={1}
                  value={redirectAfter || ''}
                  onChange={(e) => change({ redirectAfter: Number(e.target.value) })}
                />
                {tr('轮起引导')}
              </label>
            </div>
            <p className="st-muted">{tr('连续偏离达到指定轮次前，发送边界话术。回到主题后重新计数。')}</p>
          </div>
          <div className="topic-group">
            <ButtonGroup className="topic-chips" aria-label={tr('引导模板')}>
              {topicPresets.map(({ label, boundary, redirect }) => (
                <button
                  type="button"
                  key={label}
                  aria-pressed={line('boundary') === boundary && line('redirect') === redirect}
                  onClick={() =>
                    change({
                      ...replyPatch(topic, 'boundary', variants.boundary.with(current('boundary'), boundary)),
                      ...replyPatch(topic, 'redirect', variants.redirect.with(current('redirect'), redirect)),
                    })
                  }
                >
                  {tr(label)}
                </button>
              ))}
            </ButtonGroup>
            <p className="st-muted">{tr('选择模板会替换两组当前选中的话术。每组按触发顺序轮换。')}</p>
          </div>
          {(['boundary', 'redirect'] as const).map((kind) => (
            <TopicReplies
              key={kind}
              kind={kind}
              lines={variants[kind]}
              index={current(kind)}
              select={(index) => move((old) => ({ ...old, [kind]: index }))}
              change={(lines) => change(replyPatch(topic, kind, lines))}
            />
          ))}
          {active && (
            <div className="topic-preview">
              <div className="topic-line">
                <b>{tr('话术预览')}</b>
                <select aria-label={tr('预览主题')} value={active} onChange={(e) => choose(e.target.value)}>
                  {roots.map((id) => (
                    <option value={id} key={id}>
                      {name(id)}
                    </option>
                  ))}
                </select>
              </div>
              <label className="topic-line">
                <span>{tr('模拟待补信息')}</span>
                <select value={next} onChange={(e) => setNext(e.target.value as TopicNext)}>
                  <option value="general">{tr('暂无待补信息')}</option>
                  <option value="orderId">{tr('待补订单号')}</option>
                  <option value="address">{tr('待补收货地址')}</option>
                  <option value="choice">{tr('待选择业务')}</option>
                </select>
              </label>
              <p className="st-muted">{tr('{next} 会追问待补信息，不会复述订单号或地址。')}</p>
              {redirectAfter === 1 && <small>{tr('第 1 轮起直接引导，边界话术不会发送。')}</small>}
              {preview('boundary')}
              {preview('redirect')}
            </div>
          )}
        </>
      )}
    </div>
  )
}

const actions = {
  allow: '按主题办理',
  filter: '仅办理主题内诉求',
  boundary: '已提示主题边界',
  redirect: '已引导回到主题',
}
export function TopicDiagnosis({
  intent,
  rules,
  live,
}: {
  intent: Intent
  rules: IntentRule[]
  live?: boolean
}) {
  const tr = useT()
  const topic = intent.topic
  if (!topic) return null
  if (live && intent.topicClosed)
    return (
      <div className="topic-diagnosis" data-action="closed">
        <strong>
          <Target size={14} />
          {tr('已解除主题约束')}
        </strong>
        {tr('下一次命中时重新选择主题。')}
      </div>
    )
  const title = topic.name || rules.find((r) => r.id === topic.rootId)?.name || tr('尚未锁定主题')
  const excluded = topic.excluded.map(
    (type) => rules.find((r) => r.type === type)?.name || (type === 'unknown' ? tr('未识别') : type),
  )
  return (
    <div className="topic-diagnosis" data-action={topic.action}>
      <strong>
        <Target size={14} />
        {tr('会话主题')} · {title}
      </strong>
      <div>
        {tr(actions[topic.action])}
        {topic.drift > 0 && <> · {tr('连续偏离 {count} 轮').replace('{count}', String(topic.drift))}</>}
      </div>
      {topic.variant && (
        <div>
          {tr(topic.action === 'boundary' ? '边界话术' : '引导话术')} · {topic.variant.index}/
          {topic.variant.total}
        </div>
      )}
      {topic.next && topic.next !== 'general' && (
        <div>{tr({ orderId: '待补订单号', address: '待补收货地址', choice: '待选择业务' }[topic.next])}</div>
      )}
      {!!excluded.length && (
        <div className="muted">
          {tr('未办理的意图')} · {excluded.join(' / ')}
        </div>
      )}
    </div>
  )
}
