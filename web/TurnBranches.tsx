import { useMemo, useState } from 'react'
import { GitBranch } from 'lucide-react'
import type { Turn } from '../turns'
import { BranchButton } from './BranchButton'
import { branchIndex } from './branchIndex'
import { useT } from './i18n'
import type { PageProps } from './ui'

export function TurnBranches({ turn, state, go }: Pick<PageProps, 'state' | 'go'> & { turn: Turn }) {
  const tr = useT()
  const [limit, more] = useState(4)
  const { session, input } = turn
  const index = useMemo(() => branchIndex(state.sessions), [state.sessions])
  const children = index.get(session.id)?.get(input.id)
  if (!children && !session.fork) return null
  return (
    <section className="td-forks" aria-label={tr('轮次分支')}>
      <header>
        <GitBranch size={15} aria-hidden />
        <strong>
          {tr('轮次')} {turn.ordinal}
        </strong>
        {children && (
          <span>
            {tr('分支')} · {children.length}
          </span>
        )}
        {session.fork && <BranchButton state={state} go={go} seed={session.id} label={tr('回看分叉点')} />}
      </header>
      {children?.slice(0, limit).map((s) => {
        const next = s.messages.find((m) => m.role === 'user' && !m.inherited)
        return (
          <div className="td-fork-child" key={s.id}>
            <BranchButton state={state} go={go} seed={s.id} label={tr('对比分支') + ' · ' + s.id.slice(-6)} />
            <span className="ellipsis">{next?.text || (next ? tr('附件') : tr('分叉后还没有新轮次'))}</span>
          </div>
        )
      })}
      {children && children.length > limit && (
        <button type="button" className="tm-related" onClick={() => more((n) => n + 8)}>
          {tr('加载更多')} · {children.length - limit}
        </button>
      )}
    </section>
  )
}
