import { intentGroup, intentTab } from './workspaceMenu'
import { useT } from './i18n'
import { navigateHash, seedVisitState, updateVisitState, useVisitState, visit } from './navigation'
import type { DiscoveryChoices, DiscoveryDraft } from './IntentDiscovery'
import { DiscoveryLibrary } from './DiscoveryLibrary'
import { useState } from 'react'
import {
  BookOpen,
  Check,
  ChevronRight,
  CornerDownRight,
  Fingerprint,
  History,
  ListFilter,
  ListOrdered,
  Network,
  Plus,
} from 'lucide-react'
import type { IntentRule } from '../shared.ts'
import { api, Modal, toast } from './ui'
import { matchesTerm } from '../intentTerms'
import {
  Remove,
  Preview,
  Risk,
  SearchField,
  Toggle,
  riskLabels,
  uid,
  useMutation,
  type StudioProps,
  dismissStudioDetail,
} from './StudioControls'
import { question } from './adminData'
import { IntentPriority, ParentHelp, ParentSelect } from './IntentPriority'
import './studio.css'

function newRule(): IntentRule {
  return {
    id: uid('rule'),
    type: '',
    name: '',
    keywords: [],
    enabled: true,
    priority: 50,
    risk: 'low',
    capabilityId: '',
  }
}

// Runtime keyword matching ignores case. Keep the existing spelling and order.
function mergeExpressions(values: string[]) {
  const unique = new Map<string, string>()
  for (const item of values) {
    const word = item.trim()
    const key = word.toLowerCase()
    if (word && !unique.has(key)) unique.set(key, word)
  }
  return [...unique.values()]
}

