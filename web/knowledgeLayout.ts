import type { Ontology, OntologyEdge as Edge, OntologyNode as Node } from '../ontology.ts'

export const other = (e: Edge, id: string) => (e.from === id ? e.to : e.from)
export type Network = ReturnType<typeof graph>
export function graph(data: Ontology) {
  const byId = new Map(data.nodes.map((n) => [n.id, n]))
  const adjacent = new Map(data.nodes.map((n) => [n.id, [] as Edge[]]))
  for (const edge of data.edges) {
    if (edge.from === edge.to || !byId.has(edge.from) || !byId.has(edge.to)) continue
    adjacent.get(edge.from)!.push(edge)
    adjacent.get(edge.to)!.push(edge)
  }
  const degree = (n: Node) => adjacent.get(n.id)!.length
  const sorted = [...data.nodes].sort((a, b) => degree(b) - degree(a))
  const review = new Map<string, string>()
  for (const n of sorted) {
    if (n.status === 'draft') review.set(n.id, '未发布')
    else if (n.status === 'modified') review.set(n.id, '有新草稿')
    else if (n.status === 'disabled') review.set(n.id, '已停用')
    else if (n.source === 'manual' && !degree(n)) review.set(n.id, '未关联')
  }
  return { byId, adjacent, sorted, review }
}

type Item = { node: Node; via?: Edge; parent?: string; level: number }
type Point = Item & { x: number; y: number; r: number; angle: number }
type Box = { x: number; y: number; w: number; h: number }

// Never fill an empty ring with unrelated entities. One traceable connection
// per point, with all parallel relationships available in the side index.
function neighbours(network: Network, focus: Node, limit: number, oneHop: boolean) {
  const seen = new Set([focus.id])
  const queue: Item[] = []
  const collect = (parent: string, level: number) => {
    for (const via of network.adjacent.get(parent)!) {
      const id = other(via, parent)
      if (seen.has(id)) continue
      seen.add(id)
      if (queue.length < limit) queue.push({ node: network.byId.get(id)!, via, parent, level })
      if (level === 2 && queue.length === limit) break
    }
  }
  collect(focus.id, 1)
  const count = seen.size - 1
  if (!oneHop && count < limit) {
    // Only expand visible first-hop nodes. Stop as soon as the chart fills.
    for (let i = 0; i < count; i++) {
      collect(queue[i].node.id, 2)
      if (queue.length === limit) break
    }
  }
  return { queue, count }
}

function charWidth(unit: number, size: number) {
  return size * (unit < 128 ? 0.66 : 1)
}

// Fit labels without covering another marker or its text. Prefer the side
// away from the centre. The full name remains in the title and accessible name.
function labelFor(p: Point, w: number, h: number, boxes: Box[]) {
  const size = p.level === 0 ? 15 : w < 470 ? 11 : 12
  const name = p.node.name
  const limit = Math.min(w * (p.level === 0 ? 0.44 : 0.29), p.level === 0 ? 225 : 133)
  let width = 0,
    length = 0
  for (const c of name) {
    const value = charWidth(c.charCodeAt(0), size)
    if (width + value > limit) break
    length += c.length
    width += value
  }
  const dir = p.level && p.y < h * 0.42 ? -1 : 1
  const step = dir * (p.r + (p.level ? 15 : 19))
  while (length > 0) {
    const half = (width + (length < name.length ? size : 0)) / 2 + 3
    position: for (let side = 0; side < 4; side++) {
      const dx = side === 2 ? p.r + half + 5 : side === 3 ? -p.r - half - 5 : 0
      const x = Math.max(half + 5, Math.min(w - half - 5, p.x + dx)),
        y = p.y + (side === 0 ? step : side === 1 ? -step : 0)
      if (y < 62 || y > h - 45) continue
      for (const b of boxes)
        if (Math.abs(x - b.x) < b.w + half && Math.abs(y - b.y) < b.h + size * 0.64) continue position
      boxes.push({ x, y, w: half, h: size * 0.64 })
      return {
        text: length < name.length ? name.slice(0, length) + '…' : name,
        x: x - p.x,
        y: y - p.y,
        size,
      }
    }
    // Remove a whole code point, keeping paired surrogates intact.
    length -= length > 1 && name.codePointAt(length - 2)! > 0xffff ? 2 : 1
    width -= charWidth(name.charCodeAt(length), size)
  }
}

