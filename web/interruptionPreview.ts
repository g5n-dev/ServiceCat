import type { Interruption } from '../speech.ts'
import { replaySpeech, replayLead } from '../interruptionReplay.ts'

export const examples = [
  { name: '简短附和', text: '嗯嗯', volume: 0.038, duration: 220, expected: 'backchannel' },
  {
    name: '意图修正',
    text: '不是这个订单，帮我查昨天的',
    volume: 0.064,
    duration: 1220,
    expected: 'correct',
  },
  { name: '紧急停止', text: '停一下', volume: 0.055, duration: 360, expected: 'stop' },
  { name: '新问题', text: '可以改收货地址吗', volume: 0.052, duration: 920, expected: 'normal' },
  { name: '短促噪声', text: '', volume: 0.096, duration: 40, expected: 'noise' },
] as const
export type Example = { text: string; volume: number; duration: number }

export function simulateSpeech(cfg: Interruption, sample: Example, enabled: boolean) {
  return replaySpeech(
    cfg,
    sample.text,
    sample.duration,
    (elapsed) => {
      const t = replayLead + elapsed
      return sample.volume * (0.8 + 0.15 * Math.sin(t / 41) + 0.05 * Math.sin(t / 17))
    },
    enabled,
  )
}

export { validateWords } from '../speech.ts'
