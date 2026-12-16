import type { CheckStatus, Finding, ReplyCheck } from '../replyChecks'
import { useT } from './i18n'
import './reply-checks.css'

export const checkLabels: Record<CheckStatus, string> = {
  pass: '通过',
  fail: '未通过',
  unknown: '待判定',
  skip: '不适用',
}

export function ReplyFindings({ findings: list, checks }: { findings: Finding[]; checks: ReplyCheck[] }) {
  const tr = useT()
  return (
    <div className="rc-findings">
      {list.map((f) => (
        <span key={f.id} data-status={f.status}>
          {checks.find((c) => c.id === f.id)?.name} · {tr(checkLabels[f.status])}{' '}
          {f.label && (
            <b>
              {f.label} · {tr('模型置信度')} {f.confidence}%{' '}
              {f.status === 'unknown' && tr('低于门槛，需复核')} ·{' '}
            </b>
          )}
          {f.score !== undefined ? f.score + '/100' : ''} ·{' '}
          {f.reason.startsWith('缺少要点 · ')
            ? tr('缺少要点') + f.reason.slice(4)
            : f.reason.startsWith('命中 · ')
              ? tr('命中') + f.reason.slice(2)
              : tr(f.reason)}
        </span>
      ))}
    </div>
  )
}
