// One ordered, local vocabulary for the editor, dry runs and live calls.
// These are cues in a transcript, not measurements of a speaker's emotions.
export const cueGroups = {
  empathy: '安抚情绪',
  urgent: '回应催促',
  clarify: '协助理解',
  listen: '确认倾听',
} as const
export type VoiceTone = keyof typeof cueGroups
export const voiceCues = [
  ['complaint', '投诉', 'empathy', /投诉|差评|complain/i],
  ['disappointed', '失望', 'empathy', /失望|糟糕|disappoint/i],
  ['angry', '生气', 'empathy', /生气|气死|火大|恼火|angry/i],
  ['worried', '担心', 'empathy', /担心|害怕|不放心|着急上火|worr(?:y|ied)/i],
  ['frustrated', '受挫', 'empathy', /崩溃|折腾|太难了|受不了|frustrat/i],
  ['repeated', '多次尝试', 'empathy', /好几次|很多次|反复|试过了|tried .*times/i],
  ['unresolved', '问题仍在', 'empathy', /还是不行|没解决|一直不行|仍然不行|still (?:not|doesn.t)/i],
  ['urgent', '紧急', 'urgent', /着急|急用|急需|很急|紧急|\burgent/i],
  ['hurry', '催促', 'urgent', /快点|赶紧|尽快|抓紧|加急|hurry|asap/i],
  ['waiting', '等待过久', 'urgent', /等了|等很久|等太久|这么久|太慢|waiting for/i],
  ['deadline', '临近截止', 'urgent', /来不及|赶不上|马上就要|截止|deadline/i],
  ['now', '要求立即处理', 'urgent', /立即|立刻|马上处理|现在就|right now/i],
  ['chase', '追问进度', 'urgent', /有进展|好了没|还没好|进度如何|any update/i],
  ['short', '希望简短', 'urgent', /长话短说|简单说|简短|说重点|keep it short/i],
  ['confused', '表示困惑', 'clarify', /不明白|没听懂|看不懂|不太懂|困惑|confus/i],
  ['explain', '请求解释', 'clarify', /解释|什么意思|说明一下|explain/i],
  ['repeat', '请求重复', 'clarify', /再说一遍|重复一下|没听清|say that again/i],
  ['detail', '需要细节', 'clarify', /详细|展开说|具体一点|more detail/i],
  ['reason', '追问原因', 'clarify', /为什么|为何|什么原因|怎么回事|\bwhy\b/i],
  ['steps', '询问步骤', 'clarify', /怎么操作|怎么办|怎么弄|哪一步|流程是什么|how (?:do|can) i/i],
  ['compare', '比较选择', 'clarify', /区别|哪个好|怎么选|有什么不同|difference/i],
  ['greeting', '打招呼', 'listen', /^(?:你好|您好|嗨|喂|hello|hi\b)/i],
  ['presence', '确认在线', 'listen', /在吗|有人吗|听得到|能听到|are you there/i],
  ['thanks', '致谢', 'listen', /谢谢|感谢|辛苦|thanks?|thank you/i],
  ['request', '请求帮助', 'listen', /帮我|帮忙|麻烦|请问|请教|help me/i],
  ['supplement', '补充信息', 'listen', /补充|还有一点|另外|我再说|one more thing/i],
  ['confirm', '请求确认', 'listen', /确认一下|是不是|对不对|对吗|is that right/i],
  ['hesitate', '犹豫', 'listen', /不确定|不太清楚|可能是|好像|not sure/i],
] as const satisfies readonly (readonly [string, string, VoiceTone, RegExp])[]
export type VoiceCue = (typeof voiceCues)[number][0]
export const cueIds = voiceCues.map(([id]) => id)

