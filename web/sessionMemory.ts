import type { Session } from '../shared'

export const threadKey = (s: Session) => s.id + ':' + s.createdAt
export const draftKey = (s: Session) => threadKey(s) + ':' + (s.status === 'human' ? 'operator' : 'user')
export type Draft = {
  text: string
  files: File[]
  pending: boolean
  clientMessageId?: string
  error?: string
  unconfirmed?: boolean
}

// Kept only for this tab's signed-in identity. Late callbacks hold the retired
// object, never a lookup into the next user's workspace.
export class SessionMemory {
  q = ''
  channel = ''
  first = ''
  queue: 'waiting' | 'drafts' | '' = ''
  readonly widths: { left?: number; right?: number } = {}
  inboxTop = 0
  inspectorOpen = false
  inspectorTab = 0
  readonly positions = new Map<string, number>()
  readonly drafts = new Map<string, Draft>()
  private watchers = new Set<() => void>()
  private version = 0
  closed = false
  snapshot = () => this.version
  subscribe = (listener: () => void) => {
    this.watchers.add(listener)
    return () => {
      this.watchers.delete(listener)
    }
  }
  set(key: string, next: Draft) {
    if (this.closed) return
    const previous = this.drafts.get(key)
    if (next.text || next.files.length || next.pending) this.drafts.set(key, next)
    else this.drafts.delete(key)
    // Only the composer consumes draft contents. The inbox needs badge transitions.
    const saved = this.drafts.get(key)
    if (
      !!previous !== !!saved ||
      previous?.pending !== saved?.pending ||
      previous?.error !== saved?.error ||
      previous?.unconfirmed !== saved?.unconfirmed
    )
      this.version++
    for (const listener of this.watchers) listener()
  }
  close() {
    this.closed = true
    this.watchers.clear()
    this.drafts.clear()
    this.positions.clear()
    this.queue = ''
    this.q = this.channel = this.first = ''
  }
}

let scope: { owner: string; memory: SessionMemory } | undefined
export function clearSessionMemory() {
  scope?.memory.close()
  scope = undefined
}
export function getSessionMemory(owner: string) {
  if (scope?.owner !== owner) {
    clearSessionMemory()
    scope = { owner, memory: new SessionMemory() }
  }
  return scope.memory
}
