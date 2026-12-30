import { streamTask, streamEvent } from './lazyResult.ts'
import { staffChoiceTasks } from './withdrawalChoice.ts'
import { staffFeeTasks } from './feeAuthorization.ts'
import { evaluationVersion } from './evaluationVersion.ts'
import type { Request } from 'express'
import type { CardSnapshot } from '../cards.ts'
import type { User } from './auth.ts'
import type { Session, State } from '../shared.ts'
import type { Changes } from './store.ts'
import type { PublicVoice } from '../workspaceContracts.ts'
import { guestVoiceOptions } from './guestVoiceConfig.ts'
import { guestProgress } from './guestSignals.ts'

export function mayUse(user: User, s?: Session) {
  if (s?.plannerTest && user.role !== 'admin' && user.role !== 'operator') return false
  return !!s && (user.role !== 'customer' || s.ownerId === user.id)
}
// Restrict by HTTP verb as well as resource, and project every response before delivery.
export function permit(user: User, req: Request, get: (id: string) => Session | undefined) {
  const { role } = user,
    { path, method } = req
  if (role === 'admin') return true
  if (method === 'GET' && ['/state', '/events'].includes(path)) return true
  if (role !== 'customer' && /^\/challenges(?:\/|$)/.test(path)) {
    if (/^\/challenges\/delivery(?:\/|$)/i.test(path))
      return role === 'operator' && (method === 'GET' || method === 'POST')
    if (method === 'GET') return true
    return method === 'POST' && (role === 'operator' || /^\/challenges\/[\w-]+\/vote$/.test(path))
  }
  const attachment = path.match(/^\/sessions\/([A-Za-z0-9-]+)\/messages\/[A-Za-z0-9-]+\/attachments\/[0-2]$/)
  if (method === 'GET' && attachment) return mayUse(user, get(attachment[1]))
  const route = path.match(/^\/sessions\/([A-Za-z0-9-]+)\/(\w+)$/)
  if (method === 'POST' && route) {
    const s = get(route[1])
    if (!mayUse(user, s)) return false
    if (role === 'customer')
      return ['messages', 'partial', 'speech', 'playback', 'end', 'interrupt', 'takeover'].includes(route[2])
    if (role === 'agent') return ['messages', 'takeover', 'resume', 'pause', 'read', 'end'].includes(route[2])
    return true
  }
  if (method === 'POST' && path === '/sessions') return role !== 'agent'
  if (method === 'POST' && ['/models/speech', '/models/transcribe'].includes(path)) {
    return role === 'operator' || (role === 'customer' && mayUse(user, get(req.body?.sessionId)))
  }
  if (role !== 'operator') return false
  if (method === 'GET' && path === '/performance') return true
  if (method === 'GET' && /^\/tasks\/[a-zA-Z0-9_-]+\/result$/.test(path)) return true
  if (method === 'GET' && /^\/tasks\/[\w-]+\/fee-quote$/.test(path)) return true
  if (method === 'GET' && /^\/training(?:\/[\da-f-]{36})?\/?$/.test(path)) return true
  if (method === 'POST' && /^\/training(?:\/(?:sample|suggestions|remove))?\/?$/.test(path)) return true
  if (method === 'POST' && /^\/copilot\/(?:pair|status|cancel|suggest)$/.test(path)) return true
  if (
    method === 'GET' &&
    /^\/evidence(?:\/(?:report|rules|reviews|ontology(?:\/(?:links|trace|sample))?))?$/.test(path)
  )
    return true
  if (
    method === 'POST' &&
    /^\/evidence\/(preference(?:\/(?:vote|train))?|preview|import|sessions|ontology|assist|scan|link|profiles|reviews\/(?:preview|run|override)|rules\/(?:publish|record))$/.test(
      path,
    )
  )
    return true
  if ((method === 'GET' || method === 'POST') && /^\/(quality|badcases)(?:\/|$)/.test(path)) return true
  if (method === 'POST' && /^\/rules\/priority\/(preview|apply)$/.test(path)) return true
  if (path === '/knowledge' || path.startsWith('/knowledge/')) return true
  if (method === 'POST' && /^\/cards(?:\/[\w.:-]+\/(?:publish|unpublish))?$/.test(path)) return true
  if (method === 'DELETE' && /^\/cards\/[\w.:-]+$/.test(path)) return true
  return (
    (method === 'POST' &&
      (/^\/(agents|rules|flows|policy|interruption|versions|preview|evaluations|evaluations\/(?:run|rehearse|collect|branch)|versions\/[\w-]+\/rollback)$/.test(
        path,
      ) ||
        /^\/models\/[\w-]+\/(activate|deactivate)$/.test(path))) ||
    (method === 'DELETE' && /^\/(agents|rules|flows|evaluations)\/[\w.:-]+$/.test(path))
  )
}
function visibleCard(card: CardSnapshot): CardSnapshot {
  return {
    theme: card.theme,
    blocks: card.blocks.map(({ type, title, value, subtitle, icon, items }, index) => ({
      id: String(index),
      type,
      title,
      value,
      subtitle,
      icon,
      items: items?.map(({ label, value, action }) => ({ label, value, action })),
    })),
  }
}
export function projectSession(user: User, s: Session) {
  if (user.role === 'admin' || user.role === 'operator') return s
  const progress = guestProgress(s)
  const { id, name, status, channel, createdAt, updatedAt, avatar, unread } = s
  return {
    id,
    name,
    status,
    channel,
    createdAt,
    updatedAt,
    ...(user.role === 'agent' &&
      s.phone && {
        phone: { direction: s.phone.direction, phase: s.phone.phase, outcome: s.phone.outcome },
      }),
    avatar,
    unread,
    ...(user.role === 'agent' && s.simulation?.sandbox && { sandbox: true }),
    pendingReply: s.pendingReply,
    messages: s.messages.map(
      ({
        id,
        turnId,
        clientMessageId,
        outcome,
        text,
        role,
        attachments,
        createdAt,
        streaming,
        interrupted,
        nativeVoice,
        voiceLead,
        caseInfo,
        source,
        card,
      }) => ({
        id,
        clientMessageId,
        ...progress({ id, turnId, role, caseInfo }),
        ...(outcome && { outcome }),
        role,
        text: role === 'system' && text.startsWith('模型调用失败') ? '当前服务繁忙，已使用备用回复。' : text,
        attachments,
        createdAt,
        streaming,
        ...(nativeVoice && { nativeVoice: true as const }),
        ...(streaming && voiceLead && { voiceLead }),
        ...(caseInfo?.playbackPause === true && { playbackPause: true as const }),
        ...((interrupted === true || caseInfo?.interrupted === true) && { interrupted: true }),
        source,
        card: card && visibleCard(card),
      }),
    ),
  }
}
// Only the live stream uses references. Keep the original data URLs for the
// model, storage and the existing HTTP state format, even for staff views.
function forStream(session: ReturnType<typeof projectSession>, root: string) {
  if (!session.messages.some((m) => m.attachments?.length)) return session
  const base = root + '/sessions/' + encodeURIComponent(session.id) + '/messages/'
  return {
    ...session,
    messages: session.messages.map((m) => {
      if (!m.attachments?.length) return m
      const url = base + encodeURIComponent(m.id) + '/attachments/'
      return {
        ...m,
        attachments: m.attachments.map(({ name, mime }, index) => ({ name, mime, url: url + index })),
      }
    }),
  }
}
export function projectStaffTasks(state: State, changes?: Changes) {
  return staffFeeTasks(state, staffChoiceTasks(state, (changes ?? state).tasks, changes?.sessions))
}

