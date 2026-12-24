export type TopicConfig = {
  enabled: boolean
  roots: string[]
  redirectAfter: number
  redirect: string
  boundary: string
  // The original fields remain the first choice for single-reply clients.
  boundaryVariants?: string[]
  redirectVariants?: string[]
}

export const topicVariantLimit = 8
export type TopicAction = 'boundary' | 'redirect'
export function topicVariants(config: TopicConfig, action: TopicAction): string[] {
  return [config[action], ...(config[action === 'boundary' ? 'boundaryVariants' : 'redirectVariants'] ?? [])]
}

export function topicVariantKey(text: string) {
  return text.trim().normalize('NFKC').replace(/\s+/gu, ' ')
}

export function topicVariantError(config: TopicConfig): string {
  for (const action of ['boundary', 'redirect'] as const) {
    const group = topicVariants(config, action)
    if (group.length > topicVariantLimit) return '每组最多 8 条话术'
    const seen = new Set<string>()
    for (const value of group) {
      const text = value.trim()
      if (!text) return '话术不能为空'
      if (text.length > 500) return '每条话术最多 500 字'
      const key = topicVariantKey(text)
      if (seen.has(key)) return '同组话术不能重复'
      seen.add(key)
    }
  }
  return ''
}

export type TopicDecision = {
  rootId?: string
  name?: string
  drift: number
  action: 'allow' | 'filter' | 'boundary' | 'redirect'
  excluded: string[]
  next?: TopicNext
  variant?: { index: number; total: number }
}

// Render only fixed questions. Never interpolate raw slot values, a previous
// reply or the customer's words into a redirect, even via a nested token.
export const topicQuestions = {
  general: '请告诉我您想办理什么业务。',
  orderId: '请提供订单号。',
  address: '请提供新的收货地址。',
  choice: '请明确您想先办理哪一项业务。',
}
export type TopicNext = keyof typeof topicQuestions

export function topicReply(template: string, name: string, next: TopicNext = 'general') {
  return template.replace(/\{topic\}|\{next\}/g, (token) =>
    token === '{topic}' ? name : topicQuestions[next],
  )
}

export const topicPresets = [
  {
    label: '简短引导',
    boundary: '我可以帮您处理{topic}。{next}',
    redirect: '我们先回到{topic}。{next}您也可以说“换个话题”或转人工。',
  },
  {
    label: '安抚引导',
    boundary: '我理解您的顾虑。我们先一起处理{topic}。{next}',
    redirect: '别着急，我会陪您继续处理{topic}。{next}如果需要其他帮助，可以说“换个话题”或转人工。',
  },
]

export const defaultTopic: TopicConfig = {
  enabled: false,
  roots: [],
  redirectAfter: 2,
  boundary: topicPresets[0].boundary,
  redirect: topicPresets[0].redirect,
}
