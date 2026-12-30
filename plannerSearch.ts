import { readKey, type PlannedRead, type PlanningAgent, type SearchScore } from './planning.ts'

type Node = {
  path: number[]
  children: Node[]
  visits: number
  reward: number
}

// Bounded UCT over *orders of authorized reads*. Rollouts operate on numeric
// labels only. Simulating an action cannot issue a request or observe a result.
export function chooseReads(
  queue: PlannedRead[],
  profile: Pick<PlanningAgent, 'strategy' | 'iterations' | 'tools'>,
  remaining: number,
  width: number,
  preferred: string[] = [],
) {
  const depth = Math.min(remaining, queue.length)
  const size = Math.min(depth, width)
  const rank = (read: PlannedRead) => {
    const i = preferred.indexOf(readKey(read))
    return i < 0 ? preferred.length + profile.tools.indexOf(read.tool) : i
  }
  const ordered = queue.toSorted((a, b) => rank(a) - rank(b))
  if (profile.strategy === 'priority' || !size) return { selected: ordered.slice(0, size) }
  // Reproducible tie breaks make it possible to replay the same strategy
  // without storing sensitive input, wall-clock seeds or model tokens.
  let seed = 0x71c3
  function next(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return Math.floor((seed / 0x100000000) * n)
  }
  const indices = ordered.map((_, i) => i)
  const make = (path: number[]): Node => ({ path, children: [], visits: 0, reward: 0 })
  const root = make([])
  const value = (node: Node) => node.reward / node.visits
  const last = (node: Node) => node.path.at(-1)!
  function score(path: number[]) {
    // Discount late work. Favour covering independent requested subjects
    // over consulting two views of one order while another is still waiting.
    const covered = new Set<number>()
    let total = 0
    for (const [i, index] of path.entries()) {
      const read = ordered[index]
      const novelty = covered.has(read.subject) ? 0 : 0.4
      const priority = 0.6 / (1 + rank(read) * 0.36)
      total += (novelty + priority) * Math.pow(0.7, i)
      covered.add(read.subject)
    }
    return (total * (1 - 0.7)) / (1 - Math.pow(0.7, path.length))
  }
  const best = (children: Node[], fn: (node: Node) => number) =>
    children.reduce((a, b) => (fn(b) > fn(a) || (fn(b) === fn(a) && last(b) < last(a)) ? b : a))
  for (let i = 0; i < profile.iterations; i++) {
    let node = root
    const visited = [root]
    while (node.path.length < depth) {
      const candidates = indices.filter(
        (j) => !node.path.includes(j) && !node.children.some((c) => last(c) === j),
      )
      if (candidates.length) {
        const child = make([...node.path, candidates[next(candidates.length)]])
        node.children.push(child)
        visited.push(child)
        node = child
        break
      }
      const parentVisits = node.visits
      node = best(node.children, (c) => value(c) + Math.sqrt((1.2 * Math.log(parentVisits)) / c.visits))
      visited.push(node)
    }
    const path = [...node.path]
    while (path.length < depth) {
      const candidates = indices.filter((j) => !path.includes(j))
      path.push(candidates[next(candidates.length)])
    }
    const reward = score(path)
    for (const ancestor of visited) {
      ancestor.visits++
      ancestor.reward += reward
    }
  }
  const scores: SearchScore[] = ordered.map((read, i) => {
    const node = root.children.find((c) => last(c) === i)
    return { ...read, visits: node?.visits ?? 0, value: node ? Math.round(value(node) * 1000) / 1000 : 0 }
  })
  const selected: PlannedRead[] = []
  let current = root
  while (current.children.length && selected.length < size) {
    current = best(current.children, (c) => c.visits + value(c))
    selected.push(ordered[last(current)])
  }
  for (const read of ordered) {
    if (selected.length >= size) break
    if (!selected.includes(read)) selected.push(read)
  }
  return { selected, scores }
}