export default function Intents(props: StudioProps) {
  const { state, go, id, sub, onSub } = props
  const tr = useT()
  const [fromConnector] = useVisitState('connector.capability', '')
  const cap = state.capabilities.find((c) => c.id === fromConnector)
  const [discovery] = useVisitState<DiscoveryDraft | undefined>('discovery.draft', undefined)
  const [library, openLibrary] = useVisitState('discovery.library.ruleId', '')
  const assets = state.intentDiscovery?.assets ?? []
  const linked = new Set(assets.map((a) => a.rule.id))
  function returnToDiscovery() {
    seedVisitState('discovery.draft', undefined)
    if (visit()?.previous === '#insights?tab=discovery') history.back()
    else navigateHash('insights?tab=discovery', true)
  }

  const [priorityFromDiscovery] = useVisitState<{ agentId: string; text: string } | undefined>(
    'discovery.priority',
    undefined,
  )
  const [managing, manage] = useState(!!priorityFromDiscovery)
  const source =
    !discovery && id?.startsWith('new.')
      ? state.sessions.find((s) => s.intents.some((i) => i.id === id.slice(4)))
      : undefined
  const example =
    source &&
    question(
      source,
      source.intents.find((i) => i.id === id!.slice(4))!,
    )
  const [edit, setEdit] = useState<IntentRule | undefined>(() => {
    if (discovery) {
      if (id === 'new.discovery') return { ...newRule(), name: discovery.title.trim(), enabled: false }
      // An ID that disappeared must never redirect the merge to a different rule's type.
      return state.rules.find((r) => r.id === id)
    }
    if (cap && !id) return { ...newRule(), capabilityId: cap.id, risk: cap.risk }
    if (source) return newRule()
    return state.rules.find((r) => r.id === id || r.type === id)
  })
  const [q, setQ] = useVisitState('studio.query', '')
  const [group, setGroup] = useState(intentGroup(sub))
  const groups = [...new Set(state.rules.map((r) => r.type.split('.')[0]))]
  const rules = state.rules
    .filter(
      (r) =>
        (!group || r.type.split('.')[0] === group) &&
        [r.name, r.type, ...r.keywords].join(' ').toLowerCase().includes(q.trim().toLowerCase()),
    )
    .sort((a, b) => b.priority - a.priority)
  return (
    <div className="page st">
      <header className="page-head">
        <div>
          <h1>{tr('意图工作室')}</h1>
          <p>{tr('按优先级匹配用户表达，将需求路由到已授权的能力。')}</p>
        </div>
        <div className="st-actions ip-actions">
          <button className="btn" onClick={() => manage(true)} disabled={!state.rules.length}>
            <ListOrdered size={16} />
            {tr('优先级管理')}
          </button>
          <button className="btn primary" onClick={() => setEdit(newRule())}>
            <Plus size={16} />
            {tr('新建意图')}
          </button>
        </div>
      </header>
      <div className="st-split">
        <div className="panel st-list">
          <div className="st-toolbar">
            <SearchField placeholder={tr('搜索意图或关键词')} value={q} onChange={setQ} />
            <label className="st-filter">
              <ListFilter size={15} />
              <select
                aria-label={tr('意图分组')}
                value={group}
                onChange={(e) => {
                  setGroup(e.target.value)
                  onSub?.(intentTab(e.target.value))
                }}
              >
                <option value="">{tr('全部分组')}</option>
                {groups.map((g) => (
                  <option value={g} key={g}>
                    {g}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {rules.map((rule) => {
            const cap = state.capabilities.find((c) => c.id === rule.capabilityId)
            const parent = state.rules.find((r) => r.id === rule.parentId)
            return (
              <div key={rule.id} className="dl-row">
                <button className="st-rule" onClick={() => setEdit(rule)}>
                  <span className="st-order" title={tr('优先级')}>
                    {rule.priority}
                  </span>
                  <span className="st-rule-main">
                    <span className="st-actions">
                      <b>{rule.name}</b>
                      {!rule.enabled && <span className="tag">{tr('已停用')}</span>}
                      <Risk value={rule.risk} />
                    </span>
                    <code>{rule.type}</code>
                    <span className="ip-mobile-rank">
                      {tr('优先级')} {rule.priority}
                    </span>
                    {parent && (
                      <span className="ip-parent" title={parent.type}>
                        <CornerDownRight size={13} />
                        {tr('父意图')} · {parent.name}
                      </span>
                    )}
                    <span className="st-kws">
                      {rule.keywords.slice(0, 4).map((k) => (
                        <span className="tag" key={k}>
                          {k}
                        </span>
                      ))}
                      {rule.keywords.length > 4 && <span>+{rule.keywords.length - 4}</span>}
                    </span>
                  </span>
                  <span className="st-rule-map">
                    <Network size={15} />
                    {cap?.name || tr('未映射')}
                    {cap && !cap.enabled && tr('（已停用）')}
                  </span>
                  <ChevronRight size={16} />
                </button>
                {linked.has(rule.id) && (
                  <button
                    className="dl-link"
                    onClick={() => {
                      seedVisitState('discovery.library.' + rule.id + '.rule', rule.id)
                      openLibrary(rule.id)
                    }}
                  >
                    <BookOpen size={14} />
                    {tr('关联案例')}
                  </button>
                )}
              </div>
            )
          })}
          {!rules.length && <div className="st-empty">{tr('没有符合条件的意图')}</div>}
        </div>
        <div className="st-aside panel">
          <Preview state={state} />
        </div>
      </div>
      {library && (
        <DiscoveryLibrary
          state={state}
          go={go}
          initialRule={library}
          assets={assets}
          onClose={() => openLibrary('')}
        />
      )}
      {managing && (
        <IntentPriority
          state={state}
          initial={priorityFromDiscovery}
          onClose={() => {
            if (priorityFromDiscovery && visit()?.previous === '#insights?tab=discovery')
              return history.back()
            manage(false)
          }}
        />
      )}
      {discovery && !edit && (
        <Modal title={tr('来自意图发现')} onClose={returnToDiscovery}>
          <div className="st-stack">
            <p>{tr('目标意图已变更或移除，请返回意图发现重新选择。')}</p>
            <button className="btn" onClick={returnToDiscovery}>
              {tr('返回意图发现')}
            </button>
          </div>
        </Modal>
      )}
      {edit && (
        <RuleEditor
          rule={edit}
          go={go}
          state={state}
          example={example}
          discovery={discovery}
          onClose={() => {
            if (discovery) return returnToDiscovery()
            setEdit(undefined)
            if (cap && visit()?.previous?.startsWith('#capabilities')) return history.back()
            dismissStudioDetail(props)
          }}
        />
      )}
    </div>
  )
}

// Compare only the proposed or edited phrases, not unrelated pairs in an existing rule.
function DiscoveryOverlaps({
  rule,
  rules,
  keywords,
  proposed,
}: {
  rule: IntentRule
  rules: IntentRule[]
  keywords: string[]
  proposed: string[]
}) {
  const tr = useT()
  const normalize = (word: string) => word.trim().toLowerCase()
  const prior = new Set(rule.keywords.map(normalize))
  const suggestions = new Set(proposed.map(normalize))
  const phrases = keywords
    .filter((word) => !prior.has(normalize(word)) || suggestions.has(normalize(word)))
    .map((phrase) => ({ phrase, lower: normalize(phrase) }))
  if (!phrases.length) return null

  // Check the retained terms first. Show one concrete example per rule.
  const retained = keywords.filter((word) => prior.has(normalize(word)))
  const examples: { name: string; word: string; phrase: string; self: boolean }[] = []
  for (const candidate of [rule, ...rules.filter((r) => r.enabled && r.id !== rule.id)]) {
    const self = candidate.id === rule.id
    for (const word of self ? retained : candidate.keywords) {
      const term = normalize(word)
      if ([...term].length < 2) continue
      const match = phrases.find(({ lower }) => lower.length > term.length && matchesTerm(lower, term))
      if (!match) continue
      examples.push({ name: candidate.name, word, phrase: match.phrase, self })
      break
    }
    if (examples.length === 4) break
  }
  if (!examples.length) return null
  return (
    <section className="st-note st-overlap" role="status">
      <h4>{tr('请核对宽泛关键词')}</h4>
      {examples.slice(0, 3).map(({ self, ...values }, index) => (
        <p key={index}>
          {tr(
            self
              ? '本意图的「{word}」已覆盖「{phrase}」。补充表达不会缩小匹配范围。'
              : '已启用意图「{name}」的「{word}」也能匹配「{phrase}」。',
          ).replace(/\{(name|word|phrase)\}/g, (_, key: keyof typeof values) => values[key])}
        </p>
      ))}
      {examples.length > 3 && <p>{tr('仅列出前 3 个重叠意图。')}</p>}
      {examples.some((e) => !e.self) && <p>{tr('启用前请核对各意图的关键词和优先级。')}</p>}
    </section>
  )
}

function RuleEditor({
  rule,
  go,
  state,
  onClose,
  example,
  discovery,
}: Pick<StudioProps, 'state' | 'go'> & {
  rule: IntentRule
  onClose: () => void
  example?: string
  discovery?: DiscoveryDraft
}) {
  const tr = useT()

  const [draft, set] = useState(rule)
  const initial = discovery ? mergeExpressions([...rule.keywords, ...discovery.keywords]) : rule.keywords
  const [words, setWords] = useState(() => initial.join('，'))
  const { busy, alert, run, isCurrent } = useMutation()
  const live = state.rules.find((r) => r.id === rule.id)
  const [exists] = useState(!!live)
  const removed = !discovery && exists && !live
  const updating = discovery ? !!rule.type : exists
  const stale = !!discovery && updating && JSON.stringify(live) !== JSON.stringify(rule)
  const outdated =
    !!discovery && (!discovery.source || (state.intentDiscovery?.revision ?? 0) > discovery.source.revision)
  const entered = words
    .split(/[,，、;；\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
  const keywords = discovery
    ? words === initial.join('，')
      ? initial
      : mergeExpressions(entered)
    : [...new Set(entered)]
  const tooMany = keywords.length > 100 || keywords.some((k) => k.length > 100)
  // A group with no suggested action must not count the target rule's existing words as an addition.
  const needsExpression =
    discovery?.keywords.length === 0 && mergeExpressions([...initial, ...keywords]).length === initial.length
  const conflicts = state.rules.filter(
    (r) => r.enabled && r.id !== draft.id && r.keywords.some((k) => keywords.includes(k)),
  )
  const update = (v: Partial<IntentRule>) => set({ ...draft, ...v })
  return (
    <Modal title={updating ? tr('编辑意图') : tr('新建意图')} width={560} onClose={onClose}>
      <form
        className="st st-form"
        aria-busy={busy}
        inert={busy}
        onKeyDown={(e) => {
          if (
            discovery &&
            e.key === 'Enter' &&
            e.target instanceof HTMLInputElement &&
            !e.nativeEvent.isComposing
          )
            e.preventDefault()
        }}
        onSubmit={(e) => {
          e.preventDefault()
          if (removed || stale || outdated || tooMany || needsExpression) return
          run(async () => {
            if (!keywords.length) throw Error('请添加至少一个关键词')
            if (state.rules.some((r) => r.id !== draft.id && r.type === draft.type.trim()))
              throw Error('意图标识已存在')
            const saved = await api<{ id: string }>('/rules', {
              ...draft,
              type: draft.type.trim(),
              name: draft.name.trim(),
              keywords,
              ...(discovery && { discovery: discovery.source }),
            })
            if (!isCurrent()) return
            // Preselect only. The user must still explicitly confirm the review.
            if (!updating && discovery?.origin && saved?.id) {
              const { key, evidence, suggestion } = discovery.origin
              const groupId = discovery.source.id
              updateVisitState<DiscoveryChoices>(key, 'discovery.choices', (choices) => ({
                ...choices,
                [groupId]: { ruleId: saved.id, evidence, suggestion },
              }))
              updateVisitState(key, 'discovery.selection', () => groupId)
            }
            toast('已保存意图规则')
            onClose()
          })
        }}
      >
        {discovery && (
          <section className="st-note st-discovery-source">
            <h4>
              <Fingerprint size={15} />
              {tr('来自意图发现')}
            </h4>
            {discovery.example && <blockquote>{discovery.example.slice(0, 300)}</blockquote>}
            <p>
              {tr(
                !discovery.keywords.length
                  ? '未提取到明确动作。请根据原话手动填写含具体动作的关键词，避免写入个人信息。'
                  : rule.type
                    ? '已合并建议表达并去重，请核对关键词和客户隐私。'
                    : '请填写意图标识，核对关键词并移除个人信息。',
              )}
            </p>
            <strong>{tr(draft.enabled ? '保存后立即生效。' : '当前未启用，保存后不会参与匹配。')}</strong>
          </section>
        )}
        {example && (
          <section className="st-note" style={{ overflowWrap: 'anywhere' }}>
            <h4>{tr('未承接原话')}</h4>
            {example.slice(0, 300)}
            <p>{tr('请提取可重复使用的关键词，避免写入客户个人信息。')}</p>
          </section>
        )}
        <div className="st-pair">
          <label className="field">
            {tr('意图名称')}
            <input
              data-initial-focus
              required
              maxLength={100}
              value={draft.name}
              onChange={(e) => update({ name: e.target.value })}
              placeholder={tr('例如 查询库存')}
            />
          </label>
          <label className="field">
            {tr('意图标识')}
            <input
              required
              className="mono"
              maxLength={128}
              pattern="[A-Za-z0-9_.:\-]+"
              title={tr('仅支持英文字母、数字、点号、下划线、冒号和短横线')}
              value={draft.type}
              onChange={(e) => update({ type: e.target.value })}
              placeholder="inventory.query"
            />
          </label>
        </div>
        {exists && !discovery && (
          <button
            type="button"
            className="dl-link"
            onClick={() => {
              go('quality', undefined, 'metrics')
              seedVisitState('case.scope', { kind: 'intent', key: rule.id })
            }}
          >
            <History size={14} />
            {tr('历史轮次')}
          </button>
        )}
        <label className="field">
          {tr('关键词')}
          <textarea
            aria-label={tr('关键词')}
            rows={3}
            placeholder={tr('例如 库存，还有货吗，剩几件')}
            value={words}
            onChange={(e) => setWords(e.target.value)}
            required
          />
          <small className="st-muted">
            {tr('用逗号或换行分隔，共')} {keywords.length} {tr('个关键词。')}
          </small>
        </label>
        {tooMany && (
          <p className="st-warning" role="alert">
            {tr('最多 100 个关键词，每个不超过 100 个字符。')}
          </p>
        )}
        {conflicts.length > 0 && (
          <div className="st-warning">
            {tr('与')}
            {conflicts.map((r) => '「' + r.name + '」').join('、')}
            {tr('存在相同关键词，请核对优先级。')}
          </div>
        )}
        {discovery && !tooMany && (
          <DiscoveryOverlaps
            rule={rule}
            rules={state.rules}
            keywords={keywords}
            proposed={discovery.keywords}
          />
        )}
        <label className="field">
          {tr('映射能力')}
          <select value={draft.capabilityId} onChange={(e) => update({ capabilityId: e.target.value })}>
            <option value="">{tr('暂不映射')}</option>
            {state.capabilities.map((c) => (
              <option value={c.id} key={c.id}>
                {c.name} · {tr(riskLabels[c.risk])}
                {c.enabled ? '' : tr('（已停用）')}
              </option>
            ))}
          </select>
        </label>
        <div className="st-pair">
          <label className="field">
            {tr('风险等级')}
            <select
              value={draft.risk}
              onChange={(e) => update({ risk: e.target.value as IntentRule['risk'] })}
            >
              {Object.entries(riskLabels).map(([key, label]) => (
                <option value={key} key={key}>
                  {tr(label)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {tr('优先级（0 至 1000）')}
            <input
              type="number"
              required
              min="0"
              max="1000"
              step={1}
              value={Number.isFinite(draft.priority) ? draft.priority : ''}
              onChange={(e) => update({ priority: e.target.valueAsNumber })}
            />
          </label>
        </div>
        <div className="field">
          <label className="field">
            {tr('父意图')}
            <ParentSelect
              rule={draft}
              rules={state.rules}
              disabled={busy}
              change={(parentId) => update({ parentId })}
            />
          </label>
          <ParentHelp />
        </div>
        <div className="field">
          <div className="st-actions">
            <Toggle checked={draft.enabled} onChange={(enabled) => update({ enabled })}>
              {tr('启用意图')}
            </Toggle>
            <Toggle checked={draft.prefetch !== false} onChange={(prefetch) => update({ prefetch })}>
              {tr('允许预取')}
            </Toggle>
          </div>
          <small className="st-muted">
            {tr('需同时开启策略中的「允许预测」。关闭预取仍可正常调用能力。')}
          </small>
        </div>
        {outdated ? (
          <p className="st-error" role="alert">
            {tr('分组依据已变化，请重新扫描后核对')}
          </p>
        ) : (
          stale && (
            <p className="st-warning" role="alert">
              {tr('目标意图已变更或移除，请返回意图发现重新选择。')}
            </p>
          )
        )}
        {alert}
        <footer className="st-submit">
          {removed && <span role="status">{tr('意图已移除')}</span>}
          {exists && !discovery && (
            <Remove
              disabled={removed}
              name={rule.name}
              path={'/rules/' + encodeURIComponent(rule.id)}
              onClose={onClose}
            />
          )}
          <button className="btn" type="button" onClick={onClose}>
            {tr('取消')}
          </button>
          <button
            className="btn primary"
            disabled={busy || removed || stale || outdated || tooMany || needsExpression}
          >
            <Check size={16} />
            {tr('保存意图')}
          </button>
        </footer>
      </form>
    </Modal>
  )
}
