import { createHash } from 'node:crypto'
import { areas, maxVersions, type Area, type WorkspaceVersion } from '../workspaceVersions.ts'
import type { State, EventRecord } from '../shared.ts'
import { content } from './phrases.ts'

// Ignore insertion order and omitted defaults. Keep list order where it affects routing.
function stamp(value: unknown) {
  return createHash('sha256')
    .update(
      JSON.stringify(value, (_, item) =>
        item && typeof item === 'object' && !Array.isArray(item)
          ? Object.fromEntries(
              Object.keys(item)
                .sort()
                .map((key) => [key, item[key]]),
            )
          : item,
      ),
    )
    .digest('base64url')
}
function part(state: State, key: Area) {
  switch (key) {
    case 'agents':
      return state.agents.map(({ prompt, phrases, ...rest }) => rest)
    case 'planners':
      return state.planners ?? []
    case 'prompts':
      return state.agents.map((a) => [a.id, content(a)])
    case 'cards':
      return state.cards
        .filter((c) => c.published)
        .map((c) => [c.id, c.version, c.published])
        .sort(([a], [b]) => String(a).localeCompare(String(b)))
    case 'models':
      return state.models.map(({ hasKey, ...model }) => model)
    case 'capabilities':
      return state.capabilities.map(({ secret, hasSecret, ...cap }) => cap)
    case 'connections':
      return (state.connections ?? []).map(({ secret, hasSecret, ...c }) => c)
    case 'policy':
      return { ...state.policy, agentId: state.policy.agentId || '' }
    default:
      return state[key]
  }
}
function manifest(state: State, before?: State, cached?: WorkspaceVersion['manifest']) {
  const result = {} as WorkspaceVersion['manifest']
  for (const key of areas) {
    const ref = key === 'prompts' ? 'agents' : key
    result[key] = cached?.[key] && before?.[ref] === state[ref] ? cached[key] : stamp(part(state, key))
  }
  return result
}

type Experiment = Pick<WorkspaceVersion, 'reportId' | 'requestId' | 'note' | 'ab'>
// Called inside the same transaction as the configuration and audit event. No
// new copy of prompts, tool parameters, auth material, or conversation data.
export function recordWorkspaceVersion(
  state: State,
  before: State,
  event?: EventRecord,
  experiment?: Experiment,
) {
  const snapshot = state.versions[0]
  const checkpoint = event?.type === 'config.version.created'
  const rollback = event?.type === 'config.version.rollback'
  if (
    !experiment &&
    !checkpoint &&
    !rollback &&
    !areas.some((key) => {
      const ref = key === 'prompts' ? 'agents' : key
      return state[ref] !== before[ref]
    })
  )
    return
  const history = before.workspaceHistory ?? []
  // Backfill a digest for an area introduced after the previous checkpoint.
  // Unrelated edits must not be recorded as a change to that area.
  const prev = manifest(before, before, history[0]?.manifest)
  const next = manifest(state, before, prev)
  const changed = areas.filter((k) => next[k] !== prev[k])
  if (!checkpoint && !rollback && !experiment && !changed.length) return
  const version: WorkspaceVersion = {
    seq: (history[0]?.seq ?? 0) + 1,
    at: event?.time ?? Date.now(),
    operator: typeof event?.data.operator === 'string' ? event.data.operator : '',
    kind: checkpoint
      ? 'checkpoint'
      : rollback
        ? 'rollback'
        : experiment?.requestId
          ? 'release'
          : experiment
            ? 'experiment'
            : 'change',
    policyRevision: (before.policyRevision ?? 0) + Number(changed.includes('policy')),
    changed,
    manifest: next,
    ...(checkpoint && { note: snapshot.note, snapshotId: snapshot.id }),
    ...(rollback && { snapshotId: String(event?.data.key) }),
    ...(snapshot && !checkpoint && snapshot !== before.versions[0] && { backupId: snapshot.id }),
    ...experiment,
  }
  state.workspaceHistory = [version, ...history.slice(0, maxVersions - 1)]
  if (changed.includes('policy')) state.policyRevision = version.policyRevision
}
