import { useT } from './i18n'
import { useState } from 'react'
import { ChevronDown, FileCheck2 } from 'lucide-react'
import type { Article, DocumentEntry, KnowledgeScope } from '../knowledge'
import { Modal, api, toast } from './ui'

export function knowledgeDate(at: number) {
  const value = new Date(at)
  return new Date(at - value.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}

// Read the effective timestamp from the server. Editing metadata cannot
// reset it, while a successful verification can move it past the source date.
export function publicationAge(
  row: Pick<DocumentEntry, 'publishedAt' | 'freshnessAt' | 'verifiedAt'>,
  article: Article,
  now: number,
) {
  if (!row.publishedAt) return
  const at =
    row.freshnessAt ?? row.verifiedAt ?? Math.min(article.sourceUpdatedAt ?? row.publishedAt, row.publishedAt)
  const days = Math.max(0, Math.floor((now - at) / 86400000))
  const period = article.reviewAfterDays ?? 90
  const due = days >= period
  return { at, days, period, due, paused: due && !!article.pauseWhenDue }
}

export function liveAge(row: DocumentEntry, now: number) {
  const article = row.live ?? (row.modified ? undefined : row)
  return article && publicationAge(row, article, now)
}

function ArticleText({ article }: { article: Article }) {
  const tr = useT()
  return (
    <article>
      <strong>{article.title}</strong>
      {article.category && <small>{article.category}</small>}
      {article.keywords.length > 0 && <small>{article.keywords.join(' · ')}</small>}
      <small>
        {tr('来源更新日期')} ·{' '}
        {article.sourceUpdatedAt ? knowledgeDate(article.sourceUpdatedAt) : tr('未填写')}
        {' · '}
        {tr('复核周期（天）')} · {article.reviewAfterDays ?? 90}
        {' · '}
        {tr(article.pauseWhenDue ? '到期暂停召回' : '到期降低排序')}
      </small>
      <p>{article.content}</p>
    </article>
  )
}

export function PublishedArticle({
  entry,
}: {
  entry: Pick<DocumentEntry, 'live' | 'freshnessAt' | 'verifiedAt' | 'publishedAt'>
}) {
  const tr = useT()
  if (!entry.live) return null
  const age = publicationAge(entry, entry.live, Date.now())
  return (
    <details className="kb-comparison">
      <summary>
        <span>{tr(age?.paused ? '查看线上原文' : '查看当前生效内容')}</span>
        {age?.due && <span className="tag orange">{tr(age.paused ? '已暂停召回' : '到期复核')}</span>}
        <ChevronDown size={15} />
      </summary>
      <ArticleText article={entry.live} />
    </details>
  )
}

export function KnowledgeReview({
  scope,
  entries,
  onClose,
}: {
  scope: KnowledgeScope
  entries: DocumentEntry[]
  onClose: () => void
}) {
  const tr = useT()

  const [selected, select] = useState(new Set<string>())
  const [busy, wait] = useState(false)
  const [error, warn] = useState('')
  const all = selected.size === entries.length
  const restricted = scope === 'platform'
  const action = restricted ? '发布到所有租户' : '发布到当前租户'
  async function publish() {
    if (!selected.size || busy) return
    wait(true)
    warn('')
    try {
      const items = entries
        .filter((row) => selected.has(row.id))
        .map(({ id, revision }) => ({ id, revision }))
      const out = await api('/knowledge/' + scope + '/publish', { items })
      toast(tr('已发布 {n} 篇知识').replace('{n}', String(out.published)))
      onClose()
    } catch (e) {
      warn(e instanceof Error ? e.message : '发布失败，请重试')
      wait(false)
    }
  }
  return (
    <Modal title={tr('审核知识草稿')} width={760} onClose={() => !busy && onClose()}>
      <section className="kb-review">
        <p>
          {restricted ? tr('本批知识将发布到所有租户。') : tr('本批知识仅发布到当前租户。')}
          {tr('展开标题核对正文后再勾选。')}
        </p>
        <div className="kb-review-total">
          <label>
            <input
              type="checkbox"
              checked={all}
              disabled={busy}
              onChange={() => select(all ? new Set() : new Set(entries.map((row) => row.id)))}
            />
            {tr('全选本批')}
          </label>
          <span aria-live="polite">
            {tr('已选')} {selected.size} / {entries.length} {tr('篇')}
          </span>
        </div>
        <div className="kb-review-list">
          {entries.map((row, index) => (
            <div key={row.id} className="kb-review-row">
              <input
                type="checkbox"
                aria-label={tr('选择') + row.title}
                checked={selected.has(row.id)}
                disabled={busy}
                onChange={() => {
                  const next = new Set(selected)
                  if (!next.delete(row.id)) next.add(row.id)
                  select(next)
                }}
              />
              <details open={index === 0}>
                <summary>
                  <strong>{row.title}</strong>
                  <span className={'tag ' + (row.modified ? 'orange' : '')}>
                    {row.modified ? tr('有新草稿') : tr('新增')}
                  </span>
                  <ChevronDown size={15} />
                </summary>
                <div className="kb-review-body">
                  {row.live && <PublishedArticle entry={row} />}
                  {row.pauseWhenDue && (
                    <small className="kb-pause-note">
                      {tr('草稿已设为到期暂停召回。如发布时已到期，须复核后才能参与检索。')}
                    </small>
                  )}
                  <ArticleText article={row} />
                </div>
              </details>
            </div>
          ))}
        </div>
        {error && (
          <p className="danger" role="alert">
            {tr(error)}
          </p>
        )}
        <div className="kb-review-footer">
          <button className="btn" disabled={busy} onClick={onClose}>
            {tr('取消')}
          </button>
          <button className="btn primary" disabled={!selected.size || busy} onClick={() => void publish()}>
            <FileCheck2 size={16} />
            {busy ? tr('发布中…') : tr(action)}
          </button>
        </div>
      </section>
    </Modal>
  )
}
