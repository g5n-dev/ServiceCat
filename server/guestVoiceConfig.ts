import { realtimeConfigured } from './realtime.ts'

// A SIM binding only authorizes that device. Browser traffic must be enabled separately.
export function guestVoiceOptions() {
  const provider = process.env.SERVICECAT_GUEST_REALTIME_PROVIDER
  if ((provider === 'openai' || provider === 'dashscope') && realtimeConfigured(provider))
    return { provider, early: process.env.SERVICECAT_GUEST_REALTIME_EARLY === '1' } as const
}
