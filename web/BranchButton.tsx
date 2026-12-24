import { lazy, Suspense, useState } from 'react'
import { GitBranch } from 'lucide-react'
import { useT } from './i18n'
import type { PageProps } from './ui'

const SessionTree = lazy(() => import('./SessionTree'))
export function BranchButton({
  state,
  go,
  seed,
  label,
}: { seed: string; label?: string } & Pick<PageProps, 'state' | 'go'>) {
  const tr = useT()
  const [open, toggle] = useState(false)
  return (
    <>
      <button
        type="button"
        className="btn sm branch-button"
        aria-haspopup="dialog"
        onClick={() => toggle(true)}
      >
        <GitBranch size={15} aria-hidden />
        {label ?? tr('分支对比')}
      </button>
      {open && (
        <Suspense fallback={<span role="status">{tr('正在加载…')}</span>}>
          <SessionTree state={state} go={go} seed={seed} close={() => toggle(false)} />
        </Suspense>
      )}
    </>
  )
}
