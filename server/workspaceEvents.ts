import type { RequestHandler } from 'express'
import { choiceStream } from './choiceStream.ts'
import { mayUse, project, type projectStaffTasks } from './access.ts'
import { clientRoute, type createAuth, type User } from './auth.ts'
import type { Task } from '../shared.ts'
import type { Changes, openStore, Token } from './store.ts'

type Stream = {
  user: User
  root: string
  voice?: string
  connected: () => boolean
  write: (frame: string) => void
  finish: () => void
}

function frame(type: string, data: unknown) {
  return 'event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n'
}

export function workspaceEvents(
  tenantId: string,
  store: Pick<ReturnType<typeof openStore>, 'state' | 'listeners' | 'getSession'> & {
    getTask?: (id: string) => Task | undefined
  },
  auth: Pick<ReturnType<typeof createAuth>, 'identify' | 'onRevoke'>,
  challenges: Set<(involved: Set<string>) => void>,
) {
  const streams = new Set<Stream>()

  let choices: ReturnType<typeof choiceStream> | undefined
  let reviewers = 0
  function stateFrame(stream: Stream, patch?: Changes, tasks?: typeof projectStaffTasks) {
    const { user, root } = stream
    if (patch) {
      if (patch.reviewed?.length && (user.role === 'admin' || user.role === 'operator'))
        patch = { ...patch, sessions: [...new Set([...patch.sessions, ...patch.reviewed])] }
      else if (!patch.sessions.length && !patch.tasks.length && !patch.events.length && !patch.config)
        return ''
    }
    const data = project(store.state, user, patch, root, true, tasks)
    if ('voice' in data) {
      const voice = JSON.stringify(data.voice)
      if (patch && !data.sessions.length && voice === stream.voice) return ''
      stream.voice = voice
    }
    if (patch && user.role === 'agent' && !data.sessions.length && !data.tasks?.length) return ''
    return frame(patch ? 'patch' : 'snapshot', data)
  }

  function broadcast(change: Changes, tokens: Token[]) {
    // Staff projection depends only on role and attachment root within this
    // workspace and batch. Customer ownership and voice history are per stream.
    const shared = new Map<string, string>()
    const tasks = choices?.()
    for (const stream of streams) {
      if (!stream.connected()) continue
      const { user, root } = stream
      const key = user.role === 'customer' ? undefined : user.role + ':' + root
      let output = key && shared.get(key)
      if (output === undefined) {
        output = stateFrame(stream, change.reset ? undefined : change, tasks)
        if (tokens.length) {
          const visible = tokens.filter((t) => mayUse(user, store.getSession(t.sessionId)))
          if (visible.length) output += frame('tokens', visible)
        }
        if (key) shared.set(key, output)
      }
      if (output) stream.write(output)
    }
  }

  const subscribe: RequestHandler = (req, res) => {
    const user: User = res.locals.user
    const reviewer = user.role === 'admin' || user.role === 'operator'
    const root =
      (tenantId === 'default' ? '' : '/t/' + tenantId) + (clientRoute(req) ? '/api/client' : '/api')
    res.set({ 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    function write(data: string) {
      if (res.writableEnded || res.destroyed) return
      if (res.writableLength > 2048000) return res.end()
      res.write(data)
    }
    function connected() {
      if (res.writableEnded || res.destroyed) return false
      const current = auth.identify(req)
      if (current?.id === user.id && current.role === user.role) return true
      finish()
      return false
    }
    function refreshChallenges(involved: Set<string>) {
      if ((user.role !== 'agent' || involved.has(user.id)) && connected()) write(frame('challenges', {}))
    }
    function finish() {
      if (!streams.delete(stream)) return
      if (reviewer && --reviewers === 0) choices = undefined
      if (!streams.size) store.listeners.delete(broadcast)
      unsubscribe()
      clearInterval(timer)
      challenges.delete(refreshChallenges)
      if (!res.writableEnded && !res.destroyed) {
        write(frame('expired', {}))
        res.end()
      }
    }
    const stream = { user, root, connected, write, finish }
    const snapshot = reviewer ? (choices ??= choiceStream(store))(reviewers > 0) : undefined
    write(stateFrame(stream, undefined, snapshot))
    if (reviewer) reviewers++
    if (!streams.size) store.listeners.add(broadcast)
    streams.add(stream)
    if (user.role !== 'customer') challenges.add(refreshChallenges)
    const timer = setInterval(() => {
      if (connected()) write(frame('heartbeat', {}))
    }, 10000)
    const unsubscribe = auth.onRevoke(user.id, finish)
    res.once('close', finish)
  }

  return {
    subscribe,
    close() {
      for (const stream of streams) stream.finish()
    },
  }
}
