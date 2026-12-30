import { modelIdentity, modelResult, reflexReceipt } from '../modelEvents.ts'
import { plannerStates } from '../planning.ts'
import { ms, type ApmTurn } from '../sessionApm.ts'
import type { EventRecord } from '../shared.ts'
import { nativeVoice } from '../sim.ts'
import { controlLabels, orchestration } from '../turnOrchestration.ts'
import { interruptedTurn, manualSynthesis } from '../turns.ts'
import {
  bypassReasons,
  cueGroups,
  pairReasons,
  mergeLabel,
  reflexOutcomes,
  voiceCues,
} from '../voiceOrchestration.ts'
import { browserReceipts, primaryTask } from './turnFollowUp.ts'
import type { VoiceMap, VoiceNode, NodeInfo, PathStatus } from './VoiceGraph.tsx'
import type { TimingRow } from './VoiceTimings.tsx'

const duration = (n: unknown) => (ms(n) === undefined ? undefined : Math.round(Number(n)) + ' ms')
const confidence = (n: unknown) => (ms(n) === undefined ? undefined : Math.round(Number(n) * 100) + '%')
const join = (...values: (string | undefined)[]) => values.filter(Boolean).join(' · ')
const timed = (event?: EventRecord) => ms(event?.data.latencyMs) ?? ms(event?.data.durationMs)

export function eventNode(e: EventRecord): VoiceNode {
  if (/^(?:audio\.|asr\.|message\.|interaction\.)/.test(e.type)) return 'input'
  if (reflexReceipt(e)) return 'reflex'
  if (e.type.startsWith('model.') || e.type.startsWith('planner.')) return 'planner'
  if (/^(?:task\.|execution\.|capability\.|approval\.)/.test(e.type) || e.taskId) return 'business'
  if (/^(?:response\.|runtime\.|voice\.merged|safety\.withheld)/.test(e.type)) return 'merge'
  if (/^(?:voice\.|sim\.|tts\.)/.test(e.type)) return 'output'
  return 'context'
}

export function originalEvents(group: ApmTurn) {
  const t = group.turn
  return group.events.filter((e) => {
    if (manualSynthesis(e) || (e.type === 'voice.playback' && e.data.manual === true)) return false
    if (!t) return true
    if (e.sessionId !== t.session.id || (e.data.turnId !== undefined && e.data.turnId !== t.input.id))
      return false
    if (e.type === 'voice.playback')
      return (
        e.data.turnId === t.input.id &&
        t.responses.some(
          (m) => m.role === 'assistant' && m.turnId === t.input.id && m.id === e.data.messageId,
        )
      )
    if (
      e.type.startsWith('asr.') &&
      e.data.speechId &&
      e.data.turnId === undefined &&
      t.input.clientMessageId
    )
      return e.data.speechId === t.input.clientMessageId
    return true
  })
}

const candidateLabels = {
  selected: '已选用',
  discarded: '未采用',
  failed: '失败',
  cancelled: '已取消',
  transcribed: '转写完成',
  skipped: '已跳过',
  timeout: '超时',
} as const
type Fact = [label: string, value: string]

