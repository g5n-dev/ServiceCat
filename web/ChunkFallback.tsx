import { useT } from './i18n'

// A deployment may remove an older chunk. Reload the document only when
// requested, so the browser can read the current asset manifest.
function ReloadEntry({ inline = false }: { inline?: boolean }) {
  const tr = useT()
  return (
    <div className={inline ? 'row' : 'splash connection-retry'} role="alert">
      {tr('操作未成功，请稍后重试')}
      <button className="btn" onClick={() => window.location.reload()}>
        {tr('刷新页面')}
      </button>
    </div>
  )
}

export const unavailable = () => ({ default: () => <ReloadEntry /> })
export const unavailablePanel = () => ({ default: () => <ReloadEntry inline /> })