// Keep a path from running through an unrelated marker, especially on
// narrow screens where two concentric rings can share a radial direction.
function connection(a: Point, b: Point, all: Point[], w: number, h: number) {
  const dx = b.x - a.x,
    dy = b.y - a.y,
    d = Math.hypot(dx, dy) || 1
  const samples = Math.ceil(d / 8)
  let best = Infinity,
    path = ''
  for (const bend of [0.11, -0.11, 0.24, -0.24, 0.4, -0.4, 0.57, -0.57, 0]) {
    const cx = (a.x + b.x) / 2 - dy * bend,
      cy = (a.y + b.y) / 2 + dx * bend
    const distance = Math.hypot(cx - a.x, cy - a.y) || 1
    const sx = a.x + ((cx - a.x) / distance) * (a.r + 5),
      sy = a.y + ((cy - a.y) / distance) * (a.r + 5)
    const ex = b.x + ((cx - b.x) / distance) * (b.r + 7),
      ey = b.y + ((cy - b.y) / distance) * (b.r + 7)
    // A quadratic path stays inside the box of its endpoints and control point.
    // Exclude distant markers once per bend and reuse the short list.
    const left = Math.min(sx, cx, ex),
      right = Math.max(sx, cx, ex)
    const top = Math.min(sy, cy, ey),
      bottom = Math.max(sy, cy, ey)
    let nearby: Point[] | undefined
    for (const p of all) {
      if (p === a || p === b) continue
      const gap = p.r + 7
      if (p.x + gap >= left && p.x - gap <= right && p.y + gap >= top && p.y - gap <= bottom)
        (nearby ??= []).push(p)
    }
    let cost = 0
    const check = nearby !== undefined || left < 6 || right > w - 6 || top < 50 || bottom > h - 36
    for (let i = 1; check && i < samples && cost < best; i++) {
      const t = i / samples,
        u = 1 - t
      const x = sx * u * u + cx * 2 * t * u + ex * t * t,
        y = sy * u * u + cy * 2 * t * u + ey * t * t
      if (x < 6 || x > w - 6 || y < 50 || y > h - 36) cost += 50
      if (!nearby) continue
      for (const p of nearby) {
        const clearance = (p.r + 7) ** 2 - ((p.x - x) ** 2 + (p.y - y) ** 2)
        if (clearance > 0) cost += clearance
      }
    }
    if (cost < best) {
      path = `M ${sx} ${sy} Q ${cx} ${cy} ${ex} ${ey}`
      best = cost
    }
    if (!cost) break
  }
  return path
}

export function sky(network: Network, focus: Node, w: number, h: number, oneHop = false) {
  const compact = w < 470
  const [inner, outer, single] = compact ? [4, 6, 10] : w < 650 ? [5, 10, 9] : [7, 14, 11]
  const { queue, count } = neighbours(network, focus, inner + outer, oneHop)
  const twoRings = queue.length > single || queue.length > count
  const rx = w / 2 - (compact ? Math.min(44, w * 0.145) : 72)
  const ry = h / 2 - 85
  const points = new Map<string, Point>()
  points.set(focus.id, { node: focus, x: w / 2, y: h / 2, level: 0, r: compact ? 20 : 23, angle: 0 })
  const rings = twoRings ? [queue.splice(0, Math.min(inner, count)), queue.splice(0, outer)] : [queue]
  for (const [ring, nodes] of rings.entries()) {
    const radius = twoRings ? (ring ? 1 : compact ? 0.56 : 0.52) : nodes.length < 4 ? 0.65 : 0.89
    const phase =
      nodes.length === 1
        ? -0.53
        : nodes.length === 2
          ? -0.18
          : compact
            ? ring || !twoRings
              ? 0
              : -Math.PI / 2
            : twoRings && ring
              ? -0.7
              : -0.24
    const angles = nodes.map((_, i) => phase + (Math.PI * 2 * i) / nodes.length)
    // Siblings use the same ordering of the remaining free angles.
    let previousParent: string | undefined
    for (const item of nodes) {
      if (item.level === 2 && item.parent !== previousParent) {
        previousParent = item.parent
        const theta = points.get(item.parent!)!.angle
        angles.sort((a, b) => Math.cos(b - theta) - Math.cos(a - theta))
      }
      const angle = angles.shift()!
      const x = w / 2 + rx * radius * Math.cos(angle),
        y = h / 2 + ry * radius * Math.sin(angle)
      const r = item.level === 2 ? 6 : compact ? 10 : 13
      points.set(item.node.id, { ...item, x, y, r, angle })
    }
  }
  const all = [...points.values()]
  const boxes = all.map((p) => ({ x: p.x, y: p.y, w: p.r + 5, h: p.r + 5 }))
  const labels = new Map(all.map((p) => [p.node.id, labelFor(p, w, h, boxes)]))
  const lines = all.slice(1).map((p) => {
    const edge = p.via!
    const a = points.get(edge.from)!,
      b = points.get(edge.to)!
    const path = connection(a, b, all, w, h)
    return { edge, d: path, target: p.node.id, parent: p.level === 2 ? p.parent : undefined }
  })
  return { points: all, lines, labels, count }
}
