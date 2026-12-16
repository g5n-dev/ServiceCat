import type { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import {
  reviewLimits,
  type MissionSummary,
  type ReviewerReport,
  type ReviewerRow,
  type Vote,
} from '../challenges.ts'

type MissionInfo = Pick<MissionSummary, 'id' | 'title' | 'createdAt' | 'copies'> & { closed: number }
type Totals = Pick<MissionSummary, 'decided' | 'disputed' | 'failed'>
type Counts = Totals & { row: ReviewerRow }
type Batch = Totals & { total: number; reviewers: Map<string, Counts> }
type RecordRow = {
  disputed: number
  result: string | null
  owner: string
  vote: string | null
  peer: string | null
  peerVote: string | null
}
const decode = (value: string | null) => (value ? (JSON.parse(value) as Vote) : undefined)
const same = (a: Vote, b: Vote) => a.verdict === b.verdict && a.issue === b.issue
const empty = (): Totals => ({ decided: 0, disputed: 0, failed: 0 })
function outcome(target: Totals, disputed: number, result?: Vote) {
  target.disputed += disputed
  if (result) {
    target.decided++
    if (result.verdict === 'fail') target.failed++
  }
}

function collect(
  batch: Batch,
  closed: number,
  disputed: number,
  result: Vote | undefined,
  owner: string,
  mine: Vote | undefined,
  peerId: string | null,
  peer: Vote | undefined,
) {
  let counts = batch.reviewers.get(owner)
  if (!counts) {
    counts = {
      ...empty(),
      row: {
        id: owner,
        assigned: 0,
        submitted: 0,
        pending: 0,
        cancelled: 0,
        sealed: 0,
        pass: 0,
        fail: 0,
        unsure: 0,
        solo: 0,
        paired: 0,
        agreed: 0,
        disputed: 0,
        adjudicated: 0,
        upheld: 0,
        timed: 0,
        activeMs: 0,
        points: 0,
      },
    }
    batch.reviewers.set(owner, counts)
  }
  outcome(counts, disputed, result)
  const row = counts.row
  row.assigned++
  if (!mine) {
    if (closed) row.cancelled++
    else row.pending++
    return
  }
  row.submitted++
  row.lastAt = Math.max(row.lastAt ?? 0, mine.at)
  if (mine.activeMs !== undefined) {
    row.timed++
    row.activeMs += mine.activeMs
  }
  // A pending peer must not be able to infer the first verdict from any filter.
  if (peerId && !peer) {
    row.sealed++
    return
  }
  row[mine.verdict]++
  if (!peer) row.solo++
  else if (mine.verdict !== 'unsure' && peer.verdict !== 'unsure') {
    row.paired++
    if (same(mine, peer)) row.agreed++
  }
  // Historical verdict-only scores survive later changes to issue matching.
  if (
    result &&
    mine.verdict === result.verdict &&
    (result.origin !== 'manual' || mine.issue === result.issue)
  )
    row.points += 10
  if (
    disputed ||
    result?.origin === 'manual' ||
    (result && (mine.verdict !== result.verdict || (peer && peer.verdict !== result.verdict)))
  ) {
    row.disputed++
    if (mine.verdict !== 'unsure' && result && result.by !== owner && result.by !== peerId) {
      row.adjudicated++
      if (same(mine, result)) row.upheld++
    }
  }
}

function merge(target: Map<string, ReviewerRow>, row: ReviewerRow) {
  const sum = target.get(row.id)
  if (!sum) {
    target.set(row.id, { ...row })
    return
  }
  sum.assigned += row.assigned
  sum.submitted += row.submitted
  sum.pending += row.pending
  sum.cancelled += row.cancelled
  sum.sealed += row.sealed
  sum.pass += row.pass
  sum.fail += row.fail
  sum.unsure += row.unsure
  sum.solo += row.solo
  sum.paired += row.paired
  sum.agreed += row.agreed
  sum.disputed += row.disputed
  sum.adjudicated += row.adjudicated
  sum.upheld += row.upheld
  sum.timed += row.timed
  sum.activeMs += row.activeMs
  sum.points += row.points
  if (row.lastAt !== undefined) sum.lastAt = Math.max(sum.lastAt ?? 0, row.lastAt)
}

export function reviewReports(db: DatabaseSync) {
  // A mission has at most 50 questions with one or two seats. Read each ballot
  // once, and let the temporary row and its notes go before yielding to the loop.
  const read = db.prepare(`SELECT q.disputed, q.result, a.owner, a.vote, p.owner AS peer, p.vote AS peerVote
   FROM questions q JOIN assignments a ON a.itemId=q.id AND a.slot=0
   LEFT JOIN assignments p ON p.itemId=q.id AND p.slot=1
   WHERE q.missionId=? ORDER BY q.position`)
  const fields = 'SELECT id,title,createdAt,copies,closed FROM missions WHERE createdAt>=?'
  const list = db.prepare(fields + ' ORDER BY createdAt DESC,rowid DESC')
  const one = db.prepare(fields + ' AND id=?')
  const version = db.prepare('PRAGMA data_version')
  const cache = new Map<string, Batch>()
  let epoch = 0,
    closed = false,
    dataVersion = version.get()!.data_version
  function invalidate(id: string) {
    cache.delete(id)
    epoch++
  }
  // SQLite changes data_version only for commits on a different connection.
  function refresh() {
    const current = version.get()!.data_version
    if (current !== dataVersion) {
      dataVersion = current
      cache.clear()
      epoch++
    }
  }
  function batch(info: MissionInfo) {
    const hit = cache.get(info.id)
    if (hit) return hit
    const result: Batch = { ...empty(), total: 0, reviewers: new Map() }
    for (const raw of read.iterate(info.id)) {
      const { disputed, result: decision, owner, vote, peer, peerVote } = raw as RecordRow
      const resolved = decode(decision),
        a = decode(vote),
        b = decode(peerVote)
      result.total++
      outcome(result, disputed, resolved)
      collect(result, info.closed, disputed, resolved, owner, a, peer, b)
      if (peer) collect(result, info.closed, disputed, resolved, peer, b, owner, a)
    }
    if (cache.size < reviewLimits.missions) cache.set(info.id, result)
    return result
  }

  async function stats(
    since: number,
    missionId: string | undefined,
    owner: string | undefined,
    cancelled: () => boolean,
  ): Promise<ReviewerReport | undefined> {
    while (!closed && !cancelled()) {
      refresh()
      const revision = epoch
      const missions = (missionId ? one.all(since, missionId) : list.all(since)) as MissionInfo[]
      const reviewers = new Map<string, ReviewerRow>()
      const byMission: ReviewerRow[] = []
      let start = performance.now()
      for (const info of missions) {
        const { reviewers: rows } = batch(info)
        if (owner) {
          const match = rows.get(owner)
          if (match) {
            merge(reviewers, match.row)
            byMission.push({ ...match.row, id: info.id })
          }
        } else for (const entry of rows.values()) merge(reviewers, entry.row)
        if (performance.now() - start >= 4) {
          await yieldTurn()
          if (closed || cancelled()) return
          refresh()
          if (epoch !== revision) break
          start = performance.now()
        }
      }
      // A write during a slice invalidates only its mission. Start the cheap
      // merge over from a fresh ordered list, never mix two committed versions.
      if (revision === epoch)
        return { reviewers: [...reviewers.values()], byMission: owner ? byMission : undefined }
    }
  }

  // Keep the existing SQL summary fast path when most counters are cold.
  function summaries(owner: string, full: boolean) {
    if (!cache.size) return
    refresh()
    const missions = list.all(0) as MissionInfo[]
    if (missions.length - cache.size > 4) return
    const output: MissionSummary[] = []
    for (const info of missions) {
      const stats = batch(info)
      const mine = stats.reviewers.get(owner)
      if (!full && !mine) continue
      const { decided, disputed, failed } = full ? stats : mine!
      output.push({
        ...info,
        closed: Boolean(info.closed),
        total: full ? stats.total : mine!.row.assigned,
        decided,
        disputed,
        failed,
        mine: mine?.row.assigned ?? 0,
        done: mine?.row.submitted ?? 0,
        points: mine?.row.points ?? 0,
      })
    }
    return output
  }
  return {
    stats,
    summaries,
    invalidate,
    close() {
      closed = true
      cache.clear()
    },
  }
}