// History is built exclusively from this turn's evidence. Changes to an
// agent, a model catalog or the active speech provider cannot rewrite it.
export function voicePath(group: ApmTurn, tr = (s: string) => s) {
  const events = originalEvents(group)
  const turn = group.turn && { ...group.turn, events }
  const info = turn?.input.caseInfo
  const pair = info?.voicePair
  const route = info?.voiceRouting
  const decision = turn && orchestration(turn)
  const native = nativeVoice(route)
  const control = !!(info?.backchannel || info?.playbackPause || decision?.kind === 'none')
  const human = !!(info?.humanOnly || info?.orchestration?.reason === 'human' || route?.output === 'operator')
  const empty = (): NodeInfo => ({ state: 'missing', text: tr('无记录'), note: '' })
  const nodes: VoiceMap = {
    input: empty(),
    context: empty(),
    reflex: empty(),
    planner: empty(),
    business: empty(),
    merge: empty(),
    output: empty(),
  }
  const facts: Record<VoiceNode, Fact[]> = {
    input: [],
    context: [],
    reflex: [],
    planner: [],
    business: [],
    merge: [],
    output: [],
  }
  const byNode: Record<VoiceNode, EventRecord[]> = {
    input: [],
    context: [],
    reflex: [],
    planner: [],
    business: [],
    merge: [],
    output: [],
  }
  for (const e of events) byNode[eventNode(e)].push(e)
  const put = (node: VoiceNode, state: PathStatus, text: string, note?: string) => {
    nodes[node] = { state, text, note: note ?? '' }
  }
  function fact(node: VoiceNode, label: string, value: string | number | undefined) {
    if (value !== undefined && value !== '') facts[node].push([tr(label), String(value)])
  }
  const timings: TimingRow[] = []
  const asr = events.findLast((e) => ['asr.completed', 'asr.restored', 'asr.failed'].includes(e.type))
  const recognition = info?.recognition
  const low = recognition?.decision === 'low' || recognition?.decision === 'conflict'
  if (asr?.type === 'asr.failed') put('input', 'failed', tr('转写失败'), duration(timed(asr)))
  else if (asr || route?.input || recognition) {
    const label =
      route?.input === 'realtime' || asr?.data.realtime === true
        ? '实时模型转写'
        : route?.input === 'asr'
          ? '工作区 ASR'
          : '转写完成'
    put(
      'input',
      low ? 'warn' : 'active',
      tr(label),
      join(duration(timed(asr)), low ? tr('转写待确认') : confidence(recognition?.confidence)),
    )
  } else if (turn) put('input', 'active', tr('收到用户输入'), tr('无转写记录'))
  else if (byNode.input.length) put('input', 'missing', tr('未记录转写结果'))
  fact('input', '识别耗时', duration(timed(asr)))
  fact('input', '识别置信度', confidence(recognition?.confidence))
  fact('input', '识别阈值', confidence(recognition?.threshold))
  for (const c of route?.candidates ?? [])
    facts.input.push([c.model || c.provider, join(tr(candidateLabels[c.status]), duration(c.durationMs))])

  const tasks = turn?.jobs ?? []
  const intents = turn?.intents ?? []
  const bypass = info?.voiceBypass
  const stopped = turn && interruptedTurn(turn)
  const context = info?.safety?.injection
    ? '已拦截'
    : control
      ? '不新增播报'
      : low
        ? '转写待确认'
        : human
          ? '人工坐席'
          : native
            ? '端到端语音'
            : pair
              ? '双路协作'
              : tasks.length
                ? '进入业务流程'
                : intents.length
                  ? '意图识别'
                  : info?.dispatch || info?.policyVersion
                    ? '工作区对话'
                    : undefined
  const history = pair?.historyMessages ?? route?.historyMessages
  if (context || byNode.context.length)
    put(
      'context',
      low || info?.safety?.injection ? 'warn' : 'active',
      tr(context ?? '对话策略'),
      history !== undefined ? tr('历史消息') + ' × ' + history : duration(info?.dispatch?.planMs),
    )
  fact('context', '规划层历史消息', pair && pair.historyMessages + ' / ' + pair.historyLimit)
  fact('context', '语音路由历史消息', route?.historyMessages)
  fact('context', '意图识别', intents.map((i) => i.type).join(' · '))
  fact('context', '意图规划耗时', duration(info?.dispatch?.planMs))
  fact('context', '策略版本', info?.policyVersion)
  fact('context', '提示词版本', info?.promptVersion)
  fact('context', '跳过双路', bypass && tr(bypassReasons[bypass]))

  const fast = byNode.reflex.at(-1)
  if (pair) {
    const { outcome, merge } = pair
    const fallback = outcome === 'timeout' || outcome === 'failed' || outcome === 'invalid'
    const state: PathStatus =
      merge === 'no_signal'
        ? 'skipped'
        : fallback
          ? 'warn'
          : outcome === 'cancelled'
            ? merge === 'interrupted'
              ? 'stopped'
              : 'skipped'
            : outcome
              ? 'active'
              : merge === 'waiting'
                ? 'pending'
                : 'missing'
    put(
      'reflex',
      state,
      merge === 'no_signal'
        ? tr(pairReasons.no_signal)
        : outcome
          ? tr(reflexOutcomes[outcome])
          : (pair.reflexModel ?? tr('本地信号判断')),
      join(
        duration(pair.reflexMs),
        fallback
          ? tr(pair.fallback === 'local' ? '退回本地判断' : '跳过接话')
          : tr('信号命中') + ' ' + pair.signals.length + ' / ' + pair.enabledCount,
      ),
    )
    nodes.reflex.forwarded = merge === 'bridged'
    fact('reflex', '分类方式', pair.reflexModel ?? tr('本地信号判断'))
    fact(
      'reflex',
      '接话是否采用',
      tr(merge === 'waiting' ? '等待可用回复' : merge === 'bridged' ? '已采用' : '未采用'),
    )
    fact('reflex', '触发方式', tr(pair.trigger === 'all' ? '每轮判断' : '命中信号时'))
    fact(
      'reflex',
      '信号命中',
      voiceCues
        .filter(([id]) => pair.signals.includes(id))
        .map(([, label]) => tr(label))
        .join(' · ') || tr('无'),
    )
    fact('reflex', '语气', pair.tone && tr(cueGroups[pair.tone]))
    if (pair.reflexModel) fact('reflex', '反射超时', duration(pair.timeoutMs))
    if (fallback) fact('reflex', '失败回退', tr(pair.fallback === 'local' ? '退回本地判断' : '跳过接话'))
  } else if (fast) {
    put('reflex', 'active', tr('收到分类回执'), duration(timed(fast)))
    nodes.reflex.forwarded = byNode.merge.some(
      (e) => e.type === 'voice.merged' && e.data.reason === 'bridged',
    )
  } else if (bypass || native || control || human || tasks.length || low)
    put('reflex', 'skipped', tr(bypass ? bypassReasons[bypass] : '本轮绕过快速接话。'))
  const result = byNode.planner.findLast(
    (e) => modelResult(e) && e.data.stage !== 'tool_selection' && e.data.routeDisposition !== 'discarded',
  )
  const start = byNode.planner.find((e) => e.type === 'model.started')
  const winner = info?.modelDecision?.candidates.find((c) => c.status === 'selected')
  const identity = modelIdentity(
    start,
    result,
    byNode.planner.findLast((e) => e.type === 'model.arbitrated'),
  )
  const model = info?.model?.name || winner?.name || identity.model || identity.modelId || pair?.plannerModel
  const simulation = byNode.planner.find(
    (e) => e.type === 'model.simulated' || e.type === 'model.simulation_failed',
  )
  const failed =
    info?.model?.failed ||
    result?.type === 'model.failed' ||
    !!(
      info?.modelDecision?.reason === 'failed' ||
      simulation?.type === 'model.simulation_failed' ||
      info?.orchestration?.reason === 'model_unavailable' ||
      pair?.merge === 'planner_failed'
    )
  const answer = turn?.responses.find((m) => m.role === 'assistant' || m.role === 'operator')
  const local = answer?.model === '本地规则'
  const first = ms(info?.firstToken) ?? timed(byNode.planner.find((e) => e.type === 'model.first_token'))
  const plannerMs = ms(pair?.plannerMs) ?? timed(result)
  const independent = info?.planning
  if (independent && independent.status !== 'bypassed') {
    const status: PathStatus =
      independent.status === 'completed'
        ? 'active'
        : independent.status === 'partial'
          ? 'warn'
          : independent.status === 'running'
            ? 'pending'
            : independent.status === 'cancelled'
              ? 'stopped'
              : 'failed'
    put(
      'planner',
      status,
      tr('规划 Agent'),
      join(tr(plannerStates[independent.status]), duration(independent.duration)),
    )
    fact('planner', '规划配置', independent.profile.name + ' · v' + independent.profile.version)
    fact('planner', '工具执行', String(independent.steps.filter((s) => s.taskId).length))
  } else if (model || start || result || failed || simulation || info?.modelDecision) {
    const status: PathStatus = failed
      ? 'failed'
      : stopped && !result && !info?.model
        ? 'stopped'
        : info?.model || result || simulation
          ? 'active'
          : decision?.kind === 'pending'
            ? 'pending'
            : 'missing'
    put(
      'planner',
      status,
      model || tr(simulation ? '沙盒模拟' : failed ? '模型不可用' : '对话模型'),
      join(
        failed
          ? tr('模型调用失败')
          : winner
            ? tr('并行') + ' × ' + info?.modelDecision?.candidates.length
            : undefined,
        duration(plannerMs),
      ),
    )
    if (status === 'stopped' && pair && pair.plannerReadyMs === undefined) nodes.planner.forwarded = false
  } else if (native || human || local || control || low || tasks.length)
    put('planner', 'skipped', tr(native ? '端到端语音' : human ? '人工坐席' : local ? '本地规则' : '已跳过'))
  fact('planner', '指定主模型', pair?.plannerModel)
  fact('planner', '实际选用', info?.model?.name ?? winner?.name)
  fact('planner', '首个 Token', duration(first))
  for (const c of info?.modelDecision?.candidates ?? [])
    facts.planner.push([c.name, join(tr(candidateLabels[c.status]), duration(c.durationMs))])
  if (failed && local) fact('planner', '失败回退', tr('本地规则已提交兜底回复'))

  const job = primaryTask(tasks)
  const statuses = tasks.map((t) => t.status)
  const blocked = intents.some((i) => i.status === 'blocked')
  if (job) {
    const status: PathStatus = statuses.includes('failed')
      ? 'failed'
      : statuses.includes('uncertain')
        ? 'warn'
        : statuses.some((s) => s !== 'completed' && s !== 'cancelled')
          ? 'pending'
          : statuses.includes('cancelled')
            ? 'warn'
            : 'active'
    put(
      'business',
      status,
      job.capabilityId,
      statuses.includes('waiting_approval')
        ? tr('待审批')
        : tr('已完成') + ' ' + statuses.filter((s) => s === 'completed').length + ' / ' + tasks.length,
    )
  } else if (blocked) put('business', 'skipped', tr('已拦截'))
  else if (byNode.business.length) put('business', 'missing', tr('仅有业务事件'))
  else if (pair || control || native || human || info?.dispatch) put('business', 'skipped', tr('未调用工具'))

  const elapsed = ms(info?.latency) ?? timed(byNode.merge.findLast((e) => e.type === 'response.generated'))
  const committed =
    answer &&
    !answer.streaming &&
    !answer.interrupted &&
    !!(answer.text.trim() || answer.card || answer.attachments?.length)
  const saveFailed =
    info?.orchestration?.reason === 'save_failed' || byNode.merge.some((e) => e.type === 'response.failed')
  const reason =
    pair &&
    tr(
      saveFailed
        ? '回复保存失败'
        : pair.merge === 'bridged' && stopped
          ? '已选择接话，正式回答被打断'
          : pair.merge === 'bridged' && decision?.kind === 'pending'
            ? '已选择接话，等待正式回答'
            : pair.merge === 'bridged' && failed && local
              ? '本地规则已提交兜底回复'
              : mergeLabel(pair.merge, pair.delivery),
    )
  if (turn && decision) {
    const state: PathStatus = saveFailed
      ? 'failed'
      : control
        ? 'skipped'
        : stopped
          ? 'stopped'
          : committed
            ? failed
              ? 'warn'
              : 'active'
            : decision.kind === 'pending'
              ? 'pending'
              : decision.kind === 'failed' || decision.kind === 'no_response'
                ? 'failed'
                : decision.kind === 'interrupt'
                  ? 'stopped'
                  : 'missing'
    put(
      'merge',
      state,
      saveFailed
        ? tr('回复保存失败')
        : control
          ? tr('不新增播报')
          : stopped
            ? tr('生成被打断')
            : (reason ?? tr(local ? '本地规则' : controlLabels[decision.kind])),
      join(
        duration(stopped ? pair?.plannerMs : (pair?.mergeMs ?? elapsed)),
        pair ? tr(pair.delivery === 'early' ? '分段播报' : '整句播报') : undefined,
      ),
    )
  } else if (byNode.merge.length) put('merge', 'missing', tr('仅有回复事件'))
  fact('merge', '汇合决策', reason)
  fact('merge', '接话等待', duration(pair?.delayMs))
  if (pair?.merge === 'bridged')
    fact(
      'merge',
      '接话交付',
      tr(
        pair.delivery === 'final'
          ? '合并后整句播报'
          : answer?.voiceLead
            ? '提前提交短句'
            : info?.voicePhrase
              ? '已提交语音片段'
              : '未记录提前提交',
      ),
    )
  fact('merge', '回复耗时', duration(elapsed))
  if (decision) fact('merge', decision.source, tr(decision.reason))

  const media = byNode.output
  const leadTts = media.find((e) => e.type === 'tts.completed' && e.data.part === 'lead')
  const answers = media.filter((e) => e.type === 'tts.completed' && e.data.part !== 'lead')
  const tts = answers[0]
  const ttsLabel = answers.length > 1 ? '回答首段合成耗时' : leadTts ? '回答合成耗时' : '合成耗时'
  const fault = media.some((e) => e.type === 'tts.failed' || (e.type === 'voice.failed' && !e.data.reason))
  const receipts = turn ? browserReceipts(turn).filter((r) => !r.manual) : []
  const playback = receipts.find((r) => r.phase === 'failed' || r.phase === 'interrupted') ?? receipts.at(-1)
  const leads = turn ? browserReceipts(turn, 'lead').filter((r) => !r.manual) : []
  const lead = leads[0]
  // All browser times are server-receipt offsets from the accepted user
  // input, not acoustic latency or a wall-clock measurement at the device.
  function observations(receipt: typeof playback) {
    if (!receipt || !turn) return
    const { event, phase } = receipt
    const start = media.find(
      (e) =>
        e.type === 'voice.playback' &&
        e.data.manual === false &&
        e.data.messageId === event.data.messageId &&
        e.data.attemptId === event.data.attemptId &&
        e.data.part === event.data.part &&
        e.data.phase === 'playing' &&
        e.time <= event.time,
    )
    return {
      phase,
      startMs: start && ms(start.time - turn.input.createdAt),
      endMs: phase === 'ended' ? ms(event.time - turn.input.createdAt) : undefined,
    }
  }
  const downlink = ms(info?.simDownlinkMs) ?? timed(media.find((e) => e.type === 'sim.downlink'))
  const fragments = media.filter((e) => e.type === 'sim.delivery').length
  const prefix = observations(lead)
  const reply = observations(playback)
  // Only compare two consecutive automatic parts of one message. Missing,
  // reordered or ambiguous receipts do not establish a gap.
  const gapMs =
    leads.length === 1 &&
    receipts.length === 1 &&
    lead.event.data.messageId === playback?.event.data.messageId &&
    prefix?.endMs !== undefined &&
    reply?.startMs !== undefined
      ? ms(reply.startMs - prefix.endMs)
      : undefined
  const reports = { lead: prefix, reply, fragments, gapMs }
  const cut = media.some((e) => e.type === 'sim.interrupted')
  if (cut || playback?.phase === 'interrupted')
    put('output', 'stopped', tr(cut ? '终端播放被打断' : '浏览器播放被打断'))
  else if (fault || playback?.phase === 'failed')
    put('output', 'failed', tr(fault ? '语音链路失败' : '浏览器播放失败'), playback && tr(playback.label))
  else if (lead?.phase === 'failed' || lead?.phase === 'interrupted')
    put(
      'output',
      stopped && lead.phase === 'interrupted' && !playback ? 'stopped' : 'warn',
      tr('接话播放未完成'),
      tr(playback?.label ?? lead.label),
    )
  else if (playback)
    put(
      'output',
      playback.phase === 'playing' ? 'pending' : 'active',
      tr(playback.label),
      duration(reports.reply?.endMs ?? reports.reply?.startMs),
    )
  else if (fragments) put('output', 'active', tr('收到片段播放回执'), tr('片段') + ' × ' + fragments)
  else if (lead?.phase === 'playing') put('output', 'pending', tr('接话短句'), tr(lead.label))
  else if (downlink !== undefined || tts || info?.voicePhrase || lead || leadTts)
    put(
      'output',
      'active',
      tr(
        downlink !== undefined
          ? '云端下发首帧'
          : tts
            ? '已合成'
            : lead
              ? '仅有接话播放回执'
              : leadTts
                ? '仅合成接话短句'
                : '已提交语音片段',
      ),
      join(duration(downlink ?? timed(tts ?? leadTts)), tr('无播完记录')),
    )
  else if (
    control ||
    route?.playback === 'none' ||
    (turn && !['phone', 'voice', 'sim', 'avatar'].includes(turn.session.channel))
  )
    put('output', 'skipped', tr(control ? '不新增播报' : '仅显示文字'))
  else if (native) put('output', 'missing', tr('端到端语音'), tr('无播完记录'))
  fact('output', '接话合成耗时', duration(timed(leadTts)))
  fact('output', ttsLabel, duration(timed(tts)))
  fact('output', '两段回执间隔', duration(gapMs))
  fact('output', '首个语音片段', duration(info?.voicePhrase?.durationMs))
  fact('output', '云端下发首帧', duration(downlink))
  if (fragments) fact('output', '收到片段播放回执', fragments)
  if (lead) fact('output', '接话短句', tr(lead.label))
  if (playback) fact('output', '自动播报', tr(playback.label))
  timings.push(
    { node: 'input', label: '识别耗时', ms: timed(asr) },
    { node: 'context', label: '意图规划耗时', ms: ms(info?.dispatch?.planMs) },
    { node: 'planner', label: '首个 Token', ms: first },
    { node: 'planner', label: '模型耗时', ms: plannerMs },
    { node: 'merge', label: '回复耗时', ms: elapsed },
    { node: 'output', label: '接话合成耗时', ms: timed(leadTts) },
    { node: 'output', label: ttsLabel, ms: timed(tts) },
    { node: 'output', label: '云端下发首帧', ms: downlink },
  )
  const direct =
    !!turn &&
    !control &&
    !job &&
    ['skipped', 'missing'].includes(nodes.planner.state) &&
    !!(native || human || local || low)
  return {
    nodes,
    byNode,
    facts,
    decision,
    mergeSummary: reason,
    bypass,
    pair,
    reports,
    elapsed,
    timings: timings.filter((r) => r.ms !== undefined),
    direct,
  }
}

