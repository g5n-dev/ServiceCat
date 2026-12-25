import { useEffect, useState } from 'react'
import { Database, RefreshCw } from 'lucide-react'
import type { Capability } from '../shared.ts'
import { lookupQuery, sqlExample, sqlSyntax } from '../sqlLookup.ts'
import { useT } from './i18n'
import { api } from './ui'

export function SqlFields({
  draft,
  update,
}: {
  draft: Capability
  update: (value: Partial<Capability>) => void
}) {
  const tr = useT()
  const [revision, refresh] = useState(0)
  const [sources, setSources] = useState<string[]>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    setFailed(false)
    setSources(undefined)
    api<{ sources: string[] }>('/sql/sources', undefined, 'GET', controller.signal)
      .then(({ sources }) => {
        if (!controller.signal.aborted) setSources(sources)
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
    return () => controller.abort()
  }, [revision])
  let vars
  try {
    vars = lookupQuery(draft.query).params
  } catch {
    /* Give feedback while typing and validate again on submit. */
  }
  return (
    <section className="sql-source">
      <div className="connector-binding">
        <label className="field">
          {tr('SQL 数据源别名')}
          <input
            className="mono"
            required
            list="sql-sources"
            maxLength={64}
            placeholder="sales"
            autoComplete="off"
            value={draft.source ?? ''}
            onChange={(e) => update({ source: e.target.value })}
          />
          <datalist id="sql-sources">
            {sources?.map((source) => (
              <option key={source} value={source} />
            ))}
          </datalist>
        </label>
        <button type="button" className="btn sm" onClick={() => refresh((v) => v + 1)}>
          <RefreshCw size={13} /> {tr('刷新数据源')}
        </button>
      </div>
      <div className="sql-sources" role="status">
        {failed
          ? tr('数据源列表加载失败')
          : !sources
            ? tr('正在加载…')
            : sources.length
              ? sources.map((source) => (
                  <button
                    className="btn sm"
                    type="button"
                    key={source}
                    aria-pressed={source === draft.source}
                    onClick={() => update({ source })}
                  >
                    <Database size={13} />
                    {source}
                  </button>
                ))
              : tr('未发现数据源。请在本租户数据目录的 sql/ 下挂载 sales.sqlite 等只读库，或先试用沙盒。')}
      </div>
      <label className="field">
        {tr('只读查询')}
        <textarea
          className="mono"
          required
          spellCheck={false}
          rows={5}
          maxLength={4096}
          placeholder={sqlExample}
          value={draft.query ?? ''}
          onChange={(e) => update({ query: e.target.value })}
        />
      </label>
      <div className="sql-sources" role="status">
        {vars ? (
          <>
            {tr('绑定参数')}{' '}
            {vars.map((name) => (
              <code key={name}>:{name}</code>
            ))}
          </>
        ) : (
          tr(sqlSyntax)
        )}
      </div>
    </section>
  )
}