export type VoiceOrchestration = {
  // Empty = local classifier. The planner uses the agent's explicit chat binding.
  reflexModelId: string
  historyLimit: number
  delayMs: number
  timeoutMs: number
  trigger: 'all' | 'matched'
  fallback: 'local' | 'skip'
  delivery: 'early' | 'final'
  style: 'warm' | 'brief'
  signals: VoiceCue[]
}
export const defaultOrchestration: VoiceOrchestration = {
  reflexModelId: '',
  historyLimit: 8,
  delayMs: 220,
  timeoutMs: 400,
  trigger: 'matched',
  fallback: 'local',
  delivery: 'early',
  style: 'warm',
  signals: cueIds,
}

type Bindings = {
  modelId: string
  modelRoute?: { alternatives: string[] }
  voiceOrchestration?: VoiceOrchestration
}
type Issue = { target: 'reflex' | 'planner' | 'context' | 'merge'; message: string }
export const validReflexTimeout = (ms: number) => Number.isInteger(ms) && ms >= 50 && ms <= 3000
export function orchestrationProblem(
  { modelId, modelRoute, voiceOrchestration: config }: Bindings,
  chats: Pick<ReadonlySet<string>, 'has'>,
): Issue | undefined {
  if (!config) return
  const { reflexModelId: fast, historyLimit, delayMs, timeoutMs, signals } = config
  if (!Number.isInteger(historyLimit) || historyLimit < 0 || historyLimit > 15)
    return { target: 'context', message: '历史消息数须为 0 至 15 的整数' }
  if (!Number.isInteger(delayMs) || delayMs < 0 || delayMs > 2000)
    return { target: 'merge', message: '接话等待须为 0 至 2000 毫秒的整数' }
  if (!validReflexTimeout(timeoutMs))
    return { target: 'reflex', message: '反射超时须为 50 至 3000 毫秒的整数' }
  if (
    !Array.isArray(signals) ||
    !signals.length ||
    new Set(signals).size !== signals.length ||
    signals.some((id) => !cueIds.includes(id))
  )
    return { target: 'reflex', message: '至少选择一项有效信号，不可重复' }
  if (fast && !chats.has(fast)) return { target: 'reflex', message: '请检查反射层的对话模型' }
  if (fast && (fast === modelId || modelRoute?.alternatives?.includes(fast)))
    return { target: 'reflex', message: '反射层不能和规划层共用同一模型配置' }
  if (!modelId || !chats.has(modelId)) return { target: 'planner', message: '请为规划层指定对话主模型' }
}
export function orchestrationIssue(agent: Bindings, chats: Pick<ReadonlySet<string>, 'has'>) {
  return orchestrationProblem(agent, chats)?.message
}

