import { lazy, Suspense } from 'react'
import { Plus } from 'lucide-react'
import type { TtsLabel, TtsPreset } from '../trainingTts'
import type { Turn } from '../turns'
import { useT } from './i18n'

const TtsListening = lazy(() => import('./TtsListening'))

type Props = {
  value?: TtsLabel
  onChange: (value: TtsLabel | undefined) => void
  initialText?: string
  sourceTurn?: Turn
  presets: TtsPreset[]
  savedPreset?: TtsPreset
}

export function TtsReview({ value, onChange, ...options }: Props) {
  const tr = useT()
  if (!value)
    return (
      <button
        type="button"
        className="btn sm tts-add"
        onClick={() =>
          onChange({
            clipId: '',
            transcript: options.initialText ?? '',
            voice: '',
            issues: [],
            naturalness: NaN,
            emotion: NaN,
            pauses: NaN,
            pace: NaN,
            pronunciation: NaN,
          })
        }
      >
        <Plus size={14} />
        {tr('添加 TTS 拟人度听评')}
      </button>
    )
  return (
    <Suspense fallback={<span role="status">{tr('正在加载…')}</span>}>
      <TtsListening {...options} value={value} onChange={onChange} />
    </Suspense>
  )
}
