// For high-dimensional, very sparse tokens and normalized labels keep
// ordered (axis, Float32 weight) pairs instead of retaining a dense copy.
// A pair costs eight bytes; the tighter bound budgets for inverted links too.
export function pack(value: Float32Array) {
  if (value.length < 128) return value
  const limit = value.length >>> 6
  let count = 0
  for (let i = 0; i < value.length; i++) if (value[i] !== 0 && ++count > limit) return value
  const packed = new Float32Array(count * 2)
  for (let i = 0, j = 0; i < value.length; i++)
    if (value[i] !== 0) {
      packed[j++] = i
      packed[j++] = value[i]
    }
  return packed
}

// Accumulate each token into Float32 in the original order. Once a dense
// token arrives or support grows too large, stop tracking individual axes.
export function accumulate(value: Float32Array, weights: Float32Array, axes?: number[]) {
  if (weights.length === value.length) {
    for (let i = 0; i < value.length; i++) value[i] += weights[i]
    return
  }
  if (axes && axes.length + weights.length / 2 > value.length / 8) axes = undefined
  for (let i = 0; i < weights.length; i += 2) {
    const k = weights[i]
    value[k] += weights[i + 1]
    axes?.push(k)
  }
  return axes
}

// The same axis may occur in different tokens, including opposite signs.
export function normalizeSparse(value: Float32Array, axes: number[]) {
  axes.sort((a, b) => a - b)
  let count = 0,
    sum = 0
  for (const k of axes) {
    if (value[k] === 0 || axes[count - 1] === k) continue
    sum += value[k] ** 2
    axes[count++] = k
  }
  axes.length = count
  const norm = Math.sqrt(sum)
  if (norm < 1e-8) return false
  for (const k of axes) value[k] /= norm
  return true
}

function dot(value: Float32Array, q: Float32Array, axis?: number) {
  // Keep the original ascending order of additions at the admission boundary.
  let similarity = 0
  if (value.length !== q.length) {
    for (let i = 0; i < value.length; i += 2) {
      const k = value[i]
      // Score a posting only on its first positive term. Include negative
      // terms in the full sum even if they precede that first positive term.
      const term = value[i + 1] * q[k]
      if (axis !== undefined && k < axis && term > 0) return 0
      similarity += term
    }
    return similarity
  }
  let i = 0
  for (; i + 3 < value.length; i += 4) {
    similarity += value[i] * q[i]
    similarity += value[i + 1] * q[i + 1]
    similarity += value[i + 2] * q[i + 2]
    similarity += value[i + 3] * q[i + 3]
  }
  for (; i < value.length; i++) similarity += value[i] * q[i]
  return similarity
}

type Encoded = { key: string; value: Float32Array; axes?: number[] }
export type Posting<T> = Encoded & { order: number; items: Set<T> }
type Group<T> = { size: number; columns: Map<number, Set<Posting<T>>> }
const dense = -1

// The minimum supported threshold is 0.5. A passing label must share at
// least one nonzero coordinate of the same sign with the query.
function column(axis: number, weight: number) {
  return 2 * axis + Number(weight < 0)
}
export function vectorIndex<T>(dim: number) {
  const buckets = new Map<string, Posting<T> | Group<T>>()
  let order = 0
  function* columns(row: Posting<T>) {
    if (row.value.length === dim) yield dense
    else for (let i = 0; i < row.value.length; i += 2) yield column(row.value[i], row.value[i + 1])
  }
  function link(group: Group<T>, row: Posting<T>) {
    for (const axis of columns(row)) {
      let list = group.columns.get(axis)
      if (!list) group.columns.set(axis, (list = new Set()))
      list.add(row)
    }
    group.size++
  }
  function add({ key, value }: Encoded): Posting<T> {
    const row = { key, value: pack(value), order: order++, items: new Set<T>() }
    let group = buckets.get(key)
    if (!group) buckets.set(key, row)
    else {
      // Literal constraints can create thousands of singleton buckets.
      if ('items' in group) {
        const first = group
        buckets.set(key, (group = { size: 0, columns: new Map() }))
        link(group, first)
      }
      link(group, row)
    }
    return row
  }
  function remove(row: Posting<T>) {
    const group = buckets.get(row.key)!
    if ('items' in group) return void buckets.delete(row.key)
    for (const axis of columns(row)) {
      const list = group.columns.get(axis)!
      list.delete(row)
      if (!list.size) group.columns.delete(axis)
    }
    if (--group.size === 1) {
      const list = group.columns.values().next().value!
      buckets.set(row.key, list.values().next().value!)
    }
  }
  function search(
    { key, value, axes }: Encoded,
    threshold: number,
    accept: (items: Set<T>, cosine: number) => void,
  ) {
    const group = buckets.get(key)
    if (!group) return
    if ('items' in group) {
      const score = dot(group.value, value)
      if (score + 1e-7 >= threshold) accept(group.items, Math.min(1, score))
      return
    }
    const always = group.columns.get(dense)
    const denseOnly = always !== undefined && group.columns.size === 1
    // A single list is already in insertion order. For unions sort only
    // admitted labels, keeping tie order stable across dense and sparse rows.
    const union = !denseOnly && (always !== undefined || axes?.length !== 1)
    const hits: { row: Posting<T>; cosine: number }[] = []
    function consider(row: Posting<T>, axis?: number) {
      const score = dot(row.value, value, axis)
      if (score + 1e-7 < threshold) return
      const cosine = Math.min(1, score)
      if (union) hits.push({ row, cosine })
      else accept(row.items, cosine)
    }
    if (always) for (const row of always) consider(row)
    if (denseOnly) return
    for (let i = 0; i < (axes?.length ?? value.length); ++i) {
      const k = axes ? axes[i] : i
      if (value[k] === 0) continue
      const list = group.columns.get(column(k, value[k]))
      if (list) for (const row of list) consider(row, k)
    }
    if (hits.length > 1) hits.sort((a, b) => a.row.order - b.row.order)
    for (const { row, cosine } of hits) accept(row.items, cosine)
  }
  return { add, remove, search, clear: () => buckets.clear() }
}
