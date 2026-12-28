import { lazy, Suspense } from 'react'
import type { PageProps } from './ui'
import type { GuideContext } from './StrategyGuide'
import { useVisitState } from './navigation'
import { promptTab } from './phraseScenes'
import { useT } from './i18n'
import { unavailablePanel } from './ChunkFallback'
import './strategy-guide.css'

const Guide = lazy(() => import('./StrategyGuide').catch(unavailablePanel))

function initial({ page, sub }: PageProps): GuideContext | undefined {
  if (page === 'policies' && sub === 'release') return { track: 'policy', step: 'publish' }
  if (page === 'quality' && sub === 'ab') return { track: 'policy', step: 'experiment' }
  if (page === 'quality' && sub === 'policy') return { track: 'policy', step: 'validate' }
  if (page === 'quality' && sub === 'metrics') return { track: 'policy', step: 'observe' }
  if (page === 'deployment') return { track: 'policy', step: 'publish' }
  const track =
    page === 'policies'
      ? sub === 'avatar'
        ? 'avatar'
        : 'policy'
      : page === 'voice' && sub === 'interruptions'
        ? 'interruption'
        : page === 'quality' && promptTab(sub)
          ? 'phrases'
          : page === 'quality' && sub === 'automation'
            ? 'quality'
            : page === 'cards' || page === 'intents'
              ? page
              : undefined
  return track ? { track, step: 'configure', editor: location.hash.slice(1), distance: 0 } : undefined
}

// Resolve the visit before loading the editor actions. A saved cross-page
// route can have a guide even when a fresh visit to the same URL has none.
export function ProcessGuide(props: PageProps) {
  const tr = useT()
  const [entry] = useVisitState<GuideContext | undefined>('guide.context', () => initial(props))
  if (!entry) return null
  return (
    <nav className="sg-bar" aria-label={tr('策略流程指引')}>
      <Suspense fallback={<span role="status">{tr('正在加载')}</span>}>
        <Guide {...props} entry={entry} />
      </Suspense>
    </nav>
  )
}
