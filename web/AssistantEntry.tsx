import { useEffect, useState } from 'react'
import { AssistantButton } from './AssistantButton'
import { failed, type PageProps } from './ui'
import './ops-assistant.css'

type Panel = typeof import('./OpsAssistant').OpsAssistant

// The dashboard and model editor can request a panel before its code arrives.
// Remember the latest request, then keep the mounted editor across navigation.
export function AssistantEntry(props: PageProps & { suspended: boolean }) {
  const [request, launch] = useState<{ mode: 'dashboard' | 'token' }>()
  const [Assistant, loaded] = useState<Panel>()
  useEffect(() => {
    const dashboard = () => launch({ mode: 'dashboard' })
    const token = () => launch({ mode: 'token' })
    window.addEventListener('servicecat-dashboard-assistant', dashboard)
    window.addEventListener('servicecat-open-token-plan', token)
    return () => {
      window.removeEventListener('servicecat-dashboard-assistant', dashboard)
      window.removeEventListener('servicecat-open-token-plan', token)
    }
  }, [])
  const loading = !!request && !Assistant
  useEffect(() => {
    if (!loading) return
    let current = true
    import('./OpsAssistant').then(
      ({ OpsAssistant }) => {
        if (current) loaded(() => OpsAssistant)
      },
      (error) => {
        if (!current) return
        launch(undefined)
        failed(error)
      },
    )
    return () => {
      current = false
    }
  }, [loading])
  if (Assistant && request) return <Assistant {...props} request={request} />
  return <AssistantButton busy={loading} onClick={() => launch({ mode: 'token' })} />
}