export function detectVoiceCues(text: string, enabled: readonly VoiceCue[]) {
  // Remove only explicit denials of a feeling or urgency. Negative phrases
  // like "没解决" and "不明白" remain meaningful cues. Keep later clauses.
  const sample = text
    .trim()
    .slice(0, 512)
    .replace(
      /(?:不(?:是|用|要|需要|再)?|没(?:有)?|别|无需)(?:那么|这么|特别|非常|感到|很|太)?(?:着急上火|着急|加急|紧急|急用|急需|生气|失望|担心|害怕|赶紧|立刻|马上处理|尽快|等了)/gu,
      ' ',
    )
    .replace(
      /\b(?:not (?:that |very |really )?|no (?:need to )?|do not |don't |non-)(?:urgent|angry|worried|disappointed|in a hurry|hurry)\b/gi,
      ' ',
    )
  const hits = voiceCues.filter(([id, , , pattern]) => enabled.includes(id) && pattern.test(sample))
  return { hits: hits.map(([id]) => id), tone: hits[0]?.[2] ?? 'listen' }
}

// Neither provider text nor an operator-authored template can be played early.
// All possible bridges are free of amounts, business promises and task results.
const phrases = {
  warm: {
    empathy: '我理解您的感受。',
    urgent: '我明白您很着急。',
    clarify: '好的，我来说明一下。',
    listen: '好的，我听明白了。',
  },
  brief: {
    empathy: '我能理解。',
    urgent: '明白了。',
    clarify: '我来说明。',
    listen: '好的，明白。',
  },
}
export function bridgePhrase(style: VoiceOrchestration['style'], tone: VoiceTone) {
  return phrases[style][tone]
}

export type ReflexOutcome = 'local' | 'classified' | 'timeout' | 'failed' | 'invalid' | 'cancelled'
export const bypassReasons = {
  control: '话轮控制或人工接管',
  safety: '安全或澄清策略优先',
  native: '端到端语音直接回答',
  sandbox: '沙盒或会话分支',
  business: '业务任务或混合回复',
  reads: '模型辅助只读查询',
  restricted: '本轮不满足双路条件',
  unavailable: '双路配置已变化或不可用',
} as const
export type MergeReason =
  | 'waiting'
  | 'bridged'
  | 'planner_first'
  | 'no_signal'
  | 'skipped'
  | 'changed'
  | 'interrupted'
  | 'planner_failed'
  | 'save_failed'
export type VoicePairTrace = {
  // Relative to the initial model request. Persist only bounded, non-content metadata.
  historyLimit: number
  historyMessages: number
  signals: VoiceCue[]
  enabledCount: number
  trigger: VoiceOrchestration['trigger']
  style: VoiceOrchestration['style']
  reflexModel?: string
  plannerModel: string
  delayMs: number
  timeoutMs: number
  fallback: VoiceOrchestration['fallback']
  delivery: VoiceOrchestration['delivery']
  outcome?: ReflexOutcome
  tone?: VoiceTone
  reflexMs?: number
  merge: MergeReason
  mergeMs?: number
  plannerMs?: number
  plannerReadyMs?: number
}

export const pairReasons: Record<MergeReason, string> = {
  waiting: '等待可用回复',
  bridged: '先接话，再给出正式回答',
  planner_first: '正式回答先到，省略接话',
  no_signal: '没有命中接话信号',
  skipped: '反射层未返回有效分类，跳过接话',
  changed: '配置或会话状态改变，跳过接话',
  interrupted: '接话前被打断',
  planner_failed: '规划层未能生成回复',
  save_failed: '回复保存失败',
}
export function mergeLabel(reason: MergeReason, delivery: VoiceOrchestration['delivery']) {
  return reason === 'bridged' && delivery === 'final' ? '接话与正式回答合并播报' : pairReasons[reason]
}
export const reflexOutcomes: Record<ReflexOutcome, string> = {
  local: '本地判断',
  classified: '模型已分类',
  timeout: '分类超时',
  failed: '分类失败',
  invalid: '分类结果无效',
  cancelled: '已取消',
}

export type VoicePreview = {
  path: 'plain' | 'business' | 'control' | 'restricted' | 'reads' | 'clarify'
  recognition?: import('./recognition.ts').RecognitionDecision
  intents: string[]
  calls: string[]
  approval: boolean
}

// Both timers start when the planner starts. A reply at the release boundary
// takes precedence. This pure decision also drives the no-I/O timing preview.
export function previewMerge(
  config: VoiceOrchestration,
  text: string,
  plannerMs: number,
  reflexMs: number,
  failed = false,
) {
  const { hits, tone } = detectVoiceCues(text, config.signals)
  const enabled = config.trigger === 'all' || hits.length > 0
  const ready = config.reflexModelId ? Math.min(reflexMs, config.timeoutMs) : 0
  const cancelled = enabled && !!config.reflexModelId && plannerMs <= ready
  const timeout = enabled && !cancelled && !!config.reflexModelId && reflexMs >= config.timeoutMs
  const fallback = enabled && !cancelled && !!config.reflexModelId && (timeout || failed)
  const at = Math.max(config.delayMs, ready)
  const reason: MergeReason = !enabled
    ? 'no_signal'
    : plannerMs <= ready
      ? 'planner_first'
      : fallback && config.fallback === 'skip'
        ? 'skipped'
        : plannerMs <= at
          ? 'planner_first'
          : 'bridged'
  return {
    hits,
    tone,
    reason,
    at,
    ready,
    fallback,
    timeout,
    cancelled,
    phrase: reason === 'bridged' ? bridgePhrase(config.style, tone) : '',
  }
}