export function project(
  state: State,
  user: User,
  changes?: Changes,
  streamRoot?: string,
  compact = !!streamRoot,
  staffTasks = projectStaffTasks,
) {
  const rows = changes || state
  const sessions = rows.sessions
    .filter((s) => mayUse(user, s))
    .map((s) => {
      const view = projectSession(user, s)
      return streamRoot ? forStream(view, streamRoot) : view
    })
  if (user.role === 'customer') {
    const asr = state.models.find((m) => m.kind === 'asr' && m.active)
    const guest = guestVoiceOptions()
    return {
      sessions,
      voice: {
        mode: state.policy.allowInterrupt ? state.interruption.mode : 'off',
        asr: !!asr,
        ...(guest && { realtime: true, earlyVoice: guest.early }),
        tts: state.models.some((m) => m.kind === 'tts' && m.active),
      } satisfies PublicVoice,
    }
  }
  if (user.role === 'agent') {
    return {
      sessions,
      tasks: rows.tasks
        .filter((t) => !t.sessionId.startsWith('PLAN-'))
        .map(({ id, sessionId, status, createdAt, updatedAt, capabilityId, sandbox }) => ({
          id,
          sessionId,
          status,
          createdAt,
          updatedAt,
          capabilityId,
          ...(sandbox && { sandbox: true }),
        })),
    }
  }
  const visible = staffTasks(state, changes)
  const tasks = compact ? visible.map(streamTask) : visible
  const events = compact ? rows.events.map(streamEvent) : rows.events
  if (changes) {
    const delta = {
      modelUsage:
        user.role === 'admin' && events.some((e) => e.type === 'model.completed')
          ? state.modelUsage
          : undefined,
      sessions,
      tasks,
      events,
      orders:
        changes.orders || events.some((e) => e.type === 'execution.completed') ? state.orders : undefined,
    }
    if (!changes.config) return delta
    // A voice edit or a discovery scan may share a batch with ordinary turns.
    // Preserve those turns and only specialize known configuration changes.
    const edits = new Set(events.filter((e) => !e.sessionId).map((e) => e.type))
    const discovery = [...edits].some((type) => type.startsWith('config.discovery.'))
    if (
      !changes.fullConfig &&
      edits.size > 0 &&
      [...edits].every(
        (type) =>
          type === 'config.interruption.saved' ||
          type === 'config.policy.saved' ||
          type.startsWith('config.discovery.'),
      )
    ) {
      return {
        ...delta,
        intentDiscovery: discovery ? state.intentDiscovery : undefined,
        workspaceHistory:
          edits.has('config.interruption.saved') || edits.has('config.policy.saved')
            ? state.workspaceHistory
            : undefined,
        policyRevision: edits.has('config.policy.saved') ? state.policyRevision : undefined,
        interruption: edits.has('config.interruption.saved') ? state.interruption : undefined,
        policy: edits.has('config.policy.saved') ? state.policy : undefined,
      }
    }
  }
  const admin = user.role === 'admin'
  const capabilities = state.capabilities.map(
    ({ secret, url, body, schema, query, source, replyPath, ...item }) =>
      admin ? { ...item, url, body, schema, query, source, replyPath, hasSecret: !!secret } : item,
  )
  const models = state.models.map((m) => (admin ? m : { ...m, baseUrl: '', hasKey: false }))
  return {
    ...state,
    matrixBindings: admin ? state.matrixBindings : undefined,
    evaluationVersion: evaluationVersion(state.evaluations),
    exploration: undefined,
    promptProfiles: undefined,
    modelUsage: admin && state.modelUsage?.length ? state.modelUsage : undefined,
    sessions,
    tasks,
    events,
    capabilities,
    connections: admin
      ? (state.connections ?? []).map(({ secret, ...c }) => ({ ...c, hasSecret: !!secret }))
      : undefined,
    models,
    settings: admin ? state.settings : { ...state.settings, budget: 0, inputPrice: 0, outputPrice: 0 },
  }
}
