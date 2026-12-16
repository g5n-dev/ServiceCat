export type TopicConfig = {
  enabled: boolean
  roots: string[]
  redirectAfter: number
  redirect: string
  boundary: string
}

export type TopicDecision = {
  rootId?: string
  name?: string
  drift: number
  action: 'allow' | 'filter' | 'boundary' | 'redirect'
  excluded: string[]
}

export const defaultTopic: TopicConfig = {
  enabled: false,
  roots: [],
  redirectAfter: 2,
  boundary: '当前可以协助您处理{topic}，请描述相关需求。',
  redirect: '我们先回到{topic}。如需办理其他业务，请说“换个话题”或转接人工客服。',
}
