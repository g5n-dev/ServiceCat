import { CalendarDays } from 'lucide-react'
import { useId, type SelectHTMLAttributes } from 'react'
import { CalendarField } from './CalendarField'
import { useT } from './i18n'

export function PeriodSelect(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <label className="df-period">
      <CalendarDays size={15} aria-hidden="true" />
      <select {...props} />
    </label>
  )
}

export const allTime = { days: 0, start: '', end: '' }
type Period = typeof allTime
type Fields = { value: Period; change: (next: Period) => void }
const custom = -1

// Presets are rolling durations. Calendar days instead follow the browser's
// time zone, including days with a daylight-saving transition.
export function dateMatch({ days, start, end }: Period) {
  if (days !== custom) {
    const cutoff = days ? Date.now() - days * 86400000 : -Infinity
    return (time: number) => time > cutoff
  }
  const lower = start ? new Date(start + 'T00:00:00').getTime() : -Infinity
  const next = end ? new Date(end + 'T00:00:00') : undefined
  const upper = next ? next.setDate(next.getDate() + 1) : Infinity
  return (time: number) => time >= lower && time < upper
}

export function PeriodFilter({ value, change, label, month }: Fields & { label: string; month?: boolean }) {
  const tr = useT()
  return (
    <PeriodSelect
      aria-label={label}
      value={value.days === custom ? 'custom' : value.days}
      onChange={(e) => change({ ...allTime, days: e.target.value === 'custom' ? custom : +e.target.value })}
    >
      <option value="0">{tr('全部时间')}</option>
      <option value="1">{tr('最近 24 小时')}</option>
      <option value="7">{tr('最近 7 天')}</option>
      {month && <option value="30">{tr('最近 30 天')}</option>}
      <option value="custom">{tr('自定义日期')}</option>
    </PeriodSelect>
  )
}

export function DateFields({ value, change }: Fields) {
  const tr = useT()
  const help = useId()
  if (value.days !== custom) return null
  const { start, end } = value
  const invalid = !!(start && end && start > end)
  return (
    <div className="df-range" role="group" aria-label={tr('自定义日期')}>
      {(['start', 'end'] as const).map((field) => (
        <CalendarField
          key={field}
          field={field}
          start={start}
          end={end}
          invalid={invalid}
          help={help}
          pick={(date) => change({ ...value, [field]: date })}
        />
      ))}
      <div className="df-help">
        <small id={help} role={invalid ? 'alert' : undefined}>
          {tr(invalid ? '结束日期不能早于开始日期' : '按本地日期筛选，含首尾两天，留空不限。')}
        </small>
        <button type="button" className="btn sm" onClick={() => change(allTime)}>
          {tr('清除日期')}
        </button>
      </div>
    </div>
  )
}