// Explicit allowlist for offline diagnosis. The exported file contains no
// transcript, endpoint, event payload, actor, identifier or model name.
export function voiceReport(path: ReturnType<typeof voicePath>) {
  const { pair, nodes, decision, timings } = path
  return {
    format: 'servicecat.voice-path.v1',
    control: decision?.kind,
    bypass: path.bypass,
    reports: path.reports,
    states: Object.fromEntries(Object.entries(nodes).map(([id, node]) => [id, node.state])),
    timings: timings.map(({ node, label, ms }) => ({ node, label, ms })),
    pair: pair && {
      classifier: pair.reflexModel ? 'model' : 'local',
      historyMessages: pair.historyMessages,
      historyLimit: pair.historyLimit,
      matched: pair.signals.length,
      enabled: pair.enabledCount,
      trigger: pair.trigger,
      delayMs: pair.delayMs,
      timeoutMs: pair.timeoutMs,
      fallback: pair.fallback,
      delivery: pair.delivery,
      outcome: pair.outcome,
      merge: pair.merge,
      reflexMs: pair.reflexMs,
      plannerReadyMs: pair.plannerReadyMs,
      plannerMs: pair.plannerMs,
      mergeMs: pair.mergeMs,
    },
  }
}

export function voiceReportSet(paths: ReturnType<typeof voicePath>[]) {
  return { format: 'servicecat.voice-path-set.v1', reports: paths.map(voiceReport) }
}
